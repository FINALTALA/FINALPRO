# VIA Full Platform Acceptance (Admin First): follow-up notes

Items found during testing but outside an earlier phase's approved scope. Each is reviewed in the phase it belongs to, and nothing is fixed without approval.

| # | Source | Note | Review in | Status |
|---|---|---|---|---|
| N-01 | Phase 1: Dashboard (2026-11-27) | **REFUNDED orders without refund records.** 2 orders in DEMO have status REFUNDED (`39194a19-c7f4-42fc-af22-9c38ec89ed90` delivery/ONLINE, `a2e0fe6a-8a83-41bc-a109-f12dfa6dcbd7` pickup/ONLINE) but no `branch_order_refunds` records, and their lines aren't cancelled (`cancelledAt` empty). In the system, a full refund (`branch-order-cancellation.service.ts`) cancels every active line and creates its refund records. Source: `apps/api/scripts/seed-scenarios.ts`, which writes the final status directly. Absence of a completion date on these two orders is correct: REFUNDED is a pre-fulfilment state. | Orders and refunds testing | Open, needs a decision |
| N-02 | Phase 1: Dashboard (2026-11-27) | **Delivery dates earlier than creation.** 4 orders in DEMO have `deliveredAt` a few milliseconds before `createdAt`. Cause: `seed-scenarios.ts` takes `now` before the row is inserted. It doesn't affect any Dashboard figure. | Orders and delivery testing | Open, needs a decision |
| N-03 | Phase 2: Marketplace (2026-11-27) | **Verification reviewer gets 403 from the header bell.** `useSession.ts` calls `/admin/notifications/unread-count` for anyone in the platform workspace, but the endpoint is `PLATFORM_ADMIN` only (`workspace-notifications.controller.ts:111`). Result: a 403 and a console error on every page for the reviewer. Part of the shared header, not Marketplace. | Notifications / Settings and team | Open |
| N-04 | Phase 2: Marketplace (2026-11-27) | **A product's public options show an out-of-stock size.** The project's existing test `sprint27-product-taxonomy` ("product options: in-stock combinations only") fails consistently: it expects `["M"]` and gets `["M","L"]`. Customer-side browsing, outside the admin scope. | Customer interface / discovery | Open, needs review |

## Verification queries (read-only, DEMO)

```sql
-- N-01
SELECT o.id, o.status, o."paymentMethod",
       (SELECT count(*) FROM branch_order_refunds r WHERE r."branchOrderId" = o.id) AS refunds,
       (SELECT count(*) FROM branch_order_items i WHERE i."branchOrderId" = o.id AND i."cancelledAt" IS NULL) AS active_lines
  FROM branch_orders o WHERE o.status = 'REFUNDED';

-- N-02
SELECT id, status, "createdAt", "deliveredAt" FROM branch_orders WHERE "deliveredAt" < "createdAt";
```

Fixing either one changes refund and delivery data. That's why it needs its own approval in the orders phase, and it should be made repeatable in the same way as the Phase 1 correction (an idempotent consistency step in `seed-via-acceptance-commerce.ts`).
