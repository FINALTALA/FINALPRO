import { Type } from 'class-transformer';
import {
  IsIn,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  Min,
} from 'class-validator';
import {
  MAX_NOTE,
  OWNER_DECISIONS,
  OWNER_REASON_CODES,
} from '../return-cycle.rules';

/**
 * «دورة الإرجاعات V1»: the owner's decision on damaged / used pieces. The
 * service checks the reason fits the decision, the note for «سبب آخر» and
 * the partial amount (more than 0, less than the damaged pieces' value).
 */
export class OwnerReturnDecisionDto {
  @IsIn(OWNER_DECISIONS)
  decision!: (typeof OWNER_DECISIONS)[number];

  @IsIn(OWNER_REASON_CODES)
  reason_code!: (typeof OWNER_REASON_CODES)[number];

  @IsOptional()
  @IsString()
  @MaxLength(MAX_NOTE)
  note?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  amount?: number;
}

/** The documented hand-back of a refused piece: the customer shows her return code again. */
export class HandBackPiecesDto {
  @IsString()
  @Matches(/^\d{6}$/, { message: 'code must be 6 digits' })
  code!: string;

  @IsOptional()
  @IsString()
  @MaxLength(MAX_NOTE)
  note?: string;
}

/** «تم تسليمه نقداً» / «تم تنفيذ الاسترداد». */
export class RefundPaidDto {
  @IsOptional()
  @IsString()
  @MaxLength(MAX_NOTE)
  note?: string;
}
