import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { Request } from 'express';
import { PlatformRole, Prisma } from '../../generated/prisma/client';
import { CurrentUser } from '../auth/current-user.decorator';
import { RequirePlatformRole } from '../auth/platform-role.decorator';
import { PlatformRoleGuard } from '../auth/platform-role.guard';
import {
  AuthenticatedUser,
  SessionAuthGuard,
} from '../auth/session-auth.guard';
import { VendorMembershipGuard } from '../auth/vendor-membership.guard';
import { RequireVendorRole } from '../auth/vendor-role.decorator';
import { BlockWhenSuspended } from '../auth/vendor-suspended.guard';
import { IdempotencyCompletionService } from '../common/idempotency/idempotency-completion.service';
import { IdempotencyInterceptor } from '../common/idempotency/idempotency.interceptor';
import { PrismaService } from '../prisma/prisma.service';
import {
  IdentityDisputeDto,
  IdentityRequestApproveDto,
  IdentityRequestRejectDto,
} from './dto/offer-identity.dto';
import { IdentityGateService } from './identity-gate.service';
import { IdentityRecheckService } from './identity-recheck.service';
import { OfferIdentityService } from './offer-identity.service';

const STATUSES = [
  'PENDING',
  'APPROVED',
  'REJECTED',
  'WITHDRAWN',
  'SUPERSEDED',
] as const;
type Status = (typeof STATUSES)[number];

type RequestRow = Prisma.IdentityVerificationRequestGetPayload<object>;

function requestDto(r: RequestRow) {
  return {
    id: r.id,
    vendor_id: r.vendorId,
    vendor_offer_id: r.vendorOfferId,
    canonical_product_id: r.canonicalProductId,
    variant_links: r.variantLinks,
    origin: r.origin,
    status: r.status,
    missing: r.missing,
    source_ref: r.sourceRef,
    decided_at: r.decidedAt,
    decision_note: r.decisionNote,
    created_at: r.createdAt,
    updated_at: r.updatedAt,
  };
}

const EVIDENCE_SELECT = {
  id: true,
  kind: true,
  polarity: true,
  strength: true,
  scope: true,
  offerVariantId: true,
  canonicalVariantId: true,
  actorType: true,
  actorUserId: true,
  actorRole: true,
  payload: true,
  invalidatesEvidenceId: true,
  requestId: true,
  createdAt: true,
  invalidatedBy: {
    select: { id: true, actorType: true, payload: true, createdAt: true },
  },
} satisfies Prisma.IdentityEvidenceSelect;

type EvidenceRow = Prisma.IdentityEvidenceGetPayload<{
  select: typeof EVIDENCE_SELECT;
}>;

function evidenceForAdmin(e: EvidenceRow) {
  return {
    id: e.id,
    kind: e.kind,
    polarity: e.polarity,
    strength: e.strength,
    scope: e.scope,
    offer_variant_id: e.offerVariantId,
    canonical_variant_id: e.canonicalVariantId,
    actor_type: e.actorType,
    actor_user_id: e.actorUserId,
    actor_role: e.actorRole,
    payload: e.payload,
    invalidates_evidence_id: e.invalidatesEvidenceId,
    request_id: e.requestId,
    created_at: e.createdAt,
    in_force: e.kind !== 'INVALIDATION' && e.invalidatedBy === null,
    invalidated_by: e.invalidatedBy
      ? {
          id: e.invalidatedBy.id,
          actor_type: e.invalidatedBy.actorType,
          at: e.invalidatedBy.createdAt,
        }
      : null,
  };
}

/** What the store may see: no other party's identity, no notes, no codes
 * - only which kind of fact counts for or against its own offer. */
function evidenceForOwner(e: EvidenceRow) {
  const p = (e.payload ?? {}) as Record<string, unknown>;
  return {
    id: e.id,
    kind: e.kind,
    polarity: e.polarity,
    strength: e.strength,
    scope: e.scope,
    offer_variant_id: e.offerVariantId,
    canonical_variant_id: e.canonicalVariantId,
    by: e.actorType === 'USER' ? e.actorRole : e.actorType,
    ...(e.kind === 'ATTRIBUTE_CONTRADICTION' && typeof p.field === 'string'
      ? { field: p.field }
      : {}),
    created_at: e.createdAt,
    in_force: e.kind !== 'INVALIDATION' && e.invalidatedBy === null,
  };
}

async function evidenceOf(
  prisma: PrismaService,
  offerId: string,
  canonicalProductId: string,
) {
  return prisma.identityEvidence.findMany({
    where: { vendorOfferId: offerId, canonicalProductId },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: EVIDENCE_SELECT,
  });
}

/**
 * Phase 5 batch 2: links waiting for the platform admin (evidence gate).
 * PlatformRoleGuard reads the role from the HANDLER only - every route
 * carries its own @RequirePlatformRole.
 */
