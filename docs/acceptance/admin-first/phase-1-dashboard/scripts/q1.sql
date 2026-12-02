\set s '''2026-10-28T22:00:00Z'''
\set e '''2026-11-27T22:00:00Z'''
select 'stores', count(*), count(*) filter (where status='ACTIVE'), count(*) filter (where status='ACTIVE' and "storefrontPublished") from vendors;
select 'customers_enabled', count(*) from users u where "suspendedAt" is null and "deactivatedAt" is null and "platformRole" is null and exists(select 1 from customer_profiles c where c."userId"=u.id);
select 'customers_all', count(*) from customer_profiles;
select 'owners_enabled', count(distinct u.id) from users u join vendor_users vu on vu."userId"=u.id and vu.role='OWNER' and vu.status='ACTIVE' where u."suspendedAt" is null and u."deactivatedAt" is null and u."platformRole" is null;
select 'canonical_published', count(*) from canonical_products where status='PUBLISHED';
select 'orders_by_status', status, count(*) from branch_orders group by 1,2 order by 3 desc;
select 'completedAt', status, count(*) filter (where "completedAt" is not null) with_completed, count(*) filter (where "completedAt">=:s and "completedAt"<:e) in_period from branch_orders group by 1,2 order by 2;
select 'completed_period', count(distinct o.id), sum(i."unitPrice"*i.quantity) from branch_orders o join branch_order_items i on i."branchOrderId"=o.id where o."completedAt">=:s and o."completedAt"<:e and (i."cancelledAt" is null or i."cancelledAt">=o."completedAt");
select 'cancelled_items_any', count(*) filter (where "cancelledAt" is not null) from branch_order_items;
select 'cancelled_orders_items', count(*), count(*) filter (where i."cancelledAt" is not null) from branch_orders o join branch_order_items i on i."branchOrderId"=o.id where o.status='CANCELLED';
select 'refunds', reason, count(*), sum(amount) from branch_order_refunds group by 1,2;
select 'returns', status, count(*) from returns group by 1,2 order by 2;
select 'pos', count(*), sum(total) from store_sales where status='COMPLETED';
select 'branch_orders_range', min("createdAt"), max("createdAt") from branch_orders;
select 'buyers', count(distinct "customerId") from customer_orders where "createdAt">=:s and "createdAt"<:e;
select 'regs', count(*) from users where "platformRole" is null and "createdAt">=:s and "createdAt"<:e;
select 'audit_by_action_staff', a.action, count(*) from audit_logs a join users u on u.id=a."actorId" where u."platformRole" is not null group by 1,2 order by 3 desc limit 12;
