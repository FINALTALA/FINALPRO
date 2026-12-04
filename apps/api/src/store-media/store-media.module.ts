import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { AuthModule } from '../auth/auth.module';
import { FeatureFlagsModule } from '../feature-flags/feature-flags.module';
import { FulfilmentModule } from '../fulfilment/fulfilment.module';
import { TaxonomyModule } from '../taxonomy/taxonomy.module';
import { ContentReactionsService } from './content-reactions.service';
import { ContentReportsService } from './content-reports.service';
import { CustomerMediaController } from './customer-media.controller';
import { DiscoveryReelsController } from './discovery-reels.controller';
import { DiscoveryReelsService } from './discovery-reels.service';
import {
  ProductVideosController,
  ProductVideosPublicController,
} from './product-videos.controller';
import { ProductVideosService } from './product-videos.service';
import { ReelSavesService } from './reel-saves.service';
import { ReelsController } from './reels.controller';
import { ReelsService } from './reels.service';
import { StoreMediaProducts } from './store-media-products';
import { StoreMediaPublicController } from './store-media-public.controller';
import { StoreMediaSweepService } from './store-media-sweep.service';
import { StoriesPublicController } from './stories-public.controller';
import { StoriesController } from './stories.controller';
import { StoriesService } from './stories.service';

/** «ريلز المتجر» + «قصص المتجر» (2026-11-26) - behind `store_reels_stories_enabled`. */
@Module({
  imports: [
    AuditModule,
    AuthModule,
    FeatureFlagsModule,
    FulfilmentModule,
    TaxonomyModule,
  ],
  controllers: [
    ReelsController,
    StoreMediaPublicController,
    StoriesController,
    StoriesPublicController,
    CustomerMediaController,
    DiscoveryReelsController,
    ProductVideosController,
    ProductVideosPublicController,
  ],
  providers: [
    ReelsService,
    StoreMediaProducts,
    StoreMediaSweepService,
    StoriesService,
    ContentReactionsService,
    ContentReportsService,
    DiscoveryReelsService,
    ReelSavesService,
    ProductVideosService,
  ],
})
export class StoreMediaModule {}
