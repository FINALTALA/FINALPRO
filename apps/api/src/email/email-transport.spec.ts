import { BrevoEmailTransport, parseSender } from './brevo-email.transport';
import { DisabledEmailTransport } from './disabled-email.transport';
import { DevOutboxEmailTransport } from './dev-outbox-email.transport';
import { selectEmailTransport } from './email-transport.factory';
import {
  EmailRefusedError,
  maskEmail,
  OrderEmailKind,
} from './email-transport';
import { identityEmails } from './identity-emails';
import { orderEmail } from './order-emails';

const quietLogger = () => ({ log: jest.fn(), error: jest.fn() });

describe('selectEmailTransport', () => {
  const key = 'xkeysib-test-not-a-real-key';

  it('is disabled by default (no variables)', () => {
    expect(selectEmailTransport({}, quietLogger())).toBeInstanceOf(
      DisabledEmailTransport,
    );
  });

  it('is always disabled under NODE_ENV=test, even with Brevo fully configured', () => {
    const t = selectEmailTransport(
      {
        NODE_ENV: 'test',
        EMAIL_DELIVERY_ENABLED: 'true',
        BREVO_API_KEY: key,
        EMAIL_FROM: 'Shop <noreply@example.test>',
      },
      quietLogger(),
    );
    expect(t).toBeInstanceOf(DisabledEmailTransport);
  });

  it('needs EMAIL_DELIVERY_ENABLED=true for Brevo - a key alone sends nothing', () => {
    const t = selectEmailTransport(
      { BREVO_API_KEY: key, EMAIL_FROM: 'noreply@example.test' },
      quietLogger(),
    );
    expect(t).toBeInstanceOf(DisabledEmailTransport);
  });

  it('uses Brevo only when enabled with a key and a sender', () => {
    const t = selectEmailTransport(
      {
        EMAIL_DELIVERY_ENABLED: 'true',
        BREVO_API_KEY: key,
        EMAIL_FROM: 'noreply@example.test',
      },
      quietLogger(),
    );
    expect(t).toBeInstanceOf(BrevoEmailTransport);
  });

  it('stays disabled when enabled but a variable is missing, naming it - never a value', () => {
    const logger = quietLogger();
    const t = selectEmailTransport(
      { EMAIL_DELIVERY_ENABLED: 'true', BREVO_API_KEY: key },
      logger,
    );
    expect(t).toBeInstanceOf(DisabledEmailTransport);
    const said = JSON.stringify([
      logger.log.mock.calls,
      logger.error.mock.calls,
    ]);
    expect(said).toContain('EMAIL_FROM');
    expect(said).not.toContain(key);
  });

  it('uses the local outbox only outside production', () => {
    expect(
      selectEmailTransport({ EMAIL_DEV_OUTBOX_DIR: 'C:/tmp/x' }, quietLogger()),
    ).toBeInstanceOf(DevOutboxEmailTransport);
    expect(
      selectEmailTransport(
        { EMAIL_DEV_OUTBOX_DIR: 'C:/tmp/x', NODE_ENV: 'production' },
        quietLogger(),
      ),
    ).toBeInstanceOf(DisabledEmailTransport);
  });
});

describe('BrevoEmailTransport (fetch mocked - nothing leaves the process)', () => {
  const message = identityEmails.signupCode('buyer@example.test', '482913', 10);

  it('posts one transactional message with the key in the api-key header only', async () => {
    const fetchImpl = jest.fn().mockResolvedValue({ ok: true, status: 201 });
    await new BrevoEmailTransport(
      'secret-key',
      'Shop <noreply@example.test>',
      fetchImpl as unknown as typeof fetch,
    ).send(message);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://api.brevo.com/v3/smtp/email');
    expect(init.method).toBe('POST');
    expect(init.headers['api-key']).toBe('secret-key');
    expect(init.body).not.toContain('secret-key');
    const body = JSON.parse(init.body);
    expect(body.sender).toEqual({
      name: 'Shop',
      email: 'noreply@example.test',
    });
    expect(body.to).toEqual([{ email: 'buyer@example.test' }]);
    expect(body.textContent).toContain('482913');
  });

  it('reports a refusal by HTTP status only - no key, code or body', async () => {
    const fetchImpl = jest.fn().mockResolvedValue({
      ok: false,
      status: 401,
      text: async () => 'key not found secret-key',
    });
    const err = await new BrevoEmailTransport(
      'secret-key',
      'noreply@example.test',
      fetchImpl as unknown as typeof fetch,
    )
      .send(message)
      .catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe('Brevo refused the message (HTTP 401)');
  });

  it('parses the sender', () => {
    expect(parseSender('noreply@example.test')).toEqual({
      email: 'noreply@example.test',
    });
    expect(parseSender('متجر <a@example.test>')).toEqual({
      name: 'متجر',
      email: 'a@example.test',
    });
  });
});

