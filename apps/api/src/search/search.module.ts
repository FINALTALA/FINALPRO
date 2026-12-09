import { Module } from '@nestjs/common';
import { DiscoveryModule } from '../discovery/discovery.module';
import { TaxonomyModule } from '../taxonomy/taxonomy.module';
import { SearchIndexService } from './search-index.service';
import { SearchController } from './search.controller';
import { SearchService } from './search.service';

/** «تجربة البحث النصي وشاشة البحث الكبيرة» - the shopper's public search. */
@Module({
  imports: [DiscoveryModule, TaxonomyModule],
  controllers: [SearchController],
  providers: [SearchIndexService, SearchService],
  exports: [SearchIndexService],
})
export class SearchModule {}
