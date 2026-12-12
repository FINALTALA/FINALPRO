import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { EmailOutbox } from '../../generated/prisma/client';
import { EmailCodesService } from '../auth/email-codes.service';
import { PeriodicTask } from '../common/periodic-task.util';
import { PrismaService } from '../prisma/prisma.service';
import {
  EMAIL_TRANSPORT,
  EmailKind,
  EmailMessage,
  EmailRefusedError,
  EmailTransport,
  maskEmail,
  OrderEmailKind,
} from './email-transport';
import { EmailLanguage } from './email-page';
import { identityEmails } from './identity-emails';
import { orderEmail } from './order-emails';

const INTERVAL_MS = 2000;
const TICK_MAX_EMAILS = 20;
const TICK_BUDGET_MS = 20_000;
const LEASE_SECONDS = 120;
export const EMAIL_MAX_ATTEMPTS = 5;
const BASE_DELAY_SECONDS = 30;

/** Why nothing was sent - stored in lastError, so it names no one. */
type SkipReason =
  | 'delivery_disabled'
  | 'expired'
  | 'code_no_longer_pending'
  | 'no_recipient'
  | 'order_not_found';

/**
 * «البريد والإشعارات الخارجية v1»: the only place an email leaves from.
 * Claims one email_outbox row (FOR UPDATE SKIP LOCKED + a lease, the same
 * pattern as OutboxRelayService), writes the message from current data,
 * sends it OUTSIDE any transaction, then records the result. A failure is
 * retried with a growing delay, up to EMAIL_MAX_ATTEMPTS.
 *
 * Delivery off (no provider, no local outbox): the row is SKIPPED, not
 * kept - turning delivery on later never releases a backlog of old mail.
 *
 * At least once, not exactly once: if this process dies after the provider
 * accepted a message but before SENT is written, the message is sent again.
 * The provider's idempotency key drops that repeat only inside the
 * provider's own window (Brevo: 30 minutes); a repeat after it is sent.
 *
 * An erased account: the erasure deletes its rows, and the last check
 * before sending (stillSendable) sees that, so nothing starts going out to
 * it once the erasure has committed - even from a row claimed earlier.
 */
