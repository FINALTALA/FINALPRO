import {
  Controller,
  Get,
  NotFoundException,
  Param,
  Res,
  UseGuards,
} from '@nestjs/common';
import { Response } from 'express';
import { CurrentUser } from '../../auth/current-user.decorator';
import {
  AuthenticatedUser,
  SessionAuthGuard,
} from '../../auth/session-auth.guard';
import { TryOnMediaService } from './try-on-media.service';

/**
 * «الوسائط الخاصة المؤقتة لتجربة الملابس» V2 - the one internal read
 * route, kept for review and for V3. No screen calls it yet.
 *
 * A shopping route (SessionAuthGuard alone, the same rule as the V1
 * availability read): a visitor gets 401, a store or platform workspace
 * tab 403 SHOPPING_REQUIRED. The link alone is never enough - it verifies
 * only against the id of the session presenting it, which must be the
 * file's owner. Every other failure is the same 404, so the route says
 * nothing about whether a file exists or whose it is.
 *
 * Never cached or sniffed: Cache-Control no-store is set before anything
 * else, on errors too.
 */
@Controller('try-on/media')
@UseGuards(SessionAuthGuard)
export class TryOnMediaController {
  constructor(private readonly media: TryOnMediaService) {}

  @Get(':token')
  async view(
    @Param('token') token: string,
    @CurrentUser() user: AuthenticatedUser,
    @Res() res: Response,
  ): Promise<void> {
    res.setHeader('Cache-Control', 'no-store, private');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-site');
    const file = await this.media.readWithLink(user.id, token);
    if (!file) {
      throw new NotFoundException({
        code: 'TRY_ON_MEDIA_NOT_FOUND',
        message: 'Not found',
      });
    }
    res.setHeader('Content-Type', file.mime);
    res.setHeader('Content-Length', String(file.data.length));
    res.setHeader('Content-Disposition', 'inline');
    res.status(200).end(file.data);
  }
}
