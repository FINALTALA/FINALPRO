import { Prisma } from '../../../generated/prisma/client';
import { isHonestlyDiscounted, shopperPrice } from './honest-price.util';
import {
  catchUpScheduledPrices,
  recordNewPrices,
  recordPriceChanges,
  snapshotPrices,
} from './price-records';

/**
 * «تاريخ الأسعار الداخلي وقواعد الخصم الصادق»: the record-writing rules and
 * the honest-discount rule, driven with explicit instants (30 days cannot be
 * waited for). The transaction is an in-memory stand-in that answers exactly
 * the queries price-records.ts makes and mirrors the database's own guards:
 * the unique (version, effectiveFrom) index and the insert trigger that
 * refuses a record for a product that was never public. Rows are only ever
 * appended - the stand-in has no update / delete.
 */

const DAY = 86_400_000;
const T0 = new Date('2026-01-01T09:00:00.000Z');
const at = (days: number, ms = 0) => new Date(T0.getTime() + days * DAY + ms);

interface Offer {
  id: string;
  status: 'DRAFT' | 'ACTIVE' | 'INACTIVE' | 'ARCHIVED';
  firstPublishedAt: Date | null;
}
interface Variant {
  id: string;
  vendorId: string;
  vendorOfferId: string;
  basePrice: number;
  salePrice: number | null;
  discountPercent: number | null;
  discountStartAt: Date | null;
  discountEndAt: Date | null;
}
interface RecordRow {
  vendorId: string;
  vendorOfferId: string;
  offerVariantId: string;
  effectivePrice: string;
  referencePrice: string | null;
  discountVerified: boolean;
  listed: boolean;
  effectiveFrom: Date;
  reason: string;
  source: string;
  actorId: string | null;
}

class Store {
  offers = new Map<string, Offer>();
  /** the one store of these tests */
  vendor = {
    status: 'ACTIVE',
    storefrontPublished: true,
    subscriptionStatus: 'ACTIVE',
    /** the latest period first (none = no period row, like old stores) */
    subscriptions: [] as { periodEnd: Date }[],
  };
  variants = new Map<string, Variant>();
  records: RecordRow[] = [];
  /** price_history.changedAt per version (the configuration log). */
  configChanges: { offerVariantId: string; changedAt: Date }[] = [];

  offer(id: string, o: Partial<Offer> = {}) {
    const row: Offer = { id, status: 'DRAFT', firstPublishedAt: null, ...o };
    this.offers.set(id, row);
    return row;
  }

  variant(id: string, offerId: string, basePrice: number, when: Date) {
    const v: Variant = {
      id,
      vendorId: 'vendor-1',
      vendorOfferId: offerId,
      basePrice,
      salePrice: null,
      discountPercent: null,
      discountStartAt: null,
      discountEndAt: null,
    };
    this.variants.set(id, v);
    this.configChanges.push({ offerVariantId: id, changedAt: when });
    return v;
  }

  /** An owner's price write: configuration + its price_history row. */
  setPrice(id: string, patch: Partial<Variant>, when: Date) {
    Object.assign(this.variants.get(id)!, patch);
    this.configChanges.push({ offerVariantId: id, changedAt: when });
  }

  of(variantId: string) {
    return this.records
      .filter((r) => r.offerVariantId === variantId)
      .sort((a, b) => a.effectiveFrom.getTime() - b.effectiveFrom.getTime());
  }

