import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Request } from 'express';
import { PlatformRole } from '../../generated/prisma/client';
import { CurrentUser } from '../auth/current-user.decorator';
import { RequirePlatformRole } from '../auth/platform-role.decorator';
import { PlatformRoleGuard } from '../auth/platform-role.guard';
import {
  AuthenticatedUser,
  SessionAuthGuard,
} from '../auth/session-auth.guard';
import { StartTryOnReviewDto, TryOnNoteDto } from './try-on.dto';
import { TryOnApprovalsService } from './try-on-approvals.service';

const uuid = new ParseUUIDPipe();

/**
 * «اعتماد تجربة الملابس للأدمن - VTON الجامعي» V1: the PLATFORM_ADMIN's
 * per-colour try-on decisions. A store owner, a store employee, a shopper
 * or a visitor can neither read nor change any of it (SessionAuthGuard +
 * PlatformRoleGuard on every route).
 */
@Controller('admin/try-on')
@UseGuards(SessionAuthGuard, PlatformRoleGuard)
export class AdminTryOnController {
  constructor(private readonly tryOn: TryOnApprovalsService) {}

  @Get()
  @RequirePlatformRole(PlatformRole.PLATFORM_ADMIN)
  overview(@CurrentUser() user: AuthenticatedUser) {
    return this.tryOn.overview(user.id);
  }

  /** The PENDING reviews this admin may decide (the Approval Center's list). */
  @Get('pending')
  @RequirePlatformRole(PlatformRole.PLATFORM_ADMIN)
  pending(@CurrentUser() user: AuthenticatedUser) {
    return this.tryOn.pending(user.id);
  }

  @Post('reviews')
  @HttpCode(201)
  @RequirePlatformRole(PlatformRole.PLATFORM_ADMIN)
  start(
    @Body() dto: StartTryOnReviewDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    return this.tryOn.start(user.id, req.correlationId, dto);
  }

  @Post('reviews/:id/approve')
  @HttpCode(200)
  @RequirePlatformRole(PlatformRole.PLATFORM_ADMIN)
  approve(
    @Param('id', uuid) id: string,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    return this.tryOn.approve(user.id, req.correlationId, id);
  }

  @Post('reviews/:id/reject')
  @HttpCode(200)
  @RequirePlatformRole(PlatformRole.PLATFORM_ADMIN)
  reject(
    @Param('id', uuid) id: string,
    @Body() dto: TryOnNoteDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    return this.tryOn.reject(user.id, req.correlationId, id, dto.note);
  }

  @Post('reviews/:id/revoke')
  @HttpCode(200)
  @RequirePlatformRole(PlatformRole.PLATFORM_ADMIN)
  revoke(
    @Param('id', uuid) id: string,
    @Body() dto: TryOnNoteDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    return this.tryOn.revoke(user.id, req.correlationId, id, dto.note);
  }
}

/**
 * The shopper read, kept for later phases (try-on is for signed-in shoppers
 * only): `{ available }` for one colour of one product - nothing else (no
 * ids of reviewers, no photo, no SKU or barcode). Always false while
 * try_on_university_enabled is off. No shopper screen calls it in V1.
 *
 * A shopping route, the same rule as cart, favourites and saved products:
 * SessionAuthGuard alone. A visitor gets 401; a request from a store or
 * platform workspace tab (owner, employee, platform admin) is refused by
 * SessionAuthGuard with 403 SHOPPING_REQUIRED - a workspace never uses it.
 * There is deliberately no PlatformRoleGuard or VendorMembershipGuard here:
 * either would make it a workspace route.
 */
@Controller('try-on')
@UseGuards(SessionAuthGuard)
export class ShopperTryOnController {
  constructor(private readonly tryOn: TryOnApprovalsService) {}

  @Get('offers/:offerId/colors/:colorId')
  async availability(
    @Param('offerId', uuid) offerId: string,
    @Param('colorId', uuid) colorId: string,
  ) {
    return { available: await this.tryOn.available(offerId, colorId) };
  }
}
