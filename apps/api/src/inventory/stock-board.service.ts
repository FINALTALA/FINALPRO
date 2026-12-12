import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import { isLowNow } from '../common/low-stock-alert.util';
import {
  decodeCursor,
  encodeCursor,
  isIsoDateString,
  isUuidLike,
  parseLimit,
} from '../platform-admin/cursor.util';
import { PrismaService } from '../prisma/prisma.service';
import { saleNumberLabel } from '../store-pos/store-sales.service';
import { printableBarcode } from '../common/barcode.util';
import { affectedOrders, physicalOf } from './stock-integrity';
import { correctionRight } from './stock-line-write.service';

/**
 * «إدارة مخزون الفرع v1» (2026-11-22): the branch's stock board, one line's
 * details and its stock log - READ ONLY. Every write stays on the existing
 * stock endpoints (movements, confirm-count, safety-stock).
 *
 * A line = one colour x size (offer variant) of the store, with this
 * branch's stock row (or none yet = 0) - the same set the old paginated
 * list showed. available = quantity - reserved (checkout holds).
 *   out of stock: available <= 0
 *   low:          available > 0 and at or below the owner's threshold, or
 *                 1-3 while no threshold is set (the alert's own rule)
 *   not counted lately: there are pieces and no physical count in 7 days
 *   short (2026-11-25): a count found fewer pieces than are promised
 * The words physical / in open orders / reserved / shortage are defined
 * once in stock-integrity.ts.
 */
const STALE_DAYS = 7;
export const BOARD_FILTERS = [
  'all',
  'low',
  'out',
  'stale',
  'shortage',
] as const;
export type BoardFilter = (typeof BOARD_FILTERS)[number];

const AVAILABLE = Prisma.sql`(COALESCE(bs.quantity, 0) - COALESCE(bs."reservedQuantity", 0))`;
const THRESHOLD = Prisma.sql`COALESCE(bs."safetyStockThreshold", 0)`;
const IS_OUT = Prisma.sql`(${AVAILABLE} <= 0)`;
const IS_LOW = Prisma.sql`(${AVAILABLE} > 0 AND ((${THRESHOLD} > 0 AND ${AVAILABLE} <= ${THRESHOLD}) OR (${THRESHOLD} = 0 AND ${AVAILABLE} <= 3)))`;
const SHORTAGE = Prisma.sql`COALESCE(bs."shortageQuantity", 0)`;
const OPEN = Prisma.sql`COALESCE(oo.n, 0)`;
const PHYSICAL = Prisma.sql`(COALESCE(bs.quantity, 0) + ${OPEN} - ${SHORTAGE})`;
const IS_STALE = Prisma.sql`(${PHYSICAL} > 0 AND (bs."lastPhysicalCountAt" IS NULL OR bs."lastPhysicalCountAt" < now() - make_interval(days => ${STALE_DAYS})))`;
const IS_SHORT = Prisma.sql`(${SHORTAGE} > 0)`;
const LINE_COLUMNS = Prisma.sql`ov.id AS variant_id, COALESCE(bs.quantity, 0)::int AS quantity,
  COALESCE(bs."reservedQuantity", 0)::int AS reserved, ${THRESHOLD}::int AS threshold,
  bs."lastPhysicalCountAt" AS counted_at, ${SHORTAGE}::int AS shortage, ${OPEN}::int AS open`;

interface BoardSqlRow {
  variant_id: string;
  quantity: number;
  reserved: number;
  threshold: number;
  counted_at: Date | null;
  shortage: number;
  open: number;
}

