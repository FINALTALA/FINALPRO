import { IsIn, IsString, Matches } from 'class-validator';
import { TrimmedText } from '../../common/validation/trimmed-text.decorator';
import {
  DELIVERY_CONFIRMATION_SOURCES,
  DISPUTE_RESOLUTIONS,
  type DeliveryConfirmationSource,
  type DisputeResolution,
} from '../delivery-cycle';

/** «تم التوصيل»: how the team knows, and a short mandatory note. */
export class MarkDeliveredDto {
  @IsIn(DELIVERY_CONFIRMATION_SOURCES as unknown as string[])
  confirmation_source!: DeliveryConfirmationSource;

  @TrimmedText(5, 300)
  note!: string;
}

/** A new delivery time chosen by the store after contacting the shopper. */
export class StoreRescheduleDto {
  @IsString()
  delivery_window_id!: string;

  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  scheduled_date!: string;

  @TrimmedText(5, 500)
  note!: string;
}

/** «عاد الطرد إلى الفرع». */
export class ParcelReturnedDto {
  @TrimmedText(3, 500)
  note!: string;
}

/** The owner's decision on an open «لم يصلني» report. */
export class ResolveDeliveryDisputeDto {
  @IsIn(DISPUTE_RESOLUTIONS as unknown as string[])
  resolution!: DisputeResolution;

  @TrimmedText(5, 500)
  note!: string;
}
