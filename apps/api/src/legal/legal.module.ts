import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { AuthModule } from '../auth/auth.module';
import { CustomerLegalController, LegalController } from './legal.controller';

/** «الموافقة على الشروط والخصوصية» (2026-12-04). */
@Module({
  imports: [AuditModule, AuthModule],
  controllers: [LegalController, CustomerLegalController],
})
export class LegalModule {}
