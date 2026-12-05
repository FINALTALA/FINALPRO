import { gs1CheckDigit } from '../common/barcode.util';
import { MatchingService } from './matching.service';

const withCheck = (body: string) => `${body}${gs1CheckDigit(body)}`;

describe('MatchingService', () => {
  let prisma: {
    canonicalProductVariant: {
      findUnique: jest.Mock;
      findMany: jest.Mock;
    };
    $queryRaw: jest.Mock;
  };
  let service: MatchingService;

  beforeEach(() => {
    prisma = {
      canonicalProductVariant: {
        findUnique: jest.fn(),
        findMany: jest.fn(),
      },
      $queryRaw: jest.fn(),
    };
    service = new MatchingService(prisma as never);
  });

  describe('GTIN/EAN/UPC/ISBN (globally unique lookup)', () => {
    const gtin = withCheck('019425300000');

    it('proposes when exactly one live canonical variant has this valid gtin (BR-001)', async () => {
      prisma.canonicalProductVariant.findMany.mockResolvedValue([
        { id: 'variant-1', canonicalProductId: 'product-1' },
      ]);

      const result = await service.findExactMatch('GTIN', gtin);

      expect(result).toEqual({
        canonicalVariantId: 'variant-1',
        canonicalProductId: 'product-1',
      });
      expect(prisma.canonicalProductVariant.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            gtin: { in: expect.arrayContaining([gtin]) },
            mergedIntoVariantId: null,
          }),
        }),
      );
    });

    it('leaves it unmatched when no canonical variant has this gtin (FR-MATCH-009)', async () => {
      prisma.canonicalProductVariant.findMany.mockResolvedValue([]);

      const result = await service.findExactMatch('EAN', gtin);

      expect(result).toEqual({
        canonicalVariantId: null,
        canonicalProductId: null,
      });
    });

    it('batch 2: a wrong check digit or a store (restricted-circulation) code is never looked up', async () => {
      const wrong = `${gtin.slice(0, 12)}${(Number(gtin[12]) + 1) % 10}`;
      for (const value of [wrong, 'no-such-code', withCheck('290000000001')]) {
        const result = await service.findExactMatch('EAN', value);
        expect(result).toEqual({
          canonicalVariantId: null,
          canonicalProductId: null,
        });
      }
      expect(prisma.canonicalProductVariant.findMany).not.toHaveBeenCalled();
    });
  });

  describe('MPN (batch 2: only inside the offer brand)', () => {
    it('proposes when exactly one variant of the brand has this mpn', async () => {
      prisma.$queryRaw.mockResolvedValue([
        { id: 'variant-1', canonical_product_id: 'product-1', mpn: 'MPN123' },
      ]);

      const result = await service.findExactMatch(
        'MPN',
        'MPN-123',
        undefined,
        'brand-1',
      );

      expect(result).toEqual({
        canonicalVariantId: 'variant-1',
        canonicalProductId: 'product-1',
      });
    });

    it('never proposes an MPN without a brand', async () => {
      const result = await service.findExactMatch('MPN', 'MPN-123');
      expect(result).toEqual({
        canonicalVariantId: null,
        canonicalProductId: null,
      });
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
    });

    it('leaves it unmatched (not arbitrarily linked) when the mpn is ambiguous inside the brand', async () => {
      prisma.$queryRaw.mockResolvedValue([
        { id: 'variant-1', canonical_product_id: 'product-1', mpn: 'AMB' },
        { id: 'variant-2', canonical_product_id: 'product-2', mpn: 'AMB' },
      ]);

      const result = await service.findExactMatch(
        'MPN',
        'AMB',
        undefined,
        'brand-1',
      );

      expect(result).toEqual({
        canonicalVariantId: null,
        canonicalProductId: null,
      });
    });

    it('leaves it unmatched when no variant of the brand has this mpn', async () => {
      prisma.$queryRaw.mockResolvedValue([]);

      const result = await service.findExactMatch(
        'MPN',
        'NO-SUCH-MPN',
        undefined,
        'brand-1',
      );

      expect(result).toEqual({
        canonicalVariantId: null,
        canonicalProductId: null,
      });
    });
  });
});
