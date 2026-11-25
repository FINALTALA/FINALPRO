import { BlockWhenBranchArchived } from '../auth/branch-archived.guard';
import { BlockWhenSuspended } from '../auth/vendor-suspended.guard';
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { Request } from 'express';
import { AuditLogService } from '../audit/audit-log.service';
import { CurrentUser } from '../auth/current-user.decorator';
import {
  AuthenticatedUser,
  SessionAuthGuard,
} from '../auth/session-auth.guard';
import { VendorMembershipGuard } from '../auth/vendor-membership.guard';
import { RequireVendorRole } from '../auth/vendor-role.decorator';
import { IdempotencyCompletionService } from '../common/idempotency/idempotency-completion.service';
import { IdempotencyInterceptor } from '../common/idempotency/idempotency.interceptor';
import {
  lockAndSweepStockRow,
  lockOfferWideForRestock,
} from '../checkout/stock-lock.util';
import {
  enqueueFavoriteNotification,
  enqueueVariantAvailabilityNotifications,
} from '../favorites/favorite-alerts.util';
import {
  decodeCursor,
  encodeCursor,
  isIsoDateString,
  isUuidLike,
  parseLimit,
} from '../platform-admin/cursor.util';
import { Prisma } from '../../generated/prisma/client';
import { OutboxEventService } from '../outbox/outbox-event.service';
import {
  claimLowStockAlert,
  crossesIntoLowStock,
  enqueueLowStockAlert,
} from '../common/low-stock-alert.util';
import { PrismaService } from '../prisma/prisma.service';
import { ConfirmPhysicalCountDto } from './dto/confirm-physical-count.dto';
import { CorrectStockMovementDto } from './dto/correct-stock-movement.dto';
import { CreateStockMovementDto } from './dto/create-stock-movement.dto';
import { SetSafetyStockThresholdDto } from './dto/set-safety-stock-threshold.dto';
import {
  StockBoardQueryDto,
  StockLedgerQueryDto,
} from './dto/stock-board-query.dto';
import { StockBoardService } from './stock-board.service';
import { assertMovementIdentity } from './stock-integrity';
import {
  StockLineWriteService,
  movementView,
} from './stock-line-write.service';

const STALE_AFTER_MS = 7 * 24 * 60 * 60 * 1000; // Sprint 18a (NFR-STALE-001): 7 days, manual-count only - no API/feed freshness source exists yet.

function stockDto(row: {
  id: string | null;
  vendorId: string;
  branchId: string;
  offerVariantId: string;
  quantity: number;
}) {
  return {
    id: row.id,
    vendor_id: row.vendorId,
    branch_id: row.branchId,
    offer_variant_id: row.offerVariantId,
    quantity: row.quantity,
  };
}

interface BranchStockRow {
  id: string;
  vendorId: string;
  branchId: string;
  offerVariantId: string;
  quantity: number;
  reservedQuantity: number;
  safetyStockThreshold: number;
  lastPhysicalCountAt: Date | null;
  createdAt: Date;
}

interface VariantDisplayInfo {
  sellerSku: string;
  colour: string | null;
  size: string | null;
  storeInventoryBarcode: string;
  vendorOffer: { titleAr: string; titleEn: string };
}

// Review-round fix: a variant that has never had a movement at this
// branch (no BranchStock row at all yet) is a perfectly normal, real
// state - zero stock - not an absent/unknown one. Shared by getStock,
// listStockPage and lookupByBarcode so all three report the exact same
// shape for "this branch just hasn't touched this variant yet".
function zeroStockRow(
  vendorId: string,
  branchId: string,
  offerVariantId: string,
): {
  id: string | null;
  vendorId: string;
  branchId: string;
  offerVariantId: string;
  quantity: number;
  reservedQuantity: number;
  safetyStockThreshold: number;
  lastPhysicalCountAt: Date | null;
} {
  return {
    id: null,
    vendorId,
    branchId,
    offerVariantId,
    quantity: 0,
    reservedQuantity: 0,
    safetyStockThreshold: 0,
    lastPhysicalCountAt: null,
  };
}

