import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { AuditLogService } from '../audit/audit-log.service';
import { IdempotencyCompletionService } from '../common/idempotency/idempotency-completion.service';
import {
  claimLowStockAlert,
  crossesIntoLowStock,
  enqueueLowStockAlert,
} from '../common/low-stock-alert.util';
import {
  enqueueFavoriteNotification,
  enqueueVariantAvailabilityNotifications,
} from '../favorites/favorite-alerts.util';
import { Prisma } from '../../generated/prisma/client';
import { OutboxEventService } from '../outbox/outbox-event.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  LockedLine,
  WrittenLine,
  lockLine,
  writePhysical,
} from './stock-integrity';

/** The manual lines a person entered - the only ones a correction may undo.
 * Never: order sales / cancellations, returns, exchanges, cashier sales or
 * voids, holds, or another correction. */
export const CORRECTABLE_REASONS = [
  'RECEIVE',
  'DAMAGE',
  'LOSS',
  'INTERNAL_USE',
  'COUNT_CORRECTION',
  'INITIAL_STOCK',
] as const;
/** A branch employee corrects only her own manual line, within this window. */
export const EMPLOYEE_CORRECTION_WINDOW_MS = 24 * 60 * 60 * 1000;
export const CORRECTION_NOTE_MIN = 10;
export const CORRECTION_NOTE_MAX = 500;

export function movementView(m: {
  id: string;
  vendorId: string;
  branchId: string;
  offerVariantId: string;
  quantityDelta: number;
  resultingQuantity: number;
  reason: string;
  reasonNote: string;
  actorId: string | null;
  createdAt: Date;
  outCategory?: string | null;
  correctsMovementId?: string | null;
  shortageAfter?: number | null;
}) {
  return {
    id: m.id,
    vendor_id: m.vendorId,
    branch_id: m.branchId,
    offer_variant_id: m.offerVariantId,
    quantity_delta: m.quantityDelta,
    resulting_quantity: m.resultingQuantity,
    reason: m.reason,
    reason_note: m.reasonNote,
    actor_id: m.actorId,
    created_at: m.createdAt.toISOString(),
    out_category: m.outCategory ?? null,
    corrects_movement_id: m.correctsMovementId ?? null,
    shortage_after: m.shortageAfter ?? null,
  };
}

/** May this viewer correct this line - and how much of it is left? */
export function correctionRight(
  m: {
    reason: string;
    actorId: string | null;
    actorRole: string | null;
    createdAt: Date;
    quantityDelta: number;
  },
  correctedSoFar: number,
  viewer: { userId: string; role: string | null },
  now = Date.now(),
): { allowed: boolean; remaining: number; blocked: string | null } {
  const remaining = Math.max(0, Math.abs(m.quantityDelta) - correctedSoFar);
  const manual =
    (CORRECTABLE_REASONS as readonly string[]).includes(m.reason) &&
    m.actorId !== null &&
    (m.actorRole === null ||
      m.actorRole === 'OWNER' ||
      m.actorRole === 'BRANCH_EMPLOYEE');
  if (!manual)
    return { allowed: false, remaining: 0, blocked: 'NOT_CORRECTABLE' };
  if (remaining === 0)
    return { allowed: false, remaining, blocked: 'ALREADY_CORRECTED' };
  if (viewer.role === 'OWNER')
    return { allowed: true, remaining, blocked: null };
  if (viewer.role !== 'BRANCH_EMPLOYEE')
    return { allowed: false, remaining, blocked: 'NOT_ALLOWED' };
  if (m.actorId !== viewer.userId)
    return { allowed: false, remaining, blocked: 'NOT_OWN_MOVEMENT' };
  if (now - m.createdAt.getTime() > EMPLOYEE_CORRECTION_WINDOW_MS)
    return { allowed: false, remaining, blocked: 'WINDOW_PASSED' };
  return { allowed: true, remaining, blocked: null };
}

interface Actor {
  vendorId: string;
  branchId: string;
  offerVariantId: string;
  userId: string;
  role: string | null;
  correlationId: string;
  idempotencyClaimId: string | undefined;
}

/**
 * «سلامة المخزون وتصحيح الحركات» (2026-11-25): the two stock writes that set
 * a line by its PHYSICAL count - a count (the shelf vs. what should be on
 * it, holds and open orders included) and a correction of an earlier manual
 * line. Both lock the line like every quantity writer, never leave a
 * negative physical stock, take a shortage through the one rule
 * (stock-integrity.ts), check the equation on the written row, write ONE
 * new stock log line (nothing older is ever edited), audit it, and send the
 * existing owner notice / low-stock alert / back-in-stock alerts.
 */
