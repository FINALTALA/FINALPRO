import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  Logger,
  NotFoundException,
  Param,
  Patch,
  Post,
  Req,
  UnauthorizedException,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { Request } from 'express';
import { Throttle } from '@nestjs/throttler';
import * as bcrypt from 'bcryptjs';
import { RedisService } from '../redis/redis.service';
import { revokeWorkspacesForSession } from '../auth/workspace-session';
import { lockCustomerCheckout } from '../checkout/reservation-customer-lock.util';
import {
  lockReservationRowIfExists,
  releaseReservationItemHolds,
} from '../checkout/stock-lock.util';
import { ChangePasswordDto } from './dto/change-password.dto';
import { AuditLogService } from '../audit/audit-log.service';
import { CurrentUser } from '../auth/current-user.decorator';
import { loginRequiredResponse } from '../auth/login-required-response.util';
import { PhoneVerificationService } from '../auth/phone-verification.service';
import {
  AuthenticatedUser,
  SessionAuthGuard,
} from '../auth/session-auth.guard';
import { SessionService } from '../auth/session.service';
import {
  lockCustomerAddressState,
  lockVendorRowsSorted,
} from '../common/customer-account-lock.util';
import { IdempotencyCompletionService } from '../common/idempotency/idempotency-completion.service';
import { IdempotencyInterceptor } from '../common/idempotency/idempotency.interceptor';
import { Prisma } from '../../generated/prisma/client';
import { TERMINAL_BRANCH_ORDER_STATUSES } from '../orders/branch-order-state-machine';
import { PrismaService } from '../prisma/prisma.service';
import { CreateAddressDto } from './dto/create-address.dto';
import { PatchAddressDto } from './dto/patch-address.dto';
import { PatchMeDto } from './dto/patch-me.dto';
import { ACCOUNT_RECOVERY_WINDOW_MS } from '../common/account-erasure';

/** «أمان حساب المتسوقة»: a return still in progress (or still disputable /
 * escalated) - an account with one is not closed. */
const OPEN_RETURN_STATUSES = [
  'REQUESTED',
  'APPROVED_AWAITING_DROPOFF',
  'RECEIVED',
  'AWAITING_OWNER_DECISION',
  'REFUND_PROCESSING',
  'REJECTED',
  'ESCALATED',
] as const;

const PHONE_CHANGE_IDEMPOTENCY_TTL_MS = 5 * 60 * 1000; // same short window as OTP-verify-adjacent endpoints

@Controller('customers/me')
@UseGuards(SessionAuthGuard)
export class CustomersController {
  private readonly logger = new Logger(CustomersController.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLog: AuditLogService,
    private readonly sessions: SessionService,
    private readonly phoneVerification: PhoneVerificationService,
    private readonly idempotencyCompletion: IdempotencyCompletionService,
    private readonly redis: RedisService,
  ) {}

  /**
   * «أمان حساب المتسوقة» (2026-12-04): ends every OTHER session of this
   * account (their store / platform workspaces with them) and keeps the
   * one making the request. The new session version is committed first,
   * so a session Redis fails to delete is still refused by the guard.
   */
  private async endOtherSessions(
    userId: string,
    keepToken: string,
    newSessionVersion: number,
  ): Promise<number> {
    const others = (await this.sessions.tokensOf(userId)).filter(
      (t) => t !== keepToken,
    );
    for (const token of others) {
      await revokeWorkspacesForSession(this.redis, token);
    }
    return this.sessions.revokeOthers(userId, keepToken, newSessionVersion);
  }

