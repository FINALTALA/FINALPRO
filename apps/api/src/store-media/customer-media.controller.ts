import {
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
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { Request } from 'express';
import { CurrentUser } from '../auth/current-user.decorator';
import {
  AuthenticatedUser,
  SessionAuthGuard,
} from '../auth/session-auth.guard';
import { ContentReactionsService } from './content-reactions.service';
import { ContentReportsService } from './content-reports.service';
import { CreateContentReportDto, SetReactionDto } from './dto/content.dto';

const UUID = /^[0-9a-f-]{36}$/i;
const ids = (raw: string | undefined) =>
  (raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => UUID.test(s))
    .slice(0, 100);

/**
 * «ريلز المتجر» / «قصص المتجر» (2026-11-26): the signed-in shopper's own
 * reactions and reports. Shopping routes (SessionAuthGuard alone): a store
 * workspace tab is refused SHOPPING_REQUIRED, a visitor 401 - she only
 * watches.
 */
@Controller('customers/me')
@UseGuards(SessionAuthGuard)
export class CustomerMediaController {
  constructor(
    private readonly reactions: ContentReactionsService,
    private readonly reports: ContentReportsService,
  ) {}

  @Get('content-reactions')
  mine(
    @CurrentUser() user: AuthenticatedUser,
    @Query('reels') reels: string | undefined,
    @Query('stories') stories: string | undefined,
  ) {
    return this.reactions.mine(user.id, ids(reels), ids(stories));
  }

  @Put('reels/:reelId/reaction')
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  setReel(
    @CurrentUser() user: AuthenticatedUser,
    @Param('reelId', ParseUUIDPipe) reelId: string,
    @Body() dto: SetReactionDto,
  ) {
    return this.reactions.set(user.id, 'reel', reelId, dto.emoji);
  }

  @Delete('reels/:reelId/reaction')
  @HttpCode(200)
  clearReel(
    @CurrentUser() user: AuthenticatedUser,
    @Param('reelId', ParseUUIDPipe) reelId: string,
  ) {
    return this.reactions.clear(user.id, 'reel', reelId);
  }

  @Put('stories/:storyId/reaction')
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  setStory(
    @CurrentUser() user: AuthenticatedUser,
    @Param('storyId', ParseUUIDPipe) storyId: string,
    @Body() dto: SetReactionDto,
  ) {
    return this.reactions.set(user.id, 'story', storyId, dto.emoji);
  }

  @Delete('stories/:storyId/reaction')
  @HttpCode(200)
  clearStory(
    @CurrentUser() user: AuthenticatedUser,
    @Param('storyId', ParseUUIDPipe) storyId: string,
  ) {
    return this.reactions.clear(user.id, 'story', storyId);
  }

  @Post('content-reports')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  report(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateContentReportDto,
    @Req() req: Request,
  ) {
    return this.reports.create(user.id, dto, req.correlationId);
  }
}
