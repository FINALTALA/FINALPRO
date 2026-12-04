import Decimal from 'decimal.js';
import { Prisma } from '../../../generated/prisma/client';
import {
  computeEffectivePrice,
  isEffectivelyDiscounted,
  PriceConfig,
  toDecimal,
} from './effective-price.util';

/**
 * «تاريخ الأسعار الداخلي» (2026-12-03): the WRITE side of
 * variant_price_records - every function runs inside the caller's
 * transaction, so a price and its record are committed (or rolled back)
 * together. The caller holds the version rows FOR UPDATE (or creates them).
 *
 * A record is the version's sellable state: the price paid
 * (computeEffectivePrice) and, for a reduction, the regular price it was
 * reduced from (the base price). A row is written only when that state
 * changes - a stock change, a description edit or a re-save of the same
 * price writes nothing - and only while the product is public (published
 * at least once): a draft never has records; its first record is written
 * when it is published.
 *
 * How each path uses it:
 *  - a price edit: `snapshotPrices` BEFORE the write, `recordPriceChanges`
 *    after it (same transaction);
 *  - a new version of a public product, or a product's first publish:
 *    `recordNewPrices` (CREATED, or IMPORT for the CSV import);
 *  - a scheduled discount starting / ending (no write happens then):
 *    `catchUpScheduledPrices`, from PriceRecordSweepService and from
 *    `snapshotPrices` (a boundary already passed but not yet swept is
 *    recorded first, at its own exact instant).
 */

/** The reference price must have been the recorded regular price this long. */
export const HONEST_REFERENCE_DAYS = 30;
const DAY_MS = 86_400_000;

type Tx = Prisma.TransactionClient;
export type PriceRecordSourceValue =
  | 'OWNER_EDIT'
  | 'EDIT_DRAFT'
  | 'PUBLISH'
  | 'CSV_IMPORT'
  | 'SCHEDULE'
  | 'SYSTEM';
type Reason =
  | 'CREATED'
  | 'PRICE_CHANGE'
  | 'DISCOUNT'
  | 'DISCOUNT_REMOVED'
  | 'IMPORT'
  | 'SYSTEM_ADJUSTMENT';

export interface PriceState {
  effective: Decimal;
  /** The base price while reduced, else null. */
  reference: Decimal | null;
}

export function priceStateAt(cfg: PriceConfig, at: Date): PriceState {
  return {
    effective: new Decimal(computeEffectivePrice(cfg, at)),
    reference: isEffectivelyDiscounted(cfg, at)
      ? toDecimal(cfg.basePrice)
      : null,
  };
}

function sameDecimal(a: Decimal | null, b: Decimal | null): boolean {
  return a === null || b === null ? a === b : a.equals(b);
}

export function samePriceState(a: PriceState, b: PriceState): boolean {
  return (
    a.effective.equals(b.effective) && sameDecimal(a.reference, b.reference)
  );
}

/** The reason of a change between two known states. */
export function changeReason(before: PriceState, next: PriceState): Reason {
  if (before.reference === null && next.reference !== null) return 'DISCOUNT';
  if (before.reference !== null && next.reference === null)
    return 'DISCOUNT_REMOVED';
  if (before.reference !== null && next.reference !== null)
    return before.reference.equals(next.reference)
      ? 'DISCOUNT'
      : 'PRICE_CHANGE';
  return 'PRICE_CHANGE';
}

const VARIANT_SELECT = {
  id: true,
  vendorId: true,
  vendorOfferId: true,
  basePrice: true,
  salePrice: true,
  discountPercent: true,
  discountStartAt: true,
  discountEndAt: true,
  vendorOffer: { select: { status: true, firstPublishedAt: true } },
  vendor: {
    select: {
      status: true,
      storefrontPublished: true,
      subscriptionStatus: true,
      // the current period: its end counts at once, before any lazy check
      subscriptions: {
        orderBy: { createdAt: 'desc' as const },
        take: 1,
        select: { periodEnd: true },
      },
    },
  },
} as const;

type PricedVariant = Prisma.OfferVariantGetPayload<{
  select: typeof VARIANT_SELECT;
}>;

/** Public = published at least once, or a pre-Sprint-19 product that is
 * ACTIVE / INACTIVE without firstPublishedAt (the insert trigger agrees). */
export function isPublicOffer(o: {
  status: string;
  firstPublishedAt: Date | null;
}): boolean {
  return (
    o.firstPublishedAt !== null ||
    o.status === 'ACTIVE' ||
    o.status === 'INACTIVE'
  );
}