function likeEscape(s: string) {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

@Injectable()
export class StockBoardService {
  constructor(private readonly prisma: PrismaService) {}

  private searchSql(raw: string | undefined): Prisma.Sql | null {
    const q = (raw ?? '').trim();
    if (!q) return null;
    if (q.length > 60) {
      throw new BadRequestException({
        code: 'INVALID_SEARCH',
        message: 'The search is too long',
      });
    }
    const like = `%${likeEscape(q.toLowerCase())}%`;
    return Prisma.sql`(
      lower(vo."titleAr") LIKE ${like} OR lower(vo."titleEn") LIKE ${like}
      OR lower(ov."sellerSku") LIKE ${like}
      OR ov."storeInventoryBarcode" = ${q}
      OR EXISTS (SELECT 1 FROM offer_barcodes ob WHERE ob."vendorOfferId" = vo.id AND ob."vendorId" = vo."vendorId" AND ob.code = ${q})
    )`;
  }

  private base(vendorId: string, branchId: string, where: Prisma.Sql[]) {
    return Prisma.sql`
      FROM offer_variants ov
      JOIN vendor_offers vo ON vo.id = ov."vendorOfferId"
      LEFT JOIN branch_stock bs ON bs."offerVariantId" = ov.id AND bs."branchId" = ${branchId}
      LEFT JOIN (
        SELECT boi."offerVariantId" AS vid, sum(boi.quantity)::int AS n
        FROM branch_order_items boi
        JOIN branch_orders bo ON bo.id = boi."branchOrderId"
        WHERE bo."vendorId" = ${vendorId} AND bo."branchId" = ${branchId}
          AND bo.status IN ('PLACED', 'PREPARING') AND boi."cancelledAt" IS NULL
        GROUP BY boi."offerVariantId"
      ) oo ON oo.vid = ov.id
      WHERE ${Prisma.join([Prisma.sql`ov."vendorId" = ${vendorId}`, ...where], ' AND ')}`;
  }

  async board(
    vendorId: string,
    branchId: string,
    query: {
      q?: string;
      filter?: BoardFilter;
      cursor?: string;
      limit?: string;
      variant?: string;
    },
  ) {
    const filter: BoardFilter = query.filter ?? 'all';
    const limit = parseLimit(query.limit, 50);
    const offset = query.cursor ? Number(query.cursor) : 0;
    const where: Prisma.Sql[] = [];
    const search = this.searchSql(query.q);
    if (search) where.push(search);
    if (filter === 'low') where.push(IS_LOW);
    if (filter === 'out') where.push(IS_OUT);
    if (filter === 'stale') where.push(IS_STALE);
    if (filter === 'shortage') where.push(IS_SHORT);

    const rows = await this.prisma.$queryRaw<BoardSqlRow[]>`
      SELECT ${LINE_COLUMNS}
      ${this.base(vendorId, branchId, where)}
      ORDER BY vo."titleAr" ASC, vo.id ASC, ov."createdAt" ASC, ov.id ASC
      LIMIT ${limit + 1} OFFSET ${offset}`;
    // the summary: the whole branch, whatever the search or filter
    const [sum] = await this.prisma.$queryRaw<
      {
        pieces: number;
        lines: number;
        low: number;
        out: number;
        stale: number;
        short: number;
      }[]
    >`
      SELECT COALESCE(sum(${PHYSICAL}), 0)::int AS pieces, count(*)::int AS lines,
        (count(*) FILTER (WHERE ${IS_LOW}))::int AS low,
        (count(*) FILTER (WHERE ${IS_OUT}))::int AS out,
        (count(*) FILTER (WHERE ${IS_STALE}))::int AS stale,
        (count(*) FILTER (WHERE ${IS_SHORT}))::int AS short
      ${this.base(vendorId, branchId, [])}`;

    let pinned: BoardSqlRow | null = null;
    if (query.variant) {
      if (!isUuidLike(query.variant)) {
        throw new BadRequestException({
          code: 'INVALID_VARIANT',
          message: 'variant must be an id',
        });
      }
      const found = await this.prisma.$queryRaw<BoardSqlRow[]>`
        SELECT ${LINE_COLUMNS}
        ${this.base(vendorId, branchId, [Prisma.sql`ov.id = ${query.variant}`])}`;
      pinned = found[0] ?? null;
    }

    const page = rows.slice(0, limit);
    const views = await this.views(vendorId, [
      ...page,
      ...(pinned ? [pinned] : []),
    ]);
    return {
      summary: {
        total_pieces: sum.pieces,
        lines: sum.lines,
        low: sum.low,
        out: sum.out,
        stale: sum.stale,
        shortage: sum.short,
      },
      items: page.map((r) => views.get(r.variant_id)!),
      next_cursor: rows.length > limit ? String(offset + limit) : null,
      filter,
      // a link from a low-stock notice: that line, wherever it sits in the
      // list (null when it is not this store's)
      pinned: pinned ? views.get(pinned.variant_id)! : null,
    };
  }

  /** Display rows: names, colour, size, image, the numbers and the flags. */
  private async views(vendorId: string, rows: BoardSqlRow[]) {
    const ids = [...new Set(rows.map((r) => r.variant_id))];
    const variants = await this.prisma.offerVariant.findMany({
      where: { vendorId, id: { in: ids } },
      select: {
        id: true,
        viaVariantCode: true,
        vendorOfferId: true,
        sellerSku: true,
        storeInventoryBarcode: true,
        colour: true,
        size: true,
        vendorOffer: {
          select: { viaCode: true, titleAr: true, titleEn: true },
        },
        offerColor: {
          select: {
            nameAr: true,
            nameEn: true,
            hex: true,
            family: { select: { hex: true } },
          },
        },
        sizeOption: { select: { label: true } },
      },
    });
    const offerIds = [...new Set(variants.map((v) => v.vendorOfferId))];
    const media = await this.prisma.offerVariantMedia.findMany({
      where: {
        vendorId,
        kind: 'PRIMARY',
        mediaType: 'IMAGE',
        offerVariant: { vendorOfferId: { in: offerIds } },
      },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
      select: {
        url: true,
        offerVariantId: true,
        offerVariant: { select: { vendorOfferId: true } },
      },
    });
    const byVariant = new Map<string, string>();
    const byOffer = new Map<string, string>();
    for (const m of media) {
      if (!byVariant.has(m.offerVariantId))
        byVariant.set(m.offerVariantId, m.url);
      if (!byOffer.has(m.offerVariant.vendorOfferId))
        byOffer.set(m.offerVariant.vendorOfferId, m.url);
    }
    const vBy = new Map(variants.map((v) => [v.id, v]));
    const out = new Map<string, ReturnType<typeof lineView>>();
    for (const r of rows) {
      const v = vBy.get(r.variant_id);
      if (!v) continue;
      out.set(
        r.variant_id,
        lineView(
          r,
          v,
          byVariant.get(v.id) ?? byOffer.get(v.vendorOfferId) ?? null,
        ),
      );
    }
    return out;
  }

  /**
   * One line: the board's row (physical / in open orders / reserved /
   * available / shortage) and, while a count found fewer pieces than are
   * promised, the shortage notice: the store OWNER gets the open orders of
   * this line, oldest first, each marked covered or not (the pieces on the
   * shelf go to the oldest orders first); a branch employee gets the
   * operational warning and the counts only - deciding about those orders
   * is the owner's. Read only.
   */
  async detail(
    vendorId: string,
    branchId: string,
    offerVariantId: string,
    role: string | null = null,
  ) {
    const found = await this.prisma.$queryRaw<BoardSqlRow[]>`
      SELECT ${LINE_COLUMNS}
      ${this.base(vendorId, branchId, [Prisma.sql`ov.id = ${offerVariantId}`])}`;
    const views = await this.views(vendorId, found);
    const view = views.get(offerVariantId)!;
    let shortage: {
      quantity: number;
      affected_orders: number;
      uncovered_orders: number;
      orders: ReturnType<typeof affectedOrders> extends Promise<infer T>
        ? T | null
        : never;
    } | null = null;
    if (view.shortage_quantity > 0) {
      const orders = await affectedOrders(
        this.prisma,
        vendorId,
        branchId,
        offerVariantId,
        view.physical_quantity,
      );
      shortage = {
        quantity: view.shortage_quantity,
        affected_orders: orders.length,
        uncovered_orders: orders.filter((o) => !o.is_covered).length,
        orders: role === 'OWNER' ? orders : null,
      };
    }
    // 2026-11-26: what a receipt label prints - the product's existing
    // barcode (the primary one, else the first; the store's own barcode
    // system, never a new one) and the store's name. Never a price.
    const offer = await this.prisma.offerVariant.findUnique({
      where: { id: offerVariantId },
      select: { vendorOfferId: true },
    });
    const barcode = offer
      ? await this.prisma.offerBarcode.findFirst({
          where: { vendorId, vendorOfferId: offer.vendorOfferId },
          orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
          select: { code: true, format: true },
        })
      : null;
    const vendor = await this.prisma.vendor.findUnique({
      where: { id: vendorId },
      select: { displayName: true, legalName: true },
    });
    return {
      ...view,
      shortage,
      label: barcode
        ? {
            code: barcode.code,
            display_code: printableBarcode(barcode.code, barcode.format),
            format: barcode.format,
          }
        : null,
      store_name: vendor?.displayName || vendor?.legalName || '',
    };
  }

  /** The line's stock log, newest first (keyset pages). */
  async ledger(
    vendorId: string,
    branchId: string,
    offerVariantId: string,
    query: { cursor?: string; limit?: string },
    viewer: { userId: string; role: string | null } = {
      userId: '',
      role: null,
    },
  ) {
    const limit = parseLimit(query.limit, 50);
    const cursor = decodeCursor(query.cursor, [isIsoDateString, isUuidLike]);
    const where: Prisma.StockMovementWhereInput = {
      vendorId,
      branchId,
      offerVariantId,
    };
    if (cursor) {
      const [at, id] = cursor as [string, string];
      where.OR = [
        { createdAt: { lt: new Date(at) } },
        { createdAt: new Date(at), id: { lt: id } },
      ];
    }
    const rows = await this.prisma.stockMovement.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      select: {
        id: true,
        createdAt: true,
        quantityDelta: true,
        resultingQuantity: true,
        reason: true,
        reasonNote: true,
        actorId: true,
        actorRole: true,
        branchOrderId: true,
        returnId: true,
        outCategory: true,
        correctsMovementId: true,
        shortageAfter: true,
        countSessionId: true,
        actor: {
          select: { customerProfile: { select: { displayName: true } } },
        },
        storeSaleItemSold: {
          select: { storeSale: { select: { saleNumber: true } } },
        },
        storeSaleItemVoided: {
          select: { storeSale: { select: { saleNumber: true } } },
        },
      },
    });
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    // 2026-11-25: how much of each line on this page was corrected so far
    const corrected = new Map<string, number>();
    if (page.length > 0) {
      const sums = await this.prisma.$queryRaw<{ id: string; n: number }[]>`
        SELECT "correctsMovementId" AS id, sum(abs("quantityDelta"))::int AS n
        FROM stock_movements
        WHERE "correctsMovementId" IN (${Prisma.join(page.map((m) => m.id))})
        GROUP BY "correctsMovementId"`;
      for (const r of sums) corrected.set(r.id, r.n);
    }
    const now = Date.now();
    return {
      items: page.map((m) => {
        const role = m.actorRole;
        // a shopper is «العميلة», never her name; the system has no actor
        const actor =
          !m.actorId || role === 'SYSTEM'
            ? { kind: 'system' as const }
            : role === 'CUSTOMER'
              ? { kind: 'customer' as const }
              : {
                  kind: 'person' as const,
                  name: m.actor?.customerProfile?.displayName ?? null,
                  // the role at that moment - only when it was recorded
                  role: role ?? null,
                };
        const sale =
          m.storeSaleItemSold?.storeSale ?? m.storeSaleItemVoided?.storeSale;
        const reference = m.branchOrderId
          ? {
              kind: 'order' as const,
              id: m.branchOrderId,
              number: m.branchOrderId.slice(0, 8),
            }
          : sale
            ? {
                kind: 'store_sale' as const,
                number: saleNumberLabel(sale.saleNumber),
              }
            : m.returnId
              ? {
                  kind: 'return' as const,
                  id: m.returnId,
                  number: m.returnId.slice(0, 8),
                }
              : m.countSessionId
                ? {
                    // 2026-11-26: a full count's commit
                    kind: 'count_session' as const,
                    id: m.countSessionId,
                    number: m.countSessionId.slice(0, 8),
                  }
                : null;
        return {
          id: m.id,
          at: m.createdAt.toISOString(),
          delta: m.quantityDelta,
          resulting_quantity: m.resultingQuantity,
          reason: m.reason,
          note: m.reasonNote,
          actor,
          reference,
          out_category: m.outCategory,
          shortage_after: m.shortageAfter,
          corrects_movement_id: m.correctsMovementId,
          corrected_quantity: corrected.get(m.id) ?? 0,
          correction: correctionView(
            correctionRight(m, corrected.get(m.id) ?? 0, viewer, now),
          ),
        };
      }),
      next_cursor:
        rows.length > limit && last
          ? encodeCursor([last.createdAt.toISOString(), last.id])
          : null,
    };
  }
}

