/**
 * «البريد والإشعارات الخارجية v1»: order emails and the email outbox.
 *
 * Orders go through the real endpoints and the notification relay; emails
 * through EmailOutboxRelayService into an in-memory FAKE transport - no
 * message leaves the process (global fetch is spied on and never called).
 * Two events are written to the outbox directly instead of being produced
 * by their long flows: refund_approved and refund_automatic.
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage } from '@nestjs/throttler';
import { randomInt, randomUUID } from 'crypto';
import { AppModule } from '../src/app.module';
import { AccountErasureService } from '../src/customers/account-erasure.service';
import { HttpExceptionFilter } from '../src/common/filters/http-exception.filter';
import {
  EMAIL_MAX_ATTEMPTS,
  EmailOutboxRelayService,
} from '../src/email/email-outbox-relay.service';
import {
  EMAIL_TRANSPORT,
  EmailMessage,
  EmailRefusedError,
  EmailTransport,
} from '../src/email/email-transport';
import { OutboxEventService } from '../src/outbox/outbox-event.service';
import { OutboxRelayService } from '../src/outbox/outbox-relay.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { tb26Fixtures } from './helpers/tb26-fixtures';

class FakeEmailTransport implements EmailTransport {
  name = 'fake';
  /** every try, accepted or not */
  tried: EmailMessage[] = [];
  sent: EmailMessage[] = [];
  errors: Error[] = [];

  async send(message: EmailMessage): Promise<void> {
    this.tried.push(message);
    const error = this.errors.shift();
    if (error) throw error;
    this.sent.push(message);
  }
}

