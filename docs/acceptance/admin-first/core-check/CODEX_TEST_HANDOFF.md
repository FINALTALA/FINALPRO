# VIA Admin Core Functionality Check: test handoff (from Claude)

Scope: only the testing knowledge, environments and evidence I prepared or found during Phases 1–2. **No passwords or secrets in this document.** State checked read-only on 2026-11-27 (no restarts, no resume).

## 1. Test environment

### Current state (verified)
| Component | Value | State |
|---|---|---|
| **Isolated clone (use it for anything that writes)** | DB `via_marketplace_test_20261127`, marked `finalpro:disposable-test` | in a **paused** container |
| Second test DB (the project's API tests) | `via_analytics_test_20261127` (same marker) | same container |
| Postgres container | `via-analytics-test-postgres` → `127.0.0.1:55462`, user `via_test` | **Paused**, storage **tmpfs** |
| Redis container | `via-analytics-test-redis` → `127.0.0.1:56399`; clone = index **2**, second DB = index **0** | **Paused**, tmpfs |
| Test API | `:3222` (runs `C:\fpwt\FINALPRO-v1-local\apps\api\dist\src\main.js`) | **Stopped** |
| Test web | `:3223` (`next dev` from the copy `C:\fpwt\via-analytics-test\web`) | **Stopped** |
| Clone media | `C:\fpwt\via-analytics-test\marketplace-media\{uploads,platform-media,review-media,import-staging}` | present |
| VIA DEMO (read-only only) | web `:3213`, API `:3212`, DB `via_acceptance_demo_2026` on `:55442`, Redis `:56389/1` | running (PIDs in `C:\fpwt\via-acceptance-demo\processes.json`) |

Development (`softproject-*`, :5433/:6379, :3000/:3001) and partner (`finalpro-v1-partner-*`) environments are off limits.

### Settings (private, values withheld)
- `C:\fpwt\via-analytics-test\private\env-marketplace.sh`: the clone. `DATABASE_URL`, `REDIS_URL`, `API_PORT=3222`, media directories, `MEDIA_PREVIEW_SECRET`, `E2E_TEST_SUPPORT=1`, `NODE_ENV=test`.
- `C:\fpwt\via-analytics-test\private\env.sh`: the second DB.
  - **Warning:** its media directories point to my session scratchpad (`C:\Users\HP\AppData\Local\Temp\claude\...\scratchpad\testenv\...`), which isn't permanent. If they're gone, point them at new directories under `C:\fpwt\via-analytics-test\` before running anything.
- The DB password is in `private\.pgpw` (also the container's env).
- **Known setting flaw (M-02):** `API_PUBLIC_BASE_URL` in both files is `http://127.0.0.1:3222` without `/api/v1`, so review image links return 404. Use `http://127.0.0.1:3222/api/v1` for any review-image test.

### Resuming the environment safely (Git Bash)
```bash
docker unpause via-analytics-test-postgres via-analytics-test-redis   # never docker stop: tmpfs loses the data
curl -s http://127.0.0.1:3222/api/v1/health   # must fail first (nothing on 3222)
# API (background):
. /c/fpwt/via-analytics-test/private/env-marketplace.sh; cd /c/fpwt/FINALPRO-v1-local/apps/api && node dist/src/main.js > /c/fpwt/via-analytics-test/logs/mp-api.log 2>&1
# Web (background):
export NEXT_PUBLIC_API_URL='http://127.0.0.1:3222/api/v1'; cd /c/fpwt/via-analytics-test/web && node node_modules/next/dist/bin/next dev --hostname 127.0.0.1 --port 3223 > /c/fpwt/via-analytics-test/logs/mp-web.log 2>&1
# Mandatory check before any write:
curl -s http://127.0.0.1:3222/api/v1/test-support/database-identity   # => via_marketplace_test_20261127, disposable_test:true
```
- **After finishing:** stop the API and web, then `docker pause` the two containers.
- **If the data is lost** (Docker or the machine restarted): restore from `C:\fpwt\via-analytics-test\db-dump\` (see `C:\fpwt\via-analytics-test\README.md`).
  - Latest clone backup: `via_marketplace_test_20261127-after-phase2.dump`. It does **not** include the M-03 verification products created later ("M03 Verify*").
- **Web copy:** `C:\fpwt\via-analytics-test\web\src` was in sync with `apps/web/src` at the end of Phase 2. Check with `diff -rq` before testing the interface.

## 2. Accounts and data

### Credentials (files only, outside Git)
- `C:\fpwt\via-acceptance-demo\docs\demo-scenarios.json`: `accounts[i].phone/password`.
  | i | Role | Phone |
  |---|---|---|
  | 0 | Store owner (demo stores) | +970560000001 |
  | 1 | Main branch employee | +970560000002 |
  | 2 | Customer | +970560000003 |
  | 3 | **Platform admin** (used in every test) | +970560000004 |
  | 4 | Verification reviewer | +970560000005 |
  | 5 | Customer with an empty cart | +970560000006 |
  | 6 | Second platform admin | +970560000009 |
- `C:\fpwt\via-acceptance-demo\docs\acceptance-accounts.private.json`: one shared password (`password`) and generated accounts:
  - 24 customers `+9705600010xx`
  - 10 owners `+9705600011xx`
  - 14 branch employees `+9705600012xx`
  - 1 reviewer `+970560001300`
- The clone also holds users created by the project's browser tests during Phase 2. Their passwords are unknown; don't use them.

### Useful existing records (DEMO = the clone's source)
| Use | Record |
|---|---|
| Demo store (ACTIVE, 100 offers) | vendor `7a36a6d0-e5b3-4f44-903a-2d57d84a0b6f` (`demo-fashion-house`, owner = i0) |
| Test stores in every status | the 10 `qa-*` stores (`متجر اختبار applied/approved/cancelled/expired/hybrid/online/rejected/review/suspended/unpublished`) |
| Orders that admins can cancel | PLACED (13) / PREPARING (16) in DEMO. The cancel endpoint accepts these two statuses only. |
| **Disputable rejected returns** | `8eb5dd07-3969-4c28-a498-9c002dcee428` (customer `+970560001010`), `cd850445-94c4-4b9d-aac4-9369f73fe42e` (`+970560001011`). **Dispute deadline: 2026-11-29 13:06 UTC.** After that, no escalated return can be produced from existing data. |
| Content Studio | 6 pages, published: HOMEPAGE, TRENDING, ADS, WOMEN, MEN, KIDS |
| Media Library | one image `c794c41b-8835-4a16-afc2-12513bf75f90` "VIA DEMO Homepage" (HOMEPAGE), **2 usages** (good for "archive refused while in use") |
| Feature flags | 8 keys in `feature-flags.registry.ts`. `vendor_performance_dashboard_enabled` is off (the clone has its row set to false after Phase 2). |

### Disposable records
- Anything in the clone. Phase 2 also created test records there:
  - categories/brands named `Cat*`/`صنف*`/`Brand*`/`P2 *`, plus **one category with an empty name**
  - products named `P2 *` and `M03 Verify*`
  - collections `p2-*`, size guides `p2-*`
  - holds that were restored, and decided reported reviews

### Missing data (may block a test)
- In DEMO, and so in the clone:
  - **0 escalated returns**: create one through a dispute (see Section 5)
  - **0 brand requests**: created only inside the merchant's offer-draft flow, which I haven't tested
  - 0 review images
  - 0 warehouse evidence pending (2 APPROVED)
- In the clone after Phase 2: **no pending branch verification left** (both approved). The exact counts of the other approval sources in the clone are unknown; query them first.

## 3. The eight workflows

**General rules:**
- Every write needs an `Idempotency-Key` header, otherwise 422.
- The admin goes through `/workspaces/enter` → `[data-testid=ws-enter-confirm]` after signing in (once per tab).
- List `limit` is at most 50.

### 1. Dashboard: **PASS (Phase 1), don't repeat**
- **Pages/API:** `/admin`; `GET /admin/analytics/dashboard`; `GET /admin/approval-center/summary`.
- **Evidence:** `docs/acceptance/admin-first/phase-1-dashboard/REPORT.md` covers the figures (= SQL), permissions, errors with Retry, AR/EN and phone, in Chrome and Edge.
- **Only check:** that the figures changed after the DEMO correction (GMV 4925.00, completed orders 32, cancelled lines 16).

### 2. Marketplace: Phase 2 PARTIAL; repeat only the three integrity checks
- **Admin role.**
- **Publication safety (M-03, confirmed):**
  - Steps: create a product, then `POST /canonical-products/:id/status-transition {to_status:'ARCHIVED'}`, then `'PUBLISHED'`.
  - Expected today: both succeed with 0 variants (the defect).
  - Also confirmed: an archived product can be edited and given new variants, then re-published without review.
  - Script: `scripts/b-offers-3.mjs` (B-P17), `scripts/m03-verify-2.mjs`.
- **Duplicate variants (M-07, confirmed):**
  - Steps: `POST /canonical-products/:id/variants {structural_attributes:{size:'L'}}` twice → both 201, and merging a product with size L into it then gives `MERGE_VARIANT_UNMATCHED`.
  - **Not tested yet:** two concurrent requests.
  - Script: `scripts/b-offers-4.mjs`.
- **Public visibility (M-08):**
  - Confirmed: a visitor `GET /canonical-products` and `GET /canonical-products/:id` show DRAFT products (`b-offers-2.mjs` B-P4/B-P4b).
  - **Not tested yet:** a DRAFT/ARCHIVED product with a *confirmed* match to a live offer, and whether it appears in `GET /discovery/all`, `/canonical-products/:id/comparison-card` and `/store-comparison`.
  - Code reference: `eligibleProductWhere` (`discovery/comparison.service.ts:127`) has no status condition, and matching doesn't check status. I haven't checked how to create a confirmed match to an unpublished product.
- **Database checks:** `canonical_products.status`, `canonical_product_variants."structuralAttributes"` (jsonb), `audit_logs` (`canonical_product.status_transition`).
- **Restore:** not needed (test products are disposable).

### 3. Approval Center
- **Route:** `/admin/approvals`; `GET /admin/approval-center/summary` (admin: 7 sources; reviewer: BRANCH/WAREHOUSE only. Phase 1 verified against SQL).
- **Recommended decision workflow** (I verified its routes in Phase 2): rename request.
  1. Owner (i0): `POST /vendors/7a36a6d0-e5b3-4f44-903a-2d57d84a0b6f/canonical-products/{canonicalId}/name-change-requests {requested_name_ar, requested_name_en, reason}`. Use a `canonicalId` from the store's offers (`vendor_offers."canonicalProductId"`).
  2. Summary: `NAME_CHANGE` goes up by 1.
  3. Admin: `POST /canonical-products/name-change-requests/{id}/decision {decision:'reject'|'approve', note}`.
  4. Summary goes down by 1.
- **Database:** `canonical_name_change_requests.status`; on approval, `canonical_products."canonicalNameAr/En"` changes.
- **Permissions:** customer/owner → 403; reviewer sees only 2 sources.
- **Restore:** rejecting leaves the name unchanged. Approval changes the name (disposable on the clone).

### 4. Users & Permissions (I didn't test this section)
- **Pages/API:** `/admin/users`, `/admin/users/[userId]`, `/admin/settings`; `GET /admin/users`, `GET /admin/users/:userId`, `GET /admin/team`.
- **Writes:**
  - `POST /admin/users/:userId/suspend {reason}`
  - `POST /admin/users/:userId/lift-suspension {note}`
  - `POST /admin/users/:userId/force-sign-out {reason}`
  - Length rules are in `admin-users.dto.ts`.
- **Suggested steps (clone):**
  1. Sign in as a generated customer (`+970560001015`) and keep the token.
  2. Suspend → old token gets 401, a new sign-in gets 403 `ACCOUNT_SUSPENDED`.
  3. Lift → sign-in works.
  4. Force sign-out → old token 401.
- **Database:** `users."suspendedAt"`, `users."sessionVersion"`; `audit_logs` (`user.suspended_by_platform`, `user.suspension_lifted`, `user.sessions_revoked_by_platform`).
- **Expected (not verified by me):** phone numbers masked by default (a project scope decision).
- **Restore:** lift the suspension.

### 5. Orders & Returns (I didn't test the admin operations)
- **Pages/API:** `/admin/orders`, `/admin/orders/[id]`, `/admin/branch-orders`, `/admin/returns`; `GET /admin/orders`, `GET /admin/orders/:branchOrderId`.
- **Forced cancel:**
  - `POST /admin/branch-orders/:id/cancel {reason}`. Only PLACED/PREPARING, otherwise 409 `INVALID_BRANCH_ORDER_TRANSITION`.
  - Database: `branch_orders.status='CANCELLED'`; `branch_order_items."cancelledAt"` filled for every line (the system rule); a refund row only if ONLINE.
- **Escalated return:**
  1. Customer `+970560001010` (password from `acceptance-accounts.private.json`): `POST /customers/me/returns/8eb5dd07-3969-4c28-a498-9c002dcee428/dispute` (no body) → status `ESCALATED`.
  2. Admin: `GET /admin/returns` shows it.
  3. Admin: `PATCH /admin/returns/:returnId/escalation-decision {decision:'approve'|'reject', rejection_reason?}`.
  4. Check `returns.status`; DTO in `returns/dto/return-decision.dto.ts`.
  - **Before 2026-11-29 13:06 UTC only.**
- **Restore:** none (the decisions are final). Use the clone only.
- **Review during this section:** notes N-01 and N-02 in `../FOLLOW-UP-NOTES.md`.

### 6. Analytics & Reports: mostly PASS (Phase 1)
- **Existing evidence:**
  - `GET /admin/analytics/report` and `/admin/analytics/export?section=refunds&format=csv` and `section=stores&format=xlsx` returned 200 (DEMO smoke).
  - The project's `analytics-4` tests: API 7/7, browser 8/8 on a separate DB (Phase 1).
- **Only remaining check:** one export (`section=overview&format=csv` for one period) compared with SQL. The Phase 1 queries in `phase-1-dashboard/scripts/q1.sql` are a base.
- **Restore:** none (read-only).

### 7. Content Studio & Media Library (I didn't test this section)
- **Pages:** `/admin/content`, `/admin/content/[page]`, `/admin/media`, `/admin/media/[id]`.
- **Content API:**
  - `GET /admin/content/registry`, `GET /admin/content/:page`
  - `PUT /admin/content/:page/draft {version, document}`
  - `POST /admin/content/:page/publish {version}`
  - `POST /admin/content/:page/unpublish`
  - `POST /admin/content/:page/revisions/:id/restore`
  - The public endpoint is `GET /content/:page`.
- **Suggested content steps (clone):**
  1. Read ADS (simplest document: one `ads.hero` section).
  2. Save a draft with a changed field → `GET /content/ADS` as a visitor shows the old version.
  3. Publish → the visitor sees the new version.
  4. Restore the previous revision.
  - Database: `content_pages."draftVersion"`, `"publishedRevisionId"`.
- **Media API:** `GET /admin/media?category=&kind=&status=&q=`; upload `POST /admin/media?category=HOMEPAGE|TRENDING|ADS|COLLECTIONS&name=...` (multipart, one `file` part); `POST /admin/media/:id/archive|restore|purge`.
- **Suggested media steps:**
  1. Upload a small PNG → `ACTIVE`.
  2. Archive the existing image `c794c41b-…` that has 2 usages → expect a refusal.
  3. Archive the new image → restore it.
  - Media goes to `marketplace-media\platform-media`.
- **Restore:** restore the revision; archive (or purge) the new image.

### 8. Audit Logs & Feature Flags: partly PASS
- **Existing evidence:**
  - Phase 2 toggled `vendor_performance_dashboard_enabled` on and off through `PUT /admin/feature-flags/:key {enabled}` and saw the effect (404 → 200 → 404).
  - The project's `sprint25-admin-audit-flags-vendor-performance` tests passed (API, and browser in Chrome + Edge).
  - Audit events for every Phase 2 operation were confirmed in `audit_logs`.
- **Remaining check:** `GET /admin/audit-logs?action=…&entity_type=…` (filters in `admin-audit-logs.controller.ts`) plus `GET /admin/audit-logs/export`, then make sure the result has no secrets or free-text suspension reasons. Reviewer → 403.
- **Restore:** set the flag back to its original value.

## 4. Existing resources

### My scripts (permanent copies)
`docs/acceptance/admin-first/phase-2-marketplace/scripts/`:
- `h.mjs`: API helper. It refuses any address other than `:3222`, caches sessions, and backs off on the 429 sign-in limit.
- `a-stores.mjs`, `a-fix.mjs`: stores and verification.
- `b-offers*.mjs`: offers and canonical products.
- `c-support*.mjs`: categories, brands, collections, size guides, reviews, performance.
- `m03-verify*.mjs`: the M-03 verification.
- `ui-sweep.cjs`: load + AR/EN + phone + reviewer permissions.
- `ui-actions*.cjs`: interface operations with DB checks.
- `demo-readonly.cjs`: DEMO read-only check.

Phase 1 scripts are in `phase-1-dashboard/scripts/` (`ui1/ui2/ui3.cjs`).

**Running a script:** copy the folder to a working directory (they write their output next to themselves into `out/`), then for example `node a-stores.mjs` or `node ui-sweep.cjs chrome http://127.0.0.1:3223 3222 sweep`. Browsers: playwright-core from `C:\fpwt\FINALPRO-v1-local\node_modules` with `channel: 'chrome'|'msedge'`.

### The project's relevant tests
- **API:** `apps/api/test/`: `approval-center-2b`, `users-settings-3`, `admin-account-me`, `session-shopping-roles`, `admin-orders-2d`, `sprint20a-fulfilment-exceptions`, `sprint21-returns`, `sprint21b-exchange`, `analytics-4`, `content-studio-6`, `content-studio-6-audience`, `media-library-5`, `sprint25-admin-audit-flags-vendor-performance`.
- **Browser:** `apps/web/e2e/`: `approval-center-2b`, `users-settings-3`, `admin-signin-phase1`, `admin-orders-2d`, `admin-returns`, `analytics-4`, `content-studio-6`, `content-studio-6-audience`, `media-library-5`, `admin-audit-flags-vendor-performance-s25`.
- **API command** (on the second DB only):
  ```bash
  . /c/fpwt/via-analytics-test/private/env.sh   # check the media directories first (above)
  cd /c/fpwt/FINALPRO-v1-local/apps/api && node ../../node_modules/jest/bin/jest.js --config test/jest-e2e.json --runInBand "<regex of names>"
  ```
- **Browser command** (needs the test API and web running; my config uses the installed Chrome/Edge):
  ```bash
  export PW_API_BASE_URL=http://127.0.0.1:3222/api/v1 PW_WEB_BASE_URL=http://127.0.0.1:3223 PW_API_LOG_FILE=C:/fpwt/via-analytics-test/logs/mp-api.log PW_FIXTURE_FILE=C:/fpwt/via-analytics-test/fixtures-p2.json
  export PW_DATABASE_URL=$(. /c/fpwt/via-analytics-test/private/env-marketplace.sh; echo "$DATABASE_URL")
  cd /c/fpwt/via-analytics-test/web && node node_modules/@playwright/test/cli.js test -c pw.analytics.config.ts "<regex>"
  ```
- **Already run and passing (don't repeat):**
  - `analytics-4` (API 7/7, browser 8/8)
  - in Phase 2: `offer-moderation-2c`, `pd4-size-guides`, `pd5b-platform-collections`, `sprint16-*`, `sprint17b`, `sprint23`, `sprint25`, `vendor-verification-lifecycle-2a`, `pd3-reviews` (27/27 with the corrected setting)
- **Expected failures:** `sprint27-product-taxonomy` (N-04), and `admin-collections-pd5b` "no sideways scroll" (M-10).

### Reusable evidence
`docs/acceptance/admin-first/`:
- `phase-1-dashboard/` (REPORT.md, screenshots, results)
- `phase-2-marketplace/` (REPORT.md, FIX-PLAN.md, `results/`, `existing-tests/`)
- `FOLLOW-UP-NOTES.md` (N-01..N-04)

### Known limitations
- The sign-in limit is per minute: reuse sessions.
- In dev mode the first compile of each page takes up to about 90 s, so use long waits.
- The language button saves the preference to the account (`PATCH /customers/me`): **switch it back to `ar`** after any test, and click it with `dispatchEvent('click')` because the Next.js dev badge covers it.
- In Git Bash use `MSYS_NO_PATHCONV=1` with `docker exec`/`cp`, and the `C:/...` form for `docker cp`.
- Open, unfixed issues: M-01..M-11, C-01, C-02 (`phase-2-marketplace/REPORT.md`). The Phase 2 fixes are on hold; nothing was changed in the code.

## 5. Open points (don't guess; ask)
1. How to create a **confirmed** match between an offer and a DRAFT/ARCHIVED product (needed for the remaining M-08 check). I haven't examined the matching paths.
2. How a **brand request** is created from the offer-draft flow; I haven't tested it. A rename request is the recommended alternative.
3. The exact count of each approval source in the clone now (it can't be read while paused).
4. Whether the user (owner of this check) wants the escalated-return test run before the 2026-11-29 13:06 UTC deadline.
5. Phone masking in `/admin/users`: I didn't check it.
6. The project-owner decisions still open from Phase 2: Option A/B for the M-03 condition and the definition of a "material change". They affect classification only, not this check.
