import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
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
import { SetStoryProductDto } from './dto/content.dto';
import { sendStoreMedia } from './media-response';
import { requireFile } from './reels.controller';
import { StoriesService } from './stories.service';
import { MAX_STILL_BYTES, VIDEO_LIMITS } from './store-media.util';

/**
 * «قصص المتجر» (2026-11-26) - the OWNER's stories (an employee has no route).
 * Upload -> optional product -> publish (24 h). Writes are blocked for a
 * suspended store; taking a story down is not.
 */
@Controller('vendors/:vendorId/stories')
@UseGuards(SessionAuthGuard, VendorMembershipGuard)
export class StoriesController {
  constructor(private readonly stories: StoriesService) {}

  @Get()
  @RequireVendorRole('OWNER')
  async list(@Param('vendorId') vendorId: string) {
    await this.stories.requireEnabled();
    return this.stories.ownerList(vendorId);
  }

  @BlockWhenSuspended()
  @Post()
  @HttpCode(201)
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: VIDEO_LIMITS.story.maxBytes, files: 1 },
    }),
  )
  @RequireVendorRole('OWNER')
  async create(
    @Param('vendorId') vendorId: string,
    @CurrentUser() user: AuthenticatedUser,
    @UploadedFile() file: Express.Multer.File | undefined,
    @Req() req: Request,
  ) {
    await this.stories.requireEnabled();
    return this.stories.create(vendorId, requireFile(file).buffer, {
      userId: user.id,
      correlationId: req.correlationId,
    });
  }

  @BlockWhenSuspended()
  @Post(':storyId/poster')
  @HttpCode(200)
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: MAX_STILL_BYTES, files: 1 },
    }),
  )
  @RequireVendorRole('OWNER')
  async poster(
    @Param('vendorId') vendorId: string,
    @Param('storyId', ParseUUIDPipe) storyId: string,
    @CurrentUser() user: AuthenticatedUser,
    @UploadedFile() file: Express.Multer.File | undefined,
    @Req() req: Request,
  ) {
    await this.stories.requireEnabled();
    return this.stories.setPoster(vendorId, storyId, requireFile(file).buffer, {
      userId: user.id,
      correlationId: req.correlationId,
    });
  }

  @BlockWhenSuspended()
  @Put(':storyId/product')
  @RequireVendorRole('OWNER')
  async product(
    @Param('vendorId') vendorId: string,
    @Param('storyId', ParseUUIDPipe) storyId: string,
    @Body() dto: SetStoryProductDto,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    await this.stories.requireEnabled();
    return this.stories.setProduct(vendorId, storyId, dto.offer_id ?? null, {
      userId: user.id,
      correlationId: req.correlationId,
    });
  }

  @BlockWhenSuspended()
  @Post(':storyId/publish')
  @HttpCode(200)
  @RequireVendorRole('OWNER')
  async publish(
    @Param('vendorId') vendorId: string,
    @Param('storyId', ParseUUIDPipe) storyId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    await this.stories.requireEnabled();
    return this.stories.publish(vendorId, storyId, {
      userId: user.id,
      correlationId: req.correlationId,
    });
  }

  @Post(':storyId/remove')
  @HttpCode(204)
  @RequireVendorRole('OWNER')
  async remove(
    @Param('vendorId') vendorId: string,
    @Param('storyId', ParseUUIDPipe) storyId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Req() req: Request,
  ) {
    await this.stories.requireEnabled();
    await this.stories.remove(vendorId, storyId, {
      userId: user.id,
      correlationId: req.correlationId,
    });
  }

  @Get(':storyId/file')
  @RequireVendorRole('OWNER')
  async file(
    @Param('vendorId') vendorId: string,
    @Param('storyId', ParseUUIDPipe) storyId: string,
    @Res() res: Response,
  ) {
    await this.stories.requireEnabled();
    sendStoreMedia(
      res,
      await this.stories.ownerFile(vendorId, storyId, 'file'),
      'owner',
    );
  }

  @Get(':storyId/poster')
  @RequireVendorRole('OWNER')
  async posterFile(
    @Param('vendorId') vendorId: string,
    @Param('storyId', ParseUUIDPipe) storyId: string,
    @Res() res: Response,
  ) {
    await this.stories.requireEnabled();
    sendStoreMedia(
      res,
      await this.stories.ownerFile(vendorId, storyId, 'poster'),
      'owner',
    );
  }
}
