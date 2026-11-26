import { Injectable, NotFoundException } from '@nestjs/common';
import { ReactionEmoji } from '../../generated/prisma/client';
import { FeatureFlagsService } from '../feature-flags/feature-flags.service';
import { PrismaService } from '../prisma/prisma.service';
import { publicReelWhere } from './reels.rules';
import { activeStoryWhere } from './stories.rules';

export const REACTION_EMOJIS: ReactionEmoji[] = [
  'HEART',
  'SPARKLES',
  'FIRE',
  'HEART_EYES',
];

export type ReactionTotals = Record<ReactionEmoji, number>;
export type ReactionTarget = 'reel' | 'story';

/**
 * «ريلز المتجر» / «قصص المتجر» (2026-11-26): ❤️ ✨ 🔥 😍 only, one per
 * shopper per reel or story (another emoji replaces hers). A shopper reads
 * only her own reaction; the owner reads totals only - no name anywhere.
 * Only a PUBLIC reel / an ACTIVE story can be reacted to.
 */
@Injectable()
export class ContentReactionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly flags: FeatureFlagsService,
  ) {}

  emptyTotals(): ReactionTotals {
    return { HEART: 0, SPARKLES: 0, FIRE: 0, HEART_EYES: 0 };
  }

  async totals(
    kind: ReactionTarget,
    ids: string[],
  ): Promise<Map<string, ReactionTotals>> {
    const out = new Map<string, ReactionTotals>();
    if (ids.length === 0) return out;
    const rows =
      kind === 'reel'
        ? await this.prisma.contentReaction.groupBy({
            by: ['reelId', 'emoji'],
            where: { reelId: { in: ids } },
            _count: { _all: true },
          })
        : await this.prisma.contentReaction.groupBy({
            by: ['storyId', 'emoji'],
            where: { storyId: { in: ids } },
            _count: { _all: true },
          });
    for (const row of rows) {
      const id = (row as { reelId?: string | null; storyId?: string | null })[
        kind === 'reel' ? 'reelId' : 'storyId'
      ];
      if (!id) continue;
      const t = out.get(id) ?? this.emptyTotals();
      t[row.emoji] = row._count._all;
      out.set(id, t);
    }
    return out;
  }

  /** 404 unless the target is public now (and the feature is on). */
  async requireTarget(kind: ReactionTarget, id: string): Promise<void> {
    const on = await this.flags.isEnabled('store_reels_stories_enabled');
    const found =
      on &&
      (kind === 'reel'
        ? await this.prisma.reel.count({ where: publicReelWhere({ id }) })
        : await this.prisma.story.count({
            where: activeStoryWhere(new Date(), { id }),
          }));
    if (!found) {
      throw new NotFoundException(
        kind === 'reel'
          ? { code: 'REEL_NOT_FOUND', message: 'Reel not found' }
          : { code: 'STORY_NOT_FOUND', message: 'Story not found' },
      );
    }
  }

  async set(
    userId: string,
    kind: ReactionTarget,
    id: string,
    emoji: ReactionEmoji,
  ) {
    await this.requireTarget(kind, id);
    const target = kind === 'reel' ? { reelId: id } : { storyId: id };
    await this.prisma.contentReaction.upsert({
      where:
        kind === 'reel'
          ? { userId_reelId: { userId, reelId: id } }
          : { userId_storyId: { userId, storyId: id } },
      create: { userId, emoji, ...target },
      update: { emoji },
    });
    return { emoji };
  }

  async clear(userId: string, kind: ReactionTarget, id: string) {
    await this.prisma.contentReaction.deleteMany({
      where: {
        userId,
        ...(kind === 'reel' ? { reelId: id } : { storyId: id }),
      },
    });
    return { emoji: null };
  }

  /** Her own reactions on the given items (ids she cannot see are just absent). */
  async mine(userId: string, reelIds: string[], storyIds: string[]) {
    const rows = await this.prisma.contentReaction.findMany({
      where: {
        userId,
        OR: [
          ...(reelIds.length ? [{ reelId: { in: reelIds } }] : []),
          ...(storyIds.length ? [{ storyId: { in: storyIds } }] : []),
        ],
      },
      select: { reelId: true, storyId: true, emoji: true },
    });
    const reels: Record<string, ReactionEmoji> = {};
    const stories: Record<string, ReactionEmoji> = {};
    for (const r of rows) {
      if (r.reelId) reels[r.reelId] = r.emoji;
      if (r.storyId) stories[r.storyId] = r.emoji;
    }
    return { reels, stories };
  }
}
