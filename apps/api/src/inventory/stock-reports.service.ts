import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import {
  sanitizeCsvFormulaField,
  toCsvRow,
} from '../platform-admin/audit-log-export.util';
import { PrismaService } from '../prisma/prisma.service';
import { saleNumberLabel } from '../store-pos/store-sales.service';

/**
 * «أدوات وتقارير المخزون» (2026-11-26) - READ ONLY:
 *  - the stock movements log of one branch (or, for the owner, every branch)
 *    with the screen's filters: period (Palestine days), reason(s), search
 *    (product name, SKU or barcode); paged for the screen, whole for CSV;
 *  - its CSV (formula-injection safe; quantities only - no cost, no profit,
 *    no supplier, no order data beyond the order number);
 *  - the owner's loss report: damage, loss, count differences and non-sale
 *    taking-out by category, in PIECES only, with the lines behind them.
 * The branch scope of a branch employee is the guard's (the route carries
 * her :branchId); the all-branches routes are OWNER-only.
 */
export const LOG_REASONS = [
  'RECEIVE',
  'COUNT_CORRECTION',
  'DAMAGE',
  'LOSS',
  'INTERNAL_USE',
  'ENTRY_CORRECTION',
  'SALE',
  'STORE_SALE_VOID',
  'ORDER_SALE',
  'ORDER_CANCEL_RESTOCK',
  'RETURN_RESTOCK',
  'EXCHANGE_FULFILLED',
  'INITIAL_STOCK',
] as const;
/** The loss report's own reasons (an entry correction of one of them nets it). */
const LOSS_REASONS = ['DAMAGE', 'LOSS', 'COUNT_CORRECTION', 'INTERNAL_USE'];
export const EXPORT_ROW_LIMIT = 20000;
const REPORT_LINE_LIMIT = 500;

export interface LogFilters {
  branchId: string | null;
  from?: string;
  to?: string;
  reason?: string;
  q?: string;
}

interface LogSqlRow {
  id: string;
  created_at: Date;
  branch_id: string;
  branch_name: string;
  variant_id: string;
  title_ar: string;
  title_en: string;
  colour_ar: string | null;
  colour_en: string | null;
  size: string | null;
  delta: number;
  resulting: number;
  shortage_after: number | null;
  reason: string;
  out_category: string | null;
  note: string;
  actor_id: string | null;
  actor_role: string | null;
  actor_name: string | null;
  branch_order_id: string | null;
  return_id: string | null;
  corrects_id: string | null;
  original_reason: string | null;
  count_session_id: string | null;
  sale_number: number | null;
}

function likeEscape(s: string) {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}
const DAY = /^\d{4}-\d{2}-\d{2}$/;

@Injectable()
export class StockReportsService {
  constructor(private readonly prisma: PrismaService) {}

  /** The WHERE of the log: always this store; the branch when given. */
  private where(vendorId: string, f: LogFilters): Prisma.Sql {
    const parts: Prisma.Sql[] = [Prisma.sql`sm."vendorId" = ${vendorId}`];
    if (f.branchId) parts.push(Prisma.sql`sm."branchId" = ${f.branchId}`);
    // Palestine calendar days (timestamps are UTC without a zone)
    const local = Prisma.sql`((sm."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Hebron')::date`;
    for (const [k, v] of [
      ['from', f.from],
      ['to', f.to],
    ] as const) {
      if (v === undefined || v === '') continue;
      if (!DAY.test(v) || Number.isNaN(Date.parse(v))) {
        throw new BadRequestException({
          code: 'INVALID_DATE',
          message: `${k} must be a date (YYYY-MM-DD)`,
        });
      }
      parts.push(
        k === 'from'
          ? Prisma.sql`${local} >= ${v}::date`
          : Prisma.sql`${local} <= ${v}::date`,
      );
    }
    if (f.from && f.to && f.from > f.to) {
      throw new BadRequestException({
        code: 'INVALID_DATE_RANGE',
        message: 'from is after to',
      });
    }
    if (f.reason) {
      const reasons = f.reason.split(',').map((r) => r.trim());
      if (
        !reasons.length ||
        reasons.some((r) => !(LOG_REASONS as readonly string[]).includes(r))
      ) {
        throw new BadRequestException({
          code: 'INVALID_REASON',
          message: `reason must be one or more of ${LOG_REASONS.join(', ')}`,
        });
      }
      parts.push(Prisma.sql`sm.reason::text IN (${Prisma.join(reasons)})`);
    }
    const q = (f.q ?? '').trim();
    if (q) {
      if (q.length > 60) {
        throw new BadRequestException({
          code: 'INVALID_SEARCH',
          message: 'The search is too long',
        });
      }
      const like = `%${likeEscape(q.toLowerCase())}%`;
      parts.push(Prisma.sql`(
        lower(vo."titleAr") LIKE ${like} OR lower(vo."titleEn") LIKE ${like}
        OR lower(ov."sellerSku") LIKE ${like} OR ov."storeInventoryBarcode" = ${q.toUpperCase()}
        OR EXISTS (SELECT 1 FROM offer_barcodes ob WHERE ob."vendorOfferId" = vo.id AND ob."vendorId" = vo."vendorId" AND ob.code = ${q.toUpperCase()})
      )`);
    }
    return Prisma.join(parts, ' AND ');
  }

