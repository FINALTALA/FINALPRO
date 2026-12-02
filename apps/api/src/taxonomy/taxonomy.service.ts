import { BadRequestException, Injectable } from '@nestjs/common';
import {
  KidsAgeGroup,
  KidsGender,
  ProductAudience,
  SizeGroup,
} from '../../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';

// Sprint 27 (product taxonomy). The reference rows are seeded by the
// sprint27_product_taxonomy migration and only ever change through a new
// migration, so one read per process is enough - every rule below is
// checked against this snapshot, never against client-sent labels.

export const TAXONOMY_VERSION = 1;

export const AUDIENCES: {
  code: ProductAudience;
  nameAr: string;
  nameEn: string;
}[] = [
  { code: 'WOMEN', nameAr: 'نساء', nameEn: 'Women' },
  { code: 'MEN', nameAr: 'رجال', nameEn: 'Men' },
  { code: 'KIDS', nameAr: 'أطفال', nameEn: 'Kids' },
];

// SPRING added by the product_taxonomy_spring_gray migration.
export const SEASONS = [
  { code: 'SUMMER', nameAr: 'الصيف', nameEn: 'Summer' },
  { code: 'WINTER', nameAr: 'الشتاء', nameEn: 'Winter' },
  { code: 'FALL', nameAr: 'الخريف', nameEn: 'Fall' },
  { code: 'SPRING', nameAr: 'الربيع', nameEn: 'Spring' },
] as const;

export interface TaxonomySnapshot {
  categories: {
    code: string;
    nameAr: string;
    nameEn: string;
    sortOrder: number;
    audiences: ProductAudience[];
  }[];
  colors: {
    code: string;
    nameAr: string;
    nameEn: string;
    hex: string | null;
    sortOrder: number;
  }[];
  sizes: {
    code: string;
    label: string;
    group: SizeGroup;
    sortOrder: number;
    ageGroup: KidsAgeGroup | null;
  }[];
  categoryAudiences: Map<string, Set<ProductAudience>>;
  colorByCode: Map<string, { nameAr: string }>;
  sizeByCode: Map<string, { label: string; group: SizeGroup }>;
  /** Phase 2: the unified product taxonomy (group -> category -> type). */
  productGroups: TaxonomyLabel[];
  productCategories: (TaxonomyLabel & { groupCode: string })[];
  productTypes: ProductTypeNode[];
  typeByCode: Map<string, ProductTypeNode>;
  /** Any node code (group, category or type) -> the type codes under it. */
  typesOfNode: Map<string, Set<string>>;
  /** Legacy category -> the one type it unambiguously is (+ implied kids gender). */
  legacyType: Map<string, { typeCode: string; kidsGender: KidsGender | null }>;
  kidsGenders: (TaxonomyLabel & { code: KidsGender })[];
  ageGroups: (TaxonomyLabel & { code: KidsAgeGroup; sizes: string[] })[];
}

export interface TaxonomyLabel {
  code: string;
  nameAr: string;
  nameEn: string;
  sortOrder: number;
}

export interface ProductTypeNode extends TaxonomyLabel {
  categoryCode: string;
  groupCode: string;
  aliases: string[];
  kidsGenders: KidsGender[];
  /** Phase 3: footwear takes EU shoe sizes; apparel the clothing systems */
  sizeKind: 'APPAREL' | 'FOOTWEAR';
  /** Phase 3: may also be sold in one size (slippers) */
  allowsOneSize: boolean;
  /** audience -> the legacy category such a product is stored under */
  legacyByAudience: Map<ProductAudience, string>;
}

function bad(
  code: string,
  message: string,
  details: unknown[] = [],
): BadRequestException {
  return new BadRequestException({ code, message, details });
}

@Injectable()
export class TaxonomyService {
  private snapshot: Promise<TaxonomySnapshot> | null = null;

  constructor(private readonly prisma: PrismaService) {}

  get(): Promise<TaxonomySnapshot> {
    if (!this.snapshot) {
      this.snapshot = this.load().catch((err) => {
        this.snapshot = null; // never cache a failed read
        throw err;
      });
    }
    return this.snapshot;
  }

