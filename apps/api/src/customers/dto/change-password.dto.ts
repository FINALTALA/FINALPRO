import { IsString, MaxLength, MinLength } from 'class-validator';

/**
 * «أمان حساب المتسوقة» (2026-12-04): changing the password from inside the
 * account - the current one proves it is her, the new one follows the same
 * rule as registration (at least 8 characters).
 */
export class ChangePasswordDto {
  @IsString()
  @MaxLength(200)
  current_password!: string;

  @IsString()
  @MinLength(8, { message: 'password must be at least 8 characters' })
  @MaxLength(200)
  new_password!: string;
}
