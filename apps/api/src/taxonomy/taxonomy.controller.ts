import { Controller, Get } from '@nestjs/common';
import {
  AUDIENCES,
  SEASONS,
  TAXONOMY_VERSION,
  TaxonomyService,
} from './taxonomy.service';
import { isSizeGuideCategory } from '../size-guides/size-guide-rules';

// Sprint 27: the fixed product taxonomy, public and unauthenticated - the
// single source every screen (owner forms, customer filters) reads, so
// no list is ever duplicated in the frontend.
@Controller('taxonomy')
export class TaxonomyController {
  constructor(private readonly taxonomy: TaxonomyService) {}

  @Get()
  async get() {
    const t = await this.taxonomy.get();
    return {
      version: TAXONOMY_VERSION,
      audiences: AUDIENCES.map((a, n) => ({
        code: a.code,
        name_ar: a.nameAr,
        name_en: a.nameEn,
        sort_order: n + 1,
      })),
      seasons: SEASONS.map((s, n) => ({
        code: s.code,
        name_ar: s.nameAr,
        name_en: s.nameEn,
        sort_order: n + 1,
      })),
      categories: t.categories.map((c) => ({
        code: c.code,
        name_ar: c.nameAr,
        name_en: c.nameEn,
        sort_order: c.sortOrder,
        audiences: c.audiences,
        // PD-4: whether a size guide can describe this category (false
        // for accessories) - the size-guide editor reads it from here.
        size_guide: isSizeGuideCategory(c.code),
      })),
      colors: t.colors.map((c) => ({
        code: c.code,
        name_ar: c.nameAr,
        name_en: c.nameEn,
        hex: c.hex,
        sort_order: c.sortOrder,
      })),
      sizes: t.sizes.map((s) => ({
        code: s.code,
        label: s.label,
        group: s.group,
        sort_order: s.sortOrder,
        // Phase 2: the kids age group of an age size (null for adult sizes)
        age_group: s.ageGroup,
      })),
      // Phase 2: the unified product taxonomy - one tree for every audience,
      // bilingual labels, stable codes (never a label as an identifier).
      groups: t.productGroups.map((g) => ({
        code: g.code,
        name_ar: g.nameAr,
        name_en: g.nameEn,
        sort_order: g.sortOrder,
      })),
      product_categories: t.productCategories.map((c) => ({
        code: c.code,
        group: c.groupCode,
        name_ar: c.nameAr,
        name_en: c.nameEn,
        sort_order: c.sortOrder,
      })),
      product_types: t.productTypes.map((p) => ({
        code: p.code,
        category: p.categoryCode,
        group: p.groupCode,
        name_ar: p.nameAr,
        name_en: p.nameEn,
        sort_order: p.sortOrder,
        aliases: p.aliases,
        // audience -> the legacy category the product is stored under
        audiences: Object.fromEntries(p.legacyByAudience),
        kids_genders: p.kidsGenders,
        // Phase 3: which size systems the type takes
        size_kind: p.sizeKind,
        allows_one_size: p.allowsOneSize,
      })),
      // legacy category -> the one type it is (products saved before Phase 2)
      legacy_types: Object.fromEntries(
        [...t.legacyType].map(([legacy, v]) => [
          legacy,
          { type: v.typeCode, kids_gender: v.kidsGender },
        ]),
      ),
      kids_genders: t.kidsGenders.map((g) => ({
        code: g.code,
        name_ar: g.nameAr,
        name_en: g.nameEn,
        sort_order: g.sortOrder,
      })),
      age_groups: t.ageGroups.map((a) => ({
        code: a.code,
        name_ar: a.nameAr,
        name_en: a.nameEn,
        sort_order: a.sortOrder,
        sizes: a.sizes,
      })),
    };
  }
}
