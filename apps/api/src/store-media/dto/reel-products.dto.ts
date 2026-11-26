import { ArrayMaxSize, ArrayMinSize, IsArray, IsUUID } from 'class-validator';

/** «ريلز المتجر»: the reel's products, in the order shown (1..10). */
export class SetReelProductsDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(10)
  @IsUUID('4', { each: true })
  offer_ids!: string[];
}
