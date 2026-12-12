import {
  CATEGORY_SINGULARS,
  CATEGORY_SYNONYMS,
  categoryIntent,
  CategoryNames,
  categoryWords,
} from './category-terms';
import { CATEGORY_WORD_TYPOS, correctCategoryWords } from './query-correction';
import { normalizeSearchText, parseSearchQuery } from './search-text';

const CATEGORIES: CategoryNames[] = [
  { code: 'DRESSES_WOMEN', nameAr: 'فساتين', nameEn: 'Dresses' },
  { code: 'TOPS', nameAr: 'بلايز وتوبات', nameEn: 'Tops & blouses' },
  { code: 'TSHIRTS', nameAr: 'تيشيرتات', nameEn: 'T-shirts' },
  { code: 'SHIRTS', nameAr: 'قمصان', nameEn: 'Shirts' },
  { code: 'TROUSERS', nameAr: 'بناطيل', nameEn: 'Trousers' },
  { code: 'JEANS', nameAr: 'جينز', nameEn: 'Jeans' },
  { code: 'SKIRTS', nameAr: 'تنانير', nameEn: 'Skirts' },
  { code: 'JACKETS', nameAr: 'جكيتات', nameEn: 'Jackets' },
  { code: 'HOODIES', nameAr: 'هوديز', nameEn: 'Hoodies' },
  { code: 'SHOES', nameAr: 'أحذية', nameEn: 'Shoes' },
  { code: 'BAGS', nameAr: 'حقائب', nameEn: 'Bags' },
  { code: 'EYEWEAR', nameAr: 'نظارات', nameEn: 'Eyewear' },
  { code: 'BLOUSES_MEN', nameAr: 'بلايز', nameEn: 'Tops' },
];
const correct = (q: string, known: string[] = []) =>
  correctCategoryWords(q, CATEGORIES, (w) => known.includes(w));
const codes = (q: string) => [
  ...(categoryIntent(parseSearchQuery(q)!, CATEGORIES)?.codes ?? []),
];

describe('misspelled category words', () => {
  it.each([
    ['فسطان', 'فستان'],
    ['فصتان', 'فستان'],
    ['فستن', 'فستان'],
    ['فساطين', 'فساتين'],
    ['كميص', 'قميص'],
    ['بنتلون', 'بنطلون'],
    ['بلوزه', 'بلوزة'],
    ['حزاء', 'حذاء'],
    ['نضارة', 'نظارة'],
    ['شنته', 'شنطة'],
    ['تشيرت', 'تيشيرت'],
    ['jaket', 'jacket'],
  ])('%s -> %s', (typed, right) => {
    expect(correct(typed)).toBe(right);
  });

  it("keeps the other words in the shopper's own spelling", () => {
    expect(correct('فسطان أسود')).toBe('فستان أسود');
    expect(correct('  فسطان   سهرة ')).toBe('فستان سهرة');
  });

  it.each([
    'زبنقل',
    'فستق',
    'بستان',
    'فنجان',
    'طوب',
    'قوت',
    'بلوط',
    'xyzzy',
    'dream',
    'shift',
  ])('never guesses: %s', (word) => {
    expect(correct(word)).toBeNull();
  });

  it('a right word, or one the public products hold as typed, is left alone', () => {
    expect(correct('فستان')).toBeNull();
    expect(correct('تيشرت')).toBeNull();
    expect(correct('فسطان', ['فسطان'])).toBeNull();
  });

  it('every listed typo leads to a real category word and is not one itself', () => {
    const all = categoryWords(
      Object.keys({ ...CATEGORY_SINGULARS, ...CATEGORY_SYNONYMS }).map(
        (code) => ({ code, nameAr: '', nameEn: '' }),
      ),
    );
    for (const [typo, right] of Object.entries(CATEGORY_WORD_TYPOS)) {
      expect(normalizeSearchText(typo)).toBe(typo);
      expect(all.has(typo)).toBe(false);
      // these three are taxonomy names themselves, not in the code's lists
      if (['فساتين', 'jeans', 'نظارات'].includes(right)) continue;
      expect([right, all.has(normalizeSearchText(right))]).toEqual([
        right,
        true,
      ]);
    }
  });
});

describe('category synonyms', () => {
  it('other names of the same category', () => {
    expect(codes('تيشرت')).toEqual(['TSHIRTS']);
    expect(codes('تي شيرت')).toEqual(['TSHIRTS']);
    expect(codes('جنز')).toEqual(['JEANS']);
    expect(codes('شنط')).toEqual(['BAGS']);
    expect(codes('بلايز')).toEqual(['TOPS', 'BLOUSES_MEN']);
  });

  it('with other words', () => {
    const intent = categoryIntent(parseSearchQuery('تيشرت قطني')!, CATEGORIES)!;
    expect([...intent.codes]).toEqual(['TSHIRTS']);
    expect(intent.rest?.tokens).toEqual(['قطني']);
  });

  it('an unknown word is no category', () => {
    expect(codes('زبنقل')).toEqual([]);
  });
});
