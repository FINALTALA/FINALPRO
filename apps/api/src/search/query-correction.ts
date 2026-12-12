import { CategoryNames, categoryWords } from './category-terms';
import { normalizeSearchText } from './search-text';

/**
 * «البحث الذكي - الجولة الأولى»: a conservative correction of a MISSPELLED
 * CATEGORY WORD («فسطان» -> «فستان»). Not a fuzzy search:
 *  - only towards a word of the categories' own names, singulars and
 *    synonyms (category-terms.ts), never towards a product, brand or store;
 *  - only two ways: letters that sound alike in Arabic (ط/ت, ص/س, ض/د,
 *    ظ/ذ/ز, ق/ك, ث/س, ة/ه), or the short list of slips below. No edit
 *    distance, no "closest word";
 *  - two possible words = no correction;
 *  - never a word the public products already hold as typed (`known`).
 * Anything else stays exactly as the shopper typed it.
 */

/** Slips (a missing, extra or swapped letter) of category words: normalised typo -> the word. */
export const CATEGORY_WORD_TYPOS: Readonly<Record<string, string>> = {
  فستن: 'فستان',
  فتسان: 'فستان',
  فساتن: 'فساتين',
  فستاين: 'فساتين',
  بلوزا: 'بلوزة',
  تشيرت: 'تيشيرت',
  تيشريت: 'تيشيرت',
  بنطلن: 'بنطلون',
  بنظلون: 'بنطلون',
  بنطلوون: 'بنطلون',
  تنورا: 'تنورة',
  نضارة: 'نظارة',
  نضارات: 'نظارات',
  محفضة: 'محفظة',
  dres: 'dress',
  drees: 'dress',
  tshrit: 'tshirt',
  shrit: 'shirt',
  skrit: 'skirt',
  jeens: 'jeans',
  jaket: 'jacket',
  jackt: 'jacket',
  hodie: 'hoodie',
  blouze: 'blouse',
};

const TYPOS = new Map(Object.entries(CATEGORY_WORD_TYPOS));

/** Shorter words are never corrected by sound («توب» / «طوب» are two words). */
const MIN_SOUND_CHARS = 4;

const SOUND: Record<string, string> = {
  ط: 'ت',
  ص: 'س',
  ث: 'س',
  ض: 'د',
  ظ: 'ز',
  ذ: 'ز',
  ق: 'ك',
  ة: 'ه',
};

function soundKey(word: string): string {
  return word.replace(/[طصثضظذقة]/g, (ch) => SOUND[ch]);
}

const ARABIC = /^[ء-ي]+$/;

/** The category word meant by `word`, or null: not a typo, unknown, or two candidates. */
function correctWord(word: string, words: Map<string, string>): string | null {
  if (words.has(word)) return null;
  const right = TYPOS.get(word);
  if (right !== undefined) {
    return words.get(normalizeSearchText(right)) ?? null;
  }
  if (word.length < MIN_SOUND_CHARS || !ARABIC.test(word)) return null;
  const key = soundKey(word);
  const found = [...words].filter(([w]) => soundKey(w) === key);
  return found.length === 1 ? found[0][1] : null;
}

/**
 * The query with its misspelled category words corrected, as text to show
 * and search («فسطان أسود» -> «فستان أسود»; the other words keep the
 * shopper's own spelling), or null when nothing is corrected.
 * `known` tells whether a word, as typed, is in the public products' text.
 */
export function correctCategoryWords(
  raw: string,
  categories: CategoryNames[],
  known: (word: string) => boolean,
): string | null {
  const words = categoryWords(categories);
  let changed = false;
  const out = raw
    .split(/\s+/)
    .filter(Boolean)
    .map((piece) => {
      const word = normalizeSearchText(piece);
      if (!word || word.includes(' ') || known(word)) return piece;
      const right = correctWord(word, words);
      if (right === null) return piece;
      changed = true;
      return right;
    });
  return changed ? out.join(' ') : null;
}
