import { Global, Module } from '@nestjs/common';
import { EMAIL_TRANSPORT } from './email-transport';
import { selectEmailTransport } from './email-transport.factory';
import { EmailService } from './email.service';

/** «هوية البريد»: the one email foundation (identity messages only for now). */
@Global()
@Module({
  providers: [
    { provide: EMAIL_TRANSPORT, useFactory: () => selectEmailTransport() },
    EmailService,
  ],
  exports: [EmailService, EMAIL_TRANSPORT],
})
export class EmailModule {}
