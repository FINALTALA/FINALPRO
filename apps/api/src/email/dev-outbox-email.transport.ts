import { Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { mkdir, writeFile } from 'fs/promises';
import { join } from 'path';
import { EmailMessage, EmailTransport, maskEmail } from './email-transport';

/**
 * Local review only: each message becomes a file in EMAIL_DEV_OUTBOX_DIR
 * (a folder outside the repository), so a reviewer can read a code without
 * a real mailbox. Never used in production (email.module.ts), never in
 * tests. The log names the kind, a masked recipient and the file - never
 * the code.
 */
export class DevOutboxEmailTransport implements EmailTransport {
  readonly name = 'dev-outbox';
  private readonly logger = new Logger('Email');

  constructor(private readonly dir: string) {}

  async send(message: EmailMessage): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const file = join(
      this.dir,
      `${new Date().toISOString().replace(/[:.]/g, '-')}-${message.kind}-${randomUUID().slice(0, 8)}.txt`,
    );
    await writeFile(
      file,
      `To: ${message.to}\nSubject: ${message.subject}\n\n${message.text}\n`,
      'utf8',
    );
    this.logger.log(
      `email written to the local outbox (not sent): ${message.kind} to ${maskEmail(message.to)}`,
    );
  }
}
