/**
 * VIA Public Identifiers V1: reading a code a person typed or pasted.
 *
 *   VIA-XXXX-XXXX    VIA ID          one product in one store
 *   VIA-V-XXXX-XXXX  VIA Variant ID  one colour x size version of it
 *
 * The DATABASE generates the codes and holds the format rule (migration
 * 20261227120000_via_public_identifiers); this file only recognises one, so
 * the alphabet and the check character below must stay equal to that SQL.
 */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTWXYZ';
const BODY = /^[0-9A-HJKMNP-TW-Z]{8}$/;

export interface ViaCode {
  kind: 'product' | 'variant';
  /** The stored form, hyphens included. */
  code: string;
}

/** The check character of a code's first seven characters. */
export function viaCheckCharacter(seven: string): string {
  let total = 0;
  for (let i = 0; i < 7; i += 1) {
    total += (i + 1) * ALPHABET.indexOf(seven[i]);
  }
  return ALPHABET[total % ALPHABET.length];
}

/**
 * The code in `raw`, or null when it is not one (then it is ordinary text).
 * Letter case, hyphens and spaces do not matter. The characters a code never
 * uses because they are misread (O, I, L) are read as 0 and 1; after that a
 * wrong character fails the check character.
 */
export function parseViaCode(raw: string): ViaCode | null {
  const compact = raw
    .normalize('NFKC')
    .replace(/[\s\p{Pd}\p{Cf}−]/gu, '')
    .toUpperCase();
  // «V» is not in the alphabet, so the two forms never overlap.
  const variant = compact.startsWith('VIAV');
  const prefix = variant ? 'VIAV' : 'VIA';
  if (!compact.startsWith(prefix)) return null;
  const body = compact
    .slice(prefix.length)
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1');
  if (!BODY.test(body) || viaCheckCharacter(body.slice(0, 7)) !== body[7]) {
    return null;
  }
  return {
    kind: variant ? 'variant' : 'product',
    code: `VIA-${variant ? 'V-' : ''}${body.slice(0, 4)}-${body.slice(4)}`,
  };
}
