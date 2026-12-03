import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { DiscoveryModule } from '../discovery/discovery.module';
import { FavoritesController } from './favorites.controller';
import { FavoritesService } from './favorites.service';
import { SavedProductsController } from './saved-products.controller';
import { SavedProductsService } from './saved-products.service';

@Module({
  // «الحفظ وأحببته»: ComparisonService (an older canonical favourite's card)
  imports: [AuthModule, DiscoveryModule],
  controllers: [FavoritesController, SavedProductsController],
  providers: [FavoritesService, SavedProductsService],
})
export class FavoritesModule {}
