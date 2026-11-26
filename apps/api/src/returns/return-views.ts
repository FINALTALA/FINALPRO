import { Prisma } from '../../generated/prisma/client';
import {
  loadOpeningStates,
  type OpeningState,
} from '../common/branch-opening.util';
import {
  localDateString,
  windowStartInstant,
} from '../checkout/delivery-calendar.util';
import { computeExchangeSettlement } from './return-policy.util';
import { dropoffDeadline, piecesAmount } from './return-cycle.rules';

/**
 * «دورة الإرجاعات V1» (2026-11-26): the read shapes shared by the shopper's
 * own return page, the store's board and the counter preview - the returned
 * piece (from the order line's own snapshots), the branch where it may be
 * handed in (address, opening now, the next days' hours) and the receipt.
 *
 * Privacy: nothing here carries the return code (only the customer-scoped
 * service adds it), an inspection note, the owner's internal note or a
 * counter note - those are store-internal.
 */

export const DAYS_SHOWN = 7;
const DAY_MS = 86_400_000;

/** Everything a return view needs, in one include. */
export const RETURN_VIEW_INCLUDE = {
  branchOrderItem: {
    include: {
      branchOrder: {
        select: {
          id: true,
          branchId: true,
          vendorId: true,
          paymentMethod: true,
          fulfilmentMethod: true,
          deliveredAt: true,
          pickedUpAt: true,
          total: true,
          codCollectedAmount: true,
          returnPolicySnapshotMode: true,
          returnPolicySnapshotWindowDays: true,
          returnPolicySnapshotFeeIls: true,
          returnPolicySnapshotExchangeFeeIls: true,
          branch: {
            select: {
              id: true,
              name: true,
              addressText: true,
              lat: true,
              lng: true,
              isPhysical: true,
              archivedAt: true,
            },
          },
          customerOrder: {
            select: {
              customer: { select: { displayName: true, userId: true } },
            },
          },
        },
      },
      offerVariant: {
        select: {
          sizeCode: true,
          vendorOffer: { select: { titleAr: true, titleEn: true } },
        },
      },
    },
  },
  refund: { select: { amount: true, method: true, createdAt: true } },
  exchangeSettlement: true,
  unitInspections: { orderBy: { unitIndex: 'asc' } },
  replacementOfferVariant: {
    select: {
      id: true,
      colour: true,
      size: true,
      sizeCode: true,
      offerColor: { select: { nameAr: true, nameEn: true, hex: true } },
      vendorOffer: { select: { titleAr: true, titleEn: true } },
    },
  },
  replacementBranch: { select: { id: true, name: true } },
  receivingBranch: { select: { id: true, name: true } },
} satisfies Prisma.ReturnInclude;

export type ReturnViewRow = Prisma.ReturnGetPayload<{
  include: typeof RETURN_VIEW_INCLUDE;
}>;

export const numOrNull = (v: unknown): number | null =>
  v === null || v === undefined ? null : Number(v);

/** Primary image of each variant (the order screen's rule). */
export async function variantImages(
  db: Pick<Prisma.TransactionClient, 'offerVariantMedia'>,
  vendorId: string,
  variantIds: string[],
): Promise<Map<string, string>> {
  const ids = [...new Set(variantIds)];
  const media = ids.length
    ? await db.offerVariantMedia.findMany({
        where: {
          vendorId,
          offerVariantId: { in: ids },
          kind: 'PRIMARY',
          mediaType: 'IMAGE',
        },
        orderBy: { sortOrder: 'asc' },
        select: { offerVariantId: true, url: true },
      })
    : [];
  const by = new Map<string, string>();
  for (const m of media) {
    if (!by.has(m.offerVariantId)) by.set(m.offerVariantId, m.url);
  }
  return by;
}

/** The returned piece as it was bought (the order line's snapshots). */
export function itemView(r: ReturnViewRow, images: Map<string, string>) {
  const item = r.branchOrderItem;
  return {
    title_ar: item.titleArSnapshot ?? item.offerVariant.vendorOffer.titleAr,
    title_en: item.titleEnSnapshot ?? item.offerVariant.vendorOffer.titleEn,
    color_name_ar: item.colorNameArSnapshot ?? item.colorLabelSnapshot,
    color_name_en: item.colorNameEnSnapshot ?? item.colorLabelSnapshot,
    color_hex: item.colorHexSnapshot,
    size_label:
      item.sizeLabelSnapshot ??
      item.sizeCodeSnapshot ??
      item.offerVariant.sizeCode,
    quantity: item.quantity,
    unit_price: Number(item.unitPrice),
    image_url: images.get(item.offerVariantId) ?? null,
  };
}

