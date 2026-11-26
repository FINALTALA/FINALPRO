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
import { viewerKey } from './reels.service';
import { StoriesService } from './stories.service';

const notFound = () =>
  new NotFoundException({
    code: 'STORY_NOT_FOUND',
    message: 'Story not found',
  });

/**
 * «قصص المتجر» (2026-11-26) - for anyone: the store's active stories, their
 * files (only while active - an expired / removed story is 404 at once) and
 * the view count (an image when opened, a video after 2 s; no name kept).
 */
@Controller()
export class StoriesPublicController {
  constructor(
    private readonly stories: StoriesService,
    private readonly sessions: SessionService,
    private readonly prisma: PrismaService,
  ) {}

  @Get('storefronts/:slug/stories')
  list(@Param('slug') slug: string) {
    return this.stories.publicList(slug);
  }

  @Post('storefronts/:slug/stories/:storyId/views')
  @HttpCode(200)
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  async view(
    @Param('storyId', new ParseUUIDPipe({ exceptionFactory: notFound }))
    storyId: string,
    @Req() req: Request,
  ) {
    const userId = await optionalSessionUserId(this.sessions, this.prisma, req);
    return this.stories.recordView(
      storyId,
      viewerKey(userId, req.ip ?? '', req.header('user-agent') ?? ''),
    );
  }

  @Get('store-media/stories/:storyId/file')
  async file(
    @Param('storyId', new ParseUUIDPipe({ exceptionFactory: notFound }))
    storyId: string,
    @Res() res: Response,
  ) {
    sendStoreMedia(
      res,
      await this.stories.publicFile(storyId, 'file'),
      'public',
    );
  }

  @Get('store-media/stories/:storyId/poster')
  async poster(
    @Param('storyId', new ParseUUIDPipe({ exceptionFactory: notFound }))
    storyId: string,
    @Res() res: Response,
  ) {
    sendStoreMedia(
      res,
      await this.stories.publicFile(storyId, 'poster'),
      'public',
    );
  }
}