// Sprint 18a: the one rich shape used by every endpoint that an actual
// inventory UI reads from (stock/page, stock/lookup, and the
// single-variant GET) - offer/variant display data a bare BranchStock
// row can't supply, plus the two computed flags (is_low_stock,
// is_stale) a card/row needs to render directly, no second request.
// GET .../stock (the list) deliberately keeps the old, bare stockDto()
// above - unchanged, so nothing that already depends on its shape
// breaks; this richer shape is additive via new routes instead (the
// review-round fix that replaced an earlier plan to change .../stock
// itself).
function enrichedStockDto(
  stock: {
    id: string | null;
    vendorId: string;
    branchId: string;
    offerVariantId: string;
    quantity: number;
    reservedQuantity: number;
    safetyStockThreshold: number;
    lastPhysicalCountAt: Date | null;
  },
  variant: VariantDisplayInfo,
) {
  const available = stock.quantity - stock.reservedQuantity;
  // threshold > 0 is load-bearing - 0 means "alerting disabled", never
  // "alert the moment available reaches zero" (a bare `<=` would do
  // exactly that, since every never-touched row starts at 0/0).
  const isLowStock =
    stock.safetyStockThreshold > 0 && available <= stock.safetyStockThreshold;
  const isStale =
    stock.lastPhysicalCountAt === null ||
    stock.lastPhysicalCountAt.getTime() < Date.now() - STALE_AFTER_MS;
  return {
    id: stock.id,
    vendor_id: stock.vendorId,
    branch_id: stock.branchId,
    offer_variant_id: stock.offerVariantId,
    offer_title_ar: variant.vendorOffer.titleAr,
    offer_title_en: variant.vendorOffer.titleEn,
    seller_sku: variant.sellerSku,
    colour: variant.colour,
    size: variant.size,
    store_inventory_barcode: variant.storeInventoryBarcode,
    quantity: stock.quantity,
    reserved_quantity: stock.reservedQuantity,
    available_quantity: available,
    safety_stock_threshold: stock.safetyStockThreshold,
    last_physical_count_at: stock.lastPhysicalCountAt?.toISOString() ?? null,
    is_low_stock: isLowStock,
    is_stale: isStale,
  };
}

// «سلامة المخزون» (2026-11-25): one movement shape for every endpoint (now
// with the out category, the corrected line and the shortage after it).
const movementDto = movementView;

