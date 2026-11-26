import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { AuthModule } from '../auth/auth.module';
import { FeatureFlagsModule } from '../feature-flags/feature-flags.module';
import { FulfilmentModule } from '../fulfilment/fulfilment.module';
import { ReelsController } from './reels.controller';
import { ReelsService } from './reels.service';
import { StoreMediaProducts } from './store-media-products';
import { StoreMediaPublicController } from './store-media-public.controller';
import { StoreMediaSweepService } from './store-media-sweep.service';

/** «ريلز المتجر» (2026-11-26) - behind `store_reels_stories_enabled`. */
@Module({
  imports: [AuditModule, AuthModule, FeatureFlagsModule, FulfilmentModule],
  controllers: [ReelsController, StoreMediaPublicController],
  providers: [ReelsService, StoreMediaProducts, StoreMediaSweepService],
})
export class StoreMediaModule {}
