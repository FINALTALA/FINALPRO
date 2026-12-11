import { BadRequestException } from '@nestjs/common';
import { OFFER_NOT_HELD } from '../offers/platform-hold.util';
import { parseDocument } from './content-document';
import { ContentStudioService } from './content-studio.service';

/**
 * «ربط إطلالة الترند بمنتجات Via الحقيقية»: the public TRENDING read gives
 * «Look of the Week» only real, public store offers with a real product
 * photo - in the admin's order, once each, with their real card - and drops
 * the section when none is left. Publication (publish, schedule, restore:
 * all through assertPublishable) needs every piece to be such a product,
 * each product once, at least one piece.
 * The data layer is an in-memory store: the public-offer where-clause is
 * evaluated by the fake (and its shape checked), the subscription rule by
 * the fake FulfilmentEligibilityService, the cards by the fake
 * StoreOfferCardsService.
 */

type Store = { status: string; published: boolean; subscription: boolean };
type Offer = {
  id: string;
  vendorId: string;
  status: string;
  held: boolean;
  hasCard: boolean;
  photo: boolean;
};

const tx = (ar: string, en: string) => ({ ar, en });
const piece = (id: string, offerId: string | null) => ({
  id,
  fields: {
    product: offerId ? { refType: 'product', refId: offerId } : null,
  },
});
/** A piece as stored before 2026-12-11: its own title and image too. */
const oldPiece = (id: string, offerId: string | null) => ({
  id,
  fields: {
    title: tx(`قطعة ${id}`, `Piece ${id}`),
    image: {
      source: 'bundled',
      path: `/trend/look/${id}.webp`,
      alt: tx('صورة القطعة', 'Piece image'),
    },
    product: offerId ? { refType: 'product', refId: offerId } : null,
  },
});
type AnyPiece = ReturnType<typeof piece> | ReturnType<typeof oldPiece>;
const lookDoc = (items: AnyPiece[]) => ({
  schemaVersion: 1,
  sections: [
    {
      id: 'hero',
      key: 'trend.hero',
      enabled: true,
      fields: { headline: tx('الرائج', 'Trending'), subline: null },
      items: [],
    },
    {
      id: 'look',
      key: 'trend.look',
      enabled: true,
      fields: {
        heading: tx('إطلالة الأسبوع', 'Look of the week'),
        subline: null,
      },
      items,
    },
  ],
});

