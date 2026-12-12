import { parseViaCode, viaCheckCharacter } from './via-code.util';

// 7K3M9QX -> its check character, computed here by hand:
// 7*1 + 19*2 + 3*3 + 20*4 + 9*5 + 23*6 + 28*7 = 513; 513 mod 31 = 17 -> H
const BODY = '7K3M9QXH';

describe('parseViaCode', () => {
  it('computes the check character of the migration', () => {
    expect(viaCheckCharacter('7K3M9QX')).toBe('H');
    expect(viaCheckCharacter('0000000')).toBe('0');
  });

  it.each([
    ['VIA-7K3M-9QXH'],
    ['via-7k3m-9qxh'],
    ['VIA7K3M9QXH'],
    ['via7k3m9qxh'],
    ['  VIA 7K3M 9QXH '],
    ['VIA–7K3M—9QXH'],
    ['‎VIA-7K3M-9QXH‏'],
  ])('reads a product code: %s', (raw) => {
    expect(parseViaCode(raw)).toEqual({
      kind: 'product',
      code: 'VIA-7K3M-9QXH',
    });
  });

  it.each([['VIA-V-7K3M-9QXH'], ['via-v-7k3m-9qxh'], ['viav7k3m9qxh']])(
    'reads a version code: %s',
    (raw) => {
      expect(parseViaCode(raw)).toEqual({
        kind: 'variant',
        code: 'VIA-V-7K3M-9QXH',
      });
    },
  );

  it('reads O as 0 and I / L as 1', () => {
    const seven = '0100000';
    const code = `VIA-0100-000${viaCheckCharacter(seven)}`;
    for (const typed of [
      code,
      code.replace('0100', 'OIOO'),
      code.replace('0100', 'oloo'),
    ]) {
      expect(parseViaCode(typed)?.code).toBe(code);
    }
  });

  it('refuses any one wrong character and any two neighbours swapped', () => {
    const alphabet = '0123456789ABCDEFGHJKMNPQRSTWXYZ';
    for (let i = 0; i < 8; i += 1) {
      for (const c of alphabet) {
        if (c === BODY[i]) continue;
        expect(
          parseViaCode(`VIA${BODY.slice(0, i)}${c}${BODY.slice(i + 1)}`),
        ).toBeNull();
      }
      if (i < 7) {
        const swapped =
          BODY.slice(0, i) + BODY[i + 1] + BODY[i] + BODY.slice(i + 2);
        expect(parseViaCode(`VIA${swapped}`)).toBeNull();
      }
    }
  });

  it.each([
    [''],
    ['via'],
    ['فستان'],
    ['VIA-7K3M-9QX'],
    ['VIA-7K3M-9QXHH'],
    ['7K3M-9QXH'],
    ['SIB-7K3M9QXH'],
    ['VIA-UK3M-9QXH'],
    ['فستان VIA-7K3M-9QXH'],
  ])('leaves ordinary text alone: %s', (raw) => {
    expect(parseViaCode(raw)).toBeNull();
  });
});
