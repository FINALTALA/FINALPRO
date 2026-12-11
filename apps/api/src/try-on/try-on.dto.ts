import { IsString, IsUUID, MaxLength, MinLength } from 'class-validator';

/** A colour put up for a try-on review, with the main photo the admin saw. */
export class StartTryOnReviewDto {
  @IsUUID()
  offer_id!: string;

  @IsUUID()
  color_id!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(2048)
  image_url!: string;
}

/** REJECT / REVOKE: why (3-1000 characters after trimming). */
export class TryOnNoteDto {
  @IsString()
  @MinLength(3)
  @MaxLength(1000)
  note!: string;
}