  private async load(): Promise<TaxonomySnapshot> {
    const [
      categories,
      colors,
      sizes,
      groups,
      productCategories,
      types,
      legacy,
      genders,
      ages,
    ] = await Promise.all([
      this.prisma.taxonomyCategory.findMany({
        orderBy: { sortOrder: 'asc' },
        include: { audiences: { select: { audience: true } } },
      }),
      this.prisma.taxonomyColor.findMany({ orderBy: { sortOrder: 'asc' } }),
      this.prisma.taxonomySize.findMany({ orderBy: { sortOrder: 'asc' } }),
      this.prisma.productGroup.findMany({ orderBy: { sortOrder: 'asc' } }),
      this.prisma.productCategory.findMany({ orderBy: { sortOrder: 'asc' } }),
      this.prisma.taxonomyProductType.findMany({
        orderBy: { sortOrder: 'asc' },
        include: { audiences: true },
      }),
      this.prisma.legacyCategoryType.findMany(),
      this.prisma.kidsGenderLabel.findMany({ orderBy: { sortOrder: 'asc' } }),
      this.prisma.kidsAgeGroupLabel.findMany({ orderBy: { sortOrder: 'asc' } }),
    ]);
    const groupOfCategory = new Map(
      productCategories.map((c) => [c.code, c.groupCode]),
    );
    const productTypes: ProductTypeNode[] = types.map((t) => ({
      code: t.code,
      nameAr: t.nameAr,
      nameEn: t.nameEn,
      sortOrder: t.sortOrder,
      categoryCode: t.categoryCode,
      groupCode: groupOfCategory.get(t.categoryCode)!,
      aliases: t.aliases,
      kidsGenders: t.kidsGenders,
      sizeKind: t.sizeKind,
      allowsOneSize: t.allowsOneSize,
      legacyByAudience: new Map(
        t.audiences.map((a) => [a.audience, a.legacyCategoryCode]),
      ),
    }));
    const typesOfNode = new Map<string, Set<string>>();
    for (const t of productTypes) {
      for (const node of [t.code, t.categoryCode, t.groupCode]) {
        const set = typesOfNode.get(node) ?? new Set<string>();
        set.add(t.code);
        typesOfNode.set(node, set);
      }
    }
    const audienceOrder = AUDIENCES.map((a) => a.code);
    const mapped = categories.map((c) => ({
      code: c.code,
      nameAr: c.nameAr,
      nameEn: c.nameEn,
      sortOrder: c.sortOrder,
      audiences: c.audiences
        .map((a) => a.audience)
        .sort((x, y) => audienceOrder.indexOf(x) - audienceOrder.indexOf(y)),
    }));
    return {
      categories: mapped,
      colors,
      sizes,
      categoryAudiences: new Map(
        mapped.map((c) => [c.code, new Set(c.audiences)]),
      ),
      colorByCode: new Map(colors.map((c) => [c.code, { nameAr: c.nameAr }])),
      sizeByCode: new Map(
        sizes.map((s) => [s.code, { label: s.label, group: s.group }]),
      ),
      productGroups: groups,
      productCategories,
      productTypes,
      typeByCode: new Map(productTypes.map((t) => [t.code, t])),
      typesOfNode,
      legacyType: new Map(
        legacy.map((l) => [
          l.legacyCategoryCode,
          { typeCode: l.typeCode, kidsGender: l.kidsGender },
        ]),
      ),
      kidsGenders: genders,
      ageGroups: ages.map((a) => ({
        ...a,
        sizes: sizes.filter((s) => s.ageGroup === a.code).map((s) => s.code),
      })),
    };
  }

  /**
   * Phase 2: a product type for an audience (+ the kids gender) -> the
   * legacy category the product is stored under and the gender it keeps.
   * Refused with a named code: an unknown type, a type not sold for that
   * audience, a KIDS product without a gender (a type with ONE possible
   * gender takes it by itself) or with a gender the type does not have.
   */
  async resolveProductType(input: {
    type: string;
    audience: ProductAudience;
    kidsGender: KidsGender | null | undefined;
  }): Promise<{ category: string; kidsGender: KidsGender | null }> {
    const t = await this.get();
    const node = t.typeByCode.get(input.type);
    if (!node) {
      throw bad('UNKNOWN_PRODUCT_TYPE', `Unknown product type: ${input.type}`, [
        input.type,
      ]);
    }
    const category = node.legacyByAudience.get(input.audience);
    if (!category) {
      throw bad(
        'PRODUCT_TYPE_NOT_IN_AUDIENCE',
        `Product type ${input.type} is not sold for ${input.audience}`,
        [input.type],
      );
    }
    if (input.audience !== 'KIDS') return { category, kidsGender: null };
    const gender =
      input.kidsGender ??
      (node.kidsGenders.length === 1 ? node.kidsGenders[0] : null);
    if (!gender) {
      throw bad(
        'KIDS_GENDER_REQUIRED',
        'Choose girls, boys or unisex for a kids product',
      );
    }
    if (!node.kidsGenders.includes(gender)) {
      throw bad(
        'KIDS_GENDER_NOT_ALLOWED',
        `Product type ${input.type} is not made for ${gender}`,
        [gender],
      );
    }
    return { category, kidsGender: gender };
  }

