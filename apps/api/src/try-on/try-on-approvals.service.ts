import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import { AuditLogService } from '../audit/audit-log.service';
import { parseDocument } from '../content-studio/content-document';
import { FeatureFlagsService } from '../feature-flags/feature-flags.service';
import { FulfilmentEligibilityService } from '../fulfilment/fulfilment-eligibility.service';
import { OPEN_HOLD_SELECT } from '../offers/platform-hold.util';
import { assertNoPlatformVendorConflict } from '../platform-admin/vendor-conflict.util';
import { PrismaService } from '../prisma/prisma.service';
import {
  approvalLapse,
  colorPrimaryPhoto,
  colorReasons,
  offerReasons,
  TryOnColorReason,
  TryOnLapseReason,
  TryOnOfferReason,
} from './try-on-eligibility';

/**
 * «اعتماد تجربة الملابس للأدمن - VTON الجامعي» V1: the PLATFORM_ADMIN's
 * per-colour decisions. Nothing here generates, stores or shows a try-on;
 * nothing changes what a shopper sees. The rules themselves live in
 * try-on-eligibility.ts; this service only reads the facts they need
 * (always fresh - a decision re-reads them inside its own transaction)
 * and records decisions with their audit rows.
 */

type Db = Prisma.TransactionClient | PrismaService;

const LOOK_PAGE = 'TRENDING' as const;
const LOOK_SECTION = 'trend.look';
const HISTORY_LIMIT = 20;
const LIVE: ('PENDING' | 'APPROVED')[] = ['PENDING', 'APPROVED'];

const OFFER_SELECT = {
  id: true,
  vendorId: true,
  titleAr: true,
  titleEn: true,
  status: true,
  categoryTemplate: true,
  vendor: {
    select: {
      slug: true,
      displayName: true,
      legalName: true,
      status: true,
      storefrontPublished: true,
    },
  },
  platformHolds: OPEN_HOLD_SELECT,
  audiences: { select: { audience: true } },
  categories: { select: { categoryCode: true } },
  colors: {
    orderBy: { sortOrder: 'asc' },
    select: {
      id: true,
      nameAr: true,
      nameEn: true,
      hex: true,
      familyCode: true,
      variants: {
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: {
          media: {
            select: {
              id: true,
              url: true,
              kind: true,
              mediaType: true,
              sortOrder: true,
            },
          },
        },
      },
    },
  },
} satisfies Prisma.VendorOfferSelect;

type OfferRow = Prisma.VendorOfferGetPayload<{ select: typeof OFFER_SELECT }>;

interface ColorState {
  id: string;
  nameAr: string;
  nameEn: string | null;
  hex: string | null;
  familyCode: string;
  primary: string | null;
  reasons: TryOnColorReason[];
}
interface OfferState {
  offer: OfferRow;
  reasons: TryOnOfferReason[];
  colors: Map<string, ColorState>;
}

const APPROVAL_SELECT = {
  id: true,
  vendorId: true,
  vendorOfferId: true,
  offerColorId: true,
  garmentImageUrl: true,
  status: true,
  startedAt: true,
  decidedAt: true,
  decisionNote: true,
  revokedAt: true,
  revokeNote: true,
  startedById: true,
  decidedById: true,
  revokedById: true,
} satisfies Prisma.TryOnApprovalSelect;

type ApprovalRow = Prisma.TryOnApprovalGetPayload<{
  select: typeof APPROVAL_SELECT;
}>;

function cleanNote(raw: unknown): string {
  const note = typeof raw === 'string' ? raw.trim() : '';
  if (note.length < 3 || note.length > 1000) {
    throw new BadRequestException({
      code: 'TRY_ON_NOTE_REQUIRED',
      message: 'A note of 3 to 1000 characters is required',
    });
  }
  return note;
}

