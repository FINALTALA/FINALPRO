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
import { ReelSavesService } from './reel-saves.service';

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
    private readonly reelSaves: ReelSavesService,
  ) {}

  /** Her own reactions - and («الحفظ وأحببته») which of these reels she saved. */
  @Get('content-reactions')
  async mine(
    @CurrentUser() user: AuthenticatedUser,
    @Query('reels') reels: string | undefined,
    @Query('stories') stories: string | undefined,
  ) {
    const reelIds = ids(reels);
    return {
      ...(await this.reactions.mine(user.id, reelIds, ids(stories))),
      saved_reels: await this.reelSaves.savedAmong(user.id, reelIds),
    };
  }

  /** «الحفظ وأحببته»: 🔖 save a public reel to watch again (private to her). */
  @Put('reels/:reelId/save')
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  saveReel(
    @CurrentUser() user: AuthenticatedUser,
    @Param('reelId', ParseUUIDPipe) reelId: string,
  ) {
    return this.reelSaves.save(user.id, reelId);
  }

  @Delete('reels/:reelId/save')
  @HttpCode(200)
  unsaveReel(
    @CurrentUser() user: AuthenticatedUser,
    @Param('reelId', ParseUUIDPipe) reelId: string,
  ) {
    return this.reelSaves.unsave(user.id, reelId);
  }

  /** «الريلز المحفوظة»: her saved reels that are public now. */
  @Get('saved-reels')
  savedReels(@CurrentUser() user: AuthenticatedUser) {
    return this.reelSaves.list(user.id);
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
