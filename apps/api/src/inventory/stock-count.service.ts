import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { AuditLogService } from '../audit/audit-log.service';
import { normalizeBarcode } from '../common/barcode.util';
import { IdempotencyCompletionService } from '../common/idempotency/idempotency-completion.service';
import {
  claimLowStockAlert,
  crossesIntoLowStock,
  enqueueLowStockAlert,
} from '../common/low-stock-alert.util';
import {
  enqueueFavoriteNotification,
  enqueueVariantAvailabilityNotifications,
} from '../favorites/favorite-alerts.util';
import { Prisma } from '../../generated/prisma/client';
import { OutboxEventService } from '../outbox/outbox-event.service';
import { PrismaService } from '../prisma/prisma.service';
import { lockLinesBatch, physicalNow, writePhysical } from './stock-integrity';

/**
 * «جرد شامل بالمسح» (2026-11-26): a full count of ONE branch - all of its
 * colours x sizes, or one taxonomy category (no shelves or storage places are
 * invented). Started by the owner or that branch's employee (the guard pins
 * an employee to her own :branchId; every session read / write here is also
 * matched to the route's vendor + branch).
 *
 *  - DRAFT: scans (a keyboard-wedge scanner or a typed code) add to a line's
 *    count IN THE SESSION ONLY; a line can be typed or recounted. The stock
 *    itself never changes while the draft is open.
 *  - Review: every line of the scope - system (physical now), counted
 *    (unscanned = 0), the difference, and whether the shelf changed since the
 *    line entered the session (a sale, an order hand-over, a receipt...).
 *  - Commit (explicit «اكتمل الجرد»): ONE transaction - every line locked in
 *    one sorted pass; if ANY line's physical changed since it entered the
 *    session the whole commit is refused with those lines (recount them -
 *    nothing silently merged, nothing lost); else each differing line is set
 *    by the safe count (writePhysical: the shortage rule, the equation check)
 *    with ONE COUNT_CORRECTION linked to the session, and every counted line
 *    gets its physical-count time.
 *  - Cancel: the draft ends; the stock was never touched.
 * Start / commit / cancel are audited with who and when.
 */
export const MAX_SCAN_QUANTITY = 999;

interface Actor {
  vendorId: string;
  branchId: string;
  userId: string;
  role: string | null;
  correlationId: string;
  idempotencyClaimId: string | undefined;
}

interface SessionRow {
  id: string;
  vendorId: string;
  branchId: string;
  status: string;
  categoryCode: string | null;
}

