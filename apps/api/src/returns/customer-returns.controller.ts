import {
  Body,
  Controller,
  Get,
  NotFoundException,
  Param,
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
import { IdempotencyInterceptor } from '../common/idempotency/idempotency.interceptor';
import { PrismaService } from '../prisma/prisma.service';
import { SubmitReturnDto } from './dto/submit-return.dto';
import { ReturnsService } from './returns.service';

@Controller('customers/me')
@UseGuards(SessionAuthGuard)
export class CustomerReturnsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly returns: ReturnsService,
  ) {}

  private async requireCustomerId(user: AuthenticatedUser): Promise<string> {
    const profile = await this.prisma.customerProfile.findUnique({
      where: { userId: user.id },
    });
    if (!profile) {
      throw new NotFoundException({
        code: 'CUSTOMER_PROFILE_NOT_FOUND',
        message: 'Customer profile not found',
      });
    }
    return profile.id;
  }

  @Post('orders/:branchOrderId/items/:itemId/returns')
  @UseInterceptors(IdempotencyInterceptor)
  async submit(
    @CurrentUser() user: AuthenticatedUser,
    @Param('branchOrderId') branchOrderId: string,
    @Param('itemId') itemId: string,
    @Body() dto: SubmitReturnDto,
    @Req() req: Request,
  ) {
    const customerId = await this.requireCustomerId(user);
    return this.returns.submit(
      customerId,
      user.id,
      branchOrderId,
      itemId,
      {
        reason: dto.reason,
        reason_note: dto.reason_note,
        photo_urls: dto.photo_urls,
        desired_outcome: dto.desired_outcome,
        replacement_offer_variant_id: dto.replacement_offer_variant_id,
        replacement_branch_id: dto.replacement_branch_id,
      },
      req.correlationId,
    );
  }

  // Sprint 21b (review-round requirement §2): a real, authenticated,
  // ownership-scoped data source for the exchange replacement picker -
  // indicative only, see listExchangeOptions()'s own comment.
  @Get('orders/:branchOrderId/items/:itemId/exchange-options')
  async exchangeOptions(
    @CurrentUser() user: AuthenticatedUser,
    @Param('branchOrderId') branchOrderId: string,
    @Param('itemId') itemId: string,
  ) {
    const customerId = await this.requireCustomerId(user);
    return this.returns.listExchangeOptions(customerId, branchOrderId, itemId);
  }

  // «دورة الإرجاعات V1»: before asking - the piece, the expected refund,
  // the deadline, and the one branch that receives it (address, hours).
  @Get('orders/:branchOrderId/items/:itemId/return-info')
  async returnInfo(
    @CurrentUser() user: AuthenticatedUser,
    @Param('branchOrderId') branchOrderId: string,
    @Param('itemId') itemId: string,
  ) {
    const customerId = await this.requireCustomerId(user);
    return this.returns.returnInfo(customerId, branchOrderId, itemId);
  }

  @Get('returns')
  async list(@CurrentUser() user: AuthenticatedUser) {
    const customerId = await this.requireCustomerId(user);
    return this.returns.listOwnReturns(customerId);
  }

  @Get('returns/:returnId')
  async get(
    @CurrentUser() user: AuthenticatedUser,
    @Param('returnId') returnId: string,
  ) {
    const customerId = await this.requireCustomerId(user);
    return this.returns.getOwnReturn(customerId, returnId);
  }

  @Post('returns/:returnId/cancel')
  @UseInterceptors(IdempotencyInterceptor)
  async cancel(
    @CurrentUser() user: AuthenticatedUser,
    @Param('returnId') returnId: string,
    @Req() req: Request,
  ) {
    const customerId = await this.requireCustomerId(user);
    return this.returns.cancel(
      customerId,
      user.id,
      returnId,
      req.correlationId,
    );
  }

  @Post('returns/:returnId/dispute')
  @UseInterceptors(IdempotencyInterceptor)
  async dispute(
    @CurrentUser() user: AuthenticatedUser,
    @Param('returnId') returnId: string,
    @Req() req: Request,
  ) {
    const customerId = await this.requireCustomerId(user);
    return this.returns.dispute(
      customerId,
      user.id,
      returnId,
      req.correlationId,
    );
  }

  // «سأستلم القطعة وأُنهي الاعتراض»: her own explicit choice, from her page
  // only (this customer-scoped route) - no store user can make it for her.
  @Post('returns/:returnId/collect-piece')
  @UseInterceptors(IdempotencyInterceptor)
  async collectPiece(
    @CurrentUser() user: AuthenticatedUser,
    @Param('returnId') returnId: string,
    @Req() req: Request,
  ) {
    const customerId = await this.requireCustomerId(user);
    return this.returns.chooseToCollectPieces(
      customerId,
      user.id,
      returnId,
      req.correlationId,
    );
  }
}
