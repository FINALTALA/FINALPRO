/**
 * «هوية البريد» (2026-12-09): how an email leaves the API. One interface,
 * three transports (email.module.ts chooses):
 *  - BrevoEmailTransport: real delivery, ONLY when EMAIL_DELIVERY_ENABLED=true
 *    and BREVO_API_KEY + EMAIL_FROM are set (never under NODE_ENV=test);
 *  - DevOutboxEmailTransport: local review only - writes each message as a
 *    file in EMAIL_DEV_OUTBOX_DIR (never in production);
 *  - DisabledEmailTransport: the default - nothing is sent.
 * Tests replace the token with a fake that keeps messages in memory.
 *
 * Nothing here ever logs a message body, a code or a link.
 */
export const EMAIL_TRANSPORT = Symbol('EMAIL_TRANSPORT');

/** What a message is for - the only thing about it a log may name. */
export type EmailKind =
  | 'signup_code'
  | 'password_reset_code'
  | 'email_set_code'
  | 'email_changed_notice'
  | 'address_in_use_notice';

export interface EmailMessage {
  kind: EmailKind;
  /** one recipient (normalised address) */
  to: string;
  subject: string;
  text: string;
  html: string;
}

export interface EmailTransport {
  /** A short name for logs ("brevo", "disabled", "dev-outbox", "fake"). */
  readonly name: string;
  send(message: EmailMessage): Promise<void>;
}

/** «s•••@example.com» - the only form of an address a log may show. */
export function maskEmail(address: string): string {
  const at = address.lastIndexOf('@');
  if (at <= 0) return '•••';
  return `${address[0]}•••${address.slice(at)}`;
}
