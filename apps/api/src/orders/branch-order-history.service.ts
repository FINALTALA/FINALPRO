import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import { readActorSnapshot } from '../audit/audit-actor-context';
import { PrismaService } from '../prisma/prisma.service';
import { shortName } from './branch-order-queue.service';

/**
 * «سجل الإنجاز» (2026-11-25): the OWNER's record of finished orders - COMPLETED,
 * and closed by a cancellation (CANCELLED, or REFUNDED when it was paid
 * online) - of one branch or every branch, newest first. READ ONLY.
 *
 * Every time and every «who» comes from what the system recorded: the order's
 * own columns (preparationStartedAt / readyAt / completedAt and who) and,
 * where an older order has no such column, its audit trail (the status
 * changes, each with the actor snapshot of that moment). Nothing is guessed:
 * a step without a record is null («غير مسجّل» on the screen), and a duration
 * exists only between two recorded steps. The shopper appears as a short
 * name only (no phone, no address, never the pickup code).
 *
 * The controller lets only the store's OWNER in (RequireVendorRole); a branch
 * employee gets 403 whatever the link.
 */
export const HISTORY_STATUSES = ['COMPLETED', 'CANCELLED', 'REFUNDED'] as const;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;

export type Who =
  | {
      kind: 'owner' | 'employee';
      name: string | null;
      branch_name?: string | null;
    }
  | { kind: 'customer' }
  | { kind: 'system' }
  | { kind: 'platform' }
  | { kind: 'unrecorded' };

export interface Step {
  at: string | null;
  by: Who | null;
}

@Injectable()
export class BranchOrderHistoryService {
  constructor(private readonly prisma: PrismaService) {}