  tx(): Prisma.TransactionClient {
    const matches = (
      r: RecordRow,
      where: {
        offerVariantId?: string | { in: string[] };
        effectiveFrom?: { lt: Date };
      },
    ) => {
      const id = where.offerVariantId;
      if (typeof id === 'string' && r.offerVariantId !== id) return false;
      if (id && typeof id === 'object' && !id.in.includes(r.offerVariantId))
        return false;
      if (where.effectiveFrom && !(r.effectiveFrom < where.effectiveFrom.lt))
        return false;
      return true;
    };
    const desc = (rows: RecordRow[]) =>
      [...rows].sort(
        (a, b) => b.effectiveFrom.getTime() - a.effectiveFrom.getTime(),
      );
    const tx = {
      offerVariant: {
        findMany: ({ where }: { where: { id: { in: string[] } } }) =>
          Promise.resolve(
            where.id.in
              .filter((id) => this.variants.has(id))
              .sort()
              .map((id) => {
                const v = this.variants.get(id)!;
                const o = this.offers.get(v.vendorOfferId)!;
                return {
                  ...v,
                  vendorOffer: {
                    status: o.status,
                    firstPublishedAt: o.firstPublishedAt,
                  },
                  vendor: {
                    ...this.vendor,
                    subscriptions: this.vendor.subscriptions.slice(0, 1),
                  },
                };
              }),
          ),
      },
      variantPriceRecord: {
        findFirst: ({ where }: { where: Parameters<typeof matches>[1] }) =>
          Promise.resolve(
            desc(this.records.filter((r) => matches(r, where)))[0] ?? null,
          ),
        findMany: ({
          where,
          take,
        }: {
          where: Parameters<typeof matches>[1];
          take?: number;
        }) =>
          Promise.resolve(
            desc(this.records.filter((r) => matches(r, where))).slice(
              0,
              take ?? Infinity,
            ),
          ),
        create: ({ data }: { data: RecordRow }) => {
          const v = this.variants.get(data.offerVariantId)!;
          const o = this.offers.get(v.vendorOfferId)!;
          // the insert trigger: never a record for a never-public product
          if (!(
            o.firstPublishedAt !== null ||
            o.status === 'ACTIVE' ||
            o.status === 'INACTIVE'
          ))
            throw new Error('PRICE_RECORD_NOT_PUBLIC');
          // the unique index (offerVariantId, effectiveFrom)
          if (
            this.records.some(
              (r) =>
                r.offerVariantId === data.offerVariantId &&
                r.effectiveFrom.getTime() === data.effectiveFrom.getTime(),
            )
          )
            throw new Error('P2002');
          this.records.push({ ...data });
          return Promise.resolve(data);
        },
      },
      priceHistory: {
        findFirst: ({ where }: { where: { offerVariantId: string } }) => {
          const rows = this.configChanges
            .filter((c) => c.offerVariantId === where.offerVariantId)
            .sort((a, b) => b.changedAt.getTime() - a.changedAt.getTime());
          return Promise.resolve(rows[0] ?? null);
        },
      },
    };
    return tx as unknown as Prisma.TransactionClient;
  }

  /**
   * The database's listing trigger (migration 20261215120100), same rule:
   * after a product / store status change, every version with a history
   * whose on-sale state differs from its latest record gets an UNLISTED /
   * RELISTED row - live price, never verified, no person.
   */
  listingChanged(when: Date) {
    for (const v of this.variants.values()) {
      const last = this.of(v.id).at(-1);
      if (!last) continue;
      const o = this.offers.get(v.vendorOfferId)!;
      const period = this.vendor.subscriptions[0];
      const onSale =
        o.status === 'ACTIVE' &&
        this.vendor.storefrontPublished &&
        this.vendor.status === 'ACTIVE' &&
        this.vendor.subscriptionStatus === 'ACTIVE' &&
        (!period || period.periodEnd > when);
      if (onSale === last.listed) continue;
      // an ended period: dated at its real end (never before the latest record)
      const ended = !onSale && period && period.periodEnd <= when;
      const from = new Date(
        Math.max(
          (ended ? period.periodEnd : when).getTime(),
          last.effectiveFrom.getTime() + 1,
        ),
      );
      const s = shopperPrice({ ...v, priceRecords: [] }, when);
      const reduced = s.price < v.basePrice;
      this.records.push({
        vendorId: v.vendorId,
        vendorOfferId: v.vendorOfferId,
        offerVariantId: v.id,
        effectivePrice: s.price.toFixed(2),
        referencePrice: reduced ? v.basePrice.toFixed(2) : null,
        discountVerified: false,
        effectiveFrom: from,
        reason: onSale ? 'RELISTED' : 'UNLISTED',
        source: 'LISTING',
        actorId: null,
        listed: onSale,
      });
    }
  }

  /** What a shopper's card / page reads: the live price + the latest record. */
  shown(variantId: string, now: Date) {
    const v = this.variants.get(variantId)!;
    const latest = this.of(variantId)
      .filter((r) => r.effectiveFrom <= now)
      .at(-1);
    return shopperPrice({ ...v, priceRecords: latest ? [latest] : [] }, now);
  }
}

