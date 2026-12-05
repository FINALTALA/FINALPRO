import { IsString, IsUUID, MaxLength, MinLength } from 'class-validator';

// :id in the route is the LOSER (the product being merged away);
// into_canonical_product_id is the admin-picked survivor.
export class MergeCanonicalProductDto {
  @IsUUID()
  into_canonical_product_id!: string;
}

/** Phase 5 batch 3: why a merge is being undone (kept in the audit log). */
export class RevertCanonicalProductMergeDto {
  @IsString()
  @MinLength(5)
  @MaxLength(2000)
  reason!: string;
}
