import {
  Controller,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { Request, Response } from 'express';
import { optionalSessionUserId } from '../auth/optional-session';
import { SessionService } from '../auth/session.service';
import { PrismaService } from '../prisma/prisma.service';
import { sendStoreMedia } from './media-response';
import { ReelsService, viewerKey } from './reels.service';

const notFound = () =>
  new NotFoundException({ code: 'REEL_NOT_FOUND', message: 'Reel not found' });

/**
 * «ريلز المتجر» (2026-11-26) - what anyone (visitor or shopper) sees: the
 * store's public reels, their files (streamed, re-checked on every request)
 * and the view count (once per viewer per day; no name is ever kept).
 */
@Controller()
export class StoreMediaPublicController {
  constructor(
    private readonly reels: ReelsService,
    private readonly sessions: SessionService,
    private readonly prisma: PrismaService,
  ) {}

  @Get('storefronts/:slug/reels')
  list(@Param('slug') slug: string) {
    return this.reels.publicList(slug);
  }

  /** The web calls it after 2 seconds of playing. */
  @Post('storefronts/:slug/reels/:reelId/views')
  @HttpCode(200)
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  async view(
    @Param('reelId', new ParseUUIDPipe({ exceptionFactory: notFound }))
    reelId: string,
    @Req() req: Request,
  ) {
    const userId = await optionalSessionUserId(this.sessions, this.prisma, req);
    return this.reels.recordView(
      reelId,
      viewerKey(userId, req.ip ?? '', req.header('user-agent') ?? ''),
    );
  }

  @Get('store-media/reels/:reelId/video')
  async video(
    @Param('reelId', new ParseUUIDPipe({ exceptionFactory: notFound }))
    reelId: string,
    @Res() res: Response,
  ) {
    sendStoreMedia(res, await this.reels.publicFile(reelId, 'video'), 'public');
  }

  @Get('store-media/reels/:reelId/poster')
  async poster(
    @Param('reelId', new ParseUUIDPipe({ exceptionFactory: notFound }))
    reelId: string,
    @Res() res: Response,
  ) {
    sendStoreMedia(
      res,
      await this.reels.publicFile(reelId, 'poster'),
      'public',
    );
  }
}