const OWNER = 'owner-1';

/** Publish (first time): the activate() path. */
async function publish(s: Store, offerId: string, when: Date) {
  const o = s.offers.get(offerId)!;
  o.status = 'ACTIVE';
  o.firstPublishedAt = when;
  const ids = [...s.variants.values()]
    .filter((v) => v.vendorOfferId === offerId)
    .map((v) => v.id);
  await recordNewPrices(s.tx(), ids, {
    now: when,
    actorId: OWNER,
    source: 'PUBLISH',
    reason: 'CREATED',
  });
}

/** An owner's price edit: snapshot before, write, record after - one tx. */
async function edit(
  s: Store,
  variantId: string,
  patch: Partial<Variant>,
  when: Date,
) {
  const tx = s.tx();
  const snap = await snapshotPrices(tx, [variantId], when);
  s.setPrice(variantId, patch, when);
  await recordPriceChanges(tx, snap, { actorId: OWNER, source: 'OWNER_EDIT' });
}

const SALE = (salePrice: number) => ({
  salePrice,
  discountPercent: null,
  discountStartAt: null,
  discountEndAt: null,
});
const NO_SALE = SALE(null as unknown as number);

describe('internal price records + honest discount', () => {
  it('a draft writes no record; publishing writes CREATED at the publish instant', async () => {
    const s = new Store();
    s.offer('o1');
    s.variant('v1', 'o1', 100, at(0));
    await recordNewPrices(s.tx(), ['v1'], {
      now: at(0),
      actorId: OWNER,
      source: 'OWNER_EDIT',
      reason: 'CREATED',
    });
    await edit(s, 'v1', { basePrice: 90 }, at(1)); // still a draft
    expect(s.records).toHaveLength(0);

    await publish(s, 'o1', at(2));
    expect(s.of('v1')).toEqual([
      expect.objectContaining({
        effectivePrice: '90.00',
        referencePrice: null,
        reason: 'CREATED',
        source: 'PUBLISH',
        actorId: OWNER,
        effectiveFrom: at(2),
        discountVerified: false,
      }),
    ]);
  });

  it('a new product with a reduction from day one shows its current price only', async () => {
    const s = new Store();
    s.offer('o1');
    s.variant('v1', 'o1', 100, at(0));
    s.setPrice('v1', SALE(70), at(0));
    await publish(s, 'o1', at(0));
    expect(s.of('v1')[0]).toMatchObject({
      reason: 'CREATED',
      effectivePrice: '70.00',
      referencePrice: '100.00',
      discountVerified: false,
    });
    expect(s.shown('v1', at(40))).toEqual({
      price: 70,
      original: null,
      discounted: false,
    });
  });

  it('30 continuous days at the regular price, then a reduction: honest', async () => {
    const s = new Store();
    s.offer('o1');
    s.variant('v1', 'o1', 100, at(0));
    await publish(s, 'o1', at(0));
    await edit(s, 'v1', SALE(80), at(30));
    expect(s.of('v1')[1]).toMatchObject({
      reason: 'DISCOUNT',
      effectivePrice: '80.00',
      referencePrice: '100.00',
      discountVerified: true,
      effectiveFrom: at(30),
    });
    expect(s.shown('v1', at(31))).toEqual({
      price: 80,
      original: 100,
      discounted: true,
    });
  });

  it('a reduction before 30 days: recorded, but no crossed-out price', async () => {
    const s = new Store();
    s.offer('o1');
    s.variant('v1', 'o1', 100, at(0));
    await publish(s, 'o1', at(0));
    await edit(s, 'v1', SALE(80), at(30, -1)); // one millisecond short
    expect(s.of('v1')[1]).toMatchObject({
      reason: 'DISCOUNT',
      discountVerified: false,
    });
    expect(s.shown('v1', at(60))).toEqual({
      price: 80,
      original: null,
      discounted: false,
    });
  });

  it('a regular price change restarts the 30 days for the new reference', async () => {
    const s = new Store();
    s.offer('o1');
    s.variant('v1', 'o1', 100, at(0));
    await publish(s, 'o1', at(0));
    await edit(s, 'v1', { basePrice: 120 }, at(10));
    expect(s.of('v1')[1]).toMatchObject({
      reason: 'PRICE_CHANGE',
      effectivePrice: '120.00',
      referencePrice: null,
    });
    // 100 was sold for 10 days, 120 for 25: "was 120" is not documented
    await edit(s, 'v1', SALE(90), at(35));
    expect(s.of('v1')[2]).toMatchObject({ discountVerified: false });
    expect(s.shown('v1', at(36)).discounted).toBe(false);
  });

  it('removing a reduction is DISCOUNT_REMOVED; a new reduction needs 30 fresh days', async () => {
    const s = new Store();
    s.offer('o1');
    s.variant('v1', 'o1', 100, at(0));
    await publish(s, 'o1', at(0));
    await edit(s, 'v1', SALE(80), at(40));
    await edit(s, 'v1', NO_SALE, at(45));
    expect(s.of('v1')[2]).toMatchObject({
      reason: 'DISCOUNT_REMOVED',
      effectivePrice: '100.00',
      referencePrice: null,
    });
    await edit(s, 'v1', SALE(75), at(50)); // 5 days at 100 only
    expect(s.of('v1')[3]).toMatchObject({
      reason: 'DISCOUNT',
      discountVerified: false,
    });
    expect(s.shown('v1', at(51)).discounted).toBe(false);
    await edit(s, 'v1', NO_SALE, at(51));
    await edit(s, 'v1', SALE(75), at(81)); // 30 days at 100 again
    expect(s.of('v1').at(-1)).toMatchObject({ discountVerified: true });
  });

  it('deepening a running honest reduction keeps it honest; changing the base during it does not', async () => {
    const s = new Store();
    s.offer('o1');
    s.variant('v1', 'o1', 100, at(0));
    await publish(s, 'o1', at(0));
    await edit(s, 'v1', SALE(80), at(31));
    await edit(s, 'v1', SALE(70), at(33));
    expect(s.of('v1')[2]).toMatchObject({
      reason: 'DISCOUNT',
      effectivePrice: '70.00',
      referencePrice: '100.00',
      discountVerified: true,
    });
    await edit(s, 'v1', { basePrice: 110 }, at(34)); // "was 110" never sold
    expect(s.of('v1')[3]).toMatchObject({
      reason: 'PRICE_CHANGE',
      effectivePrice: '70.00',
      referencePrice: '110.00',
      discountVerified: false,
    });
    expect(s.shown('v1', at(35)).discounted).toBe(false);
  });

  it('an edit that does not change the sellable price writes nothing', async () => {
    const s = new Store();
    s.offer('o1');
    s.variant('v1', 'o1', 100, at(0));
    await publish(s, 'o1', at(0));
    await edit(s, 'v1', { basePrice: 100 }, at(5)); // same price re-saved
    // a future scheduled window: nothing sells differently yet
    await edit(
      s,
      'v1',
      {
        discountPercent: 10,
        discountStartAt: at(60),
        discountEndAt: at(70),
      },
      at(6),
    );
    expect(s.of('v1')).toHaveLength(1);
  });

  it('the CSV import on a public product writes IMPORT; on a new imported draft nothing', async () => {
    const s = new Store();
    s.offer('legacy', { status: 'ACTIVE' }); // pre-Sprint-19: no firstPublishedAt
    s.offer('draft');
    s.variant('v-new', 'legacy', 55, at(0));
    s.variant('v-draft', 'draft', 40, at(0));
    for (const id of ['v-new', 'v-draft'])
      await recordNewPrices(s.tx(), [id], {
        now: at(0),
        actorId: OWNER,
        source: 'CSV_IMPORT',
        reason: 'IMPORT',
      });
    expect(s.of('v-new')).toEqual([
      expect.objectContaining({
        reason: 'IMPORT',
        source: 'CSV_IMPORT',
        effectivePrice: '55.00',
      }),
    ]);
    expect(s.of('v-draft')).toHaveLength(0);
  });

  it('versions with different prices keep their own histories', async () => {
    const s = new Store();
    s.offer('o1'); // an unclassified product: one price per version
    s.variant('vA', 'o1', 100, at(0));
    s.variant('vB', 'o1', 150, at(0));
    await publish(s, 'o1', at(0));
    expect(s.of('vA')[0].effectivePrice).toBe('100.00');
    expect(s.of('vB')[0].effectivePrice).toBe('150.00');

    // A goes up to 150 and is reduced right away: B's 31 days at 150 do
    // not count for A - the reference must be A's OWN recorded price
    await edit(s, 'vA', { basePrice: 150 }, at(31));
    await edit(s, 'vA', SALE(120), at(31, 1));
    await edit(s, 'vB', SALE(120), at(31, 1));
    expect(s.shown('vA', at(32))).toEqual({
      price: 120,
      original: null,
      discounted: false,
    });
    expect(s.shown('vB', at(32))).toEqual({
      price: 120,
      original: 150,
      discounted: true,
    });
  });

  it('a scheduled window is recorded at its exact start and end, once', async () => {
    const s = new Store();
    s.offer('o1');
    s.variant('v1', 'o1', 100, at(0));
    await publish(s, 'o1', at(0));
    await edit(
      s,
      'v1',
      { discountPercent: 20, discountStartAt: at(31), discountEndAt: at(40) },
      at(1),
    );
    // the sweep has not run yet: the live price is 80, but no crossed-out
    // price until the start is recorded (fail closed)
    expect(s.shown('v1', at(31, 5))).toEqual({
      price: 80,
      original: null,
      discounted: false,
    });
    expect(await catchUpScheduledPrices(s.tx(), ['v1'], at(32))).toBe(1);
    expect(await catchUpScheduledPrices(s.tx(), ['v1'], at(33))).toBe(0);
    expect(s.of('v1')[1]).toMatchObject({
      reason: 'DISCOUNT',
      source: 'SCHEDULE',
      actorId: null,
      effectiveFrom: at(31),
      effectivePrice: '80.00',
      referencePrice: '100.00',
      discountVerified: true,
    });
    expect(s.shown('v1', at(32)).discounted).toBe(true);
    expect(await catchUpScheduledPrices(s.tx(), ['v1'], at(45))).toBe(1);
    expect(s.of('v1')[2]).toMatchObject({
      reason: 'DISCOUNT_REMOVED',
      source: 'SCHEDULE',
      effectiveFrom: at(40),
      effectivePrice: '100.00',
    });
  });

  it('a window set after it already ended is never back-dated', async () => {
    const s = new Store();
    s.offer('o1');
    s.variant('v1', 'o1', 100, at(0));
    await publish(s, 'o1', at(0));
    await edit(
      s,
      'v1',
      { discountPercent: 50, discountStartAt: at(2), discountEndAt: at(3) },
      at(10),
    );
    expect(await catchUpScheduledPrices(s.tx(), ['v1'], at(20))).toBe(0);
    expect(s.of('v1')).toHaveLength(1);
  });

  it('a price edit first records a passed, not-yet-swept boundary at its own instant', async () => {
    const s = new Store();
    s.offer('o1');
    s.variant('v1', 'o1', 100, at(0));
    await publish(s, 'o1', at(0));
    await edit(
      s,
      'v1',
      { discountPercent: 10, discountStartAt: at(35), discountEndAt: at(50) },
      at(1),
    );
    // the owner ends the window early, before any sweep ran
    await edit(
      s,
      'v1',
      {
        discountPercent: null,
        discountStartAt: null,
        discountEndAt: null,
      },
      at(36),
    );
    expect(
      s.of('v1').map((r) => [r.reason, r.source, r.effectiveFrom]),
    ).toEqual([
      ['CREATED', 'PUBLISH', at(0)],
      ['DISCOUNT', 'SCHEDULE', at(35)],
      ['DISCOUNT_REMOVED', 'OWNER_EDIT', at(36)],
    ]);
  });

  it('an old product without documented history shows no reduction', async () => {
    const s = new Store();
    s.offer('legacy', { status: 'ACTIVE' });
    s.variant('v1', 'legacy', 100, at(0));
    await edit(s, 'v1', SALE(60), at(100));
    expect(s.of('v1')).toEqual([
      expect.objectContaining({
        reason: 'DISCOUNT',
        referencePrice: '100.00',
        discountVerified: false,
      }),
    ]);
    expect(s.shown('v1', at(101)).discounted).toBe(false);
  });

  it('the shopper rule needs the latest record to BE the live state', () => {
    const v = {
      basePrice: 100,
      salePrice: 80,
      discountPercent: null,
      discountStartAt: null,
      discountEndAt: null,
    };
    const rec = (price: string, ref: string | null, ok: boolean) => ({
      effectivePrice: price,
      referencePrice: ref,
      discountVerified: ok,
    });
    expect(
      isHonestlyDiscounted({
        ...v,
        priceRecords: [rec('80.00', '100.00', true)],
      }),
    ).toBe(true);
    // a stale record (another price), another reference, or unverified
    expect(
      isHonestlyDiscounted({
        ...v,
        priceRecords: [rec('85.00', '100.00', true)],
      }),
    ).toBe(false);
    expect(
      isHonestlyDiscounted({
        ...v,
        priceRecords: [rec('80.00', '90.00', true)],
      }),
    ).toBe(false);
    expect(
      isHonestlyDiscounted({
        ...v,
        priceRecords: [rec('80.00', '100.00', false)],
      }),
    ).toBe(false);
    expect(isHonestlyDiscounted({ ...v, priceRecords: [] })).toBe(false);
    // not reduced at all
    expect(
      isHonestlyDiscounted({
        ...v,
        salePrice: null,
        priceRecords: [rec('100.00', null, false)],
      }),
    ).toBe(false);
  });
});

