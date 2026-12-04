import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Req,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import { Request, Response } from 'express';
import { CurrentUser } from '../auth/current-user.decorator';
import {
  AuthenticatedUser,
  SessionAuthGuard,
} from '../auth/session-auth.guard';
import { VendorMembershipGuard } from '../auth/vendor-membership.guard';
import { RequireVendorRole } from '../auth/vendor-role.decorator';
import { BlockWhenSuspended } from '../auth/vendor-suspended.guard';
import { SetReelProductsDto } from './dto/reel-products.dto';
import { sendStoreMedia } from './media-response';
import { ReelsService } from './reels.service';
import { MAX_STILL_BYTES, VIDEO_LIMITS } from './store-media.util';

export function requireFile(file: Express.Multer.File | undefined) {
  if (!file) {
    throw new BadRequestException({
      code: 'FILE_REQUIRED',
      message: 'A file must be uploaded under the "file" field',
    });
  }
  return file;
}

/**
 * «ريلز المتجر» (2026-11-26) - the OWNER's reels. An employee has no route
 * here (RequireVendorRole OWNER on each). Writes are blocked for a
 * suspended store.
 */
@Controller('vendors/:vendorId/reels')
@UseGuards(SessionAuthGuard, VendorMembershipGuard)
export class ReelsController {
  constructor(private readonly reels: ReelsService) {}

  @Get()
  @RequireVendorRole('OWNER')
  async list(@Param('vendorId') vendorId: string) {
    await this.reels.requireEnabled();
    return this.reels.ownerList(vendorId);
  }

  @Get('products')
  @RequireVendorRole('OWNER')
  async products(
    @Param('vendorId') vendorId: string,
    @Query('q') q: string | undefined,
  ) {
    await this.reels.requireEnabled();
    return this.reels.pickerProducts(vendorId, q);
  }

  @BlockWhenSuspended()
  @Post()
  @HttpCode(201)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: VIDEO_LIMITS.reel.maxBytes, files: 1 },
    }),
  )
  @RequireVendorRole('OWNER')
  async create(
    @Param('vendorId') vendorId: string,
    @CurrentUser() user: AuthenticatedUser,
    @UploadedFile() file: Express.Multer.File | undefined,
    @Req() req: Request,
  ) {
    await this.reels.requireEnabled();
    return this.reels.create(vendorId, requireFile(file).buffer, {
      userId: user.id,
      correlationId: req.correlationId,
    });
  }

  @BlockWhenSuspended()
  @Post(':reelId/poster')
  @HttpCode(200)
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: MAX_STILL_BYTES, files: 1 },
    }),
  )
  @RequireVendorRole('OWNER')
  async poster(
    @Param('vendorId') vendorId: string,
    @Param('reelId', ParseUUIDPipe) reelId: string,
    @CurrentUser() user: AuthenticatedUser,
    @UploadedFile() file: Express.Multer.File | undefined,
    @Req() req: Request,
  ) {
    await this.reels.requireEnabled();
    return this.reels.setPoster(vendorId, reelId, requireFile(file).buffer, {
      userId: user.id,
      correlationId: req.correlationId,
    });
  }

  @BlockWhenSuspended()
  @Put(':reelId/products')
  @RequireVendorRole('OWNER')
  async setProducts(
    @Param('vendorId') vendorId: string,
    @Param('reelId', ParseUUIDPipe) reelId: string,
    @Body() dto: SetReelProductsDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    await this.reels.requireEnabled();
    return this.reels.setProducts(vendorId, reelId, dto.offer_ids, {
      userId: user.id,
      correlationId: req.correlationId,
    });
  }

  @BlockWhenSuspended()
  @Post(':reelId/publish')
  @HttpCode(200)
  @RequireVendorRole('OWNER')
  async publish(
    @Param('vendorId') vendorId: string,
    @Param('reelId', ParseUUIDPipe) reelId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    await this.reels.requireEnabled();
    return this.reels.publish(vendorId, reelId, {
      userId: user.id,
      correlationId: req.correlationId,
    });
  }

  /** «تحويله إلى فيديو للمنتج»: an older one-product store reel becomes that product's video. */
  @BlockWhenSuspended()
  @Post(':reelId/convert-to-product-video')
  @HttpCode(200)
  @RequireVendorRole('OWNER')
  async convert(
    @Param('vendorId') vendorId: string,
    @Param('reelId', ParseUUIDPipe) reelId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    await this.reels.requireEnabled();
    return this.reels.convertToProductVideo(vendorId, reelId, {
      userId: user.id,
      correlationId: req.correlationId,
    });
  }

  // Hiding / deleting are allowed for a suspended store too: taking content
  // DOWN never needs to wait (same reasoning as other removals).
  @Post(':reelId/hide')
  @HttpCode(200)
  @RequireVendorRole('OWNER')
  async hide(
    @Param('vendorId') vendorId: string,
    @Param('reelId', ParseUUIDPipe) reelId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    await this.reels.requireEnabled();
    return this.reels.hide(vendorId, reelId, {
      userId: user.id,
      correlationId: req.correlationId,
    });
  }

  @Delete(':reelId')
  @HttpCode(204)
  @RequireVendorRole('OWNER')
  async remove(
    @Param('vendorId') vendorId: string,
    @Param('reelId', ParseUUIDPipe) reelId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    await this.reels.requireEnabled();
    await this.reels.remove(vendorId, reelId, {
      userId: user.id,
      correlationId: req.correlationId,
    });
  }

  /** Her own file in any state (a draft / hidden reel's preview). */
  @Get(':reelId/video')
  @RequireVendorRole('OWNER')
  async video(
    @Param('vendorId') vendorId: string,
    @Param('reelId', ParseUUIDPipe) reelId: string,
    @Res() res: Response,
  ) {
    await this.reels.requireEnabled();
    sendStoreMedia(
      res,
      await this.reels.ownerFile(vendorId, reelId, 'video'),
      'owner',
    );
  }

  @Get(':reelId/poster')
  @RequireVendorRole('OWNER')
  async posterFile(
    @Param('vendorId') vendorId: string,
    @Param('reelId', ParseUUIDPipe) reelId: string,
    @Res() res: Response,
  ) {
    await this.reels.requireEnabled();
    sendStoreMedia(
      res,
      await this.reels.ownerFile(vendorId, reelId, 'poster'),
      'owner',
    );
  }
}
