import { compositionWords, templateSpecWords } from './public-spec-words';
import {
  matchTier,
  normalizeSearchText,
  parseSearchQuery,
  SearchFields,
} from './search-text';

const fields = (over: Partial<SearchFields> = {}): SearchFields => ({
  names: [],
  brand: '',
  classification: '',
  colors: '',
  specs: '',
  ...over,
});

describe('normalizeSearchText (conservative Arabic normalisation)', () => {
  it('unifies the hamza forms and alef wasla to a bare alef', () => {
    expect(normalizeSearchText('أحمر إسوارة آمنة ٱلقمر')).toBe(
      'احمر اسوارة امنة القمر',
    );
  });

  it('turns alef maksura into yaa but never taa marbuta into haa', () => {
    expect(normalizeSearchText('مستشفى')).toBe('مستشفي');
    expect(normalizeSearchText('عباءة')).toBe('عباءة');
    expect(normalizeSearchText('عباءة')).not.toBe('عباءه');
  });

  it('removes tashkeel and tatweel', () => {
    expect(normalizeSearchText('فُسْتَانٌ')).toBe('فستان');
    expect(normalizeSearchText('فســـتان')).toBe('فستان');
  });

  it('turns Arabic-Indic and Eastern digits into ordinary digits', () => {
    expect(normalizeSearchText('مقاس ٣٨')).toBe('مقاس 38');
    expect(normalizeSearchText('۴۲')).toBe('42');
  });

  it('ignores Latin case and full-width letters, and splits on punctuation', () => {
    expect(normalizeSearchText('T-SHIRT')).toBe('t shirt');
    expect(normalizeSearchText('ＺＡＲＡ')).toBe('zara');
    expect(normalizeSearchText('  فستان، سهرة!!  ')).toBe('فستان سهرة');
  });

  it('returns "" for nothing', () => {
    expect(normalizeSearchText(null)).toBe('');
    expect(normalizeSearchText('---')).toBe('');
  });
});

describe('parseSearchQuery', () => {
  it('refuses a query with fewer than 2 letters or digits', () => {
    expect(parseSearchQuery('ا')).toBeNull();
    expect(parseSearchQuery('!!!')).toBeNull();
    expect(parseSearchQuery('ـــ')).toBeNull();
  });

  it('keeps unique words and drops one-letter words next to longer ones', () => {
    expect(parseSearchQuery('فستان و فستان أحمر')).toEqual({
      text: 'فستان و فستان احمر',
      tokens: ['فستان', 'احمر'],
    });
  });

  it('caps the query length', () => {
    const q = parseSearchQuery('ب'.repeat(300))!;
    expect(q.text.length).toBe(80);
  });
});

describe('matchTier', () => {
  const q = (s: string) => parseSearchQuery(s)!;

  it('ranks the exact name, then the name start, then name words, then the rest', () => {
    const doc = fields({
      names: ['فستان سهرة طويل'],
      brand: 'لمسة',
      classification: 'فساتين نساء',
      colors: 'احمر',
      specs: 'قطن',
    });
    expect(matchTier(q('فستان سهرة طويل'), doc)).toBe(0);
    expect(matchTier(q('فستان سه'), doc)).toBe(1);
    expect(matchTier(q('طويل لمسة'), doc)).toBe(2);
    expect(matchTier(q('فستان أحمر'), doc)).toBe(3);
    expect(matchTier(q('قطن'), doc)).toBe(3);
    expect(matchTier(q('بنطلون'), doc)).toBeNull();
  });

  it('needs every word of the query', () => {
    const doc = fields({ names: ['بلوزة كتان'] });
    expect(matchTier(q('بلوزة صوف'), doc)).toBeNull();
  });
});

describe('public specification words', () => {
  it('words coded specs, keeps free text, skips N/A', () => {
    expect(
      templateSpecWords({
        material: 'شيفون',
        pattern: 'N/A',
        fit: 'LOOSE',
        care: 'HAND_WASH,DRY_CLEAN',
        occasion: 'UNKNOWN_CODE',
      }),
    ).toEqual([
      'شيفون',
      'واسع',
      'Loose',
      'غسيل يدوي',
      'Hand wash',
      'تنظيف جاف',
      'Dry clean',
    ]);
  });

  it('words fibres and keeps an OTHER fibre name', () => {
    expect(
      compositionWords({
        parts: [
          {
            part: 'SHELL',
            fibers: [
              { fiber: 'COTTON', percent: 80 },
              { fiber: 'OTHER', other_ar: 'قنب', percent: 20 },
            ],
          },
        ],
      }),
    ).toEqual(['قطن', 'Cotton', 'قنب']);
    expect(compositionWords(null)).toEqual([]);
  });
});
