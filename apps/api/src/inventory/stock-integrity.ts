import {
  ConflictException,
  InternalServerErrorException,
} from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import {
  lockOfferWideForRestock,
  lockOffersWideForRestock,
} from '../checkout/stock-lock.util';

/**
 * «سلامة المخزون وتصحيح الحركات» (2026-11-25) - the stock words, ONE
 * definition each, for one branch x colour x size line:
 *
 *   quantity        (branch_stock.quantity) units not yet taken by a placed
 *                   order; live checkout holds are still inside it.
 *   held            (branch_stock.reservedQuantity) live checkout / exchange
 *                   holds.
 *   in open orders  units of the branch's PLACED / PREPARING orders: already
 *                   out of `quantity` at checkout, still on the branch's
 *                   shelf (behind the counter) until sent or handed over.
 *   shortage        (branch_stock.shortageQuantity) promised units (open
 *                   orders + holds) a real count did NOT find.
 *   physical        quantity + in open orders - shortage: what a count of
 *                   the branch should find (never negative).
 *   reserved        in open orders + held: what is promised.
 *   available       quantity - held = max(0, physical - reserved): what can
 *                   still be sold (never negative; 0 while short).
 *
 * The database keeps `shortage > 0 => quantity = held` (CHECK) and covers a
 * shortage first with any unit that becomes free (BEFORE UPDATE trigger,
 * migration 20261206120000_stock_integrity) - so every older writer
 * (receive, cancellation restock, return, released hold) stays correct
 * without knowing about a shortage.
 */
export const OPEN_ORDER_STATUSES = ['PLACED', 'PREPARING'] as const;

export function physicalOf(
  quantity: number,
  inOpenOrders: number,
  shortage: number,
): number {
  return quantity + inOpenOrders - shortage;
}

/** Where a line must stand for a given physical count. */
export function settleTarget(
  physical: number,
  inOpenOrders: number,
  held: number,
): { quantity: number; shortage: number } {
  const free = physical - inOpenOrders;
  if (free >= held) return { quantity: free, shortage: 0 };
  // more is promised than is on the shelf: nothing is sellable, the rest
  // of the promise is the shortage (no order is cancelled, nothing invented)
  return { quantity: held, shortage: held - free };
}

/** Units of this line in the branch's open orders (still on the shelf). */
export async function inOpenOrders(
  tx: Prisma.TransactionClient,
  vendorId: string,
  branchId: string,
  offerVariantId: string,
): Promise<number> {
  const [row] = await tx.$queryRaw<{ n: number }[]>`
    SELECT COALESCE(sum(boi.quantity), 0)::int AS n
    FROM branch_order_items boi
    JOIN branch_orders bo ON bo.id = boi."branchOrderId"
    WHERE bo."vendorId" = ${vendorId} AND bo."branchId" = ${branchId}
      AND boi."offerVariantId" = ${offerVariantId}
      AND bo.status IN ('PLACED', 'PREPARING') AND boi."cancelledAt" IS NULL`;
  return row.n;
}

export interface LockedLine {
  id: string;
  vendorId: string;
  branchId: string;
  offerVariantId: string;
  quantity: number;
  held: number;
  shortage: number;
  threshold: number;
  inOpenOrders: number;
  physical: number;
  /** offer-wide units (all active physical branches) before this write -
   * the back-in-stock alert's own BEFORE (Sprint 24 rule). */
  offerWideBefore: number;
}

/**
 * Locks one line the way every quantity writer does (advisory -> expired
 * holds swept -> reservations -> vendor -> stock rows, siblings read-only),
 * creating it at 0 when it does not exist, then reads it fresh.
 */
