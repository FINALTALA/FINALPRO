import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { AuthModule } from '../auth/auth.module';
import { IdempotencyModule } from '../common/idempotency/idempotency.module';
import { OutboxModule } from '../outbox/outbox.module';
import { CanonicalNamingService } from './canonical-naming.service';
import { CanonicalProductLifecycleService } from './canonical-product-lifecycle.service';
import { CanonicalProductMergeService } from './canonical-product-merge.service';
import { CanonicalProductsController } from './canonical-products.controller';
import { MatchReportsController } from './match-reports.controller';
import { MatchReportsService } from './match-reports.service';
import { MatchReviewController } from './match-review.controller';
import { MatchingService } from './matching.service';
import {
  AdminOfferIdentityController,
  OwnerOfferIdentityController,
} from './offer-identity.controller';
import { OfferIdentityService } from './offer-identity.service';

@Module({
  imports: [AuditModule, AuthModule, IdempotencyModule, OutboxModule],
  controllers: [
    CanonicalProductsController,
    MatchReviewController,
    MatchReportsController,
    // Phase 5: offer identity (owner unlink, admin link/correct/revert).
    OwnerOfferIdentityController,
    AdminOfferIdentityController,
  ],
  providers: [
    MatchingService,
    CanonicalNamingService,
    CanonicalProductLifecycleService,
    CanonicalProductMergeService,
    MatchReportsService,
    OfferIdentityService,
  ],
  exports: [MatchingService, CanonicalNamingService, OfferIdentityService],
})
export class MatchingModule {}
