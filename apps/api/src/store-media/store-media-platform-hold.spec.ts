import { ReelKind } from '../../generated/prisma/client';
import { OFFER_NOT_HELD, PUBLIC_OFFER } from '../offers/platform-hold.util';
import { ReelsService } from './reels.service';
import { publicReelWhere } from './reels.rules';
import { activeStoryWhere } from './stories.rules';
import { StoriesService } from './stories.service';

/**
 * VIA phase 2C on store media: a story / reel linked to products is public
 * only with at least one public product (PUBLIC_OFFER: ACTIVE and not under
 * a platform hold), and a public one never lists a product that is not
 * public. Owner reads are unchanged. The where-clauses are checked here;
 * Postgres itself evaluates them.
 */

const VENDOR = 'v-1';
const PUBLIC_A = 'offer-public-a';
const HELD = 'offer-held';

const deps = () => ({
  flags: { isEnabled: jest.fn().mockResolvedValue(true) },
  audit: {},
  redis: {},
  reactions: {
    totals: jest.fn().mockResolvedValue(new Map()),
    emptyTotals: () => ({}),
  },
  // publicSummaries applies PUBLIC_OFFER: a held product has no summary
  products: {
    publicSummaries: jest.fn(async (_v: string, ids: string[]) => {
      return new Map(
        ids
          .filter((id) => id !== HELD)
          .map((id) => [id, { offer_id: id, title_ar: id }] as const),
      );
    }),
  },
});

const story = (id: string, vendorOfferId: string | null) => ({
  id,
  vendorId: VENDOR,
  vendorOfferId,
  mediaType: 'IMAGE',
  mediaFile: `${id}.jpg`,
  posterFile: null,
  widthPx: 1080,
  heightPx: 1920,
  durationMs: null,
  publishedAt: new Date(),
  expiresAt: new Date(Date.now() + 3_600_000),
  status: 'PUBLISHED',
  createdAt: new Date(),
  removedAt: null,
  viewCount: 0,
});

const reel = (
  id: string,
  kind: ReelKind,
  offerIds: string[],
): Record<string, unknown> => ({
  id,
  vendorId: VENDOR,
  kind,
  status: 'PUBLISHED',
  videoFile: `${id}.mp4`,
  posterFile: null,
  widthPx: 1080,
  heightPx: 1920,
  durationMs: 10_000,
  sizeBytes: 1,
  viewCount: 0,
  publishedAt: new Date(),
  hiddenAt: null,
  createdAt: new Date(),
  updatedAt: new Date(),
  products:
    kind === ReelKind.STORE
      ? offerIds.map((vendorOfferId) => ({ vendorOfferId }))
      : [],
  productVideo:
    kind === ReelKind.PRODUCT ? { vendorOfferId: offerIds[0] } : null,
});

