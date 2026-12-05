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
import { IdentityEvidenceService } from './identity-evidence.service';
import { IdentityGateService } from './identity-gate.service';
import { IdentityRecheckService } from './identity-recheck.service';
import {
  AdminIdentityRequestsController,
  OwnerIdentityRequestsController,
} from './identity-requests.controller';

@Module({
  imports: [AuditModule, AuthModule, IdempotencyModule, OutboxModule],
  controllers: [
    CanonicalProductsController,
    MatchReviewController,
    MatchReportsController,
    // Phase 5: offer identity (owner unlink, admin link/correct/revert).
    OwnerOfferIdentityController,
    AdminOfferIdentityController,
    // Phase 5 batch 2: the evidence gate's waiting requests.
    AdminIdentityRequestsController,
    OwnerIdentityRequestsController,
  ],
  providers: [
    MatchingService,
    CanonicalNamingService,
    CanonicalProductLifecycleService,
    CanonicalProductMergeService,
    MatchReportsService,
    OfferIdentityService,
    IdentityEvidenceService,
    IdentityGateService,
    IdentityRecheckService,
  ],
  exports: [
    MatchingService,
    CanonicalNamingService,
    OfferIdentityService,
    IdentityEvidenceService,
    IdentityGateService,
    IdentityRecheckService,
  ],
})
export class MatchingModule {}
