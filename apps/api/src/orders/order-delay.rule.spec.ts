import { businessDeadline } from '../common/branch-opening.util';
import { delayOf, windowStart } from './order-delay.rule';

// «التأخر» (2026-11-25) + «وعد التجهيز»: the one rule of «متأخر الآن» and the
// business-hours deadline behind its two timers.
describe('order-delay.rule', () => {
  const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`); // a @db.Date
  const base = {
    status: 'PREPARING',
    readyAt: null,
    preparationStartedAt: null,
    scheduledDate: null,
    windowStartMinute: null,
    delayDueAt: null,
  };

  it('the window start is Palestine wall time - DST aware (UTC+3 in summer, UTC+2 in winter)', () => {
    expect(windowStart(day('2026-07-15'), 600)!.toISOString()).toBe(
      '2026-07-15T07:00:00.000Z',
    );
    expect(windowStart(day('2026-01-15'), 600)!.toISOString()).toBe(
      '2026-01-15T08:00:00.000Z',
    );
    expect(windowStart(day('2026-01-15'), 30)!.toISOString()).toBe(
      '2026-01-14T22:30:00.000Z',
    );
    expect(windowStart(null, 600)).toBeNull();
  });

  it('businessDeadline: two opening hours, the clock stops while closed and during a closure; no hours = plain time', () => {
    // every day 09:00-17:00 Palestine (winter: 07:00-15:00 UTC)
    const hours = [0, 1, 2, 3, 4, 5, 6].map((d) => ({
      dayOfWeek: d,
      openMinute: 540,
      closeMinute: 1020,
    }));
    // placed 16:30 local -> 30 min today, 90 min tomorrow from 09:00 -> 10:30
    expect(
      businessDeadline(
        hours,
        [],
        new Date('2026-11-25T14:30:00Z'),
        120,
      )!.toISOString(),
    ).toBe('2026-11-26T08:30:00.000Z');
    // placed at night -> counts from the next opening
    expect(
      businessDeadline(
        hours,
        [],
        new Date('2026-11-25T20:00:00Z'),
        120,
      )!.toISOString(),
    ).toBe('2026-11-26T09:00:00.000Z');
    // a closure 10:00-12:00 local pauses it
    const closure = [
      {
        startsAt: new Date('2026-11-26T08:00:00Z'),
        endsAt: new Date('2026-11-26T10:00:00Z'),
      },
    ];
    expect(
      businessDeadline(
        hours,
        closure,
        new Date('2026-11-26T07:00:00Z'),
        120,
      )!.toISOString(),
    ).toBe('2026-11-26T11:00:00.000Z');
    expect(
      businessDeadline(
        [],
        [],
        new Date('2026-11-26T07:00:00Z'),
        120,
      )!.toISOString(),
    ).toBe('2026-11-26T09:00:00.000Z');
  });

  it('NOT_STARTED / PREP_OVERDUE from the stored deadline; WINDOW_STARTED from the window; «since» is the earliest', () => {
    const now = new Date('2026-11-25T10:00:00.000Z');
    expect(
      delayOf(
        {
          ...base,
          status: 'PLACED',
          delayDueAt: new Date('2026-11-25T09:59:00Z'),
        },
        now,
      ).causes,
    ).toEqual(['NOT_STARTED']);
    expect(
      delayOf(
        {
          ...base,
          status: 'PLACED',
          delayDueAt: new Date('2026-11-25T10:01:00Z'),
        },
        now,
      ).late,
    ).toBe(false);
    const prep = {
      ...base,
      preparationStartedAt: new Date('2026-11-25T06:00:00Z'),
      delayDueAt: new Date('2026-11-25T08:30:00Z'),
      scheduledDate: day('2026-11-25'),
      windowStartMinute: 11 * 60, // 09:00Z
    };
    expect(delayOf(prep, now)).toEqual({
      late: true,
      since: new Date('2026-11-25T08:30:00.000Z'),
      causes: ['PREP_OVERDUE', 'WINDOW_STARTED'],
    });
  });

  it('never late: ready, sent / delivered / completed / cancelled, or an older order preparing without a recorded start', () => {
    const now = new Date('2026-11-25T20:00:00.000Z');
    const past = {
      scheduledDate: day('2026-11-24'),
      windowStartMinute: 600,
      delayDueAt: new Date('2026-11-24T10:00:00Z'),
    };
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
  });
});
