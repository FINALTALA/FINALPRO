import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { AuthModule } from '../auth/auth.module';
import { OutboxModule } from '../outbox/outbox.module';
import { PlatformAlertsModule } from '../platform-alerts/platform-alerts.module';
import { BranchOrderAddressChangeService } from './branch-order-address-change.service';
import { BranchOrderCancellationService } from './branch-order-cancellation.service';
import { BranchOrderDelayService } from './branch-order-delay.service';
import { BranchOrderIntegrityService } from './branch-order-integrity.service';
import { BranchOrderPrepService } from './branch-order-prep.service';
import {
  BranchOrderQueueController,
  VendorOrderHistoryController,
  VendorOrderQueueController,
} from './branch-order-queue.controller';
import { BranchOrderHistoryService } from './branch-order-history.service';
import { BranchOrderQueueService } from './branch-order-queue.service';
import { OrderActorContextInterceptor } from './order-actor-context.interceptor';
import { BranchOrderRescheduleService } from './branch-order-reschedule.service';
import { BranchOrderService } from './branch-order.service';
import { BranchOrdersStaffController } from './branch-orders-staff.controller';
import { CustomerOrdersController } from './customer-orders.controller';
import { FulfilmentExceptionSweepService } from './fulfilment-exception-sweep.service';
import { FulfilmentReconciliationService } from './fulfilment-reconciliation.service';
import { FulfilmentSweepService } from './fulfilment-sweep.service';

// Sprint 9 (RB-ORD-001): BranchOrderService, exported for Sprint 10's
// checkout module to inject. See branch-order.service.ts's own
// comment. AuditModule must be imported here (not just available
// elsewhere in the app) - Nest's DI is scoped per module, so
// BranchOrderService's own AuditLogService dependency is only
// resolvable if this module imports it directly.
// Sprint 10 (RB-ORD-004): a minimal, read-only staff/owner order list
// controller added here - see BranchOrdersStaffController's own
// comment for exactly what it does and does not expose.
// Sprint 11 (RB-ORD-005, RB-FUL-002/003): the customer-facing Orders
// UI controller and the Sent/Delivered/confirm loop's fulfilment
// actions (added to BranchOrdersStaffController) and lazy
// reconciliation (FulfilmentReconciliationService, which writes
// notification-dispatch records via OutboxEventService - OutboxModule
// must be imported here for the same per-module DI reason as
// AuditModule above).
import { BranchOrderDeliveryController } from './branch-order-delivery.controller';

@Module({
  imports: [AuditModule, AuthModule, OutboxModule, PlatformAlertsModule],
  // 2026-11-22: the branch's order queue / details / timeline (reads only).
  controllers: [
    BranchOrdersStaffController,
    CustomerOrdersController,
    BranchOrderQueueController,
    VendorOrderQueueController,
    // 2026-11-25: «سجل الإنجاز» (owner)
    VendorOrderHistoryController,
    // «التوصيل v2»: reschedule by the store, parcel back, «لم يصلني» decision
    BranchOrderDeliveryController,
  ],
  providers: [
    BranchOrderQueueService,
    // 2026-11-24: the prep checklist and «جاهز»
    BranchOrderPrepService,
    // 2026-11-25: «تسجيل سبب التأخير»
    BranchOrderDelayService,
    BranchOrderHistoryService,
    OrderActorContextInterceptor,
    BranchOrderService,
    BranchOrderCancellationService,
    BranchOrderIntegrityService,
    BranchOrderRescheduleService,
    BranchOrderAddressChangeService,
    FulfilmentReconciliationService,
    FulfilmentSweepService,
    FulfilmentExceptionSweepService,
  ],
  exports: [
    BranchOrderService,
    BranchOrderCancellationService,
    BranchOrderIntegrityService,
    BranchOrderRescheduleService,
    BranchOrderAddressChangeService,
    FulfilmentReconciliationService,
    FulfilmentSweepService,
    FulfilmentExceptionSweepService,
  ],
})
export class OrdersModule {}