describe('a pause breaks the 30 days', () => {
  const pause = (
    s: Store,
    offerId: string,
    status: Offer['status'],
    when: Date,
  ) => {
    s.offers.get(offerId)!.status = status;
    s.listingChanged(when);
  };

  it('pausing and resuming the product writes UNLISTED / RELISTED and restarts the 30 days', async () => {
    const s = new Store();
    s.offer('o1');
    s.variant('v1', 'o1', 100, at(0));
    await publish(s, 'o1', at(0));
    pause(s, 'o1', 'INACTIVE', at(10));
    pause(s, 'o1', 'ACTIVE', at(12));
    expect(
      s.of('v1').map((r) => [r.reason, r.source, r.listed, r.effectivePrice]),
    ).toEqual([
      ['CREATED', 'PUBLISH', true, '100.00'],
      ['UNLISTED', 'LISTING', false, '100.00'],
      ['RELISTED', 'LISTING', true, '100.00'],
    ]);
    // 35 days since publishing, but only 23 on sale without a break
    await edit(s, 'v1', SALE(80), at(35));
    expect(s.of('v1').at(-1)).toMatchObject({
      reason: 'DISCOUNT',
      discountVerified: false,
    });
    expect(s.shown('v1', at(36)).discounted).toBe(false);
    // 30 days on sale after the resume: honest
    await edit(s, 'v1', NO_SALE, at(36));
    pause(s, 'o1', 'INACTIVE', at(37)); // and a second, short pause
    pause(s, 'o1', 'ACTIVE', at(38));
    await edit(s, 'v1', SALE(80), at(68));
    expect(s.of('v1').at(-1)).toMatchObject({ discountVerified: true });
    expect(s.shown('v1', at(69))).toEqual({
      price: 80,
      original: 100,
      discounted: true,
    });
  });

  it('an unpublished store breaks the 30 days of every product', async () => {
    const s = new Store();
    s.offer('o1');
    s.variant('v1', 'o1', 100, at(0));
    await publish(s, 'o1', at(0));
    s.vendor.storefrontPublished = false;
    s.listingChanged(at(20));
    s.vendor.storefrontPublished = true;
    s.listingChanged(at(21));
    await edit(s, 'v1', SALE(80), at(40));
    expect(s.of('v1').at(-1)).toMatchObject({ discountVerified: false });
    expect(s.shown('v1', at(41)).discounted).toBe(false);
  });

  it('a running honest reduction is no longer shown after a pause', async () => {
    const s = new Store();
    s.offer('o1');
    s.variant('v1', 'o1', 100, at(0));
    await publish(s, 'o1', at(0));
    await edit(s, 'v1', SALE(80), at(31));
    expect(s.shown('v1', at(32)).discounted).toBe(true);
    pause(s, 'o1', 'INACTIVE', at(33));
    pause(s, 'o1', 'ACTIVE', at(34));
    expect(s.of('v1').at(-1)).toMatchObject({
      reason: 'RELISTED',
      effectivePrice: '80.00',
      referencePrice: '100.00',
      discountVerified: false,
    });
    expect(s.shown('v1', at(35))).toEqual({
      price: 80,
      original: null,
      discounted: false,
    });
  });

  it('a reduction set while paused is never honest, and a price change while paused is recorded as not on sale', async () => {
    const s = new Store();
    s.offer('o1');
    s.variant('v1', 'o1', 100, at(0));
    await publish(s, 'o1', at(0));
    pause(s, 'o1', 'INACTIVE', at(40));
    await edit(s, 'v1', SALE(70), at(41));
    expect(s.of('v1').at(-1)).toMatchObject({
      reason: 'DISCOUNT',
      listed: false,
      discountVerified: false,
    });
    pause(s, 'o1', 'ACTIVE', at(42));
    expect(s.of('v1').at(-1)).toMatchObject({
      reason: 'RELISTED',
      listed: true,
      discountVerified: false,
    });
    expect(s.shown('v1', at(43)).discounted).toBe(false);
  });

  it('a status change of a product with no history writes nothing', () => {
    const s = new Store();
    s.offer('legacy', { status: 'ACTIVE' });
    s.variant('v1', 'legacy', 100, at(0));
    pause(s, 'legacy', 'INACTIVE', at(5));
    pause(s, 'legacy', 'ACTIVE', at(6));
    expect(s.of('v1')).toHaveLength(0);
  });
});

