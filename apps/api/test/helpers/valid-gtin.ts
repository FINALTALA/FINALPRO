import { randomInt } from 'crypto';
import { gs1CheckDigit } from '../../src/common/barcode.util';

/**
 * Phase 5 batch 2 (evidence gate): a GTIN is matched only with a correct
 * GS1 check digit and never in a restricted-circulation range (02/04/05,
 * 2x - in-store codes). Test fixtures that want a real cross-store GTIN
 * use this: a unique EAN-13 with the "76" prefix and a valid check digit.
 */
let counter = 0;
export function validGtin(): string {
  counter += 1;
  const tail = `${randomInt(0, 1e6)}`.padStart(6, '0') + `${counter % 10000}`.padStart(4, '0');
  const body = `76${tail}`;
  return `${body}${gs1CheckDigit(body)}`;
}

/** The same code with a wrong check digit (a typo / misread). */
export function withWrongCheckDigit(gtin: string): string {
  const last = Number(gtin[gtin.length - 1]);
  return `${gtin.slice(0, -1)}${(last + 1) % 10}`;
}

/** A valid EAN-13 in the restricted-circulation 2x range (an in-store code). */
export function storeCode(): string {
  const body = `29${`${randomInt(0, 1e10)}`.padStart(10, '0')}`;
  return `${body}${gs1CheckDigit(body)}`;
}
