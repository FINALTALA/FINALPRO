import { Logger } from '@nestjs/common';
import { BrevoEmailTransport } from './brevo-email.transport';
import { DevOutboxEmailTransport } from './dev-outbox-email.transport';
import { DisabledEmailTransport } from './disabled-email.transport';
import { EmailTransport } from './email-transport';

/**
 * Which transport this process uses - decided once, from the environment:
 *  1. NODE_ENV=test: always disabled (tests inject their own fake);
 *  2. EMAIL_DELIVERY_ENABLED=true with BREVO_API_KEY and EMAIL_FROM: Brevo;
 *     enabled without both: disabled, with an error naming the missing
 *     variable (never its value);
 *  3. EMAIL_DEV_OUTBOX_DIR set, outside production: the local outbox;
 *  4. otherwise: disabled.
 */
export function selectEmailTransport(
  env: NodeJS.ProcessEnv = process.env,
  logger: Pick<Logger, 'log' | 'error'> = new Logger('Email'),
): EmailTransport {
  if (env.NODE_ENV === 'test') return new DisabledEmailTransport();
  if (env.EMAIL_DELIVERY_ENABLED === 'true') {
    const missing = ['BREVO_API_KEY', 'EMAIL_FROM'].filter(
      (name) => !env[name]?.trim(),
    );
    if (missing.length === 0) {
      logger.log('email delivery: Brevo');
      return new BrevoEmailTransport(
        env.BREVO_API_KEY!.trim(),
        env.EMAIL_FROM!.trim(),
      );
    }
    logger.error(
      `EMAIL_DELIVERY_ENABLED=true but ${missing.join(' and ')} is not set - email delivery stays disabled`,
    );
    return new DisabledEmailTransport();
  }
  if (env.EMAIL_DEV_OUTBOX_DIR?.trim() && env.NODE_ENV !== 'production') {
    logger.log('email delivery: local outbox (nothing is sent)');
    return new DevOutboxEmailTransport(env.EMAIL_DEV_OUTBOX_DIR.trim());
  }
  logger.log('email delivery: disabled');
  return new DisabledEmailTransport();
}
