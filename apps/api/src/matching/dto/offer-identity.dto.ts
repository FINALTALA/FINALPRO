import { Type } from 'class-transformer';
import {
  IsArray,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

/** Phase 5: a store ends its own offer's (or one variant's) link. */
export class OwnerIdentityUnlinkDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;

  /** The identityRevision the caller saw (compare-and-set). */
  @IsOptional()
  @IsInt()
  @Min(0)
  expected_revision?: number;
}

export class VariantLinkDto {
  @IsUUID()
  offer_variant_id!: string;

  @IsUUID()
  canonical_variant_id!: string;
}

/** Phase 5: the platform admin links or corrects an offer. */
export class AdminIdentityLinkDto {
  @IsUUID()
  canonical_product_id!: string;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => VariantLinkDto)
  variant_links?: VariantLinkDto[];

  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason!: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  expected_revision?: number;
}

export class AdminIdentityUnlinkDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason!: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  expected_revision?: number;
}

export class AdminIdentityRevertDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason!: string;
}
