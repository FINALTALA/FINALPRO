import { PrismaClient } from '../../generated/prisma/client';
import {
  LegacyReverifier,
  runLegacyReverify,
} from '../../scripts/identity-legacy-reverify';

/**
 * D-1 CLI exit codes - with a fake database and gate (no connection is
 * ever made): a failed conversion under --apply must not look like
 * success to the shell / the ops runbook.
 */
describe('identity-legacy-reverify (D-1) exit code', () => {
  const offers = [
    { id: 'o-1', vendorId: 'v', canonicalProductId: 'p' },
    { id: 'o-2', vendorId: 'v', canonicalProductId: 'p' },
    { id: 'o-3', vendorId: 'v', canonicalProductId: 'p' },
  ];
  const DB = 'via_lab_rehearsal_test_1';

  function fakeDb() {
    const transaction = jest.fn((fn: (tx: unknown) => Promise<unknown>) =>
      fn({}),
    );
    const prisma = {
      vendorOffer: { findMany: jest.fn().mockResolvedValue(offers) },
      $transaction: transaction,
    } as unknown as PrismaClient;
    return { prisma, transaction };
  }

  function run(
    argv: string[],
    gate: LegacyReverifier,
    prisma = fakeDb().prisma,
  ) {
    const lines: string[] = [];
    return runLegacyReverify(argv, prisma, DB, (l) => lines.push(l), gate).then(
      (code) => ({ code, out: lines.join('\n') }),
    );
  }

  it('--apply, every offer converted: exit 0', async () => {
    const gate = {
      reverifyLegacy: jest
        .fn()
        .mockResolvedValue({ converted: true, request_id: 'r' }),
    };
    const { code, out } = await run(['--apply', '--confirm-db', DB], gate);
    expect(code).toBe(0);
    expect(gate.reverifyLegacy).toHaveBeenCalledTimes(3);
    expect(out).toContain('Converted 3, skipped 0, FAILED 0 of 3');
  });

  it('--apply, one offer fails: the others are still converted, the failure is listed, exit 1', async () => {
    const gate = {
      reverifyLegacy: jest.fn((_tx: unknown, offerId: string) =>
        offerId === 'o-2'
          ? Promise.reject(new Error('lock timeout'))
          : Promise.resolve({ converted: true, request_id: `r-${offerId}` }),
      ),
    };
    const { code, out } = await run(
      ['--apply', '--confirm-db', DB],
      gate as unknown as LegacyReverifier,
    );
    expect(code).toBe(1);
    expect(gate.reverifyLegacy).toHaveBeenCalledTimes(3);
    expect(out).toContain(
      'offer o-2  FAILED (nothing written for it): lock timeout',
    );
    expect(out).toContain('Converted 2, skipped 0, FAILED 1 of 3');
    expect(out).toMatch(/NOT converted.*o-2/);
  });

  it('dry-run (the default) writes nothing and exits 0; --apply without the database name typed back is refused (2)', async () => {
    const gate = { reverifyLegacy: jest.fn() };
    const db = fakeDb();
    const dry = await run([], gate, db.prisma);
    expect(dry.code).toBe(0);
    expect(dry.out).toContain('Nothing was written.');
    const refused = await run(['--apply'], gate, db.prisma);
    expect(refused.code).toBe(2);
    expect(db.transaction).not.toHaveBeenCalled();
    expect(gate.reverifyLegacy).not.toHaveBeenCalled();
  });
});
