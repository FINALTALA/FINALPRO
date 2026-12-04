import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsInt,
  IsString,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';

/**
 * «سلة الزائرة والدمج الآمن» (2026-12-04): one line of the visitor's cart
 * kept in her browser - ONLY the version id and the quantity she chose.
 * Nothing else from the browser is read (no store, price, title, stock):
 * the server rebuilds everything itself. A quantity over the line limit is
 * accepted here so it can be REPORTED as not added (never silently lowered).
 */
export class GuestCartLineDto {
  @IsString()
  offer_variant_id!: string;

  @IsInt()
  @Min(1)
  @Max(999)
  quantity!: number;
}

/** The most lines a visitor's cart may send at once (the web keeps 20). */
export const GUEST_CART_MAX_LINES = 30;

export class MergeGuestCartDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(GUEST_CART_MAX_LINES)
  @ValidateNested({ each: true })
  @Type(() => GuestCartLineDto)
  items!: GuestCartLineDto[];
}