function setup() {
  const stores: Record<string, Store> = {
    'store-a': { status: 'ACTIVE', published: true, subscription: true },
    'store-b': { status: 'ACTIVE', published: true, subscription: true },
  };
  const offers: Record<string, Offer> = {};
  for (const [id, vendorId] of [
    ['o1', 'store-a'],
    ['o2', 'store-a'],
    ['o3', 'store-b'],
    ['o4', 'store-b'],
  ] as const)
    offers[id] = {
      id,
      vendorId,
      status: 'ACTIVE',
      held: false,
      hasCard: true,
      photo: true,
    };

  const page: {
    key: string;
    draft: unknown;
    publishedRevision: { id: string; number: number; document: unknown } | null;
    publishedAt: Date | null;
  } = {
    key: 'TRENDING',
    // an incomplete draft: a piece with no product yet
    draft: lookDoc([piece('d1', 'o4'), piece('d2', null)]),
    publishedRevision: null,
    publishedAt: null,
  };
  const publicWheres: unknown[] = [];

  const prisma = {
    contentPage: { findUnique: jest.fn(async () => page) },
    mediaAsset: { findMany: jest.fn(async () => []) },
    contentIssue: {
      upsert: jest.fn(async () => ({})),
      findMany: jest.fn(async () => []),
      updateMany: jest.fn(async () => ({})),
    },
    vendorOffer: {
      findMany: jest.fn(
        async (args: { where: { id: { in: string[] }; status?: string } }) => {
          const ids = args.where.id.in;
          let list = ids.map((id) => offers[id]).filter(Boolean);
          if (args.where.status) {
            // the public rule (PUBLIC_OFFER + live store)
            publicWheres.push(args.where);
            list = list.filter(
              (o) =>
                o.status === 'ACTIVE' &&
                !o.held &&
                stores[o.vendorId].status === 'ACTIVE' &&
                stores[o.vendorId].published,
            );
          }
          return list.map((o) => ({
            id: o.id,
            vendorId: o.vendorId,
            titleAr: `منتج ${o.id}`,
            titleEn: `Product ${o.id}`,
            vendor: { slug: o.vendorId, displayName: `متجر ${o.vendorId}` },
            sharedMedia: [],
          }));
        },
      ),
    },
  };
  const fulfilment = {
    purchasableVendorIds: jest.fn(
      async (ids: string[]) =>
        new Set(
          ids.filter(
            (v) =>
              stores[v].status === 'ACTIVE' &&
              stores[v].published &&
              stores[v].subscription,
          ),
        ),
    ),
  };
  const offerCards = {
    cards: jest.fn(
      async (keys: string[]) =>
        new Map(
          keys
            .map((k) => offers[k.slice('offer:'.length)])
            .filter((o) => o.hasCard)
            .map((o) => [
              `offer:${o.id}`,
              {
                card_kind: 'STORE_OFFER',
                card_id: `offer:${o.id}`,
                canonical_name_ar: `منتج ${o.id}`,
                lowest_price: '120.00',
                lowest_price_availability: 'available',
                image_url: o.photo ? `/uploads/${o.id}-card.jpg` : null,
                cheapest_offer: {
                  vendor_id: o.vendorId,
                  vendor_slug: o.vendorId,
                  offer_id: o.id,
                  offer_variant_id: `${o.id}-v1`,
                },
              },
            ]),
        ),
    ),
  };
  const svc = new ContentStudioService(
    prisma as never,
    {} as never,
    fulfilment as never,
    offerCards as never,
  );
  const publish = (items: AnyPiece[]) => {
    page.publishedRevision = {
      id: 'rev-1',
      number: 1,
      document: lookDoc(items),
    };
    page.publishedAt = new Date();
  };
  const look = async () => {
    const view = (await svc.publicView('TRENDING')) as {
      published: boolean;
      sections?: {
        key: string;
        items: {
          id: string;
          fields: {
            product: { refId: string; href: string; card?: unknown } | null;
          };
        }[];
      }[];
    };
    return {
      view,
      section: view.sections?.find((s) => s.key === 'trend.look'),
    };
  };
  const ids = async () =>
    (await look()).section?.items.map((i) => i.fields.product!.refId);
  /** What publish / schedule / restore check: the problem codes (none = publishable). */
  const publishProblems = async (items: AnyPiece[]) => {
    const assertPublishable = (
      svc as unknown as {
        assertPublishable: (t: unknown, d: unknown) => Promise<void>;
      }
    ).assertPublishable.bind(svc);
    try {
      await assertPublishable(
        prisma,
        parseDocument('TRENDING', lookDoc(items)),
      );
      return [];
    } catch (e) {
      expect(e).toBeInstanceOf(BadRequestException);
      const body = (e as BadRequestException).getResponse() as {
        code: string;
        details: { code: string; item_id: string | null; field: string }[];
      };
      expect(body.code).toBe('CONTENT_NOT_PUBLISHABLE');
      return body.details.map((d) => [d.code, d.item_id, d.field]);
    }
  };
  return {
    svc,
    stores,
    offers,
    publish,
    look,
    ids,
    publishProblems,
    publicWheres,
  };
}