@Controller('platform/identity')
@UseGuards(SessionAuthGuard, PlatformRoleGuard)
export class AdminIdentityRequestsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly gate: IdentityGateService,
    private readonly identity: OfferIdentityService,
    private readonly idempotencyCompletion: IdempotencyCompletionService,
    private readonly recheck: IdentityRecheckService,
  ) {}

  /**
   * Phase 5.2: identity re-checks / report escalations that did not
   * complete - FAILED (retried automatically after a backoff) and DEAD
   * (given up: needs a look, then POST .../retry). Default: both.
   */
  @Get('recheck-jobs')
  @RequirePlatformRole(PlatformRole.PLATFORM_ADMIN)
  async recheckJobs(
    @Query('status') status?: string,
    @Query('limit') limitRaw?: string,
  ) {
    const all = ['PENDING', 'PROCESSING', 'DONE', 'FAILED', 'DEAD'] as const;
    type JobStatus = (typeof all)[number];
    const wanted = (status ? status.split(',') : ['FAILED', 'DEAD']).map((x) =>
      x.trim(),
    );
    if (!wanted.every((x) => (all as readonly string[]).includes(x))) {
      throw new BadRequestException({
        code: 'INVALID_STATUS',
        message: 'Unknown status',
      });
    }
    const limit = Math.min(Math.max(Number(limitRaw ?? 50) || 50, 1), 100);
    const rows = await this.prisma.identityRecheckJob.findMany({
      where: { status: { in: wanted as JobStatus[] } },
      orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
      take: limit,
    });
    return {
      items: rows.map((j) => ({
        id: j.id,
        kind: j.kind,
        status: j.status,
        offer_id: j.vendorOfferId,
        report_id: j.reportId,
        cause: j.cause,
        attempt_count: j.attemptCount,
        last_error: j.lastError,
        next_attempt_at: j.status === 'FAILED' ? j.availableAt : null,
        outcome: j.outcome,
        created_at: j.createdAt,
        updated_at: j.updatedAt,
      })),
    };
  }

  /** Runs a FAILED / DEAD job now, with a fresh attempt budget. Safe to
   * repeat: a job that is no longer FAILED/DEAD is only reported. */
  @Post('recheck-jobs/:jobId/retry')
  @RequirePlatformRole(PlatformRole.PLATFORM_ADMIN)
  @HttpCode(200)
  async retryRecheckJob(@Param('jobId', ParseUUIDPipe) jobId: string) {
    return this.recheck.retry(jobId);
  }

  @Get('requests')
  @RequirePlatformRole(PlatformRole.PLATFORM_ADMIN)
  async list(
    @Query('status') status?: string,
    @Query('origin') origin?: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limitRaw?: string,
  ) {
    const s = (status ?? 'PENDING') as Status;
    if (!STATUSES.includes(s)) {
      throw new BadRequestException({
        code: 'INVALID_STATUS',
        message: 'Unknown status',
      });
    }
    const limit = Math.min(Math.max(Number(limitRaw ?? 50) || 50, 1), 100);
    const rows = await this.prisma.identityVerificationRequest.findMany({
      where: {
        status: s,
        ...(origin ? { origin: origin as RequestRow['origin'] } : {}),
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: limit + 1,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    const page = rows.slice(0, limit);
    return {
      items: page.map(requestDto),
      next_cursor: rows.length > limit ? page[page.length - 1].id : null,
    };
  }

  @Get('requests/:requestId')
  @RequirePlatformRole(PlatformRole.PLATFORM_ADMIN)
  async get(@Param('requestId', ParseUUIDPipe) requestId: string) {
    const r = await this.prisma.identityVerificationRequest.findUnique({
      where: { id: requestId },
    });
    if (!r) {
      throw new NotFoundException({
        code: 'IDENTITY_REQUEST_NOT_FOUND',
        message: 'Identity verification request not found',
      });
    }
    const [evidence, current] = await Promise.all([
      evidenceOf(this.prisma, r.vendorOfferId, r.canonicalProductId),
      this.prisma.$transaction((tx) =>
        this.identity.snapshot(tx, r.vendorOfferId),
      ),
    ]);
    return {
      request: requestDto(r),
      current_identity: current,
      evidence: evidence.map(evidenceForAdmin),
    };
  }

  @Post('requests/:requestId/approve')
  @RequirePlatformRole(PlatformRole.PLATFORM_ADMIN)
  @HttpCode(200)
  @UseInterceptors(IdempotencyInterceptor)
  async approve(
    @Param('requestId', ParseUUIDPipe) requestId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: IdentityRequestApproveDto,
    @Req() req: Request,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const r = await this.gate.adminApprove(tx, requestId, {
        actor: { userId: user.id, role: 'PLATFORM_ADMIN' },
        note: dto.inspection_note,
        attachments: dto.inspection_attachments ?? [],
        invalidateEvidenceIds: dto.invalidate_evidence_ids ?? [],
        variantLinks: dto.variant_links?.map((l) => ({
          offerVariantId: l.offer_variant_id,
          canonicalVariantId: l.canonical_variant_id,
        })),
        correlationId: req.correlationId,
      });
      const body = {
        request: requestDto(r),
        current_identity: await this.identity.snapshot(tx, r.vendorOfferId),
      };
      await this.idempotencyCompletion.complete(
        tx,
        req.idempotencyClaimId,
        body,
        200,
      );
      return body;
    });
  }

  @Post('requests/:requestId/reject')
  @RequirePlatformRole(PlatformRole.PLATFORM_ADMIN)
  @HttpCode(200)
  @UseInterceptors(IdempotencyInterceptor)
  async reject(
    @Param('requestId', ParseUUIDPipe) requestId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: IdentityRequestRejectDto,
    @Req() req: Request,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const r = await this.gate.adminReject(tx, requestId, {
        actor: { userId: user.id, role: 'PLATFORM_ADMIN' },
        note: dto.note,
        correlationId: req.correlationId,
      });
      const body = { request: requestDto(r) };
      await this.idempotencyCompletion.complete(
        tx,
        req.idempotencyClaimId,
        body,
        200,
      );
      return body;
    });
  }

  @Post('offers/:offerId/dispute')
  @RequirePlatformRole(PlatformRole.PLATFORM_ADMIN)
  @HttpCode(200)
  @UseInterceptors(IdempotencyInterceptor)
  async dispute(
    @Param('offerId', ParseUUIDPipe) offerId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: IdentityDisputeDto,
    @Req() req: Request,
  ) {
    if (dto.scope === 'VARIANT' && !dto.offer_variant_id) {
      throw new BadRequestException({
        code: 'OFFER_VARIANT_REQUIRED',
        message: 'A VARIANT dispute names the offer variant',
      });
    }
    return this.prisma.$transaction(async (tx) => {
      const r = await this.gate.dispute(tx, {
        offerId,
        scope: dto.scope,
        offerVariantId: dto.offer_variant_id,
        actor: { userId: user.id, role: 'PLATFORM_ADMIN' },
        origin: 'ADMIN_DISPUTE',
        reason: dto.reason,
        correlationId: req.correlationId,
      });
      const body = {
        before: r.before,
        after: await this.identity.snapshot(tx, offerId),
        request_id: r.request_id,
      };
      await this.idempotencyCompletion.complete(
        tx,
        req.idempotencyClaimId,
        body,
        200,
      );
      return body;
    });
  }
}

