import { productTaxonomyWhere } from './discovery-filters';
import { TaxonomyFilterCodes } from '../taxonomy/taxonomy.service';

// Phase 2: the product-type and kids-gender conditions on one offer.

const base = (extra: Partial<TaxonomyFilterCodes>): TaxonomyFilterCodes => ({
  audiences: new Set(),
  categories: new Set(),
  seasons: new Set(),
  colors: new Set(),
  sizes: new Set(),
  ...extra,
});

describe('productTaxonomyWhere', () => {
  it('no Phase 2 filter: no condition', () => {
    expect(productTaxonomyWhere(base({}))).toEqual([]);
  });

  it('a type: the offer’s own type, or a legacy category that IS that type', () => {
    const [w] = productTaxonomyWhere(
      base({
        types: new Set(['DRESS']),
        legacyOfTypes: new Set(['DRESSES_WOMEN', 'GIRLS_DRESSES']),
      }),
    );
    expect(w).toEqual({
      OR: [
        { productTypeCode: { in: ['DRESS'] } },
        {
          productTypeCode: null,
          categories: {
            some: { categoryCode: { in: ['DRESSES_WOMEN', 'GIRLS_DRESSES'] } },
          },
        },
      ],
    });
  });

  it('girls: girls + unisex, and a kids product without a gender', () => {
    const [w] = productTaxonomyWhere(
      base({
        kidsGenders: new Set(['GIRLS']),
        girlsLegacy: new Set(['GIRLS_DRESSES']),
      }),
    );
    expect(w).toEqual({
      OR: [{ kidsGender: { in: ['UNISEX', 'GIRLS'] } }, { kidsGender: null }],
    });
  });

  it('boys: boys + unisex - never girls, nor a legacy girls-only product', () => {
    const [w] = productTaxonomyWhere(
      base({
        kidsGenders: new Set(['BOYS']),
        girlsLegacy: new Set(['GIRLS_DRESSES']),
      }),
    );
    expect(w).toEqual({
      OR: [
        { kidsGender: { in: ['UNISEX', 'BOYS'] } },
        {
          kidsGender: null,
          NOT: {
            categories: {
              some: { categoryCode: { in: ['GIRLS_DRESSES'] } },
            },
          },
        },
      ],
    });
    expect(JSON.stringify(w)).not.toContain('"GIRLS"');
  });

  it('unisex alone: unisex only (+ a genderless product that is not girls-only)', () => {
    const [w] = productTaxonomyWhere(
      base({
        kidsGenders: new Set(['UNISEX']),
        girlsLegacy: new Set(['GIRLS_DRESSES']),
      }),
    );
    expect((w.OR as unknown[])[0]).toEqual({
      kidsGender: { in: ['UNISEX'] },
    });
  });
});
