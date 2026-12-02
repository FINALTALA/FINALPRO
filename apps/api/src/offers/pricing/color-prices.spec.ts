import { BadRequestException } from '@nestjs/common';
import {
  colorPrice,
  draftProblems,
  DraftPayload,
  productPrices,
} from '../../offer-drafts/draft-payload';
import { groupChanged } from '../../offer-drafts/edit-rules';
import { resolveUnifiedPrice, withBasePrice } from './unified-price.util';

// Colour prices (2026-11-28): a default price, an optional price per colour
// (inherited by all its sizes), and the product's ONE discount on each.

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    if (e instanceof BadRequestException) {
      return (e.getResponse() as { code: string }).code;
    }
    throw e;
  }
  return undefined;
}

const jacket = (extra: Partial<DraftPayload> = {}): DraftPayload => ({
  price: 100,
  colors: [
    { key: 'BLACK', family: 'BLACK', name_ar: 'أسود', images: [] },
    { key: 'BEIGE', family: 'BEIGE', name_ar: 'بيج', images: [] },
    { key: 'WHITE', family: 'WHITE', name_ar: 'أبيض', images: [] },
  ],
  ...extra,
});

describe('colour prices', () => {
  it('every colour inherits the default until it has its own price', () => {
    const p = jacket();
    expect(['BLACK', 'BEIGE', 'WHITE'].map((k) => colorPrice(p, k))).toEqual([
      100, 100, 100,
    ]);
    expect(productPrices(p)).toEqual([100]);
  });

  it('a colour price applies to that colour only; the others keep the default', () => {
    const p = jacket({ color_prices: { BEIGE: 110 } });
    expect(['BLACK', 'BEIGE', 'WHITE'].map((k) => colorPrice(p, k))).toEqual([
      100, 110, 100,
    ]);
    expect(productPrices(p)).toEqual([100, 110]);
  });

  it('changing the default never overwrites a colour price', () => {
    const p = jacket({ price: 120, color_prices: { BEIGE: 110 } });
    expect(['BLACK', 'BEIGE', 'WHITE'].map((k) => colorPrice(p, k))).toEqual([
      120, 110, 120,
    ]);
  });

  it('removing the colour price returns the colour to the default', () => {
    const p = jacket({ color_prices: {} });
    expect(colorPrice(p, 'BEIGE')).toBe(100);
  });

  it('withBasePrice keeps the one discount on another price, by the same rules', () => {
    const sale = resolveUnifiedPrice({ base_price: 100, sale_price: 90 });
    expect(withBasePrice(sale, 110)).toMatchObject({
      basePrice: 110,
      salePrice: 90,
    });
    // a sale price must stay below every colour's price
    expect(codeOf(() => withBasePrice(sale, 85))).toBe('INVALID_SALE_PRICE');
    const pct = resolveUnifiedPrice({
      base_price: 100,
      discount_percent: 10,
      discount_start_at: '2026-12-01T00:00:00.000Z',
      discount_end_at: '2026-12-31T00:00:00.000Z',
    });
    expect(withBasePrice(pct, 110)).toMatchObject({
      basePrice: 110,
      discountPercent: 10,
    });
  });

  it('the publish check names a sale price that is not below EVERY colour price', () => {
    const codes = (p: DraftPayload) =>
      draftProblems(p)
        .filter((x) => x.code.startsWith('DISCOUNT'))
        .map((x) => x.code);
    // 95 is below both prices (100, 110); 105 is below beige's 110 but not below the default 100
    expect(
      codes(
        jacket({
          color_prices: { BEIGE: 110 },
          discount: { mode: 'sale', sale_price: 95 },
        }),
      ),
    ).toEqual([]);
    expect(
      codes(
        jacket({
          color_prices: { BEIGE: 110 },
          discount: { mode: 'sale', sale_price: 105 },
        }),
      ),
    ).toEqual(['DISCOUNT:INVALID_SALE_PRICE']);
    // a cheaper colour lowers the ceiling too
    expect(
      codes(
        jacket({
          color_prices: { BEIGE: 80 },
          discount: { mode: 'sale', sale_price: 90 },
        }),
      ),
    ).toEqual(['DISCOUNT:INVALID_SALE_PRICE']);
  });

  it('a colour-price-only change is a change of the edit group «price»', () => {
    expect(
      groupChanged(jacket(), jacket({ color_prices: { BEIGE: 110 } }), 'price'),
    ).toBe(true);
    expect(
      groupChanged(
        jacket({ color_prices: { BEIGE: 110 } }),
        jacket({ color_prices: { BEIGE: 110 } }),
        'price',
      ),
    ).toBe(false);
    // no colour prices and an empty map are the same
    expect(groupChanged(jacket(), jacket({ color_prices: {} }), 'price')).toBe(
      false,
    );
  });
});