@Injectable()
export class EmailOutboxRelayService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('Email');
  private readonly task = new PeriodicTask(
    INTERVAL_MS,
    () => this.dispatchTick(),
    (err) => this.logger.error('email relay tick failed', err as Error),
    EmailOutboxRelayService.name,
  );

  constructor(
    private readonly prisma: PrismaService,
    private readonly codes: EmailCodesService,
    @Inject(EMAIL_TRANSPORT) private readonly transport: EmailTransport,
  ) {}

  onModuleInit() {
    this.task.start();
  }

  onModuleDestroy() {
    this.task.stop();
  }

  async dispatchTick(): Promise<void> {
    const until = Date.now() + TICK_BUDGET_MS;
    for (let i = 0; i < TICK_MAX_EMAILS && Date.now() < until; i++) {
      if (!(await this.dispatchOnce())) return;
    }
  }

  /** Deals with at most one row; false when none is due. */
  async dispatchOnce(): Promise<boolean> {
    const row = await this.claim();
    if (!row) return false;
    if (row.attemptCount > EMAIL_MAX_ATTEMPTS) {
      await this.finish(row, 'DEAD_LETTER', 'worker_lost');
      return true;
    }
    try {
      const message = await this.compose(row);
      if (typeof message === 'string') {
        await this.finish(row, 'SKIPPED', message);
        return true;
      }
      const sendable = await this.stillSendable(row);
      if (sendable !== true) {
        if (sendable === 'account_erased') {
          await this.finish(row, 'SKIPPED', 'no_recipient');
        }
        return true;
      }
      await this.transport.send(message);
      await this.finish(row, 'SENT', null);
    } catch (err) {
      await this.fail(row, err);
    }
    return true;
  }

  private async claim(): Promise<EmailOutbox | null> {
    const lockToken = randomUUID();
    // this process's clock throughout: it wrote availableAt, and a database
    // clock a few ms behind would leave a fresh row for the next tick
    const now = new Date();
    const abandoned = new Date(now.getTime() - LEASE_SECONDS * 1000);
    const claimed = await this.prisma.$queryRaw<{ id: string }[]>`
      UPDATE email_outbox
      SET status = 'PROCESSING', "lockedAt" = ${now},
          "lockToken" = ${lockToken}, "attemptCount" = "attemptCount" + 1
      WHERE id = (
        SELECT id FROM email_outbox
        WHERE (status = 'PENDING' AND "availableAt" <= ${now})
           OR (status = 'PROCESSING' AND "lockedAt" < ${abandoned})
        ORDER BY "availableAt" ASC
        LIMIT 1
        FOR UPDATE SKIP LOCKED
      )
      RETURNING id`;
    if (claimed.length === 0) return null;
    return this.prisma.emailOutbox.findFirst({
      where: { id: claimed[0].id, lockToken },
    });
  }

  private async compose(row: EmailOutbox): Promise<EmailMessage | SkipReason> {
    if (this.transport.name === 'disabled') return 'delivery_disabled';
    if (row.expiresAt.getTime() <= Date.now()) return 'expired';
    const kind = row.kind as EmailKind;
    switch (kind) {
      case 'signup_code':
      case 'password_reset_code':
      case 'email_set_code': {
        // No provider key here: every attempt carries a new code, so a
        // retry is a different message and must not be dropped as a repeat.
        const made = await this.codes.generateForSending(row.emailCodeId!);
        if (!made) return 'code_no_longer_pending';
        const write = {
          signup_code: identityEmails.signupCode,
          password_reset_code: identityEmails.passwordResetCode,
          email_set_code: identityEmails.emailSetCode,
        }[kind];
        return write(made.email, made.code, made.minutes);
      }
      case 'email_changed_notice':
        return row.toAddress
          ? {
              ...identityEmails.emailChangedNotice(row.toAddress),
              idempotencyKey: row.providerKey,
            }
          : 'no_recipient';
      case 'address_in_use_notice': {
        const user = await this.recipient(row.userId);
        return user
          ? {
              ...identityEmails.addressInUseNotice(user.email),
              idempotencyKey: row.providerKey,
            }
          : 'no_recipient';
      }
      default:
        return this.composeOrder(row, kind);
    }
  }

  private async composeOrder(
    row: EmailOutbox,
    kind: OrderEmailKind,
  ): Promise<EmailMessage | SkipReason> {
    const user = await this.recipient(row.userId);
    if (!user) return 'no_recipient';
    const orders = await this.prisma.branchOrder.findMany({
      where: row.branchOrderId
        ? { id: row.branchOrderId }
        : { customerOrderId: row.customerOrderId! },
      select: { vendor: { select: { displayName: true } } },
      orderBy: { createdAt: 'asc' },
    });
    if (orders.length === 0) return 'order_not_found';
    return {
      ...orderEmail({
        kind,
        to: user.email,
        stores: [...new Set(orders.map((o) => o.vendor.displayName))],
        branchOrderId: row.branchOrderId,
        language: user.language,
      }),
      idempotencyKey: row.providerKey,
    };
  }

  /** The account's verified address as it is NOW; none once it is closed. */
  private async recipient(userId: string | null) {
    const user = await this.prisma.user.findFirst({
      where: {
        id: userId ?? '',
        emailNormalized: { not: null },
        emailVerifiedAt: { not: null },
        deactivatedAt: null,
        erasedAt: null,
      },
      select: { emailNormalized: true, languagePref: true },
    });
    return user
      ? {
          email: user.emailNormalized!,
          language: (user.languagePref === 'en' ? 'en' : 'ar') as EmailLanguage,
        }
      : null;
  }

  /**
   * Right before sending: the row still exists and is still ours (an
   * account erasure deletes its rows; a lost lease means another worker has
   * it), and its account has not been erased meanwhile.
   */
  private async stillSendable(
    row: EmailOutbox,
  ): Promise<true | 'row_gone' | 'account_erased'> {
    const current = await this.prisma.emailOutbox.findFirst({
      where: { id: row.id, lockToken: row.lockToken },
      select: { id: true },
    });
    if (!current) return 'row_gone';
    if (!row.userId) return true;
    const user = await this.prisma.user.findUnique({
      where: { id: row.userId },
      select: { erasedAt: true },
    });
    return user && user.erasedAt === null ? true : 'account_erased';
  }

  /** Only while the row is still ours (a lost lease changes nothing). */
  private async finish(
    row: EmailOutbox,
    status: 'SENT' | 'SKIPPED' | 'DEAD_LETTER',
    reason: string | null,
  ): Promise<void> {
    await this.prisma.emailOutbox.updateMany({
      where: { id: row.id, lockToken: row.lockToken },
      data: {
        status,
        lastError: reason,
        sentAt: status === 'SENT' ? new Date() : null,
        toAddress: null,
        lockedAt: null,
        lockToken: null,
      },
    });
  }

  private async fail(row: EmailOutbox, err: unknown): Promise<void> {
    const refused = err instanceof EmailRefusedError;
    // anything but a transport's own refusal could quote an address
    const reason = refused
      ? err.message.slice(0, 200)
      : err instanceof Error
        ? err.name
        : 'error';
    const last = row.attemptCount >= EMAIL_MAX_ATTEMPTS;
    this.logger.error(
      `email not delivered: ${row.kind} (${row.id})${row.toAddress ? ` to ${maskEmail(row.toAddress)}` : ''} via ${this.transport.name}, attempt ${row.attemptCount}/${EMAIL_MAX_ATTEMPTS} (${reason})`,
    );
    if (last) {
      await this.finish(row, 'DEAD_LETTER', reason);
      return;
    }
    const delay = BASE_DELAY_SECONDS * 2 ** (row.attemptCount - 1);
    await this.prisma.emailOutbox.updateMany({
      where: { id: row.id, lockToken: row.lockToken },
      data: {
        status: 'PENDING',
        availableAt: new Date(Date.now() + delay * 1000),
        lastError: reason,
        lockedAt: null,
        lockToken: null,
        ...(refused ? { providerKey: randomUUID() } : {}),
      },
    });
  }
}
