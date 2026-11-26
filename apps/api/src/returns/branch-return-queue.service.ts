import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import { readActorSnapshot } from '../audit/audit-actor-context';
import { VendorMembership } from '../auth/vendor-membership.guard';
import { actorView, shortName } from '../orders/branch-order-queue.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  SIZE_GUIDE_SNAPSHOT_SELECT,
  sizeGuideSnapshotDto,
} from '../size-guides/size-guide-snapshot';
import { loadOpeningStates } from '../common/branch-opening.util';
import { piecesAmount } from './return-cycle.rules';
import { ESCALATION_TIMEOUT_HOURS } from './return-sweep.service';
import { assertMayReceiveAt, isDisputeOpen } from './returns.service';
import {
  RETURN_VIEW_INCLUDE,
  allowedBranchId,
  itemView,
  moneyView,
  numOrNull,
  replacementView,
  variantImages,
} from './return-views';

/**
 * IX-P2 «لوحة إرجاعات الفرع» (2026-11-23): the branch's returns board -
 * READ ONLY. Every action stays on the existing endpoints (decision,
 * redeem) with their own checks; the code preview below never writes.
 *
 * Tabs are views of the REAL statuses (no new state):
 *   pending_decision = REQUESTED · awaiting_dropoff = APPROVED_AWAITING_DROPOFF
 *   · completed = RECEIVED, REFUND_PROCESSING, REFUNDED, EXCHANGED
 *   · closed = REJECTED, REJECTED_CLOSED, ADMIN_REJECTED, EXPIRED,
 *     CANCELLED_BY_CUSTOMER · platform = ESCALATED.
 *
 * A branch's returns are the returns of ITS orders (the branch that decides
 * them, as the existing decision endpoint). The raw return code is never
 * part of any answer here (IX-P1): it is the shopper's proof at the counter.
 */
export const RETURN_QUEUE_TABS = [
  'pending_decision',
  'awaiting_dropoff',
  'awaiting_owner',
  'refund_due',
  'piece_pickup',
  'completed',
  'closed',
  'platform',
] as const;
export type ReturnQueueTab = (typeof RETURN_QUEUE_TABS)[number];

export interface ReturnQueueQuery {
  tab?: ReturnQueueTab;
  outcome?: 'RETURN' | 'EXCHANGE';
  /** created on or after / on or before (YYYY-MM-DD, Palestine time) */
  from?: string;
  to?: string;
  q?: string;
  /** owner, all branches: narrow to one branch */
  branch?: string;
  cursor?: string;
  limit?: number;
}

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
const TIMELINE_LIMIT = 200;
const ZONE = 'Asia/Hebron';

const BUCKET = Prisma.sql`CASE
    WHEN r.status = 'REQUESTED' THEN 'pending_decision'
    WHEN r.status = 'APPROVED_AWAITING_DROPOFF' THEN 'awaiting_dropoff'
    WHEN r.status = 'ESCALATED' THEN 'platform'
    WHEN r.status = 'AWAITING_OWNER_DECISION' THEN 'awaiting_owner'
    WHEN r.status = 'REFUND_PROCESSING' THEN 'refund_due'
    WHEN r."piecesReturnDueAt" IS NOT NULL AND r."piecesReturnedAt" IS NULL THEN 'piece_pickup'
    WHEN r.status IN ('RECEIVED', 'REFUNDED', 'EXCHANGED') THEN 'completed'
    ELSE 'closed'
  END`;

export function bucketOfReturn(
  status: string,
  pieceWaiting = false,
): ReturnQueueTab {
  // same order as BUCKET: a refund still due first, then a waiting piece
  if (
    pieceWaiting &&
    ![
      'REQUESTED',
      'APPROVED_AWAITING_DROPOFF',
      'ESCALATED',
      'AWAITING_OWNER_DECISION',
      'REFUND_PROCESSING',
    ].includes(status)
  ) {
    return 'piece_pickup';
  }
  switch (status) {
    case 'REQUESTED':
      return 'pending_decision';
    case 'APPROVED_AWAITING_DROPOFF':
      return 'awaiting_dropoff';
    case 'ESCALATED':
      return 'platform';
    case 'AWAITING_OWNER_DECISION':
      return 'awaiting_owner';
    case 'REFUND_PROCESSING':
      return 'refund_due';
    case 'RECEIVED':
    case 'REFUNDED':
    case 'EXCHANGED':
      return 'completed';
    default:
      return 'closed';
  }
}

