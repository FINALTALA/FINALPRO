import {
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  ValidateIf,
} from 'class-validator';
import {
  ContentReportReason,
  ReactionEmoji,
} from '../../../generated/prisma/client';

export class SetReactionDto {
  @IsIn(['HEART', 'SPARKLES', 'FIRE', 'HEART_EYES'])
  emoji!: ReactionEmoji;
}

export class SetStoryProductDto {
  /** null = no product. */
  @ValidateIf((_, v) => v !== null)
  @IsUUID('4')
  offer_id!: string | null;
}

export class CreateContentReportDto {
  @IsOptional()
  @IsUUID('4')
  reel_id?: string;

  @IsOptional()
  @IsUUID('4')
  story_id?: string;

  @IsIn(['INAPPROPRIATE', 'MISLEADING', 'COPYRIGHT', 'OTHER'])
  reason!: ContentReportReason;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}
