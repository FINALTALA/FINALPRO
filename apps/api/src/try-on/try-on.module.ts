import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { AuthModule } from '../auth/auth.module';
import { FeatureFlagsModule } from '../feature-flags/feature-flags.module';
import { FulfilmentModule } from '../fulfilment/fulfilment.module';
import {
  AdminTryOnController,
  ShopperTryOnController,
} from './try-on.controller';
import { TryOnApprovalsService } from './try-on-approvals.service';

/** «اعتماد تجربة الملابس للأدمن - VTON الجامعي» V1 - decisions only, no generation. */
@Module({
  imports: [AuditModule, AuthModule, FeatureFlagsModule, FulfilmentModule],
  controllers: [AdminTryOnController, ShopperTryOnController],
  providers: [TryOnApprovalsService],
})
export class TryOnModule {}
