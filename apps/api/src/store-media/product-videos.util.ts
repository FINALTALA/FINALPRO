import { BadRequestException, ConflictException } from '@nestjs/common';
import { Prisma, ReelKind } from '../../generated/prisma/client';
import { AuditLogService } from '../audit/audit-log.service';

/**
 * «فيديوهات المنتج والريل الإعلاني الموحّد» (2026-12-03): the product-entry
 * side of product videos, as plain functions inside the caller's
 * transaction (drafts, publish, edit apply). A product video is a reel of
 * kind PRODUCT, uploaded first (not attached), referenced by id in the
 * draft (`colors[i].videos`, `shared_videos`, `primary_video`), and
 * attached to the product when the product is published or its edit draft
 * applied - the same moment its images become the product's.
 */

type Db = Prisma.TransactionClient;

export interface DraftVideoFields {
  colors?: { key: string; videos?: string[] }[];
  shared_videos?: string[];
  primary_video?: string | null;
}

/** Every video id a payload refers to (each at most once - normalised). */
export function payloadVideoIds(p: DraftVideoFields): string[] {
  return [
    ...(p.colors ?? []).flatMap((c) => c.videos ?? []),
    ...(p.shared_videos ?? []),
  ];
}

function notUsable(ids: string[]) {
  return new BadRequestException({
    code: 'PRODUCT_VIDEO_NOT_USABLE',
    message:
      'Only product videos uploaded to this store (and not used by another product) can be used',
    details: ids.map((id) => ({ video_id: id })),
  });
}

/**
 * The payload's videos are this store's product videos, not deleted, and
 * either not attached yet or attached to `offerId` (an edit of that same
 * product). Never a store reel, never another store's or another product's
 * video. Checked on every draft save and again when publishing / applying.
 */
export async function assertDraftVideos(
  db: Db,
  vendorId: string,
  p: DraftVideoFields,
  offerId: string | null,
): Promise<void> {
  const ids = payloadVideoIds(p);
  if (ids.length === 0) return;
  // a share lock until this save / publish commits: the clean-up of unsaved
  // uploads (StoreMediaSweepService) waits for it, then sees the draft
  await db.$queryRaw`SELECT id FROM reels WHERE id = ANY(${ids}::text[]) ORDER BY id FOR SHARE`;
  const rows = await db.reel.findMany({
    where: { id: { in: ids } },
    select: {
      id: true,
      vendorId: true,
      kind: true,
      deletedAt: true,
      productVideo: { select: { vendorOfferId: true } },
    },
  });
  const byId = new Map(rows.map((r) => [r.id, r]));
  const bad = ids.filter((id) => {
    const r = byId.get(id);
    return (
      !r ||
      r.vendorId !== vendorId ||
      r.kind !== ReelKind.PRODUCT ||
      r.deletedAt !== null ||
      (r.productVideo !== null && r.productVideo.vendorOfferId !== offerId)
    );
  });
  if (bad.length) throw notUsable(bad);
}

/**
 * The product's videos as an edit draft's fields: per draft colour key (the
 * product colour it stands for), the shared ones, the primary one. Deleted
 * videos are not part of the product any more; hidden ones are (the owner
 * keeps them, still hidden).
 */
export async function productVideoFields(
  db: Db,
  offerId: string,
  keyOfColorId: Map<string, string>,
): Promise<{
  byKey: Map<string, string[]>;
  shared: string[];
  primary: string | null;
}> {
  const rows = await db.productVideo.findMany({
    where: { vendorOfferId: offerId, reel: { deletedAt: null } },
    orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }, { reelId: 'asc' }],
    select: { reelId: true, offerColorId: true, isPrimary: true },
  });
  const byKey = new Map<string, string[]>();
  const shared: string[] = [];
  for (const r of rows) {
    const key = r.offerColorId ? keyOfColorId.get(r.offerColorId) : undefined;
    if (r.offerColorId && key) {
      byKey.set(key, [...(byKey.get(key) ?? []), r.reelId]);
    } else if (!r.offerColorId) shared.push(r.reelId);
  }
  return {
    byKey,
    shared,
    primary: rows.find((r) => r.isPrimary)?.reelId ?? null,
  };
}