  private select(where: Prisma.Sql, tail: Prisma.Sql) {
    return this.prisma.$queryRaw<LogSqlRow[]>`
      SELECT sm.id, sm."createdAt" AS created_at, sm."branchId" AS branch_id, b.name AS branch_name,
        sm."offerVariantId" AS variant_id, vo."titleAr" AS title_ar, vo."titleEn" AS title_en,
        COALESCE(oc."nameAr", ov.colour) AS colour_ar, oc."nameEn" AS colour_en,
        COALESCE(ts.label, ov.size) AS size,
        sm."quantityDelta" AS delta, sm."resultingQuantity" AS resulting, sm."shortageAfter" AS shortage_after,
        sm.reason::text AS reason, sm."outCategory" AS out_category, sm."reasonNote" AS note,
        sm."actorId" AS actor_id, sm."actorRole" AS actor_role, cp."displayName" AS actor_name,
        sm."branchOrderId" AS branch_order_id, sm."returnId" AS return_id,
        sm."correctsMovementId" AS corrects_id, orig.reason::text AS original_reason,
        sm."countSessionId" AS count_session_id,
        COALESCE(sa."saleNumber", sv."saleNumber") AS sale_number
      FROM stock_movements sm
      JOIN store_branches b ON b.id = sm."branchId"
      JOIN offer_variants ov ON ov.id = sm."offerVariantId"
      JOIN vendor_offers vo ON vo.id = ov."vendorOfferId"
      LEFT JOIN offer_colors oc ON oc.id = ov."offerColorId"
      LEFT JOIN taxonomy_sizes ts ON ts.code = ov."sizeCode"
      LEFT JOIN customer_profiles cp ON cp."userId" = sm."actorId"
      LEFT JOIN stock_movements orig ON orig.id = sm."correctsMovementId"
      LEFT JOIN store_sale_items si ON si."saleMovementId" = sm.id
      LEFT JOIN store_sales sa ON sa.id = si."storeSaleId"
      LEFT JOIN store_sale_items vi ON vi."voidMovementId" = sm.id
      LEFT JOIN store_sales sv ON sv.id = vi."storeSaleId"
      WHERE ${where}
      ${tail}`;
  }

  /** The screen's page (offset paging, newest first). */
  async log(
    vendorId: string,
    f: LogFilters,
    cursor?: string,
    limitRaw?: string,
  ) {
    const limit = Math.min(Math.max(Number(limitRaw) || 50, 1), 100);
    const offset = cursor && /^\d{1,7}$/.test(cursor) ? Number(cursor) : 0;
    const rows = await this.select(
      this.where(vendorId, f),
      Prisma.sql`ORDER BY sm."createdAt" DESC, sm.id DESC LIMIT ${limit + 1} OFFSET ${offset}`,
    );
    return {
      items: rows.slice(0, limit).map(logView),
      next_cursor: rows.length > limit ? String(offset + limit) : null,
    };
  }