describe('BrevoEmailTransport idempotency key', () => {
  const order = {
    kind: 'order_sent' as const,
    to: 'buyer@example.test',
    subject: 's',
    text: 't',
    html: 'h',
    idempotencyKey: 'b2c3d4e5-f6a7-4b2c-9d3e-4f5a6b7c8d9e',
  };
  const transport = (status: number, body: unknown) => {
    const fetchImpl = jest.fn().mockResolvedValue({
      ok: status < 300,
      status,
      json: async () => body,
    });
    return {
      fetchImpl,
      t: new BrevoEmailTransport(
        'k',
        'noreply@example.test',
        fetchImpl as unknown as typeof fetch,
      ),
    };
  };

  it('is passed on, and order mail is tagged as order mail', async () => {
    const { t, fetchImpl } = transport(201, {});
    await t.send(order);
    const body = JSON.parse(fetchImpl.mock.calls[0][1].body);
    expect(body.headers).toEqual({ idempotencyKey: order.idempotencyKey });
    expect(body.tags).toEqual(['order']);
  });

  it('a repeat the provider already accepted counts as sent; any other refusal does not', async () => {
    await transport(400, { code: 'duplicate_parameter' }).t.send(order);
    await expect(
      transport(400, { code: 'invalid_parameter' }).t.send(order),
    ).rejects.toBeInstanceOf(EmailRefusedError);
    await expect(
      transport(400, { code: 'duplicate_parameter' }).t.send({
        ...order,
        idempotencyKey: undefined,
      }),
    ).rejects.toBeInstanceOf(EmailRefusedError);
  });
});

describe('order emails', () => {
  const kinds: OrderEmailKind[] = [
    'order_placed',
    'order_ready_for_pickup',
    'order_sent',
    'order_confirm_receipt',
    'order_cancelled',
    'order_item_cancelled',
    'order_delivery_failed',
    'order_refund_approved',
    'order_refund_automatic',
  ];
  const before = process.env.WEB_PUBLIC_BASE_URL;
  afterEach(() => {
    if (before === undefined) delete process.env.WEB_PUBLIC_BASE_URL;
    else process.env.WEB_PUBLIC_BASE_URL = before;
  });
  const make = (kind: OrderEmailKind, language: 'ar' | 'en') =>
    orderEmail({
      kind,
      to: 'a@example.test',
      stores: ['متجر <b>'],
      branchOrderId: 'order-1',
      language,
    });

  it('every kind names the store, escapes it, and links to the configured site', () => {
    process.env.WEB_PUBLIC_BASE_URL = 'https://shop.example.test/';
    for (const kind of kinds) {
      for (const language of ['ar', 'en'] as const) {
        const m = make(kind, language);
        expect(m.text).toContain('متجر <b>');
        expect(m.html).not.toContain('<b>');
        expect(m.html).toContain(language === 'ar' ? 'dir="rtl"' : 'dir="ltr"');
        expect(m.text).toContain(
          'https://shop.example.test/cart?tab=orders&order=order-1',
        );
      }
    }
  });

  it('carries no link at all when the site address is missing or unusable', () => {
    for (const value of ['', 'not a url', 'javascript:alert(1)']) {
      process.env.WEB_PUBLIC_BASE_URL = value;
      const m = make('order_sent', 'ar');
      expect(m.text + m.html).not.toMatch(/href|localhost|https?:/);
    }
  });
});

describe('identity emails', () => {
  it('masks addresses for logs', () => {
    expect(maskEmail('someone@example.test')).not.toContain('someone');
  });

  it('notices carry no code and no other address', () => {
    for (const m of [
      identityEmails.emailChangedNotice('old@example.test'),
      identityEmails.addressInUseNotice('taken@example.test'),
    ]) {
      expect(m.text).not.toMatch(/\b\d{6}\b/);
      expect(m.html).not.toMatch(/\b\d{6}\b/);
      expect(m.text).not.toMatch(/https?:\/\//);
    }
  });

  it('never mentions SMS or a text message', () => {
    const all = [
      identityEmails.signupCode('a@example.test', '111111', 10),
      identityEmails.passwordResetCode('a@example.test', '111111', 10),
      identityEmails.emailSetCode('a@example.test', '111111', 10),
      identityEmails.emailChangedNotice('a@example.test'),
      identityEmails.addressInUseNotice('a@example.test'),
    ];
    for (const m of all) {
      expect(`${m.subject} ${m.text}`).not.toMatch(/SMS|رسالة نصية/i);
    }
  });
});