  /**
   * «أمان حساب المتسوقة» (2026-12-04): change the password from inside the
   * account. A wrong current password gets one plain refusal (the same
   * whatever is wrong, never which part) and is audited; 5 tries a minute.
   * On success: this session stays signed in, every other session of the
   * account ends. A shopping route: refused inside a workspace
   * (SHOPPING_REQUIRED), like every customers/me route.
   */
  @Post('password')
  @HttpCode(200)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async changePassword(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: ChangePasswordDto,
    @Req() req: Request,
  ) {
    const account = await this.prisma.user.findUniqueOrThrow({
      where: { id: user.id },
      select: { passwordHash: true },
    });
    const matches = await bcrypt.compare(
      dto.current_password,
      account.passwordHash,
    );
    if (!matches) {
      await this.auditLog.record({
        actorId: user.id,
        correlationId: req.correlationId,
        action: 'user.password_change_refused',
        entityType: 'User',
        entityId: user.id,
      });
      throw new BadRequestException({
        code: 'PASSWORD_CHANGE_REFUSED',
        message: 'The password could not be changed - check it and try again',
      });
    }
    const passwordHash = await bcrypt.hash(dto.new_password, 10);
    const updated = await this.prisma.$transaction(async (tx) => {
      const row = await tx.user.update({
        where: { id: user.id },
        data: { passwordHash, sessionVersion: { increment: 1 } },
        select: { sessionVersion: true },
      });
      await this.auditLog.record(
        {
          actorId: user.id,
          correlationId: req.correlationId,
          action: 'user.password_changed',
          entityType: 'User',
          entityId: user.id,
        },
        tx,
      );
      return row;
    });
    const ended = await this.endOtherSessions(
      user.id,
      req.sessionToken!,
      updated.sessionVersion,
    );
    return { password_changed: true, other_sessions_ended: ended };
  }

  /**
   * «تسجيل الخروج من كل الأجهزة» (2026-12-04): every other session of this
   * account ends; this one stays. Audited (how many, never which).
   */
  @Post('sessions/end-others')
  @HttpCode(200)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async endOthers(@CurrentUser() user: AuthenticatedUser, @Req() req: Request) {
    const updated = await this.prisma.$transaction(async (tx) => {
      const row = await tx.user.update({
        where: { id: user.id },
        data: { sessionVersion: { increment: 1 } },
        select: { sessionVersion: true },
      });
      await this.auditLog.record(
        {
          actorId: user.id,
          correlationId: req.correlationId,
          action: 'user.other_sessions_ended',
          entityType: 'User',
          entityId: user.id,
        },
        tx,
      );
      return row;
    });
    const ended = await this.endOtherSessions(
      user.id,
      req.sessionToken!,
      updated.sessionVersion,
    );
    return { other_sessions_ended: ended };
  }

  @Get()
  async me(@CurrentUser() user: AuthenticatedUser) {
    // Reads the account itself, not its CustomerProfile: a platform
    // staff account created out of band (seed-platform-staff.ts) has no
    // CustomerProfile, and AppShell asks for this on every page. The
    // profile only supplies display_name, which is null without one.
    const account = await this.prisma.user.findUnique({
      where: { id: user.id },
      select: {
        id: true,
        phone: true,
        email: true,
        languagePref: true,
        phoneVerifiedAt: true,
        emailVerifiedAt: true,
        customerProfile: { select: { displayName: true } },
      },
    });
    if (!account) {
      throw new UnauthorizedException();
    }
    return {
      id: account.id,
      phone: account.phone,
      email: account.email,
      language_pref: account.languagePref,
      phone_verified_at: account.phoneVerifiedAt?.toISOString() ?? null,
      display_name: account.customerProfile?.displayName ?? null,
      // «هوية البريد»: an account from before email sign-in (phone +
      // password) has no confirmed email yet and is asked to add one.
      email_verified: account.emailVerifiedAt !== null,
      email_verified_at: account.emailVerifiedAt?.toISOString() ?? null,
      needs_email: account.emailVerifiedAt === null,
    };
  }

