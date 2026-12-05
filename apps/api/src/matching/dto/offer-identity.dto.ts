import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Min,
  MinLength,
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

  /** Batch 2: the admin links only after inspecting the evidence - what
   * was checked (recorded as ADMIN_INSPECTION evidence). */
  @IsString()
  @MinLength(10)
  @MaxLength(2000)
  inspection_note!: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @IsString({ each: true })
  @MaxLength(500, { each: true })
  inspection_attachments?: string[];

  /** Evidence against the link the admin found wrong (each invalidated,
   * with the inspection note as the reason). */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsUUID('all', { each: true })
  invalidate_evidence_ids?: string[];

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

/** Batch 2: the admin approves a waiting identity request. */
export class IdentityRequestApproveDto {
  @IsString()
  @MinLength(10)
  @MaxLength(2000)
  inspection_note!: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @IsString({ each: true })
  @MaxLength(500, { each: true })
  inspection_attachments?: string[];

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsUUID('all', { each: true })
  invalidate_evidence_ids?: string[];

  /** The exact links the admin inspected (default: the request's own). */
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => VariantLinkDto)
  variant_links?: VariantLinkDto[];
}

export class IdentityRequestRejectDto {
  @IsString()
  @MinLength(5)
  @MaxLength(2000)
  note!: string;
}

/** Batch 2: the admin disputes a link (PRODUCT: the whole model link;
 * VARIANT: one exact link). */
export class IdentityDisputeDto {
  @IsIn(['PRODUCT', 'VARIANT'])
  scope!: 'PRODUCT' | 'VARIANT';

  @IsOptional()
  @IsUUID()
  offer_variant_id?: string;

  @IsString()
  @MinLength(5)
  @MaxLength(2000)
  reason!: string;
}
