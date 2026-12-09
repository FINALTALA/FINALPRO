import { CLOSED_SPEC_VALUES } from '../offers/catalog/clothing-category-templates';

/**
 * «تجربة البحث النصي»: the words the product page shows for the
 * specifications stored as codes - so the search finds a product by the
 * same words the shopper reads on it («قطن», «سهرة», «واسع»). They mirror
 * the web's own labels (apps/web/src/lib/composition.ts «wz.fiber.*» and
 * apps/web/src/lib/specCodes.ts CODED_SPECS); a code without a word here
 * is simply not searchable, never shown or guessed.
 */
export const FIBER_WORDS: Record<string, [string, string]> = {
  COTTON: ['قطن', 'Cotton'],
  POLYESTER: ['بوليستر', 'Polyester'],
  ELASTANE: ['إيلاستين', 'Elastane'],
  VISCOSE: ['فسكوز', 'Viscose'],
  LYOCELL: ['ليوسيل', 'Lyocell'],
  MODAL: ['مودال', 'Modal'],
  LINEN: ['كتان', 'Linen'],
  WOOL: ['صوف', 'Wool'],
  SILK: ['حرير', 'Silk'],
  POLYAMIDE: ['بولي أميد', 'Polyamide'],
  ACRYLIC: ['أكريليك', 'Acrylic'],
  CASHMERE: ['كشمير', 'Cashmere'],
  LEATHER: ['جلد طبيعي', 'Leather'],
  FAUX_LEATHER: ['جلد صناعي', 'Faux leather'],
};

export const CODED_SPEC_WORDS: Record<
  string,
  Record<string, [string, string]>
> = {
  fit: {
    SLIM: ['ضيّق', 'Slim'],
    REGULAR: ['عادي', 'Regular'],
    LOOSE: ['واسع', 'Loose'],
    OVERSIZED: ['أوفرسايز', 'Oversized'],
  },
  stretch: {
    NONE: ['بلا مطاطية', 'No stretch'],
    SLIGHT: ['مطاطية قليلة', 'Slight stretch'],
    HIGH: ['مطاطية عالية', 'High stretch'],
  },
  occasion: {
    CASUAL: ['يومي', 'Everyday'],
    EVENING: ['سهرة', 'Evening'],
    WORK: ['عمل', 'Work'],
    SPORT: ['رياضة', 'Sport'],
    HOME: ['منزلي', 'Home'],
    FORMAL: ['رسمي', 'Formal'],
    EID: ['مناسبات وأعياد', 'Eid and occasions'],
  },
  care: {
    HAND_WASH: ['غسيل يدوي', 'Hand wash'],
    MACHINE_WASH: ['غسيل آلي', 'Machine wash'],
    DRY_CLEAN: ['تنظيف جاف', 'Dry clean'],
    NO_BLEACH: ['بدون مبيّض', 'No bleach'],
    NO_TUMBLE_DRY: ['بدون مجفف', 'No tumble dry'],
    IRON_LOW: ['كي بحرارة منخفضة', 'Iron on low'],
  },
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * The public words of a product's template specifications: a coded value
 * (fit, stretch, occasion, care - care holds several codes) in its Arabic
 * and English words; a free-text value (material, pattern, length...) as
 * the seller typed it; "N/A" and empty values skipped.
 */
export function templateSpecWords(raw: unknown): string[] {
  if (!isRecord(raw)) return [];
  const words: string[] = [];
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== 'string') continue;
    const text = value.trim();
    if (!text || text.toUpperCase() === 'N/A') continue;
    if (key in CLOSED_SPEC_VALUES) {
      const labels = CODED_SPEC_WORDS[key] ?? {};
      for (const code of text.split(',').map((c) => c.trim())) {
        const pair = labels[code];
        if (pair) words.push(...pair);
        // An older product may hold the Arabic word itself (shown as it is).
        else if (!/^[A-Z_]+$/.test(code)) words.push(code);
      }
      continue;
    }
    words.push(text);
  }
  return words;
}

/** The fabric words of a product's composition (fibres, and an OTHER fibre's own name). */
export function compositionWords(raw: unknown): string[] {
  if (!isRecord(raw) || !Array.isArray(raw.parts)) return [];
  const words: string[] = [];
  for (const part of raw.parts) {
    if (!isRecord(part) || !Array.isArray(part.fibers)) continue;
    for (const fiber of part.fibers) {
      if (!isRecord(fiber) || typeof fiber.fiber !== 'string') continue;
      if (fiber.fiber === 'OTHER') {
        for (const name of [fiber.other_ar, fiber.other_en]) {
          if (typeof name === 'string' && name.trim()) words.push(name.trim());
        }
        continue;
      }
      const pair = FIBER_WORDS[fiber.fiber];
      if (pair) words.push(...pair);
    }
  }
  return words;
}
