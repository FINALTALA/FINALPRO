select 'completed_without_completedAt', count(*) from branch_orders where status='COMPLETED' and "completedAt" is null;
select 'pickup_completed_without_pickedUpAt', count(*) from branch_orders where status='COMPLETED' and "fulfilmentMethod"='PICKUP' and "pickedUpAt" is null;
select 'cancelled_orders_active_lines', count(*) from branch_order_items i join branch_orders o on o.id=i."branchOrderId" where o.status='CANCELLED' and i."cancelledAt" is null;
select 'cancelled_lines_total', count(*) from branch_order_items where "cancelledAt" is not null;
select 'cancel_before_create', count(*) from branch_order_items i join branch_orders o on o.id=i."branchOrderId" where i."cancelledAt" < o."createdAt";
select 'completed_before_create', count(*) from branch_orders where "completedAt" < "createdAt";
select 'future_dates', count(*) from branch_orders where "completedAt" > now() or "pickedUpAt" > now();
select 'refunded_rows', status, "completedAt" is null, count(*) from branch_orders where status='REFUNDED' group by 1,2,3;
select 'counts', (select count(*) from branch_orders), (select count(*) from customer_orders), (select count(*) from branch_order_refunds), (select count(*) from returns), (select count(*) from store_sales);