describe('store media under a platform hold', () => {
  describe('the public rules (where-clauses)', () => {
    it('a story linked to a product is public only while that product is PUBLIC_OFFER; an unlinked one is unaffected', () => {
      const where = activeStoryWhere(new Date(), { id: 's' });
      expect(where.AND).toEqual([
        { OR: [{ vendorOfferId: null }, { vendorOffer: PUBLIC_OFFER }] },
      ]);
      expect(PUBLIC_OFFER).toMatchObject({
        status: 'ACTIVE',
        ...OFFER_NOT_HELD,
      });
      expect(where.id).toBe('s');
    });

    it('a store reel needs at least one public product; a product reel needs its own product public', () => {
      const where = publicReelWhere({ id: 'r' });
      const rule = (where.AND as Record<string, unknown>[])[0];
      expect(rule.OR).toEqual([
        {
          kind: ReelKind.STORE,
          products: { some: { vendorOffer: PUBLIC_OFFER } },
        },
        {
          kind: ReelKind.PRODUCT,
          productVideo: { is: { isPrimary: true, vendorOffer: PUBLIC_OFFER } },
        },
      ]);
    });
  });

  describe('public lists', () => {
    it('stories: one held product -> the story is gone (never shown with product: null); unlinked stays', async () => {
      const d = deps();
      // the DB rule already leaves the held story out; a race (held between
      // the two reads) must not show it with a missing product either
      const prisma = {
        vendor: { findUnique: jest.fn().mockResolvedValue({ id: VENDOR }) },
        story: {
          findMany: jest
            .fn()
            .mockResolvedValue([
              story('s-plain', null),
              story('s-public', PUBLIC_A),
              story('s-held', HELD),
            ]),
        },
      };
      const svc = new StoriesService(
        prisma as never,
        d.flags as never,
        d.audit as never,
        d.redis as never,
        d.products as never,
        d.reactions as never,
      );
      const out = await svc.publicList('slug');
      expect(out.items.map((i) => i.id)).toEqual(['s-plain', 's-public']);
      expect(out.items.find((i) => i.id === 's-plain')!.product).toBeNull();
      expect(out.items.find((i) => i.id === 's-public')!.product).toMatchObject(
        { offer_id: PUBLIC_A },
      );
      expect(JSON.stringify(out)).not.toContain(HELD);
      // and the query itself carries the product rule
      expect(prisma.story.findMany.mock.calls[0][0].where.AND).toEqual([
        { OR: [{ vendorOfferId: null }, { vendorOffer: PUBLIC_OFFER }] },
      ]);
    });

    it('reels: one held product -> gone; several products -> kept without the held one', async () => {
      const d = deps();
      const prisma = {
        vendor: {
          findUnique: jest.fn().mockResolvedValue({
            id: VENDOR,
            storefrontPublished: true,
            status: 'ACTIVE',
          }),
        },
        reel: {
          findMany: jest
            .fn()
            .mockResolvedValue([
              reel('r-only-held', ReelKind.STORE, [HELD]),
              reel('r-mixed', ReelKind.STORE, [HELD, PUBLIC_A]),
              reel('r-product-held', ReelKind.PRODUCT, [HELD]),
            ]),
        },
      };
      const svc = new ReelsService(
        prisma as never,
        d.flags as never,
        d.audit as never,
        d.redis as never,
        d.products as never,
        d.reactions as never,
      );
      const out = await svc.publicList('slug');
      expect(out.items.map((i) => i.id)).toEqual(['r-mixed']);
      expect(out.items[0].products).toEqual([
        { offer_id: PUBLIC_A, title_ar: PUBLIC_A },
      ]);
      expect(JSON.stringify(out)).not.toContain(HELD);
    });
  });

  describe('owner reads are unchanged', () => {
    it("the owner's stories list keeps a story linked to a held product, with that product", async () => {
      const d = deps();
      const prisma = {
        story: {
          findMany: jest.fn().mockResolvedValue([
            {
              ...story('s-held', HELD),
              vendorOffer: { id: HELD, titleAr: 'محجوب', titleEn: null },
            },
          ]),
        },
      };
      const svc = new StoriesService(
        prisma as never,
        d.flags as never,
        d.audit as never,
        d.redis as never,
        d.products as never,
        d.reactions as never,
      );
      const out = await svc.ownerList(VENDOR);
      expect(out.items).toHaveLength(1);
      expect(out.items[0].product).toMatchObject({ id: HELD });
      expect(
        JSON.stringify(prisma.story.findMany.mock.calls[0][0]),
      ).not.toMatch(/platformHolds|vendorOfferId":null/);
    });

    it("the owner's reels board keeps a reel whose products are held, listing them", async () => {
      const d = deps();
      const prisma = {
        vendor: {
          findUnique: jest
            .fn()
            .mockResolvedValue({ storefrontPublished: true, status: 'ACTIVE' }),
        },
        reel: {
          findMany: jest.fn().mockResolvedValue([
            {
              ...reel('r-held', ReelKind.STORE, []),
              products: [
                {
                  vendorOffer: {
                    id: HELD,
                    titleAr: 'محجوب',
                    titleEn: null,
                    status: 'ACTIVE',
                    variants: [],
                  },
                },
                {
                  vendorOffer: {
                    id: PUBLIC_A,
                    titleAr: 'أ',
                    titleEn: null,
                    status: 'ACTIVE',
                    variants: [],
                  },
                },
              ],
            },
          ]),
        },
      };
      const svc = new ReelsService(
        prisma as never,
        d.flags as never,
        d.audit as never,
        d.redis as never,
        d.products as never,
        d.reactions as never,
      );
      const out = await svc.ownerList(VENDOR);
      expect(out.items[0].products.map((p) => p.id)).toEqual([HELD, PUBLIC_A]);
      expect(
        JSON.stringify(prisma.reel.findMany.mock.calls[0][0]),
      ).not.toContain('platformHolds');
    });
  });
});
