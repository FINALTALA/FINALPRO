import { Module } from '@nestjs/common';
import { TaxonomyModule } from '../taxonomy/taxonomy.module';
import { AuditModule } from '../audit/audit.module';
import { AuthModule } from '../auth/auth.module';
import { IdempotencyModule } from '../common/idempotency/idempotency.module';
import { BranchAddressController } from './branch-address.controller';
import { BranchClosuresController } from './branch-closures.controller';
import { BranchMinimumOrderController } from './branch-minimum-order.controller';
import { BranchOperatingHoursController } from './branch-operating-hours.controller';
import { DeliveryZoneMinimumOrderController } from './delivery-zone-minimum-order.controller';
import { ReturnPolicyController } from './return-policy.controller';
import { StaffController } from './staff.controller';
import { StoreInfoPublicController } from './store-info-public.controller';
import { StoreOffersPublicController } from './store-offers-public.controller';
import {
  OfferCollectionsController,
  StoreSectionsController,
} from './store-sections.controller';
import { StorefrontPublicController } from './storefront-public.controller';
import { StorefrontController } from './storefront.controller';
import { VendorsController } from './vendors.controller';

@Module({
  imports: [AuditModule, AuthModule, IdempotencyModule, TaxonomyModule],
  controllers: [
    VendorsController,
    StorefrontController,
    StorefrontPublicController,
    StoreSectionsController,
    OfferCollectionsController,
    StoreOffersPublicController,
    StoreInfoPublicController,
    BranchOperatingHoursController,
    BranchClosuresController,
    BranchMinimumOrderController,
    BranchAddressController,
    DeliveryZoneMinimumOrderController,
    ReturnPolicyController,
    StaffController,
  ],
})
export class VendorsModule {}