describe('Trending «Look of the Week» = real Via products', () => {
  describe('the public read', () => {
    it('a published look shows its real public offers, each with its real card and its product page', async () => {
      const t = setup();
      t.publish([piece('jeans', 'o1'), piece('tote', 'o3')]);
      const { section } = await t.look();
      expect(section!.items.map((i) => i.fields.product!.refId)).toEqual([
        'o1',
        'o3',
      ]);
      const p = section!.items[0].fields.product!;
      expect(p.href).toBe('/store/store-a/products/o1');
      expect(p.card).toMatchObject({
        card_kind: 'STORE_OFFER',
        lowest_price: '120.00',
        lowest_price_availability: 'available',
        image_url: '/uploads/o1-card.jpg',
        cheapest_offer: { offer_id: 'o1', vendor_slug: 'store-a' },
      });
      // the public rule is the shared one: not held, ACTIVE, live store
      expect(t.publicWheres[0]).toMatchObject({
        status: 'ACTIVE',
        ...OFFER_NOT_HELD,
        vendor: { status: 'ACTIVE', storefrontPublished: true },
      });
      // nothing internal
      expect(JSON.stringify(section)).not.toMatch(/sku/i);
    });

    it('the (incomplete) draft never reaches the public read', async () => {
      const t = setup();
      // only a draft (o4 + a piece with no product): nothing is published
      expect((await t.look()).view).toMatchObject({ published: false });
      t.publish([piece('jeans', 'o1')]);
      expect(await t.ids()).toEqual(['o1']);
      expect(JSON.stringify((await t.look()).view)).not.toMatch(/o4|d1|d2/);
    });

    it("keeps the admin's order", async () => {
      const t = setup();
      t.publish([
        piece('a', 'o3'),
        piece('b', 'o1'),
        piece('c', 'o4'),
        piece('d', 'o2'),
      ]);
      expect(await t.ids()).toEqual(['o3', 'o1', 'o4', 'o2']);
    });

    it('a repeated offer in older content is shown once (its first place)', async () => {
      const t = setup();
      t.publish([piece('a', 'o2'), piece('b', 'o1'), piece('c', 'o2')]);
      const { section } = await t.look();
      expect(
        section!.items.map((i) => [i.id, i.fields.product!.refId]),
      ).toEqual([
        ['a', 'o2'],
        ['b', 'o1'],
      ]);
    });

    it('a hold, a stopped offer, a stopped store or subscription drops the piece on the next read; the rest stays', async () => {
      const t = setup();
      t.publish([
        piece('a', 'o1'),
        piece('b', 'o2'),
        piece('c', 'o3'),
        piece('d', 'o4'),
      ]);
      expect(await t.ids()).toEqual(['o1', 'o2', 'o3', 'o4']);

      t.offers.o1.held = true; // OfferPlatformHold
      expect(await t.ids()).toEqual(['o2', 'o3', 'o4']);
      t.offers.o1.held = false; // restored: back at once
      expect(await t.ids()).toEqual(['o1', 'o2', 'o3', 'o4']);

      t.offers.o2.status = 'ARCHIVED'; // the offer is stopped
      expect(await t.ids()).toEqual(['o1', 'o3', 'o4']);

      t.stores['store-b'].published = false; // the store is unpublished
      expect(await t.ids()).toEqual(['o1']);
      t.stores['store-b'].published = true;
      t.stores['store-b'].subscription = false; // its subscription lapses
      expect(await t.ids()).toEqual(['o1']);
      t.stores['store-b'].subscription = true;
      t.stores['store-b'].status = 'SUSPENDED'; // the store is suspended
      expect(await t.ids()).toEqual(['o1']);
    });

    it('a product that loses its photo after publication drops out of the look (the page stays)', async () => {
      const t = setup();
      // (an older document: its pieces still carry their own title/image)
      t.publish([oldPiece('a', 'o1'), oldPiece('b', 'o2')]);
      expect(await t.ids()).toEqual(['o1', 'o2']);
      t.offers.o1.photo = false;
      expect(await t.ids()).toEqual(['o2']);
      // never the piece's own title or image in its place
      expect(JSON.stringify((await t.look()).section)).not.toContain(
        '/trend/look/a.webp',
      );
    });

    it('older content: a piece with no product, an unknown offer or an offer with no card is dropped', async () => {
      const t = setup();
      t.offers.o3.hasCard = false; // e.g. no version
      t.publish([
        piece('a', null),
        piece('b', 'missing-offer'),
        piece('c', 'o3'),
        piece('d', 'o2'),
      ]);
      const { section } = await t.look();
      expect(section!.items.map((i) => i.id)).toEqual(['d']);
    });

    it('no public product left: only the look section leaves the page', async () => {
      const t = setup();
      t.publish([piece('a', 'o1'), piece('b', 'o3')]);
      t.offers.o1.held = true;
      t.offers.o3.photo = false;
      const { view, section } = await t.look();
      expect(section).toBeUndefined();
      expect(view.sections!.map((s) => s.key)).toEqual(['trend.hero']);
    });
  });

  describe('the piece is only a product reference', () => {
    it('a draft may hold pieces with no product yet', () => {
      const doc = parseDocument(
        'TRENDING',
        lookDoc([piece('a', null), piece('b', 'o1')]),
      );
      const look = doc.sections.find((x) => x.key === 'trend.look')!;
      expect(look.items).toEqual([
        { id: 'a', fields: { product: null } },
        { id: 'b', fields: { product: { refType: 'product', refId: 'o1' } } },
      ]);
    });

    it('an older document with piece titles/images still reads and edits: those fields are dropped', async () => {
      const doc = parseDocument(
        'TRENDING',
        lookDoc([oldPiece('a', 'o1'), oldPiece('b', null)]),
      );
      const look = doc.sections.find((x) => x.key === 'trend.look')!;
      expect(look.items.map((i) => Object.keys(i.fields))).toEqual([
        ['product'],
        ['product'],
      ]);
      // other sections keep refusing unknown fields
      expect(() =>
        parseDocument('TRENDING', {
          schemaVersion: 1,
          sections: [
            {
              id: 'hero',
              key: 'trend.hero',
              enabled: true,
              fields: { headline: tx('أ', 'A'), title: tx('ب', 'B') },
              items: [],
            },
          ],
        }),
      ).toThrow(/unknown field "title"/);
      const t = setup();
      t.publish([oldPiece('a', 'o1'), oldPiece('b', 'o3')]);
      const { section } = await t.look();
      expect(section!.items.map((i) => Object.keys(i.fields))).toEqual([
        ['product'],
        ['product'],
      ]);
    });
  });

  describe('publication (publish / schedule / restore)', () => {
    it('a complete look of public products with photos is publishable', async () => {
      const t = setup();
      expect(
        await t.publishProblems([piece('a', 'o1'), piece('b', 'o3')]),
      ).toEqual([]);
    });

    it('refuses a piece with no product', async () => {
      const t = setup();
      expect(
        await t.publishProblems([piece('a', 'o1'), piece('b', null)]),
      ).toEqual([['REQUIRED', 'b', 'product']]);
    });

    it('refuses the same product twice, with a clear message', async () => {
      const t = setup();
      expect(
        await t.publishProblems([
          piece('a', 'o1'),
          piece('b', 'o2'),
          piece('c', 'o1'),
        ]),
      ).toEqual([['PRODUCT_DUPLICATE', 'c', 'product']]);
    });

    it('refuses a product with no public product photo', async () => {
      const t = setup();
      t.offers.o2.photo = false;
      expect(
        await t.publishProblems([piece('a', 'o1'), piece('b', 'o2')]),
      ).toEqual([['PRODUCT_PHOTO_MISSING', 'b', 'product']]);
    });

    it('refuses a held or otherwise non-public product', async () => {
      const t = setup();
      t.offers.o1.held = true;
      t.stores['store-b'].subscription = false;
      expect(
        await t.publishProblems([piece('a', 'o1'), piece('b', 'o3')]),
      ).toEqual([
        ['REFERENCE_UNAVAILABLE', 'a', 'product'],
        ['REFERENCE_UNAVAILABLE', 'b', 'product'],
      ]);
    });

    it('refuses an empty look', async () => {
      const t = setup();
      expect(await t.publishProblems([])).toEqual([
        ['TOO_FEW_ITEMS', null, null],
      ]);
    });
  });
});