  /** Phase 2: the type a legacy-only product is read as (null: no unambiguous one). */
  /** Phase 3: a product type by its code (null: unknown). */
  async productTypeNode(
    code: string | null | undefined,
  ): Promise<ProductTypeNode | null> {
    if (!code) return null;
    return (await this.get()).typeByCode.get(code) ?? null;
  }

  async typeOfLegacy(
    categoryCode: string | null | undefined,
  ): Promise<{ typeCode: string; kidsGender: KidsGender | null } | null> {
    if (!categoryCode) return null;
    return (await this.get()).legacyType.get(categoryCode) ?? null;
  }

  /**
   * Audiences >= 1 and categories >= 1, every category belonging to at
   * least one chosen audience (a Unisex offer may use the union of its
   * audiences' categories). Duplicates are removed, order is kept.
   */
  async validateClassification(input: {
    audiences: ProductAudience[];
    categories: string[];
  }): Promise<{ audiences: ProductAudience[]; categories: string[] }> {
    const t = await this.get();
    const audiences = [...new Set(input.audiences)];
    const categories = [...new Set(input.categories)];
    if (audiences.length === 0) {
      throw bad(
        'AUDIENCE_REQUIRED',
        'Choose at least one of WOMEN, MEN or KIDS',
      );
    }
    if (categories.length === 0) {
      throw bad('CATEGORY_REQUIRED', 'Choose at least one category');
    }
    const unknown = categories.filter((c) => !t.categoryAudiences.has(c));
    if (unknown.length > 0) {
      throw bad(
        'UNKNOWN_CATEGORY',
        `Unknown category code(s): ${unknown.join(', ')}`,
        unknown,
      );
    }
    const chosen = new Set(audiences);
    const outside = categories.filter(
      (c) =>
        ![...(t.categoryAudiences.get(c) ?? [])].some((a) => chosen.has(a)),
    );
    if (outside.length > 0) {
      throw bad(
        'CATEGORY_NOT_IN_AUDIENCE',
        `Category ${outside.join(', ')} does not belong to the chosen audience(s) ${audiences.join(', ')}`,
        outside,
      );
    }
    return { audiences, categories };
  }

  /** One colour/size combination's codes against the offer's audiences. */
  async validateCombination(
    audiences: ProductAudience[],
    colorCode: string | null,
    sizeCode: string | null,
  ): Promise<void> {
    const t = await this.get();
    if (colorCode !== null && !t.colorByCode.has(colorCode)) {
      throw bad('UNKNOWN_COLOR', `Unknown colour code: ${colorCode}`, [
        colorCode,
      ]);
    }
    if (sizeCode !== null) {
      const size = t.sizeByCode.get(sizeCode);
      if (!size)
        throw bad('UNKNOWN_SIZE', `Unknown size code: ${sizeCode}`, [sizeCode]);
      if (size.group === 'KIDS_AGE' && !audiences.includes('KIDS')) {
        throw bad(
          'AGE_SIZE_REQUIRES_KIDS',
          `Age size ${sizeCode} is only allowed on a product whose audiences include KIDS`,
          [sizeCode],
        );
      }
    }
  }

  async isKidsAgeSize(sizeCode: string | null): Promise<boolean> {
    if (sizeCode === null) return false;
    return (await this.get()).sizeByCode.get(sizeCode)?.group === 'KIDS_AGE';
  }