  // Sprint 22 (FR-AUTH-006/009): the one generic PATCH SRS Part 4 names
  // literally. Both kinds of change can be requested in the same call.
  //
  // Review-round fix: when `phone` is present, language_pref/display_name
  // are NOT written in their own separate, earlier transaction anymore -
  // that let a request which later failed phone verification (or hit
  // PHONE_ALREADY_REGISTERED) still durably commit the language/name
  // change, a partial success behind an error response. Now every field
  // in the SAME request commits in ONE transaction with the phone
  // change (or none of them do). When `phone` is absent, language_pref/
  // display_name still write immediately in their own transaction -
  // there is no OTP step for them to lose atomicity with.
  @Patch()
  @HttpCode(200)
  @UseInterceptors(IdempotencyInterceptor)
  async patchMe(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: PatchMeDto,
    @Req() req: Request,
  ) {
    // display_name lives on CustomerProfile. A platform staff account
    // without one is refused before anything is written (and before a
    // phone-change token is consumed), so the request never half-
    // succeeds; it is never given a profile here. language_pref and
    // phone are User fields and work without a profile.
    if (dto.display_name !== undefined) {
      const hasProfile = await this.prisma.customerProfile.count({
        where: { userId: user.id },
      });
      if (!hasProfile) {
        throw new ForbiddenException({
          code: 'CUSTOMER_PROFILE_REQUIRED',
          message: 'This account has no customer profile to name',
        });
      }
    }

    if (dto.phone === undefined) {
      if (dto.language_pref !== undefined || dto.display_name !== undefined) {
        await this.prisma.$transaction(async (tx) => {
          if (dto.language_pref !== undefined) {
            await tx.user.update({
              where: { id: user.id },
              data: { languagePref: dto.language_pref },
            });
          }
          if (dto.display_name !== undefined) {
            await tx.customerProfile.update({
              where: { userId: user.id },
              data: { displayName: dto.display_name },
            });
          }
        });
      }

      const account = await this.prisma.user.findUnique({
        where: { id: user.id },
        select: {
          id: true,
          phone: true,
          languagePref: true,
          customerProfile: { select: { displayName: true } },
        },
      });
      if (!account) {
        throw new UnauthorizedException();
      }
      return {
        id: account.id,
        phone: account.phone,
        language_pref: account.languagePref,
        display_name: account.customerProfile?.displayName ?? null,
        session_token: null,
        session_status: null,
      };
    }

    // Phone change: verification_token is guaranteed present by
    // PatchMeDto's own @ValidateIf (phone present => token required).
    // The token proves ownership of the NEW phone (OTP was issued to
    // and verified against dto.phone itself, not the account's
    // current one) - the already-valid session already proves this is
    // the account holder.
    const verification = await this.phoneVerification.consume(
      dto.verification_token!,
    );
    if (
      !verification ||
      verification.phone !== dto.phone ||
      verification.purpose !== 'PHONE_CHANGE'
    ) {
      throw new BadRequestException({
        code: 'PHONE_NOT_VERIFIED',
        message:
          'This phone number has not been OTP-verified for a phone change, or the verification has expired',
      });
    }

    // Review-round requirement: verification_token lives in Redis, not
    // Postgres - consumed above, before this transaction, the same
    // non-atomic-but-accepted sequence register()/reactivateConfirm()
    // already use. If the transaction below fails for any reason -
    // including language_pref/display_name's own writes, now folded in
    // here - NONE of phone/language_pref/display_name changes; the
    // caller sees a clean error with no partial effect, and this
    // consumed token is simply gone (request a fresh OTP and retry).
    let updatedUser: {
      id: string;
      phone: string;
      phoneVerifiedAt: Date | null;
      sessionVersion: number;
    };
    try {
      updatedUser = await this.prisma.$transaction(async (tx) => {
        const updated = await tx.user.update({
          where: { id: user.id },
          data: {
            phone: dto.phone,
            phoneVerifiedAt: new Date(),
            sessionVersion: { increment: 1 },
            ...(dto.language_pref !== undefined
              ? { languagePref: dto.language_pref }
              : {}),
          },
        });
        if (dto.display_name !== undefined) {
          await tx.customerProfile.update({
            where: { userId: user.id },
            data: { displayName: dto.display_name },
          });
        }
        await this.auditLog.record(
          {
            actorId: user.id,
            correlationId: req.correlationId,
            action: 'user.phone_changed',
            entityType: 'User',
            entityId: user.id,
          },
          tx,
        );
        // Durable, always-replayable response from inside this
        // transaction - session issuance below is a pure best-effort
        // enhancement on an already-committed outcome, never a
        // condition of it (same discipline as confirmPasswordReset()/
        // reactivateConfirm()).
        await this.idempotencyCompletion.complete(
          tx,
          req.idempotencyClaimId,
          {
            id: user.id,
            phone: updated.phone,
            ...loginRequiredResponse({ phone_change_completed: true as const }),
          },
          200,
          PHONE_CHANGE_IDEMPOTENCY_TTL_MS,
        );
        return updated;
      });
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        throw new ConflictException({
          code: 'PHONE_ALREADY_REGISTERED',
          message: 'An account with this phone number already exists',
        });
      }
      throw err;
    }

