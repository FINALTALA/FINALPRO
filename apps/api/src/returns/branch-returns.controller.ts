import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Req,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { Request } from 'express';
import { CurrentUser } from '../auth/current-user.decorator';
import {
  AuthenticatedUser,
  SessionAuthGuard,
} from '../auth/session-auth.guard';
import { VendorMembershipGuard } from '../auth/vendor-membership.guard';
import { IdempotencyInterceptor } from '../common/idempotency/idempotency.interceptor';
import { ReturnDecisionDto } from './dto/return-decision.dto';
import {
  HandBackPiecesDto,
  OwnerReturnDecisionDto,
  RefundPaidDto,
} from './dto/owner-return-decision.dto';
import { RequireVendorRole } from '../auth/vendor-role.decorator';
import { Throttle } from '@nestjs/throttler';
import { OrderActorContextInterceptor } from '../orders/order-actor-context.interceptor';
import { ReturnsService } from './returns.service';

// Sprint 21: branch-scoped (the decision stays with the ORIGINATING
// branch only - see ReturnsVendorController's own comment for why
// redemption, unlike this, is vendor-wide not branch-scoped).
@Controller('vendors/:vendorId/branches/:branchId/returns')
@UseGuards(SessionAuthGuard, VendorMembershipGuard)
// IX-P2: the return's timeline shows who decided, as they were then
@UseInterceptors(OrderActorContextInterceptor)
export class BranchReturnsController {
  constructor(private readonly returns: ReturnsService) {}

  @Get()
  async list(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
  ) {
    return this.returns.listForBranch(vendorId, branchId);
  }

  // Sprint 21: ALLOW when the branch is archived - "let an existing
  // return finish," same reasoning as cancel/approve-refund on an
  // existing order (branch-archived-route-classification.ts) - never
  // new footprint, so no @BlockWhenBranchArchived() here.
  @Patch(':returnId/decision')
  @UseInterceptors(IdempotencyInterceptor)
  async decide(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @Param('returnId') returnId: string,
    @Body() dto: ReturnDecisionDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    return this.returns.decide(
      vendorId,
      branchId,
      returnId,
      user.id,
      req.correlationId,
      dto,
    );
  }

  /**
   * «دورة الإرجاعات V1»: the OWNER's decision on an inspected return with
   * damaged / used pieces (accept fully / partly / reject). Owner only here
   * AND in the service.
   */
  @Post(':returnId/owner-decision')
  @HttpCode(200)
  @RequireVendorRole('OWNER')
  @UseInterceptors(IdempotencyInterceptor)
  async ownerDecision(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @Param('returnId') returnId: string,
    @Body() dto: OwnerReturnDecisionDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    return this.returns.ownerDecide(
      vendorId,
      branchId,
      returnId,
      user.id,
      req.correlationId,
      dto,
    );
  }

  /**
   * «بانتظار استلام المتسوقة للقطعة المرفوضة» -> handed back, documented:
   * the owner or this branch's employee, against the customer's own code.
   */
  @Post(':returnId/hand-back-pieces')
  @HttpCode(200)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @UseInterceptors(IdempotencyInterceptor)
  async handBackPieces(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @Param('returnId') returnId: string,
    @Body() dto: HandBackPiecesDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    return this.returns.handBackPieces(
      vendorId,
      branchId,
      returnId,
      user.id,
      req.vendorMembership!.role as 'OWNER' | 'BRANCH_EMPLOYEE',
      req.correlationId,
      dto,
    );
  }

  /**
   * «تم تسليمه نقداً» / «تم تنفيذ الاسترداد»: a recorded refund was handed
   * over. Cash: the owner or this branch's employee (the guard keeps an
   * employee on her own branch); online: the owner only (the service).
   */
  @Post(':returnId/refund-paid')
  @HttpCode(200)
  @UseInterceptors(IdempotencyInterceptor)
  async refundPaid(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @Param('returnId') returnId: string,
    @Body() dto: RefundPaidDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    return this.returns.markRefundPaid(
      vendorId,
      branchId,
      returnId,
      user.id,
      req.vendorMembership!.role as 'OWNER' | 'BRANCH_EMPLOYEE',
      req.correlationId,
      dto,
    );
  }
}
