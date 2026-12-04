import {
  SWITCHABLE_ALERT_TYPES,
  type SwitchableAlertType,
} from '../notification-preference-types';
import { IsBoolean, IsIn } from 'class-validator';

export class SetNotificationPreferenceDto {
  // «إدارة إشعارات المتسوقة» (2026-12-04): the switchable alerts only
  @IsIn([...SWITCHABLE_ALERT_TYPES])
  alert_type!: SwitchableAlertType;

  @IsBoolean()
  enabled!: boolean;
}
