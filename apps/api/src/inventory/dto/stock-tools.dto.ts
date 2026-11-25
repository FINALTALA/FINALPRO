import {
  Equals,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { MAX_SCAN_QUANTITY } from '../stock-count.service';

// «أدوات وتقارير المخزون» (2026-11-26): the log / export / loss-report filters
// and the full count's bodies. Anything else is dropped by the global
// whitelist pipe.
export class StockLogQueryDto {
  /** a Palestine calendar day */
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'from must be YYYY-MM-DD' })
  from?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'to must be YYYY-MM-DD' })
  to?: string;

  /** one or more reasons, comma separated */
  @IsOptional()
  @Matches(/^[A-Z_]+(,[A-Z_]+){0,12}$/, {
    message: 'reason must be reason codes',
  })
  reason?: string;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  q?: string;

  @IsOptional()
  @Matches(/^\d{1,7}$/, { message: 'cursor must come from a previous page' })
  cursor?: string;

  @IsOptional()
  @Matches(/^\d{1,3}$/, { message: 'limit must be a number' })
  limit?: string;

  /** the owner's all-branches routes only: one branch of the store */
  @IsOptional()
  @Matches(/^[0-9a-fA-F-]{36}$/, { message: 'branch must be an id' })
  branch?: string;

  /** the CSV's words */
  @IsOptional()
  @IsIn(['ar', 'en'])
  lang?: 'ar' | 'en';
}

export class StartCountDto {
  /** a taxonomy category of the store's products (null: the whole branch) */
  @IsOptional()
  @IsString()
  @MaxLength(60)
  category_code?: string | null;
}

export class CountScanDto {
  /** what the scanner typed (a product barcode, or a colour-size code) */
  @IsOptional()
  @IsString()
  @MaxLength(64)
  code?: string;

  /** the colour x size chosen after a product barcode with several */
  @IsOptional()
  @Matches(/^[0-9a-fA-F-]{36}$/, { message: 'offer_variant_id must be an id' })
  offer_variant_id?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(MAX_SCAN_QUANTITY)
  quantity?: number;
}

export class SetCountDto {
  @IsInt()
  @Min(0)
  @Max(100000)
  counted!: number;
}

export class CommitCountDto {
  /** the explicit «اكتمل الجرد» - nothing is committed without it */
  @IsBoolean()
  @Equals(true, { message: 'confirm_complete must be true' })
  confirm_complete!: boolean;
}

export class CancelCountDto {
  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;
}
