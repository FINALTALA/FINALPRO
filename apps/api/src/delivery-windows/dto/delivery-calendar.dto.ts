import { Transform } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import { ISO_DATE } from './delivery-window-actions.dto';

const TIME_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;
const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

/** «التوصيل v2»: the calendar range (week / month views). */
export class DeliveryCalendarQueryDto {
  @IsOptional()
  @Matches(ISO_DATE, { message: 'from must be YYYY-MM-DD' })
  from?: string;

  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? Number(value) : value,
  )
  @IsInt()
  @Min(1)
  @Max(42)
  days?: number;
}

/** The orders a window / a date holds (shown before stopping / closing / lowering). */
export class SlotOrdersQueryDto {
  @IsOptional()
  @Matches(ISO_DATE, { message: 'date must be YYYY-MM-DD' })
  date?: string;

  @IsOptional()
  @IsString()
  window_id?: string;
}

/** Start the date-based calendar (optionally copying the weekly template). */
export class StartDatedCalendarDto {
  @IsInt()
  @Min(0)
  @Max(8)
  copy_weeks!: number;

  @Transform(trim)
  @IsString()
  @MinLength(3)
  @MaxLength(300)
  reason!: string;
}

/** A window of ONE date. */
export class CreateDatedWindowDto {
  @Matches(ISO_DATE, { message: 'date must be YYYY-MM-DD' })
  date!: string;

  @Matches(TIME_PATTERN, { message: 'start_time must be in HH:MM (24h) form' })
  start_time!: string;

  @Matches(TIME_PATTERN, { message: 'end_time must be in HH:MM (24h) form' })
  end_time!: string;

  @IsInt()
  @Min(1)
  @Max(500)
  capacity!: number;
}

/** Edit a dated window (its date never changes: delete / add instead). */
export class UpdateDatedWindowDto {
  @Matches(TIME_PATTERN, { message: 'start_time must be in HH:MM (24h) form' })
  start_time!: string;

  @Matches(TIME_PATTERN, { message: 'end_time must be in HH:MM (24h) form' })
  end_time!: string;

  @IsInt()
  @Min(1)
  @Max(500)
  capacity!: number;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(3)
  @MaxLength(300)
  reason?: string;
}

/** The capacity of one window on one date (weekly or dated). */
export class DateCapacityDto {
  @Matches(ISO_DATE, { message: 'date must be YYYY-MM-DD' })
  date!: string;

  @IsInt()
  @Min(1)
  @Max(500)
  capacity!: number;

  @Transform(trim)
  @IsString()
  @MinLength(3)
  @MaxLength(300)
  reason!: string;
}

export const COPY_SOURCES = ['template', 'day', 'week'] as const;
export type CopySource = (typeof COPY_SOURCES)[number];

/**
 * Copy shortcut: the weekly template into one or more weeks, a day into a
 * date, or a week into another week. Only creates dated windows - never
 * changes an existing window or order.
 */
export class CopyCalendarDto {
  @IsIn(COPY_SOURCES as unknown as string[])
  source!: CopySource;

  /** day / week: the source date (a week = the 7 days from it) */
  @IsOptional()
  @Matches(ISO_DATE, { message: 'from must be YYYY-MM-DD' })
  from?: string;

  /** the first target date (a week = the 7 days from it) */
  @Matches(ISO_DATE, { message: 'to must be YYYY-MM-DD' })
  to!: string;

  /** template / week: how many consecutive weeks (1-8) */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(8)
  weeks?: number;
}
