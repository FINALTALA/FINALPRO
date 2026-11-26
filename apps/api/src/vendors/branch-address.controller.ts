import {
  Body,
  Controller,
  Get,
  NotFoundException,
  Param,
  Put,
  Req,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { Transform } from 'class-transformer';
import { IsOptional, IsString, MaxLength } from 'class-validator';
import { Request } from 'express';
import { AuditLogService } from '../audit/audit-log.service';
import { CurrentUser } from '../auth/current-user.decorator';
import {
  AuthenticatedUser,
  SessionAuthGuard,
} from '../auth/session-auth.guard';
import { BlockWhenBranchArchived } from '../auth/branch-archived.guard';
import { VendorMembershipGuard } from '../auth/vendor-membership.guard';
import { RequireVendorRole } from '../auth/vendor-role.decorator';
import { IdempotencyInterceptor } from '../common/idempotency/idempotency.interceptor';
import { PrismaService } from '../prisma/prisma.service';

export class UpdateBranchAddressDto {
  /** Plain text, trimmed; empty / missing clears it. */
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @MaxLength(200)
  address?: string | null;
}

const dto = (b: { addressText: string | null }) => ({ address: b.addressText });

/**
 * «دورة الإرجاعات V1» (2026-11-26): the branch's street address, shown to a
 * customer who hands a return in here (with its opening hours). Read by the
 * store's members; written by the OWNER only, audited.
 */
@Controller('vendors/:vendorId/branches/:branchId/address')
@UseGuards(SessionAuthGuard, VendorMembershipGuard)
export class BranchAddressController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLog: AuditLogService,
  ) {}

  private async requireBranch(vendorId: string, branchId: string) {
    const branch = await this.prisma.storeBranch.findUnique({
      where: { id: branchId },
      select: { id: true, vendorId: true, addressText: true },
    });
    if (!branch || branch.vendorId !== vendorId) {
      throw new NotFoundException({
        code: 'BRANCH_NOT_FOUND',
        message: 'Branch not found for this vendor',
      });
    }
    return branch;
  }

  @Get()
  async get(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
  ) {
    return dto(await this.requireBranch(vendorId, branchId));
  }

  @Put()
  @RequireVendorRole('OWNER')
  @BlockWhenBranchArchived()
  @UseInterceptors(IdempotencyInterceptor)
  async update(
    @Param('vendorId') vendorId: string,
    @Param('branchId') branchId: string,
    @Body() body: UpdateBranchAddressDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    const before = await this.requireBranch(vendorId, branchId);
    const address = body.address ? body.address : null;
    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.storeBranch.update({
        where: { id: branchId },
        data: { addressText: address },
        select: { addressText: true },
      });
      await this.auditLog.record(
        {
          actorId: user.id,
          correlationId: req.correlationId,
          action: 'store_branch.address_updated',
          entityType: 'StoreBranch',
          entityId: branchId,
          beforeState: dto(before),
          afterState: dto(updated),
        },
        tx,
      );
      return dto(updated);
    });
  }
}
