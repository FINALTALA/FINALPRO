import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsEmail,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';

/** An address as typed: a real email shape, at most 254 characters. */
class EmailField {
  // surrounding spaces are a typing slip, not part of the address
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @MaxLength(254)
  @IsEmail({}, { message: 'email must be a valid email address' })
  email!: string;
}

export class EmailRegisterDto extends EmailField {
  // the same rule as the phone sign-up (RegisterDto)
  @IsString()
  @MinLength(8, { message: 'password must be at least 8 characters' })
  @MaxLength(128)
  password!: string;
}

export class EmailOnlyDto extends EmailField {}

export class EmailCodeDto extends EmailField {
  @IsString()
  @Matches(/^\s*\d{6}\s*$/, { message: 'code must be 6 digits' })
  code!: string;
}

/** The confirmation that creates an account also carries the current legal consent. */
export class EmailSignupVerifyDto extends EmailCodeDto {
  @IsOptional()
  @IsBoolean()
  accept_terms?: boolean;

  @IsOptional()
  @IsBoolean()
  accept_privacy?: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  terms_version?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  privacy_version?: string;
}

export class EmailLoginDto extends EmailField {
  @IsString()
  @MaxLength(128)
  password!: string;
}

export class EmailPasswordResetConfirmDto extends EmailCodeDto {
  @IsString()
  @MinLength(8, { message: 'new_password must be at least 8 characters' })
  @MaxLength(128)
  new_password!: string;
}

export class EmailSetRequestDto extends EmailField {
  @IsString()
  @MaxLength(128)
  current_password!: string;
}

export class EmailSetConfirmDto {
  @IsString()
  @Matches(/^\s*\d{6}\s*$/, { message: 'code must be 6 digits' })
  code!: string;
}