@Injectable()
export class TryOnApprovalsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLog: AuditLogService,
    private readonly fulfilment: FulfilmentEligibilityService,
    private readonly flags: FeatureFlagsService,
  ) {}

  // ---------------------------------------------------------------- facts

  /** The offers of the PUBLISHED trend.look, in the admin's order, once each. */
  async lookOfferIds(db: Db = this.prisma): Promise<{
    published: boolean;
    sectionEnabled: boolean;
    revision: number | null;
    ids: string[];
  }> {
    const page = await db.contentPage.findUnique({
      where: { key: LOOK_PAGE },
      select: {
        publishedRevision: { select: { number: true, document: true } },
      },
    });
    const rev = page?.publishedRevision;
    if (!rev) {
      return {
        published: false,
        sectionEnabled: false,
        revision: null,
        ids: [],
      };
    }
    let section;
    try {
      section = parseDocument(LOOK_PAGE, rev.document).sections.find(
        (s) => s.key === LOOK_SECTION,
      );
    } catch {
      section = undefined; // an unreadable document shows no look
    }
    if (!section || !section.enabled) {
      return {
        published: true,
        sectionEnabled: false,
        revision: rev.number,
        ids: [],
      };
    }
    const ids: string[] = [];
    for (const item of section.items) {
      const ref = item.fields.product;
      if (
        ref &&
        typeof ref === 'object' &&
        'refType' in ref &&
        ref.refType === 'product' &&
        !ids.includes(ref.refId)
      ) {
        ids.push(ref.refId);
      }
    }
    return { published: true, sectionEnabled: true, revision: rev.number, ids };
  }

  /** Fresh facts and reasons for these offers (look membership from `lookIds`). */
  async offerStates(
    db: Db,
    offerIds: string[],
    lookIds: ReadonlySet<string>,
  ): Promise<Map<string, OfferState>> {
    const ids = [...new Set(offerIds)];
    const out = new Map<string, OfferState>();
    if (ids.length === 0) return out;
    const rows = await db.vendorOffer.findMany({
      where: { id: { in: ids } },
      select: OFFER_SELECT,
    });
    const sellable = await this.fulfilment.purchasableVendorIds(
      rows.map((o) => o.vendorId),
      db,
    );
    for (const offer of rows) {
      const reasons = offerReasons({
        inLook: lookIds.has(offer.id),
        status: offer.status,
        held: offer.platformHolds.length > 0,
        storeActive: offer.vendor.status === 'ACTIVE',
        storePublished: offer.vendor.storefrontPublished,
        subscriptionActive: sellable.has(offer.vendorId),
        categoryTemplate: offer.categoryTemplate,
        categoryCodes: offer.categories.map((c) => c.categoryCode),
        audiences: offer.audiences.map((a) => a.audience),
      });
      const colors = new Map<string, ColorState>();
      for (const c of offer.colors) {
        const primary = colorPrimaryPhoto(c.variants);
        colors.set(c.id, {
          id: c.id,
          nameAr: c.nameAr,
          nameEn: c.nameEn,
          hex: c.hex,
          familyCode: c.familyCode,
          primary,
          reasons: colorReasons(primary),
        });
      }
      out.set(offer.id, { offer, reasons, colors });
    }
    return out;
  }

  /** Why a live approval no longer holds ([] = valid). */
  private lapse(
    a: { vendorOfferId: string; offerColorId: string; garmentImageUrl: string },
    states: Map<string, OfferState>,
  ): TryOnLapseReason[] {
    const st = states.get(a.vendorOfferId);
    if (!st) return ['OFFER_NOT_ACTIVE'];
    const color = st.colors.get(a.offerColorId);
    if (!color) return [...st.reasons, 'NO_PRIMARY_PHOTO'];
    return approvalLapse(
      st.reasons,
      color.reasons,
      a.garmentImageUrl,
      color.primary,
    );
  }

  // ---------------------------------------------------------------- reads

  /** The admin page: the published look's candidates, live approvals, recent decisions. */
  async overview(adminId: string) {
    const look = await this.lookOfferIds();
    const lookSet = new Set(look.ids);
    const [live, history, memberships] = await Promise.all([
      this.prisma.tryOnApproval.findMany({
        where: { status: { in: LIVE } },
        orderBy: { startedAt: 'desc' },
        select: APPROVAL_SELECT,
      }),
      this.prisma.tryOnApproval.findMany({
        where: { status: { in: ['REJECTED', 'REVOKED'] } },
        orderBy: [{ decidedAt: 'desc' }, { startedAt: 'desc' }],
        take: HISTORY_LIMIT,
        select: APPROVAL_SELECT,
      }),
      this.prisma.vendorUser.findMany({
        where: { userId: adminId },
        select: { vendorId: true },
      }),
    ]);
    const mine = new Set(memberships.map((m) => m.vendorId));
    const states = await this.offerStates(
      this.prisma,
      [
        ...look.ids,
        ...live.map((a) => a.vendorOfferId),
        ...history.map((a) => a.vendorOfferId),
      ],
      lookSet,
    );
    const liveByColor = new Map(live.map((a) => [a.offerColorId, a]));

    const candidates = look.ids
      .map((id) => states.get(id))
      .filter((s): s is OfferState => !!s)
      .map((s) => ({
        ...this.offerView(s),
        self_conflict: mine.has(s.offer.vendorId),
        colors: [...s.colors.values()].map((c) => {
          const a = liveByColor.get(c.id);
          return {
            ...this.colorView(c),
            eligible: s.reasons.length === 0 && c.reasons.length === 0,
            reasons: [...s.reasons, ...c.reasons],
            live: a ? { approval_id: a.id, status: a.status } : null,
          };
        }),
      }));

    return {
      look: {
        published: look.published,
        section_enabled: look.sectionEnabled,
        revision: look.revision,
        count: look.ids.length,
      },
      feature_enabled: await this.flags.isEnabled('try_on_university_enabled'),
      candidates,
      approvals: live.map((a) => {
        const lapse = this.lapse(a, states);
        return {
          ...this.approvalView(a, states),
          valid: lapse.length === 0,
          lapse_reasons: lapse,
          self_conflict: mine.has(a.vendorId),
        };
      }),
      history: history.map((a) => this.approvalView(a, states)),
    };
  }

  /** The PENDING reviews this admin may decide (Approval Center list). */
  async pending(adminId: string) {
    const o = await this.overview(adminId);
    return o.approvals.filter(
      (a) => a.status === 'PENDING' && !a.self_conflict,
    );
  }

  private offerView(s: OfferState) {
    const o = s.offer;
    return {
      offer_id: o.id,
      title_ar: o.titleAr,
      title_en: o.titleEn,
      store: {
        slug: o.vendor.slug,
        name: o.vendor.displayName ?? o.vendor.legalName,
      },
      category_template: o.categoryTemplate,
      category_codes: o.categories.map((c) => c.categoryCode),
      eligible: s.reasons.length === 0,
      reasons: s.reasons,
      href: `/store/${o.vendor.slug}/products/${o.id}`,
    };
  }

  private colorView(c: ColorState) {
    return {
      color_id: c.id,
      name_ar: c.nameAr,
      name_en: c.nameEn,
      hex: c.hex,
      family_code: c.familyCode,
      primary_image_url: c.primary,
    };
  }

  private approvalView(a: ApprovalRow, states: Map<string, OfferState>) {
    const st = states.get(a.vendorOfferId);
    const color = st?.colors.get(a.offerColorId);
    return {
      id: a.id,
      status: a.status,
      offer: st
        ? {
            offer_id: st.offer.id,
            title_ar: st.offer.titleAr,
            title_en: st.offer.titleEn,
            store: {
              slug: st.offer.vendor.slug,
              name: st.offer.vendor.displayName ?? st.offer.vendor.legalName,
            },
          }
        : {
            offer_id: a.vendorOfferId,
            title_ar: null,
            title_en: null,
            store: null,
          },
      color: color ? this.colorView(color) : { color_id: a.offerColorId },
      reviewed_image_url: a.garmentImageUrl,
      started_at: a.startedAt.toISOString(),
      started_by_id: a.startedById,
      decided_at: a.decidedAt?.toISOString() ?? null,
      decided_by_id: a.decidedById,
      decision_note: a.decisionNote,
      revoked_at: a.revokedAt?.toISOString() ?? null,
      revoked_by_id: a.revokedById,
      revoke_note: a.revokeNote,
    };
  }

  // ---------------------------------------------------------------- decisions

  /** Puts an eligible colour up for review (PENDING), with the photo the admin saw. */
  async start(
    adminId: string,
    correlationId: string,
    dto: { offer_id: string; color_id: string; image_url: string },
  ) {
    const offer = await this.prisma.vendorOffer.findUnique({
      where: { id: dto.offer_id },
      select: { id: true, vendorId: true },
    });
    if (!offer) {
      throw new NotFoundException({
        code: 'OFFER_NOT_FOUND',
        message: 'Offer not found',
      });
    }
    try {
      return await this.prisma.$transaction(async (tx) => {
        // the lock an owner's edit (apply) and a platform hold take first
        await tx.$queryRaw`SELECT id FROM vendor_offers WHERE id = ${offer.id} FOR UPDATE`;
        await assertNoPlatformVendorConflict(tx, adminId, offer.vendorId);
        const look = await this.lookOfferIds(tx);
        const st = (
          await this.offerStates(tx, [offer.id], new Set(look.ids))
        ).get(offer.id)!;
        const color = st.colors.get(dto.color_id);
        if (!color) {
          throw new NotFoundException({
            code: 'TRY_ON_COLOR_NOT_FOUND',
            message: 'This colour is not a colour of this product',
          });
        }
        const reasons = [...st.reasons, ...color.reasons];
        if (reasons.length) {
          throw new ConflictException({
            code: 'TRY_ON_NOT_ELIGIBLE',
            message: 'This colour cannot be put up for a try-on review',
            details: reasons.map((reason) => ({ reason })),
          });
        }
        if (color.primary !== dto.image_url) {
          throw new ConflictException({
            code: 'TRY_ON_PHOTO_CHANGED',
            message:
              "The colour's main photo has changed - reload and check it again",
          });
        }
        const existing = await tx.tryOnApproval.findFirst({
          where: { offerColorId: color.id, status: { in: LIVE } },
          select: { id: true, status: true },
        });
        if (existing) throw this.alreadyLive(existing.status);
        const row = await tx.tryOnApproval.create({
          data: {
            vendorId: offer.vendorId,
            vendorOfferId: offer.id,
            offerColorId: color.id,
            garmentImageUrl: color.primary,
            startedById: adminId,
          },
          select: APPROVAL_SELECT,
        });
        await this.audit(
          tx,
          adminId,
          correlationId,
          'try_on.review_started',
          row.id,
          null,
          row,
        );
        return {
          ...this.approvalView(row, new Map([[offer.id, st]])),
          valid: true,
          lapse_reasons: [],
        };
      });
    } catch (err) {
      // the partial unique index: another admin opened one at the same moment
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        throw this.alreadyLive('PENDING');
      }
      throw err;
    }
  }

  private alreadyLive(status: string) {
    return new ConflictException({
      code: 'TRY_ON_ALREADY_LIVE',
      message:
        status === 'APPROVED'
          ? 'This colour is already approved - revoke it first to review it again'
          : 'This colour is already waiting for a decision',
    });
  }

  /** PENDING -> APPROVED, only while every condition still holds. */
  async approve(adminId: string, correlationId: string, id: string) {
    return this.decide(
      adminId,
      correlationId,
      id,
      'PENDING',
      async (tx, row, states) => {
        const lapse = this.lapse(row, states);
        if (lapse.length) {
          throw new ConflictException({
            code: 'TRY_ON_NOT_ELIGIBLE',
            message: 'This colour no longer meets the try-on conditions',
            details: lapse.map((reason) => ({ reason })),
          });
        }
        return tx.tryOnApproval.update({
          where: { id },
          data: {
            status: 'APPROVED',
            decidedById: adminId,
            decidedAt: new Date(),
          },
          select: APPROVAL_SELECT,
        });
      },
      'try_on.approved',
    );
  }

  /** PENDING -> REJECTED (with a note) - whatever the product's state now. */
  async reject(
    adminId: string,
    correlationId: string,
    id: string,
    rawNote: unknown,
  ) {
    const note = cleanNote(rawNote);
    return this.decide(
      adminId,
      correlationId,
      id,
      'PENDING',
      (tx) =>
        tx.tryOnApproval.update({
          where: { id },
          data: {
            status: 'REJECTED',
            decidedById: adminId,
            decidedAt: new Date(),
            decisionNote: note,
          },
          select: APPROVAL_SELECT,
        }),
      'try_on.rejected',
    );
  }

  /** APPROVED -> REVOKED (with a note) - valid or lapsed alike. */
  async revoke(
    adminId: string,
    correlationId: string,
    id: string,
    rawNote: unknown,
  ) {
    const note = cleanNote(rawNote);
    return this.decide(
      adminId,
      correlationId,
      id,
      'APPROVED',
      (tx) =>
        tx.tryOnApproval.update({
          where: { id },
          data: {
            status: 'REVOKED',
            revokedById: adminId,
            revokedAt: new Date(),
            revokeNote: note,
          },
          select: APPROVAL_SELECT,
        }),
      'try_on.revoked',
    );
  }

  private async decide(
    adminId: string,
    correlationId: string,
    id: string,
    from: 'PENDING' | 'APPROVED',
    change: (
      tx: Prisma.TransactionClient,
      row: ApprovalRow,
      states: Map<string, OfferState>,
    ) => Promise<ApprovalRow>,
    action: string,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<
        { id: string }[]
      >`SELECT id FROM try_on_approvals WHERE id = ${id} FOR UPDATE`;
      if (locked.length === 0) {
        throw new NotFoundException({
          code: 'TRY_ON_APPROVAL_NOT_FOUND',
          message: 'This try-on review was not found',
        });
      }
      const row = await tx.tryOnApproval.findUniqueOrThrow({
        where: { id },
        select: APPROVAL_SELECT,
      });
      if (row.status !== from) {
        throw new ConflictException({
          code:
            from === 'PENDING' ? 'TRY_ON_NOT_PENDING' : 'TRY_ON_NOT_APPROVED',
          message:
            from === 'PENDING'
              ? 'This review was already decided'
              : 'Only an approved colour can be revoked',
        });
      }
      await tx.$queryRaw`SELECT id FROM vendor_offers WHERE id = ${row.vendorOfferId} FOR UPDATE`;
      await assertNoPlatformVendorConflict(tx, adminId, row.vendorId);
      const look = await this.lookOfferIds(tx);
      const states = await this.offerStates(
        tx,
        [row.vendorOfferId],
        new Set(look.ids),
      );
      const after = await change(tx, row, states);
      await this.audit(tx, adminId, correlationId, action, id, row, after);
      const lapse = this.lapse(after, states);
      return {
        ...this.approvalView(after, states),
        valid: lapse.length === 0,
        lapse_reasons: lapse,
      };
    });
  }

  /** The audit row: ids, statuses and notes only - never an image or a person's data. */
  private audit(
    tx: Prisma.TransactionClient,
    adminId: string,
    correlationId: string,
    action: string,
    id: string,
    before: ApprovalRow | null,
    after: ApprovalRow,
  ) {
    const state = (r: ApprovalRow) => ({
      status: r.status,
      offer_id: r.vendorOfferId,
      color_id: r.offerColorId,
      ...(r.decisionNote ? { decision_note: r.decisionNote } : {}),
      ...(r.revokeNote ? { revoke_note: r.revokeNote } : {}),
    });
    return this.auditLog.record(
      {
        actorId: adminId,
        correlationId,
        action,
        entityType: 'TryOnApproval',
        entityId: id,
        beforeState: before ? state(before) : null,
        afterState: state(after),
      },
      tx,
    );
  }

  // ---------------------------------------------------------------- shopper

  /**
   * The signed-in shopper's read, for later phases: is this colour approved
   * and still valid right now? false whenever the feature flag is off. No
   * shopper screen uses it in V1.
   */
  async available(offerId: string, colorId: string): Promise<boolean> {
    if (!(await this.flags.isEnabled('try_on_university_enabled')))
      return false;
    const row = await this.prisma.tryOnApproval.findFirst({
      where: {
        vendorOfferId: offerId,
        offerColorId: colorId,
        status: 'APPROVED',
      },
      select: {
        vendorOfferId: true,
        offerColorId: true,
        garmentImageUrl: true,
      },
    });
    if (!row) return false;
    const look = await this.lookOfferIds();
    const states = await this.offerStates(
      this.prisma,
      [offerId],
      new Set(look.ids),
    );
    return this.lapse(row, states).length === 0;
  }
}
