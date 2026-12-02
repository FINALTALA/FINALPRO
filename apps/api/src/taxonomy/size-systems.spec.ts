import {
  allowedSizeSystems,
  resolveSize,
  sizeInputKey,
  sizeSystemFit,
  sizeSystemOf,
} from './size-systems';

// Phase 3: the shared size rules (wizard, publish, edit, Excel import).
const SIZES = [
  { code: 'S', label: 'S' },
  { code: 'XXL', label: 'XXL' },
  { code: 'XXXL', label: 'XXXL' },
  { code: 'EU_32', label: '32' },
  { code: 'EU_38', label: '38' },
  { code: 'EU_60', label: '60' },
  { code: 'AGE_2_3Y', label: '2-3Y' },
  { code: 'AGE_0_3M', label: '0-3M' },
  { code: 'ONE_SIZE', label: 'One size' },
  { code: 'SHOE_EU_16', label: '16' },
  { code: 'SHOE_EU_37_5', label: '37.5' },
  { code: 'SHOE_EU_38', label: '38' },
  { code: 'SHOE_EU_48', label: '48' },
];

describe('size systems', () => {
  it('knows the system of every code', () => {
    expect(sizeSystemOf('SHOE_EU_37_5')).toBe('SHOE_EU');
    expect(sizeSystemOf('EU_38')).toBe('EU');
    expect(sizeSystemOf('AGE_2_3Y')).toBe('KIDS_AGE');
    expect(sizeSystemOf('ONE_SIZE')).toBe('ONE_SIZE');
    expect(sizeSystemOf('XXL')).toBe('LETTER');
  });

  it('normalises typed sizes', () => {
    expect(sizeInputKey('٣٧٫٥')).toBe('37.5');
    expect(sizeInputKey('37,5')).toBe('37.5');
    expect(sizeInputKey('37½')).toBe('37.5');
    expect(sizeInputKey('37 1/2')).toBe('37.5');
    expect(sizeInputKey('EU 38')).toBe('38');
    expect(sizeInputKey('مقاس ٣٨')).toBe('38');
    expect(sizeInputKey('38.0')).toBe('38');
    expect(sizeInputKey(' xxl ')).toBe('XXL');
  });

  it('reads a number in the declared system only', () => {
    expect(resolveSize('SHOE_EU', '38', SIZES)).toBe('SHOE_EU_38');
    expect(resolveSize('EU', '38', SIZES)).toBe('EU_38');
    expect(resolveSize('SHOE_EU', '37,5', SIZES)).toBe('SHOE_EU_37_5');
    expect(resolveSize('SHOE_EU', '٣٧½', SIZES)).toBe('SHOE_EU_37_5');
    expect(resolveSize('SHOE_EU', 'EU 48', SIZES)).toBe('SHOE_EU_48');
    expect(resolveSize('EU', '37.5', SIZES)).toBeNull(); // no half clothing sizes
    expect(resolveSize('SHOE_EU', '49', SIZES)).toBeNull();
    expect(resolveSize('EU', '60', SIZES)).toBe('EU_60');
  });

  it('accepts the usual aliases', () => {
    expect(resolveSize('LETTER', '2XL', SIZES)).toBe('XXL');
    expect(resolveSize('LETTER', '3xl', SIZES)).toBe('XXXL');
    expect(resolveSize('ONE_SIZE', 'One size', SIZES)).toBe('ONE_SIZE');
    expect(resolveSize('ONE_SIZE', 'مقاس واحد', SIZES)).toBe('ONE_SIZE');
    expect(resolveSize('ONE_SIZE', 'free size', SIZES)).toBe('ONE_SIZE');
    expect(resolveSize('KIDS_AGE', '2-3 years', SIZES)).toBe('AGE_2_3Y');
    expect(resolveSize('KIDS_AGE', '0-3 months', SIZES)).toBe('AGE_0_3M');
    expect(resolveSize('LETTER', 'XXL', SIZES)).toBe('XXL');
  });

  it('allows shoe sizes for footwear, one size only where the type allows it', () => {
    expect(allowedSizeSystems('FOOTWEAR', false, 'WOMEN')).toEqual(['SHOE_EU']);
    expect(allowedSizeSystems('FOOTWEAR', true, 'KIDS')).toEqual([
      'SHOE_EU',
      'ONE_SIZE',
    ]);
    expect(allowedSizeSystems('APPAREL', false, 'KIDS')).toEqual([
      'KIDS_AGE',
      'ONE_SIZE',
    ]);
    expect(allowedSizeSystems('APPAREL', false, 'MEN')).toEqual([
      'LETTER',
      'EU',
      'ONE_SIZE',
    ]);
  });

  it('checks the system against the type; legacy footwear only warned on edit', () => {
    const shoe = { sizeKind: 'FOOTWEAR' as const, allowsOneSize: false };
    const slipper = { sizeKind: 'FOOTWEAR' as const, allowsOneSize: true };
    const shirt = { sizeKind: 'APPAREL' as const, allowsOneSize: false };
    expect(sizeSystemFit(shirt, 'MEN', 'SHOE_EU', false).problem).toBe(
      'SIZE_SYSTEM_NOT_ALLOWED',
    );
    expect(sizeSystemFit(shirt, 'MEN', 'EU', false)).toEqual({
      problem: null,
      hint: null,
    });
    expect(sizeSystemFit(shoe, 'WOMEN', 'SHOE_EU', false)).toEqual({
      problem: null,
      hint: null,
    });
    expect(sizeSystemFit(shoe, 'WOMEN', 'EU', false)).toEqual({
      problem: 'SIZE_SYSTEM_NOT_ALLOWED',
      hint: 'LEGACY_SHOE_SIZES',
    });
    expect(sizeSystemFit(shoe, 'WOMEN', 'EU', true)).toEqual({
      problem: null,
      hint: 'LEGACY_SHOE_SIZES',
    });
    expect(sizeSystemFit(shoe, 'WOMEN', 'ONE_SIZE', false).problem).toBe(
      'SIZE_SYSTEM_NOT_ALLOWED',
    );
    expect(
      sizeSystemFit(slipper, 'WOMEN', 'ONE_SIZE', false).problem,
    ).toBeNull();
    expect(sizeSystemFit(null, 'WOMEN', 'EU', false).problem).toBeNull();
  });
});
