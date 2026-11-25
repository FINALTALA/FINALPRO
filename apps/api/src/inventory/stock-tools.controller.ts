import {
  Body,
  Controller,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { BlockWhenBranchArchived } from '../auth/branch-archived.guard';
import { CurrentUser } from '../auth/current-user.decorator';
import {
  AuthenticatedUser,
  SessionAuthGuard,
} from '../auth/session-auth.guard';
import { VendorMembershipGuard } from '../auth/vendor-membership.guard';
import { RequireVendorRole } from '../auth/vendor-role.decorator';
import { BlockWhenSuspended } from '../auth/vendor-suspended.guard';
import { IdempotencyInterceptor } from '../common/idempotency/idempotency.interceptor';
import { isUuidLike } from '../platform-admin/cursor.util';
import { PrismaService } from '../prisma/prisma.service';
import {
  CancelCountDto,
  CommitCountDto,
  CountScanDto,
  SetCountDto,
  StartCountDto,
  StockLogQueryDto,
} from './dto/stock-tools.dto';
import { StockCountService } from './stock-count.service';
import { LogFilters, StockReportsService } from './stock-reports.service';

/**
 * «أدوات وتقارير المخزون والجرد الشامل بالمسح» (2026-11-26).
 *  - Branch routes (`branches/:branchId/...`): the owner, or THAT branch's
 *    employee - VendorMembershipGuard refuses an employee any other
 *    :branchId (BRANCH_ACCESS_DENIED) before this runs; every count session
 *    is also matched to the route's vendor + branch by the service.
 *  - Store-wide routes (`stock-log`, `stock-loss-report`): OWNER only;
 *    `?branch=` narrows to one branch of the store (404 otherwise).
 * Separate path words (`stock-log`, `stock-counts`) so nothing here is ever
 * read as the inventory controller's `stock/:offerVariantId`.
 */
@Controller('vendors')
@UseGuards(SessionAuthGuard, VendorMembershipGuard)
export class StockToolsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly reports: StockReportsService,
    private readonly counts: StockCountService,
  ) {}

  private async requireBranch(vendorId: string, branchId: string) {
    const b = isUuidLike(branchId)
      ? await this.prisma.storeBranch.findUnique({ where: { id: branchId } })
      : null;
    if (!b || b.vendorId !== vendorId) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch not found for this vendor',
      });
    }
  }
  private filters(branchId: string | null, q: StockLogQueryDto): LogFilters {
    return { branchId, from: q.from, to: q.to, reason: q.reason, q: q.q };
  }
  private sendCsv(res: Response, csv: string, name: string) {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(csv);
  }
  private csvName(scope: string, q: StockLogQueryDto) {
    const span = [q.from, q.to].filter(Boolean).join('_to_');
    return `stock-log-${scope}${span ? `-${span}` : ''}.csv`;
  }
  private actor(
    vendorId: string,
    branchId: string,
    user: AuthenticatedUser,
    req: Request,
  ) {
    return {
      vendorId,
      branchId,
      userId: user.id,
      role: req.vendorMembership?.role ?? null,
      correlationId: req.correlationId,
      idempotencyClaimId: req.idempotencyClaimId,
    };
  }

  // ---- the movements log + CSV (one branch) ----
  @Get(':vendorId/branches/:branchId/stock-log')
  async branchLog(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @Query() q: StockLogQueryDto,
  ) {
    await this.requireBranch(vendorId, branchId);
    return this.reports.log(
      vendorId,
      this.filters(branchId, q),
      q.cursor,
      q.limit,
    );
  }

  @Get(':vendorId/branches/:branchId/stock-log/export')
  async branchLogCsv(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @Query() q: StockLogQueryDto,
    @Res() res: Response,
  ) {
    await this.requireBranch(vendorId, branchId);
    const csv = await this.reports.csv(
      vendorId,
      this.filters(branchId, q),
      q.lang ?? 'ar',
    );
    this.sendCsv(res, csv, this.csvName(`branch-${branchId.slice(0, 8)}`, q));
  }

  // ---- the owner's store-wide log, CSV and loss report ----
  @Get(':vendorId/stock-log')
  @RequireVendorRole('OWNER')
  async storeLog(
    @Param('vendorId') vendorId: string,
    @Query() q: StockLogQueryDto,
  ) {
    if (q.branch) await this.requireBranch(vendorId, q.branch);
    return this.reports.log(
      vendorId,
      this.filters(q.branch ?? null, q),
      q.cursor,
      q.limit,
    );
  }

  @Get(':vendorId/stock-log/export')
  @RequireVendorRole('OWNER')
  async storeLogCsv(
    @Param('vendorId') vendorId: string,
    @Query() q: StockLogQueryDto,
    @Res() res: Response,
  ) {
    if (q.branch) await this.requireBranch(vendorId, q.branch);
    const csv = await this.reports.csv(
      vendorId,
      this.filters(q.branch ?? null, q),
      q.lang ?? 'ar',
    );
    this.sendCsv(
      res,
      csv,
      this.csvName(
        q.branch ? `branch-${q.branch.slice(0, 8)}` : 'all-branches',
        q,
      ),
    );
  }

  @Get(':vendorId/stock-loss-report')
  @RequireVendorRole('OWNER')
  async lossReport(
    @Param('vendorId') vendorId: string,
    @Query() q: StockLogQueryDto,
  ) {
    if (q.branch) await this.requireBranch(vendorId, q.branch);
    return this.reports.lossReport(vendorId, this.filters(q.branch ?? null, q));
  }

  // ---- the full count by scanning (one branch) ----
  @Get(':vendorId/branches/:branchId/stock-counts/current')
  async currentCount(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
  ) {
    await this.requireBranch(vendorId, branchId);
    return this.counts.current(vendorId, branchId);
  }

  @BlockWhenSuspended()
  @BlockWhenBranchArchived()
  @Post(':vendorId/branches/:branchId/stock-counts')
  @HttpCode(201)
  @UseInterceptors(IdempotencyInterceptor)
  async startCount(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @Body() dto: StartCountDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    await this.requireBranch(vendorId, branchId);
    return this.counts.start(
      this.actor(vendorId, branchId, user, req),
      dto.category_code ?? null,
    );
  }

  @Get(':vendorId/branches/:branchId/stock-counts/:sessionId')
  async viewCount(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @Param('sessionId') sessionId: string,
  ) {
    await this.requireBranch(vendorId, branchId);
    this.requireId(sessionId);
    return this.counts.view(vendorId, branchId, sessionId);
  }

  @BlockWhenSuspended()
  @BlockWhenBranchArchived()
  @Post(':vendorId/branches/:branchId/stock-counts/:sessionId/scan')
  @HttpCode(200)
  @UseInterceptors(IdempotencyInterceptor)
  async scan(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @Param('sessionId') sessionId: string,
    @Body() dto: CountScanDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    await this.requireBranch(vendorId, branchId);
    this.requireId(sessionId);
    return this.counts.scan(
      this.actor(vendorId, branchId, user, req),
      sessionId,
      dto,
    );
  }

  @BlockWhenSuspended()
  @BlockWhenBranchArchived()
  @Put(
    ':vendorId/branches/:branchId/stock-counts/:sessionId/lines/:offerVariantId',
  )
  @UseInterceptors(IdempotencyInterceptor)
  async setLine(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @Param('sessionId') sessionId: string,
    @Param('offerVariantId') offerVariantId: string,
    @Body() dto: SetCountDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    await this.requireBranch(vendorId, branchId);
    this.requireId(sessionId);
    this.requireId(offerVariantId);
    return this.counts.setCount(
      this.actor(vendorId, branchId, user, req),
      sessionId,
      offerVariantId,
      dto.counted,
    );
  }

  @BlockWhenSuspended()
  @BlockWhenBranchArchived()
  @Post(
    ':vendorId/branches/:branchId/stock-counts/:sessionId/lines/:offerVariantId/recount',
  )
  @HttpCode(200)
  @UseInterceptors(IdempotencyInterceptor)
  async recountLine(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @Param('sessionId') sessionId: string,
    @Param('offerVariantId') offerVariantId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    await this.requireBranch(vendorId, branchId);
    this.requireId(sessionId);
    this.requireId(offerVariantId);
    return this.counts.recount(
      this.actor(vendorId, branchId, user, req),
      sessionId,
      offerVariantId,
    );
  }

  @BlockWhenSuspended()
  @BlockWhenBranchArchived()
  @Post(':vendorId/branches/:branchId/stock-counts/:sessionId/commit')
  @HttpCode(200)
  @UseInterceptors(IdempotencyInterceptor)
  async commitCount(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @Param('sessionId') sessionId: string,
    @Body() _dto: CommitCountDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    await this.requireBranch(vendorId, branchId);
    this.requireId(sessionId);
    return this.counts.commit(
      this.actor(vendorId, branchId, user, req),
      sessionId,
    );
  }

  @BlockWhenSuspended()
  @Post(':vendorId/branches/:branchId/stock-counts/:sessionId/cancel')
  @HttpCode(200)
  @UseInterceptors(IdempotencyInterceptor)
  async cancelCount(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @Param('sessionId') sessionId: string,
    @Body() dto: CancelCountDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    await this.requireBranch(vendorId, branchId);
    this.requireId(sessionId);
    return this.counts.cancel(
      this.actor(vendorId, branchId, user, req),
      sessionId,
      dto.reason?.trim() || null,
    );
  }

  private requireId(id: string) {
    if (!isUuidLike(id)) {
      throw new NotFoundException({
        code: 'NOT_FOUND',
        message: 'Not found',
      });
    }
  }
}