/**
 * On public sale at `at`: the product ACTIVE, its store published, ACTIVE and
 * subscribed - checkout's purchase-eligibility conditions, and the same rule
 * as the database's listing boundary (migrations 20261215120100 / 120200).
 * Only time on sale counts toward the 30 days; a change of it is written by DB
 * triggers.
 *
 * The subscription is judged BY TIME, exactly like
 * SubscriptionGateService.peekEffectiveStatus(): ACTIVE and (no period row, or
 * the latest period not ended at `at`). A trial that has run out is not on
 * sale from its periodEnd on, even before any lazy check marks it EXPIRED -
 * so a reduction tried then is never honest, and when the check does happen
 * the trigger dates its boundary at the real periodEnd.
 */
export function isOnSale(v: PricedVariant, at: Date): boolean {
  const period = v.vendor.subscriptions[0];
  return (
    v.vendorOffer.status === 'ACTIVE' &&
    v.vendor.storefrontPublished &&
    v.vendor.status === 'ACTIVE' &&
    v.vendor.subscriptionStatus === 'ACTIVE' &&
    (!period || period.periodEnd > at)
  );
}

async function loadVariants(tx: Tx, ids: string[]): Promise<PricedVariant[]> {
  if (ids.length === 0) return [];
  return tx.offerVariant.findMany({
    where: { id: { in: ids } },
    select: VARIANT_SELECT,
    orderBy: { id: 'asc' },
  });
}

function stateOfRecord(r: {
  effectivePrice: unknown;
  referencePrice: unknown;
}): PriceState {
  return {
    effective: toDecimal(r.effectivePrice),
    reference: r.referencePrice == null ? null : toDecimal(r.referencePrice),
  };
}

/**
 * Whether a reduced state starting at `at` is an honest reduction. A
 * reduction that continues one already running (same reference price) keeps
 * that one's answer. A new reduction needs the version's records just before
 * `at` to be the regular price = the reference price, without a break, for
 * HONEST_REFERENCE_DAYS: the latest of them must be the state the version
 * really had (`before`), and walking back, every record must be that same
 * regular price until one started at least 30 days before `at`. No records
 * (a new product, or an old product whose history starts now) = not honest.
 * Only time ON SALE counts: a record that is not `listed` (a pause, an
 * unpublished / suspended store) breaks the run, and a reduction made while
 * not on sale is never honest.
 */
async function discountVerifiedAt(
  tx: Tx,
  variantId: string,
  at: Date,
  before: PriceState | null,
  next: PriceState,
  onSale: boolean,
): Promise<boolean> {
  if (next.reference === null || before === null || !onSale) return false;
  if (before.reference !== null && before.reference.equals(next.reference)) {
    const last = await tx.variantPriceRecord.findFirst({
      where: { offerVariantId: variantId, effectiveFrom: { lt: at } },
      orderBy: { effectiveFrom: 'desc' },
      select: {
        effectivePrice: true,
        referencePrice: true,
        discountVerified: true,
      },
    });
    return (
      !!last &&
      last.discountVerified &&
      samePriceState(stateOfRecord(last), before)
    );
  }
  const reference = next.reference;
  if (before.reference !== null || !before.effective.equals(reference))
    return false;
  const since = at.getTime() - HONEST_REFERENCE_DAYS * DAY_MS;
  const rows = await tx.variantPriceRecord.findMany({
    where: { offerVariantId: variantId, effectiveFrom: { lt: at } },
    orderBy: { effectiveFrom: 'desc' },
    select: {
      effectivePrice: true,
      referencePrice: true,
      effectiveFrom: true,
      listed: true,
    },
    take: 500,
  });
  for (const r of rows) {
    if (
      !r.listed ||
      r.referencePrice != null ||
      !toDecimal(r.effectivePrice).equals(reference)
    )
      return false;
    if (r.effectiveFrom.getTime() <= since) return true;
  }
  return false;
}

async function insertRecord(
  tx: Tx,
  v: PricedVariant,
  args: {
    state: PriceState;
    at: Date;
    reason: Reason;
    source: PriceRecordSourceValue;
    actorId: string | null;
    verified: boolean;
  },
): Promise<void> {
  await tx.variantPriceRecord.create({
    data: {
      vendorId: v.vendorId,
      vendorOfferId: v.vendorOfferId,
      offerVariantId: v.id,
      effectivePrice: args.state.effective.toFixed(2),
      referencePrice: args.state.reference?.toFixed(2) ?? null,
      discountVerified: args.verified,
      effectiveFrom: args.at,
      reason: args.reason,
      source: args.source,
      actorId: args.actorId,
      listed: isOnSale(v, args.at),
    },
  });
}

/**
 * The instant from which a version's scheduled boundaries are still
 * unrecorded: its latest record, or its latest price configuration change
 * (price_history.changedAt - written by every price path) if later. A
 * boundary at or before it is either recorded already or predates the
 * configuration (a window set after it began or ended is never back-dated).
 */
