import { Prisma, ReelStatus } from '../../generated/prisma/client';

/**
 * The one definition of a PUBLIC reel (list, files, views, reactions,
 * reports): PUBLISHED, not deleted, its store available, and at least one of
 * its products published now.
 */
export function publicReelWhere(
  extra: Prisma.ReelWhereInput = {},
): Prisma.ReelWhereInput {
  return {
    status: ReelStatus.PUBLISHED,
    deletedAt: null,
    vendor: { storefrontPublished: true, status: 'ACTIVE' },
    products: { some: { vendorOffer: { status: 'ACTIVE' } } },
    ...extra,
  };
}
