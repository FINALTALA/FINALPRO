import {
  BadRequestException,
  ConflictException,
  Injectable,
} from '@nestjs/common';
import { AuditLogService } from '../audit/audit-log.service';
import { PrismaService } from '../prisma/prisma.service';
import type { PrepActor } from './branch-order-prep.service';
import { delayOf } from './order-delay.rule';

export const DELAY_REASON_MIN = 10;
export const DELAY_REASON_MAX = 500;

/**
 * «التأخر وسبب التأخير في الطلبات» (2026-11-25): «تسجيل سبب التأخير».
 *
 * The owner or an employee of the order's own branch writes why a late order
 * is late. The controller has already applied the store rules (membership,
 * another branch = 404, an employee's own order = 403 OWN_ORDER_FORBIDDEN);
 * here, under the order's row lock:
 *   - the order must be «متأخر الآن» (order-delay.rule.ts), else 409
 *     ORDER_NOT_DELAYED;
 *   - the reason is required: at least 10 characters after trimming
 *     (400 DELAY_REASON_TOO_SHORT), at most 500 (400 DELAY_REASON_TOO_LONG);
 *   - every reason is a NEW row - an earlier one is never edited or removed;
 *   - one audit row with the writer (actor snapshot: role, branch, name -
 *     added by OrderActorContextInterceptor), the time and the text itself.
 * Internal to the store: no notification, nothing the shopper can read.
 */
@Injectable()
export class BranchOrderDelayService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLog: AuditLogService,
  ) {}

  async recordReason(
    branchOrderId: string,
    rawReason: string,
    actor: PrepActor,
    correlationId: string,
  ) {
    const reason = (rawReason ?? '').trim();
    if (Array.from(reason).length < DELAY_REASON_MIN) {
      throw new BadRequestException({
        code: 'DELAY_REASON_TOO_SHORT',
        message: `The delay reason must be at least ${DELAY_REASON_MIN} characters`,
      });
    }
    if (Array.from(reason).length > DELAY_REASON_MAX) {
      throw new BadRequestException({
        code: 'DELAY_REASON_TOO_LONG',
        message: `The delay reason must be at most ${DELAY_REASON_MAX} characters`,
      });
    }
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM branch_orders WHERE id = ${branchOrderId} FOR UPDATE`;
      const o = await tx.branchOrder.findUniqueOrThrow({
        where: { id: branchOrderId },
        select: {
          id: true,
          vendorId: true,
          branchId: true,
          status: true,
          readyAt: true,
          preparationStartedAt: true,
          scheduledDate: true,
          delayDueAt: true,
          deliveryWindow: { select: { startMinute: true } },
        },
      });
      const delay = delayOf({
        status: o.status,
        readyAt: o.readyAt,
        preparationStartedAt: o.preparationStartedAt,
        scheduledDate: o.scheduledDate,
        windowStartMinute: o.deliveryWindow?.startMinute ?? null,
        delayDueAt: o.delayDueAt,
      });
      if (!delay.late) {
        throw new ConflictException({
          code: 'ORDER_NOT_DELAYED',
          message: 'A delay reason is recorded only while the order is late',
        });
      }
      const note = await tx.branchOrderDelayNote.create({
        data: {
          vendorId: o.vendorId,
          branchOrderId: o.id,
          reason,
          createdById: actor.userId,
          createdByRole: actor.role,
        },
      });
      await this.auditLog.record(
        {
          actorId: actor.userId,
          correlationId,
          action: 'branch_order.delay_reason_recorded',
          entityType: 'BranchOrder',
          entityId: o.id,
          afterState: {
            note_id: note.id,
            reason,
            role: actor.role,
            branch_id: o.branchId,
            causes: delay.causes,
            late_since: delay.since?.toISOString() ?? null,
          },
        },
        tx,
      );
      return {
        id: note.id,
        branch_order_id: o.id,
        reason: note.reason,
        created_at: note.createdAt.toISOString(),
        by_role: note.createdByRole,
      };
    });
  }
}
