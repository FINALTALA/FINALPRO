import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Put,
  Req,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { Request } from 'express';
import { AuditLogService } from '../audit/audit-log.service';
import { CurrentUser } from '../auth/current-user.decorator';
import { CurrentVendorMembership } from '../auth/current-vendor-membership.decorator';
import { OtpService } from '../auth/otp.service';
import {
  AuthenticatedUser,
  SessionAuthGuard,
} from '../auth/session-auth.guard';
import {
  VendorMembership,
  VendorMembershipGuard,
} from '../auth/vendor-membership.guard';
import { RequireVendorRole } from '../auth/vendor-role.decorator';
import { DeliveryZoneRegion, Prisma } from '../../generated/prisma/client';
import { BlockWhenBranchArchived } from '../auth/branch-archived.guard';
import { BlockWhenSuspended } from '../auth/vendor-suspended.guard';
import { lockBranchOperationalStatus } from '../common/branch-operational-lock.util';
import { IdempotencyCompletionService } from '../common/idempotency/idempotency-completion.service';
import { IdempotencyInterceptor } from '../common/idempotency/idempotency.interceptor';
import { generateVendorSlug } from '../common/slug.util';
import { RETURN_WINDOW_DAYS } from '../returns/return-cycle.rules';
import { PrismaService } from '../prisma/prisma.service';
import { CreateNewBranchDto } from './dto/create-new-branch.dto';
import { CreatePickupPointDto } from './dto/create-pickup-point.dto';
import { CreateVendorDto } from './dto/create-vendor.dto';
import { InviteStaffDto } from './dto/invite-staff.dto';
import { UpdateDeliveryZoneDto } from './dto/update-delivery-zone.dto';
import { UpdateStoreTypeDto } from './dto/update-store-type.dto';
import { UpsertWarehouseDto } from './dto/upsert-warehouse.dto';

const STAFF_INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
// Sprint 5 (RB-STORE-002, PDR-022): the static placeholder zone list -
// see VendorDeliveryZone's schema comment for why this is not a
// geocoded lookup (OPEN-012 is still unresolved).
const ALL_DELIVERY_ZONE_REGIONS: DeliveryZoneRegion[] = [
  'WEST_BANK',
  'JERUSALEM',
  'INSIDE',
];

function branchSummaryDto(branch: {
  id: string;
  vendorId: string;
  name: string;
  isPhysical: boolean;
  verificationStatus: string;
  archivedAt: Date | null;
}) {
  return {
    id: branch.id,
    vendor_id: branch.vendorId,
    name: branch.name,
    is_physical: branch.isPhysical,
    verification_status: branch.verificationStatus,
    archived_at: branch.archivedAt?.toISOString() ?? null,
  };
}

// Sprint 5 (RB-STORE-001): deliberately excludes Warehouse entirely -
// PDR-010 calls it "hidden," and this is the one vendor-summary
// serializer every vendor-scoped read in this controller funnels
// through. Do not add a warehouse field here.
function vendorSummaryDto(vendor: {
  id: string;
  legalName: string;
  status: string;
  storeType: string;
}) {
  return {
    id: vendor.id,
    legal_name: vendor.legalName,
    status: vendor.status,
    store_type: vendor.storeType,
  };
}

// Sprint 5 review-round fix: only ever returned by the owner-only
// GET :vendorId/warehouse route below - never mixed into
// vendorSummaryDto() or any other general-membership/public response.
function warehouseDto(warehouse: {
  id: string;
  vendorId: string;
  lat: number | null;
  lng: number | null;
  addressNote: string | null;
}) {
  return {
    id: warehouse.id,
    vendor_id: warehouse.vendorId,
    lat: warehouse.lat,
    lng: warehouse.lng,
    address_note: warehouse.addressNote,
  };
}

// Sprint 15: the exact allow-listed shape for GET :vendorId/staff-invites -
// built from an explicit Prisma `select` (see listStaffInvites above),
// so this function's own field list and the query's are the only two
// places that could ever cause a field to leak, and they must already
// agree for either to compile. No token, no OTP code, no data about
// the inviting User beyond what's already implied by the caller being
// that vendor's owner.
function staffInviteSummaryDto(invite: {
  id: string;
  branchId: string;
  branch: { name: string };
  phone: string;
  status: string;
  createdAt: Date;
  expiresAt: Date;
  acceptedAt: Date | null;
}) {
  return {
    id: invite.id,
    branch_id: invite.branchId,
    branch_name: invite.branch.name,
    phone: invite.phone,
    status: invite.status,
    created_at: invite.createdAt.toISOString(),
    expires_at: invite.expiresAt.toISOString(),
    accepted_at: invite.acceptedAt?.toISOString() ?? null,
  };
}

function pickupPointDto(point: {
  id: string;
  vendorId: string;
  name: string;
  lat: number | null;
  lng: number | null;
  addressNote: string | null;
  isActive: boolean;
}) {
  return {
    id: point.id,
    vendor_id: point.vendorId,
    name: point.name,
    lat: point.lat,
    lng: point.lng,
    address_note: point.addressNote,
    is_active: point.isActive,
  };
}

