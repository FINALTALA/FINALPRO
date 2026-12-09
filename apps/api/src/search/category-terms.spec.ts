import { categoryIntent, categoryTerms } from './category-terms';
import { parseSearchQuery } from './search-text';

const CATEGORIES = [
  { code: 'DRESSES_WOMEN', nameAr: 'فساتين', nameEn: 'Dresses' },
  { code: 'GIRLS_DRESSES', nameAr: 'فساتين بنات', nameEn: "Girls' dresses" },
  { code: 'BELTS', nameAr: 'أحزمة', nameEn: 'Belts' },
];
const intent = (q: string) => categoryIntent(parseSearchQuery(q)!, CATEGORIES);

describe('category intent', () => {
  it('knows a category by its own names and their singular', () => {
    expect(categoryTerms(CATEGORIES[0])).toEqual(
      expect.arrayContaining(['فساتين', 'dresses', 'فستان', 'dress']),
    );
  });

  it('the whole query: every category of that name', () => {
    expect([...intent('فستان')!.codes].sort()).toEqual([
      'DRESSES_WOMEN',
      'GIRLS_DRESSES',
    ]);
    expect(intent('فستان')!.rest).toBeNull();
    expect([...intent('احزمة')!.codes]).toEqual(['BELTS']);
  });

  it('the longest name wins', () => {
    expect([...intent('فساتين بنات')!.codes]).toEqual(['GIRLS_DRESSES']);
  });

  it('a name at the start or end, with the other words kept', () => {
    expect(intent('فستان سهرة')!.rest?.tokens).toEqual(['سهرة']);
    expect(intent('summer dress')!.rest?.tokens).toEqual(['summer']);
  });

  it('never a part of a word or a name in the middle', () => {
    expect(intent('فستانين')).toBeNull();
    expect(intent('طويل فستان سهرة')).toBeNull();
    expect(intent('بلوزة')).toBeNull();
  });
});
