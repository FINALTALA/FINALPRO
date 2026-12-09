import { normalizeSearchText, ParsedQuery } from './search-text';

/**
 * The SINGULAR of each taxonomy category's own name (Arabic and English),
 * so that «فستان» means the category «فساتين» the way the plural does.
 * Only the category's own name - no synonyms, no related words, no
 * spelling fixes. The taxonomy's own names (nameAr / nameEn) are used as
 * they are, next to these; a code missing here just has no singular.
 */
export const CATEGORY_SINGULARS: Record<string, readonly string[]> = {
  DRESSES_WOMEN: ['فستان', 'dress'],
  TOPS: ['بلوزة', 'توب', 'top'],
  TSHIRTS: ['تيشيرت', 't-shirt', 'tshirt'],
  SHIRTS: ['قميص', 'shirt'],
  TROUSERS: ['بنطلون', 'بنطال', 'trouser'],
  JEANS: ['جينز'],
  SKIRTS: ['تنورة', 'skirt'],
  SHORTS: ['شورت', 'short'],
  JACKETS: ['جاكيت', 'jacket'],
  COATS: ['معطف', 'coat'],
  BLAZERS: ['بليزر', 'blazer'],
  CARDIGANS: ['cardigan'],
  HOODIES: ['هودي', 'hoodie'],
  SWEATSHIRTS: ['sweatshirt'],
  KNITWEAR: ['كنزة', 'تريكو'],
  TWO_PIECE_SETS: ['طقم من قطعتين', 'طقم قطعتين'],
  JUMPSUITS: ['جمبسوت', 'أوفرول', 'jumpsuit'],
  FORMAL_SUITS: ['بدلة رسمية', 'بدلة', 'suit'],
  SPORTSWEAR: ['ملابس رياضية'],
  SWIMWEAR: ['مايوه', 'ملابس سباحة'],
  SLEEPWEAR: ['ملابس نوم', 'بيجامة'],
  LOUNGEWEAR: ['ملابس منزلية'],
  UNDERWEAR: ['ملابس داخلية'],
  LINGERIE: ['لانجري'],
  MATERNITY: ['ملابس حمل'],
  MODEST_WEAR: ['ملابس محجبات'],
  ABAYAS: ['عباية', 'عباءة', 'abaya'],
  JALABIYAS_KAFTANS: ['جلابية', 'قفطان', 'jalabiya', 'kaftan'],
  HIJABS_SHAWLS: ['حجاب', 'شال', 'hijab', 'shawl'],
  SHOES: ['حذاء', 'shoe'],
  BAGS: ['حقيبة', 'شنطة', 'bag'],
  JEWELLERY: ['مجوهرات'],
  WATCHES: ['ساعة', 'watch'],
  EYEWEAR: ['نظارة'],
  BELTS: ['حزام', 'belt'],
  HATS_CAPS: ['قبعة', 'طاقية', 'hat', 'cap'],
  ACCESSORIES: ['إكسسوار', 'accessory'],
  SOCKS: ['جورب', 'sock'],
  BLOUSES_MEN: ['بلوزة'],
  FORMAL_TROUSERS: ['بنطلون رسمي', 'بنطال رسمي'],
  WALLETS: ['محفظة', 'wallet'],
  GIRLS_DRESSES: ['فستان بنات', 'فستان', 'dress'],
  LEGGINGS: ['ليغينغ', 'legging'],
  MULTI_PIECE_SETS: ['طقم'],
  NEWBORN: ['ملابس مواليد'],
  DUNGAREES: ['سالوبيت'],
  BABY_BODYSUITS: ['بودي'],
  OCCASION_WEAR: ['ملابس مناسبات'],
  HAIR_ACCESSORIES: ['إكسسوار شعر'],
};

export interface CategoryNames {
  code: string;
  nameAr: string;
  nameEn: string;
}

/** Every normalised name of a category: its taxonomy names and their singulars. */
export function categoryTerms(c: CategoryNames): string[] {
  return [
    ...new Set(
      [c.nameAr, c.nameEn, ...(CATEGORY_SINGULARS[c.code] ?? [])]
        .map((t) => normalizeSearchText(t))
        .filter(Boolean),
    ),
  ];
}

export interface CategoryIntent {
  /** The categories the query names (the longest name wins). */
  codes: Set<string>;
  /** The query's other words (empty when it is only the category name). */
  rest: ParsedQuery | null;
}

/**
 * A STRONG category match: the whole query is a category's name, or the
 * name stands at its start or end as whole words («فستان سهرة», «summer
 * dress»). Several categories when they share the name («فستان»: women's
 * and girls' dresses); the longest name wins («فستان بنات»: only girls').
 * A name found in the middle of the query, or a part of a word, is not an
 * intent - the text match alone ranks those.
 */
export function categoryIntent(
  q: ParsedQuery,
  categories: CategoryNames[],
): CategoryIntent | null {
  let best = 0;
  let codes = new Set<string>();
  let restText = '';
  for (const c of categories) {
    for (const term of categoryTerms(c)) {
      let rest: string | null = null;
      if (q.text === term) rest = '';
      else if (q.text.startsWith(`${term} `))
        rest = q.text.slice(term.length + 1);
      else if (q.text.endsWith(` ${term}`))
        rest = q.text.slice(0, q.text.length - term.length - 1);
      if (rest === null || term.length < best) continue;
      if (term.length > best) {
        best = term.length;
        codes = new Set();
        restText = rest.trim();
      } else if (rest.trim() !== restText) {
        continue; // same length, another part of the query: keep the first
      }
      codes.add(c.code);
    }
  }
  if (codes.size === 0) return null;
  const words = restText.split(' ').filter((w) => w.length > 1);
  return {
    codes,
    rest: words.length ? { text: restText, tokens: words } : null,
  };
}
