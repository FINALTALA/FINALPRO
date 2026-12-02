// Phase 3 (2026-11-29): the ONE place the size systems are defined, and how
// a size typed by a person (the Excel import) becomes a size code. The
// wizard picks codes from the list; the import resolves typed text here -
// so the same input gives the same codes either way. A number is ALWAYS
// read in the declared system: "38" is EU_38 in EU clothing and SHOE_EU_38
// in EU shoe sizes, never a guess between them.

export const SIZE_SYSTEMS = [
  'LETTER',
  'EU',
  'KIDS_AGE',
  'ONE_SIZE',
  'SHOE_EU',
] as const;
export type SizeSystem = (typeof SIZE_SYSTEMS)[number];

/** The system a size code belongs to (by its stable code, never its label). */
export function sizeSystemOf(code: string): SizeSystem {
  if (code === 'ONE_SIZE') return 'ONE_SIZE';
  if (code.startsWith('SHOE_EU_')) return 'SHOE_EU';
  if (code.startsWith('EU_')) return 'EU';
  if (code.startsWith('AGE_')) return 'KIDS_AGE';
  return 'LETTER';
}

export type SizeKind = 'APPAREL' | 'FOOTWEAR';

/**
 * The systems a product type takes for an audience: footwear - EU shoe
 * sizes (+ one size where the type allows it, e.g. slippers), for adults
 * and children alike; apparel - letters, EU clothing or one size for
 * adults, age sizes or one size for children (unchanged).
 */
export function allowedSizeSystems(
  kind: SizeKind,
  allowsOneSize: boolean,
  audience: string | null | undefined,
): SizeSystem[] {
  if (kind === 'FOOTWEAR')
    return allowsOneSize ? ['SHOE_EU', 'ONE_SIZE'] : ['SHOE_EU'];
  return audience === 'KIDS'
    ? ['KIDS_AGE', 'ONE_SIZE']
    : ['LETTER', 'EU', 'ONE_SIZE'];
}

const ARABIC_DIGITS = '٠١٢٣٤٥٦٧٨٩';
const PERSIAN_DIGITS = '۰۱۲۳۴۵۶۷۸۹';

/**
 * A typed size as a comparable key: Western digits (Arabic-Indic and
 * Persian too), "." for a decimal comma or the Arabic decimal mark, ".5"
 * for "½", one kind of dash, no spaces, upper case, and no "EU" / «مقاس» /
 * «مقاس أوروبي» in front.
 */
export function sizeInputKey(raw: string): string {
  // ½ first: NFKC would turn it into 1⁄2
  let s = raw.replace(/\s*½/g, '.5').normalize('NFKC');
  s = s.replace(/[٠-٩]/g, (d) => String(ARABIC_DIGITS.indexOf(d)));
  s = s.replace(/[۰-۹]/g, (d) => String(PERSIAN_DIGITS.indexOf(d)));
  // "37 1/2" (with the space: "41/2" is not 4½)
  s = s.replace(/(\d)\s+1[/⁄]2$/, '$1.5');
  s = s.replace(/[٫,]/g, '.').replace(/[–—−]/g, '-');
  s = s.toUpperCase().replace(/\s+/g, '');
  // a prefix only in front of a number ("مقاس واحد" stays one size)
  s = s.replace(
    /^(SIZE|EUR|EU|مقاسأوروبي|مقاس|اوروبي|أوروبي)[:.-]?(?=\d)/u,
    '',
  );
  // "38.0" is 38; "37.50" is 37.5
  if (/^\d+(\.\d+)?$/.test(s)) s = String(Number(s));
  return s;
}

const ONE_SIZE_WORDS = new Set(
  [
    'ONESIZE',
    'ONE-SIZE',
    'OS',
    'FREESIZE',
    'FREE',
    'مقاسواحد',
    'فريسايز',
    'مقاسحر',
  ].map((w) => w.toUpperCase()),
);