@Injectable()
export class StockCountService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLog: AuditLogService,
    private readonly outbox: OutboxEventService,
    private readonly idempotencyCompletion: IdempotencyCompletionService,
  ) {}

  /** The colours x sizes a session covers (optionally one category). */
  private scopeSql(vendorId: string, categoryCode: string | null) {
    return categoryCode
      ? Prisma.sql`ov."vendorId" = ${vendorId} AND EXISTS (
          SELECT 1 FROM vendor_offer_categories c
          WHERE c."vendorOfferId" = ov."vendorOfferId" AND c."categoryCode" = ${categoryCode})`
      : Prisma.sql`ov."vendorId" = ${vendorId}`;
  }

  private async lockSession(
    tx: Prisma.TransactionClient,
    a: { vendorId: string; branchId: string },
    sessionId: string,
  ): Promise<SessionRow> {
    const [s] = await tx.$queryRaw<SessionRow[]>`
      SELECT id, "vendorId", "branchId", status::text AS status, "categoryCode"
      FROM stock_count_sessions
      WHERE id = ${sessionId} AND "vendorId" = ${a.vendorId} AND "branchId" = ${a.branchId}
      FOR UPDATE`;
    if (!s) {
      throw new NotFoundException({
        code: 'COUNT_SESSION_NOT_FOUND',
        message: 'No such count on this branch',
      });
    }
    return s;
  }
  private requireDraft(s: SessionRow) {
    if (s.status !== 'DRAFT') {
      throw new ConflictException({
        code: 'COUNT_SESSION_NOT_OPEN',
        message: `This count is already ${s.status.toLowerCase()}`,
      });
    }
  }

  /** The open count of the branch (if any) and the categories it may cover. */
  async current(vendorId: string, branchId: string) {
    const open = await this.prisma.stockCountSession.findFirst({
      where: { vendorId, branchId, status: 'DRAFT' },
      select: { id: true },
    });
    const categories = await this.prisma.$queryRaw<
      { code: string; name_ar: string; name_en: string; variants: number }[]
    >`
      SELECT tc.code, tc."nameAr" AS name_ar, tc."nameEn" AS name_en, count(DISTINCT ov.id)::int AS variants
      FROM vendor_offer_categories c
      JOIN taxonomy_categories tc ON tc.code = c."categoryCode"
      JOIN offer_variants ov ON ov."vendorOfferId" = c."vendorOfferId"
      WHERE c."vendorId" = ${vendorId}
      GROUP BY tc.code, tc."nameAr", tc."nameEn", tc."sortOrder"
      ORDER BY tc."sortOrder", tc.code`;
    const recent = await this.prisma.stockCountSession.findMany({
      where: { vendorId, branchId, status: { not: 'DRAFT' } },
      orderBy: { startedAt: 'desc' },
      take: 5,
      select: {
        id: true,
        status: true,
        startedAt: true,
        committedAt: true,
        cancelledAt: true,
        categoryCode: true,
      },
    });
    return {
      session: open ? await this.view(vendorId, branchId, open.id) : null,
      categories,
      recent: recent.map((s) => ({
        id: s.id,
        number: s.id.slice(0, 8),
        status: s.status,
        category_code: s.categoryCode,
        started_at: s.startedAt.toISOString(),
        ended_at: (s.committedAt ?? s.cancelledAt)?.toISOString() ?? null,
      })),
    };
  }

  async start(a: Actor, categoryCode: string | null) {
    if (a.role !== 'OWNER' && a.role !== 'BRANCH_EMPLOYEE') {
      throw new ConflictException({
        code: 'COUNT_SESSION_ROLE',
        message: 'Only the store owner or a branch employee starts a count',
      });
    }
    if (categoryCode !== null) {
      const ok = await this.prisma.vendorOfferCategory.findFirst({
        where: { vendorId: a.vendorId, categoryCode },
        select: { vendorOfferId: true },
      });
      if (!ok) {
        throw new BadRequestException({
          code: 'COUNT_CATEGORY_NOT_IN_STORE',
          message: 'This store has no product in that category',
        });
      }
    }
    try {
      return await this.prisma.$transaction(async (tx) => {
        const session = await tx.stockCountSession.create({
          data: {
            vendorId: a.vendorId,
            branchId: a.branchId,
            categoryCode,
            startedById: a.userId,
            startedByRole: a.role!,
          },
        });
        // every colour x size of the scope enters at its physical count now
        await tx.$executeRaw`
          INSERT INTO stock_count_session_lines (id, "sessionId", "vendorId", "offerVariantId", "baselinePhysical")
          SELECT gen_random_uuid()::text, ${session.id}, ov."vendorId", ov.id,
            GREATEST(0, COALESCE(bs.quantity, 0) - COALESCE(bs."shortageQuantity", 0) + COALESCE((
              SELECT sum(boi.quantity) FROM branch_order_items boi
              JOIN branch_orders bo ON bo.id = boi."branchOrderId"
              WHERE bo."vendorId" = ${a.vendorId} AND bo."branchId" = ${a.branchId}
                AND boi."offerVariantId" = ov.id
                AND bo.status IN ('PLACED', 'PREPARING') AND boi."cancelledAt" IS NULL), 0))
          FROM offer_variants ov
          JOIN vendor_offers vo ON vo.id = ov."vendorOfferId"
          LEFT JOIN branch_stock bs ON bs."offerVariantId" = ov.id AND bs."branchId" = ${a.branchId}
          WHERE ${this.scopeSql(a.vendorId, categoryCode)}
            AND (vo."archivedAt" IS NULL OR COALESCE(bs.quantity, 0) > 0)`;
        const [{ n }] = await tx.$queryRaw<{ n: number }[]>`
          SELECT count(*)::int AS n FROM stock_count_session_lines WHERE "sessionId" = ${session.id}`;
        await this.auditLog.record(
          {
            actorId: a.userId,
            correlationId: a.correlationId,
            action: 'stock_count_session.started',
            entityType: 'StockCountSession',
            entityId: session.id,
            afterState: {
              branch_id: a.branchId,
              category_code: categoryCode,
              role: a.role,
              lines: n,
            },
          },
          tx,
        );
        const body = { id: session.id, lines: n };
        await this.idempotencyCompletion.complete(
          tx,
          a.idempotencyClaimId,
          body,
          201,
        );
        return body;
      });
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        const open = await this.prisma.stockCountSession.findFirst({
          where: {
            vendorId: a.vendorId,
            branchId: a.branchId,
            status: 'DRAFT',
          },
          select: { id: true },
        });
        throw new ConflictException({
          code: 'COUNT_SESSION_ALREADY_OPEN',
          message:
            'This branch already has an open count - continue it or cancel it',
          details: [{ session_id: open?.id ?? null }],
        });
      }
      throw err;
    }
  }

  /** The session with every line, the review numbers and the summary. */
  async view(vendorId: string, branchId: string, sessionId: string) {
    const s = await this.prisma.stockCountSession.findFirst({
      where: { id: sessionId, vendorId, branchId },
      include: {
        startedBy: {
          select: { customerProfile: { select: { displayName: true } } },
        },
        committedBy: {
          select: { customerProfile: { select: { displayName: true } } },
        },
        cancelledBy: {
          select: { customerProfile: { select: { displayName: true } } },
        },
        category: { select: { nameAr: true, nameEn: true } },
      },
    });
    if (!s) {
      throw new NotFoundException({
        code: 'COUNT_SESSION_NOT_FOUND',
        message: 'No such count on this branch',
      });
    }
    const lines = await this.prisma.$queryRaw<
      {
        variant_id: string;
        title_ar: string;
        title_en: string;
        colour_ar: string | null;
        colour_en: string | null;
        colour_hex: string | null;
        size: string | null;
        baseline: number;
        counted: number;
        scans: number;
        counted_at: Date | null;
        moved_count: number;
      }[]
    >`
      SELECT l."offerVariantId" AS variant_id, vo."titleAr" AS title_ar, vo."titleEn" AS title_en,
        COALESCE(oc."nameAr", ov.colour) AS colour_ar, oc."nameEn" AS colour_en,
        COALESCE(oc.hex, cf.hex) AS colour_hex, COALESCE(ts.label, ov.size) AS size,
        l."baselinePhysical" AS baseline, l.counted, l.scans, l."countedAt" AS counted_at,
        (SELECT count(*)::int FROM stock_movements m
          WHERE m."branchId" = ${branchId} AND m."offerVariantId" = l."offerVariantId"
            AND m."createdAt" >= l."addedAt" AND (m."countSessionId" IS NULL OR m."countSessionId" <> l."sessionId")) AS moved_count
      FROM stock_count_session_lines l
      JOIN offer_variants ov ON ov.id = l."offerVariantId"
      JOIN vendor_offers vo ON vo.id = ov."vendorOfferId"
      LEFT JOIN offer_colors oc ON oc.id = ov."offerColorId"
      LEFT JOIN taxonomy_colors cf ON cf.code = oc."familyCode"
      LEFT JOIN taxonomy_sizes ts ON ts.code = ov."sizeCode"
      WHERE l."sessionId" = ${sessionId}
      ORDER BY vo."titleAr", vo.id, ov."createdAt", ov.id`;
    const now =
      s.status === 'DRAFT'
        ? await physicalNow(
            this.prisma,
            vendorId,
            branchId,
            lines.map((l) => l.variant_id),
          )
        : new Map<string, number>();
    const items = lines.map((l) => {
      const physical =
        s.status === 'DRAFT' ? (now.get(l.variant_id) ?? 0) : l.baseline;
      const counted = l.counted_at ? l.counted : 0;
      return {
        offer_variant_id: l.variant_id,
        title_ar: l.title_ar,
        title_en: l.title_en,
        color_name_ar: l.colour_ar,
        color_name_en: l.colour_en,
        color_hex: l.colour_hex,
        size_label: l.size,
        baseline_physical: l.baseline,
        physical_now: physical,
        counted,
        scans: l.scans,
        is_counted: l.counted_at !== null,
        counted_at: l.counted_at?.toISOString() ?? null,
        difference: counted - physical,
        // the shelf changed since this line entered the count: recount it
        changed_during_session: s.status === 'DRAFT' && physical !== l.baseline,
        movements_since: l.moved_count,
      };
    });
    const who = (
      u: { customerProfile: { displayName: string | null } | null } | null,
    ) => u?.customerProfile?.displayName ?? null;
    return {
      id: s.id,
      number: s.id.slice(0, 8),
      status: s.status,
      branch_id: s.branchId,
      category:
        s.categoryCode && s.category
          ? {
              code: s.categoryCode,
              name_ar: s.category.nameAr,
              name_en: s.category.nameEn,
            }
          : null,
      started_at: s.startedAt.toISOString(),
      started_by: { name: who(s.startedBy), role: s.startedByRole },
      committed_at: s.committedAt?.toISOString() ?? null,
      committed_by: s.committedAt ? { name: who(s.committedBy) } : null,
      cancelled_at: s.cancelledAt?.toISOString() ?? null,
      cancelled_by: s.cancelledAt ? { name: who(s.cancelledBy) } : null,
      cancel_reason: s.cancelReason,
      summary: {
        lines: items.length,
        counted_lines: items.filter((i) => i.is_counted).length,
        counted_pieces: items.reduce((n, i) => n + i.counted, 0),
        not_counted_with_stock: items.filter(
          (i) => !i.is_counted && i.physical_now > 0,
        ).length,
        differences: items.filter((i) => i.difference !== 0).length,
        changed: items.filter((i) => i.changed_during_session).length,
      },
      items,
    };
  }

  /**
   * One scan (or a typed code): +quantity on the colour x size it names.
   * A product barcode with several colours / sizes in the count asks which
   * (`needs_choice`) and counts nothing until `offer_variant_id` is sent.
   */
  async scan(
    a: Actor,
    sessionId: string,
    body: { code?: string; offer_variant_id?: string; quantity?: number },
  ) {
    const quantity = body.quantity ?? 1;
    return this.prisma.$transaction(async (tx) => {
      const s = await this.lockSession(tx, a, sessionId);
      this.requireDraft(s);
      let variantId: string | null = null;
      if (body.offer_variant_id) {
        const v = await tx.offerVariant.findFirst({
          where: { id: body.offer_variant_id, vendorId: a.vendorId },
          select: { id: true },
        });
        variantId = v?.id ?? null;
      } else {
        const raw = (body.code ?? '').replace(/\s+/g, '').toUpperCase();
        if (!raw) {
          throw new BadRequestException({
            code: 'BARCODE_REQUIRED',
            message: 'Scan or type a barcode',
          });
        }
        // the legacy per-colour-size code first (read by the cashier too)
        const legacy = await tx.offerVariant.findFirst({
          where: { vendorId: a.vendorId, storeInventoryBarcode: raw },
          select: { id: true },
        });
        if (legacy) variantId = legacy.id;
        else {
          const n = normalizeBarcode(raw);
          const code = n.ok ? n.code : raw;
          const product = await tx.offerBarcode.findFirst({
            where: { vendorId: a.vendorId, code },
            select: {
              vendorOffer: {
                select: { id: true, titleAr: true, titleEn: true },
              },
            },
          });
          if (!product) {
            throw new NotFoundException({
              code: 'BARCODE_NOT_FOUND',
              message: 'No product of this store has this barcode',
            });
          }
          const choices = await this.choicesFor(
            tx,
            a,
            s,
            product.vendorOffer.id,
          );
          if (choices.length === 0) {
            throw new ConflictException({
              code: 'OUTSIDE_COUNT_SCOPE',
              message: 'This product is not part of this count',
            });
          }
          if (choices.length > 1) {
            return {
              needs_choice: true,
              offer: {
                id: product.vendorOffer.id,
                title_ar: product.vendorOffer.titleAr,
                title_en: product.vendorOffer.titleEn,
              },
              choices,
            };
          }
          variantId = choices[0].offer_variant_id;
        }
      }
      if (!variantId) {
        throw new NotFoundException({
          code: 'BARCODE_NOT_FOUND',
          message: 'No colour and size of this store has this barcode',
        });
      }
      const line = await this.ensureLine(tx, a, s, variantId);
      const [row] = await tx.$queryRaw<{ counted: number; scans: number }[]>`
        UPDATE stock_count_session_lines
        SET counted = (CASE WHEN "countedAt" IS NULL THEN 0 ELSE counted END) + ${quantity},
            scans = scans + 1, "countedAt" = now()
        WHERE id = ${line}
        RETURNING counted, scans`;
      return {
        needs_choice: false,
        line: await this.lineBrief(tx, a, variantId, row.counted, row.scans),
      };
    });
  }

  /** A line's count typed directly (0 allowed: «counted, none found»). */
  async setCount(
    a: Actor,
    sessionId: string,
    variantId: string,
    counted: number,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const s = await this.lockSession(tx, a, sessionId);
      this.requireDraft(s);
      const line = await this.ensureLine(tx, a, s, variantId);
      const [row] = await tx.$queryRaw<{ counted: number; scans: number }[]>`
        UPDATE stock_count_session_lines SET counted = ${counted}, "countedAt" = now()
        WHERE id = ${line} RETURNING counted, scans`;
      return {
        line: await this.lineBrief(tx, a, variantId, row.counted, row.scans),
      };
    });
  }

  /** The shelf changed meanwhile: this line starts again from its physical count now. */
  async recount(a: Actor, sessionId: string, variantId: string) {
    return this.prisma.$transaction(async (tx) => {
      const s = await this.lockSession(tx, a, sessionId);
      this.requireDraft(s);
      const now = await physicalNow(tx, a.vendorId, a.branchId, [variantId]);
      const updated = await tx.$executeRaw`
        UPDATE stock_count_session_lines
        SET "baselinePhysical" = ${Math.max(0, now.get(variantId) ?? 0)}, counted = 0, scans = 0,
            "countedAt" = NULL, "addedAt" = now()
        WHERE "sessionId" = ${s.id} AND "offerVariantId" = ${variantId}`;
      if (updated === 0) {
        throw new NotFoundException({
          code: 'COUNT_LINE_NOT_FOUND',
          message: 'This colour and size is not in this count',
        });
      }
      await this.auditLog.record(
        {
          actorId: a.userId,
          correlationId: a.correlationId,
          action: 'stock_count_session.line_recount',
          entityType: 'StockCountSession',
          entityId: s.id,
          afterState: {
            offer_variant_id: variantId,
            baseline_physical: now.get(variantId) ?? 0,
            role: a.role,
          },
        },
        tx,
      );
      return { ok: true };
    });
  }

  async commit(a: Actor, sessionId: string) {
    return this.prisma.$transaction(
      async (tx) => {
        const s = await this.lockSession(tx, a, sessionId);
        this.requireDraft(s);
        const lines = await tx.stockCountSessionLine.findMany({
          where: { sessionId: s.id },
          select: {
            offerVariantId: true,
            baselinePhysical: true,
            counted: true,
            countedAt: true,
          },
        });
        // a line with nothing on either side and no stock row has nothing to do
        const withRow = new Set(
          (
            await tx.branchStock.findMany({
              where: {
                branchId: a.branchId,
                offerVariantId: { in: lines.map((l) => l.offerVariantId) },
              },
              select: { offerVariantId: true },
            })
          ).map((r) => r.offerVariantId),
        );
        const counted = (l: (typeof lines)[number]) =>
          l.countedAt ? l.counted : 0;
        const targets = lines.filter(
          (l) =>
            withRow.has(l.offerVariantId) ||
            counted(l) > 0 ||
            l.baselinePhysical > 0,
        );
        const locked = await lockLinesBatch(
          tx,
          a.vendorId,
          a.branchId,
          targets.map((l) => l.offerVariantId),
        );
        // the shelf moved under a line since it entered the count: refuse the
        // whole commit, name the lines (recount them) - nothing is written
        const changed = targets
          .filter(
            (l) =>
              locked.get(l.offerVariantId)!.physical !== l.baselinePhysical,
          )
          .map((l) => ({
            offer_variant_id: l.offerVariantId,
            baseline_physical: l.baselinePhysical,
            physical_now: locked.get(l.offerVariantId)!.physical,
          }));
        if (changed.length > 0) {
          throw new ConflictException({
            code: 'COUNT_LINES_CHANGED',
            message:
              'The pieces of some lines changed during the count - recount those lines, then commit again',
            details: changed,
          });
        }
        const note = `جرد شامل #${s.id.slice(0, 8)}`;
        const summary = {
          lines: lines.length,
          changed_lines: 0,
          increased: 0,
          decreased: 0,
          short_lines: 0,
        };
        const now = new Date();
        for (const l of targets) {
          const line = locked.get(l.offerVariantId)!;
          const c = counted(l);
          if (c !== line.physical) {
            const written = await writePhysical(tx, line, c);
            const movement = await tx.stockMovement.create({
              data: {
                vendorId: a.vendorId,
                branchId: a.branchId,
                offerVariantId: l.offerVariantId,
                quantityDelta: c - line.physical,
                resultingQuantity: written.quantity,
                reason: 'COUNT_CORRECTION',
                reasonNote: note,
                actorId: a.userId,
                actorRole: a.role,
                countSessionId: s.id,
              },
            });
            summary.changed_lines += 1;
            if (c > line.physical) summary.increased += c - line.physical;
            else summary.decreased += line.physical - c;
            if (written.shortage > 0) summary.short_lines += 1;
            await this.auditLog.record(
              {
                actorId: a.userId,
                correlationId: a.correlationId,
                action: 'stock_movement.recorded',
                entityType: 'StockMovement',
                entityId: movement.id,
                afterState: {
                  reason: 'COUNT_CORRECTION',
                  count_session_id: s.id,
                  offer_variant_id: l.offerVariantId,
                  physical_before: line.physical,
                  counted: c,
                  shortage_after: written.shortage,
                  available_after: written.available,
                },
              },
              tx,
            );
            if (line.offerWideBefore === 0 && written.offerWideAfter > 0) {
              await enqueueFavoriteNotification(tx, this.outbox, {
                eventType: 'favorite.back_in_stock',
                alertType: 'BACK_IN_STOCK',
                offerVariantId: l.offerVariantId,
                payload: {
                  vendor_id: a.vendorId,
                  offer_variant_id: l.offerVariantId,
                },
              });
              await enqueueVariantAvailabilityNotifications(tx, this.outbox, {
                vendorId: a.vendorId,
                offerVariantId: l.offerVariantId,
              });
            }
            if (
              crossesIntoLowStock(
                line.quantity - line.held,
                written.available,
                line.threshold,
              ) &&
              (await claimLowStockAlert(tx, a.branchId, l.offerVariantId))
            ) {
              await enqueueLowStockAlert(tx, this.outbox, {
                vendorId: a.vendorId,
                branchId: a.branchId,
                offerVariantId: l.offerVariantId,
                remainingQuantity: written.available,
              });
            }
          }
          // a line was looked at: its physical-count time, even when equal
          await tx.branchStock.update({
            where: { id: line.id },
            data: { lastPhysicalCountAt: now },
          });
        }
        await tx.stockCountSession.update({
          where: { id: s.id },
          data: {
            status: 'COMMITTED',
            committedById: a.userId,
            committedAt: now,
          },
        });
        await this.auditLog.record(
          {
            actorId: a.userId,
            correlationId: a.correlationId,
            action: 'stock_count_session.committed',
            entityType: 'StockCountSession',
            entityId: s.id,
            afterState: { ...summary, role: a.role, branch_id: a.branchId },
          },
          tx,
        );
        const body = { id: s.id, status: 'COMMITTED', summary };
        await this.idempotencyCompletion.complete(
          tx,
          a.idempotencyClaimId,
          body,
          200,
        );
        return body;
      },
      { timeout: 60_000 },
    );
  }

  async cancel(a: Actor, sessionId: string, reason: string | null) {
    return this.prisma.$transaction(async (tx) => {
      const s = await this.lockSession(tx, a, sessionId);
      this.requireDraft(s);
      const now = new Date();
      await tx.stockCountSession.update({
        where: { id: s.id },
        data: {
          status: 'CANCELLED',
          cancelledById: a.userId,
          cancelledAt: now,
          cancelReason: reason,
        },
      });
      await this.auditLog.record(
        {
          actorId: a.userId,
          correlationId: a.correlationId,
          action: 'stock_count_session.cancelled',
          entityType: 'StockCountSession',
          entityId: s.id,
          afterState: { reason, role: a.role, branch_id: a.branchId },
        },
        tx,
      );
      const body = { id: s.id, status: 'CANCELLED' };
      await this.idempotencyCompletion.complete(
        tx,
        a.idempotencyClaimId,
        body,
        200,
      );
      return body;
    });
  }

  /** The colours x sizes of a product inside this count's scope. */
  private async choicesFor(
    tx: Prisma.TransactionClient,
    a: Actor,
    s: SessionRow,
    offerId: string,
  ) {
    const rows = await tx.$queryRaw<
      {
        offer_variant_id: string;
        colour_ar: string | null;
        colour_en: string | null;
        colour_hex: string | null;
        size: string | null;
        counted: number | null;
      }[]
    >`
      SELECT ov.id AS offer_variant_id, COALESCE(oc."nameAr", ov.colour) AS colour_ar, oc."nameEn" AS colour_en,
        COALESCE(oc.hex, cf.hex) AS colour_hex, COALESCE(ts.label, ov.size) AS size,
        (SELECT CASE WHEN l."countedAt" IS NULL THEN 0 ELSE l.counted END FROM stock_count_session_lines l
          WHERE l."sessionId" = ${s.id} AND l."offerVariantId" = ov.id) AS counted
      FROM offer_variants ov
      LEFT JOIN offer_colors oc ON oc.id = ov."offerColorId"
      LEFT JOIN taxonomy_colors cf ON cf.code = oc."familyCode"
      LEFT JOIN taxonomy_sizes ts ON ts.code = ov."sizeCode"
      WHERE ov."vendorOfferId" = ${offerId} AND ${this.scopeSql(a.vendorId, s.categoryCode)}
      ORDER BY ov."createdAt", ov.id`;
    return rows.map((r) => ({ ...r, counted: r.counted ?? 0 }));
  }

  /** The session's line of this colour x size - added now (at its physical
   * count now) when it was not in the session (a product added meanwhile). */
  private async ensureLine(
    tx: Prisma.TransactionClient,
    a: Actor,
    s: SessionRow,
    variantId: string,
  ): Promise<string> {
    const found = await tx.stockCountSessionLine.findUnique({
      where: {
        sessionId_offerVariantId: {
          sessionId: s.id,
          offerVariantId: variantId,
        },
      },
      select: { id: true },
    });
    if (found) return found.id;
    const [inScope] = await tx.$queryRaw<{ id: string }[]>`
      SELECT ov.id FROM offer_variants ov WHERE ov.id = ${variantId} AND ${this.scopeSql(a.vendorId, s.categoryCode)}`;
    if (!inScope) {
      throw new ConflictException({
        code: 'OUTSIDE_COUNT_SCOPE',
        message: 'This colour and size is not part of this count',
      });
    }
    const now = await physicalNow(tx, a.vendorId, a.branchId, [variantId]);
    const created = await tx.stockCountSessionLine.create({
      data: {
        sessionId: s.id,
        vendorId: a.vendorId,
        offerVariantId: variantId,
        baselinePhysical: Math.max(0, now.get(variantId) ?? 0),
      },
      select: { id: true },
    });
    return created.id;
  }

  private async lineBrief(
    tx: Prisma.TransactionClient,
    a: Actor,
    variantId: string,
    counted: number,
    scans: number,
  ) {
    const [v] = await tx.$queryRaw<
      {
        title_ar: string;
        title_en: string;
        colour_ar: string | null;
        colour_en: string | null;
        size: string | null;
      }[]
    >`
      SELECT vo."titleAr" AS title_ar, vo."titleEn" AS title_en,
        COALESCE(oc."nameAr", ov.colour) AS colour_ar, oc."nameEn" AS colour_en, COALESCE(ts.label, ov.size) AS size
      FROM offer_variants ov
      JOIN vendor_offers vo ON vo.id = ov."vendorOfferId"
      LEFT JOIN offer_colors oc ON oc.id = ov."offerColorId"
      LEFT JOIN taxonomy_sizes ts ON ts.code = ov."sizeCode"
      WHERE ov.id = ${variantId} AND ov."vendorId" = ${a.vendorId}`;
    return {
      offer_variant_id: variantId,
      title_ar: v.title_ar,
      title_en: v.title_en,
      color_name_ar: v.colour_ar,
      color_name_en: v.colour_en,
      size_label: v.size,
      counted,
      scans,
    };
  }
}