    let responseBody: {
      id: string;
      phone: string;
      phone_change_completed: true;
      session_token: string | null;
      session_status: 'LOGIN_REQUIRED' | 'ISSUED';
    } = {
      id: updatedUser.id,
      phone: updatedUser.phone,
      ...loginRequiredResponse({ phone_change_completed: true as const }),
    };
    try {
      const token = await this.sessions.create({
        userId: updatedUser.id,
        phone: updatedUser.phone,
        phoneVerifiedAt: updatedUser.phoneVerifiedAt?.toISOString() ?? null,
        sessionVersion: updatedUser.sessionVersion,
      });
      const issued = {
        id: updatedUser.id,
        phone: updatedUser.phone,
        phone_change_completed: true as const,
        session_token: token,
        session_status: 'ISSUED' as const,
      };
      if (req.idempotencyClaimId) {
        await this.prisma.idempotencyKey.update({
          where: { id: req.idempotencyClaimId },
          data: { responseBody: issued as Prisma.InputJsonValue },
        });
        responseBody = issued;
      }
    } catch (err) {
      // Same resilience as confirmPasswordReset()/reactivateConfirm():
      // the phone change already durably committed - a Redis hiccup
      // here must not turn an already-successful request into an
      // error. The caller logs in normally with the new phone number.
      this.logger.error(
        `Phone changed for user ${updatedUser.id}, but issuing (or durably recording) a session failed - returning the recorded LOGIN_REQUIRED answer so a same-key retry stays consistent: ${(err as Error).message}`,
      );
    }