  /**
   * The public browsing filters (?audience=&category=&season=&color=
   * &size=, each a comma list) - shared by the store page and
   * /discovery/all so an unknown code is refused the same way on both.
   */
  async parseFilterCodes(
    q: Record<string, string | undefined>,
  ): Promise<TaxonomyFilterCodes> {
    const t = await this.get();
    const check = (
      raw: string | undefined,
      known: Iterable<string>,
      code: string,
      what: string,
    ) => {
      const values = (raw ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const knownSet = new Set(known);
      const unknown = values.filter((v) => !knownSet.has(v));
      if (unknown.length) {
        throw bad(code, `Unknown ${what}: ${unknown.join(', ')}`, unknown);
      }
      return new Set(values);
    };
    // Phase 2: `type` takes taxonomy nodes; a legacy category code there
    // (a link from before Phase 2) is kept as that category's own filter
    const typeValues = (q.type ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const nodeValues = typeValues.filter(
      (v) => t.typesOfNode.has(v) || !t.categoryAudiences.has(v),
    );
    const legacyValues = typeValues.filter(
      (v) => !t.typesOfNode.has(v) && t.categoryAudiences.has(v),
    );
    const codes: TaxonomyFilterCodes = {
      audiences: check(
        q.audience,
        AUDIENCES.map((a) => a.code),
        'UNKNOWN_AUDIENCE',
        'audience',
      ),
      categories: check(
        q.category,
        t.categoryAudiences.keys(),
        'UNKNOWN_CATEGORY',
        'category',
      ),
      seasons: check(
        q.season,
        SEASONS.map((s) => s.code),
        'UNKNOWN_SEASON',
        'season',
      ),
      colors: check(q.color, t.colorByCode.keys(), 'UNKNOWN_COLOR', 'colour'),
      sizes: check(q.size, t.sizeByCode.keys(), 'UNKNOWN_SIZE', 'size'),
      ...this.productFilter(t, { ...q, type: nodeValues.join(',') }, check),
    };
    // a `type` value that is no node but a legacy category (a link from
    // before Phase 2) keeps filtering exactly as that category did
    if (legacyValues.length) {
      for (const c of legacyValues) codes.categories.add(c);
    }
    return codes;
  }

  /**
   * Phase 2 filters: `type` (any node - group, category or type - expanded
   * to its types), `kids_gender` and `age_group`, with what the offer
   * filter needs to apply them to products saved before Phase 2 too.
   */
  private productFilter(
    t: TaxonomySnapshot,
    q: Record<string, string | undefined>,
    check: (
      raw: string | undefined,
      known: Iterable<string>,
      code: string,
      what: string,
    ) => Set<string>,
  ): Omit<
    TaxonomyFilterCodes,
    'audiences' | 'categories' | 'seasons' | 'colors' | 'sizes'
  > {
    const nodes = check(q.type, t.typesOfNode.keys(), 'UNKNOWN_TYPE', 'type');
    const types = new Set(
      [...nodes].flatMap((n) => [...t.typesOfNode.get(n)!]),
    );
    const kidsGenders = check(
      q.kids_gender,
      t.kidsGenders.map((g) => g.code),
      'UNKNOWN_KIDS_GENDER',
      'kids gender',
    );
    const ageGroups = check(
      q.age_group,
      t.ageGroups.map((a) => a.code),
      'UNKNOWN_AGE_GROUP',
      'age group',
    );
    return {
      nodes,
      types,
      legacyOfTypes: new Set(
        [...t.legacyType]
          .filter(([, v]) => types.has(v.typeCode))
          .map(([legacy]) => legacy),
      ),
      kidsGenders,
      girlsLegacy: new Set(
        [...t.legacyType]
          .filter(([, v]) => v.kidsGender === 'GIRLS')
          .map(([legacy]) => legacy),
      ),
      ageGroups,
      ageSizes: new Set(
        t.ageGroups
          .filter((a) => ageGroups.has(a.code))
          .flatMap((a) => a.sizes),
      ),
    };
  }
}

export interface TaxonomyFilterCodes {
  audiences: Set<string>;
  categories: Set<string>;
  seasons: Set<string>;
  colors: Set<string>;
  sizes: Set<string>;
  /** Phase 2: the node codes asked for (group / category / type). */
  nodes?: Set<string>;
  /** Phase 2: every product type under those nodes. */
  types?: Set<string>;
  /** Legacy categories that ARE one of those types (products saved before Phase 2). */
  legacyOfTypes?: Set<string>;
  kidsGenders?: Set<string>;
  /** Legacy categories that imply girls (a legacy kids product without a gender). */
  girlsLegacy?: Set<string>;
  ageGroups?: Set<string>;
  /** The age sizes of the asked age groups. */
  ageSizes?: Set<string>;
}
