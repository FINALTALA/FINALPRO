import { Prisma } from '../../generated/prisma/client';

/** A story is public for 24 hours from its publishing (owner decision 2026-11-26). */
export const STORY_LIFETIME_MS = 24 * 60 * 60 * 1000;
/** A draft never published is removed after this long. */
export const STORY_DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * The one definition of an ACTIVE (public) story: published, not removed,
 * not yet expired, its store available.
 */
export function activeStoryWhere(
  now: Date,
  extra: Prisma.StoryWhereInput = {},
): Prisma.StoryWhereInput {
  return {
    status: 'PUBLISHED',
    expiresAt: { gt: now },
    vendor: { storefrontPublished: true, status: 'ACTIVE' },
    ...extra,
  };
}
