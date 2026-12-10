import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  EMAIL_TRANSPORT,
  EmailMessage,
  EmailTransport,
  maskEmail,
} from './email-transport';

/**
 * Sends one message through the chosen transport. A failure is logged by
 * kind, masked recipient and the error's own message (a transport never
 * puts a body, code or key in it) - never the message.
 */
@Injectable()
export class EmailService {
  private readonly logger = new Logger('Email');

  constructor(
    @Inject(EMAIL_TRANSPORT) private readonly transport: EmailTransport,
  ) {}

  /** Throws when delivery fails (the caller decides what to tell the person). */
  async send(message: EmailMessage): Promise<void> {
    try {
      await this.transport.send(message);
    } catch (err) {
      this.logger.error(
        `email not delivered: ${message.kind} to ${maskEmail(message.to)} via ${this.transport.name} (${err instanceof Error ? err.message : 'error'})`,
      );
      throw new Error('EMAIL_NOT_DELIVERED');
    }
  }

  /**
   * Fire-and-forget for the public identity endpoints: the answer never
   * waits for (or depends on) delivery, so its timing and content say
   * nothing about whether an address has an account. Failures are logged.
   */
  sendInBackground(message: EmailMessage): void {
    void this.send(message).catch(() => undefined);
  }
}
