-- «البريد والإشعارات الخارجية v1»: the durable queue every email passes
-- through. New table only - nothing existing is changed or backfilled, so
-- no past order or account ever receives an email because of it.

CREATE TYPE "EmailOutboxStatus" AS ENUM ('PENDING', 'PROCESSING', 'SENT', 'SKIPPED', 'DEAD_LETTER');

CREATE TABLE "email_outbox" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "userId" TEXT,
    "emailCodeId" TEXT,
    "customerOrderId" TEXT,
    "branchOrderId" TEXT,
    "toAddress" TEXT,
    "providerKey" TEXT NOT NULL,
    "status" "EmailOutboxStatus" NOT NULL DEFAULT 'PENDING',
    "attemptCount" INTEGER NOT NULL DEFAULT 0,
    "availableAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "lockedAt" TIMESTAMP(3),
    "lockToken" TEXT,
    "lastError" TEXT,
    "sentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "email_outbox_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "email_outbox_dedupeKey_key" ON "email_outbox"("dedupeKey");
CREATE INDEX "email_outbox_status_availableAt_idx" ON "email_outbox"("status", "availableAt");
CREATE INDEX "email_outbox_userId_idx" ON "email_outbox"("userId");