/** An order number or a return number (the first characters of the id), or
 * the last 4 digits of the shopper's phone. Never the return code. */
function searchCondition(raw: string | undefined): Prisma.Sql | null {
  const q = (raw ?? '')
    .trim()
    .replace(/^#/, '')
    .replace(/\s+/g, '')
    .toLowerCase();
  if (!q) return null;
  const parts: Prisma.Sql[] = [];
  if (/^[0-9a-f-]{4,36}$/.test(q)) {
    parts.push(Prisma.sql`lower(bo.id) LIKE ${`${q}%`}`);
    parts.push(Prisma.sql`lower(r.id) LIKE ${`${q}%`}`);
  }
  if (/^\d{4}$/.test(q)) {
    parts.push(Prisma.sql`u.phone LIKE ${`%${q}`}`);
  }
  if (parts.length === 0) return Prisma.sql`FALSE`;
  return Prisma.sql`(${Prisma.join(parts, ' OR ')})`;
}

type Viewer = { userId: string; membership: VendorMembership };
const isOwner = (v: Viewer) => v.membership.role === 'OWNER';

const RETURN_INCLUDE = {
  ...RETURN_VIEW_INCLUDE,
  branchOrderItem: {
    include: {
      ...RETURN_VIEW_INCLUDE.branchOrderItem.include,
      sizeGuideVersionSnapshot: { select: SIZE_GUIDE_SNAPSHOT_SELECT },
    },
  },
} satisfies Prisma.ReturnInclude;

type ReturnRow = Prisma.ReturnGetPayload<{ include: typeof RETURN_INCLUDE }>;

@Injectable()
export class BranchReturnQueueService {
  constructor(private readonly prisma: PrismaService) {}

  private async requireBranch(vendorId: string, branchId: string) {
    const branch = await this.prisma.storeBranch.findUnique({
      where: { id: branchId },
      select: { id: true, vendorId: true, name: true },
    });
    if (!branch || branch.vendorId !== vendorId) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch not found for this vendor',
      });
    }
    return branch;
  }

  private imagesFor(vendorId: string, variantIds: string[]) {
    return variantImages(this.prisma, vendorId, variantIds);
  }

  // ------------------------------------------------------------------
  // The list
  // ------------------------------------------------------------------

  /**
   * The returns of one branch's orders, or - branchId null, OWNER only (the
   * caller enforces it, this re-checks) - of every branch of the store,
   * optionally narrowed with query.branch.
   */
  async list(
    vendorId: string,
    branchId: string | null,
    viewer: Viewer,
    query: ReturnQueueQuery,
  ) {
    if (branchId) await this.requireBranch(vendorId, branchId);
    else if (!isOwner(viewer)) {
      throw new ForbiddenException({
        code: 'RETURN_QUEUE_ALL_BRANCHES_OWNER_ONLY',
        message: 'Only the store owner can list the returns of every branch',
      });
    }
    if (!branchId && query.branch)
      await this.requireBranch(vendorId, query.branch);
    const scopeBranch = branchId ?? query.branch ?? null;
    const tab: ReturnQueueTab = query.tab ?? 'pending_decision';
    const limit = Math.min(
      Math.max(query.limit ?? DEFAULT_LIMIT, 1),
      MAX_LIMIT,
    );
    const offset = query.cursor ? Number(query.cursor) : 0;

    const filters: Prisma.Sql[] = [Prisma.sql`r."vendorId" = ${vendorId}`];
    if (query.outcome) {
      filters.push(Prisma.sql`r."desiredOutcome"::text = ${query.outcome}`);
    }
    if (query.from) {
      filters.push(
        Prisma.sql`(r."createdAt" AT TIME ZONE ${ZONE})::date >= ${query.from}::date`,
      );
    }
    if (query.to) {
      filters.push(
        Prisma.sql`(r."createdAt" AT TIME ZONE ${ZONE})::date <= ${query.to}::date`,
      );
    }
    const search = searchCondition(query.q);
    if (search) filters.push(search);
    const otherFilters = [...filters];
    if (scopeBranch) filters.push(Prisma.sql`bo."branchId" = ${scopeBranch}`);

    const from = Prisma.sql`
      FROM returns r
      JOIN branch_order_items boi ON boi.id = r."branchOrderItemId"
      JOIN branch_orders bo ON bo.id = boi."branchOrderId"
      JOIN customer_orders co ON co.id = bo."customerOrderId"
      JOIN customer_profiles cp ON cp.id = co."customerId"
      JOIN users u ON u.id = cp."userId"`;
    const base = Prisma.sql`
      SELECT r.id, r."createdAt" AS created_at, r."updatedAt" AS updated_at,
        r."codeExpiresAt" AS code_expires_at, r."escalatedAt" AS escalated_at,
        ${BUCKET} AS bucket
      ${from}
      WHERE ${Prisma.join(filters, ' AND ')}`;
    // the tab's own working order: the nearest deadline first, finished ones newest first
    const orderBy =
      tab === 'pending_decision'
        ? Prisma.sql`q.created_at ASC, q.id ASC`
        : tab === 'awaiting_dropoff'
          ? Prisma.sql`q.code_expires_at ASC NULLS LAST, q.id ASC`
          : tab === 'platform'
            ? Prisma.sql`q.escalated_at ASC NULLS LAST, q.id ASC`
            : tab === 'awaiting_owner' ||
                tab === 'refund_due' ||
                tab === 'piece_pickup'
              ? Prisma.sql`q.updated_at ASC, q.id ASC`
              : Prisma.sql`q.updated_at DESC, q.id DESC`;
    const page = await this.prisma.$queryRaw<{ id: string }[]>`
      WITH q AS (${base})
      SELECT q.id FROM q WHERE q.bucket = ${tab}
      ORDER BY ${orderBy}
      LIMIT ${limit + 1} OFFSET ${offset}`;
    const countRows = await this.prisma.$queryRaw<
      { bucket: string; n: number }[]
    >`WITH q AS (${base})
      SELECT q.bucket, count(*)::int AS n FROM q GROUP BY q.bucket`;
    const counts: Record<ReturnQueueTab, number> = {
      pending_decision: 0,
      awaiting_dropoff: 0,
      awaiting_owner: 0,
      refund_due: 0,
      piece_pickup: 0,
      completed: 0,
      closed: 0,
      platform: 0,
    };
    for (const c of countRows) {
      if (c.bucket in counts) counts[c.bucket as ReturnQueueTab] = c.n;
    }
    // all branches: each branch's open returns (decision, drop-off, platform)
    let branchCounts: { branch_id: string; open: number }[] | undefined;
    if (!branchId) {
      const per = await this.prisma.$queryRaw<
        { branch_id: string; n: number }[]
      >`SELECT bo."branchId" AS branch_id, count(*)::int AS n
        ${from}
        WHERE ${Prisma.join(otherFilters, ' AND ')}
          AND r.status IN ('REQUESTED', 'APPROVED_AWAITING_DROPOFF', 'ESCALATED', 'AWAITING_OWNER_DECISION', 'REFUND_PROCESSING')
        GROUP BY bo."branchId"`;
      branchCounts = per.map((p) => ({ branch_id: p.branch_id, open: p.n }));
    }

    const shown = page.slice(0, limit).map((p) => p.id);
    const rows = await this.prisma.return.findMany({
      where: { id: { in: shown } },
      include: RETURN_INCLUDE,
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    const images = await this.imagesFor(
      vendorId,
      rows.map((r) => r.branchOrderItem.offerVariantId),
    );
    const items = shown.flatMap((id) => {
      const r = byId.get(id);
      return r ? [this.row(r, images)] : [];
    });
    return {
      items,
      next_cursor: page.length > limit ? String(offset + limit) : null,
      counts,
      ...(branchCounts ? { branch_counts: branchCounts } : {}),
      scope: branchId ? 'branch' : 'all',
      tab,
    };
  }

  private row(r: ReturnRow, images: Map<string, string>) {
    const item = r.branchOrderItem;
    const order = item.branchOrder;
    return {
      id: r.id,
      number: r.id.slice(0, 8),
      order_id: order.id,
      order_number: order.id.slice(0, 8),
      branch_id: order.branchId,
      branch_name: order.branch.name,
      status: r.status,
      bucket: bucketOfReturn(
        r.status,
        !!r.piecesReturnDueAt && !r.piecesReturnedAt,
      ),
      awaiting_replacement: !!r.awaitingReplacementAt,
      outcome: r.desiredOutcome,
      reason: r.reason,
      created_at: r.createdAt.toISOString(),
      item: itemView(r, images),
      customer_short: shortName(order.customerOrder.customer.displayName),
      money: moneyView(r),
      deadline: deadlineOf(r),
    };
  }

  // ------------------------------------------------------------------
  // One return
  // ------------------------------------------------------------------

  private async requireReturn(
    vendorId: string,
    branchId: string,
    returnId: string,
  ): Promise<ReturnRow> {
    const r = await this.prisma.return.findUnique({
      where: { id: returnId },
      include: RETURN_INCLUDE,
    });
    if (
      !r ||
      r.vendorId !== vendorId ||
      r.branchOrderItem.branchOrder.branchId !== branchId
    ) {
      throw new NotFoundException({
        code: 'RETURN_NOT_FOUND',
        message: 'Return not found for this branch',
      });
    }
    return r;
  }

  async detail(
    vendorId: string,
    branchId: string,
    returnId: string,
    viewer: Viewer,
  ) {
    await this.requireBranch(vendorId, branchId);
    const r = await this.requireReturn(vendorId, branchId, returnId);
    const order = r.branchOrderItem.branchOrder;
    const images = await this.imagesFor(vendorId, [
      r.branchOrderItem.offerVariantId,
      ...(r.replacementOfferVariant ? [r.replacementOfferVariant.id] : []),
    ]);
    const own = order.customerOrder.customer.userId === viewer.userId;
    const rv = r.replacementOfferVariant;
    const allowedId = allowedBranchId(r);
    const allowed =
      allowedId === order.branchId
        ? { id: order.branch.id, name: order.branch.name }
        : {
            id: allowedId,
            name: r.replacementBranch?.name ?? order.branch.name,
          };
    return {
      ...this.row(r, images),
      reason_note: r.reasonNote,
      photo_urls: r.photoUrls,
      size_guide: sizeGuideSnapshotDto(
        r.branchOrderItem.sizeGuideVersionSnapshot,
      ),
      policy: {
        mode: order.returnPolicySnapshotMode,
        // «دورة الإرجاعات V1»: the effective terms (14 days at least, free)
        window_days: Math.max(order.returnPolicySnapshotWindowDays ?? 0, 14),
        fee_ils: order.returnPolicySnapshotFeeIls === null ? null : 0,
        exchange_fee_ils: numOrNull(order.returnPolicySnapshotExchangeFeeIls),
      },
      payment_method: order.paymentMethod,
      replacement: rv ? replacementView(r, images) : null,
      rejection_reason: r.rejectionReason,
      rejected_at: r.rejectedAt?.toISOString() ?? null,
      dispute_deadline_at: r.disputeDeadlineAt?.toISOString() ?? null,
      escalated_at: r.escalatedAt?.toISOString() ?? null,
      code_expires_at: r.codeExpiresAt?.toISOString() ?? null,
      received: r.receivedAt
        ? {
            at: r.receivedAt.toISOString(),
            branch_id: r.receivingBranch?.id ?? null,
            branch_name: r.receivingBranch?.name ?? null,
            condition: r.itemCondition,
          }
        : null,
      is_own_return: own,
      // the existing decision endpoint's own conditions; it decides again
      can_decide: r.status === 'REQUESTED' && !own,
      // «دورة الإرجاعات V1»: the ONE branch where it may be handed in
      receive_at:
        r.status === 'APPROVED_AWAITING_DROPOFF'
          ? {
              any_branch: false as const,
              branch_id: allowed.id,
              branch_name: allowed.name,
            }
          : null,
      ...this.cycleOf(r, viewer, own, allowed),
    };
  }

  /**
   * «دورة الإرجاعات V1»: the piece-by-piece inspection, the owner's decision,
   * a refusal at the counter, the refund hand-over and what this viewer may
   * do now (the endpoints decide again). Inspection notes are the store's
   * (never the customer's); the owner's own decision note is hers alone.
   */
  private cycleOf(
    r: ReturnRow,
    viewer: Viewer,
    own: boolean,
    allowed: { id: string; name: string },
  ) {
    const owner = isOwner(viewer);
    const damaged = r.unitInspections.filter(
      (u) => u.condition === 'CUSTOMER_DAMAGE',
    ).length;
    const refundDue =
      r.status === 'REFUND_PROCESSING' &&
      r.refund !== null &&
      !r.refundPaidOutAt;
    return {
      allowed_branch: allowed,
      dropoff_deadline_at: r.dropoffDeadlineAt?.toISOString() ?? null,
      units: r.unitInspections.map((u) => ({
        index: u.unitIndex,
        condition: u.condition,
        restocked: u.restocked,
        note: u.note,
      })),
      inspected: r.inspectedAt
        ? { at: r.inspectedAt.toISOString(), role: r.inspectedByRole }
        : null,
      owner_decision: r.ownerDecision
        ? {
            decision: r.ownerDecision,
            reason_code: r.ownerDecisionReasonCode,
            amount: numOrNull(r.ownerDecidedAmount),
            at: r.ownerDecidedAt?.toISOString() ?? null,
            note: owner ? r.ownerDecisionNote : null,
          }
        : null,
      counter_refusal: r.counterRefusedAt
        ? {
            reason_code: r.counterRefusalReasonCode,
            note: r.counterRefusalNote,
            at: r.counterRefusedAt.toISOString(),
            role: r.counterRefusedByRole,
          }
        : null,
      payout: r.refund
        ? {
            status: r.refundPaidOutAt ? ('PAID' as const) : ('DUE' as const),
            paid_at: r.refundPaidOutAt?.toISOString() ?? null,
            role: r.refundPaidOutByRole,
          }
        : null,
      exchange_fallback_reason: r.exchangeFallbackReason,
      awaiting_replacement_since:
        r.awaitingReplacementAt?.toISOString() ?? null,
      // owner's correction: a refused piece waiting for the customer
      pieces_return: r.piecesReturnDueAt
        ? {
            due_at: r.piecesReturnDueAt.toISOString(),
            returned_at: r.piecesReturnedAt?.toISOString() ?? null,
            role: r.piecesReturnedByRole,
            note: r.piecesReturnNote,
          }
        : null,
      // her dispute is open: held until SHE chooses to collect and end it
      dispute_open: isDisputeOpen(r, new Date()),
      piece_collection_chosen_at:
        r.piecesCollectionChosenAt?.toISOString() ?? null,
      can_hand_back:
        !own &&
        !!r.piecesReturnDueAt &&
        !r.piecesReturnedAt &&
        (!isDisputeOpen(r, new Date()) || !!r.piecesCollectionChosenAt),
      damaged_pieces: damaged,
      damaged_value: piecesAmount(
        r.branchOrderItem.unitPrice,
        damaged,
      ).toNumber(),
      can_owner_decide: owner && !own && r.status === 'AWAITING_OWNER_DECISION',
      awaiting_owner_for_employee:
        !owner && r.status === 'AWAITING_OWNER_DECISION',
      can_mark_paid:
        refundDue && !own && (owner || r.refund?.method === 'COD_CASH'),
      online_needs_owner:
        refundDue && !owner && r.refund?.method === 'ONLINE_GATEWAY',
    };
  }

  async timeline(
    vendorId: string,
    branchId: string,
    returnId: string,
    viewer: Viewer,
  ) {
    await this.requireBranch(vendorId, branchId);
    const r = await this.requireReturn(vendorId, branchId, returnId);
    const owner = isOwner(viewer);
    const rows = await this.prisma.auditLog.findMany({
      where: { entityType: 'Return', entityId: r.id },
      orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
      take: TIMELINE_LIMIT + 1,
      select: {
        id: true,
        actorId: true,
        action: true,
        afterState: true,
        occurredAt: true,
        actor: {
          select: { customerProfile: { select: { displayName: true } } },
        },
      },
    });
    const snapshots = new Map(
      rows.map((x) => [x.id, readActorSnapshot(x.afterState)]),
    );
    const branchIds = new Set<string>();
    for (const x of rows) {
      const s = snapshots.get(x.id);
      if (s?.branch_id) branchIds.add(s.branch_id);
      const rb = stringField(x.afterState, 'receiving_branch_id');
      if (rb) branchIds.add(rb);
    }
    const branches = branchIds.size
      ? await this.prisma.storeBranch.findMany({
          where: { vendorId, id: { in: [...branchIds] } },
          select: { id: true, name: true },
        })
      : [];
    const branchName = new Map(branches.map((b) => [b.id, b.name]));
    const customerUserId =
      r.branchOrderItem.branchOrder.customerOrder.customer.userId;
    const items = rows.slice(0, TIMELINE_LIMIT).flatMap((x) => {
      const kind = returnEventKind(x.action);
      if (!kind) return [];
      const after = x.afterState;
      const receivingBranch = stringField(after, 'receiving_branch_id');
      return [
        {
          id: x.id,
          at: x.occurredAt.toISOString(),
          kind,
          actor: actorView({
            actorId: x.actorId,
            customerUserId,
            snapshot: snapshots.get(x.id) ?? null,
            currentName: x.actor?.customerProfile?.displayName ?? null,
            viewer,
            orderBranchId: r.branchOrderItem.branchOrder.branchId,
            branchName: owner ? branchName : new Map(),
          }),
          ...(kind === 'received'
            ? {
                condition: stringField(after, 'item_condition'),
                branch_name: receivingBranch
                  ? (branchName.get(receivingBranch) ?? null)
                  : null,
                units: unitsField(after),
              }
            : {}),
          ...(kind === 'refunded' || kind === 'refund_paid'
            ? {
                amount: numberField(after, 'amount'),
                method: stringField(after, 'method'),
              }
            : {}),
          ...(kind === 'owner_decided'
            ? {
                decision: stringField(after, 'decision'),
                reason_code: stringField(after, 'reason_code'),
                amount: numberField(after, 'refund_amount'),
              }
            : {}),
          ...(kind === 'refused_at_counter'
            ? { reason_code: stringField(after, 'reason_code') }
            : {}),
          ...(kind === 'exchange_fallback'
            ? { reason_code: stringField(after, 'reason') }
            : {}),
          ...(kind === 'exchanged'
            ? {
                condition: stringField(after, 'item_condition'),
                amount: numberField(after, 'net_amount'),
                direction: stringField(after, 'direction'),
              }
            : {}),
        },
      ];
    });
    // Steps written in ONE transaction share their time (received + refunded,
    // approved + its code): newest first, and within the same instant the
    // later step of the flow first - a stable, readable order.
    items.sort(
      (a, b) =>
        b.at.localeCompare(a.at) || EVENT_RANK[b.kind] - EVENT_RANK[a.kind],
    );
    return { items, truncated: rows.length > TIMELINE_LIMIT };
  }

  // ------------------------------------------------------------------
  // The code preview (before «استلام»)
  // ------------------------------------------------------------------

  /**
   * POST vendors/:v/returns/lookup - what this code would receive, BEFORE
   * the existing redeem runs. Never writes and never consumes the code; the
   * same who-may-receive-where rule as redeem, checked first (an employee
   * only at her own branch, nothing said about the code otherwise); the
   * same «invalid / used / expired» refusals. The answer holds only what the
   * receiving counter needs - the item, the outcome, the money and where
   * it may be received - never the code, the shopper's note, photos,
   * rejection reason, name or phone.
   */
  async lookup(
    vendorId: string,
    actorUserId: string,
    dto: { code: string; receiving_branch_id: string },
  ) {
    await assertMayReceiveAt(
      this.prisma,
      vendorId,
      actorUserId,
      dto.receiving_branch_id,
    );
    const receiving = await this.prisma.storeBranch.findFirst({
      where: { id: dto.receiving_branch_id, vendorId },
      select: { id: true, name: true },
    });
    if (!receiving) {
      throw new ForbiddenException({
        code: 'RECEIVING_BRANCH_NOT_IN_VENDOR',
        message: 'The receiving branch must belong to this vendor',
      });
    }
    const r = await this.prisma.return.findFirst({
      where: {
        vendorId,
        code: dto.code,
        status: 'APPROVED_AWAITING_DROPOFF',
      },
      include: RETURN_INCLUDE,
    });
    if (!r) {
      throw new ConflictException({
        code: 'INVALID_RETURN_CODE',
        message: 'This code is invalid, already used, or expired',
      });
    }
    if (!r.codeExpiresAt || new Date() > r.codeExpiresAt) {
      throw new ConflictException({
        code: 'RETURN_CODE_EXPIRED',
        message: 'This return code has expired',
      });
    }
    const images = await this.imagesFor(vendorId, [
      r.branchOrderItem.offerVariantId,
      ...(r.replacementOfferVariant ? [r.replacementOfferVariant.id] : []),
    ]);
    const base = this.row(r, images);
    const exchange = r.desiredOutcome === 'EXCHANGE';
    const own =
      r.branchOrderItem.branchOrder.customerOrder.customer.userId ===
      actorUserId;
    // «دورة الإرجاعات V1»: only the order's own branch, and only while open
    const allowedId = allowedBranchId(r);
    const wrongBranch = allowedId !== dto.receiving_branch_id;
    const opening = (
      await loadOpeningStates(this.prisma, [dto.receiving_branch_id])
    ).get(dto.receiving_branch_id);
    const closedNow = opening?.open_now === false;
    // owner's correction: no hours set = no returns received there yet
    const noHours = !opening || opening.open_now === null;
    const rv = r.replacementOfferVariant;
    const allowedName =
      allowedId === r.branchOrderItem.branchOrder.branchId
        ? r.branchOrderItem.branchOrder.branch.name
        : (r.replacementBranch?.name ?? null);
    return {
      return_id: r.id,
      number: base.number,
      order_number: base.order_number,
      outcome: r.desiredOutcome,
      item: base.item,
      replacement: rv
        ? {
            title_ar: rv.vendorOffer.titleAr,
            title_en: rv.vendorOffer.titleEn,
            color_name_ar: rv.offerColor?.nameAr ?? rv.colour,
            color_name_en: rv.offerColor?.nameEn ?? rv.colour,
            color_hex: rv.offerColor?.hex ?? null,
            size_label: rv.size ?? rv.sizeCode,
            image_url: images.get(rv.id) ?? null,
          }
        : null,
      money: base.money,
      code_expires_at: r.codeExpiresAt.toISOString(),
      receiving_branch: receiving,
      allowed_branch: { id: allowedId, name: allowedName },
      // the counter inspects exactly this many pieces
      quantity: r.branchOrderItem.quantity,
      next_open_at: closedNow ? (opening?.next_open_at ?? null) : null,
      can_receive_here: !own && !wrongBranch && !closedNow && !noHours,
      // a refusal at the counter needs the right branch too (not the hours)
      can_refuse_here: !own && !wrongBranch,
      blocked_reason: own
        ? 'SELF_DECISION_FORBIDDEN'
        : wrongBranch
          ? exchange
            ? 'WRONG_BRANCH_FOR_EXCHANGE'
            : 'RETURN_WRONG_BRANCH'
          : noHours
            ? 'BRANCH_HOURS_NOT_SET'
            : closedNow
              ? 'BRANCH_CLOSED_FOR_RETURNS'
              : null,
    };
  }
}

// ------------------------------------------------------------------

/** The deadline that matters in each state - each one the date a sweep acts on. */
function deadlineOf(r: ReturnRow) {
  switch (r.status) {
    case 'REQUESTED':
      return {
        kind: 'escalation' as const,
        at: new Date(
          r.createdAt.getTime() + ESCALATION_TIMEOUT_HOURS * 3_600_000,
        ).toISOString(),
      };
    case 'APPROVED_AWAITING_DROPOFF':
      return r.codeExpiresAt
        ? { kind: 'code_expiry' as const, at: r.codeExpiresAt.toISOString() }
        : null;
    case 'REJECTED':
      return r.disputeDeadlineAt
        ? { kind: 'dispute' as const, at: r.disputeDeadlineAt.toISOString() }
        : null;
    default:
      return null;
  }
}

type ReturnEventKind =
  | 'requested'
  | 'approved'
  | 'rejected'
  | 'cancelled'
  | 'disputed'
  | 'escalated'
  | 'platform_approved'
  | 'platform_rejected'
  | 'code_expired'
  | 'dispute_closed'
  | 'received'
  | 'refunded'
  | 'exchanged'
  // «دورة الإرجاعات V1»
  | 'exchange_fallback'
  | 'dropoff_reminder'
  | 'refused_at_counter'
  | 'owner_decided'
  | 'refund_paid'
  | 'awaiting_replacement'
  | 'pieces_handed_back';

/** The order of the flow, for events written at the same instant. */
const EVENT_RANK: Record<ReturnEventKind, number> = {
  requested: 0,
  cancelled: 1,
  exchange_fallback: 2,
  approved: 2,
  rejected: 2,
  disputed: 3,
  escalated: 3,
  platform_approved: 4,
  platform_rejected: 4,
  dropoff_reminder: 4,
  dispute_closed: 5,
  code_expired: 5,
  refused_at_counter: 6,
  received: 6,
  owner_decided: 7,
  refunded: 8,
  exchanged: 8,
  refund_paid: 9,
  awaiting_replacement: 2,
  pieces_handed_back: 9,
};

function returnEventKind(action: string): ReturnEventKind | null {
  switch (action) {
    case 'return.requested':
      return 'requested';
    case 'return.approved':
    case 'return.exchange_approved':
      return 'approved';
    case 'return.rejected':
      return 'rejected';
    case 'return.cancelled_by_customer':
      return 'cancelled';
    case 'return.disputed':
      return 'disputed';
    case 'return.auto_escalated':
      return 'escalated';
    case 'return.escalation_approved':
    case 'return.exchange_escalation_approved':
      return 'platform_approved';
    case 'return.escalation_admin_rejected':
      return 'platform_rejected';
    case 'return.code_expired':
      return 'code_expired';
    case 'return.dispute_window_closed':
      return 'dispute_closed';
    case 'return.received':
      return 'received';
    case 'return.refund_processed':
      return 'refunded';
    case 'return.exchange_fulfilled':
      return 'exchanged';
    case 'return.exchange_fallback_to_refund':
      return 'exchange_fallback';
    case 'return.dropoff_reminder_sent':
      return 'dropoff_reminder';
    case 'return.refused_at_counter':
      return 'refused_at_counter';
    case 'return.owner_decided':
      return 'owner_decided';
    case 'return.refund_paid_out':
      return 'refund_paid';
    case 'return.awaiting_replacement':
      return 'awaiting_replacement';
    case 'return.pieces_handed_back':
      return 'pieces_handed_back';
    default:
      return null;
  }
}

/** The pieces counted by condition at receipt (never a note). */
function unitsField(state: unknown): Record<string, number> | null {
  if (!state || typeof state !== 'object') return null;
  const v = (state as Record<string, unknown>).units;
  if (!v || typeof v !== 'object') return null;
  const out: Record<string, number> = {};
  for (const [k, n] of Object.entries(v as Record<string, unknown>)) {
    if (typeof n === 'number') out[k] = n;
  }
  return out;
}

function stringField(state: unknown, key: string): string | null {
  if (!state || typeof state !== 'object') return null;
  const v = (state as Record<string, unknown>)[key];
  return typeof v === 'string' ? v : null;
}

function numberField(state: unknown, key: string): number | null {
  if (!state || typeof state !== 'object') return null;
  const v = (state as Record<string, unknown>)[key];
  return typeof v === 'number' ? v : null;
}