async function scheduleLowerBound(tx: Tx, variantId: string): Promise<number> {
  const [rec, cfg] = await Promise.all([
    tx.variantPriceRecord.findFirst({
      where: { offerVariantId: variantId },
      orderBy: { effectiveFrom: 'desc' },
      select: { effectiveFrom: true },
    }),
    tx.priceHistory.findFirst({
      where: { offerVariantId: variantId },
      orderBy: { changedAt: 'desc' },
      select: { changedAt: true },
    }),
  ]);
  return Math.max(
    rec?.effectiveFrom.getTime() ?? -Infinity,
    cfg?.changedAt.getTime() ?? -Infinity,
  );
}

async function catchUpVariant(
  tx: Tx,
  v: PricedVariant,
  until: Date,
): Promise<number> {
  if (!isPublicOffer(v.vendorOffer)) return 0;
  if (
    v.discountPercent === null ||
    v.discountStartAt === null ||
    v.discountEndAt === null
  )
    return 0;
  const lb = await scheduleLowerBound(tx, v.id);
  const boundaries = [v.discountStartAt, v.discountEndAt].filter(
    (b) => b.getTime() > lb && b.getTime() <= until.getTime(),
  );
  let written = 0;
  for (const at of boundaries) {
    const before = priceStateAt(v, new Date(at.getTime() - 1));
    const next = priceStateAt(v, at);
    if (samePriceState(before, next)) continue;
    const reason = changeReason(before, next);
    await insertRecord(tx, v, {
      state: next,
      at,
      reason,
      source: 'SCHEDULE',
      actorId: null,
      verified: await discountVerifiedAt(
        tx,
        v.id,
        at,
        before,
        next,
        isOnSale(v, at),
      ),
    });
    written++;
  }
  return written;
}

/**
 * Records every scheduled discount start / end of these versions that has
 * passed (up to `until`) and is not recorded yet - each at its own instant,
 * oldest first. Returns how many rows were written.
 */
export async function catchUpScheduledPrices(
  tx: Tx,
  variantIds: string[],
  until: Date,
): Promise<number> {
  let written = 0;
  for (const v of await loadVariants(tx, variantIds)) {
    written += await catchUpVariant(tx, v, until);
  }
  return written;
}

export interface PriceSnapshot {
  now: Date;
  before: Map<string, PriceState>;
}

/**
 * BEFORE a price write (version rows already locked): brings the versions'
 * records up to date and keeps the state each one sells at right now.
 */
export async function snapshotPrices(
  tx: Tx,
  variantIds: string[],
  now: Date,
): Promise<PriceSnapshot> {
  const variants = await loadVariants(tx, variantIds);
  const until = new Date(now.getTime() - 1);
  const before = new Map<string, PriceState>();
  for (const v of variants) {
    await catchUpVariant(tx, v, until);
    before.set(v.id, priceStateAt(v, now));
  }
  return { now, before };
}

/**
 * AFTER a price write, same transaction: one record per public version whose
 * sellable state changed (same `now` as the snapshot).
 */
export async function recordPriceChanges(
  tx: Tx,
  snap: PriceSnapshot,
  args: { actorId: string; source: PriceRecordSourceValue },
): Promise<void> {
  for (const v of await loadVariants(tx, [...snap.before.keys()])) {
    if (!isPublicOffer(v.vendorOffer)) continue;
    const before = snap.before.get(v.id)!;
    const next = priceStateAt(v, snap.now);
    if (samePriceState(before, next)) continue;
    await insertRecord(tx, v, {
      state: next,
      at: snap.now,
      reason: changeReason(before, next),
      source: args.source,
      actorId: args.actorId,
      verified: await discountVerifiedAt(
        tx,
        v.id,
        snap.now,
        before,
        next,
        isOnSale(v, snap.now),
      ),
    });
  }
}

/**
 * The first record of versions that have none yet - a new version of a
 * public product, or every version when a product is published for the
 * first time. Never verified (there is no earlier price). Versions of a
 * product that is not public (a draft) are skipped.
 */
export async function recordNewPrices(
  tx: Tx,
  variantIds: string[],
  args: {
    now: Date;
    actorId: string;
    source: PriceRecordSourceValue;
    reason: 'CREATED' | 'IMPORT';
  },
): Promise<void> {
  const variants = await loadVariants(tx, variantIds);
  if (variants.length === 0) return;
  const recorded = new Set(
    (
      await tx.variantPriceRecord.findMany({
        where: { offerVariantId: { in: variants.map((v) => v.id) } },
        select: { offerVariantId: true },
        distinct: ['offerVariantId'],
      })
    ).map((r) => r.offerVariantId),
  );
  for (const v of variants) {
    if (!isPublicOffer(v.vendorOffer) || recorded.has(v.id)) continue;
    await insertRecord(tx, v, {
      state: priceStateAt(v, args.now),
      at: args.now,
      reason: args.reason,
      source: args.source,
      actorId: args.actorId,
      verified: false,
    });
  }
}
