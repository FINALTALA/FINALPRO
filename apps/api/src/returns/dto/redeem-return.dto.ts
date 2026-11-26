import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import {
  COUNTER_REFUSAL_REASONS,
  MAX_NOTE,
  UNIT_CONDITIONS,
} from '../return-cycle.rules';

/** «دورة الإرجاعات V1»: one inspected piece (the service checks the count and the damage note). */
export class ReturnUnitDto {
  @IsIn(UNIT_CONDITIONS)
  condition!: (typeof UNIT_CONDITIONS)[number];

  @IsOptional()
  @IsString()
  @MaxLength(MAX_NOTE)
  note?: string;
}

// Sprint 21 (PDR-031): no :branchId in this endpoint's own route -
// receiving_branch_id names the branch doing the receipt. Since «دورة
// الإرجاعات V1» it must be the return's own branch (the service checks).
export class RedeemReturnDto {
  @IsString()
  @Length(6, 6)
  code!: string;

  @IsString()
  receiving_branch_id!: string;

  /** Older clients: one condition for the whole line (see redeem()). */
  @IsOptional()
  @IsIn(['RESELLABLE', 'DAMAGED'])
  item_condition?: 'RESELLABLE' | 'DAMAGED';

  /** «دورة الإرجاعات V1»: one entry per piece, exactly the line's quantity. */
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => ReturnUnitDto)
  units?: ReturnUnitDto[];
}

/** IX-P2: POST vendors/:vendorId/returns/lookup - the preview before redeem. */
export class LookupReturnDto {
  @IsString()
  @Matches(/^\d{6}$/, { message: 'code must be 6 digits' })
  code!: string;

  @IsUUID()
  receiving_branch_id!: string;
}

/** «رفض عند الاستلام» (POST vendors/:vendorId/returns/refuse-at-counter) - nothing is taken. */
export class RefuseAtCounterDto {
  @IsString()
  @Matches(/^\d{6}$/, { message: 'code must be 6 digits' })
  code!: string;

  @IsUUID()
  receiving_branch_id!: string;

  @IsIn(COUNTER_REFUSAL_REASONS)
  reason_code!: (typeof COUNTER_REFUSAL_REASONS)[number];

  @IsOptional()
  @IsString()
  @MaxLength(MAX_NOTE)
  note?: string;
}
