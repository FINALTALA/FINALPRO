-- VIA Phase 8.2: the matching shadow log (never acts; see schema.prisma).
CREATE TABLE "match_shadow_decisions" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "vendorId" TEXT NOT NULL,
    "offerId" TEXT,
    "source" TEXT NOT NULL,
    "zone" TEXT NOT NULL,
    "evidenceClass" TEXT NOT NULL,
    "ranking" TEXT NOT NULL,
    "engineReason" TEXT,
    "topCanonicalProductId" TEXT,
    "topCanonicalVariantId" TEXT,
    "topScore" DOUBLE PRECISION,
    "candidates" INTEGER NOT NULL,
    "durationMs" INTEGER NOT NULL,
    "indexGeneration" INTEGER,
    "configVersion" TEXT NOT NULL,
    "outcome" TEXT,
    "outcomeSource" TEXT,
    "outcomeAt" TIMESTAMP(3),
    CONSTRAINT "match_shadow_decisions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "match_shadow_decisions_outcome_chk" CHECK ("outcome" IS NULL OR "outcome" IN ('CONFIRMED', 'REJECTED', 'REPORTED'))
);
CREATE INDEX "match_shadow_decisions_created_idx" ON "match_shadow_decisions"("createdAt");
CREATE INDEX "match_shadow_decisions_class_idx" ON "match_shadow_decisions"("evidenceClass", "createdAt");
CREATE INDEX "match_shadow_decisions_offer_idx" ON "match_shadow_decisions"("offerId");