  /** The same lines as a CSV (UTF-8 with a BOM, so Excel reads Arabic). */
  async csv(vendorId: string, f: LogFilters, lang: 'ar' | 'en') {
    const rows = await this.select(
      this.where(vendorId, f),
      Prisma.sql`ORDER BY sm."createdAt" DESC, sm.id DESC LIMIT ${EXPORT_ROW_LIMIT + 1}`,
    );
    if (rows.length > EXPORT_ROW_LIMIT) {
      throw new BadRequestException({
        code: 'EXPORT_TOO_LARGE',
        message: `This export would exceed ${EXPORT_ROW_LIMIT} lines - choose a shorter period`,
      });
    }
    const w = CSV_WORDS[lang];
    const header = toCsvRow(w.headers);
    const lines = rows.map((r) => {
      const v = logView(r);
      const text = (s: string | null) => sanitizeCsvFormulaField(s);
      const colour = lang === 'en' ? (r.colour_en ?? r.colour_ar) : r.colour_ar;
      const title = lang === 'en' && r.title_en ? r.title_en : r.title_ar;
      return toCsvRow([
        // the server's own values: a timestamp and whole numbers - never a
        // formula, and a «-3» must stay a number (no prefix)
        palestineTime(r.created_at),
        text(r.branch_name),
        text([title, colour, r.size].filter(Boolean).join(' · ')),
        String(r.delta),
        String(r.resulting),
        r.shortage_after ? String(r.shortage_after) : '',
        text(w.reasons[r.reason] ?? r.reason),
        text(
          r.out_category
            ? (w.categories[r.out_category] ?? r.out_category)
            : '',
        ),
        text(
          v.actor.kind === 'system'
            ? w.system
            : v.actor.kind === 'customer'
              ? w.customer
              : (v.actor.name ?? ''),
        ),
        text(
          v.actor.kind === 'person' && v.actor.role
            ? (w.roles[v.actor.role] ?? v.actor.role)
            : '',
        ),
        text(referenceText(v.reference, w)),
        text(r.note),
      ]);
    });
    return '﻿' + [header, ...lines].join('\r\n') + '\r\n';
  }

  /**
   * The owner's loss report for a period: PIECES only. A correction of one
   * of these lines nets it (attributed to the original's kind). Old
   * taking-out lines without a category are shown as «بلا تصنيف».
   */
  async lossReport(vendorId: string, f: LogFilters) {
    const base = this.where(vendorId, {
      ...f,
      reason: undefined,
      q: undefined,
    });
    const relevant = Prisma.sql`(sm.reason::text IN (${Prisma.join(LOSS_REASONS)})
      OR (sm.reason::text = 'ENTRY_CORRECTION' AND orig.reason::text IN (${Prisma.join(LOSS_REASONS)})))`;
    const rows = await this.select(
      Prisma.sql`${base} AND ${relevant}`,
      Prisma.sql`ORDER BY sm."createdAt" DESC, sm.id DESC LIMIT ${REPORT_LINE_LIMIT + 1}`,
    );
    const [totals] = await this.prisma.$queryRaw<
      {
        damage: number;
        loss: number;
        count_short: number;
        count_over: number;
        corrections: number;
        lines: number;
      }[]
    >`
      SELECT
        COALESCE(sum(-sm."quantityDelta") FILTER (WHERE COALESCE(orig.reason::text, sm.reason::text) = 'DAMAGE'), 0)::int AS damage,
        COALESCE(sum(-sm."quantityDelta") FILTER (WHERE COALESCE(orig.reason::text, sm.reason::text) = 'LOSS'), 0)::int AS loss,
        COALESCE(sum(-sm."quantityDelta") FILTER (WHERE COALESCE(orig.reason::text, sm.reason::text) = 'COUNT_CORRECTION' AND sm."quantityDelta" < 0), 0)::int AS count_short,
        COALESCE(sum(sm."quantityDelta") FILTER (WHERE COALESCE(orig.reason::text, sm.reason::text) = 'COUNT_CORRECTION' AND sm."quantityDelta" > 0), 0)::int AS count_over,
        (count(*) FILTER (WHERE sm.reason::text = 'ENTRY_CORRECTION'))::int AS corrections,
        count(*)::int AS lines
      FROM stock_movements sm
      JOIN offer_variants ov ON ov.id = sm."offerVariantId"
      JOIN vendor_offers vo ON vo.id = ov."vendorOfferId"
      LEFT JOIN stock_movements orig ON orig.id = sm."correctsMovementId"
      WHERE ${base} AND ${relevant}`;
    const byCategory = await this.prisma.$queryRaw<
      { category: string | null; pieces: number }[]
    >`
      SELECT COALESCE(orig."outCategory", sm."outCategory") AS category,
        COALESCE(sum(-sm."quantityDelta"), 0)::int AS pieces
      FROM stock_movements sm
      JOIN offer_variants ov ON ov.id = sm."offerVariantId"
      JOIN vendor_offers vo ON vo.id = ov."vendorOfferId"
      LEFT JOIN stock_movements orig ON orig.id = sm."correctsMovementId"
      WHERE ${base} AND COALESCE(orig.reason::text, sm.reason::text) = 'INTERNAL_USE'
        AND (sm.reason::text = 'INTERNAL_USE' OR sm.reason::text = 'ENTRY_CORRECTION')
      GROUP BY 1
      ORDER BY 2 DESC`;
    const taken = byCategory.reduce((n, c) => n + c.pieces, 0);
    return {
      period: { from: f.from ?? null, to: f.to ?? null },
      branch_id: f.branchId,
      totals: {
        damage: totals.damage,
        loss: totals.loss,
        count_short: totals.count_short,
        count_over: totals.count_over,
        count_net: totals.count_over - totals.count_short,
        taken_out: taken,
        /** pieces gone without a sale: damage + loss + count short + taken out - count over */
        net_pieces:
          totals.damage +
          totals.loss +
          totals.count_short -
          totals.count_over +
          taken,
        corrections: totals.corrections,
        lines: totals.lines,
      },
      taken_out_by_category: byCategory.map((c) => ({
        category: c.category ?? 'UNCLASSIFIED',
        pieces: c.pieces,
      })),
      items: rows.slice(0, REPORT_LINE_LIMIT).map(logView),
      truncated: rows.length > REPORT_LINE_LIMIT,
    };
  }
}