/** Phase 5 batch 2: the store's own waiting identity requests. */
@Controller('vendors/:vendorId/identity-requests')
@UseGuards(SessionAuthGuard, VendorMembershipGuard)
export class OwnerIdentityRequestsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly gate: IdentityGateService,
    private readonly idempotencyCompletion: IdempotencyCompletionService,
  ) {}

  @Get()
  @RequireVendorRole('OWNER')
  async list(
    @Param('vendorId') vendorId: string,
    @Query('status') status?: string,
  ) {
    const s = (status ?? 'PENDING') as Status;
    if (!STATUSES.includes(s)) {
      throw new BadRequestException({
        code: 'INVALID_STATUS',
        message: 'Unknown status',
      });
    }
    const rows = await this.prisma.identityVerificationRequest.findMany({
      where: { vendorId, status: s },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 100,
    });
    const items = [];
    for (const r of rows) {
      const evidence = await evidenceOf(
        this.prisma,
        r.vendorOfferId,
        r.canonicalProductId,
      );
      const dto = requestDto(r);
      items.push({
        id: dto.id,
        vendor_offer_id: dto.vendor_offer_id,
        canonical_product_id: dto.canonical_product_id,
        variant_links: dto.variant_links,
        origin: dto.origin,
        status: dto.status,
        missing: dto.missing,
        decided_at: dto.decided_at,
        created_at: dto.created_at,
        evidence: evidence
          .filter((e) => e.kind !== 'INVALIDATION')
          .map(evidenceForOwner),
      });
    }
    return { items };
  }

  @BlockWhenSuspended()
  @Post(':requestId/reconfirm')
  @HttpCode(200)
  @UseInterceptors(IdempotencyInterceptor)
  @RequireVendorRole('OWNER')
  async reconfirm(
    @Param('vendorId') vendorId: string,
    @Param('requestId', ParseUUIDPipe) requestId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const outcome = await this.gate.reconfirm(
        tx,
        requestId,
        { userId: user.id, role: 'OWNER', vendorId },
        req.correlationId,
      );
      await this.idempotencyCompletion.complete(
        tx,
        req.idempotencyClaimId,
        outcome,
        200,
      );
      return outcome;
    });
  }

  @BlockWhenSuspended()
  @Post(':requestId/withdraw')
  @HttpCode(200)
  @UseInterceptors(IdempotencyInterceptor)
  @RequireVendorRole('OWNER')
  async withdraw(
    @Param('vendorId') vendorId: string,
    @Param('requestId', ParseUUIDPipe) requestId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const r = await this.gate.withdraw(
        tx,
        requestId,
        { userId: user.id, role: 'OWNER', vendorId },
        req.correlationId,
      );
      const body = { id: r.id, status: r.status, decided_at: r.decidedAt };
      await this.idempotencyCompletion.complete(
        tx,
        req.idempotencyClaimId,
        body,
        200,
      );
      return body;
    });
  }
}
