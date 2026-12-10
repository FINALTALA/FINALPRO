import { Logger } from '@nestjs/common';
import { EmailMessage, EmailTransport, maskEmail } from './email-transport';

/**
 * The default: email delivery is off (development, tests, any environment
 * without EMAIL_DELIVERY_ENABLED=true and a Brevo key). Nothing is sent;
 * the log names only the kind and a masked recipient - never the code.
 */
export class DisabledEmailTransport implements EmailTransport {
  readonly name = 'disabled';
  private readonly logger = new Logger('Email');

  async send(message: EmailMessage): Promise<void> {
    this.logger.log(
      `email delivery is disabled - not sent: ${message.kind} to ${maskEmail(message.to)}`,
    );
  }
}