    return responseBody;
  }

  // Sprint 22 (FR-AUTH-014, PDR-034): "account deletion" per SRS's own
  // literal route name - the actual behavior is FR-AUTH-014's
  // deactivation workflow (30 days to reactivate), then - «أمان حساب
  // المتسوقة ودورة إغلاقه» (2026-12-04) - the erasure sweep removes the
  // personal data (AccountErasureService).
  //
  // Refused while anything of hers is still open: an order not finished, a
  // return not closed (incl. one rejected and still disputable, or
  // escalated), an open «لم يصلني» report, or a LIVE checkout hold. On
  // success, in ONE transaction: her remaining (expired, not yet swept)
  // checkout holds are released and deleted, her cart is emptied, the
  // account is deactivated (every session refused at once by the version
  // bump; the Redis sessions and their workspaces are removed after).
  // Saves, addresses, follows stay for a reactivation; nothing is sent to
  // a deactivated account (OutboxRelayService). Lock order: the checkout
  // lock (account row, then her reservation lock) -> her reservation rows
  // -> the vendors she owns -> stock rows, the global order.
  @Delete()
  @HttpCode(200)
  @UseInterceptors(IdempotencyInterceptor)
  async deactivate(
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    const profile = await this.prisma.customerProfile.findUniqueOrThrow({
      where: { userId: user.id },
      select: { id: true },
    });
    const done = await this.prisma.$transaction(async (tx) => {
      await lockCustomerCheckout(tx, profile.id);
      const fresh = await tx.user.findUniqueOrThrow({ where: { id: user.id } });
      if (fresh.deactivatedAt !== null) {
        // Idempotent re-call (e.g. a retried request on the same
        // still-briefly-valid session) - already deactivated, report
        // success without resetting the 30-day recovery clock or
        // bumping sessionVersion again.
        return false;
      }
      const reservations = await tx.checkoutReservation.findMany({
        where: { customerId: profile.id },
        select: { id: true },
        orderBy: { id: 'asc' },
      });
      for (const r of reservations) {
        await lockReservationRowIfExists(tx, r.id);
      }
      // Review-round requirement: lock EVERY vendor this user OWNs,
      // sorted, BEFORE deciding anything - a plain per-user lock
      // cannot serialize this decision against a DIFFERENT co-owner's
      // own concurrent deactivation for the SAME vendor.
      const ownedVendorIds = (
        await tx.vendorUser.findMany({
          where: { userId: user.id, role: 'OWNER' },
          select: { vendorId: true },
        })
      ).map((v) => v.vendorId);
      if (ownedVendorIds.length > 0) {
        await lockVendorRowsSorted(tx, ownedVendorIds);
        for (const vendorId of ownedVendorIds) {
          const vendor = await tx.vendor.findUniqueOrThrow({
            where: { id: vendorId },
          });
          if (vendor.status === 'CANCELLED') {
            continue; // a closed store has no "active ownership" to protect
          }
          const activeOwners = await tx.vendorUser.findMany({
            where: {
              vendorId,
              role: 'OWNER',
              status: 'ACTIVE',
              // VIA phase 3: a co-owner suspended by the platform is not
              // an enabled owner either (same rule as the suspension).
              user: { deactivatedAt: null, suspendedAt: null },
            },
            select: { userId: true },
          });
          if (activeOwners.filter((o) => o.userId !== user.id).length === 0) {
            throw new ConflictException({
              code: 'ACTIVE_VENDOR_OWNERSHIP_BLOCKS_DEACTIVATION',
              message:
                'Transfer ownership or close this store before deactivating your account',
            });
          }
        }
      }
      const activeOrder = await tx.branchOrder.findFirst({
        where: {
          customerOrder: { customerId: profile.id },
          status: { notIn: [...TERMINAL_BRANCH_ORDER_STATUSES] },
        },
        select: { id: true },
      });
      if (activeOrder) {
        throw new ConflictException({
          code: 'ACTIVE_ORDER_BLOCKS_DEACTIVATION',
          message:
            'You have an active order - it must be completed or cancelled first',
        });
      }
      const openReturn = await tx.return.findFirst({
        where: {
          branchOrderItem: {
            branchOrder: { customerOrder: { customerId: profile.id } },
          },
          status: { in: [...OPEN_RETURN_STATUSES] },
        },
        select: { id: true },
      });
      if (openReturn) {
        throw new ConflictException({
          code: 'OPEN_RETURN_BLOCKS_DEACTIVATION',
          message:
            'You have a return that is not closed yet - it must be finished first',
        });
      }
      const openReport = await tx.branchOrder.findFirst({
        where: {
          customerOrder: { customerId: profile.id },
          notReceivedReportedAt: { not: null },
          disputeResolution: null,
        },
        select: { id: true },
      });
      if (openReport) {
        throw new ConflictException({
          code: 'OPEN_DELIVERY_DISPUTE_BLOCKS_DEACTIVATION',
          message:
            'You have an open «not received» report - it must be resolved first',
        });
      }
      const liveHold = await tx.checkoutReservation.findFirst({
        where: { customerId: profile.id, expiresAt: { gt: new Date() } },
        select: { id: true },
      });
      if (liveHold) {
        throw new ConflictException({
          code: 'LIVE_CHECKOUT_BLOCKS_DEACTIVATION',
          message:
            'You are in the middle of a checkout - finish or cancel it first',
        });
      }
      // what is left: expired holds the sweep has not released yet
      let releasedUnits = 0;
      for (const r of reservations) {
        const row = await tx.checkoutReservation.findUnique({
          where: { id: r.id },
          include: { items: true },
        });
        if (!row) continue;
        releasedUnits += (await releaseReservationItemHolds(tx, row.items))
          .units;
        await tx.checkoutReservation.delete({ where: { id: r.id } });
      }
      const cart = await tx.cartItem.deleteMany({
        where: { customerId: profile.id },
      });
      const deactivatedAt = new Date();
      await tx.user.update({
        where: { id: user.id },
        data: {
          deactivatedAt,
          sessionVersion: { increment: 1 },
          // «أمان حساب المتسوقة»: final erasure once the recovery window
          // is over (only accounts closed under this policy get a date)
          erasureEligibleAt: new Date(
            deactivatedAt.getTime() + ACCOUNT_RECOVERY_WINDOW_MS,
          ),
        },
      });
      await this.auditLog.record(
        {
          actorId: user.id,
          correlationId: req.correlationId,
          action: 'user.deactivated',
          entityType: 'User',
          entityId: user.id,
          afterState: {
            cart_lines_removed: cart.count,
            held_units_released: releasedUnits,
          },
        },
        tx,
      );
      return true;
    });
    if (done) {
      // every session is already refused (version bump); remove them and
      // their workspaces too (best effort - the guard is the guarantee)
      try {
        for (const token of await this.sessions.tokensOf(user.id)) {
          await revokeWorkspacesForSession(this.redis, token);
        }
        await this.sessions.revokeAllForUser(user.id);
      } catch (err) {
        this.logger.warn(
          `deactivate ${user.id}: removing the ended sessions failed (they are refused anyway): ${(err as Error).message}`,
        );
      }
    }
    return { deactivated: true };
  }

  // BL-AUTH-004/004b (FR-AUTH-008, PDR-029): create an address.
  // Pre-existing endpoint since Sprint 2 - no Idempotency-Key
  // requirement here (unlike the new Sprint 22 mutating routes below):
  // adding one would be a breaking contract change for every existing
  // caller (older e2e suites, the frontend AddressForm) that never
  // sent that header, and nothing in the approved S22 plan asked for
  // key-based idempotency on plain address creation.
  @Post('addresses')
  async createAddress(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateAddressDto,
    @Req() req: Request,
  ) {
    const profile = await this.prisma.customerProfile.findUniqueOrThrow({
      where: { userId: user.id },
    });

    const address = await this.prisma.$transaction(async (tx) => {
      // Every address-mutating operation for this customer takes this
      // lock first - not just set-default - so two concurrent create()
      // calls for a customer with zero addresses can never both decide
      // "I am the first, I become default."
      await lockCustomerAddressState(tx, profile.id);
      const existingActiveCount = await tx.address.count({
        where: { customerId: profile.id, archivedAt: null },
      });
      const created = await tx.address.create({
        data: {
          customerId: profile.id,
          label: dto.label,
          lat: dto.lat,
          lng: dto.lng,
          landmarkNote: dto.landmark_note,
          phoneNumber1: dto.phone_number_1,
          phoneNumber2: dto.phone_number_2,
          zone: dto.zone,
          // The first address a customer ever saves becomes default
          // automatically - a later one does not.
          isDefault: existingActiveCount === 0,
        },
      });
      await this.auditLog.record(
        {
          actorId: user.id,
          correlationId: req.correlationId,
          action: 'address.created',
          entityType: 'Address',
          entityId: created.id,
          afterState: {
            lat: created.lat,
            lng: created.lng,
            label: created.label,
            is_default: created.isDefault,
          },
        },
        tx,
      );
      return created;
    });

    return addressDto(address);
  }

  // Sprint 10 (RB-ORD-002): checkout needs the customer to pick a
  // saved address. Archived addresses never appear here - Sprint 22.
  @Get('addresses')
  async listAddresses(@CurrentUser() user: AuthenticatedUser) {
    const profile = await this.prisma.customerProfile.findUniqueOrThrow({
      where: { userId: user.id },
    });
    const addresses = await this.prisma.address.findMany({
      where: { customerId: profile.id, archivedAt: null },
      orderBy: { createdAt: 'desc' },
    });
    return addresses.map(addressDto);
  }

  // Sprint 22 (FR-AUTH-008, PDR-029): partial update, including
  // is_default (folded into this same generic PATCH, not a bespoke
  // /set-default route).
  @Patch('addresses/:id')
  @UseInterceptors(IdempotencyInterceptor)
  async patchAddress(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: PatchAddressDto,
    @Req() req: Request,
  ) {
    const profile = await this.prisma.customerProfile.findUniqueOrThrow({
      where: { userId: user.id },
    });

    const updated = await this.prisma.$transaction(async (tx) => {
      await lockCustomerAddressState(tx, profile.id);
      const existing = await tx.address.findUnique({ where: { id } });
      if (
        !existing ||
        existing.customerId !== profile.id ||
        existing.archivedAt !== null
      ) {
        // BOLA: never confirm or deny that an address belonging to
        // someone else (or already archived) exists.
        throw new NotFoundException({
          code: 'ADDRESS_NOT_FOUND',
          message: 'Address not found',
        });
      }

      const fieldData: Prisma.AddressUpdateInput = {
        ...(dto.label !== undefined ? { label: dto.label } : {}),
        ...(dto.lat !== undefined ? { lat: dto.lat } : {}),
        ...(dto.lng !== undefined ? { lng: dto.lng } : {}),
        ...(dto.landmark_note !== undefined
          ? { landmarkNote: dto.landmark_note }
          : {}),
        ...(dto.phone_number_1 !== undefined
          ? { phoneNumber1: dto.phone_number_1 }
          : {}),
        ...(dto.phone_number_2 !== undefined
          ? { phoneNumber2: dto.phone_number_2 }
          : {}),
        ...(dto.zone !== undefined ? { zone: dto.zone } : {}),
      };
      if (Object.keys(fieldData).length > 0) {
        await tx.address.update({ where: { id }, data: fieldData });
      }
      if (dto.is_default === true) {
        // Clear the previous default FIRST, then set this one -
        // review-round requirement, same sequencing as the archive
        // path below.
        await tx.address.updateMany({
          where: { customerId: profile.id, isDefault: true },
          data: { isDefault: false },
        });
        await tx.address.update({
          where: { id },
          data: { isDefault: true },
        });
      }
      const result = await tx.address.findUniqueOrThrow({ where: { id } });
      await this.auditLog.record(
        {
          actorId: user.id,
          correlationId: req.correlationId,
          action: 'address.updated',
          entityType: 'Address',
          entityId: id,
          afterState: { is_default: result.isDefault },
        },
        tx,
      );
      return result;
    });

    return addressDto(updated);
  }

  // Sprint 22 (FR-AUTH-008, PDR-029): "delete" per SRS's own literal
  // route name - a never-referenced address is hard-deleted; a
  // referenced one (even by a long-terminal historical order -
  // BranchOrder.address has onDelete:Restrict, by design, forever)
  // is soft-archived instead, so that order's own address stays
  // readable while disappearing from this customer's own list/picker.
  @Delete('addresses/:id')
  @HttpCode(200)
  @UseInterceptors(IdempotencyInterceptor)
  async deleteAddress(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Req() req: Request,
  ) {
    const profile = await this.prisma.customerProfile.findUniqueOrThrow({
      where: { userId: user.id },
    });

    await this.prisma.$transaction(async (tx) => {
      await lockCustomerAddressState(tx, profile.id);
      const existing = await tx.address.findUnique({ where: { id } });
      if (
        !existing ||
        existing.customerId !== profile.id ||
        existing.archivedAt !== null
      ) {
        throw new NotFoundException({
          code: 'ADDRESS_NOT_FOUND',
          message: 'Address not found',
        });
      }

      const activeOrder = await tx.branchOrder.findFirst({
        where: {
          addressId: id,
          status: { notIn: [...TERMINAL_BRANCH_ORDER_STATUSES] },
        },
        select: { id: true },
      });
      if (activeOrder) {
        throw new ConflictException({
          code: 'ADDRESS_IN_USE_BY_ACTIVE_ORDER',
          message:
            "This address is used by an active order - change that order's address first, or wait for it to finish",
        });
      }

      const everUsed = await tx.branchOrder.findFirst({
        where: { addressId: id },
        select: { id: true },
      });
      if (everUsed) {
        // Clear isDefault in the SAME update that archives it -
        // review-round requirement: never leave an archived row
        // carrying isDefault=true, even momentarily.
        await tx.address.update({
          where: { id },
          data: { archivedAt: new Date(), isDefault: false },
        });
      } else {
        await tx.address.delete({ where: { id } });
      }

      if (existing.isDefault) {
        const nextDefault = await tx.address.findFirst({
          where: { customerId: profile.id, archivedAt: null, id: { not: id } },
          orderBy: { createdAt: 'asc' },
        });
        if (nextDefault) {
          await tx.address.update({
            where: { id: nextDefault.id },
            data: { isDefault: true },
          });
        }
        // No remaining active address: no default at all, by design.
      }

      await this.auditLog.record(
        {
          actorId: user.id,
          correlationId: req.correlationId,
          action: everUsed ? 'address.archived' : 'address.deleted',
          entityType: 'Address',
          entityId: id,
        },
        tx,
      );
    });

    return { id, deleted: true };
  }
}

function addressDto(address: {
  id: string;
  label: string | null;
  lat: number;
  lng: number;
  landmarkNote: string | null;
  phoneNumber1: string;
  phoneNumber2: string | null;
  zone: string | null;
  isDefault: boolean;
}) {
  return {
    id: address.id,
    label: address.label,
    lat: address.lat,
    lng: address.lng,
    landmark_note: address.landmarkNote,
    phone_number_1: address.phoneNumber1,
    phone_number_2: address.phoneNumber2,
    zone: address.zone,
    is_default: address.isDefault,
  };
}
