import { Injectable } from '@nestjs/common';
import { FulfilmentEligibilityService } from '../fulfilment/fulfilment-eligibility.service';
import { LATEST_PRICE_RECORD } from '../offers/pricing/honest-price.util';
import { PrismaService } from '../prisma/prisma.service';
import { offerSummaryDto } from '../vendors/store-offers-public.controller';
import { PUBLIC_OFFER } from '../offers/platform-hold.util';

/** The store's own product card fields (the store page's StoreOfferCardDto). */
export type StoreProductSummary = ReturnType<typeof offerSummaryDto>;

/**
 * «ريلز المتجر» / «قصص المتجر»: the products a reel or story points to, read
 * LIVE with the store page's own rule - only ACTIVE (published) products of
 * this store are public; a sold-out one stays (its card says so), a hidden /
 * draft / archived one is simply left out (its link is kept, so it comes
 * back when the owner publishes it again).
 */
@Injectable()
export class StoreMediaProducts {
  constructor(
    private readonly prisma: PrismaService,
    private readonly fulfilment: FulfilmentEligibilityService,
  ) {}

  async publicSummaries(
    vendorId: string,
    offerIds: string[],
  ): Promise<Map<string, StoreProductSummary>> {
    const ids = [...new Set(offerIds)];
    if (ids.length === 0) return new Map();
    const offers = await this.prisma.vendorOffer.findMany({
      // VIA phase 2C: PUBLIC_OFFER = ACTIVE and not under a platform hold.
      where: { vendorId, id: { in: ids }, ...PUBLIC_OFFER },
      include: {
        variants: {
          orderBy: [{ offerColor: { sortOrder: 'asc' } }, { createdAt: 'asc' }],
          include: {
            branchStocks: { select: { branchId: true, quantity: true } },
            media: { select: { url: true, kind: true } },
            priceRecords: LATEST_PRICE_RECORD,
          },
        },
      },
    });
    const availability = await this.fulfilment.availableByVariant(
      offers.flatMap((o) => o.variants.map((v) => ({ id: v.id, vendorId }))),
    );
    return new Map(offers.map((o) => [o.id, offerSummaryDto(o, availability)]));
  }
}
