import {
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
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
import { ReelKind } from '../../generated/prisma/client';
import { CurrentUser } from '../auth/current-user.decorator';
import {
  AuthenticatedUser,
  SessionAuthGuard,
} from '../auth/session-auth.guard';
import { VendorMembershipGuard } from '../auth/vendor-membership.guard';
import { RequireVendorRole } from '../auth/vendor-role.decorator';
import { BlockWhenSuspended } from '../auth/vendor-suspended.guard';
import { sendStoreMedia } from './media-response';
import { ProductVideosService } from './product-videos.service';
import { requireFile } from './reels.controller';
import { ReelsService } from './reels.service';
import { MAX_STILL_BYTES, VIDEO_LIMITS } from './store-media.util';

const PRODUCT = ReelKind.PRODUCT;

/**
 * «فيديوهات المنتج» (2026-12-03) - the OWNER's product videos. An employee
 * has no route here (RequireVendorRole OWNER on each: 403
 * VENDOR_ROLE_FORBIDDEN); another store's member is refused by
 * VendorMembershipGuard; a visitor by SessionAuthGuard. A video is uploaded
 * here (checked like a reel: MP4 / H.264, portrait, <= 30 s, <= 25 MB) and
 * then referenced by id in the product's draft; it is attached to the
 * product when the product is published / its edit applied. A store reel
 * is never reachable here (404), nor a product video from the reels board.
 * Uploads are writes blocked for a suspended store; hiding / deleting are
 * not (taking content down never waits).
 */
@Controller('vendors/:vendorId/product-videos')
@UseGuards(SessionAuthGuard, VendorMembershipGuard)
export class ProductVideosController {
  constructor(
    private readonly reels: ReelsService,
    private readonly videos: ProductVideosService,
  ) {}

  /** One product's videos (owner view): `?offer_id=`. */
  @Get()
  @RequireVendorRole('OWNER')
  list(
    @Param('vendorId') vendorId: string,
    @Query('offer_id', ParseUUIDPipe) offerId: string,
  ) {
    return this.videos.ownerList(vendorId, offerId);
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
  upload(
    @Param('vendorId') vendorId: string,
    @CurrentUser() user: AuthenticatedUser,
    @UploadedFile() file: Express.Multer.File | undefined,
    @Req() req: Request,
  ) {
    return this.reels.create(
      vendorId,
      requireFile(file).buffer,
      { userId: user.id, correlationId: req.correlationId },
      PRODUCT,
    );
  }

  @BlockWhenSuspended()
  @Post(':videoId/poster')
  @HttpCode(200)
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: MAX_STILL_BYTES, files: 1 },
    }),
  )
  @RequireVendorRole('OWNER')
  poster(
    @Param('vendorId') vendorId: string,
    @Param('videoId', ParseUUIDPipe) videoId: string,
    @CurrentUser() user: AuthenticatedUser,
    @UploadedFile() file: Express.Multer.File | undefined,
    @Req() req: Request,
  ) {
    return this.reels.setPoster(
      vendorId,
      videoId,
      requireFile(file).buffer,
      { userId: user.id, correlationId: req.correlationId },
      PRODUCT,
    );
  }

  /** «إظهار» a hidden video again (it does not become the primary reel again by itself). */
  @BlockWhenSuspended()
  @Post(':videoId/show')
  @HttpCode(200)
  @RequireVendorRole('OWNER')
  show(
    @Param('vendorId') vendorId: string,
    @Param('videoId', ParseUUIDPipe) videoId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    return this.reels.publish(
      vendorId,
      videoId,
      { userId: user.id, correlationId: req.correlationId },
      PRODUCT,
    );
  }

  /** «إخفاء»: out of the gallery; if it was the primary reel, the product has none. */
  @Post(':videoId/hide')
  @HttpCode(200)
  @RequireVendorRole('OWNER')
  hide(
    @Param('vendorId') vendorId: string,
    @Param('videoId', ParseUUIDPipe) videoId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    return this.reels.hide(
      vendorId,
      videoId,
      { userId: user.id, correlationId: req.correlationId },
      PRODUCT,
    );
  }

  /** Deleted: never shown again, the primary reel cleared, the file removed 30 days later. */
  @Delete(':videoId')
  @HttpCode(204)
  @RequireVendorRole('OWNER')
  async remove(
    @Param('vendorId') vendorId: string,
    @Param('videoId', ParseUUIDPipe) videoId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    await this.reels.remove(
      vendorId,
      videoId,
      { userId: user.id, correlationId: req.correlationId },
      PRODUCT,
    );
  }

  /** Her own file in any state (an unattached / hidden video's preview). */
  @Get(':videoId/video')
  @RequireVendorRole('OWNER')
  async video(
    @Param('vendorId') vendorId: string,
    @Param('videoId', ParseUUIDPipe) videoId: string,
    @Res() res: Response,
  ) {
    sendStoreMedia(
      res,
      await this.reels.ownerFile(vendorId, videoId, 'video', PRODUCT),
      'owner',
    );
  }

  @Get(':videoId/poster')
  @RequireVendorRole('OWNER')
  async posterFile(
    @Param('vendorId') vendorId: string,
    @Param('videoId', ParseUUIDPipe) videoId: string,
    @Res() res: Response,
  ) {
    sendStoreMedia(
      res,
      await this.reels.ownerFile(vendorId, videoId, 'poster', PRODUCT),
      'owner',
    );
  }
}

/** Public: the product page's videos and the cards' hover previews. */
@Controller()
export class ProductVideosPublicController {
  constructor(private readonly videos: ProductVideosService) {}

  @Get('storefronts/:slug/offers/:offerId/videos')
  forProductPage(
    @Param('slug') slug: string,
    @Param('offerId', ParseUUIDPipe) offerId: string,
  ) {
    return this.videos.forProductPage(slug, offerId);
  }

  @Get('product-videos/previews')
  previews(@Query('offer_ids') ids: string | undefined) {
    return this.videos.previews(ids);
  }
}
