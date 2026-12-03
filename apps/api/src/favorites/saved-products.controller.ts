import {
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Put,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { CurrentUser } from '../auth/current-user.decorator';
import {
  AuthenticatedUser,
  SessionAuthGuard,
} from '../auth/session-auth.guard';
import { SavedProductsService } from './saved-products.service';

/**
 * «الحفظ وأحببته» (2026-11-30): the signed-in shopper's own saved products.
 * Shopping routes (SessionAuthGuard alone, the Sprint 24 favourites rule):
 * every read and write is scoped to the session user - no store owner,
 * employee or other shopper can read anyone's saves.
 */
@Controller('customers/me/saved-products')
@UseGuards(SessionAuthGuard)
export class SavedProductsController {
  constructor(private readonly saves: SavedProductsService) {}

  @Get()
  list(@CurrentUser() user: AuthenticatedUser) {
    return this.saves.list(user.id);
  }

  /** The product page's 🔖 state. */
  @Get('offers/:offerId')
  state(
    @CurrentUser() user: AuthenticatedUser,
    @Param('offerId', ParseUUIDPipe) offerId: string,
  ) {
    return this.saves.isOfferSaved(user.id, offerId);
  }

  @Put('offers/:offerId')
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  save(
    @CurrentUser() user: AuthenticatedUser,
    @Param('offerId', ParseUUIDPipe) offerId: string,
  ) {
    return this.saves.saveOffer(user.id, offerId);
  }

  @Delete('offers/:offerId')
  @HttpCode(200)
  unsaveOffer(
    @CurrentUser() user: AuthenticatedUser,
    @Param('offerId', ParseUUIDPipe) offerId: string,
  ) {
    return this.saves.unsaveOffer(user.id, offerId);
  }

  /** From «المحفوظات»: remove one saved product by its save id. */
  @Delete(':saveId')
  @HttpCode(200)
  unsave(
    @CurrentUser() user: AuthenticatedUser,
    @Param('saveId', ParseUUIDPipe) saveId: string,
  ) {
    return this.saves.unsave(user.id, saveId);
  }
}
