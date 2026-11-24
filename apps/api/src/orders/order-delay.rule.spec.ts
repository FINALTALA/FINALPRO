import { delayOf, PREP_OVERDUE_MINUTES, windowStart } from './order-delay.rule';

// «التأخر» (2026-11-25): the one rule of «متأخر الآن».
describe('order-delay.rule', () => {
  const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`); // a @db.Date
  const base = {
    status: 'PREPARING',
    readyAt: null,
    preparationStartedAt: null,
    scheduledDate: null,
    windowStartMinute: null,
  };

  it('the window start is Palestine wall time - DST aware (UTC+3 in summer, UTC+2 in winter)', () => {
    expect(windowStart(day('2026-07-15'), 600)!.toISOString()).toBe(
      '2026-07-15T07:00:00.000Z',
    );
    expect(windowStart(day('2026-01-15'), 600)!.toISOString()).toBe(
      '2026-01-15T08:00:00.000Z',
    );
    // just after midnight local is still the same local date
    expect(windowStart(day('2026-01-15'), 30)!.toISOString()).toBe(
      '2026-01-14T22:30:00.000Z',
    );
    expect(windowStart(null, 600)).toBeNull();
    expect(windowStart(day('2026-01-15'), null)).toBeNull();
  });

  it('PREP_OVERDUE: exactly two hours after the recorded start, not a minute before', () => {
    const start = new Date('2026-11-25T08:00:00.000Z');
    const at = (min: number) => new Date(start.getTime() + min * 60_000);
    const o = { ...base, preparationStartedAt: start };
    expect(delayOf(o, at(PREP_OVERDUE_MINUTES - 1)).late).toBe(false);
    expect(delayOf(o, at(PREP_OVERDUE_MINUTES))).toEqual({
      late: true,
      since: at(PREP_OVERDUE_MINUTES),
      causes: ['PREP_OVERDUE'],
    });
  });

  it('WINDOW_STARTED: a new (PLACED) order, and a preparing one on the new path; the earliest rule is «since»', () => {
    const now = new Date('2026-11-25T10:00:00.000Z'); // 12:00 in Palestine
    const placed = {
      ...base,
      status: 'PLACED',
      scheduledDate: day('2026-11-25'),
      windowStartMinute: 11 * 60,
    };
    expect(delayOf(placed, now)).toEqual({
      late: true,
      since: new Date('2026-11-25T09:00:00.000Z'),
      causes: ['WINDOW_STARTED'],
    });
    expect(delayOf({ ...placed, windowStartMinute: 13 * 60 }, now).late).toBe(
      false,
    );
    const both = {
      ...placed,
      status: 'PREPARING',
      preparationStartedAt: new Date('2026-11-25T06:30:00.000Z'),
    };
    expect(delayOf(both, now)).toEqual({
      late: true,
      since: new Date('2026-11-25T08:30:00.000Z'),
      causes: ['PREP_OVERDUE', 'WINDOW_STARTED'],
    });
  });

  it('never late: ready, closed, or an older preparing order without a recorded start (even past its window)', () => {
    const now = new Date('2026-11-25T20:00:00.000Z');
    const past = { scheduledDate: day('2026-11-24'), windowStartMinute: 600 };
    expect(
      delayOf(
        {
          ...base,
          ...past,
          preparationStartedAt: new Date('2026-11-24T06:00:00Z'),
          readyAt: new Date('2026-11-24T07:00:00Z'),
        },
        now,
      ).late,
    ).toBe(false);
    for (const status of [
      'SENT',
      'DELIVERED',
      'COMPLETED',
      'CANCELLED',
      'PICKED_UP',
      'REFUNDED',
    ]) {
      expect(
        delayOf(
          {
            ...base,
            ...past,
            status,
            preparationStartedAt: new Date('2026-11-24T06:00:00Z'),
          },
          now,
        ).late,
      ).toBe(false);
    }
    expect(delayOf({ ...base, ...past }, now)).toEqual({
      late: false,
      since: null,
      causes: [],
    });
    // a pickup order on the new path has no window - only the two hours count
    expect(
      delayOf(
        { ...base, preparationStartedAt: new Date('2026-11-25T19:00:00Z') },
        now,
      ).late,
    ).toBe(false);
  });
});
