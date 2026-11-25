import { IsInt, IsString, Max, MaxLength, Min } from 'class-validator';

// «سلامة المخزون» (2026-11-25): «تصحيح إدخال خاطئ» - how many pieces of the
// original manual line were entered by mistake, and why. The direction is
// always the opposite of the original line (the server's, never the
// screen's); the original line is never edited or deleted.
export class CorrectStockMovementDto {
  @IsInt()
  @Min(1)
  @Max(100000)
  quantity!: number;

  /** Mandatory: 10-500 characters after trimming (checked by the server). */
  @IsString()
  @MaxLength(500)
  reason_note!: string;
}
