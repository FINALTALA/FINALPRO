import {
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Req,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { Request } from 'express';
import { PlatformRole } from '../../generated/prisma/client';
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
  AdminIdentityLinkDto,
  AdminIdentityRevertDto,
  AdminIdentityUnlinkDto,
  OwnerIdentityUnlinkDto,
} from './dto/offer-identity.dto';
import { IdentityGateService } from './identity-gate.service';
import {
  IDENTITY_AUDIT_ACTIONS,
  IdentityChangeResult,
  OfferIdentityService,
} from './offer-identity.service';

function changeDto(r: IdentityChangeResult) {
  return {
    changed: r.changed,
    audit_log_id: r.auditLogId,
    before: r.before,
    after: r.after,
  };
}

/**
 * Phase 5: a store ends its OWN offer's link (or one wrong exact link).
 * Ending a link is always allowed to the owner - the offer simply goes
 * back to being shown on its own. Creating a link stays with the existing
 * proposal flows (match-confirmation / match-review decision).
 */
@Controller('vendors/:vendorId/offers/:offerId')
@UseGuards(SessionAuthGuard, VendorMembershipGuard)
export class OwnerOfferIdentityController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: OfferIdentityService,
    private readonly idempotencyCompletion: IdempotencyCompletionService,
  ) {}

  private async requireOwnOffer(vendorId: string, offerId: string) {
    const offer = await this.prisma.vendorOffer.findUnique({
      where: { id: offerId },
      select: { vendorId: true },
    });
    if (!offer || offer.vendorId !== vendorId) {
      throw new NotFoundException({
        code: 'VENDOR_OFFER_NOT_FOUND',
        message: 'Offer not found for this vendor',
      });
    }
  }

  @Get('identity')
  @RequireVendorRole('OWNER')
  async get(
    @Param('vendorId') vendorId: string,
    @Param('offerId') offerId: string,
  ) {
    await this.requireOwnOffer(vendorId, offerId);
    return this.prisma.$transaction((tx) =>
      this.identity.snapshot(tx, offerId),
    );
  }

  @BlockWhenSuspended()
  @Delete('identity-link')
  @HttpCode(200)
  @UseInterceptors(IdempotencyInterceptor)
  @RequireVendorRole('OWNER')
  async unlink(
    @Param('vendorId') vendorId: string,
    @Param('offerId') offerId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: OwnerIdentityUnlinkDto,
    @Req() req: Request,
  ) {
    await this.requireOwnOffer(vendorId, offerId);
    return this.prisma.$transaction(async (tx) => {
      const result = await this.identity.unlink(tx, {
        offerId,
        actor: { userId: user.id, role: 'OWNER', vendorId },
        reason: dto.reason ?? null,
        correlationId: req.correlationId,
        expectedRevision: dto.expected_revision,
      });
      const body = changeDto(result);
      await this.idempotencyCompletion.complete(
        tx,
        req.idempotencyClaimId,
        body,
        200,
      );
      return body;
    });
  }

  @BlockWhenSuspended()
  @Delete('variants/:variantId/identity-link')
  @HttpCode(200)
  @UseInterceptors(IdempotencyInterceptor)
  @RequireVendorRole('OWNER')
  async unlinkVariant(
    @Param('vendorId') vendorId: string,
    @Param('offerId') offerId: string,
    @Param('variantId') variantId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: OwnerIdentityUnlinkDto,
    @Req() req: Request,
  ) {
    await this.requireOwnOffer(vendorId, offerId);
    return this.prisma.$transaction(async (tx) => {
      const result = await this.identity.unlinkVariant(tx, {
        offerId,
        offerVariantId: variantId,
        actor: { userId: user.id, role: 'OWNER', vendorId },
        reason: dto.reason ?? null,
        correlationId: req.correlationId,
        expectedRevision: dto.expected_revision,
      });
      const body = changeDto(result);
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

/** Phase 5: cross-store identity corrections - platform admin only. */
// PlatformRoleGuard reads the role from the HANDLER only - every route
// below carries its own @RequirePlatformRole (a class-level one would be
// silently ignored and leave the route open).
@Controller('platform/identity')
@UseGuards(SessionAuthGuard, PlatformRoleGuard)
export class AdminOfferIdentityController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly identity: OfferIdentityService,
    private readonly gate: IdentityGateService,
    private readonly idempotencyCompletion: IdempotencyCompletionService,
  ) {}

  /** The offer's links now and every recorded identity change. */
  @Get('offers/:offerId')
  @RequirePlatformRole(PlatformRole.PLATFORM_ADMIN)
  async get(@Param('offerId') offerId: string) {
    const [current, history] = await Promise.all([
      this.prisma.$transaction((tx) => this.identity.snapshot(tx, offerId)),
      this.prisma.auditLog.findMany({
        where: {
          entityType: 'VendorOffer',
          entityId: offerId,
          action: {
            in: [
              ...IDENTITY_AUDIT_ACTIONS,
              'vendor_offer.identity_revert_conflict',
            ],
          },
        },
        orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }],
      }),
    ]);
    return {
      current,
      history: history.map((h) => ({
        audit_log_id: h.id,
        action: h.action,
        actor_id: h.actorId,
        occurred_at: h.occurredAt,
        before: h.beforeState,
        after: h.afterState,
      })),
    };
  }

  @Post('offers/:offerId/link')
  @RequirePlatformRole(PlatformRole.PLATFORM_ADMIN)
  @HttpCode(200)
  @UseInterceptors(IdempotencyInterceptor)
  async link(
    @Param('offerId') offerId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: AdminIdentityLinkDto,
    @Req() req: Request,
  ) {
    // Batch 2 (evidence gate): the admin's link is VERIFIED only through
    // an inspection (recorded as ADMIN_INSPECTION evidence) and only with
    // no evidence against it left in force.
    return this.prisma.$transaction(async (tx) => {
      const result = await this.gate.adminLink(tx, {
        offerId,
        canonicalProductId: dto.canonical_product_id,
        variantLinks: (dto.variant_links ?? []).map((l) => ({
          offerVariantId: l.offer_variant_id,
          canonicalVariantId: l.canonical_variant_id,
        })),
        actor: { userId: user.id, role: 'PLATFORM_ADMIN' },
        note: `${dto.reason}: ${dto.inspection_note}`,
        attachments: dto.inspection_attachments ?? [],
        invalidateEvidenceIds: dto.invalidate_evidence_ids ?? [],
        correlationId: req.correlationId,
        expectedRevision: dto.expected_revision,
      });
      const body = changeDto(result);
      await this.idempotencyCompletion.complete(
        tx,
        req.idempotencyClaimId,
        body,
        200,
      );
      return body;
    });
  }

  @Delete('offers/:offerId/link')
  @RequirePlatformRole(PlatformRole.PLATFORM_ADMIN)
  @HttpCode(200)
  @UseInterceptors(IdempotencyInterceptor)
  async unlink(
    @Param('offerId') offerId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: AdminIdentityUnlinkDto,
    @Req() req: Request,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const result = await this.identity.unlink(tx, {
        offerId,
        actor: { userId: user.id, role: 'PLATFORM_ADMIN' },
        reason: dto.reason,
        correlationId: req.correlationId,
        expectedRevision: dto.expected_revision,
      });
      const body = changeDto(result);
      await this.idempotencyCompletion.complete(
        tx,
        req.idempotencyClaimId,
        body,
        200,
      );
      return body;
    });
  }

  @Delete('offers/:offerId/variants/:variantId/link')
  @RequirePlatformRole(PlatformRole.PLATFORM_ADMIN)
  @HttpCode(200)
  @UseInterceptors(IdempotencyInterceptor)
  async unlinkVariant(
    @Param('offerId') offerId: string,
    @Param('variantId') variantId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: AdminIdentityUnlinkDto,
    @Req() req: Request,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const result = await this.identity.unlinkVariant(tx, {
        offerId,
        offerVariantId: variantId,
        actor: { userId: user.id, role: 'PLATFORM_ADMIN' },
        reason: dto.reason,
        correlationId: req.correlationId,
        expectedRevision: dto.expected_revision,
      });
      const body = changeDto(result);
      await this.idempotencyCompletion.complete(
        tx,
        req.idempotencyClaimId,
        body,
        200,
      );
      return body;
    });
  }

  /**
   * Rolls one identity change back. A conflict (the offer changed since)
   * is committed as its own audit row first, then answered 409 - it is
   * never hidden and never overwrites the newer change.
   */
  @Post('changes/:auditLogId/revert')
  @RequirePlatformRole(PlatformRole.PLATFORM_ADMIN)
  @HttpCode(200)
  async revert(
    @Param('auditLogId') auditLogId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: AdminIdentityRevertDto,
    @Req() req: Request,
  ) {
    const outcome = await this.prisma.$transaction((tx) =>
      this.identity.revert(tx, {
        auditLogId,
        actor: { userId: user.id, role: 'PLATFORM_ADMIN' },
        reason: dto.reason,
        correlationId: req.correlationId,
      }),
    );
    if ('conflict' in outcome) {
      throw new ConflictException({
        code: outcome.conflict.code,
        message: outcome.conflict.message,
        details: { conflict_audit_log_id: outcome.conflict.auditLogId },
      });
    }
    return changeDto(outcome.result);
  }
}
