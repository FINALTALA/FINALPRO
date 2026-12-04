import { Transform } from 'class-transformer';
import {
  IsIn,
  IsOptional,
  IsString,
  Length,
  ValidateIf,
} from 'class-validator';
import { PhoneField } from '../../common/phone/phone-input';

// Sprint 22 (FR-AUTH-006/009): the one generic PATCH /customers/me
// SRS Part 4 names literally - phone change, language preference, and
// display name all go through it, rather than bespoke action routes
// per field.
export class PatchMeDto {
  @IsOptional()
  @PhoneField()
  phone?: string;

  // Required WHENEVER phone is present (an unverified phone change is
  // never allowed), and simply inert/unused when phone is absent - a
  // verification_token with no phone to apply it to does nothing, by
  // construction of the handler below, not by a separate rejection
  // rule for that specific combination.
  @ValidateIf((o: PatchMeDto) => o.phone !== undefined)
  @IsString()
  verification_token?: string;

  @IsOptional()
  @IsIn(['ar', 'en'])
  language_pref?: 'ar' | 'en';

  // «الملف الشخصي» (2026-12-04): the name shown on her reviews (as «سارة
  // م.» where she chooses it). Spaces trimmed and runs of spaces made one
  // BEFORE the length rule: 2 to 50 characters.
  @IsOptional()
  @Transform(({ value }) =>
    typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : value,
  )
  @IsString()
  @Length(2, 50, { message: 'display_name must be 2 to 50 characters' })
  display_name?: string;
}