describe('a subscription ends at its periodEnd, not at a later check', () => {
  it('ended, no check since, then a reduction: not on sale, never honest - and the end itself wrote nothing', async () => {
    const s = new Store();
    s.vendor.subscriptions = [{ periodEnd: at(40) }];
    s.offer('o1');
    s.variant('v1', 'o1', 100, at(0));
    await publish(s, 'o1', at(0));
    // day 40: the trial ends; nobody checks it (status stays ACTIVE)
    expect(s.vendor.subscriptionStatus).toBe('ACTIVE');
    expect(s.of('v1')).toHaveLength(1);
    // day 45: 45 days at 100, but only 40 of them on sale
    await edit(s, 'v1', SALE(80), at(45));
    expect(s.of('v1').at(-1)).toMatchObject({
      reason: 'DISCOUNT',
      listed: false,
      discountVerified: false,
    });
    expect(s.shown('v1', at(46))).toEqual({
      price: 80,
      original: null,
      discounted: false,
    });
  });

  it('an end inside the 30 days breaks them: the later check dates the boundary at the real end, a renewal starts over', async () => {
    const s = new Store();
    s.vendor.subscriptions = [{ periodEnd: at(20) }];
    s.offer('o1');
    s.variant('vA', 'o1', 100, at(0));
    s.variant('vB', 'o1', 100, at(0));
    await publish(s, 'o1', at(0));
    // day 25: the lazy check marks it EXPIRED - the boundary is at day 20
    s.vendor.subscriptionStatus = 'EXPIRED';
    s.listingChanged(at(25));
    expect(s.of('vA').at(-1)).toMatchObject({
      reason: 'UNLISTED',
      listed: false,
      effectiveFrom: at(20),
    });
    // day 26: renewed for 90 days
    s.vendor.subscriptionStatus = 'ACTIVE';
    s.vendor.subscriptions = [{ periodEnd: at(116) }];
    s.listingChanged(at(26));
    expect(s.of('vA').at(-1)).toMatchObject({
      reason: 'RELISTED',
      effectiveFrom: at(26),
    });
    // 50 days since publishing, but only 24 on sale since the renewal
    await edit(s, 'vA', SALE(80), at(50));
    expect(s.of('vA').at(-1)).toMatchObject({ discountVerified: false });
    // 30 days on sale since the renewal
    await edit(s, 'vB', SALE(80), at(56));
    expect(s.of('vB').at(-1)).toMatchObject({ discountVerified: true });
  });

  it('a store with no period row (an older store) is on sale while its status is ACTIVE', async () => {
    const s = new Store();
    s.offer('o1');
    s.variant('v1', 'o1', 100, at(0));
    await publish(s, 'o1', at(0));
    await edit(s, 'v1', SALE(80), at(31));
    expect(s.of('v1').at(-1)).toMatchObject({
      listed: true,
      discountVerified: true,
    });
  });
});
