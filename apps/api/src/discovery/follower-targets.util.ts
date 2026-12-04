import { Prisma } from '../../generated/prisma/client';

/**
 * «إدارة إشعارات المتسوقة» (2026-12-04): the ONE snapshot of a store's
 * followers for a follower notification - every follower, except one who
 * switched that kind off (a new product / a new discount). No preference
 * row = on (the same opt-out default as the saved-product alerts). Taken
 * in the same transaction as the event, so a switch changes only events
 * that come after it.
 */
export async function snapshotFollowerTargets(
  tx: Prisma.TransactionClient,
  outboxEventId: string,
  vendorId: string,
  kind: 'FOLLOWED_NEW_PRODUCT' | 'FOLLOWED_DISCOUNT',
): Promise<void> {
  await tx.$executeRaw`
    INSERT INTO outbox_delivery_targets (id, "outboxEventId", "recipientUserId")
    SELECT gen_random_uuid()::text, ${outboxEventId}, sf."userId"
    FROM store_follows sf
    LEFT JOIN notification_preferences np
      ON np."userId" = sf."userId" AND np."alertType" = ${kind}::"FavoriteAlertType"
    WHERE sf."vendorId" = ${vendorId} AND (np.id IS NULL OR np.enabled = true)
  `;
}
