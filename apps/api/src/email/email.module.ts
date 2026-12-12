import { Global, Module } from '@nestjs/common';
import { EMAIL_TRANSPORT } from './email-transport';
import { selectEmailTransport } from './email-transport.factory';
import { EmailCodesService } from '../auth/email-codes.service';
import { EmailOutboxRelayService } from './email-outbox-relay.service';

/**
 * The one email foundation: callers write email_outbox rows (email-outbox.ts),
 * EmailOutboxRelayService sends them through the chosen transport.
 */
@Global()
@Module({
  providers: [
    { provide: EMAIL_TRANSPORT, useFactory: () => selectEmailTransport() },
    EmailCodesService,
    EmailOutboxRelayService,
  ],
  exports: [EmailCodesService, EmailOutboxRelayService],
})
export class EmailModule {}
