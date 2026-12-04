import { randomInt, timingSafeEqual } from 'crypto';
import { Prisma } from '../../generated/prisma/client';

function isUniqueViolation(err: unknown): boolean {
  return (
    err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002'
  );
}

/**
 * «رمز استلام آمن» (2026-12-04): the six-digit pickup code of a PICKUP
 * order. Issued ONLY when the order is marked ready (mark-ready) - never at
 * confirm, never for DELIVERY - from the CSPRNG (crypto.randomInt, uniform
 * over 000000-999999), never Math.random. The code is the shopper's alone:
 * her own order view shows it once the order is ready; a store response,
 * an audit row, a notification and a log never carry it.
 */
export function generatePickupCode(): string {
  return randomInt(0, 1_000_000).toString().padStart(6, '0');
}

/** A collision with another active order's code at the same branch (the
 * partial unique index on (branchId, pickupCode)) is retried. */
export const PICKUP_CODE_ISSUE_ATTEMPTS = 10;

/**
 * Issues the code of one PICKUP order inside the caller's transaction (the
 * order row already locked). A no-op when it already has one (an older
 * order keeps the code it was given). Each attempt in its own SAVEPOINT: a
 * collision rolls back only that UPDATE, never the caller's transaction.
 * Returns whether a code is now set - never the code itself.
 */
export async function issuePickupCode(
  tx: Prisma.TransactionClient,
  branchOrderId: string,
): Promise<boolean> {
  const current = await tx.branchOrder.findUniqueOrThrow({
    where: { id: branchOrderId },
    select: { fulfilmentMethod: true, pickupCode: true },
  });
  if (current.fulfilmentMethod !== 'PICKUP') return false;
  if (current.pickupCode !== null) return true;
  for (let attempt = 0; attempt < PICKUP_CODE_ISSUE_ATTEMPTS; attempt++) {
    await tx.$executeRaw`SAVEPOINT pickup_code_issue`;
    try {
      await tx.branchOrder.update({
        where: { id: branchOrderId },
        data: { pickupCode: generatePickupCode() },
      });
      await tx.$executeRaw`RELEASE SAVEPOINT pickup_code_issue`;
      return true;
    } catch (err) {
      await tx.$executeRaw`ROLLBACK TO SAVEPOINT pickup_code_issue`;
      if (isUniqueViolation(err) && attempt < PICKUP_CODE_ISSUE_ATTEMPTS - 1) {
        continue;
      }
      throw err;
    }
  }
  throw new Error('unreachable: pickup code retry loop exhausted');
}

/** The hand-over check, in constant time (both are six ASCII digits). */
export function pickupCodeMatches(
  stored: string | null,
  given: string,
): boolean {
  if (!stored || stored.length !== given.length) return false;
  return timingSafeEqual(Buffer.from(stored), Buffer.from(given));
}