// Sprint 6 (RB-INV-002/003/005, PDR-020/021): branch-level stock and
// its movement log. Every route here has both :vendorId and :branchId,
// so VendorMembershipGuard's own branch-scoping already gives exactly
// PDR-009's "an employee controls only the assigned branch's...
// stock" - a BRANCH_EMPLOYEE whose own branchId doesn't match the
// route is refused (BRANCH_ACCESS_DENIED) before this controller ever
// runs; an OWNER is never subject to that check. No @RequireVendorRole
// needed on the OWNER/EMPLOYEE-shared routes - the guard alone already
// enforces the right scope; safety-stock is the one OWNER-only
// exception (a policy decision, not a day-to-day operational action).
// No cross-branch transfer exists anywhere in this controller,
// deliberately (RB-INV-002's own scope line, PDR-020).
//
// Sprint 18a adds: SALE as a plain movement reason (never a checkout/
// payment flow), a per-(branch, variant) safety-stock threshold, an
// explicit physical-count timestamp independent of quantity/updatedAt,
// a vendor-and-branch-scoped barcode lookup, and deterministic
// pagination for the stock list (as a new, additive route - the old
// bare-array GET .../stock is untouched).
@Controller('vendors')
@UseGuards(SessionAuthGuard, VendorMembershipGuard)
export class InventoryController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLog: AuditLogService,
    private readonly idempotencyCompletion: IdempotencyCompletionService,
    private readonly outbox: OutboxEventService,
    private readonly board: StockBoardService,
    private readonly lineWriter: StockLineWriteService,
  ) {}

  private async requireBranch(vendorId: string, branchId: string) {
    const branch = await this.prisma.storeBranch.findUnique({
      where: { id: branchId },
    });
    if (!branch || branch.vendorId !== vendorId) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch not found for this vendor',
      });
    }
  }

  // Returns the variant (with its display info already joined) so
  // every caller that needs offer_title/sku/colour/size/barcode for
  // the enriched DTO can reuse this one lookup instead of a second
  // query - callers that don't need the display fields (movements,
  // confirm-count's own identity check) simply don't use the return
  // value.
  private async requireOfferVariant(vendorId: string, offerVariantId: string) {
    const variant = await this.prisma.offerVariant.findUnique({
      where: { id: offerVariantId },
      include: { vendorOffer: true },
    });
    if (!variant || variant.vendorId !== vendorId) {
      throw new NotFoundException({
        code: 'OFFER_VARIANT_NOT_FOUND',
        message: 'Offer variant not found for this vendor',
      });
    }
    return variant;
  }

  @Get(':vendorId/branches/:branchId/stock')
  async listStock(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
  ) {
    await this.requireBranch(vendorId, branchId);
    const rows = await this.prisma.branchStock.findMany({
      where: { vendorId, branchId },
      orderBy: { createdAt: 'asc' },
    });
    return rows.map(stockDto);
  }

  // Sprint 18a: the paginated, display-ready sibling of the bare
  // GET .../stock above - the actual inventory page reads from this
  // one. A NEW route rather than changing .../stock's own response
  // shape (review-round fix - a breaking array-to-object change was
  // rejected). Declared before the :offerVariantId route below so
  // Nest/Express's declaration-order route matching doesn't swallow
  // the literal "page" segment as a variant id.
  //
  // Review-round fix: this is now based on every OfferVariant the
  // vendor owns, left-joined to BranchStock at THIS branch (via
  // `include: { branchStocks: { where: { branchId } } }`, which
  // returns an empty array rather than excluding the variant when no
  // row exists here) - not on BranchStock alone. A brand-new variant
  // that has never had a movement at this branch previously vanished
  // from this page entirely, with no way for the owner/employee to
  // ever enter its first quantity from the UI even though the
  // backend already supports exactly that via createMovement's own
  // ensure-row-exists INSERT. Pagination is therefore keyset on
  // OfferVariant's own (createdAt, id), not BranchStock's.
  @Get(':vendorId/branches/:branchId/stock/page')
  async listStockPage(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @Query('cursor') cursorRaw?: string,
    @Query('limit') limitRaw?: string,
  ) {
    await this.requireBranch(vendorId, branchId);
    const limit = parseLimit(limitRaw);
    const cursor = decodeCursor(cursorRaw, [isIsoDateString, isUuidLike]);

    const where: Prisma.OfferVariantWhereInput = { vendorId };
    if (cursor) {
      const [cursorCreatedAtRaw, cursorId] = cursor as [string, string];
      const cursorCreatedAt = new Date(cursorCreatedAtRaw);
      where.OR = [
        { createdAt: { gt: cursorCreatedAt } },
        { createdAt: cursorCreatedAt, id: { gt: cursorId } },
      ];
    }

    const rows = await this.prisma.offerVariant.findMany({
      where,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: limit + 1,
      include: {
        vendorOffer: true,
        branchStocks: { where: { branchId } },
      },
    });

    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      items: page.map((variant) =>
        enrichedStockDto(
          variant.branchStocks[0] ??
            zeroStockRow(vendorId, branchId, variant.id),
          variant,
        ),
      ),
      next_cursor:
        rows.length > limit && last
          ? encodeCursor([last.createdAt.toISOString(), last.id])
          : null,
    };
  }

  // Sprint 18a: resolves a scanned/typed storeInventoryBarcode to its
  // stock state at THIS branch. Scoped to (vendorId, storeInventoryBarcode)
  // - that column is @@unique([vendorId, storeInventoryBarcode]), never
  // globally unique, so a barcode belonging to a DIFFERENT vendor is
  // structurally invisible to this query, not a case to special-case:
  // that's the only real BOLA concern here, and it 404s.
  //
  // Review-round fix: a barcode that belongs to THIS vendor but has no
  // BranchStock row at this specific branch yet is no longer a 404 -
  // it returns the same zero-quantity DTO listStockPage/getStock would
  // (the variant genuinely belongs to this vendor; this branch is
  // entitled to stock it, it just hasn't yet). The earlier "same 404
  // either way" design was based on a leak concern that was never
  // actually reachable: VendorMembershipGuard already restricts a
  // BRANCH_EMPLOYEE's own :branchId to their one assigned branch before
  // this handler ever runs, and an OWNER is already entitled to every
  // one of their own branches - so there was no "this exists at your
  // OTHER branch" fact left to protect against leaking. The zero DTO
  // itself carries no information about any other branch's real stock.
  @Get(':vendorId/branches/:branchId/stock/lookup')
  async lookupByBarcode(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @Query('barcode') barcodeRaw?: string,
  ) {
    await this.requireBranch(vendorId, branchId);
    const barcode = barcodeRaw?.trim();
    if (!barcode) {
      throw new BadRequestException({
        code: 'BARCODE_REQUIRED',
        message: 'barcode query parameter is required',
      });
    }

    const variant = await this.prisma.offerVariant.findFirst({
      where: { vendorId, storeInventoryBarcode: barcode },
      include: { vendorOffer: true },
    });
    if (!variant) {
      throw new NotFoundException({
        code: 'BARCODE_NOT_FOUND_AT_BRANCH',
        message: 'No stock record for this barcode at this branch',
      });
    }

    const row = await this.prisma.branchStock.findUnique({
      where: {
        branchId_offerVariantId: { branchId, offerVariantId: variant.id },
      },
    });
    return enrichedStockDto(
      row ?? zeroStockRow(vendorId, branchId, variant.id),
      variant,
    );
  }

  // «إدارة مخزون الفرع v1» (2026-11-22): the branch's stock board - lines
  // with search and filters, the branch summary, and a line pinned from a
  // low-stock link (`variant`). Read only; declared before the
  // `stock/:offerVariantId` route so `board` is never read as an id.
  @Get(':vendorId/branches/:branchId/stock/board')
  async stockBoard(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @Query() query: StockBoardQueryDto,
  ) {
    await this.requireBranch(vendorId, branchId);
    return this.board.board(vendorId, branchId, query);
  }

  // One line: its numbers, threshold, last count, and (read only) the units
  // of open orders not yet handed over.
  @Get(':vendorId/branches/:branchId/stock/:offerVariantId/detail')
  async stockLine(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @Param('offerVariantId') offerVariantId: string,
    @Req() req: Request,
  ) {
    await this.requireBranch(vendorId, branchId);
    await this.requireOfferVariant(vendorId, offerVariantId);
    return this.board.detail(
      vendorId,
      branchId,
      offerVariantId,
      req.vendorMembership?.role ?? null,
    );
  }

  // The line's stock log, newest first, paginated: every movement - manual,
  // cashier, online orders, cancellations, returns - with its reference.
  @Get(':vendorId/branches/:branchId/stock/:offerVariantId/ledger')
  async stockLedger(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @Param('offerVariantId') offerVariantId: string,
    @Query() query: StockLedgerQueryDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    await this.requireBranch(vendorId, branchId);
    await this.requireOfferVariant(vendorId, offerVariantId);
    return this.board.ledger(vendorId, branchId, offerVariantId, query, {
      userId: user.id,
      role: req.vendorMembership?.role ?? null,
    });
  }

  @Get(':vendorId/branches/:branchId/stock/:offerVariantId')
  async getStock(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @Param('offerVariantId') offerVariantId: string,
  ) {
    await this.requireBranch(vendorId, branchId);
    const variant = await this.requireOfferVariant(vendorId, offerVariantId);
    const row = await this.prisma.branchStock.findUnique({
      where: { branchId_offerVariantId: { branchId, offerVariantId } },
    });
    // No row yet simply means this branch has never had a movement
    // against this variant - reported as zero, not 404, since zero
    // stock is a perfectly normal, real state (see this controller's
    // own note on there being no separate "initialize stock" endpoint).
    if (!row) {
      return enrichedStockDto(
        zeroStockRow(vendorId, branchId, offerVariantId),
        variant,
      );
    }
    return enrichedStockDto(row, variant);
  }

  @Get(':vendorId/branches/:branchId/stock/:offerVariantId/movements')
  async listMovements(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @Param('offerVariantId') offerVariantId: string,
  ) {
    await this.requireBranch(vendorId, branchId);
    await this.requireOfferVariant(vendorId, offerVariantId);
    const movements = await this.prisma.stockMovement.findMany({
      where: { vendorId, branchId, offerVariantId },
      orderBy: { createdAt: 'desc' },
    });
    return movements.map(movementDto);
  }

  // RB-INV-003/005: the *only* endpoint in this codebase that ever
  // changes BranchStock.quantity - see that model's own schema comment
  // for why there is no separate direct-set endpoint. The atomic
  // conditional write below (an INSERT ... ON CONFLICT DO NOTHING to
  // guarantee a row exists at 0, then a single UPDATE ... WHERE
  // quantity + delta >= 0 ... RETURNING) is what makes the decrement
  // safe under concurrency: two concurrent requests against the same
  // (branchId, offerVariantId) serialize naturally at the row-lock
  // Postgres already takes for an UPDATE - there is no separate
  // read-then-write race window to close with an advisory lock, unlike
  // this codebase's other concurrency-sensitive endpoints (e.g. staff
  // invites), because the check and the write are the exact same
  // statement.
  //
  // Sprint 18a: SALE joins DAMAGE/LOSS as a reason that can only ever
  // reduce stock (a sale can't un-sell something by going positive).
  // SALE does NOT update lastPhysicalCountAt - selling an item is a
  // real stock change, not a human having walked the shelf and counted
  // it - and does NOT enqueue the PDR-021 owner-notification Outbox
  // event DAMAGE/LOSS/COUNT_CORRECTION get: a routine, repeated sale
  // (potentially dozens a day) is not what PDR-021 means by "notify
  // the owner immediately" - only the owner notification differs;
  // StockMovement + AuditLog are recorded for every reason alike.
  @BlockWhenSuspended()
  @BlockWhenBranchArchived()
  @Post(':vendorId/branches/:branchId/stock/:offerVariantId/movements')
  @HttpCode(201)
  @UseInterceptors(IdempotencyInterceptor)
  async createMovement(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @Param('offerVariantId') offerVariantId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateStockMovementDto,
    @Req() req: Request,
  ) {
    await this.requireBranch(vendorId, branchId);
    await this.requireOfferVariant(vendorId, offerVariantId);

    // «إدارة مخزون الفرع v1» (2026-11-22): a sale is the cashier's alone -
    // refused here by the server, not only hidden by the screen.
    if (dto.reason === 'SALE') {
      throw new BadRequestException({
        code: 'MANUAL_SALE_NOT_ALLOWED',
        message:
          'A sale is recorded only by the cashier, never as a stock movement',
      });
    }
    const reason = dto.reason;
    // «سلامة المخزون» (2026-11-25): a loss and a non-sale taking-out always
    // say why; a taking-out always has its category, «سبب آخر» explained.
    const note = dto.reason_note.trim();
    if ((reason === 'LOSS' || reason === 'INTERNAL_USE') && note.length < 3) {
      throw new BadRequestException({
        code: 'REASON_NOTE_REQUIRED',
        message: 'A loss or a taking-out needs a note',
      });
    }
    if (dto.out_category !== undefined && reason !== 'INTERNAL_USE') {
      throw new BadRequestException({
        code: 'OUT_CATEGORY_NOT_ALLOWED',
        message: 'Only a non-sale taking-out has a category',
      });
    }
    if (reason === 'INTERNAL_USE') {
      if (dto.out_category === undefined) {
        throw new BadRequestException({
          code: 'OUT_CATEGORY_REQUIRED',
          message:
            'Choose why the pieces left: sample / photo, gift, staff use, temporary move to a branch, or another reason',
        });
      }
      if (dto.out_category === 'OTHER' && note.length < 10) {
        throw new BadRequestException({
          code: 'OUT_CATEGORY_NOTE_REQUIRED',
          message: 'Explain the other reason (at least 10 characters)',
        });
      }
    }
    // COUNT_CORRECTION from the screen: the counted pieces and the PHYSICAL
    // number the screen showed (open orders' pieces behind the counter
    // included) - the line is set by its physical count, with a shortage
    // when fewer pieces are found than are promised (StockLineWriteService).
    // The older signed quantity_delta stays accepted for a count only
    // (existing callers) on the older path below.
    let delta: number;
    if (reason === 'COUNT_CORRECTION' && dto.counted_quantity !== undefined) {
      if (dto.expected_quantity === undefined) {
        throw new BadRequestException({
          code: 'EXPECTED_QUANTITY_REQUIRED',
          message: 'A count needs the quantity it started from',
        });
      }
      if (dto.quantity_delta !== undefined) {
        throw new BadRequestException({
          code: 'COUNT_TAKES_COUNTED_QUANTITY',
          message: 'Send the counted quantity, not a difference',
        });
      }
      return this.lineWriter.count(
        {
          vendorId,
          branchId,
          offerVariantId,
          userId: user.id,
          role: req.vendorMembership?.role ?? null,
          correlationId: req.correlationId,
          idempotencyClaimId: req.idempotencyClaimId,
        },
        dto.counted_quantity,
        dto.expected_quantity,
        dto.reason_note,
      );
    } else {
      if (dto.quantity_delta === undefined) {
        throw new BadRequestException({
          code: 'QUANTITY_DELTA_REQUIRED',
          message: 'quantity_delta is required for this movement',
        });
      }
      delta = dto.quantity_delta;
      // RECEIVE only adds; DAMAGE / LOSS / INTERNAL_USE only take away; a
      // count can go either way (a recount can find more than recorded).
      if (reason === 'RECEIVE' && delta < 0) {
        throw new ConflictException({
          code: 'INVALID_MOVEMENT_DIRECTION',
          message: 'RECEIVE movements must have a positive quantity_delta',
        });
      }
      if (
        (reason === 'DAMAGE' ||
          reason === 'LOSS' ||
          reason === 'INTERNAL_USE') &&
        delta > 0
      ) {
        throw new ConflictException({
          code: 'INVALID_MOVEMENT_DIRECTION',
          message:
            'DAMAGE/LOSS/INTERNAL_USE movements must have a negative quantity_delta',
        });
      }
    }
    // the low-stock alert decision of a decrease (DAMAGE / LOSS / INTERNAL_USE)
    let lowStock: { before: number; after: number; threshold: number } | null =
      null;

    const body = await this.prisma.$transaction(async (tx) => {
      let resultingQuantity: number;
      // Sprint 24 (FR-FAV-004): set only when this movement went
      // through the offer-wide restock primitive below (quantity_delta
      // > 0) - undefined for every decrease, which never needs an
      // alert decision.
      let restockBefore: number | undefined;
      let restockAfter: number | undefined;

      if (delta > 0) {
        // The only direction that can cross 0 -> positive. Uses the
        // SAME batched primitive every other quantity-increasing
        // writer now shares (stock-lock.util.ts) - full active-branch
        // set for a correct, phantom-row-free BEFORE/AFTER, never the
        // plain atomic conditional UPDATE below (whose floor-check is
        // a structural no-op for an increase anyway, per this
        // method's own pre-existing comment).
        const siblingBranches = await tx.storeBranch.findMany({
          where: {
            vendorId,
            isPhysical: true,
            archivedAt: null,
            id: { not: branchId },
          },
          select: { id: true },
        });
        const restock = await lockOfferWideForRestock(tx, {
          vendorId,
          branchId,
          offerVariantId,
          quantityDelta: delta,
          siblingBranchIds: siblingBranches.map((b) => b.id),
        });
        resultingQuantity = restock.targetStock.quantity;
        // «سلامة المخزون»: the row as written - a shortage is covered first
        const [w] = await tx.$queryRaw<
          { reservedQuantity: number; shortageQuantity: number }[]
        >`SELECT "reservedQuantity", "shortageQuantity" FROM branch_stock WHERE id = ${restock.targetStock.id}`;
        assertMovementIdentity(
          restock.previous ?? { quantity: 0, shortage: 0 },
          {
            quantity: resultingQuantity,
            held: w.reservedQuantity,
            shortage: w.shortageQuantity,
          },
          delta,
        );
        restockBefore = restock.before;
        restockAfter = restock.after;
      } else {
        const newStockId = randomUUID();
        await tx.$executeRaw`
          INSERT INTO branch_stock (id, "vendorId", "branchId", "offerVariantId", quantity, "createdAt", "updatedAt")
          VALUES (${newStockId}, ${vendorId}, ${branchId}, ${offerVariantId}, 0, now(), now())
          ON CONFLICT ("branchId", "offerVariantId") DO NOTHING
        `;
        // Codex review round 2 on commit d0ea80d: the "- reservedQuantity"
        // guard below is only correct against a FRESH reservedQuantity -
        // a hold that expired 10 minutes ago but was never swept (because
        // nobody has since tried to RE-reserve against this exact row)
        // would otherwise sit there blocking a legitimate physical sale
        // indefinitely, which is not what "lazy expiry" is supposed to
        // mean. lockAndSweepStockRow() locks this row and releases any
        // expired holds on it - the same shared primitive reserve() uses
        // - before the conditional UPDATE below even runs, so this sale
        // is judged against the TRUE current hold, not a stale one.
        await lockAndSweepStockRow(tx, vendorId, branchId, offerVariantId);
        // the row is locked (and its expired holds swept): its state now
        const [current] = await tx.$queryRaw<
          {
            quantity: number;
            reservedQuantity: number;
            shortageQuantity: number;
            safetyStockThreshold: number;
          }[]
        >`
          SELECT quantity, "reservedQuantity", "shortageQuantity", "safetyStockThreshold" FROM branch_stock
          WHERE "branchId" = ${branchId} AND "offerVariantId" = ${offerVariantId}
        `;
        // a decrease takes only what is free (never a promised piece; a
        // count is how a missing promised piece is recorded)
        const updated = await tx.$queryRaw<
          {
            id: string;
            quantity: number;
            reservedQuantity: number;
            shortageQuantity: number;
          }[]
        >`
          UPDATE branch_stock
          SET quantity = quantity + ${delta}, "updatedAt" = now()
          WHERE "branchId" = ${branchId}
            AND "offerVariantId" = ${offerVariantId}
            AND quantity + ${delta} - "reservedQuantity" >= 0
          RETURNING id, quantity, "reservedQuantity", "shortageQuantity"
        `;
        if (
          reason === 'DAMAGE' ||
          reason === 'LOSS' ||
          reason === 'INTERNAL_USE'
        ) {
          if (updated.length > 0) {
            lowStock = {
              before: current.quantity - current.reservedQuantity,
              after: updated[0].quantity - current.reservedQuantity,
              threshold: current.safetyStockThreshold,
            };
          }
        }
        if (updated.length === 0) {
          throw new ConflictException({
            code: 'INSUFFICIENT_STOCK',
            message:
              'This movement would take branch stock below zero - not applied',
          });
        }
        assertMovementIdentity(
          { quantity: current.quantity, shortage: current.shortageQuantity },
          {
            quantity: updated[0].quantity,
            held: updated[0].reservedQuantity,
            shortage: updated[0].shortageQuantity,
          },
          delta,
        );
        resultingQuantity = updated[0].quantity;
      }

      const movement = await tx.stockMovement.create({
        data: {
          vendorId,
          branchId,
          offerVariantId,
          quantityDelta: delta,
          resultingQuantity,
          reason,
          reasonNote: dto.reason_note,
          actorId: user.id,
          // 2026-11-22: the actor's store role at this moment (the stock log)
          actorRole: req.vendorMembership?.role ?? null,
          // 2026-11-25: a taking-out's category
          outCategory: reason === 'INTERNAL_USE' ? dto.out_category : null,
        },
      });

      // Sprint 24 (FR-FAV-004, OFFER favorites only - final decision
      // #4): fires only on a genuine sold-out-everywhere -> available
      // transition, never on a single branch's local crossing.
      if (restockBefore === 0 && (restockAfter ?? 0) > 0) {
        await enqueueFavoriteNotification(tx, this.outbox, {
          eventType: 'favorite.back_in_stock',
          alertType: 'BACK_IN_STOCK',
          offerVariantId,
          payload: { vendor_id: vendorId, offer_variant_id: offerVariantId },
        });
        await enqueueVariantAvailabilityNotifications(tx, this.outbox, {
          vendorId,
          offerVariantId,
        });
      }

      await this.auditLog.record(
        {
          actorId: user.id,
          correlationId: req.correlationId,
          action: 'stock_movement.recorded',
          entityType: 'StockMovement',
          entityId: movement.id,
          afterState: movementDto(movement),
        },
        tx,
      );

      // RB-INV-003, PDR-021: "immediately notify the owner...
      // regardless of amount" - for DAMAGE/LOSS/COUNT_CORRECTION only.
      // SALE is excluded (Sprint 18a, see this method's own top
      // comment) - a routine sale enqueuing the same event could
      // happen dozens of times a day, which is not what PDR-021's
      // "immediately notify" is for. Written in the same transaction
      // as the movement itself, the same durable-outbox pattern this
      // codebase already established (ADR-006, see OutboxEventService's
      // own comment) for every not-yet-integrated notification channel.
      // 2026-11-22: a receipt of goods needs no separate owner notice; a
      // count difference, damage, loss and internal use do.
      if (reason !== 'RECEIVE') {
        // Sprint 19 (review-round): the recipient is snapshotted HERE,
        // inside this same transaction - one outbox row per CURRENT
        // owner - never resolved later at relay/dispatch time. Same
        // pattern customer-orders.controller.ts's
        // not_received_reported already used before this sprint.
        // reason_note is never copied past this payload - the relay's
        // own buildSafeData() whitelist deliberately excludes it from
        // Notification.data (it is free text, same sensitivity class
        // as BranchOrder.notReceivedReason).
        const owners = await tx.vendorUser.findMany({
          where: { vendorId, role: 'OWNER' },
          select: { userId: true },
        });
        for (const owner of owners) {
          await this.outbox.enqueue(
            {
              eventType: 'stock_movement.owner_notification',
              audience: 'STORE',
              payload: {
                vendor_id: vendorId,
                branch_id: branchId,
                offer_variant_id: offerVariantId,
                stock_movement_id: movement.id,
                quantity_delta: delta,
                resulting_quantity: resultingQuantity,
                reason,
                reason_note: dto.reason_note,
                actor_id: user.id,
                recipient_user_id: owner.userId,
              },
            },
            tx,
          );
        }
      }

      // Sprint 18a: a COUNT_CORRECTION is, by PDR-021's own definition,
      // the result of an actual physical recount - the one movement
      // reason that counts as a real human-at-the-shelf confirmation,
      // same as the dedicated confirm-count endpoint below.
      if (reason === 'COUNT_CORRECTION') {
        await tx.branchStock.update({
          where: { branchId_offerVariantId: { branchId, offerVariantId } },
          data: { lastPhysicalCountAt: new Date() },
        });
      }

      // 2026-11-22: the store's low-stock alert when this damage / loss /
      // internal use takes the line to or below its threshold (once - not
      // again while it stays there; 1-3 only while no threshold is set)
      if (
        lowStock &&
        crossesIntoLowStock(
          lowStock.before,
          lowStock.after,
          lowStock.threshold,
        ) &&
        (await claimLowStockAlert(tx, branchId, offerVariantId))
      ) {
        await enqueueLowStockAlert(tx, this.outbox, {
          vendorId,
          branchId,
          offerVariantId,
          remainingQuantity: lowStock.after,
        });
      }

      const responseBody = movementDto(movement);
      await this.idempotencyCompletion.complete(
        tx,
        req.idempotencyClaimId,
        responseBody,
        201,
      );
      return responseBody;
    });

    return body;
  }

  // «سلامة المخزون وتصحيح الحركات» (2026-11-25): «تصحيح إدخال خاطئ» - a NEW
  // line opposite to (part of) one earlier MANUAL line of this colour x size
  // of this branch; the original is never edited or deleted. A branch
  // employee: only her own entry, within 24 hours; the owner: any manual
  // entry, any time. Never an order / return / sale / hold line.
  @BlockWhenSuspended()
  @BlockWhenBranchArchived()
  @Post(
    ':vendorId/branches/:branchId/stock/:offerVariantId/movements/:movementId/correct',
  )
  @HttpCode(201)
  @UseInterceptors(IdempotencyInterceptor)
  async correctMovement(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @Param('offerVariantId') offerVariantId: string,
    @Param('movementId') movementId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CorrectStockMovementDto,
    @Req() req: Request,
  ) {
    await this.requireBranch(vendorId, branchId);
    await this.requireOfferVariant(vendorId, offerVariantId);
    if (!isUuidLike(movementId)) {
      throw new NotFoundException({
        code: 'STOCK_MOVEMENT_NOT_FOUND',
        message: 'No such stock line on this colour and size of this branch',
      });
    }
    return this.lineWriter.correct(
      {
        vendorId,
        branchId,
        offerVariantId,
        userId: user.id,
        role: req.vendorMembership?.role ?? null,
        correlationId: req.correlationId,
        idempotencyClaimId: req.idempotencyClaimId,
      },
      movementId,
      dto.quantity,
      dto.reason_note,
    );
  }

  // Sprint 18a (review-round fix): a dedicated, explicit "I physically
  // counted this and it's correct" action - the ONE other thing besides
  // a COUNT_CORRECTION movement that updates lastPhysicalCountAt. Not a
  // StockMovement (quantity hasn't changed - that's the whole point of
  // this endpoint existing separately from createMovement above), but
  // still a real, audited event. countedAt is captured as the FIRST
  // thing this handler does, before requireBranch/requireOfferVariant
  // or the transaction/lock below - so if this request has to wait
  // (e.g. a concurrent movement holding the row), the timestamp stored
  // is still the moment this employee actually read the shelf, not a
  // `now()` evaluated late after whatever it waited on.
  @BlockWhenSuspended()
  @BlockWhenBranchArchived()
  @Post(':vendorId/branches/:branchId/stock/:offerVariantId/confirm-count')
  @HttpCode(200)
  @UseInterceptors(IdempotencyInterceptor)
  async confirmPhysicalCount(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @Param('offerVariantId') offerVariantId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: ConfirmPhysicalCountDto,
    @Req() req: Request,
  ) {
    const countedAt = new Date();
    await this.requireBranch(vendorId, branchId);
    const variant = await this.requireOfferVariant(vendorId, offerVariantId);

    const body = await this.prisma.$transaction(async (tx) => {
      const newStockId = randomUUID();
      // vendorId is passed explicitly from the already-validated value
      // above (requireBranch/requireOfferVariant both already proved
      // this branch and this variant belong to it) - never inferred
      // from the composite FK alone, which protects the DATABASE's own
      // integrity but would otherwise let a malformed/unvalidated input
      // reach raw SQL before any application-level check ran.
      await tx.$executeRaw`
        INSERT INTO branch_stock (id, "vendorId", "branchId", "offerVariantId", quantity, "createdAt", "updatedAt")
        VALUES (${newStockId}, ${vendorId}, ${branchId}, ${offerVariantId}, 0, now(), now())
        ON CONFLICT ("branchId", "offerVariantId") DO NOTHING
      `;
      const updated = await tx.$queryRaw<BranchStockRow[]>`
        UPDATE branch_stock
        SET "lastPhysicalCountAt" = ${countedAt}
        WHERE "branchId" = ${branchId} AND "offerVariantId" = ${offerVariantId}
        RETURNING id, "vendorId", "branchId", "offerVariantId", quantity, "reservedQuantity", "safetyStockThreshold", "lastPhysicalCountAt", "createdAt"
      `;
      const row = updated[0];

      // note (if sent) is recorded ONLY here, in the audit trail -
      // never written onto BranchStock itself (no column for it), and
      // never silently received-then-dropped either (review-round
      // fix): ConfirmPhysicalCountDto already rejected a blank one.
      await this.auditLog.record(
        {
          actorId: user.id,
          correlationId: req.correlationId,
          action: 'branch_stock.physical_count_confirmed',
          entityType: 'BranchStock',
          entityId: row.id,
          afterState: {
            ...enrichedStockDto(row, variant),
            note: dto.note ?? null,
          },
        },
        tx,
      );

      const responseBody = enrichedStockDto(row, variant);
      await this.idempotencyCompletion.complete(
        tx,
        req.idempotencyClaimId,
        responseBody,
        200,
      );
      return responseBody;
    });

    return body;
  }

  // Sprint 18a (FR-INV-007, product decision): owner-only - a safety-
  // stock threshold is a policy decision, not a day-to-day operational
  // action an employee performs (unlike recording a sale/damage, which
  // both roles may do). AuditLog is written only when the value
  // actually changes - a re-save of the same threshold (a different
  // Idempotency-Key, not a replay of the same one) is not itself an
  // event worth auditing. `FOR UPDATE` on the read closes the window
  // between reading the old value and writing the new one under
  // concurrent calls.
  @BlockWhenSuspended()
  @BlockWhenBranchArchived()
  @Put(':vendorId/branches/:branchId/stock/:offerVariantId/safety-stock')
  @HttpCode(200)
  @UseInterceptors(IdempotencyInterceptor)
  @RequireVendorRole('OWNER')
  async setSafetyStockThreshold(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @Param('offerVariantId') offerVariantId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: SetSafetyStockThresholdDto,
    @Req() req: Request,
  ) {
    await this.requireBranch(vendorId, branchId);
    const variant = await this.requireOfferVariant(vendorId, offerVariantId);

    const body = await this.prisma.$transaction(async (tx) => {
      const newStockId = randomUUID();
      await tx.$executeRaw`
        INSERT INTO branch_stock (id, "vendorId", "branchId", "offerVariantId", quantity, "createdAt", "updatedAt")
        VALUES (${newStockId}, ${vendorId}, ${branchId}, ${offerVariantId}, 0, now(), now())
        ON CONFLICT ("branchId", "offerVariantId") DO NOTHING
      `;
      const existingRows = await tx.$queryRaw<BranchStockRow[]>`
        SELECT id, "vendorId", "branchId", "offerVariantId", quantity, "reservedQuantity", "safetyStockThreshold", "lastPhysicalCountAt", "createdAt"
        FROM branch_stock
        WHERE "branchId" = ${branchId} AND "offerVariantId" = ${offerVariantId}
        FOR UPDATE
      `;
      const oldThreshold = existingRows[0].safetyStockThreshold;

      const updatedRows = await tx.$queryRaw<BranchStockRow[]>`
        UPDATE branch_stock
        SET "safetyStockThreshold" = ${dto.threshold}
        WHERE "branchId" = ${branchId} AND "offerVariantId" = ${offerVariantId}
        RETURNING id, "vendorId", "branchId", "offerVariantId", quantity, "reservedQuantity", "safetyStockThreshold", "lastPhysicalCountAt", "createdAt"
      `;
      const row = updatedRows[0];

      if (oldThreshold !== dto.threshold) {
        await this.auditLog.record(
          {
            actorId: user.id,
            correlationId: req.correlationId,
            action: 'branch_stock.safety_threshold_updated',
            entityType: 'BranchStock',
            entityId: row.id,
            beforeState: { safety_stock_threshold: oldThreshold },
            afterState: { safety_stock_threshold: dto.threshold },
          },
          tx,
        );
      }

      const responseBody = enrichedStockDto(row, variant);
      await this.idempotencyCompletion.complete(
        tx,
        req.idempotencyClaimId,
        responseBody,
        200,
      );
      return responseBody;
    });

    return body;
  }
}