function palestineTime(d: Date): string {
  // «2026-11-26 14:05» in Palestine time - read by people and spreadsheets
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Hebron',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(d);
  const p = (t: string) => parts.find((x) => x.type === t)?.value ?? '';
  return `${p('year')}-${p('month')}-${p('day')} ${p('hour')}:${p('minute')}`;
}

type Reference = ReturnType<typeof logView>['reference'];

function referenceText(r: Reference, w: (typeof CSV_WORDS)['ar']): string {
  if (!r) return '';
  switch (r.kind) {
    case 'order':
      return `${w.order} #${r.number}`;
    case 'store_sale':
      return `${w.sale} ${r.number}`;
    case 'return':
      return `${w.return} #${r.number}`;
    case 'count_session':
      return `${w.count} #${r.number}`;
    case 'correction':
      return `${w.corrects} #${r.number}`;
  }
}

export function logView(r: LogSqlRow) {
  const actor =
    !r.actor_id || r.actor_role === 'SYSTEM'
      ? { kind: 'system' as const }
      : r.actor_role === 'CUSTOMER'
        ? { kind: 'customer' as const }
        : {
            kind: 'person' as const,
            name: r.actor_name,
            role: r.actor_role,
          };
  const reference = r.branch_order_id
    ? {
        kind: 'order' as const,
        id: r.branch_order_id,
        number: r.branch_order_id.slice(0, 8),
      }
    : r.sale_number !== null
      ? {
          kind: 'store_sale' as const,
          id: null,
          number: saleNumberLabel(r.sale_number),
        }
      : r.return_id
        ? {
            kind: 'return' as const,
            id: r.return_id,
            number: r.return_id.slice(0, 8),
          }
        : r.count_session_id
          ? {
              kind: 'count_session' as const,
              id: r.count_session_id,
              number: r.count_session_id.slice(0, 8),
            }
          : r.corrects_id
            ? {
                kind: 'correction' as const,
                id: r.corrects_id,
                number: r.corrects_id.slice(0, 8),
              }
            : null;
  return {
    id: r.id,
    at: r.created_at.toISOString(),
    branch: { id: r.branch_id, name: r.branch_name },
    offer_variant_id: r.variant_id,
    title_ar: r.title_ar,
    title_en: r.title_en,
    color_name_ar: r.colour_ar,
    color_name_en: r.colour_en,
    size_label: r.size,
    delta: r.delta,
    resulting_quantity: r.resulting,
    shortage_after: r.shortage_after,
    reason: r.reason,
    original_reason: r.original_reason,
    out_category: r.out_category,
    note: r.note,
    actor,
    reference,
  };
}