export async function lockLine(
  tx: Prisma.TransactionClient,
  vendorId: string,
  branchId: string,
  offerVariantId: string,
): Promise<LockedLine> {
  const siblings = await tx.storeBranch.findMany({
    where: {
      vendorId,
      isPhysical: true,
      archivedAt: null,
      id: { not: branchId },
    },
    select: { id: true },
  });
  const locked = await lockOfferWideForRestock(tx, {
    vendorId,
    branchId,
    offerVariantId,
    quantityDelta: 0,
    siblingBranchIds: siblings.map((b) => b.id),
  });
  const [row] = await tx.$queryRaw<
    {
      id: string;
      quantity: number;
      reservedQuantity: number;
      shortageQuantity: number;
      safetyStockThreshold: number;
    }[]
  >`
    SELECT id, quantity, "reservedQuantity", "shortageQuantity", "safetyStockThreshold"
    FROM branch_stock WHERE id = ${locked.targetStock.id}`;
  const open = await inOpenOrders(tx, vendorId, branchId, offerVariantId);
  return {
    id: row.id,
    vendorId,
    branchId,
    offerVariantId,
    quantity: row.quantity,
    held: row.reservedQuantity,
    shortage: row.shortageQuantity,
    threshold: row.safetyStockThreshold,
    inOpenOrders: open,
    physical: physicalOf(row.quantity, open, row.shortageQuantity),
    offerWideBefore: locked.before ?? 0,
  };
}

export interface WrittenLine {
  quantity: number;
  held: number;
  shortage: number;
  physical: number;
  available: number;
  offerWideAfter: number;
}

/**
 * Sets a locked line to a new physical count (a count, or a correction).
 * Never a negative physical stock; a shortage only through the rule above.
 * Checks the equation on the row as written.
 */
export async function writePhysical(
  tx: Prisma.TransactionClient,
  line: LockedLine,
  physicalAfter: number,
): Promise<WrittenLine> {
  if (physicalAfter < 0) {
    throw new ConflictException({
      code: 'NEGATIVE_PHYSICAL_STOCK',
      message: 'This would leave fewer than zero pieces in the branch',
      details: [{ physical: line.physical }],
    });
  }
  const target = settleTarget(physicalAfter, line.inOpenOrders, line.held);
  const [row] = await tx.$queryRaw<
    { quantity: number; reservedQuantity: number; shortageQuantity: number }[]
  >`
    UPDATE branch_stock
    SET quantity = ${target.quantity}, "shortageQuantity" = ${target.shortage}, "updatedAt" = now()
    WHERE id = ${line.id}
    RETURNING quantity, "reservedQuantity", "shortageQuantity"`;
  const physical = physicalOf(
    row.quantity,
    line.inOpenOrders,
    row.shortageQuantity,
  );
  assertStockEquation(
    {
      quantity: row.quantity,
      held: row.reservedQuantity,
      shortage: row.shortageQuantity,
      inOpenOrders: line.inOpenOrders,
    },
    physicalAfter,
  );
  return {
    quantity: row.quantity,
    held: row.reservedQuantity,
    shortage: row.shortageQuantity,
    physical,
    available: row.quantity - row.reservedQuantity,
    offerWideAfter: line.offerWideBefore - line.quantity + row.quantity,
  };
}

/**
 * The server's own check after a stock write (never only the screen's):
 * every number in range, a shortage only while nothing is free, and the
 * physical count where the movement says it is. A failure rolls the whole
 * transaction back.
 */
export function assertStockEquation(
  s: { quantity: number; held: number; shortage: number; inOpenOrders: number },
  expectedPhysical: number | null,
): void {
  const physical = physicalOf(s.quantity, s.inOpenOrders, s.shortage);
  const ok =
    s.quantity >= 0 &&
    s.held >= 0 &&
    s.held <= s.quantity &&
    s.shortage >= 0 &&
    (s.shortage === 0 || s.quantity === s.held) &&
    physical >= 0 &&
    (expectedPhysical === null || physical === expectedPhysical);
  if (!ok) {
    throw new InternalServerErrorException({
      code: 'STOCK_EQUATION_BROKEN',
      message: 'The stock numbers would not add up - nothing was saved',
    });
  }
}

/**
 * The movement identity for any writer that changes `quantity` by `delta`:
 * (quantity - shortage) moves by exactly `delta` (a covered shortage moves
 * both). Used after the older movement path's write.
 */
export function assertMovementIdentity(
  before: { quantity: number; shortage: number },
  after: { quantity: number; held: number; shortage: number },
  delta: number,
): void {
  // (the physical count itself is not known here - open orders are not
  // read on this path - so only the ranges and the identity are checked)
  const ok =
    after.quantity >= 0 &&
    after.held >= 0 &&
    after.held <= after.quantity &&
    after.shortage >= 0 &&
    (after.shortage === 0 || after.quantity === after.held) &&
    after.quantity - after.shortage ===
      before.quantity - before.shortage + delta;
  if (!ok) {
    throw new InternalServerErrorException({
      code: 'STOCK_EQUATION_BROKEN',
      message: 'The stock numbers would not add up - nothing was saved',
    });
  }
}

