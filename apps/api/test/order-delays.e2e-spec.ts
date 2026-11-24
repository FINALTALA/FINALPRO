import { ThrottlerStorage } from '@nestjs/throttler';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { AppModule } from './../src/app.module';
import { HttpExceptionFilter } from './../src/common/filters/http-exception.filter';
import { FulfilmentExceptionSweepService } from './../src/orders/fulfilment-exception-sweep.service';
import { OutboxRelayService } from './../src/outbox/outbox-relay.service';
import { PrismaService } from './../src/prisma/prisma.service';
import { tb26Fixtures } from './helpers/tb26-fixtures';

// «التأخر وسبب التأخير في الطلبات» (2026-11-25). Through the real endpoints;
// the database is written directly ONLY to move an order back in time (a
// preparation that started hours ago, a delivery window that already
// started) - the clock cannot be waited for. Covers: the migration (no
// backfill, the CHECKs), «متأخر الآن» (two hours of preparation without
// «جاهز»; the window's start in Asia/Hebron, not UTC), a ready order, an
// older order without the data, the queue badge / filter / counts (branch +
// the owner's all branches), «تسجيل سبب التأخير» (owner, the branch's
// employee, never another branch / store, never the employee's own order,
// only while late, 10+ characters, append-only, audited with the text), the
// once-only notification to the owner + that branch's active employees only,
// and nothing reaching the shopper.
describe('Order delays: «متأخر الآن», delay reasons, the once-only notification (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let relay: OutboxRelayService;
  let sweep: FulfilmentExceptionSweepService;
  const f = tb26Fixtures(() => app);

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(ThrottlerStorage)
      .useValue({
        increment: () =>
          Promise.resolve({
            totalHits: 1,
            timeToExpire: 60,
            isBlocked: false,
            timeToBlockExpire: 0,
          }),
      })
      .compile();
    app = moduleFixture.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.useGlobalFilters(new HttpExceptionFilter());
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true }),
    );
    await app.init();
    prisma = app.get(PrismaService);
    relay = app.get(OutboxRelayService);
    sweep = app.get(FulfilmentExceptionSweepService);
  });
  afterAll(async () => {
    await app.close();
  });

  type Store = Awaited<ReturnType<typeof f.store>>;
  type Account = Awaited<ReturnType<typeof f.account>>;
  const HOUR = 3600_000;
  const queue = (s: Store, branchId: string, qs = '') =>
    `/api/v1/vendors/${s.vendorId}/branches/${branchId}/order-queue${qs}`;
  const allQueue = (s: Store, qs = '') =>
    `/api/v1/vendors/${s.vendorId}/order-queue${qs}`;
  const get = (url: string, who: { token: string }) =>
    f.http().get(url).set(f.bearer(who.token));
  const reasonUrl = (s: Store, branchId: string, id: string) =>
    `/api/v1/vendors/${s.vendorId}/branches/${branchId}/orders/${id}/delay-reasons`;
  const record = (
    s: Store,
    who: { token: string },
    id: string,
    reason: unknown,
    branchId = s.branchA,
  ) =>
    f
      .http()
      .post(reasonUrl(s, branchId, id))
      .set(f.staffHeaders(who))
      .send(reason === undefined ? {} : { reason });
  async function named(name: string): Promise<Account> {
    const a = await f.account();
    await prisma.customerProfile.update({
      where: { userId: a.userId },
      data: { displayName: name },
    });
    return a;
  }
  async function employee(s: Store, branchId: string, name: string) {
    return f.member(s.vendorId, await named(name), 'BRANCH_EMPLOYEE', branchId);
  }
  /** Started (real endpoint), then moved `hoursAgo` back in time. */
  async function preparingSince(
    s: Store,
    who: { token: string },
    id: string,
    hoursAgo: number,
  ) {
    await f.staff(s, who, id, 'start-preparation').expect(201);
    await prisma.branchOrder.update({
      where: { id },
      data: { preparationStartedAt: new Date(Date.now() - hoursAgo * HOUR) },
    });
  }
  /** The local (Asia/Hebron) calendar date and minute of an instant. */
  function hebron(at: Date) {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Hebron',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      })
        .formatToParts(at)
        .map((p) => [p.type, p.value]),
    );
    const date = new Date(
      Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day)),
    );
    return { date, minute: Number(parts.hour) * 60 + Number(parts.minute) };
  }
  /** Turns a bought (pickup, PLACED) order into a DELIVERY order whose
   * window starts at `startsAt` (Palestine wall time). Its own store keeps
   * windows of one branch from overlapping. */
  async function deliveryStartingAt(s: Store, id: string, startsAt: Date) {
    const { date, minute } = hebron(startsAt);
    const w = await prisma.deliveryWindow.create({
      data: {
        vendorId: s.vendorId,
        branchId: s.branchA,
        dayOfWeek: date.getUTCDay(),
        startMinute: minute,
        endMinute: minute + 1,
        capacity: 10,
      },
    });
    await prisma.branchOrder.update({
      where: { id },
      data: {
        fulfilmentMethod: 'DELIVERY',
        pickupCode: null,
        deliveryWindowId: w.id,
        scheduledDate: date,
      },
    });
  }
  async function dispatchAll() {
    for (let i = 0; i < 400; i += 1) {
      const pending = await prisma.outboxEvent.count({
        where: { status: { in: ['PENDING', 'PROCESSING'] } },
      });
      if (pending === 0) return;
      if (!(await relay.dispatchOnce()))
        await new Promise((r) => setTimeout(r, 50));
    }
  }
  const delayedNotes = (id: string) =>
    prisma.notification.findMany({
      where: { targetId: id, type: 'ORDER_DELAYED' },
    });

  let s: Store;
  let empA: Account;
  let empA2: Account;
  let empB: Account;
  let otherOwner: Account;
  let shopper: Account;
  let variant: string;

  beforeAll(async () => {
    s = await f.store();
    await prisma.customerProfile.update({
      where: { userId: s.owner.userId },
      data: { displayName: 'ريم المالكة' },
    });
    empA = await employee(s, s.branchA, 'هبة موظفة');
    empA2 = await employee(s, s.branchA, 'أمل موظفة');
    empB = await employee(s, s.branchB, 'دانة موظفة');
    otherOwner = (await f.store()).owner;
    shopper = await named('سارة أحمد');
    variant = await f.offer(s, 60);
  });

  it('migration: a new order is never notified and has no reasons; the database refuses a short reason and an unknown role', async () => {
    const { branchOrderId: id } = await f.buy(shopper, s, variant);
    const o = await prisma.branchOrder.findUniqueOrThrow({ where: { id } });
    expect(o.delayNotifiedAt).toBeNull();
    expect(
      await prisma.branchOrderDelayNote.count({ where: { branchOrderId: id } }),
    ).toBe(0);
    await expect(
      prisma.$executeRaw`INSERT INTO branch_order_delay_notes (id, "vendorId", "branchOrderId", reason, "createdById", "createdByRole") VALUES (gen_random_uuid()::text, ${s.vendorId}, ${id}, '   قصير    ', ${empA.userId}, 'BRANCH_EMPLOYEE')`,
    ).rejects.toThrow();
    await expect(
      prisma.$executeRaw`INSERT INTO branch_order_delay_notes (id, "vendorId", "branchOrderId", reason, "createdById", "createdByRole") VALUES (gen_random_uuid()::text, ${s.vendorId}, ${id}, 'سبب واضح وطويل بما يكفي', ${empA.userId}, 'CUSTOMER')`,
    ).rejects.toThrow();
  });

  it('PREP_OVERDUE: preparing for 1h is not late; over 2h without «جاهز» is - badge, since, cause, the action, the filter and the counts (branch and all branches)', async () => {
    const { branchOrderId: fresh } = await f.buy(shopper, s, variant);
    await preparingSince(s, empA, fresh, 1);
    const { branchOrderId: id } = await f.buy(shopper, s, variant);
    await preparingSince(s, empA, id, 3);

    const notYet = await get(queue(s, s.branchA, `/${fresh}`), empA).expect(
      200,
    );
    expect(notYet.body.is_late).toBe(false);
    expect(notYet.body.delay).toMatchObject({ late: false, causes: [] });
    expect(
      notYet.body.actions.map((a: { key: string }) => a.key),
    ).not.toContain('record_delay_reason');

    const d = await get(queue(s, s.branchA, `/${id}`), empA).expect(200);
    expect(d.body.is_late).toBe(true);
    expect(d.body.delay).toMatchObject({
      late: true,
      causes: ['PREP_OVERDUE'],
      reasons_count: 0,
      latest_reason: null,
    });
    const started = (
      await prisma.branchOrder.findUniqueOrThrow({ where: { id } })
    ).preparationStartedAt!;
    expect(new Date(d.body.delay.since).getTime()).toBe(
      started.getTime() + 2 * HOUR,
    );
    expect(d.body.actions).toEqual(
      expect.arrayContaining([{ key: 'record_delay_reason' }]),
    );

    // the queue: the row's badge, «متأخر الآن» and its count
    const late = await get(
      queue(s, s.branchA, '?tab=active&late=true&limit=50'),
      empA,
    ).expect(200);
    const ids = late.body.items.map((r: { id: string }) => r.id);
    expect(ids).toContain(id);
    expect(ids).not.toContain(fresh);
    const row = late.body.items.find((r: { id: string }) => r.id === id);
    expect(row).toMatchObject({
      is_late: true,
      late_since: d.body.delay.since,
    });
    expect(late.body.counts.late).toBeGreaterThanOrEqual(1);
    // the owner, every branch / one branch
    const all = await get(allQueue(s, '?late=true&limit=50'), s.owner).expect(
      200,
    );
    expect(all.body.items.map((r: { id: string }) => r.id)).toContain(id);
    const onlyA = await get(
      allQueue(s, `?late=true&branch=${s.branchA}&limit=50`),
      s.owner,
    ).expect(200);
    expect(onlyA.body.items.map((r: { id: string }) => r.id)).toContain(id);
    const onlyB = await get(
      allQueue(s, `?late=true&branch=${s.branchB}&limit=50`),
      s.owner,
    ).expect(200);
    expect(onlyB.body.items.map((r: { id: string }) => r.id)).not.toContain(id);
    // an employee of another branch never reads branch A's queue or order
    await get(queue(s, s.branchA, '?late=true'), empB).expect(403);
    await get(queue(s, s.branchA, `/${id}`), empB).expect(403);
    // the late order comes first in «الأولوية»
    const prio = await get(
      queue(s, s.branchA, '?tab=preparing&limit=50'),
      empA,
    ).expect(200);
    const order = prio.body.items.map((r: { id: string }) => r.id);
    expect(order.indexOf(id)).toBeLessThan(order.indexOf(fresh));
  });

  it('a ready order is never late (and takes no reason); an older order without a recorded start never becomes late, even past its window', async () => {
    const { branchOrderId: ready } = await f.buy(shopper, s, variant);
    await preparingSince(s, empA, ready, 5);
    await f.prepareAndReady(s, empA, ready);
    const d = await get(queue(s, s.branchA, `/${ready}`), s.owner).expect(200);
    expect(d.body.is_late).toBe(false);
    expect(d.body.delay.late).toBe(false);
    const refused = await record(
      s,
      empA,
      ready,
      'الطلب جاهز لكن العميلة تأخرت',
    ).expect(409);
    expect(refused.body.error.code).toBe('ORDER_NOT_DELAYED');

    // an order already preparing before the readiness release: no
    // preparationStartedAt (moved there directly - no endpoint makes one now)
    const store2 = await f.store();
    const v2 = await f.offer(store2, 5);
    const { branchOrderId: old } = await f.buy(shopper, store2, v2);
    await deliveryStartingAt(store2, old, new Date(Date.now() - 6 * HOUR));
    await prisma.branchOrder.update({
      where: { id: old },
      data: {
        status: 'PREPARING',
        createdAt: new Date(Date.now() - 30 * HOUR),
      },
    });
    const od = await get(
      queue(store2, store2.branchA, `/${old}`),
      store2.owner,
    ).expect(200);
    expect(od.body.is_late).toBe(false);
    expect(od.body.delay).toMatchObject({ late: false, causes: [] });
    const ol = await get(
      queue(store2, store2.branchA, '?late=true'),
      store2.owner,
    ).expect(200);
    expect(ol.body.items.map((r: { id: string }) => r.id)).not.toContain(old);
    await sweep.sweepOnce();
    expect(
      (await prisma.branchOrder.findUniqueOrThrow({ where: { id: old } }))
        .delayNotifiedAt,
    ).toBeNull();
  });

  it('WINDOW_STARTED in Palestine time: a window that started 90 minutes ago (local) makes a new or preparing order late; one starting in 90 minutes does not (the old UTC reading put that local start two hours later, so it would not have counted as started)', async () => {
    const st = await f.store();
    const v = await f.offer(st, 10);
    const { branchOrderId: started } = await f.buy(shopper, st, v);
    await deliveryStartingAt(st, started, new Date(Date.now() - 90 * 60_000));
    const { branchOrderId: soon } = await f.buy(shopper, st, v);
    await deliveryStartingAt(st, soon, new Date(Date.now() + 90 * 60_000));

    const a = await get(queue(st, st.branchA, `/${started}`), st.owner).expect(
      200,
    );
    expect(a.body.status).toBe('PLACED');
    expect(a.body.delay).toMatchObject({
      late: true,
      causes: ['WINDOW_STARTED'],
    });
    // the due time is the local start (to the minute)
    expect(
      Math.abs(new Date(a.body.due_at).getTime() - (Date.now() - 90 * 60_000)),
    ).toBeLessThan(2 * 60_000);
    const b = await get(queue(st, st.branchA, `/${soon}`), st.owner).expect(
      200,
    );
    expect(b.body.delay.late).toBe(false);
    expect(
      Math.abs(new Date(b.body.due_at).getTime() - (Date.now() + 90 * 60_000)),
    ).toBeLessThan(2 * 60_000);
    const list = await get(
      queue(st, st.branchA, '?late=true'),
      st.owner,
    ).expect(200);
    const ids = list.body.items.map((r: { id: string }) => r.id);
    expect(ids).toContain(started);
    expect(ids).not.toContain(soon);

    // once preparing (new path) it stays late by its window - both causes
    // once it has also been preparing for over two hours
    await preparingSince(st, st.owner, started, 3);
    const c = await get(queue(st, st.branchA, `/${started}`), st.owner).expect(
      200,
    );
    expect(c.body.delay.causes).toEqual(['PREP_OVERDUE', 'WINDOW_STARTED']);
  });

  it('«تسجيل سبب التأخير»: the owner and the branch employee; required, 10+ characters after trimming; append-only; audited with the writer, role, branch, time and text; the timeline keeps every reason', async () => {
    const { branchOrderId: id } = await f.buy(shopper, s, variant);
    await preparingSince(s, empA, id, 3);

    expect(
      (await record(s, empA, id, undefined).expect(400)).body.error,
    ).toBeDefined();
    const short = await record(s, empA, id, '   قصير جدا ').expect(400);
    expect(short.body.error.code).toBe('DELAY_REASON_TOO_SHORT');
    const long = await record(s, empA, id, 'س'.repeat(501)).expect(400);
    expect(long.body.error.code).toBe('DELAY_REASON_TOO_LONG');

    const first = await record(
      s,
      empA,
      id,
      '  نفد المقاس M من الرف وننتظر تحويلاً من فرع نابلس  ',
    ).expect(201);
    expect(first.body).toMatchObject({
      reason: 'نفد المقاس M من الرف وننتظر تحويلاً من فرع نابلس',
      by_role: 'BRANCH_EMPLOYEE',
    });
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { entityId: id, action: 'branch_order.delay_reason_recorded' },
    });
    expect(audit.actorId).toBe(empA.userId);
    expect(audit.occurredAt).toBeInstanceOf(Date);
    expect(audit.afterState).toMatchObject({
      reason: 'نفد المقاس M من الرف وننتظر تحويلاً من فرع نابلس',
      role: 'BRANCH_EMPLOYEE',
      branch_id: s.branchA,
      causes: ['PREP_OVERDUE'],
      actor_snapshot: {
        role: 'BRANCH_EMPLOYEE',
        branch_id: s.branchA,
        user_id: empA.userId,
      },
    });

    await record(
      s,
      s.owner,
      id,
      'وصل التحويل، نجهّز الطلب الآن وسيكون جاهزاً خلال ساعة',
    ).expect(201);
    const notes = await prisma.branchOrderDelayNote.findMany({
      where: { branchOrderId: id },
      orderBy: { createdAt: 'asc' },
    });
    expect(notes.map((n) => n.createdByRole)).toEqual([
      'BRANCH_EMPLOYEE',
      'OWNER',
    ]);

    const d = await get(queue(s, s.branchA, `/${id}`), empA2).expect(200);
    expect(d.body.delay).toMatchObject({
      reasons_count: 2,
      latest_reason: {
        reason: 'وصل التحويل، نجهّز الطلب الآن وسيكون جاهزاً خلال ساعة',
        by_role: 'OWNER',
        by_name: 'ريم المالكة',
      },
    });
    const tl = await get(queue(s, s.branchA, `/${id}/timeline`), empA2).expect(
      200,
    );
    const reasons = tl.body.items
      .filter((e: { kind: string }) => e.kind === 'delay_reason')
      .map((e: { reason: string }) => e.reason);
    expect(reasons).toEqual([
      'وصل التحويل، نجهّز الطلب الآن وسيكون جاهزاً خلال ساعة',
      'نفد المقاس M من الرف وننتظر تحويلاً من فرع نابلس',
    ]);

    // refused: another branch's employee and another store's owner (the
    // guard), the right store under the wrong branch (not there)
    await record(s, empB, id, 'سبب من موظفة فرع آخر طويل').expect(403);
    await record(s, otherOwner, id, 'سبب من متجر آخر طويل بما يكفي').expect(
      403,
    );
    await record(s, s.owner, id, 'سبب على مسار فرع خاطئ', s.branchB).expect(
      404,
    );
    expect(
      await prisma.branchOrderDelayNote.count({ where: { branchOrderId: id } }),
    ).toBe(2);
  });

  it('own order: an employee records no reason and is offered nothing on her own late order (OWN_ORDER_FORBIDDEN first); a colleague or the owner can', async () => {
    const { branchOrderId: own } = await f.buy(empA, s, variant);
    await preparingSince(s, empA2, own, 3);
    const refused = await record(
      s,
      empA,
      own,
      'أنا تأخرت في تجهيز طلبي الخاص',
    ).expect(403);
    expect(refused.body.error.code).toBe('OWN_ORDER_FORBIDDEN');
    const mine = await get(queue(s, s.branchA, `/${own}`), empA).expect(200);
    expect(mine.body.is_late).toBe(true);
    expect(mine.body.actions).toEqual([]);
    await record(s, empA2, own, 'ننتظر قطعة من المستودع لهذا الطلب').expect(
      201,
    );
    expect(
      await prisma.branchOrderDelayNote.count({
        where: { branchOrderId: own },
      }),
    ).toBe(1);
  });

  it('the notification: once per order, to the owner and the ACTIVE employees of that branch only - never another branch, a suspended employee, the shopper, or the employee whose own order it is', async () => {
    const st = await f.store();
    const v = await f.offer(st, 10);
    const e1 = await employee(st, st.branchA, 'لينا موظفة');
    const e2 = await employee(st, st.branchA, 'جود موظفة');
    const eOff = await employee(st, st.branchA, 'سلمى موقوفة');
    const eB = await employee(st, st.branchB, 'نور فرع ب');
    await prisma.vendorUser.updateMany({
      where: { vendorId: st.vendorId, userId: eOff.userId },
      data: { status: 'SUSPENDED' },
    });
    const { branchOrderId: id } = await f.buy(shopper, st, v);
    await preparingSince(st, e1, id, 3);
    const { branchOrderId: own } = await f.buy(e1, st, v);
    await preparingSince(st, e2, own, 3);

    await sweep.sweepOnce();
    await dispatchAll();
    const first = await prisma.branchOrder.findUniqueOrThrow({ where: { id } });
    expect(first.delayNotifiedAt).not.toBeNull();
    const to = (await delayedNotes(id)).map((n) => n.recipientUserId).sort();
    expect(to).toEqual([st.owner.userId, e1.userId, e2.userId].sort());
    for (const n of await delayedNotes(id)) {
      expect(n.audience).toBe('STORE');
      expect(JSON.stringify(n.data)).not.toMatch(/pickup|code/i);
    }
    // her own order: the owner and her colleague, not her
    const ownTo = (await delayedNotes(own))
      .map((n) => n.recipientUserId)
      .sort();
    expect(ownTo).toEqual([st.owner.userId, e2.userId].sort());
    expect(ownTo).not.toContain(eB.userId);

    // no repeat: more ticks (and a reason) add nothing
    await sweep.sweepOnce();
    await sweep.sweepOnce();
    await record(st, st.owner, id, 'ضغط طلبات العيد على الفرع اليوم').expect(
      201,
    );
    await dispatchAll();
    expect(await delayedNotes(id)).toHaveLength(3);
    expect(
      (
        await prisma.branchOrder.findUniqueOrThrow({ where: { id } })
      ).delayNotifiedAt!.getTime(),
    ).toBe(first.delayNotifiedAt!.getTime());
    expect(
      await prisma.auditLog.count({
        where: { entityId: id, action: 'branch_order.delay_detected' },
      }),
    ).toBe(1);
    const tl = await get(
      queue(st, st.branchA, `/${id}/timeline`),
      st.owner,
    ).expect(200);
    expect(tl.body.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'delay_detected',
          causes: ['PREP_OVERDUE'],
          actor: { kind: 'system' },
        }),
      ]),
    );

    // nothing for the shopper: no notification, nothing in her own order
    expect(
      await prisma.notification.count({
        where: { recipientUserId: shopper.userId, type: 'ORDER_DELAYED' },
      }),
    ).toBe(0);
    const mineAll = await get('/api/v1/customers/me/orders', shopper).expect(
      200,
    );
    const text = JSON.stringify(mineAll.body);
    expect(text).not.toContain('ضغط طلبات العيد');
    expect(text).not.toMatch(/delay|late_since/i);
    // and an employee of another branch has nothing about it
    expect(
      await prisma.notification.count({
        where: { recipientUserId: eB.userId, type: 'ORDER_DELAYED' },
      }),
    ).toBe(0);
  });

  it('an order that is ready before any tick is never notified; a closed order neither', async () => {
    const st = await f.store();
    const v = await f.offer(st, 10);
    const { branchOrderId: id } = await f.buy(shopper, st, v);
    await preparingSince(st, st.owner, id, 3);
    await f.prepareAndReady(st, st.owner, id);
    const { branchOrderId: cancelled } = await f.buy(shopper, st, v);
    await deliveryStartingAt(st, cancelled, new Date(Date.now() - 2 * HOUR));
    await f
      .staff(st, st.owner, cancelled, 'cancel', {
        reason: 'العميلة طلبت إلغاء الطلب',
      })
      .expect(201);
    await sweep.sweepOnce();
    for (const o of [id, cancelled]) {
      expect(
        (await prisma.branchOrder.findUniqueOrThrow({ where: { id: o } }))
          .delayNotifiedAt,
      ).toBeNull();
    }
  });
});