@Injectable()
export class StockLineWriteService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLog: AuditLogService,
    private readonly outbox: OutboxEventService,
    private readonly idempotencyCompletion: IdempotencyCompletionService,
  ) {}

  /** A count: compared with the PHYSICAL number the screen showed. */
  async count(
    a: Actor,
    counted: number,
    expectedPhysical: number,
    note: string,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const line = await lockLine(tx, a.vendorId, a.branchId, a.offerVariantId);
      // a checkout hold or an order being placed never changes the shelf -
      // only a real change of the pieces in the branch does
      if (line.physical !== expectedPhysical) {
        throw new ConflictException({
          code: 'STOCK_CHANGED_RECOUNT',
          message:
            'The pieces in the branch changed since the count began - count this line again',
          details: [{ physical: line.physical }],
        });
      }
      if (counted === line.physical) {
        throw new ConflictException({
          code: 'COUNT_NO_DIFFERENCE',
          message:
            'The count matches the stock - confirm the count instead (confirm-count)',
        });
      }
      const written = await writePhysical(tx, line, counted);
      const movement = await tx.stockMovement.create({
        data: {
          vendorId: a.vendorId,
          branchId: a.branchId,
          offerVariantId: a.offerVariantId,
          // the physical difference the person found
          quantityDelta: counted - line.physical,
          resultingQuantity: written.quantity,
          reason: 'COUNT_CORRECTION',
          reasonNote: note,
          actorId: a.userId,
          actorRole: a.role,
        },
      });
      await tx.branchStock.update({
        where: { id: line.id },
        data: { lastPhysicalCountAt: new Date() },
      });
      await this.afterWrite(
        tx,
        a,
        line,
        written,
        movement,
        'COUNT_CORRECTION',
        {
          action: 'stock_movement.recorded',
          extra: {
            count: {
              expected_physical: expectedPhysical,
              counted,
              in_open_orders: line.inOpenOrders,
              held: line.held,
              shortage_before: line.shortage,
              shortage_after: written.shortage,
              available_after: written.available,
            },
          },
        },
      );
      return this.complete(tx, a, movement, written, 201);
    });
  }

  /** «تصحيح إدخال خاطئ»: the opposite of (part of) one earlier manual line. */
  async correct(
    a: Actor,
    movementId: string,
    quantity: number,
    rawNote: string,
  ) {
    const note = (rawNote ?? '').trim();
    if (note.length < CORRECTION_NOTE_MIN) {
      throw new BadRequestException({
        code: 'CORRECTION_REASON_REQUIRED',
        message: `Say why this entry was wrong (at least ${CORRECTION_NOTE_MIN} characters)`,
      });
    }
    if (note.length > CORRECTION_NOTE_MAX) {
      throw new BadRequestException({
        code: 'CORRECTION_REASON_TOO_LONG',
        message: `The reason is longer than ${CORRECTION_NOTE_MAX} characters`,
      });
    }
    return this.prisma.$transaction(async (tx) => {
      const line = await lockLine(tx, a.vendorId, a.branchId, a.offerVariantId);
      // the original, locked: two corrections of it never both pass
      const [original] = await tx.$queryRaw<
        {
          id: string;
          reason: string;
          quantityDelta: number;
          actorId: string | null;
          actorRole: string | null;
          createdAt: Date;
        }[]
      >`
        SELECT id, reason::text AS reason, "quantityDelta", "actorId", "actorRole", "createdAt"
        FROM stock_movements
        WHERE id = ${movementId} AND "vendorId" = ${a.vendorId}
          AND "branchId" = ${a.branchId} AND "offerVariantId" = ${a.offerVariantId}
        FOR UPDATE`;
      if (!original) {
        throw new NotFoundException({
          code: 'STOCK_MOVEMENT_NOT_FOUND',
          message: 'No such stock line on this colour and size of this branch',
        });
      }
      const [done] = await tx.$queryRaw<{ n: number }[]>`
        SELECT COALESCE(sum(abs("quantityDelta")), 0)::int AS n
        FROM stock_movements WHERE "correctsMovementId" = ${original.id}`;
      const right = correctionRight(original, done.n, {
        userId: a.userId,
        role: a.role,
      });
      if (!right.allowed) {
        switch (right.blocked) {
          case 'NOT_CORRECTABLE':
            throw new ConflictException({
              code: 'MOVEMENT_NOT_CORRECTABLE',
              message:
                'Only a manual stock entry can be corrected - never an order, a return, a sale or another correction',
            });
          case 'ALREADY_CORRECTED':
            throw new ConflictException({
              code: 'CORRECTION_EXCEEDS_ORIGINAL',
              message: 'This entry has already been corrected in full',
              details: [{ remaining: 0 }],
            });
          case 'NOT_OWN_MOVEMENT':
            throw new ForbiddenException({
              code: 'CORRECTION_NOT_OWN_MOVEMENT',
              message: 'An employee corrects only her own entries',
            });
          case 'WINDOW_PASSED':
            throw new ForbiddenException({
              code: 'CORRECTION_WINDOW_PASSED',
              message:
                'An employee corrects her own entry within 24 hours - ask the store owner',
            });
          default:
            throw new ForbiddenException({
              code: 'CORRECTION_NOT_ALLOWED',
              message: 'Not allowed to correct this entry',
            });
        }
      }
      if (quantity > right.remaining) {
        throw new ConflictException({
          code: 'CORRECTION_EXCEEDS_ORIGINAL',
          message: `At most ${right.remaining} piece(s) of this entry can still be corrected`,
          details: [{ remaining: right.remaining }],
        });
      }
      // always the opposite direction of the original
      const physicalDelta = original.quantityDelta > 0 ? -quantity : quantity;
      if (line.physical + physicalDelta < 0) {
        throw new ConflictException({
          code: 'CORRECTION_BELOW_ZERO',
          message:
            'The branch has fewer pieces than this correction would take away - count the line instead',
          details: [{ physical: line.physical }],
        });
      }
      const written = await writePhysical(
        tx,
        line,
        line.physical + physicalDelta,
      );
      const movement = await tx.stockMovement.create({
        data: {
          vendorId: a.vendorId,
          branchId: a.branchId,
          offerVariantId: a.offerVariantId,
          quantityDelta: physicalDelta,
          resultingQuantity: written.quantity,
          reason: 'ENTRY_CORRECTION',
          reasonNote: note,
          actorId: a.userId,
          actorRole: a.role,
          correctsMovementId: original.id,
        },
      });
      await this.afterWrite(
        tx,
        a,
        line,
        written,
        movement,
        'ENTRY_CORRECTION',
        {
          action: 'stock_movement.corrected',
          beforeState: {
            original: {
              id: original.id,
              reason: original.reason,
              quantity_delta: original.quantityDelta,
              actor_id: original.actorId,
              actor_role: original.actorRole,
              created_at: original.createdAt.toISOString(),
              corrected_before: done.n,
            },
            physical: line.physical,
            shortage: line.shortage,
          },
          extra: {
            role: a.role,
            corrected_quantity: quantity,
            remaining_after: right.remaining - quantity,
            physical_after: written.physical,
            shortage_after: written.shortage,
            available_after: written.available,
          },
        },
      );
      return this.complete(tx, a, movement, written, 201);
    });
  }

  private async afterWrite(
    tx: Prisma.TransactionClient,
    a: Actor,
    line: LockedLine,
    written: WrittenLine,
    movement: Parameters<typeof movementView>[0],
    reason: string,
    audit: {
      action: string;
      beforeState?: Record<string, unknown>;
      extra: Record<string, unknown>;
    },
  ) {
    // Sprint 24's back-in-stock rule, unchanged: sold out everywhere -> some
    if (line.offerWideBefore === 0 && written.offerWideAfter > 0) {
      await enqueueFavoriteNotification(tx, this.outbox, {
        eventType: 'favorite.back_in_stock',
        alertType: 'BACK_IN_STOCK',
        offerVariantId: a.offerVariantId,
        payload: {
          vendor_id: a.vendorId,
          offer_variant_id: a.offerVariantId,
        },
      });
      await enqueueVariantAvailabilityNotifications(tx, this.outbox, {
        vendorId: a.vendorId,
        offerVariantId: a.offerVariantId,
      });
    }
    await this.auditLog.record(
      {
        actorId: a.userId,
        correlationId: a.correlationId,
        action: audit.action,
        entityType: 'StockMovement',
        entityId: movement.id,
        ...(audit.beforeState ? { beforeState: audit.beforeState } : {}),
        afterState: { ...movementView(movement), ...audit.extra },
      },
      tx,
    );
    // the existing owner notice (every manual change but a receipt)
    const owners = await tx.vendorUser.findMany({
      where: { vendorId: a.vendorId, role: 'OWNER' },
      select: { userId: true },
    });
    for (const owner of owners) {
      await this.outbox.enqueue(
        {
          eventType: 'stock_movement.owner_notification',
          audience: 'STORE',
          payload: {
            vendor_id: a.vendorId,
            branch_id: a.branchId,
            offer_variant_id: a.offerVariantId,
            stock_movement_id: movement.id,
            quantity_delta: movement.quantityDelta,
            resulting_quantity: movement.resultingQuantity,
            reason,
            reason_note: movement.reasonNote,
            actor_id: a.userId,
            recipient_user_id: owner.userId,
          },
        },
        tx,
      );
    }
    // the low-stock alert: on the crossing only, once until a real rise
    const before = line.quantity - line.held;
    if (
      crossesIntoLowStock(before, written.available, line.threshold) &&
      (await claimLowStockAlert(tx, a.branchId, a.offerVariantId))
    ) {
      await enqueueLowStockAlert(tx, this.outbox, {
        vendorId: a.vendorId,
        branchId: a.branchId,
        offerVariantId: a.offerVariantId,
        remainingQuantity: written.available,
      });
    }
  }

  private async complete(
    tx: Prisma.TransactionClient,
    a: Actor,
    movement: Parameters<typeof movementView>[0],
    written: WrittenLine,
    status: number,
  ) {
    const body = {
      ...movementView(movement),
      line: {
        physical_quantity: written.physical,
        available_quantity: written.available,
        shortage_quantity: written.shortage,
      },
    };
    await this.idempotencyCompletion.complete(
      tx,
      a.idempotencyClaimId,
      body,
      status,
    );
    return body;
  }
}
