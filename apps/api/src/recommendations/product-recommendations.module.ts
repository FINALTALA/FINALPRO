import { Module } from '@nestjs/common';
import { DiscoveryModule } from '../discovery/discovery.module';
import { ProductRecommendationsController } from './product-recommendations.controller';
import { ProductRecommendationsService } from './product-recommendations.service';

/** «قد يعجبك أيضًا - قواعد عامة داخل صفحة المنتج». */
@Module({
  imports: [DiscoveryModule],
  controllers: [ProductRecommendationsController],
  providers: [ProductRecommendationsService],
})
export class ProductRecommendationsModule {}
