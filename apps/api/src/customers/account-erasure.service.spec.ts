import { AccountErasureService } from './account-erasure.service';

/**
 * «أمان حساب المتسوقة» (2026-12-04): the sweep never erases an account
 * closed before this policy (no erasureEligibleAt), and does nothing while
 * its flag is off. The full erasure itself is checked against a database by
 * the review env's focused check (check-account-lifecycle.mjs).
 */
describe('AccountErasureService.runOnce', () => {
  function make(flagOn: boolean, due: { id: string }[] = []) {
    const findMany = jest.fn().mockResolvedValue(due);
    const prisma = { user: { findMany } } as never;
    const flags = { isEnabled: jest.fn().mockResolvedValue(flagOn) } as never;
    const svc = new AccountErasureService(prisma, {} as never, flags);
    const erase = jest.spyOn(svc, 'erase').mockResolvedValue('erased' as const);
    return { svc, findMany, erase };
  }

  it('flag off (the default): reads nothing, erases nothing', async () => {
    const { svc, findMany, erase } = make(false, [{ id: 'u1' }]);
    expect(await svc.runOnce()).toBe(0);
    expect(findMany).not.toHaveBeenCalled();
    expect(erase).not.toHaveBeenCalled();
  });

  it('only accounts with an eligibility date that has come - an older closed account (no date) is never selected', async () => {
    const now = new Date('2027-01-10T00:00:00Z');
    const { svc, findMany } = make(true, []);
    await svc.runOnce(now);
    const where = findMany.mock.calls[0][0].where;
    expect(where).toEqual({
      erasureEligibleAt: { lte: now },
      deactivatedAt: { not: null },
      erasedAt: null,
    });
    // a row with erasureEligibleAt NULL can never match `lte` - SQL NULL
    expect(where.deactivatedAt).toEqual({ not: null });
  });

  it('erases what is due, one at a time', async () => {
    const { svc, erase } = make(true, [{ id: 'a' }, { id: 'b' }]);
    expect(await svc.runOnce()).toBe(2);
    expect(erase).toHaveBeenCalledTimes(2);
  });
});