const CSV_WORDS = {
  ar: {
    headers: [
      'الوقت (فلسطين)',
      'الفرع',
      'المنتج / النسخة',
      'الفرق',
      'الرصيد بعد الحركة',
      'النقص بعدها',
      'السبب',
      'التصنيف',
      'المنفّذ',
      'الدور',
      'المرجع',
      'الملاحظة',
    ],
    reasons: {
      RECEIVE: 'استلام بضاعة',
      COUNT_CORRECTION: 'فرق جرد',
      DAMAGE: 'تلف',
      LOSS: 'فقدان',
      INTERNAL_USE: 'إخراج غير بيع',
      ENTRY_CORRECTION: 'تصحيح إدخال خاطئ',
      SALE: 'بيع من المحل',
      STORE_SALE_VOID: 'إلغاء بيع من المحل',
      ORDER_SALE: 'طلب أونلاين',
      ORDER_CANCEL_RESTOCK: 'إلغاء طلب أونلاين',
      RETURN_RESTOCK: 'مرتجع صالح للبيع',
      EXCHANGE_FULFILLED: 'تبديل - قطعة بديلة',
      INITIAL_STOCK: 'كمية افتتاحية',
    } as Record<string, string>,
    categories: {
      SAMPLE_PHOTO: 'عيّنة أو تصوير',
      GIFT: 'هدية',
      STAFF_USE: 'استعمال موظفات',
      TEMP_TRANSFER: 'تحويل مؤقت إلى فرع آخر',
      OTHER: 'سبب آخر',
    } as Record<string, string>,
    roles: {
      OWNER: 'المالكة',
      BRANCH_EMPLOYEE: 'موظفة',
      PLATFORM_STAFF: 'إدارة المنصة',
    } as Record<string, string>,
    system: 'النظام (تلقائي)',
    customer: 'العميلة',
    order: 'طلب',
    sale: 'فاتورة',
    return: 'مرتجع',
    count: 'جرد شامل',
    corrects: 'يصحّح حركة',
  },
  en: {
    headers: [
      'Time (Palestine)',
      'Branch',
      'Product / line',
      'Change',
      'Stock after',
      'Short after',
      'Reason',
      'Category',
      'By',
      'Role',
      'Reference',
      'Note',
    ],
    reasons: {
      RECEIVE: 'Goods received',
      COUNT_CORRECTION: 'Count difference',
      DAMAGE: 'Damage',
      LOSS: 'Loss',
      INTERNAL_USE: 'Taken out (not a sale)',
      ENTRY_CORRECTION: 'Entry correction',
      SALE: 'In-store sale',
      STORE_SALE_VOID: 'In-store sale voided',
      ORDER_SALE: 'Online order',
      ORDER_CANCEL_RESTOCK: 'Online order cancelled',
      RETURN_RESTOCK: 'Return (resellable)',
      EXCHANGE_FULFILLED: 'Exchange - replacement',
      INITIAL_STOCK: 'Opening quantity',
    } as Record<string, string>,
    categories: {
      SAMPLE_PHOTO: 'Sample or photo shoot',
      GIFT: 'Gift',
      STAFF_USE: 'Staff use',
      TEMP_TRANSFER: 'Temporary move to another branch',
      OTHER: 'Another reason',
    } as Record<string, string>,
    roles: {
      OWNER: 'Owner',
      BRANCH_EMPLOYEE: 'Employee',
      PLATFORM_STAFF: 'Platform admin',
    } as Record<string, string>,
    system: 'System (automatic)',
    customer: 'Customer',
    order: 'Order',
    sale: 'Receipt',
    return: 'Return',
    count: 'Full count',
    corrects: 'Corrects',
  },
};
