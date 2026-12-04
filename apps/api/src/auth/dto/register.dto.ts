import {
  IsBoolean,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';
import { PhoneField } from '../../common/phone/phone-input';

export class RegisterDto {
  @PhoneField()
  phone!: string;

  // Minimum length only - the SRS doesn't specify a full password
  // policy (complexity rules etc.); 8 chars is a reasonable, commonly
  // used default, not an asserted business rule.
  @IsString()
  @MinLength(8, { message: 'password must be at least 8 characters' })
  password!: string;

  // The session_token POST /auth/otp/verify returned for purpose=signup.
  @IsString()
  verification_token!: string;

  // «الموافقة على الشروط والخصوصية» (2026-12-04): one box per PUBLISHED
  // document (GET /legal/current), each ticked by her, with the version the
  // form showed. Today only the terms of use are published - the account is
  // created only with them accepted. A privacy policy box is sent (and
  // required) once that document is published.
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