export function replacementView(r: ReturnViewRow, images: Map<string, string>) {
  const rv = r.replacementOfferVariant;
  if (!rv) return null;
  return {
    title_ar: rv.vendorOffer.titleAr,
    title_en: rv.vendorOffer.titleEn,
    color_name_ar: rv.offerColor?.nameAr ?? rv.colour,
    color_name_en: rv.offerColor?.nameEn ?? rv.colour,
    color_hex: rv.offerColor?.hex ?? null,
    size_label: rv.size ?? rv.sizeCode,
    image_url: images.get(rv.id) ?? null,
    branch_id: r.replacementBranch?.id ?? null,
    branch_name: r.replacementBranch?.name ?? null,
    unit_price: numOrNull(r.replacementUnitPriceSnapshot),
  };
}

/** The one branch that may receive this return: the order's own branch (an
 * older exchange: its reserved branch). */
export function allowedBranchId(r: {
  desiredOutcome: string;
  replacementBranchId: string | null;
  branchOrderItem: { branchOrder: { branchId: string } };
}): string {
  return r.desiredOutcome === 'EXCHANGE' && r.replacementBranchId
    ? r.replacementBranchId
    : r.branchOrderItem.branchOrder.branchId;
}

/** The last moment to hand the piece in. */
export function deadlineAt(r: ReturnViewRow): Date | null {
  if (r.status === 'APPROVED_AWAITING_DROPOFF' && r.codeExpiresAt) {
    return r.codeExpiresAt;
  }
  if (r.dropoffDeadlineAt) return r.dropoffDeadlineAt;
  const o = r.branchOrderItem.branchOrder;
  const anchor =
    o.fulfilmentMethod === 'DELIVERY' ? o.deliveredAt : o.pickedUpAt;
  return anchor
    ? dropoffDeadline(anchor, o.returnPolicySnapshotWindowDays)
    : null;
}

/**
 * What changes hands. Final once recorded (the refund row / the exchange
 * settlement), else the expected value from the rules: every piece in full,
 * no return fee. `paid` says whether a recorded refund was handed over.
 */
export function moneyView(r: ReturnViewRow) {
  const item = r.branchOrderItem;
  const order = item.branchOrder;
  if (r.desiredOutcome === 'EXCHANGE') {
    if (r.exchangeSettlement) {
      return {
        kind: 'exchange' as const,
        final: true,
        direction: r.exchangeSettlement.direction,
        amount: Number(r.exchangeSettlement.netAmount),
      };
    }
    if (r.replacementUnitPriceSnapshot === null) return null;
    const calc = computeExchangeSettlement(
      item.unitPrice,
      r.replacementUnitPriceSnapshot,
      item.quantity,
      order.returnPolicySnapshotExchangeFeeIls,
    );
    return {
      kind: 'exchange' as const,
      final: false,
      direction: calc.direction,
      amount: calc.netAmount.toNumber(),
    };
  }
  const method =
    order.paymentMethod === 'ONLINE'
      ? ('ONLINE_GATEWAY' as const)
      : ('COD_CASH' as const);
  if (r.refund) {
    return {
      kind: 'refund' as const,
      final: true,
      amount: Number(r.refund.amount),
      method: r.refund.method,
      paid: r.refundPaidOutAt !== null,
      paid_at: r.refundPaidOutAt?.toISOString() ?? null,
    };
  }
  const finalNothing =
    r.ownerDecision === 'REJECT' || r.counterRefusedAt !== null;
  return {
    kind: 'refund' as const,
    final: finalNothing,
    amount: finalNothing
      ? 0
      : piecesAmount(item.unitPrice, item.quantity).toNumber(),
    method,
    paid: false,
    paid_at: null,
  };
}

/** One piece's result as the customer may read it (no internal note). */
export function unitResult(
  condition: string,
  ownerDecision: string | null,
): 'ACCEPTED' | 'ACCEPTED_PARTLY' | 'NOT_ACCEPTED' | 'UNDER_REVIEW' {
  if (condition !== 'CUSTOMER_DAMAGE') return 'ACCEPTED';
  if (ownerDecision === 'ACCEPT_FULL') return 'ACCEPTED';
  if (ownerDecision === 'ACCEPT_PARTIAL') return 'ACCEPTED_PARTLY';
  if (ownerDecision === 'REJECT') return 'NOT_ACCEPTED';
  return 'UNDER_REVIEW';
}

