import { Controller, Get, Param } from '@nestjs/common';
import { ProductRecommendationsService } from './product-recommendations.service';

/**
 * GET /storefronts/:slug/offers/:offerId/recommendations - «قد يعجبك أيضًا»
 * on the product page: public alternatives by public rules
 * (ProductRecommendationsService). No session is read: a visitor and a
 * signed-in shopper get the same answer, and nothing is recorded.
 */
@Controller('storefronts/:slug/offers/:offerId/recommendations')
export class ProductRecommendationsController {
  constructor(
    private readonly recommendations: ProductRecommendationsService,
  ) {}

  @Get()
  get(@Param('slug') slug: string, @Param('offerId') offerId: string) {
    return this.recommendations.forOffer(slug, offerId);
  }
}
