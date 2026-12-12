/**
 * «هوية البريد وتأكيد الحساب - المرحلة الأولى»: email sign-up, sign-in,
 * forgotten password and adding / changing the account email - plus the
 * older phone + password accounts (shopper, store owner, branch employee)
 * still signing in.
 *
 * Email goes through an in-memory FAKE transport (EMAIL_TRANSPORT is
 * overridden): no test talks to Brevo or any other host - global fetch is
 * spied on and must never be called.
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as bcrypt from 'bcryptjs';
import { concatMap } from 'rxjs';
import * as request from 'supertest';
import { AppModule } from '../src/app.module';
import { SmsService } from '../src/auth/sms.service';
import { HttpExceptionFilter } from '../src/common/filters/http-exception.filter';
import {
  EMAIL_TRANSPORT,
  EmailMessage,
  EmailTransport,
} from '../src/email/email-transport';
import { EmailOutboxRelayService } from '../src/email/email-outbox-relay.service';
import { AccountErasureService } from '../src/customers/account-erasure.service';
import { FeatureFlagsService } from '../src/feature-flags/feature-flags.service';
import { PrismaService } from '../src/prisma/prisma.service';
import { RedisService } from '../src/redis/redis.service';
import { createHash, randomInt, randomUUID } from 'crypto';
import { mkdtempSync, readdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { DevOutboxEmailTransport } from '../src/email/dev-outbox-email.transport';

/**
 * No timer runs under test. This plays the email relay after every request
 * (the handler has committed by then), so a test can read what was sent.
 */
function relayAfterEachRequest(app: INestApplication) {
  const relay = app.get(EmailOutboxRelayService);
  app.useGlobalInterceptors({
    intercept: (_ctx, next) =>
      next.handle().pipe(
        concatMap(async (body: unknown) => {
          await relay.dispatchTick();
          return body;
        }),
      ),
  });
}

class FakeEmailTransport implements EmailTransport {
  readonly name = 'fake';
  sent: EmailMessage[] = [];
  failNext = false;

  async send(message: EmailMessage): Promise<void> {
    if (this.failNext) {
      this.failNext = false;
      throw new Error('fake transport refused');
    }
    this.sent.push(message);
  }

  to(address: string): EmailMessage[] {
    return this.sent.filter((m) => m.to === address.toLowerCase());
  }

  lastCode(address: string): string {
    const withCode = this.to(address).filter((m) => m.kind.endsWith('_code'));
    if (withCode.length === 0) {
      throw new Error(`no code was sent to ${address} in this test`);
    }
    const match = /\b(\d{6})\b/.exec(withCode[withCode.length - 1].text);
    if (!match) throw new Error('the message carries no 6-digit code');
    return match[1];
  }
}

let counter = 0;

/** A Palestinian mobile shape (+97056 / +97059) the phone sign-in accepts. */
function legacyPhone(): string {
  return `+97056${randomInt(0, 10_000_000).toString().padStart(7, '0')}`;
}
function uniqueEmail(tag: string): string {
  counter += 1;
  return `ei-${tag}-${Date.now().toString(36)}-${counter}@example.test`;
}

/** A code that is surely not the one sent (differs in its last digit). */
function wrongCode(code: string): string {
  return code.slice(0, 5) + String((Number(code[5]) + 1) % 10);
}

function signupVerifyBody(email: string, code: string) {
  return {
    email,
    code,
    accept_terms: true,
    terms_version: '2026-10-v1',
  };
}

