import { Injectable } from '@nestjs/common';
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'crypto';
import {
  EmailCode,
  EmailCodePurpose,
  Prisma,
} from '../../generated/prisma/client';
import { enqueueCodeEmail } from '../email/email-outbox';
import { PrismaService } from '../prisma/prisma.service';

/** A code lives 10 minutes and allows 5 wrong tries. */
export const EMAIL_CODE_TTL_MINUTES = 10;
export const EMAIL_CODE_MAX_ATTEMPTS = 5;

function hashCode(code: string, salt: string): string {
  return createHash('sha256').update(`${salt}:${code}`).digest('hex');
}

const expiry = () => new Date(Date.now() + EMAIL_CODE_TTL_MINUTES * 60_000);

const EMAIL_KIND = {
  SIGNUP: 'signup_code',
  PASSWORD_RESET: 'password_reset_code',
  EMAIL_SET: 'email_set_code',
} as const satisfies Record<EmailCodePurpose, string>;

export type EmailCodeCheck =
  | { ok: true; row: EmailCode }
  | { ok: false; reason: 'invalid' | 'expired' | 'too_many_attempts' };

/** Trimmed, lower-case: one address, one identity. */
export function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

/**
 * «هوية البريد»: emailed codes. A 6-digit code from a CSPRNG; only a salted
 * SHA-256 of it is stored (a per-row random salt), never the code. Only
 * the NEWEST pending code of an address + purpose (+ account) can be used:
 * issuing a new one retires the older ones. A code is used once
 * (consumedAt, set atomically), expires after EMAIL_CODE_TTL_MINUTES and
 * stops after EMAIL_CODE_MAX_ATTEMPTS wrong tries. The callers add the
 * per-address and per-IP request limits.
 *
 * A request only records THAT a code is wanted (issue(), with the email in
 * the email outbox); the code itself is made at the moment its email is
 * sent (generateForSending()), so it never has to be stored in between.
 */
@Injectable()
export class EmailCodesService {
  constructor(private readonly prisma: PrismaService) {}

  async issue(input: {
    purpose: EmailCodePurpose;
    email: string;
    emailDisplay: string;
    userId?: string | null;
    passwordHash?: string | null;
  }): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await tx.emailCode.updateMany({
        where: {
          email: input.email,
          purpose: input.purpose,
          ...(input.userId ? { userId: input.userId } : {}),
          consumedAt: null,
        },
        data: { consumedAt: new Date(), passwordHash: null },
      });
      const row = await tx.emailCode.create({
        data: {
          purpose: input.purpose,
          email: input.email,
          emailDisplay: input.emailDisplay,
          userId: input.userId ?? null,
          passwordHash: input.passwordHash ?? null,
          // random bytes, the hash of no code: until the email is sent
          // nothing can match
          codeHash: randomBytes(32).toString('hex'),
          codeSalt: randomBytes(16).toString('hex'),
          expiresAt: expiry(),
        },
      });
      await enqueueCodeEmail(tx, EMAIL_KIND[input.purpose], row);
    });
  }

  /**
   * The email relay only: a fresh code for a request still pending, valid
   * from now. Null when it was used or replaced meanwhile. A retried email
   * carries a new code, so only the newest email of a request works.
   */
  async generateForSending(
    id: string,
  ): Promise<{ email: string; code: string; minutes: number } | null> {
    const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
    const salt = randomBytes(16).toString('hex');
    const { count } = await this.prisma.emailCode.updateMany({
      where: { id, consumedAt: null },
      data: {
        codeHash: hashCode(code, salt),
        codeSalt: salt,
        expiresAt: expiry(),
      },
    });
    if (count !== 1) return null;
    const row = await this.prisma.emailCode.findUniqueOrThrow({
      where: { id },
      select: { email: true },
    });
    return { email: row.email, code, minutes: EMAIL_CODE_TTL_MINUTES };
  }

  /** The newest pending code of this address + purpose (+ account). */
  latestPending(where: {
    purpose: EmailCodePurpose;
    email?: string;
    userId?: string;
  }) {
    return this.prisma.emailCode.findFirst({
      where: { ...where, consumedAt: null },
      orderBy: { createdAt: 'desc' },
    });
  }

  /**
   * Checks `code` against the newest pending code and, when it matches,
   * USES it (atomically - a second use of the same code fails). A wrong
   * try counts against the code.
   */
  async checkAndConsume(
    where: { purpose: EmailCodePurpose; email?: string; userId?: string },
    code: string,
    tx: Prisma.TransactionClient = this.prisma,
  ): Promise<EmailCodeCheck> {
    const row = await tx.emailCode.findFirst({
      where: { ...where, consumedAt: null },
      orderBy: { createdAt: 'desc' },
    });
    if (!row) return { ok: false, reason: 'invalid' };
    if (row.attemptCount >= EMAIL_CODE_MAX_ATTEMPTS) {
      return { ok: false, reason: 'too_many_attempts' };
    }
    if (row.expiresAt.getTime() <= Date.now()) {
      return { ok: false, reason: 'expired' };
    }
    const given = Buffer.from(hashCode(code.trim(), row.codeSalt), 'hex');
    const stored = Buffer.from(row.codeHash, 'hex');
    if (given.length !== stored.length || !timingSafeEqual(given, stored)) {
      await tx.emailCode.update({
        where: { id: row.id },
        data: { attemptCount: { increment: 1 } },
      });
      return { ok: false, reason: 'invalid' };
    }
    const used = await tx.emailCode.updateMany({
      where: { id: row.id, consumedAt: null },
      data: { consumedAt: new Date(), passwordHash: null },
    });
    if (used.count !== 1) return { ok: false, reason: 'invalid' };
    return { ok: true, row };
  }
}
