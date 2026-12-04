import { IsBoolean, IsOptional, IsString, MaxLength } from 'class-validator';

/**
 * «الموافقة على الشروط والخصوصية» (2026-12-04): one box per PUBLISHED
 * document, each ticked by her (never pre-ticked), with the version the page
 * showed. A document that is not published is not sent (and ignored).
 */
export class AcceptLegalDto {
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
