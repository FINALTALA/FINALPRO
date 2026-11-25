import { IsIn, IsOptional } from 'class-validator';
import { CANCEL_REASON_CODES, type CancelReasonCode } from '../cancel-reasons';
import { TrimmedText } from '../../common/validation/trimmed-text.decorator';

// PDR-028: "before preparation ... after preparation but before Sent,
// staff may cancel an item/order after external contact." Whether the
// reason is MANDATORY depends on the order's CURRENT status (PLACED:
// optional, matching the customer's own window; PREPARING: mandatory,
// this cancellation's own auditable record of the required external
// contact) - a fact the DTO itself cannot know before the order is
// even loaded under lock, so that conditional check happens in the
// controller/service, not here. This DTO only validates the SHAPE of
// a reason that IS provided (10-1000 chars after trimming).
export class StaffCancelBranchOrderDto {
  /** 2026-11-25: the structured reason (the improved cancel dialog). When it
   * is given it satisfies «a reason is required once preparing»; OTHER also
   * needs `reason` (the team's explanation). Without it the old rule holds. */
  @IsOptional()
  @IsIn(CANCEL_REASON_CODES)
  reason_code?: CancelReasonCode;

  @IsOptional()
  @TrimmedText(10, 1000)
  reason?: string;
}