/** The in-app receipt, once the counter processed the return (or refused it). */
export function receiptView(r: ReturnViewRow) {
  if (!r.receivedAt && !r.counterRefusedAt) return null;
  const refund = r.refund
    ? {
        amount: Number(r.refund.amount),
        method: r.refund.method,
        status: r.refundPaidOutAt ? ('PAID' as const) : ('DUE' as const),
        paid_at: r.refundPaidOutAt?.toISOString() ?? null,
      }
    : null;
  return {
    processed_at: (r.receivedAt ?? r.counterRefusedAt)!.toISOString(),
    branch_name:
      r.receivingBranch?.name ?? r.branchOrderItem.branchOrder.branch.name,
    counter_refusal: r.counterRefusedAt
      ? { reason_code: r.counterRefusalReasonCode }
      : null,
    units: r.unitInspections.map((u) => ({
      index: u.unitIndex,
      condition: u.condition,
      result: unitResult(u.condition, r.ownerDecision),
    })),
    owner_decision: r.ownerDecision
      ? {
          decision: r.ownerDecision,
          reason_code: r.ownerDecisionReasonCode,
          at: r.ownerDecidedAt?.toISOString() ?? null,
        }
      : null,
    under_owner_review: r.status === 'AWAITING_OWNER_DECISION',
    refund,
    settlement: r.exchangeSettlement
      ? {
          direction: r.exchangeSettlement.direction,
          net_amount: Number(r.exchangeSettlement.netAmount),
        }
      : null,
    exchange_fallback_reason: r.exchangeFallbackReason,
    // owner's correction: a refused piece waits at the branch for her
    pieces_return: r.piecesReturnDueAt
      ? {
          due_at: r.piecesReturnDueAt.toISOString(),
          returned_at: r.piecesReturnedAt?.toISOString() ?? null,
        }
      : null,
  };
}

// ------------------------------------------------------------------
// The branch for the customer: address, opening now, the next days
// ------------------------------------------------------------------

const hhmm = (m: number) =>
  `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

export interface BranchDayView {
  date: string;
  periods: { open: string; close: string; closed: boolean }[];
}

export interface BranchForReturn {
  id: string;
  name: string;
  address: string | null;
  map_url: string | null;
  receives_returns: boolean;
  opening: OpeningState | null;
  days: BranchDayView[];
  hours_set: boolean;
}

/** Hours of the next DAYS_SHOWN days (Palestine dates), each period marked
 * `closed` when a planned closure overlaps it. */
export async function branchForReturn(
  db: Prisma.TransactionClient,
  branch: {
    id: string;
    name: string;
    addressText: string | null;
    lat: number | null;
    lng: number | null;
    isPhysical: boolean;
    archivedAt: Date | null;
  },
  now: Date = new Date(),
): Promise<BranchForReturn> {
  const [states, hours, closures] = await Promise.all([
    loadOpeningStates(db, [branch.id], now),
    db.branchOperatingHours.findMany({
      where: { branchId: branch.id },
      select: { dayOfWeek: true, openMinute: true, closeMinute: true },
    }),
    db.branchClosure.findMany({
      where: {
        branchId: branch.id,
        endsAt: { gt: now },
        startsAt: { lt: new Date(now.getTime() + (DAYS_SHOWN + 1) * DAY_MS) },
      },
      select: { startsAt: true, endsAt: true },
    }),
  ]);
  const today = new Date(`${localDateString(now)}T00:00:00.000Z`).getTime();
  const days: BranchDayView[] = [];
  for (let k = 0; k < DAYS_SHOWN; k += 1) {
    const date = new Date(today + k * DAY_MS);
    const periods = hours
      .filter((h) => h.dayOfWeek === date.getUTCDay())
      .sort((a, b) => a.openMinute - b.openMinute)
      .map((h) => {
        const start = windowStartInstant(date, h.openMinute).getTime();
        const end = windowStartInstant(date, h.closeMinute).getTime();
        const closed = closures.some(
          (c) => c.startsAt.getTime() < end && c.endsAt.getTime() > start,
        );
        return { open: hhmm(h.openMinute), close: hhmm(h.closeMinute), closed };
      });
    days.push({ date: date.toISOString().slice(0, 10), periods });
  }
  const s = states.get(branch.id);
  return {
    id: branch.id,
    name: branch.name,
    address: branch.addressText,
    map_url:
      branch.lat !== null && branch.lng !== null
        ? `https://www.google.com/maps?q=${branch.lat},${branch.lng}`
        : null,
    receives_returns: branch.isPhysical && branch.archivedAt === null,
    opening: s
      ? {
          open_now: s.open_now,
          open_until: s.open_until,
          next_open_at: s.next_open_at,
        }
      : null,
    days,
    hours_set: hours.length > 0,
  };
}
