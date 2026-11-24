import { IsString, MaxLength } from 'class-validator';

// 2026-11-25: «تسجيل سبب التأخير» - the text is checked again by
// BranchOrderDelayService after trimming (10-500 characters, with its own
// error codes); this only refuses a missing / non-text / absurdly long body.
export class RecordDelayReasonDto {
  @IsString()
  @MaxLength(2000)
  reason!: string;
}
