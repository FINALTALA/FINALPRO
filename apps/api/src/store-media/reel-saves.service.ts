import { Injectable } from '@nestjs/common';
import { FeatureFlagsService } from '../feature-flags/feature-flags.service';
import { PrismaService } from '../prisma/prisma.service';
import { ContentReactionsService } from './content-reactions.service';
import { reelMediaUrl } from './reels.service';
import { publicReelWhere } from './reels.rules';

/**
 * «الحفظ وأحببته» (2026-11-30): 🔖 «حفظ» a reel - to watch it again later.
 * Separate from ❤️ «أحببته» (ContentReaction: her interest, unchanged).
 * A save is a `favorites` row with targetType REEL, private to the shopper:
 * no store route reads it, the owner sees no count and no name.
 * Only a PUBLIC reel can be saved; a saved reel that is no longer public
 * (hidden, deleted, its store or every linked product gone) is never shown
 * from the saved list - she only learns how many are unavailable now.
 */
@Injectable()
export class ReelSavesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly reactions: ContentReactionsService,
    private readonly flags: FeatureFlagsService,
  ) {}

  async save(userId: string, reelId: string) {
    // the same 404 as a reaction to a reel that is not public (or the feature off)
    await this.reactions.requireTarget('reel', reelId);
    await this.prisma.favorite.upsert({
      where: { userId_reelId: { userId, reelId } },
      create: { userId, targetType: 'REEL', reelId },
      update: {},
    });
    return { saved: true };
  }

  async unsave(userId: string, reelId: string) {
    await this.prisma.favorite.deleteMany({
      where: { userId, targetType: 'REEL', reelId },
    });
    return { saved: false };
  }

  /** Which of these reels she saved (ids she cannot see are just absent). */
  async savedAmong(userId: string, reelIds: string[]): Promise<string[]> {
    if (reelIds.length === 0) return [];
    const rows = await this.prisma.favorite.findMany({
      where: { userId, targetType: 'REEL', reelId: { in: reelIds } },
      select: { reelId: true },
    });
    return rows.map((r) => r.reelId!).filter(Boolean);
  }

  /** «الريلز المحفوظة»: the public ones, newest save first. */
  async list(userId: string) {
    // with the feature off, no reel is public - none is shown
    const flagOn = await this.flags.isEnabled('store_reels_stories_enabled');
    const rows = await this.prisma.favorite.findMany({
      where: { userId, targetType: 'REEL' },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { id: true, reelId: true, createdAt: true },
    });
    const ids = rows.map((r) => r.reelId!).filter(Boolean);
    const visible =
      !flagOn || ids.length === 0
        ? []
        : await this.prisma.reel.findMany({
            where: publicReelWhere({ id: { in: ids } }),
            select: {
              id: true,
              posterFile: true,
              updatedAt: true,
              durationMs: true,
              widthPx: true,
              heightPx: true,
              vendor: {
                select: {
                  slug: true,
                  displayName: true,
                  legalName: true,
                  logoUrl: true,
                },
              },
              products: { select: { vendorOfferId: true } },
            },
          });
    const byId = new Map(visible.map((r) => [r.id, r]));
    const items = rows
      .filter((r) => r.reelId && byId.has(r.reelId))
      .map((r) => {
        const reel = byId.get(r.reelId!)!;
        return {
          save_id: r.id,
          reel_id: reel.id,
          vendor_slug: reel.vendor.slug,
          vendor_name: reel.vendor.displayName ?? reel.vendor.legalName,
          vendor_logo_url: reel.vendor.logoUrl,
          poster_url: reelMediaUrl(reel, 'poster'),
          duration_ms: reel.durationMs,
          width: reel.widthPx,
          height: reel.heightPx,
          saved_at: r.createdAt.toISOString(),
        };
      });
    // how many of her saves are not public now - a count only, nothing about them
    return { items, unavailable_count: rows.length - items.length };
  }
}
