import { Prisma } from '../../generated/prisma/client';
import { PUBLIC_OFFER } from '../offers/platform-hold.util';

/** A story is public for 24 hours from its publishing (owner decision 2026-11-26). */
export const STORY_LIFETIME_MS = 24 * 60 * 60 * 1000;
/** A draft never published is removed after this long. */
export const STORY_DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * The one definition of an ACTIVE (public) story: published, not removed,
 * not yet expired, its store available, and - when it is linked to a
 * product - that product public now (PUBLIC_OFFER: ACTIVE and not under a
 * platform hold, VIA phase 2C). A story linked to a product that is not
 * public is hidden whole (list, files, views, reactions, reports); nothing
 * is deleted, and it shows again once its product is public. Owner reads
 * never use this rule.
 */
export function activeStoryWhere(
  now: Date,
  extra: Prisma.StoryWhereInput = {},
): Prisma.StoryWhereInput {
  return {
    status: 'PUBLISHED',
    expiresAt: { gt: now },
    vendor: { storefrontPublished: true, status: 'ACTIVE' },
    AND: [{ OR: [{ vendorOfferId: null }, { vendorOffer: PUBLIC_OFFER }] }],
    ...extra,
  };
}
