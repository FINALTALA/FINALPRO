import { Controller, Get, Query, Req } from '@nestjs/common';
import { Request } from 'express';
import { optionalSessionUserId } from '../auth/optional-session';
import { SessionService } from '../auth/session.service';
import { PrismaService } from '../prisma/prisma.service';
import { DiscoveryReelsService } from './discovery-reels.service';

/**
 * «ريلز المتجر» in the home discovery section (2026-11-26): public, read
 * only. The session is read only for `following=1` (the stores she follows);
 * nothing about the viewer is stored.
 */
@Controller('discovery')
export class DiscoveryReelsController {
  constructor(
    private readonly reels: DiscoveryReelsService,
    private readonly sessions: SessionService,
    private readonly prisma: PrismaService,
  ) {}

  @Get('reels')
  async list(
    @Req() req: Request,
    @Query('audience') audience?: string,
    @Query('category') category?: string,
    @Query('filter') filter?: string,
    @Query('following') following?: string,
  ) {
    const wantsFollowing = following === '1' || following === 'true';
    const userId = wantsFollowing
      ? await optionalSessionUserId(this.sessions, this.prisma, req)
      : null;
    return this.reels.list({
      audience,
      category,
      filter,
      following: wantsFollowing,
      userId,
    });
  }
}
