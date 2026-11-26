import { IsIn, IsOptional } from 'class-validator';
import { TrimmedText } from '../../common/validation/trimmed-text.decorator';
import {
  DELIVERY_FAILURE_REASONS,
  type DeliveryFailureReason,
} from '../delivery-cycle';

// PDR-027 + «التوصيل v2» (package B): a failed-delivery report carries a
// structured reason (closed list); «سبب آخر» (OTHER) needs an explanation of
// 10+ characters (checked in the controller). The old free-text `reason` is
// gone: older orders keep theirs in cancellationReason.
export class MarkDeliveryFailedDto {
  @IsIn(DELIVERY_FAILURE_REASONS as unknown as string[])
  reason_code!: DeliveryFailureReason;

  @IsOptional()
  @TrimmedText(3, 500)
  note?: string;
}
