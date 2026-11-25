import { Type } from 'class-transformer';
import {
  IsInt,
  IsNumberString,
  IsOptional,
  IsUUID,
  Max,
  Min,
} from 'class-validator';

// 2026-11-25: «سجل الإنجاز» (owner) - one branch (?branch=) or every branch.
export class OrderHistoryQueryDto {
  @IsOptional()
  @IsUUID('all')
  branch?: string;

  @IsOptional()
  @IsNumberString()
  cursor?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  limit?: number;
}