describe('Order emails through the email outbox (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let notifications: OutboxRelayService;
  let emails: EmailOutboxRelayService;
  let events: OutboxEventService;
  let mail: FakeEmailTransport;
  let fetchSpy: jest.SpyInstance;
  const f = tb26Fixtures(() => app);
  type Store = Awaited<ReturnType<typeof f.store>>;
  type Account = Awaited<ReturnType<typeof f.account>>;

  let s: Store;
  let variant: string;
  let siteBefore: string | undefined;

  beforeAll(async () => {
    siteBefore = process.env.WEB_PUBLIC_BASE_URL;
    process.env.WEB_PUBLIC_BASE_URL = 'https://shop.example.test';
    fetchSpy = jest.spyOn(global, 'fetch');
    mail = new FakeEmailTransport();
    const moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(EMAIL_TRANSPORT)
      .useValue(mail)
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
    notifications = app.get(OutboxRelayService);
    emails = app.get(EmailOutboxRelayService);
    events = app.get(OutboxEventService);
    s = await f.store();
    await prisma.vendor.update({
      where: { id: s.vendorId },
      data: { displayName: 'متجر ليان' },
    });
    variant = await f.offer(s, 100);
    await flush();
  });

  afterAll(async () => {
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
    if (siteBefore === undefined) delete process.env.WEB_PUBLIC_BASE_URL;
    else process.env.WEB_PUBLIC_BASE_URL = siteBefore;
    await app.close();
  });

  beforeEach(() => {
    mail.name = 'fake';
    mail.errors = [];
    mail.sent = [];
    mail.tried = [];
  });

  /**
   * The notification relay, until nothing new is waiting. It compares with
   * the database's clock, which may run a little behind this process's: an
   * event written just now is moved back so it is surely due.
   */
  async function notify() {
    await prisma.outboxEvent.updateMany({
      where: { status: 'PENDING' },
      data: { availableAt: new Date(Date.now() - 5000) },
    });
    for (let i = 0; i < 500; i += 1) {
      if (!(await notifications.dispatchOnce())) break;
    }
  }

  /** Both relays, until neither has anything due. */
  async function flush() {
    await notify();
    for (let i = 0; i < 500; i += 1) {
      if (!(await emails.dispatchOnce())) break;
    }
  }

  async function shopper(
    options: { email?: boolean; language?: 'ar' | 'en' } = {},
  ): Promise<Account & { email: string }> {
    const a = await f.account();
    const email = `eo-${randomUUID().slice(0, 12)}@example.test`;
    if (options.email !== false) {
      await prisma.user.update({
        where: { id: a.userId },
        data: {
          email,
          emailNormalized: email,
          emailVerifiedAt: new Date(),
          languagePref: options.language ?? 'ar',
        },
      });
    }
    return { ...a, email };
  }

  const kinds = () => mail.sent.map((m) => m.kind);
  const rowsOf = (userId: string) =>
    prisma.emailOutbox.findMany({
      where: { userId },
      orderBy: { createdAt: 'asc' },
    });

  let windows = 0;
  async function asDelivery(id: string) {
    windows += 1;
    const due = new Date(Date.now() + (1 + windows) * 24 * 3600_000);
    const date = new Date(
      Date.UTC(due.getUTCFullYear(), due.getUTCMonth(), due.getUTCDate()),
    );
    const w = await prisma.deliveryWindow.create({
      data: {
        vendorId: s.vendorId,
        branchId: s.branchA,
        dayOfWeek: date.getUTCDay(),
        startMinute: 600,
        endMinute: 720,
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

  async function deliveryOrderReady(buyer: Account) {
    const { branchOrderId } = await f.buy(buyer, s, variant);
    await asDelivery(branchOrderId);
    await f.staff(s, s.owner, branchOrderId, 'start-preparation').expect(201);
    await f.prepareAndReady(s, s.owner, branchOrderId);
    return branchOrderId;
  }

  /** Writes one order event the way its producer does. */
  const writeEvent = (
    eventType: string,
    branchOrderId: string,
    recipientUserId: string,
    audience: 'CUSTOMER' | 'STORE' = 'CUSTOMER',
  ) =>
    prisma.$transaction((tx) =>
      events.enqueue(
        {
          eventType,
          audience,
          payload: {
            branch_order_id: branchOrderId,
            vendor_id: s.vendorId,
            branch_id: s.branchA,
            recipient_user_id: recipientUserId,
            item_id: null,
          },
        },
        tx,
      ),
    );

  // ------------------------------------------------------ one email per event

  it('a pickup order: one confirmation, then one «ready» - with the in-app notifications kept', async () => {
    const buyer = await shopper();
    const { branchOrderId } = await f.buy(buyer, s, variant);
    await flush();
    expect(kinds()).toEqual(['order_placed']);
    expect(mail.sent[0].to).toBe(buyer.email);
    expect(mail.sent[0].text).toContain('متجر ليان');
    expect(mail.sent[0].text).toContain(
      'https://shop.example.test/cart?tab=orders',
    );

    // starting preparation has no event for the shopper: no email
    await f.staff(s, s.owner, branchOrderId, 'start-preparation').expect(201);
    await flush();
    expect(kinds()).toEqual(['order_placed']);

    await f.prepareAndReady(s, s.owner, branchOrderId);
    await flush();
    expect(kinds()).toEqual(['order_placed', 'order_ready_for_pickup']);
    expect(mail.sent[1].text).toContain(`order=${branchOrderId}`);

    const { pickupCode } = await prisma.branchOrder.findUniqueOrThrow({
      where: { id: branchOrderId },
    });
    expect(pickupCode).toMatch(/^\d{6}$/);
    for (const m of mail.sent) {
      expect(m.text + m.html).not.toContain(pickupCode!);
      expect(m.text + m.html).not.toContain(buyer.phone);
    }

    // the hand-over completes it: only the in-app review invitation follows
    await f
      .staff(s, s.owner, branchOrderId, 'pickup-handover', {
        pickup_code: pickupCode,
      })
      .expect(201);
    await flush();
    expect(mail.sent).toHaveLength(2);
    const inApp = await prisma.notification.findMany({
      where: { recipientUserId: buyer.userId },
    });
    expect(inApp.map((n) => n.type).sort()).toEqual(
      ['ORDER_PLACED', 'READY_FOR_PICKUP', 'REVIEW_INVITATION'].sort(),
    );
  });

  it('a delivery order: on its way, then the receipt question - one email each', async () => {
    const buyer = await shopper();
    const id = await deliveryOrderReady(buyer);
    await f.staff(s, s.owner, id, 'mark-sent').expect(201);
    await flush();
    await f
      .staff(s, s.owner, id, 'mark-delivered', {
        confirmation_source: 'COURIER_CONFIRMED',
        note: 'وصل الطلب',
      })
      .expect(201);
    await flush();
    expect(kinds()).toEqual([
      'order_placed',
      'order_sent',
      'order_confirm_receipt',
    ]);
  });

  it('a failed delivery: one email', async () => {
    const buyer = await shopper();
    const id = await deliveryOrderReady(buyer);
    await f.staff(s, s.owner, id, 'mark-sent').expect(201);
    await f
      .staff(s, s.owner, id, 'mark-delivery-failed', {
        reason_code: 'OTHER',
        note: 'سبب مكتوب لا يخرج من النظام',
      })
      .expect(201);
    await flush();
    expect(kinds()).toEqual([
      'order_placed',
      'order_sent',
      'order_delivery_failed',
    ]);
    expect(mail.sent[2].text).not.toContain('سبب مكتوب');
  });

  it('a cancellation by the store: the whole order and a single item read differently', async () => {
    const buyer = await shopper();
    const whole = await f.buy(buyer, s, variant);
    await f.staff(s, s.owner, whole.branchOrderId, 'cancel', {}).expect(201);
    const one = await f.buy(buyer, s, variant);
    await f
      .staff(s, s.owner, one.branchOrderId, `items/${one.itemId}/cancel`, {})
      .expect(201);
    await flush();
    expect(kinds().sort()).toEqual(
      [
        'order_cancelled',
        'order_item_cancelled',
        'order_placed',
        'order_placed',
      ].sort(),
    );
  });

  it.each([
    ['branch_order.refund_approved', 'order_refund_approved'],
    ['branch_order.refund_automatic', 'order_refund_automatic'],
  ])('%s: one email', async (eventType, kind) => {
    const buyer = await shopper();
    const { branchOrderId } = await f.buy(buyer, s, variant);
    await writeEvent(eventType, branchOrderId, buyer.userId);
    await flush();
    expect(kinds()).toEqual(['order_placed', kind]);
  });

  it('an event outside the list, or the store copy of one, sends no email', async () => {
    const buyer = await shopper();
    const { branchOrderId } = await f.buy(buyer, s, variant);
    await flush();
    mail.sent = [];
    await writeEvent(
      'branch_order.confirm_rerequested',
      branchOrderId,
      buyer.userId,
    );
    await writeEvent(
      'branch_order.cancelled',
      branchOrderId,
      buyer.userId,
      'STORE',
    );
    await flush();
    expect(mail.sent).toHaveLength(0);
    expect(await rowsOf(buyer.userId)).toHaveLength(1);
  });

  // ------------------------------------------------------------- no repeats

  it('running the same event again sends nothing more', async () => {
    const buyer = await shopper();
    const { branchOrderId } = await f.buy(buyer, s, variant);
    await f.staff(s, s.owner, branchOrderId, 'cancel', {}).expect(201);
    await flush();
    expect(mail.sent).toHaveLength(2);
    const again = await prisma.outboxEvent.updateMany({
      where: {
        payload: { path: ['branch_order_id'], equals: branchOrderId },
      },
      data: { status: 'PENDING' },
    });
    expect(again.count).toBeGreaterThan(1);
    await flush();
    expect(mail.sent).toHaveLength(2);

    // even if the in-app rows were gone, the email row still stands guard
    await prisma.notification.deleteMany({
      where: { recipientUserId: buyer.userId },
    });
    await prisma.outboxEvent.updateMany({
      where: {
        payload: { path: ['branch_order_id'], equals: branchOrderId },
      },
      data: { status: 'PENDING' },
    });
    await flush();
    expect(mail.sent).toHaveLength(2);
    expect(await rowsOf(buyer.userId)).toHaveLength(2);
  });

  it('a retried checkout confirm, and a checkout split into two orders, send one confirmation', async () => {
    const buyer = await shopper();
    const { branchOrderId } = await f.buy(buyer, s, variant);
    const first = await prisma.branchOrder.findUniqueOrThrow({
      where: { id: branchOrderId },
    });
    const other = await f.store();
    await prisma.vendor.update({
      where: { id: other.vendorId },
      data: { displayName: 'متجر سلمى' },
    });
    const second = await prisma.branchOrder.create({
      data: {
        customerOrderId: first.customerOrderId,
        vendorId: other.vendorId,
        branchId: other.branchA,
        fulfilmentMethod: 'PICKUP',
        paymentMethod: 'COD',
        pickupCode: String(randomInt(100000, 1000000)),
        subtotal: first.subtotal,
        total: first.total,
      },
    });
    await writeEvent('branch_order.placed', second.id, buyer.userId);
    await flush();
    expect(kinds()).toEqual(['order_placed']);
    expect(mail.sent[0].text).toContain('متجر ليان، متجر سلمى');
  });

  it('two relays at once send a message once', async () => {
    const buyer = await shopper();
    await f.buy(buyer, s, variant);
    await notify();
    await Promise.all([1, 2, 3, 4].map(() => emails.dispatchOnce()));
    expect(mail.tried).toHaveLength(1);
  });

  // ------------------------------------------------------------ who gets one

  it('no verified email: the in-app notification only', async () => {
    const buyer = await shopper({ email: false });
    await f.buy(buyer, s, variant);
    await flush();
    expect(mail.sent).toHaveLength(0);
    expect(await rowsOf(buyer.userId)).toHaveLength(0);
    expect(
      await prisma.notification.count({
        where: { recipientUserId: buyer.userId, type: 'ORDER_PLACED' },
      }),
    ).toBe(1);
  });

  it('an account closed before the sending gets nothing; a new address gets the mail', async () => {
    const closed = await shopper();
    await f.buy(closed, s, variant);
    const moved = await shopper();
    await f.buy(moved, s, variant);
    await notify();
    await prisma.user.update({
      where: { id: closed.userId },
      data: { deactivatedAt: new Date() },
    });
    const newAddress = `eo-new-${randomUUID().slice(0, 8)}@example.test`;
    await prisma.user.update({
      where: { id: moved.userId },
      data: { email: newAddress, emailNormalized: newAddress },
    });
    await flush();
    expect(mail.sent.map((m) => m.to)).toEqual([newAddress]);
    expect((await rowsOf(closed.userId))[0]).toMatchObject({
      status: 'SKIPPED',
      lastError: 'no_recipient',
    });
  });

  it('erasing an account removes what the email outbox still holds of it', async () => {
    const gone = await shopper();
    const past = new Date(Date.now() - 1000);
    await prisma.user.update({
      where: { id: gone.userId },
      data: { deactivatedAt: past, erasureEligibleAt: past },
    });
    await prisma.emailOutbox.create({
      data: {
        kind: 'email_changed_notice',
        dedupeKey: `test:${randomUUID()}`,
        userId: gone.userId,
        toAddress: gone.email,
        expiresAt: new Date(Date.now() + 3_600_000),
      },
    });
    expect(await app.get(AccountErasureService).erase(gone.userId)).toBe(
      'erased',
    );
    expect(await rowsOf(gone.userId)).toHaveLength(0);
  });

  it('an account in English gets English', async () => {
    const buyer = await shopper({ language: 'en' });
    await f.buy(buyer, s, variant);
    await flush();
    expect(mail.sent[0].subject).toBe('We received your order');
    expect(mail.sent[0].html).toContain('dir="ltr"');
  });

  // ---------------------------------------------------------- the outbox row

  it('keeps ids only: no address, phone, name, code or text', async () => {
    const buyer = await shopper();
    const { branchOrderId } = await f.buy(buyer, s, variant);
    await f.staff(s, s.owner, branchOrderId, 'start-preparation').expect(201);
    await f.prepareAndReady(s, s.owner, branchOrderId);
    await flush();
    const { pickupCode } = await prisma.branchOrder.findUniqueOrThrow({
      where: { id: branchOrderId },
    });
    const rows = await rowsOf(buyer.userId);
    expect(rows).toHaveLength(2);
    const [row] = rows;
    expect(row).toMatchObject({ status: 'SENT', attemptCount: 1 });
    expect(row.sentAt).not.toBeNull();
    const stored = JSON.stringify(rows);
    for (const secret of [
      buyer.email,
      buyer.phone,
      'متجر ليان',
      mail.sent[0].subject,
    ]) {
      expect(stored).not.toContain(secret);
    }
    expect(pickupCode).toMatch(/^\d{6}$/);
    for (const r of rows) {
      expect(Object.values(r)).not.toContain(pickupCode);
    }
  });

  async function dueAgain(userId: string) {
    const [row] = await rowsOf(userId);
    expect(row.status).toBe('PENDING');
    expect(row.availableAt.getTime()).toBeGreaterThan(Date.now());
    // not due yet: nothing happens
    const tried = mail.tried.length;
    await flush();
    expect(mail.tried).toHaveLength(tried);
    await prisma.emailOutbox.update({
      where: { id: row.id },
      data: { availableAt: new Date(Date.now() - 1000) },
    });
    return row;
  }

  it('retries a failure: same provider key after a timeout, a new one after a clear refusal', async () => {
    const buyer = await shopper();
    await f.buy(buyer, s, variant);
    mail.errors = [
      new Error(`timeout while sending to ${buyer.email}`),
      new EmailRefusedError('Brevo refused the message (HTTP 500)'),
    ];
    await flush();
    const first = await dueAgain(buyer.userId);
    expect(first.lastError).toBe('Error');
    await flush();
    const second = await dueAgain(buyer.userId);
    expect(second.lastError).toBe('Brevo refused the message (HTTP 500)');
    await flush();
    const [a, b, c] = mail.tried.map((m) => m.idempotencyKey);
    expect(a).toBe(b);
    expect(c).not.toBe(b);
    expect(mail.sent).toHaveLength(1);
    expect((await rowsOf(buyer.userId))[0]).toMatchObject({
      status: 'SENT',
      attemptCount: 3,
      lastError: null,
    });
  });

  it('gives up after the last attempt', async () => {
    const buyer = await shopper();
    await f.buy(buyer, s, variant);
    mail.errors = Array.from(
      { length: 10 },
      () => new EmailRefusedError('HTTP 400'),
    );
    await flush();
    for (let i = 1; i < EMAIL_MAX_ATTEMPTS; i += 1) {
      await dueAgain(buyer.userId);
      await flush();
    }
    expect(mail.tried).toHaveLength(EMAIL_MAX_ATTEMPTS);
    expect((await rowsOf(buyer.userId))[0].status).toBe('DEAD_LETTER');
  });

  it('picks up a message whose worker died, with the same provider key', async () => {
    const buyer = await shopper();
    await f.buy(buyer, s, variant);
    await notify();
    const [row] = await rowsOf(buyer.userId);
    await prisma.emailOutbox.update({
      where: { id: row.id },
      data: {
        status: 'PROCESSING',
        lockToken: 'dead-worker',
        attemptCount: 1,
        lockedAt: new Date(),
      },
    });
    await flush();
    expect(mail.tried).toHaveLength(0);
    await prisma.emailOutbox.update({
      where: { id: row.id },
      data: { lockedAt: new Date(Date.now() - 10 * 60_000) },
    });
    await flush();
    expect(mail.sent.map((m) => m.idempotencyKey)).toEqual([row.providerKey]);
  });

  it('delivery off, or too late: skipped for good, never released later', async () => {
    const off = await shopper();
    await f.buy(off, s, variant);
    mail.name = 'disabled';
    await flush();
    mail.name = 'fake';
    const late = await shopper();
    await f.buy(late, s, variant);
    await notify();
    await prisma.emailOutbox.updateMany({
      where: { userId: late.userId },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    await flush();
    expect(mail.tried).toHaveLength(0);
    expect((await rowsOf(off.userId))[0]).toMatchObject({
      status: 'SKIPPED',
      lastError: 'delivery_disabled',
    });
    expect((await rowsOf(late.userId))[0]).toMatchObject({
      status: 'SKIPPED',
      lastError: 'expired',
    });
    // the in-app notification does not depend on any of this
    expect(
      await prisma.notification.count({
        where: {
          recipientUserId: { in: [off.userId, late.userId] },
          type: 'ORDER_PLACED',
        },
      }),
    ).toBe(2);
  });
});