// FR-VEND-001 / BL-VEND-001: any authenticated user can submit a
// vendor application - there's no separate "vendor applicant" role.
// Idempotency-Key is required here (not explicitly called out for this
// route in Part 4, H.3's fully-specified list, but well within H.1's
// general rule for a mutating endpoint that creates a real business
// resource): a flaky network retry on this form must not silently
// create two vendor applications. Being authenticated + idempotent
// together also makes this the natural home for the scope-isolation
// coverage EPIC-FOUND's Sprint 1 review deferred to Sprint 2 - see
// vendors.e2e-spec.ts.
@Controller('vendors')
@UseGuards(SessionAuthGuard)
export class VendorsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLog: AuditLogService,
    private readonly idempotencyCompletion: IdempotencyCompletionService,
    private readonly otp: OtpService,
  ) {}

  @Post()
  @HttpCode(201)
  @UseInterceptors(IdempotencyInterceptor)
  async apply(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateVendorDto,
    @Req() req: Request,
  ) {
    // Sprint 15 review-round finding (PDR-035/PDR-010): store_type used
    // to have no field on this DTO at all - Vendor.storeType silently
    // defaulted to PHYSICAL, and a vendor applying with clear
    // ONLINE_ONLY intent stayed recorded as PHYSICAL until a separate
    // PUT :vendorId/store-type call. store_type is required on this
    // DTO now; this checks it against the submitted branches'
    // is_physical values before anything is written - purely a
    // function of the request body, no DB read needed, so it can (and
    // should) fail before the transaction below ever opens rather than
    // inside it: there is no partial-write window for this check to
    // protect against in the first place. This is the *only* way a
    // vendor's storeType is ever set going forward - "create PHYSICAL,
    // switch to ONLINE_ONLY later" is not a supported onboarding path
    // (updateStoreType() below enforces the same invariant for that
    // separate, later-change scenario).
    const submittedPhysicalCount = dto.branches.filter(
      (b) => b.is_physical,
    ).length;
    if (dto.store_type === 'ONLINE_ONLY' && submittedPhysicalCount > 0) {
      throw new BadRequestException({
        code: 'ONLINE_ONLY_CANNOT_HAVE_PHYSICAL_BRANCH',
        message:
          'An ONLINE_ONLY store cannot declare a physical branch at application - verify via the warehouse instead (PDR-035)',
      });
    }
    if (dto.store_type !== 'ONLINE_ONLY' && submittedPhysicalCount === 0) {
      throw new BadRequestException({
        code: 'PHYSICAL_OR_HYBRID_REQUIRES_PHYSICAL_BRANCH',
        message:
          'A PHYSICAL or HYBRID store must declare at least one physical branch at application',
      });
    }

    return this.prisma.$transaction(async (tx) => {
      // Sprint 7 (RB-STOREF-001): the id is generated up front so the
      // slug can be derived from it deterministically before insert -
      // see common/slug.util.ts. displayName defaults to legalName;
      // the owner may diverge it later via the storefront settings
      // endpoint without ever changing the stable slug.
      const vendorId = randomUUID();
      // Sprint 21/21b (PDR-030): "selected at registration" - never
      // left null/default until a later settings-page visit. When
      // mode=NO_RETURN, window/fee are stored null regardless of what
      // the DTO received for them (ReturnPolicyInputDto only validates
      // the relevant fields per mode - it never guarantees they were
      // omitted on the wire for NO_RETURN, so this is the one place
      // that actually enforces "null means null"). returnsEnabled is
      // true for ANY non-NO_RETURN mode (checkReturnEligibility()'s
      // own OR-check relies on this) - not REFUND_ONLY-only as a
      // literal "returns" name might suggest; it really means "this
      // order ever gets a snapshot that isn't flatly ineligible."
      const returnPolicy = dto.return_policy;
      const created = await tx.vendor.create({
        data: {
          id: vendorId,
          legalName: dto.legal_name,
          slug: generateVendorSlug(dto.legal_name, vendorId),
          displayName: dto.legal_name,
          storeType: dto.store_type,
          returnsEnabled: returnPolicy.mode !== 'NO_RETURN',
          returnMode: returnPolicy.mode,
          // «دورة الإرجاعات V1»: the window is 14 days and returning in the
          // branch is free - whatever the request said.
          returnWindowDays:
            returnPolicy.mode !== 'NO_RETURN' ? RETURN_WINDOW_DAYS : null,
          returnFeeIls:
            returnPolicy.mode === 'REFUND_ONLY' || returnPolicy.mode === 'BOTH'
              ? 0
              : null,
          exchangeFeeIls:
            returnPolicy.mode === 'EXCHANGE_ONLY' ||
            returnPolicy.mode === 'BOTH'
              ? returnPolicy.exchange_fee_ils!
              : null,
          returnPolicyUpdatedAt: new Date(),
        },
      });
      await tx.vendorUser.create({
        data: { userId: user.id, vendorId: created.id, role: 'OWNER' },
      });
      // Sprint 8 round 2 review fix (RB-STOREF-004, PDR-013): the
      // approved product decision requires applicable_categories at
      // REGISTRATION, not merely before publish - created in the SAME
      // transaction as the vendor row itself, so there is never a
      // moment where a newly-accepted vendor exists with zero
      // categories (unlike a pre-existing/historical vendor, which
      // this migration deliberately never touches - see the owner-only
      // GET/PUT endpoint on StorefrontController for editing this
      // afterward, and the storefront-publish gate that still backstops
      // any vendor, old or new, that somehow reaches publish with none).
      await tx.vendorApplicableCategory.createMany({
        data: dto.applicable_categories.map((category) => ({
          vendorId: created.id,
          category,
        })),
      });
      // Sprint 3 review round 4: createMany() only returns a row count,
      // not the created rows - the response body (which must include
      // each branch's id) can't be built from it without a *separate*,
      // post-transaction findMany(), which is exactly what left this
      // endpoint unable to call IdempotencyCompletionService.complete()
      // from inside the transaction. Individual create() calls give
      // back each row, so the full response can be assembled - and the
      // completion recorded - before the transaction ever commits.
      const branches = await Promise.all(
        dto.branches.map((branch) =>
          tx.storeBranch.create({
            data: {
              vendorId: created.id,
              name: branch.name,
              isPhysical: branch.is_physical,
              lat: branch.lat,
              lng: branch.lng,
            },
          }),
        ),
      );
      await this.auditLog.record(
        {
          actorId: user.id,
          correlationId: req.correlationId,
          action: 'vendor.applied',
          entityType: 'Vendor',
          entityId: created.id,
          afterState: { legalName: created.legalName, status: created.status },
        },
        tx,
      );

      const body = {
        id: created.id,
        legal_name: created.legalName,
        status: created.status,
        store_type: created.storeType,
        branches: branches.map((b) => ({
          id: b.id,
          name: b.name,
          is_physical: b.isPhysical,
          lat: b.lat,
          lng: b.lng,
        })),
        applicable_categories: dto.applicable_categories,
      };
      await this.idempotencyCompletion.complete(
        tx,
        req.idempotencyClaimId,
        body,
        201,
      );
      return body;
    });
  }

  // Sprint 4 (RB-ROLE-004, PDR-009): the first real, testable
  // application of VendorMembershipGuard's branch-scoping - an OWNER
  // sees every branch under their vendor; a BRANCH_EMPLOYEE sees only
  // their own assigned branch, never a sibling branch of the same
  // vendor. No :branchId param on this route, so the guard only checks
  // plain membership here; the employee-scoping is this handler's own
  // job below (mirrors how the guard is documented to work).
  @Get(':vendorId/branches')
  @UseGuards(VendorMembershipGuard)
  async listBranches(
    @Param('vendorId') vendorId: string,
    @CurrentVendorMembership() membership: VendorMembership,
  ) {
    const branches = await this.prisma.storeBranch.findMany({
      where: {
        vendorId,
        ...(membership.role === 'BRANCH_EMPLOYEE'
          ? { id: membership.branchId! }
          : {}),
      },
      orderBy: { createdAt: 'asc' },
    });
    return branches.map(branchSummaryDto);
  }

  // Same guard, but this route *does* have a :branchId param, so
  // VendorMembershipGuard itself already refuses a BRANCH_EMPLOYEE
  // whose own branchId doesn't match it - see the guard's own doc
  // comment. Nothing else to check here beyond that.
  @Get(':vendorId/branches/:branchId')
  @UseGuards(VendorMembershipGuard)
  async getBranch(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
  ) {
    const branch = await this.prisma.storeBranch.findUnique({
      where: { id: branchId },
    });
    if (!branch || branch.vendorId !== vendorId) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch not found for this vendor',
      });
    }
    return branchSummaryDto(branch);
  }

  // Sprint 18b (G-ON-07, FR-VEND-006): adding a branch AFTER the
  // initial application - the original CreateBranchDto flow
  // (POST /vendors) stays completely untouched. Always physical
  // (forced below, never trusted from the body), starts PENDING - it
  // then goes through the EXACT SAME verification-evidence/
  // verification-decision endpoints as any original branch (now
  // extended to also accept a vendor already ACTIVE - see that
  // controller's own comment). DENY under vendor suspension - this is
  // genuinely new operational footprint, the same reasoning that
  // already blocks new-offer-creation on a suspended store.
  @Post(':vendorId/branches')
  @UseGuards(VendorMembershipGuard)
  @RequireVendorRole('OWNER')
  @BlockWhenSuspended()
  @UseInterceptors(IdempotencyInterceptor)
  async addBranch(
    @Param('vendorId') vendorId: string,
    @Body() dto: CreateNewBranchDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    const vendor = await this.prisma.vendor.findUniqueOrThrow({
      where: { id: vendorId },
    });
    if (vendor.storeType === 'ONLINE_ONLY') {
      throw new ConflictException({
        code: 'STORE_TYPE_HAS_NO_BRANCHES',
        message:
          'An ONLINE_ONLY store has no physical branches - see its own hidden warehouse instead',
      });
    }
    if (vendor.status !== 'ACTIVE') {
      throw new ConflictException({
        code: 'SUBSCRIPTION_INACTIVE',
        message: 'An active subscription is required to add a branch',
      });
    }

    const body = await this.prisma.$transaction(async (tx) => {
      const branch = await tx.storeBranch.create({
        data: {
          vendorId,
          name: dto.name,
          isPhysical: true,
          lat: dto.lat,
          lng: dto.lng,
        },
      });
      await this.auditLog.record(
        {
          actorId: user.id,
          correlationId: req.correlationId,
          action: 'store_branch.added',
          entityType: 'StoreBranch',
          entityId: branch.id,
          afterState: branchSummaryDto(branch),
        },
        tx,
      );
      const responseBody = branchSummaryDto(branch);
      await this.idempotencyCompletion.complete(
        tx,
        req.idempotencyClaimId,
        responseBody,
        201,
      );
      return responseBody;
    });
    return body;
  }

  // Sprint 18b (G-ON-07): long-term retirement, never a delete, no
  // unarchive. Four rejection checks, in this order, each closing a
  // specific real inconsistency an archive could otherwise leave
  // behind:
  //  1. A live CheckoutReservationItem at this branch - a customer
  //     mid-checkout must not have the branch vanish under them.
  //  2. A non-terminal BranchOrder at this branch - an order still in
  //     progress must complete normally; archive is for a branch with
  //     nothing left running, not a way to abandon one.
  //  3. An ACTIVE BRANCH_EMPLOYEE still assigned here - never leave a
  //     working membership pointing at a retired branch; transfer or
  //     suspend them first.
  //  4. PENDING verification evidence actually awaiting a decision
  //     (verificationStatus PENDING AND evidenceRevision >= 1 - a
  //     brand-new PENDING branch that never had evidence submitted,
  //     or one sitting at RESUBMISSION_REQUESTED, is NOT this case and
  //     may be archived) - never leave a reviewer's queue holding a
  //     decision for a branch that no longer operates.
  // All four read fresh under the SAME branch-operational-status
  // advisory lock submitEvidence()/decide() also take on this exact
  // (vendorId, branchId) - see that lock's own comment for why a
  // plain pre-transaction read is not enough here.
  // Allowed while the VENDOR itself is suspended - archiving reduces
  // operational footprint rather than expanding it, matching this
  // route's own ALLOW classification in vendor-route-classification.ts
  // (unlike addBranch() above, which stays DENY there). Only
  // @BlockWhenBranchArchived() applies, to refuse archiving an
  // already-archived branch a second time.
  @Post(':vendorId/branches/:branchId/archive')
  @HttpCode(200)
  @UseGuards(VendorMembershipGuard)
  @RequireVendorRole('OWNER')
  @BlockWhenBranchArchived()
  @UseInterceptors(IdempotencyInterceptor)
  async archiveBranch(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    const branch = await this.prisma.storeBranch.findUnique({
      where: { id: branchId },
    });
    if (!branch || branch.vendorId !== vendorId) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch not found for this vendor',
      });
    }

    const body = await this.prisma.$transaction(async (tx) => {
      await lockBranchOperationalStatus(tx, vendorId, branchId);
      const freshBranch = await tx.storeBranch.findUniqueOrThrow({
        where: { id: branchId },
      });
      if (freshBranch.archivedAt !== null) {
        throw new ConflictException({
          code: 'BRANCH_ARCHIVED',
          message: 'This branch is already archived',
        });
      }

      const liveReservation = await tx.checkoutReservationItem.findFirst({
        where: { branchId, reservation: { expiresAt: { gt: new Date() } } },
        select: { id: true },
      });
      if (liveReservation) {
        throw new ConflictException({
          code: 'BRANCH_HAS_LIVE_RESERVATIONS',
          message:
            'This branch has live customer reservations and cannot be archived yet',
        });
      }

      const activeOrder = await tx.branchOrder.findFirst({
        where: {
          branchId,
          status: { notIn: ['COMPLETED', 'CANCELLED', 'REFUNDED'] },
        },
        select: { id: true },
      });
      if (activeOrder) {
        throw new ConflictException({
          code: 'BRANCH_HAS_ACTIVE_ORDERS',
          message:
            'This branch has non-terminal orders and cannot be archived yet',
        });
      }

      const activeStaff = await tx.vendorUser.findFirst({
        where: { branchId, role: 'BRANCH_EMPLOYEE', status: 'ACTIVE' },
        select: { id: true },
      });
      if (activeStaff) {
        throw new ConflictException({
          code: 'BRANCH_HAS_ACTIVE_STAFF',
          message:
            'This branch has an active staff member assigned - transfer or suspend them first',
        });
      }

      // Sprint 21b (review-round requirement §1): a live exchange
      // reservation already holds real BranchStock.reservedQuantity at
      // this exact branch - archiving it now would leave that
      // reservation pointing at a branch no customer/staff can ever
      // redeem at again. Checked under the SAME lock approveReturn()/
      // redeem() themselves take on this branch, so whichever side
      // commits first deterministically wins (barrier-proven both
      // directions).
      const activeExchangeReservation = await tx.return.findFirst({
        where: {
          desiredOutcome: 'EXCHANGE',
          replacementBranchId: branchId,
          status: 'APPROVED_AWAITING_DROPOFF',
        },
        select: { id: true },
      });
      if (activeExchangeReservation) {
        throw new ConflictException({
          code: 'BRANCH_HAS_ACTIVE_EXCHANGE_RESERVATION',
          message:
            'This branch has a live exchange reservation and cannot be archived yet',
        });
      }

      if (
        freshBranch.verificationStatus === 'PENDING' &&
        freshBranch.evidenceRevision >= 1
      ) {
        throw new ConflictException({
          code: 'BRANCH_HAS_PENDING_VERIFICATION_EVIDENCE',
          message:
            'This branch has verification evidence awaiting a reviewer decision and cannot be archived yet',
        });
      }

      const updated = await tx.storeBranch.update({
        where: { id: branchId },
        data: { archivedAt: new Date() },
      });
      await this.auditLog.record(
        {
          actorId: user.id,
          correlationId: req.correlationId,
          action: 'store_branch.archived',
          entityType: 'StoreBranch',
          entityId: branchId,
          beforeState: branchSummaryDto(freshBranch),
          afterState: branchSummaryDto(updated),
        },
        tx,
      );
      const responseBody = branchSummaryDto(updated);
      await this.idempotencyCompletion.complete(
        tx,
        req.idempotencyClaimId,
        responseBody,
        200,
      );
      return responseBody;
    });
    return body;
  }

  // Sprint 4 (RB-ROLE-002, PDR-008/009): owner-only ("staff" is store
  // configuration - PDR-009 explicitly lists it among what an employee
  // may never touch). Creates the StaffInvite record and issues the
  // OTP in the same transaction/flow as every other "prove phone
  // ownership" step this codebase has (AuthController.requestOtp's
  // STAFF_INVITE branch is what actually sends it, gated on this row
  // existing - see that method's comment).
  @Post(':vendorId/branches/:branchId/staff-invites')
  @HttpCode(201)
  @UseGuards(VendorMembershipGuard)
  @RequireVendorRole('OWNER')
  @BlockWhenBranchArchived()
  @UseInterceptors(IdempotencyInterceptor)
  async inviteStaff(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: InviteStaffDto,
    @Req() req: Request,
  ) {
    const branch = await this.prisma.storeBranch.findUnique({
      where: { id: branchId },
    });
    if (!branch || branch.vendorId !== vendorId) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch not found for this vendor',
      });
    }
    // Sprint 18b: fast, non-authoritative fail-fast - see the real,
    // lock-guaranteed re-check inside the transaction below for why
    // this alone cannot be trusted (a concurrent archive could commit
    // between this read and the transaction's own). Archived-only:
    // staff are routinely invited to a branch well before its
    // verification completes (every onboarding flow does this) - that
    // is unrelated, pre-existing behaviour this sprint does not touch.
    if (branch.archivedAt !== null) {
      throw new ConflictException({
        code: 'BRANCH_NOT_AVAILABLE_FOR_STAFF',
        message: 'This branch is archived - staff cannot be invited to it',
      });
    }

    // Fast, friendly, non-authoritative fail-fast for the common case -
    // avoids starting a transaction/lock at all for a request that's
    // obviously going to be rejected. Not load-bearing for correctness
    // on its own; see the fresh re-checks under the advisory lock
    // below, which are what actually close every race this method's
    // own review-round comments describe.
    const existingMember = await this.prisma.vendorUser.findFirst({
      where: { vendorId, user: { phone: dto.phone } },
    });
    if (existingMember) {
      throw new ForbiddenException({
        code: 'ALREADY_VENDOR_MEMBER',
        message:
          'This phone number already belongs to a member of this vendor account',
      });
    }
    // Review-round finding (round 4): PDR-008/SRS Part 3 G.0 - a
    // BRANCH_EMPLOYEE is assigned to one branch *at a time*, across
    // every vendor, not just within this one. Distinct from
    // ALREADY_VENDOR_MEMBER above, which only covers *this* vendor;
    // this covers the phone already being staff *anywhere else*.
    const existingEmployeeElsewhere = await this.prisma.vendorUser.findFirst({
      where: { role: 'BRANCH_EMPLOYEE', user: { phone: dto.phone } },
    });
    if (existingEmployeeElsewhere) {
      throw new ForbiddenException({
        code: 'EMPLOYEE_ALREADY_ASSIGNED',
        message:
          'This phone number is already assigned as a branch employee elsewhere - reassignment is not supported yet',
      });
    }
    // Global, not vendor-scoped (round 4): acceptStaffInvite() has no
    // invite_id parameter and resolves "the" invite for a phone by a
    // plain most-recent-PENDING lookup - two PENDING invites for the
    // same phone from different vendors would make that ambiguous.
    const existingPending = await this.prisma.staffInvite.findFirst({
      where: { phone: dto.phone, status: 'PENDING' },
    });
    if (existingPending) {
      throw new ConflictException({
        code: 'STAFF_INVITE_ALREADY_PENDING',
        message: 'This phone number already has a pending staff invite',
      });
    }

    let body;
    try {
      body = await this.prisma.$transaction(async (tx) => {
        // Review-round finding (round 3, widened in round 4): a
        // Postgres advisory lock keyed by the phone number itself -
        // not a row lock on this one vendor - so it serializes against
        // *every* concurrent inviteStaff()/acceptStaffInvite() call for
        // this exact phone, regardless of which vendor(s) are
        // involved. A vendor-row lock (this method's round-3 version)
        // only closed the race within a single vendor; PDR-008's
        // cross-vendor employee-uniqueness invariant (added round 4)
        // needs the wider key, since two concurrent inviteStaff() calls
        // for two *different* vendors would otherwise never contend on
        // the same row at all and could both pass their pre-checks
        // before either commits. $executeRaw, not $queryRaw:
        // pg_advisory_xact_lock() returns void, which $queryRaw can't
        // deserialize (see categories.controller.ts for the same
        // pattern/note).
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('finalpro:staff_invite:' || ${dto.phone}))`;

        // Sprint 18b (review-round finding): the fast pre-check above
        // is not enough - the branch could be archived in the moment
        // between that read and this transaction's own start. Real
        // guarantee: lock this exact (vendorId, branchId), then read
        // StoreBranch fresh under it, before ever creating the invite.
        await lockBranchOperationalStatus(tx, vendorId, branchId);
        const freshBranch = await tx.storeBranch.findUniqueOrThrow({
          where: { id: branchId },
        });
        if (freshBranch.archivedAt !== null) {
          throw new ConflictException({
            code: 'BRANCH_NOT_AVAILABLE_FOR_STAFF',
            message: 'This branch is archived - staff cannot be invited to it',
          });
        }

        const freshMember = await tx.vendorUser.findFirst({
          where: { vendorId, user: { phone: dto.phone } },
        });
        if (freshMember) {
          throw new ForbiddenException({
            code: 'ALREADY_VENDOR_MEMBER',
            message:
              'This phone number already belongs to a member of this vendor account',
          });
        }
        const freshEmployeeElsewhere = await tx.vendorUser.findFirst({
          where: { role: 'BRANCH_EMPLOYEE', user: { phone: dto.phone } },
        });
        if (freshEmployeeElsewhere) {
          throw new ForbiddenException({
            code: 'EMPLOYEE_ALREADY_ASSIGNED',
            message:
              'This phone number is already assigned as a branch employee elsewhere - reassignment is not supported yet',
          });
        }
        const freshPending = await tx.staffInvite.findFirst({
          where: { phone: dto.phone, status: 'PENDING' },
        });
        if (freshPending) {
          throw new ConflictException({
            code: 'STAFF_INVITE_ALREADY_PENDING',
            message: 'This phone number already has a pending staff invite',
          });
        }

        const invite = await tx.staffInvite.create({
          data: {
            vendorId,
            branchId,
            phone: dto.phone,
            invitedById: user.id,
            expiresAt: new Date(Date.now() + STAFF_INVITE_TTL_MS),
          },
        });
        await this.auditLog.record(
          {
            actorId: user.id,
            correlationId: req.correlationId,
            action: 'staff_invite.created',
            entityType: 'StaffInvite',
            entityId: invite.id,
            afterState: {
              vendor_id: vendorId,
              branch_id: branchId,
              phone: dto.phone,
            },
          },
          tx,
        );

        const responseBody = {
          id: invite.id,
          vendor_id: vendorId,
          branch_id: branchId,
          phone: invite.phone,
          status: invite.status,
          expires_at: invite.expiresAt.toISOString(),
        };
        await this.idempotencyCompletion.complete(
          tx,
          req.idempotencyClaimId,
          responseBody,
          201,
        );
        return responseBody;
      });
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        throw new ConflictException({
          code: 'STAFF_INVITE_ALREADY_PENDING',
          message: 'This phone number already has a pending staff invite',
        });
      }
      throw err;
    }

    // Issued after the transaction commits - OtpService.issue() writes
    // through the top-level PrismaService, not this method's `tx`, so it
    // can never be part of that same atomic write anyway; the invite
    // row (already durably committed above) is the real source of
    // truth regardless of whether this SMS send succeeds. If it's lost
    // (a transient SMS-provider failure), the invitee's own client can
    // still recover by calling POST /auth/otp/request itself -
    // AuthController.requestOtp()'s STAFF_INVITE branch re-issues for
    // any phone with a real pending invite, not just the first send.
    await this.otp.issue(dto.phone, 'STAFF_INVITE');

    return body;
  }

  // Sprint 15 review-round finding: there was no way for an owner to
  // see an invite's status after the one-time POST response above -
  // reloading the page (or any UI beyond a single-session toast) had
  // no "empty vs. has invites" state to render. Owner-only (staff
  // management is store configuration, PDR-009); explicit `select`
  // (not a full relation `include`) so no OtpCode row, and no
  // sensitive field of the inviting User, can ever leak into this
  // response by accident - see staffInviteSummaryDto below for the
  // exact allow-listed shape.
  @Get(':vendorId/staff-invites')
  @UseGuards(VendorMembershipGuard)
  @RequireVendorRole('OWNER')
  async listStaffInvites(@Param('vendorId') vendorId: string) {
    const invites = await this.prisma.staffInvite.findMany({
      where: { vendorId },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        branchId: true,
        branch: { select: { name: true } },
        phone: true,
        status: true,
        createdAt: true,
        expiresAt: true,
        acceptedAt: true,
      },
    });
    return invites.map(staffInviteSummaryDto);
  }

  // Sprint 5 (RB-STORE-001, PDR-010): any member may read - store type
  // is not on PDR-009's employee-forbidden list (unlike writing it,
  // below), and other Sprint 5 endpoints/tests need a simple way to
  // confirm the current value. vendorSummaryDto() never includes
  // Warehouse - see its own comment.
  @Get(':vendorId')
  @UseGuards(VendorMembershipGuard)
  async getVendor(@Param('vendorId') vendorId: string) {
    const vendor = await this.prisma.vendor.findUnique({
      where: { id: vendorId },
    });
    if (!vendor) {
      throw new NotFoundException({
        code: 'VENDOR_NOT_FOUND',
        message: 'Vendor not found',
      });
    }
    return vendorSummaryDto(vendor);
  }

  // PDR-010/PDR-009: store type is store configuration - owner-only,
  // same as every other store-configuration write in this controller.
  // Naturally idempotent (a PUT of the same value twice is a no-op), so
  // unlike the POST endpoints above this does not need
  // IdempotencyInterceptor - matches CategoriesController's PATCH,
  // the only other pre-existing non-POST mutating endpoint in this
  // codebase.
  @Put(':vendorId/store-type')
  @UseGuards(VendorMembershipGuard)
  @RequireVendorRole('OWNER')
  async updateStoreType(
    @Param('vendorId') vendorId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: UpdateStoreTypeDto,
    @Req() req: Request,
  ) {
    const vendor = await this.prisma.vendor.findUnique({
      where: { id: vendorId },
    });
    if (!vendor) {
      throw new NotFoundException({
        code: 'VENDOR_NOT_FOUND',
        message: 'Vendor not found',
      });
    }

    // Sprint 15 review-round finding: the same store_type/physical-branch
    // invariant apply() enforces at application time must also hold
    // whenever an existing vendor's type changes later - in *both*
    // directions, not just the ONLINE_ONLY one this endpoint originally
    // checked. Read against current branches at the moment of the
    // switch (there is no "add a branch later" endpoint yet - S18 - so
    // this is the only point in this codebase where the count can
    // change today; that future endpoint must repeat this same check).
    const physicalBranchCount = await this.prisma.storeBranch.count({
      where: { vendorId, isPhysical: true },
    });
    if (dto.store_type === 'ONLINE_ONLY' && physicalBranchCount > 0) {
      throw new ConflictException({
        code: 'STORE_TYPE_CONFLICTS_WITH_PHYSICAL_BRANCH',
        message:
          'This vendor has a physical branch - it cannot switch to ONLINE_ONLY without resolving it first',
      });
    }
    if (dto.store_type !== 'ONLINE_ONLY' && physicalBranchCount === 0) {
      throw new ConflictException({
        code: 'STORE_TYPE_REQUIRES_PHYSICAL_BRANCH',
        message:
          'A PHYSICAL or HYBRID store must have at least one physical branch',
      });
    }

    const updated = await this.prisma.vendor.update({
      where: { id: vendorId },
      data: { storeType: dto.store_type },
    });
    await this.auditLog.record({
      actorId: user.id,
      correlationId: req.correlationId,
      action: 'vendor.store_type_updated',
      entityType: 'Vendor',
      entityId: vendorId,
      beforeState: { store_type: vendor.storeType },
      afterState: { store_type: updated.storeType },
    });
    return vendorSummaryDto(updated);
  }

  // Sprint 5 review-round fix (RB-STORE-001, PDR-010): "hidden" means
  // hidden from customers, from a BRANCH_EMPLOYEE, and from anyone who
  // isn't a member at all - it does NOT mean the OWNER can't read back
  // an operational setting they themselves configured. The original
  // version of this endpoint only ever returned a minimal ack with no
  // way to reload the address afterwards, which would have made the
  // warehouse effectively write-only for the one person who is
  // supposed to manage it. Fixed by adding an explicit owner-only GET
  // below; this PUT's own response stays the same minimal ack (that
  // part was never the problem, and the caller who just sent the
  // values doesn't need them echoed back).
  //
  // Deliberately requires storeType to already be ONLINE_ONLY/HYBRID: a
  // warehouse is meaningless for a purely physical store, and this
  // keeps the two fields from silently drifting out of sync.
  //
  // Sprint 15 note (WarehouseVerificationController.submitEvidence()'s
  // own comment has the full reasoning): this plain upsert() never
  // acquires a lock on `vendors` - only on this one `warehouses` row,
  // via whatever row lock Postgres's own UPDATE/INSERT already takes.
  // submitEvidence() locks (vendor, then warehouse via `FOR SHARE`) to
  // take a race-free snapshot; since this method never acquires the
  // *vendor* lock at all, it can never be the "holds warehouse, wants
  // vendor" side of a lock-order cycle with that method - no deadlock
  // is possible between the two by construction. What DOES happen
  // under a race is exactly the intended behaviour: this UPDATE simply
  // blocks until submitEvidence()'s transaction ends, then proceeds
  // normally - see that method's e2e concurrency test.
  @Put(':vendorId/warehouse')
  @UseGuards(VendorMembershipGuard)
  @RequireVendorRole('OWNER')
  async upsertWarehouse(
    @Param('vendorId') vendorId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: UpsertWarehouseDto,
    @Req() req: Request,
  ) {
    const vendor = await this.prisma.vendor.findUnique({
      where: { id: vendorId },
    });
    if (!vendor) {
      throw new NotFoundException({
        code: 'VENDOR_NOT_FOUND',
        message: 'Vendor not found',
      });
    }
    if (vendor.storeType === 'PHYSICAL') {
      throw new BadRequestException({
        code: 'STORE_NOT_ONLINE_CAPABLE',
        message:
          'Set store_type to online_only or hybrid before configuring a warehouse',
      });
    }

    const warehouse = await this.prisma.warehouse.upsert({
      where: { vendorId },
      create: {
        vendorId,
        lat: dto.lat,
        lng: dto.lng,
        addressNote: dto.address_note,
      },
      update: {
        lat: dto.lat,
        lng: dto.lng,
        addressNote: dto.address_note,
      },
    });
    await this.auditLog.record({
      actorId: user.id,
      correlationId: req.correlationId,
      action: 'vendor.warehouse_upserted',
      entityType: 'Warehouse',
      entityId: warehouse.id,
      afterState: { vendor_id: vendorId },
    });
    // Deliberately does NOT echo lat/lng/addressNote back - not a
    // privacy measure (see getWarehouse below, which does return them
    // to the owner), just an unnecessary round-trip: the caller who
    // just sent these values doesn't need them read back in the same
    // response.
    return { id: warehouse.id, vendor_id: warehouse.vendorId };
  }

  // Sprint 5 review-round fix: the owner-only read path upsertWarehouse's
  // own comment refers to - returns the real address fields so a
  // reopened dashboard can actually load what was previously set.
  // VendorMembershipGuard + @RequireVendorRole('OWNER') reject a
  // BRANCH_EMPLOYEE (VENDOR_ROLE_FORBIDDEN) and a non-member
  // (NOT_VENDOR_MEMBER) the same way every other owner-only route here
  // does; this is never wired into vendorSummaryDto() or any other
  // public/general-membership endpoint.
  @Get(':vendorId/warehouse')
  @UseGuards(VendorMembershipGuard)
  @RequireVendorRole('OWNER')
  async getWarehouse(@Param('vendorId') vendorId: string) {
    const warehouse = await this.prisma.warehouse.findUnique({
      where: { vendorId },
    });
    if (!warehouse) {
      throw new NotFoundException({
        code: 'WAREHOUSE_NOT_FOUND',
        message: 'This vendor has not configured a warehouse yet',
      });
    }
    return warehouseDto(warehouse);
  }

  @Post(':vendorId/pickup-points')
  @HttpCode(201)
  @UseGuards(VendorMembershipGuard)
  @RequireVendorRole('OWNER')
  @UseInterceptors(IdempotencyInterceptor)
  async createPickupPoint(
    @Param('vendorId') vendorId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreatePickupPointDto,
    @Req() req: Request,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const point = await tx.pickupPoint.create({
        data: {
          vendorId,
          name: dto.name,
          lat: dto.lat,
          lng: dto.lng,
          addressNote: dto.address_note,
        },
      });
      await this.auditLog.record(
        {
          actorId: user.id,
          correlationId: req.correlationId,
          action: 'pickup_point.created',
          entityType: 'PickupPoint',
          entityId: point.id,
          afterState: pickupPointDto(point),
        },
        tx,
      );

      const body = pickupPointDto(point);
      await this.idempotencyCompletion.complete(
        tx,
        req.idempotencyClaimId,
        body,
        201,
      );
      return body;
    });
  }

  // Any member may list/read - not on PDR-009's employee-forbidden list
  // (only creating/managing store configuration is owner-only). No
  // public/unauthenticated read path exists yet - RB-STORE-001 is the
  // data model plus owner-facing CRUD; the customer-facing pickup
  // *workflow* (public listing, slot booking) is explicitly out of
  // Sprint 5 scope.
  @Get(':vendorId/pickup-points')
  @UseGuards(VendorMembershipGuard)
  async listPickupPoints(@Param('vendorId') vendorId: string) {
    const points = await this.prisma.pickupPoint.findMany({
      where: { vendorId },
      orderBy: { createdAt: 'asc' },
    });
    return points.map(pickupPointDto);
  }

  @Get(':vendorId/pickup-points/:pickupPointId')
  @UseGuards(VendorMembershipGuard)
  async getPickupPoint(
    @Param('vendorId') vendorId: string,
    @Param('pickupPointId') pickupPointId: string,
  ) {
    const point = await this.prisma.pickupPoint.findUnique({
      where: { id: pickupPointId },
    });
    if (!point || point.vendorId !== vendorId) {
      throw new NotFoundException({
        code: 'PICKUP_POINT_NOT_FOUND',
        message: 'Pickup point not found for this vendor',
      });
    }
    return pickupPointDto(point);
  }

  // Sprint 5 (RB-STORE-002, PDR-022): any member may read. A region
  // with no row is reported enabled=true - see VendorDeliveryZone's
  // schema comment for the lazy-default convention this follows.
  @Get(':vendorId/delivery-zones')
  @UseGuards(VendorMembershipGuard)
  async listDeliveryZones(@Param('vendorId') vendorId: string) {
    const rows = await this.prisma.vendorDeliveryZone.findMany({
      where: { vendorId },
    });
    const byRegion = new Map(rows.map((r) => [r.region, r]));
    return ALL_DELIVERY_ZONE_REGIONS.map((region) => {
      const row = byRegion.get(region);
      return {
        region,
        enabled: row?.enabled ?? true,
        // Sprint 10 (RB-ORD-003): null until an owner explicitly sets
        // one - never defaulted, since checkout must never charge (or
        // silently waive) a fee nobody actually configured.
        fee: row?.fee != null ? Number(row.fee) : null,
      };
    });
  }

  // Owner-only write (store-wide delivery configuration, PDR-009).
  // Naturally idempotent (see updateStoreType's own note) - no
  // IdempotencyInterceptor needed.
  @Put(':vendorId/delivery-zones/:region')
  @UseGuards(VendorMembershipGuard)
  @RequireVendorRole('OWNER')
  async updateDeliveryZone(
    @Param('vendorId') vendorId: string,
    @Param('region') region: string,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: UpdateDeliveryZoneDto,
    @Req() req: Request,
  ) {
    if (!ALL_DELIVERY_ZONE_REGIONS.includes(region as DeliveryZoneRegion)) {
      throw new BadRequestException({
        code: 'INVALID_DELIVERY_ZONE_REGION',
        message: `region must be one of ${ALL_DELIVERY_ZONE_REGIONS.join(', ')}`,
      });
    }
    const typedRegion = region as DeliveryZoneRegion;

    // dto.fee omitted -> leave any previously-set fee untouched (a
    // toggle of `enabled` alone must never silently wipe out a price
    // the owner already configured).
    const zone = await this.prisma.vendorDeliveryZone.upsert({
      where: { vendorId_region: { vendorId, region: typedRegion } },
      create: {
        vendorId,
        region: typedRegion,
        enabled: dto.enabled,
        fee: dto.fee,
      },
      update: {
        enabled: dto.enabled,
        ...(dto.fee !== undefined ? { fee: dto.fee } : {}),
      },
    });
    await this.auditLog.record({
      actorId: user.id,
      correlationId: req.correlationId,
      action: 'vendor_delivery_zone.updated',
      entityType: 'VendorDeliveryZone',
      entityId: zone.id,
      afterState: {
        region: zone.region,
        enabled: zone.enabled,
        fee: zone.fee != null ? Number(zone.fee) : null,
      },
    });
    return {
      region: zone.region,
      enabled: zone.enabled,
      fee: zone.fee != null ? Number(zone.fee) : null,
    };
  }
}