/**
 * Makes the product's videos exactly what the payload says (the offer row is
 * locked by the caller): each listed video attached to this product, its
 * colour (by the draft colour key) or shared, in the listed order, shown
 * (a newly attached video is PUBLISHED; one the owner hid stays hidden);
 * a video of the product no longer listed is deleted (its file goes 30 days
 * later, the existing sweep); the primary reel set or cleared. All in the
 * caller's transaction; the database re-checks at commit (<= 5 per colour,
 * one primary, the primary visible).
 */
export async function syncProductVideos(
  tx: Db,
  auditLog: AuditLogService,
  args: {
    vendorId: string;
    offerId: string;
    payload: DraftVideoFields;
    colorIdOf: (key: string) => string | undefined;
    userId: string;
    correlationId?: string;
  },
): Promise<void> {
  const { vendorId, offerId, payload } = args;
  const desired: {
    id: string;
    offerColorId: string | null;
    sortOrder: number;
  }[] = [];
  for (const c of payload.colors ?? []) {
    const colorId = args.colorIdOf(c.key);
    (c.videos ?? []).forEach((id, i) => {
      if (!colorId) throw notUsable([id]);
      desired.push({ id, offerColorId: colorId, sortOrder: i });
    });
  }
  (payload.shared_videos ?? []).forEach((id, i) =>
    desired.push({ id, offerColorId: null, sortOrder: i }),
  );
  const current = await tx.productVideo.findMany({
    where: { vendorOfferId: offerId, reel: { deletedAt: null } },
    select: { reelId: true, isPrimary: true },
  });
  if (desired.length === 0 && current.length === 0) return;

  const all = [
    ...new Set([...desired.map((d) => d.id), ...current.map((c) => c.reelId)]),
  ].sort();
  await tx.$queryRaw`SELECT id FROM reels WHERE id = ANY(${all}::text[]) ORDER BY id FOR UPDATE`;
  await assertDraftVideos(tx, vendorId, payload, offerId);

  const before = {
    videos: current.map((c) => c.reelId),
    primary: current.find((c) => c.isPrimary)?.reelId ?? null,
  };
  // the primary first cleared, set again below (one per product, at commit)
  await tx.productVideo.updateMany({
    where: { vendorOfferId: offerId, isPrimary: true },
    data: { isPrimary: false },
  });
  const keep = new Set(desired.map((d) => d.id));
  const removed = current.filter((c) => !keep.has(c.reelId));
  if (removed.length) {
    await tx.reel.updateMany({
      where: { id: { in: removed.map((r) => r.reelId) } },
      data: { deletedAt: new Date() },
    });
  }
  const now = new Date();
  for (const d of desired) {
    await tx.productVideo.upsert({
      where: { reelId: d.id },
      create: {
        reelId: d.id,
        vendorId,
        vendorOfferId: offerId,
        offerColorId: d.offerColorId,
        sortOrder: d.sortOrder,
      },
      update: { offerColorId: d.offerColorId, sortOrder: d.sortOrder },
    });
    // a newly attached video is shown at once (a hidden one stays hidden)
    await tx.reel.updateMany({
      where: { id: d.id, status: 'DRAFT' },
      data: { status: 'PUBLISHED', publishedAt: now },
    });
  }
  const primary = payload.primary_video ?? null;
  if (primary) {
    const reel = await tx.reel.findUnique({
      where: { id: primary },
      select: { status: true },
    });
    if (reel?.status !== 'PUBLISHED') {
      throw new ConflictException({
        code: 'PRODUCT_PRIMARY_REEL_HIDDEN',
        message:
          'A hidden video cannot be the primary reel - show it first, or choose another',
        details: [{ video_id: primary }],
      });
    }
    await tx.productVideo.update({
      where: { reelId: primary },
      data: { isPrimary: true },
    });
  }
  await auditLog.record(
    {
      actorId: args.userId,
      correlationId: args.correlationId,
      action: 'product_video.set',
      entityType: 'VendorOffer',
      entityId: offerId,
      beforeState: before,
      afterState: {
        videos: desired.map((d) => d.id),
        removed: removed.map((r) => r.reelId),
        primary,
      },
    },
    tx,
  );
}