/** Letter sizes by their usual spellings: XXL and 2XL are the same size. */
const LETTER_ALIASES: Record<string, string> = {
  XXL: 'XXL',
  '2XL': 'XXL',
  XXXL: 'XXXL',
  '3XL': 'XXXL',
  XXXXL: 'XXXXL',
  '4XL': 'XXXXL',
};

/** "2-3Y", "2-3YEARS", "0-3M", "0-3MONTHS" (Arabic labels match as they are). */
function ageCode(key: string): string | null {
  const m =
    /^(\d+)-(\d+)(Y|YEARS?|YRS?|سنة|سنوات|M|MONTHS?|MOS?|شهر|أشهر|اشهر|شهرًا|شهرا)$/u.exec(
      key,
    );
  if (!m) return null;
  const months = /^(M|MONTHS?|MOS?|شهر|أشهر|اشهر|شهرًا|شهرا)$/u.test(m[3]);
  return `AGE_${m[1]}_${m[2]}${months ? 'M' : 'Y'}`;
}

/**
 * The size code a typed size is, IN the declared system (null: not a size
 * of that system). `sizes` is the taxonomy's list (code + label).
 */
export function resolveSize(
  system: SizeSystem,
  raw: string,
  sizes: readonly { code: string; label: string }[],
): string | null {
  const key = sizeInputKey(raw);
  if (!key) return null;
  const inSystem = sizes.filter((s) => sizeSystemOf(s.code) === system);
  const exists = (code: string) => inSystem.some((s) => s.code === code);
  // the code itself, or the label as stored
  const direct = inSystem.find(
    (s) => s.code.toUpperCase() === key || sizeInputKey(s.label) === key,
  );
  if (direct) return direct.code;
  switch (system) {
    case 'ONE_SIZE':
      return ONE_SIZE_WORDS.has(key) && exists('ONE_SIZE') ? 'ONE_SIZE' : null;
    case 'LETTER': {
      const code = LETTER_ALIASES[key];
      return code && exists(code) ? code : null;
    }
    case 'EU':
    case 'SHOE_EU': {
      if (!/^\d+(\.5)?$/.test(key)) return null;
      const [whole, half] = key.split('.');
      const code =
        system === 'EU' ? `EU_${whole}` : `SHOE_EU_${whole}${half ? '_5' : ''}`;
      return (system === 'EU' && half) || !exists(code) ? null : code;
    }
    case 'KIDS_AGE': {
      const code = ageCode(key);
      return code && exists(code) ? code : null;
    }
  }
}

/**
 * Phase 3: whether a product's size system fits its product type.
 * - SHOE_EU only on footwear (refused elsewhere);
 * - footwear in EU shoe sizes, or one size where the type allows it;
 * - a product already published in EU clothing sizes for footwear (sold
 *   before Phase 3) is never refused or converted here: an edit of it gets
 *   the LEGACY_SHOE_SIZES hint, and it is converted only on the merchant's
 *   explicit confirmation.
 * Apparel keeps its existing rules (not checked here).
 */
export function sizeSystemFit(
  type: { sizeKind: SizeKind; allowsOneSize: boolean } | null | undefined,
  audience: string | null | undefined,
  system: SizeSystem | null | undefined,
  isEditOfPublished: boolean,
): { problem: string | null; hint: string | null } {
  if (!type || !system) return { problem: null, hint: null };
  if (type.sizeKind !== 'FOOTWEAR')
    return {
      problem: system === 'SHOE_EU' ? 'SIZE_SYSTEM_NOT_ALLOWED' : null,
      hint: null,
    };
  if (
    allowedSizeSystems(type.sizeKind, type.allowsOneSize, audience).includes(
      system,
    )
  )
    return { problem: null, hint: null };
  if (isEditOfPublished)
    return {
      problem: null,
      hint: system === 'EU' ? 'LEGACY_SHOE_SIZES' : null,
    };
  return {
    problem: 'SIZE_SYSTEM_NOT_ALLOWED',
    hint: system === 'EU' ? 'LEGACY_SHOE_SIZES' : null,
  };
}