describe('Email identity - phase 1 (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let mail: FakeEmailTransport;
  let fetchSpy: jest.SpyInstance;
  let logged: string[];
  const restore: (() => void)[] = [];

  beforeEach(async () => {
    mail = new FakeEmailTransport();
    fetchSpy = jest.spyOn(global, 'fetch');
    logged = [];
    for (const stream of [process.stdout, process.stderr]) {
      const original = stream.write.bind(stream);
      const spy = jest
        .spyOn(stream, 'write')
        .mockImplementation((chunk: unknown, ...rest: unknown[]) => {
          logged.push(String(chunk));
          return (original as (...a: unknown[]) => boolean)(chunk, ...rest);
        });
      restore.push(() => spy.mockRestore());
    }
    const moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(EMAIL_TRANSPORT)
      .useValue(mail)
      .overrideProvider(SmsService)
      .useValue({ sendOtp: async () => undefined })
      .compile();
    app = moduleFixture.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.useGlobalFilters(new HttpExceptionFilter());
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true }),
    );
    relayAfterEachRequest(app);
    await app.init();
    prisma = app.get(PrismaService);
  });

  afterEach(async () => {
    // no test may reach a real email provider (or any other host)
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
    while (restore.length) restore.pop()!();
    await app.close();
  });

  const http = () => request(app.getHttpServer());

  /** Asserts nothing logged in this test carries any of `secrets`. */
  function expectNotLogged(...secrets: string[]) {
    const all = logged.join('\n');
    for (const s of secrets) expect(all).not.toContain(s);
  }

  async function signUp(email: string, password = 'pass-word-1') {
    await http()
      .post('/api/v1/auth/email/register')
      .send({ email, password })
      .expect(202);
    const code = mail.lastCode(email);
    const res = await http()
      .post('/api/v1/auth/email/register/verify')
      .send(signupVerifyBody(email, code))
      .expect(201);
    return {
      token: res.body.session_token as string,
      userId: res.body.user.id as string,
      code,
    };
  }

  /** An account from before email sign-in: phone + password, no email. */
  async function legacyAccount(password = 'legacy-pass-1') {
    const phone = legacyPhone();
    const user = await prisma.user.create({
      data: {
        phone,
        phoneVerifiedAt: new Date(),
        passwordHash: await bcrypt.hash(password, 4),
      },
    });
    await prisma.customerProfile.create({ data: { userId: user.id } });
    return { phone, password, userId: user.id };
  }

  async function phoneLogin(phone: string, password: string) {
    const res = await http()
      .post('/api/v1/auth/login')
      .send({ phone, password })
      .expect(200);
    return res.body.session_token as string;
  }

  // ------------------------------------------------------------- sign-up

  it('signs up with email + password, confirmed by the emailed code, then signs in with them', async () => {
    const email = uniqueEmail('signup');
    const res = await http()
      .post('/api/v1/auth/email/register')
      .send({ email: `  ${email.toUpperCase()} `, password: 'pass-word-1' })
      .expect(202);
    expect(res.body.status).toBe('CODE_REQUESTED');
    expect(JSON.stringify(res.body)).not.toMatch(/\d{6}/);

    // no account before the code
    expect(await prisma.user.count({ where: { emailNormalized: email } })).toBe(
      0,
    );
    expect(mail.to(email)).toHaveLength(1);
    expect(mail.to(email)[0].kind).toBe('signup_code');
    const code = mail.lastCode(email);

    const verified = await http()
      .post('/api/v1/auth/email/register/verify')
      .send(signupVerifyBody(email, code))
      .expect(201);
    expect(verified.body.session_token).toEqual(expect.any(String));
    expect(verified.body.user.email_verified).toBe(true);

    const user = await prisma.user.findUniqueOrThrow({
      where: { emailNormalized: email },
    });
    expect(user.phone).toBeNull();
    expect(user.emailVerifiedAt).not.toBeNull();

    const me = await http()
      .get('/api/v1/customers/me')
      .set('Authorization', `Bearer ${verified.body.session_token}`)
      .expect(200);
    expect(me.body).toMatchObject({
      email_verified: true,
      needs_email: false,
      phone: null,
    });

    // normal sign-in: no code is sent
    const before = mail.sent.length;
    const login = await http()
      .post('/api/v1/auth/email/login')
      .send({ email: email.toUpperCase(), password: 'pass-word-1' })
      .expect(200);
    expect(login.body.session_token).toEqual(expect.any(String));
    expect(mail.sent.length).toBe(before);

    // the raw code is stored nowhere and logged nowhere
    const rows = await prisma.emailCode.findMany({ where: { email } });
    expect(JSON.stringify(rows)).not.toContain(code);
    expectNotLogged(code);
    const audit = await prisma.auditLog.findMany({
      where: { entityId: user.id },
    });
    expect(audit.map((a) => a.action)).toEqual(
      expect.arrayContaining(['user.registered_with_email', 'user.login']),
    );
    expect(JSON.stringify(audit)).not.toContain(code);
    expect(JSON.stringify(audit)).not.toContain(email);
  });

  it('refuses sign-in before the email is confirmed (told only to the password holder)', async () => {
    const email = uniqueEmail('unverified');
    await http()
      .post('/api/v1/auth/email/register')
      .send({ email, password: 'pass-word-1' })
      .expect(202);
    const right = await http()
      .post('/api/v1/auth/email/login')
      .send({ email, password: 'pass-word-1' })
      .expect(403);
    expect(right.body.error.code).toBe('EMAIL_NOT_VERIFIED');
    const wrong = await http()
      .post('/api/v1/auth/email/login')
      .send({ email, password: 'another-pass' })
      .expect(400);
    expect(wrong.body.error.code).toBe('INVALID_CREDENTIALS');
    const nobody = await http()
      .post('/api/v1/auth/email/login')
      .send({ email: uniqueEmail('nobody'), password: 'pass-word-1' })
      .expect(400);
    expect(nobody.body.error.code).toBe(wrong.body.error.code);
    expect(nobody.body.error.message).toBe(wrong.body.error.message);
  });

  it('requires the current published terms before an email code can create an account', async () => {
    const email = uniqueEmail('legal');
    await http()
      .post('/api/v1/auth/email/register')
      .send({ email, password: 'pass-word-1' })
      .expect(202);
    const code = mail.lastCode(email);

    const refused = await http()
      .post('/api/v1/auth/email/register/verify')
      .send({ email, code })
      .expect(400);
    expect(refused.body.error.code).toBe('LEGAL_ACCEPTANCE_REQUIRED');
    expect(await prisma.user.count({ where: { emailNormalized: email } })).toBe(
      0,
    );

    // Consent is checked before consuming the code, so correcting the form
    // does not force the shopper to request another email.
    await http()
      .post('/api/v1/auth/email/register/verify')
      .send(signupVerifyBody(email, code))
      .expect(201);
  });

  it('rejects a wrong code, an expired code and a used code', async () => {
    const email = uniqueEmail('codes');
    await http()
      .post('/api/v1/auth/email/register')
      .send({ email, password: 'pass-word-1' })
      .expect(202);
    const code = mail.lastCode(email);

    const wrong = await http()
      .post('/api/v1/auth/email/register/verify')
      .send(signupVerifyBody(email, wrongCode(code)))
      .expect(400);
    expect(wrong.body.error.code).toBe('EMAIL_CODE_INVALID');
    expect(JSON.stringify(wrong.body)).not.toContain(code);

    // expired
    await prisma.emailCode.updateMany({
      where: { email, consumedAt: null },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const expired = await http()
      .post('/api/v1/auth/email/register/verify')
      .send(signupVerifyBody(email, code))
      .expect(409);
    expect(expired.body.error.code).toBe('EMAIL_CODE_EXPIRED');

    // a new code (resend keeps the chosen password) works once
    await http()
      .post('/api/v1/auth/email/register/resend')
      .send({ email })
      .expect(202);
    const fresh = mail.lastCode(email);
    await http()
      .post('/api/v1/auth/email/register/verify')
      .send(signupVerifyBody(email, fresh))
      .expect(201);
    const used = await http()
      .post('/api/v1/auth/email/register/verify')
      .send(signupVerifyBody(email, fresh))
      .expect(400);
    expect(used.body.error.code).toBe('EMAIL_CODE_INVALID');
    await http()
      .post('/api/v1/auth/email/login')
      .send({ email, password: 'pass-word-1' })
      .expect(200);
  });

  it('stops a code after 5 wrong tries, even when the right code comes next', async () => {
    const email = uniqueEmail('attempts');
    await http()
      .post('/api/v1/auth/email/register')
      .send({ email, password: 'pass-word-1' })
      .expect(202);
    const code = mail.lastCode(email);
    for (let i = 0; i < 5; i++) {
      await http()
        .post('/api/v1/auth/email/register/verify')
        .send(signupVerifyBody(email, wrongCode(code)))
        .expect(400);
    }
    const blocked = await http()
      .post('/api/v1/auth/email/register/verify')
      .send(signupVerifyBody(email, code))
      .expect(429);
    expect(blocked.body.error.code).toBe('EMAIL_CODE_TOO_MANY_ATTEMPTS');
  });

  it('a sign-up with an already registered email sends nothing and records nothing, with the same answer', async () => {
    const email = uniqueEmail('dup');
    const { userId } = await signUp(email);
    const userBefore = await prisma.user.findUniqueOrThrow({
      where: { id: userId },
    });
    const codesBefore = await prisma.emailCode.count({ where: { email } });
    const outboxBefore = await prisma.emailOutbox.count();
    const auditBefore = await prisma.auditLog.count();
    mail.sent = [];

    // repeated tries (the sign-up code was the 1st of the 3 per-address codes)
    const answers = [];
    for (const password of ['other-pass-2', 'other-pass-3']) {
      const res = await http()
        .post('/api/v1/auth/email/register')
        .send({ email: email.toUpperCase(), password })
        .expect(202);
      answers.push(res.body);
    }
    const fresh = await http()
      .post('/api/v1/auth/email/register')
      .send({ email: uniqueEmail('dup-fresh'), password: 'other-pass-2' })
      .expect(202);
    for (const a of answers) expect(a).toEqual(fresh.body);

    // nothing sent to anyone but the fresh address
    expect(mail.to(email)).toHaveLength(0);
    expect(mail.sent.map((m) => m.kind)).toEqual(['signup_code']);
    // no new code / pending sign-up, no audit row, the account untouched
    expect(await prisma.emailCode.count({ where: { email } })).toBe(
      codesBefore,
    );
    expect(
      await prisma.emailCode.count({ where: { email, consumedAt: null } }),
    ).toBe(0);
    expect(await prisma.auditLog.count()).toBe(auditBefore);
    // one outbox row: the fresh address's code, nothing for this one
    expect(await prisma.emailOutbox.count()).toBe(outboxBefore + 1);
    const userAfter = await prisma.user.findUniqueOrThrow({
      where: { id: userId },
    });
    expect(userAfter.passwordHash).toBe(userBefore.passwordHash);
    expect(await prisma.user.count({ where: { emailNormalized: email } })).toBe(
      1,
    );
    // the other passwords never became a way in
    await http()
      .post('/api/v1/auth/email/login')
      .send({ email, password: 'other-pass-2' })
      .expect(400);
  });

  it('a sign-up with an already registered email writes no local outbox file', async () => {
    const email = uniqueEmail('dup-outbox');
    await signUp(email);
    const dir = mkdtempSync(join(tmpdir(), 'ei-outbox-'));
    const outboxApp = await (
      await Test.createTestingModule({ imports: [AppModule] })
        .overrideProvider(EMAIL_TRANSPORT)
        .useValue(new DevOutboxEmailTransport(dir))
        .overrideProvider(SmsService)
        .useValue({ sendOtp: async () => undefined })
        .compile()
    )
      .createNestApplication()
      .setGlobalPrefix('api/v1')
      .useGlobalFilters(new HttpExceptionFilter())
      .useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }))
      .init();
    try {
      for (let i = 0; i < 2; i++) {
        await request(outboxApp.getHttpServer())
          .post('/api/v1/auth/email/register')
          .send({ email, password: `other-pass-${i}` })
          .expect(202);
      }
      await outboxApp.get(EmailOutboxRelayService).dispatchTick();
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      await outboxApp.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // ----------------------------------------------------- forgotten password

  it('resets a forgotten password by an emailed code, ending the older sessions', async () => {
    const email = uniqueEmail('reset');
    const { token: oldToken } = await signUp(email);

    const res = await http()
      .post('/api/v1/auth/email/password/reset-request')
      .send({ email })
      .expect(202);
    const unknown = await http()
      .post('/api/v1/auth/email/password/reset-request')
      .send({ email: uniqueEmail('reset-nobody') })
      .expect(202);
    expect(res.body).toEqual(unknown.body);
    expect(mail.to(email).at(-1)!.kind).toBe('password_reset_code');
    const code = mail.lastCode(email);

    await http()
      .post('/api/v1/auth/email/password/reset-confirm')
      .send({ email, code: wrongCode(code), new_password: 'new-pass-9' })
      .expect(400);
    const done = await http()
      .post('/api/v1/auth/email/password/reset-confirm')
      .send({ email, code, new_password: 'new-pass-9' })
      .expect(200);
    expect(done.body.session_token).toEqual(expect.any(String));

    await http()
      .get('/api/v1/customers/me')
      .set('Authorization', `Bearer ${oldToken}`)
      .expect(401);
    await http()
      .post('/api/v1/auth/email/login')
      .send({ email, password: 'pass-word-1' })
      .expect(400);
    await http()
      .post('/api/v1/auth/email/login')
      .send({ email, password: 'new-pass-9' })
      .expect(200);
    await http()
      .post('/api/v1/auth/email/password/reset-confirm')
      .send({ email, code, new_password: 'again-pass-9' })
      .expect(400);
    expectNotLogged(code);
  });

  // -------------------------------------------------------- changing email

  it('changes the email after proving the new one; the old address gets a notice without a code', async () => {
    const oldEmail = uniqueEmail('change-old');
    const newEmail = uniqueEmail('change-new');
    const { token, userId } = await signUp(oldEmail);
    mail.sent = [];
    const auth = { Authorization: `Bearer ${token}` };

    const bad = await http()
      .post('/api/v1/auth/email/set/request')
      .set(auth)
      .send({ email: newEmail, current_password: 'wrong-pass' })
      .expect(400);
    expect(bad.body.error.code).toBe('PASSWORD_INCORRECT');
    expect(mail.sent).toHaveLength(0);

    await http()
      .post('/api/v1/auth/email/set/request')
      .set(auth)
      .send({ email: newEmail, current_password: 'pass-word-1' })
      .expect(202);
    const status = await http()
      .get('/api/v1/auth/email/status')
      .set(auth)
      .expect(200);
    expect(status.body).toMatchObject({
      email: oldEmail,
      email_verified: true,
      pending_email: newEmail,
    });
    const code = mail.lastCode(newEmail);
    // still the old one until the code is confirmed
    await http()
      .post('/api/v1/auth/email/login')
      .send({ email: newEmail, password: 'pass-word-1' })
      .expect(400);

    await http()
      .post('/api/v1/auth/email/set/confirm')
      .set(auth)
      .send({ code: wrongCode(code) })
      .expect(400);
    const ok = await http()
      .post('/api/v1/auth/email/set/confirm')
      .set(auth)
      .send({ code })
      .expect(200);
    expect(ok.body).toEqual({ email: newEmail, email_verified: true });

    const notice = mail.to(oldEmail);
    expect(notice).toHaveLength(1);
    expect(notice[0].kind).toBe('email_changed_notice');
    expect(notice[0].text).not.toContain(newEmail);
    expect(notice[0].text).not.toContain(code);
    expect(notice[0].text).not.toMatch(/\b\d{6}\b/);

    await http()
      .post('/api/v1/auth/email/login')
      .send({ email: oldEmail, password: 'pass-word-1' })
      .expect(400);
    await http()
      .post('/api/v1/auth/email/login')
      .send({ email: newEmail, password: 'pass-word-1' })
      .expect(200);
    await http()
      .post('/api/v1/auth/email/set/confirm')
      .set(auth)
      .send({ code })
      .expect(400);

    const audit = await prisma.auditLog.findMany({
      where: { entityId: userId, action: 'user.email_changed' },
    });
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit)).not.toContain(newEmail);
    expect(JSON.stringify(audit)).not.toContain(oldEmail);
    expectNotLogged(code);
  });

  it("cannot take another account's verified email", async () => {
    const taken = uniqueEmail('taken');
    await signUp(taken);
    const { token } = await signUp(uniqueEmail('taker'));
    mail.sent = [];
    const res = await http()
      .post('/api/v1/auth/email/set/request')
      .set('Authorization', `Bearer ${token}`)
      .send({ email: taken, current_password: 'pass-word-1' })
      .expect(202);
    expect(res.body.status).toBe('CODE_REQUESTED');
    expect(mail.to(taken)).toHaveLength(1);
    expect(mail.to(taken)[0].kind).toBe('address_in_use_notice');
    await http()
      .post('/api/v1/auth/email/set/confirm')
      .set('Authorization', `Bearer ${token}`)
      .send({ code: '123456' })
      .expect(400);
  });

  it('a failed delivery is retried later with a code that works; the request never waits for it', async () => {
    const { token } = await signUp(uniqueEmail('fail'));
    const auth = { Authorization: `Bearer ${token}` };
    const email = uniqueEmail('fail-new');
    mail.failNext = true;
    await http()
      .post('/api/v1/auth/email/set/request')
      .set(auth)
      .send({ email, current_password: 'pass-word-1' })
      .expect(202);
    expect(mail.to(email)).toHaveLength(0);
    const code = await prisma.emailCode.findFirstOrThrow({ where: { email } });
    const row = await prisma.emailOutbox.findUniqueOrThrow({
      where: { dedupeKey: `code:${code.id}` },
    });
    expect(row).toMatchObject({ status: 'PENDING', attemptCount: 1 });
    expect(row.availableAt.getTime()).toBeGreaterThan(Date.now());

    await prisma.emailOutbox.update({
      where: { id: row.id },
      data: { availableAt: new Date(Date.now() - 1000) },
    });
    await app.get(EmailOutboxRelayService).dispatchTick();
    await http()
      .post('/api/v1/auth/email/set/confirm')
      .set(auth)
      .send({ code: mail.lastCode(email) })
      .expect(200);
  });

  // ---------------------------------------------------- final erasure

  /** Closes the account the real way (DELETE /customers/me). */
  async function closeAccount(token: string) {
    await http()
      .delete('/api/v1/customers/me')
      .set('Authorization', `Bearer ${token}`)
      .set('Idempotency-Key', `ei-close-${randomUUID()}`)
      .expect(200);
  }

  /**
   * The erasure sweep, as its timer runs it (flag on for this app only),
   * once the 30-day window of `userId` is over. The window is moved to
   * 2000-01-01 and the sweep runs "on 2000-01-02", so it never picks an
   * account of another suite (only one an earlier, failed run of these
   * tests left behind).
   */
  async function sweepErasure(userId: string) {
    const flags = app.get(FeatureFlagsService);
    const isEnabled = flags.isEnabled.bind(flags);
    jest
      .spyOn(flags, 'isEnabled')
      .mockImplementation(async (key) =>
        key === 'account_erasure_sweep_enabled' ? true : isEnabled(key),
      );
    const longAgo = new Date('2000-01-01T00:00:00Z');
    await prisma.user.update({
      where: { id: userId },
      data: { erasureEligibleAt: longAgo },
    });
    expect(
      await app
        .get(AccountErasureService)
        .runOnce(new Date('2000-01-02T00:00:00Z')),
    ).toBeGreaterThanOrEqual(1);
    const { erasedAt } = await prisma.user.findUniqueOrThrow({
      where: { id: userId },
    });
    expect(erasedAt).not.toBeNull();
  }

  /** The per-address code limit, as if its 15-minute window had passed. */
  async function forgetAddressLimit(email: string) {
    const hash = createHash('sha256').update(email).digest('hex');
    await app.get(RedisService).del(`email_rl:request:${hash}`);
  }

  it('a final erasure ends the email identity: the address registers a new account, the old one never works again, nothing queued for it goes out', async () => {
    // 1. an account with a confirmed email
    const email = uniqueEmail('erased');
    const left = uniqueEmail('erased-left');
    const old = await signUp(email, 'old-pass-word-1');

    // still queued for it when it closes: a reset code whose delivery
    // failed (retried later), and a notice to an address it had left
    mail.failNext = true;
    await http()
      .post('/api/v1/auth/email/password/reset-request')
      .send({ email })
      .expect(202);
    const notice = await prisma.emailOutbox.create({
      data: {
        kind: 'email_changed_notice',
        dedupeKey: `test:${randomUUID()}`,
        userId: old.userId,
        toAddress: left,
        availableAt: new Date(Date.now() + 3_600_000),
        expiresAt: new Date(Date.now() + 7_200_000),
      },
    });
    const queued = await prisma.emailOutbox.findMany({
      where: { userId: old.userId, status: 'PENDING' },
      select: { id: true, emailCodeId: true },
    });
    expect(queued).toHaveLength(2);
    const oldCodeIds = (
      await prisma.emailCode.findMany({
        where: { OR: [{ userId: old.userId }, { email }] },
        select: { id: true },
      })
    ).map((c) => c.id);
    expect(oldCodeIds.length).toBeGreaterThanOrEqual(2); // sign-up + reset

    // 2. the final erasure, the real way: closed by her, then the sweep
    await closeAccount(old.token);
    await sweepErasure(old.userId);
    const gone = await prisma.user.findUniqueOrThrow({
      where: { id: old.userId },
    });
    expect(gone).toMatchObject({
      email: null,
      emailNormalized: null,
      emailVerifiedAt: null,
    });
    expect(gone.erasedAt).not.toBeNull();
    // her queue and codes are gone; a late relay finds nothing to send
    expect(
      await prisma.emailOutbox.count({
        where: { id: { in: [...queued.map((q) => q.id), notice.id] } },
      }),
    ).toBe(0);
    expect(
      await prisma.emailOutbox.count({ where: { userId: old.userId } }),
    ).toBe(0);
    expect(
      await prisma.emailCode.count({ where: { id: { in: oldCodeIds } } }),
    ).toBe(0);
    mail.sent = [];
    await app.get(EmailOutboxRelayService).dispatchTick();
    expect(mail.to(email)).toHaveLength(0);
    expect(mail.to(left)).toHaveLength(0);

    // 3. sign-in and a reset on the address: the safe, general answers
    const unknown = uniqueEmail('never-registered');
    const loginOld = await http()
      .post('/api/v1/auth/email/login')
      .send({ email, password: 'old-pass-word-1' })
      .expect(400);
    const loginUnknown = await http()
      .post('/api/v1/auth/email/login')
      .send({ email: unknown, password: 'old-pass-word-1' })
      .expect(400);
    expect(loginOld.body.error.code).toBe('INVALID_CREDENTIALS');
    expect(loginOld.body.error.code).toBe(loginUnknown.body.error.code);
    expect(loginOld.body.error.message).toBe(loginUnknown.body.error.message);
    const resetOld = await http()
      .post('/api/v1/auth/email/password/reset-request')
      .send({ email })
      .expect(202);
    const resetUnknown = await http()
      .post('/api/v1/auth/email/password/reset-request')
      .send({ email: unknown })
      .expect(202);
    expect(resetOld.body).toEqual(resetUnknown.body);
    expect(mail.to(email)).toHaveLength(0);
    expect(
      await prisma.emailCode.count({ where: { userId: old.userId } }),
    ).toBe(0);

    // 4. a new account with the same address: confirmed, then signed in
    await forgetAddressLimit(email);
    const fresh = await signUp(email, 'new-pass-word-2');
    expect(fresh.userId).not.toBe(old.userId);
    await http()
      .post('/api/v1/auth/email/login')
      .send({ email, password: 'new-pass-word-2' })
      .expect(200);
    // the old password is not a way into the new account
    await http()
      .post('/api/v1/auth/email/login')
      .send({ email, password: 'old-pass-word-1' })
      .expect(400);
    expect(await prisma.user.count({ where: { emailNormalized: email } })).toBe(
      1,
    );

    // 5. after the erasure: only the new account's sign-up code was sent
    expect(mail.to(email).map((m) => m.kind)).toEqual(['signup_code']);
    expect(mail.to(left)).toHaveLength(0);
    expect(
      await prisma.emailOutbox.count({ where: { userId: old.userId } }),
    ).toBe(0);
    // no address in the old account's audit trail, the queue or the logs
    const audit = await prisma.auditLog.findMany({
      where: {
        OR: [{ entityId: old.userId }, { actorId: old.userId }],
      },
    });
    expect(audit.map((a) => a.action)).toContain('user.erased');
    const stored = JSON.stringify(audit);
    for (const address of [email, left]) {
      expect(stored).not.toContain(address);
      expect(
        await prisma.emailOutbox.count({ where: { toAddress: address } }),
      ).toBe(0);
    }
    expectNotLogged(email, left);
  });

  it('a relay that picked an email up before the erasure does not send it after', async () => {
    const email = uniqueEmail('erased-race');
    const left = uniqueEmail('erased-race-left');
    const acct = await signUp(email);
    await closeAccount(acct.token);
    // the oldest due row, so this relay claims it first
    const row = await prisma.emailOutbox.create({
      data: {
        kind: 'email_changed_notice',
        dedupeKey: `test:${randomUUID()}`,
        userId: acct.userId,
        toAddress: left,
        availableAt: new Date('2000-01-01T00:00:00Z'),
        expiresAt: new Date(Date.now() + 3_600_000),
      },
    });
    const relay = app.get(EmailOutboxRelayService);
    // the erasure commits after the message is written, before it is sent
    type Compose = (r: { id: string }) => Promise<unknown>;
    const internals = relay as unknown as { compose: Compose };
    const compose = internals.compose.bind(relay);
    const seen: string[] = [];
    jest
      .spyOn(internals, 'compose')
      .mockImplementation(async (r: { id: string }) => {
        const message = await compose(r);
        if (r.id === row.id) {
          seen.push(r.id);
          await sweepErasure(acct.userId);
        }
        return message;
      });
    mail.sent = [];
    await relay.dispatchOnce();
    expect(seen).toEqual([row.id]);
    expect(mail.to(left)).toHaveLength(0);
    expect(mail.to(email)).toHaveLength(0);
    expect(await prisma.emailOutbox.count({ where: { id: row.id } })).toBe(0);
  });

  // ------------------------------------------------------------ rate limits

  it('limits code requests per address, with the same answer shape', async () => {
    const email = uniqueEmail('limit');
    for (let i = 0; i < 3; i++) {
      await http()
        .post('/api/v1/auth/email/password/reset-request')
        .send({ email })
        .expect(202);
    }
    const limited = await http()
      .post('/api/v1/auth/email/password/reset-request')
      .send({ email })
      .expect(429);
    expect(limited.body.error.code).toBe('EMAIL_RATE_LIMITED');
  });

  it('gives an address with an account the very same per-address limit', async () => {
    const real = uniqueEmail('limit-real');
    // the sign-up code was the first of its 3 codes
    await signUp(real);
    for (let i = 0; i < 2; i++) {
      await http()
        .post('/api/v1/auth/email/password/reset-request')
        .send({ email: real })
        .expect(202);
    }
    const realLimited = await http()
      .post('/api/v1/auth/email/password/reset-request')
      .send({ email: real })
      .expect(429);
    expect(realLimited.body.error.code).toBe('EMAIL_RATE_LIMITED');
  });

  it('limits code requests per IP across addresses', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      const res = await http()
        .post('/api/v1/auth/email/register')
        .send({ email: uniqueEmail(`ip-${i}`), password: 'pass-word-1' });
      statuses.push(res.status);
    }
    expect(statuses.slice(0, 5)).toEqual([202, 202, 202, 202, 202]);
    expect(statuses[5]).toBe(429);
  });

  // ------------------------------------------------------ older accounts

  it('an older phone shopper still signs in by phone, is asked for an email, and can add one', async () => {
    const legacy = await legacyAccount();
    const token = await phoneLogin(legacy.phone, legacy.password);
    const auth = { Authorization: `Bearer ${token}` };

    const me = await http().get('/api/v1/customers/me').set(auth).expect(200);
    expect(me.body).toMatchObject({
      phone: legacy.phone,
      email_verified: false,
      needs_email: true,
    });
    const status = await http()
      .get('/api/v1/auth/email/status')
      .set(auth)
      .expect(200);
    expect(status.body).toMatchObject({
      email: null,
      needs_email: true,
      has_phone_sign_in: true,
    });

    const email = uniqueEmail('legacy');
    await http()
      .post('/api/v1/auth/email/set/request')
      .set(auth)
      .send({ email, current_password: legacy.password })
      .expect(202);
    await http()
      .post('/api/v1/auth/email/set/confirm')
      .set(auth)
      .send({ code: mail.lastCode(email) })
      .expect(200);
    // first email: no "changed" notice anywhere
    expect(mail.sent.some((m) => m.kind === 'email_changed_notice')).toBe(
      false,
    );
    const after = await prisma.auditLog.findMany({
      where: { entityId: legacy.userId, action: 'user.email_added' },
    });
    expect(after).toHaveLength(1);

    // both ways in now work; the phone is untouched
    await phoneLogin(legacy.phone, legacy.password);
    await http()
      .post('/api/v1/auth/email/login')
      .send({ email, password: legacy.password })
      .expect(200);
    const user = await prisma.user.findUniqueOrThrow({
      where: { id: legacy.userId },
    });
    expect(user.phone).toBe(legacy.phone);
  });

  it('an older store owner and branch employee still sign in by phone and see their workspaces', async () => {
    const owner = await legacyAccount();
    const employee = await legacyAccount();
    const vendor = await prisma.vendor.create({
      data: {
        slug: `ei-store-${Date.now().toString(36)}-${++counter}`,
        legalName: `EI ${counter}`,
        displayName: 'متجر',
        status: 'ACTIVE',
        subscriptionStatus: 'ACTIVE',
      },
    });
    const branch = await prisma.storeBranch.create({
      data: {
        vendorId: vendor.id,
        name: `EI branch ${counter}`,
        isPhysical: true,
        verificationStatus: 'APPROVED',
      },
    });
    await prisma.vendorUser.create({
      data: { userId: owner.userId, vendorId: vendor.id, role: 'OWNER' },
    });
    await prisma.vendorUser.create({
      data: {
        userId: employee.userId,
        vendorId: vendor.id,
        role: 'BRANCH_EMPLOYEE',
        branchId: branch.id,
      },
    });

    for (const [who, role] of [
      [owner, 'OWNER'],
      [employee, 'BRANCH_EMPLOYEE'],
    ] as const) {
      const token = await phoneLogin(who.phone, who.password);
      const ws = await http()
        .get('/api/v1/me/workspaces')
        .set('Authorization', `Bearer ${token}`)
        .expect(200);
      expect(ws.body.workspaces).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'vendor',
            vendor_id: vendor.id,
            role,
          }),
        ]),
      );
    }
  });
});