/**
 * An order's units left the branch (sent / handed over). A shortage can
 * never exceed what is still promised (open orders + holds): if more was
 * marked short than is still promised, the earlier count missed pieces that
 * were in fact handed over, so the shortage is capped - never below zero,
 * never touching `quantity`. Returns the lines it changed (for the audit).
 */
export async function capShortageAfterLeave(
  tx: Prisma.TransactionClient,
  vendorId: string,
  branchId: string,
  branchOrderId: string,
): Promise<{ offerVariantId: string; before: number; after: number }[]> {
  const rows = await tx.$queryRaw<
    { id: string; offerVariantId: string; before: number; cap: number }[]
  >`
    SELECT bs.id, bs."offerVariantId", bs."shortageQuantity" AS before,
      (bs."reservedQuantity" + COALESCE((
        SELECT sum(boi.quantity) FROM branch_order_items boi
        JOIN branch_orders bo ON bo.id = boi."branchOrderId"
        WHERE bo."vendorId" = bs."vendorId" AND bo."branchId" = bs."branchId"
          AND boi."offerVariantId" = bs."offerVariantId"
          AND bo.status IN ('PLACED', 'PREPARING') AND boi."cancelledAt" IS NULL
      ), 0))::int AS cap
    FROM branch_stock bs
    WHERE bs."vendorId" = ${vendorId} AND bs."branchId" = ${branchId}
      AND bs."shortageQuantity" > 0
      AND bs."offerVariantId" IN (
        SELECT "offerVariantId" FROM branch_order_items WHERE "branchOrderId" = ${branchOrderId})
    ORDER BY bs."offerVariantId"
    FOR UPDATE OF bs`;
  const changed: { offerVariantId: string; before: number; after: number }[] =
    [];
  for (const r of rows) {
    if (r.before <= r.cap) continue;
    await tx.$executeRaw`
      UPDATE branch_stock SET "shortageQuantity" = ${r.cap}, "updatedAt" = now()
      WHERE id = ${r.id}`;
    changed.push({
      offerVariantId: r.offerVariantId,
      before: r.before,
      after: r.cap,
    });
  }
  return changed;
}

/** The open orders of a short line, oldest first, and which are covered. */
export async function affectedOrders(
  db: Prisma.TransactionClient,
  vendorId: string,
  branchId: string,
  offerVariantId: string,
  physical: number,
) {
  const rows = await db.$queryRaw<
    {
      id: string;
      status: string;
      fulfilment_method: string;
      payment_method: string;
      created_at: Date;
      ready: boolean;
      units: number;
    }[]
  >`
    SELECT bo.id, bo.status::text AS status, bo."fulfilmentMethod"::text AS fulfilment_method,
      bo."paymentMethod"::text AS payment_method, bo."createdAt" AS created_at,
      (bo."readyAt" IS NOT NULL) AS ready, sum(boi.quantity)::int AS units
    FROM branch_order_items boi
    JOIN branch_orders bo ON bo.id = boi."branchOrderId"
    WHERE bo."vendorId" = ${vendorId} AND bo."branchId" = ${branchId}
      AND boi."offerVariantId" = ${offerVariantId}
      AND bo.status IN ('PLACED', 'PREPARING') AND boi."cancelledAt" IS NULL
    GROUP BY bo.id
    ORDER BY bo."createdAt" ASC, bo.id ASC`;
  // the pieces on the shelf go to the oldest orders first
  let left = Math.max(0, physical);
  return rows.map((r) => {
    const covered = Math.min(left, r.units);
    left -= covered;
    return {
      id: r.id,
      number: r.id.slice(0, 8),
      status: r.status,
      fulfilment_method: r.fulfilment_method,
      payment_method: r.payment_method,
      created_at: r.created_at.toISOString(),
      is_ready: r.ready,
      units: r.units,
      covered_units: covered,
      is_covered: covered === r.units,
    };
  });
}