/** What the viewer may do with a log line: correct up to `remaining`, or
 * why not (for the screen's words). Lines no one can correct say nothing. */
function correctionView(r: {
  allowed: boolean;
  remaining: number;
  blocked: string | null;
}) {
  if (r.blocked === 'NOT_CORRECTABLE') return null;
  return {
    allowed: r.allowed,
    remaining: r.remaining,
    blocked: r.allowed ? null : r.blocked,
  };
}

function lineView(
  r: BoardSqlRow,
  v: {
    id: string;
    viaVariantCode: string;
    vendorOfferId: string;
    sellerSku: string;
    storeInventoryBarcode: string;
    colour: string | null;
    size: string | null;
    vendorOffer: { viaCode: string; titleAr: string; titleEn: string };
    offerColor: {
      nameAr: string;
      nameEn: string | null;
      hex: string | null;
      family: { hex: string | null };
    } | null;
    sizeOption: { label: string } | null;
  },
  imageUrl: string | null,
) {
  const available = r.quantity - r.reserved;
  const physical = physicalOf(r.quantity, r.open, r.shortage);
  const counted = r.counted_at ? new Date(r.counted_at) : null;
  return {
    offer_variant_id: v.id,
    offer_id: v.vendorOfferId,
    title_ar: v.vendorOffer.titleAr,
    title_en: v.vendorOffer.titleEn,
    color_name_ar: v.offerColor?.nameAr ?? v.colour ?? null,
    color_name_en: v.offerColor?.nameEn ?? null,
    color_hex: v.offerColor
      ? (v.offerColor.hex ?? v.offerColor.family.hex)
      : null,
    size_label: v.sizeOption?.label ?? v.size ?? null,
    via_code: v.vendorOffer.viaCode,
    via_variant_code: v.viaVariantCode,
    sku: v.sellerSku,
    store_barcode: v.storeInventoryBarcode,
    image_url: imageUrl,
    quantity: r.quantity,
    /** live checkout holds (kept under its old name) */
    reserved_quantity: r.reserved,
    available_quantity: available,
    // 2026-11-25: the counted words (stock-integrity.ts)
    physical_quantity: physical,
    in_open_orders: r.open,
    reserved_total: r.open + r.reserved,
    shortage_quantity: r.shortage,
    is_short: r.shortage > 0,
    safety_stock_threshold: r.threshold,
    last_physical_count_at: counted?.toISOString() ?? null,
    is_out: available <= 0,
    is_low: isLowNow(available, r.threshold),
    is_stale:
      physical > 0 &&
      (counted === null ||
        counted.getTime() < Date.now() - STALE_DAYS * 24 * 3600_000),
  };
}
