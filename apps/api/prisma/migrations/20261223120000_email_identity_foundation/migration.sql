-- «هوية البريد وتأكيد الحساب - المرحلة الأولى» (2026-12-09)
-- Additive and clean: no phone number is turned into an email and no email
-- is invented. Existing accounts keep their phone (and their phone +
-- password sign-in); an account created with an email has no phone.

-- An email account has no phone. Existing rows are unchanged.
ALTER TABLE "users" ALTER COLUMN "phone" DROP NOT NULL;

-- The PROVEN email identity (set only after a code is confirmed). The
-- older free "email" column is left as it is - none of its values becomes
-- an identity.
ALTER TABLE "users" ADD COLUMN "emailNormalized" TEXT;
ALTER TABLE "users" ADD COLUMN "emailVerifiedAt" TIMESTAMP(3);
CREATE UNIQUE INDEX "users_emailNormalized_key" ON "users"("emailNormalized");

CREATE TYPE "EmailCodePurpose" AS ENUM ('SIGNUP', 'PASSWORD_RESET', 'EMAIL_SET');

CREATE TABLE "email_codes" (
    "id" TEXT NOT NULL,
    "purpose" "EmailCodePurpose" NOT NULL,
    "email" TEXT NOT NULL,
    "userId" TEXT,
    "codeHash" TEXT NOT NULL,
    "codeSalt" TEXT NOT NULL,
    "passwordHash" TEXT,
    "emailDisplay" TEXT NOT NULL,
    "attemptCount" INTEGER NOT NULL DEFAULT 0,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "consumedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "email_codes_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "email_codes_email_purpose_createdAt_idx" ON "email_codes"("email", "purpose", "createdAt");
CREATE INDEX "email_codes_userId_idx" ON "email_codes"("userId");

ALTER TABLE "email_codes" ADD CONSTRAINT "email_codes_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