/**
 * 2026-11-26 (full count commit): locks MANY lines of one branch in ONE
 * sorted pass (lockOffersWideForRestock with a zero delta - advisory locks,
 * expired holds swept, reservations, vendor, stock rows, siblings read only,
 * all in the global order) - never a loop of single-line locks, which could
 * deadlock against a checkout. Missing rows are created at 0. Returns each
 * line read fresh, keyed by offer variant.
 */
export async function lockLinesBatch(
  tx: Prisma.TransactionClient,
  vendorId: string,
  branchId: string,
  offerVariantIds: string[],
): Promise<Map<string, LockedLine>> {
  const out = new Map<string, LockedLine>();
  const ids = [...new Set(offerVariantIds)];
  if (ids.length === 0) return out;
  const siblings = await tx.storeBranch.findMany({
    where: {
      vendorId,
      isPhysical: true,
      archivedAt: null,
      id: { not: branchId },
    },
    select: { id: true },
  });
  const siblingBranchIds = siblings.map((b) => b.id);
  const locked = await lockOffersWideForRestock(
    tx,
    ids.map((offerVariantId) => ({
      vendorId,
      branchId,
      offerVariantId,
      quantityDelta: 0,
      siblingBranchIds,
    })),
  );
  const rows = await tx.$queryRaw<
    {
      id: string;
      offerVariantId: string;
      quantity: number;
      reservedQuantity: number;
      shortageQuantity: number;
      safetyStockThreshold: number;
    }[]
  >`
    SELECT id, "offerVariantId", quantity, "reservedQuantity", "shortageQuantity", "safetyStockThreshold"
    FROM branch_stock WHERE "branchId" = ${branchId} AND "offerVariantId" IN (${Prisma.join(ids)})`;
  const open = await tx.$queryRaw<{ vid: string; n: number }[]>`
    SELECT boi."offerVariantId" AS vid, COALESCE(sum(boi.quantity), 0)::int AS n
    FROM branch_order_items boi
    JOIN branch_orders bo ON bo.id = boi."branchOrderId"
    WHERE bo."vendorId" = ${vendorId} AND bo."branchId" = ${branchId}
      AND boi."offerVariantId" IN (${Prisma.join(ids)})
      AND bo.status IN ('PLACED', 'PREPARING') AND boi."cancelledAt" IS NULL
    GROUP BY boi."offerVariantId"`;
  const openBy = new Map(open.map((o) => [o.vid, o.n]));
  for (const r of rows) {
    const k = openBy.get(r.offerVariantId) ?? 0;
    out.set(r.offerVariantId, {
      id: r.id,
      vendorId,
      branchId,
      offerVariantId: r.offerVariantId,
      quantity: r.quantity,
      held: r.reservedQuantity,
      shortage: r.shortageQuantity,
      threshold: r.safetyStockThreshold,
      inOpenOrders: k,
      physical: physicalOf(r.quantity, k, r.shortageQuantity),
      offerWideBefore:
        locked.get(`${branchId}:${r.offerVariantId}`)?.before ?? 0,
    });
  }
  return out;
}

/** The physical count of many lines right now (read only, no locks). */
export async function physicalNow(
  db: Prisma.TransactionClient,
  vendorId: string,
  branchId: string,
  offerVariantIds: string[],
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (offerVariantIds.length === 0) return out;
  const rows = await db.$queryRaw<{ vid: string; p: number }[]>`
    SELECT ov.id AS vid,
      (COALESCE(bs.quantity, 0) - COALESCE(bs."shortageQuantity", 0) + COALESCE((
        SELECT sum(boi.quantity) FROM branch_order_items boi
        JOIN branch_orders bo ON bo.id = boi."branchOrderId"
        WHERE bo."vendorId" = ${vendorId} AND bo."branchId" = ${branchId}
          AND boi."offerVariantId" = ov.id
          AND bo.status IN ('PLACED', 'PREPARING') AND boi."cancelledAt" IS NULL), 0))::int AS p
    FROM offer_variants ov
    LEFT JOIN branch_stock bs ON bs."offerVariantId" = ov.id AND bs."branchId" = ${branchId}
    WHERE ov."vendorId" = ${vendorId} AND ov.id IN (${Prisma.join(offerVariantIds)})`;
  for (const r of rows) out.set(r.vid, r.p);
  return out;
}