  async list(
    vendorId: string,
    branchId: string | null,
    q: { cursor?: string; limit?: number },
  ) {
    if (branchId) {
      const b = await this.prisma.storeBranch.findFirst({
        where: { id: branchId, vendorId },
        select: { id: true },
      });
      if (!b) {
        throw new NotFoundException({
          code: 'BRANCH_NOT_FOUND',
          message: 'Branch not found for this store',
        });
      }
    }
    const limit = Math.min(Math.max(q.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT);
    const offset = Math.max(Number.parseInt(q.cursor ?? '0', 10) || 0, 0);
    const filters: Prisma.Sql[] = [
      Prisma.sql`bo."vendorId" = ${vendorId}`,
      Prisma.sql`bo.status::text IN ('COMPLETED', 'CANCELLED', 'REFUNDED')`,
    ];
    if (branchId) filters.push(Prisma.sql`bo."branchId" = ${branchId}`);
    // the moment it finished: completedAt, else the recorded status change to
    // the final status (older orders), else - only for ordering - updatedAt
    const page = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT bo.id
      FROM branch_orders bo
      LEFT JOIN LATERAL (
        SELECT a."occurredAt" AS occurred
        FROM audit_logs a
        WHERE a."entityType" = 'BranchOrder' AND a."entityId" = bo.id
          AND a.action = 'branch_order.status_changed'
          AND a."afterState"->>'status' = bo.status::text
        ORDER BY a."occurredAt" DESC
        LIMIT 1
      ) fin ON TRUE
      WHERE ${Prisma.join(filters, ' AND ')}
      ORDER BY COALESCE(bo."completedAt", fin.occurred, bo."updatedAt") DESC, bo.id DESC
      LIMIT ${limit + 1} OFFSET ${offset}`;
    const shown = page.slice(0, limit).map((r) => r.id);
    const [orders, audits] = await Promise.all([
      this.prisma.branchOrder.findMany({
        where: { id: { in: shown } },
        select: {
          id: true,
          branchId: true,
          status: true,
          fulfilmentMethod: true,
          paymentMethod: true,
          createdAt: true,
          preparationStartedAt: true,
          preparationStartedByRole: true,
          preparationStartedBy: {
            select: { customerProfile: { select: { displayName: true } } },
          },
          readyAt: true,
          readyByRole: true,
          readyBy: {
            select: { customerProfile: { select: { displayName: true } } },
          },
          completedAt: true,
          cancellationReason: true,
          cancellationReasonCode: true,
          branch: { select: { name: true } },
          customerOrder: {
            select: {
              customer: { select: { displayName: true, userId: true } },
            },
          },
        },
      }),
      this.prisma.auditLog.findMany({
        where: {
          entityType: 'BranchOrder',
          entityId: { in: shown },
          action: {
            in: [
              'branch_order.status_changed',
              'branch_order.cancelled_by_store',
            ],
          },
        },
        orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }],
        select: {
          entityId: true,
          action: true,
          actorId: true,
          afterState: true,
          occurredAt: true,
        },
      }),
    ]);
    const branchNames = new Map(
      (
        await this.prisma.storeBranch.findMany({
          where: { vendorId },
          select: { id: true, name: true },
        })
      ).map((b) => [b.id, b.name]),
    );
    const byId = new Map(orders.map((o) => [o.id, o]));
    const auditsOf = new Map<string, typeof audits>();
    for (const a of audits) {
      const list = auditsOf.get(a.entityId) ?? [];
      list.push(a);
      auditsOf.set(a.entityId, list);
    }

    const items = shown.flatMap((id) => {
      const o = byId.get(id);
      if (!o) return [];
      const rows = auditsOf.get(id) ?? [];
      const customerUserId = o.customerOrder.customer.userId;
      const who = (a: (typeof rows)[number]): Who => {
        if (!a.actorId) return { kind: 'system' };
        if (a.actorId === customerUserId) return { kind: 'customer' };
        const snap = readActorSnapshot(a.afterState);
        if (!snap) return { kind: 'unrecorded' };
        if (snap.role === 'PLATFORM_STAFF') return { kind: 'platform' };
        return {
          kind: snap.role === 'OWNER' ? 'owner' : 'employee',
          name: snap.display_name,
          ...(snap.branch_id
            ? { branch_name: branchNames.get(snap.branch_id) ?? null }
            : {}),
        };
      };
      /** the first recorded change INTO one of `statuses` */
      const into = (statuses: string[]): Step | null => {
        const a = rows.find(
          (r) =>
            r.action === 'branch_order.status_changed' &&
            statuses.includes(statusOf(r.afterState) ?? ''),
        );
        return a ? { at: a.occurredAt.toISOString(), by: who(a) } : null;
      };
      const person = (
        p: { customerProfile: { displayName: string | null } | null } | null,
        role: string | null,
      ): Who | null =>
        p || role
          ? {
              kind: role === 'BRANCH_EMPLOYEE' ? 'employee' : 'owner',
              name: p?.customerProfile?.displayName ?? null,
            }
          : null;

      const created: Step = {
        at: o.createdAt.toISOString(),
        by: { kind: 'customer' },
      };
      const prepStarted: Step | null = o.preparationStartedAt
        ? {
            at: o.preparationStartedAt.toISOString(),
            by: person(o.preparationStartedBy, o.preparationStartedByRole),
          }
        : into(['PREPARING']);
      const ready: Step | null = o.readyAt
        ? { at: o.readyAt.toISOString(), by: person(o.readyBy, o.readyByRole) }
        : null;
      const sent = o.fulfilmentMethod === 'DELIVERY' ? into(['SENT']) : null;
      const handedOver = into(
        o.fulfilmentMethod === 'DELIVERY' ? ['DELIVERED'] : ['PICKED_UP'],
      );
      const finalChange = into([o.status]);
      const finished: Step | null =
        o.status === 'COMPLETED' && o.completedAt
          ? {
              at: o.completedAt.toISOString(),
              by: finalChange?.by ?? null,
            }
          : finalChange;
      const cancelDecision = rows.find(
        (r) => r.action === 'branch_order.cancelled_by_store',
      );
      const steps = {
        created,
        preparation_started: prepStarted,
        ready,
        ...(o.fulfilmentMethod === 'DELIVERY' ? { sent } : {}),
        handed_over: o.status === 'COMPLETED' ? handedOver : null,
        finished,
      };
      const ms = (s: Step | null | undefined) =>
        s?.at ? new Date(s.at).getTime() : null;
      const span = (a: Step | null | undefined, b: Step | null | undefined) => {
        const x = ms(a);
        const y = ms(b);
        return x !== null && y !== null && y >= x
          ? Math.round((y - x) / 60000)
          : null;
      };
      return [
        {
          id: o.id,
          number: o.id.slice(0, 8),
          branch_id: o.branchId,
          branch_name: o.branch.name,
          status: o.status,
          outcome: o.status === 'COMPLETED' ? 'completed' : 'cancelled',
          fulfilment_method: o.fulfilmentMethod,
          payment_method: o.paymentMethod,
          customer_short: shortName(o.customerOrder.customer.displayName),
          steps,
          // minutes between recorded steps only (null when either is missing)
          durations: {
            to_preparation: span(created, prepStarted),
            preparation_to_ready: span(prepStarted, ready),
            ready_to_finished: span(ready, finished),
            total: span(created, finished),
          },
          cancellation:
            o.status === 'COMPLETED'
              ? null
              : {
                  reason_code: o.cancellationReasonCode,
                  reason_note:
                    stringField(cancelDecision?.afterState, 'reason_note') ??
                    o.cancellationReason,
                },
        },
      ];
    });
    return {
      items,
      next_cursor: page.length > limit ? String(offset + limit) : null,
      scope: branchId ? 'branch' : 'all',
    };
  }
}

function statusOf(state: unknown): string | null {
  if (!state || typeof state !== 'object') return null;
  const s = (state as Record<string, unknown>).status;
  return typeof s === 'string' ? s : null;
}

function stringField(state: unknown, key: string): string | null {
  if (!state || typeof state !== 'object') return null;
  const v = (state as Record<string, unknown>)[key];
  return typeof v === 'string' ? v : null;
}
