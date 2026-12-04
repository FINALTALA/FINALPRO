import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { AuthModule } from '../auth/auth.module';
import { IdempotencyModule } from '../common/idempotency/idempotency.module';
import { FeatureFlagsModule } from '../feature-flags/feature-flags.module';
import { CustomersController } from './customers.controller';
import { AccountErasureService } from './account-erasure.service';

@Module({
  // Sprint 22: IdempotencyModule added directly - AuthModule imports it
  // too but does not export it (Nest module re-exports require an
  // explicit `exports` entry), so CustomersController's own
  // IdempotencyCompletionService injection (phone-change) needs it
  // here independently.
  imports: [AuditModule, AuthModule, IdempotencyModule, FeatureFlagsModule],
  controllers: [CustomersController],
  // «أمان حساب المتسوقة»: the 30-day account erasure sweep
  providers: [AccountErasureService],
  exports: [AccountErasureService],
})
export class CustomersModule {}
