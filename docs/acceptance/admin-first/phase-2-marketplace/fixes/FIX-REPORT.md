# Phase 1 fixes (Admin Marketplace): consolidated report

- **Date:** 2026-11-27.
- **Environments:** isolated only. Clone `via_marketplace_test_20261127`, plus a new regression database `via_regression_20261127` restored from the clean backup; both carry the disposable marker.
- **Untouched:** DEMO, development and production. No migrations, no database resets, no `dist` rebuild, no deployment. Nothing committed.
- **Code version under test:** the working tree. The API ran from source through ts-jest, and the web through a synced copy that was checked to be byte-identical to `apps/web/src`.

## Scope (from the approved plan; IDs and severities unchanged)
| ID | Severity | Status in this round |
|---|---|---|
| M-01 | MAJOR | **Fixed and verified** |
| M-02 | MAJOR | **Verified in isolation; DEMO patch prepared, not applied** (DEMO not to be modified) |
| M-06 | MINOR | **Fixed and verified** |
| M-09 | MINOR | **Fixed and verified** |
| M-10 | MINOR | **Fixed and verified** |
| M-04, M-05, M-07 | MINOR/MAJOR | Already done and independently verified; **preserved** (re-tested) |
| M-08 | MAJOR | Completed by Codex (not redone); **preserved** (re-tested) |
| M-03 | MAJOR | Not touched: awaiting decision |
| Content Studio | — | Not touched: awaiting decision |
| M-11 | MINOR | Deferred (approved) |
| C-01 / C-02 | COSMETIC | C-01 left as is (approved); C-02 not implemented (approved) |

## M-01: English for the 13 Arabic-only pages
**Root cause:** the pages had hard-coded Arabic strings and Arabic-only label maps (`lib/admin.ts`, `lib/platformCollections.ts`, `lib/sizeGuides.ts`), with no `t()`.

**Fix:**
- Every string goes through `t()`, from new translation modules.
- Labels, errors, dates and formatting go through language-aware helpers. The Arabic always comes **unchanged** from the existing maps and functions.
- Existing shared helpers are reused where they already exist (`lib/reviews.ts`: `fitLabel`, `tagLabel`, `purchasedLineIn`; `lib/sizeGuides.ts`: `sizeLabelFor`).
- In English, data names show in English where the data has an English version (canonical/category/collection/guide names, notes); the Arabic display is unchanged.

**Defect found and fixed during the work:** the first key names (`col.title`, `br.title`, `rv.title`…) collided with 11 existing keys in the global dictionary. That affected `ProductReviews.tsx` (customers), `approvalCenterText.ts`, `branchesText.ts` and `collectionsText.ts`. All new keys now live under the `mpa.` namespace, and a collision check shows 0 clashes (`scripts/key-collisions.cjs`).

**Files:**
- **New:** `apps/web/src/lib/adminMarketplaceText.ts`, `adminStoreDetailText.ts`, `adminCatalogText.ts`, `adminCollectionsText.ts`, `adminSizeGuidesText.ts`, `adminReviewsPerformanceText.ts`.
- **Changed:** the 13 `page.tsx` files: `vendors/[vendorId]`, `verification/[vendorId]`, `canonical-products`, `canonical-products/[id]`, `name-change-requests`, `categories`, `brands`, `collections`, `collections/[id]`, `size-guides`, `size-guides/[id]`, `reviews`, `vendors/performance`.
- **Unchanged:** `lib/admin.ts`, `platformCollections.ts`, `sizeGuides.ts`, `reviews.ts`.

**Tests:**
- **Arabic identical to the pre-change baseline:** **26/26 views** (13 pages × desktop and 390px) in **Chrome**, and **26/26** in **Edge** (`m01-captures/*/compare.json`).
- **English:** `dir=ltr` on all pages, and RTL in Arabic. **No interface text is left in Arabic.** The Arabic still visible in English is data only: store names, reasons, Arabic-only product, variant and collection names, and the API's anonymous review author "عميل موثّق" (verified customer), which comes from `review-presenter.ts` and also appears on customer pages.
- **Phone 390px:** 0 overflow on 12/13 pages before M-10, and 13/13 after M-10.
- **Type check and lint:** web `tsc` 0 errors, ESLint 0 errors.

## M-02: review image links (`API_PUBLIC_BASE_URL`)
**Root cause:** `reviewMediaUrl()` expects the address to include `/api/v1`; DEMO, and the test copy of its settings, didn't include it.

**Fix (isolated environment only):**
- `C:\fpwt\via-analytics-test\private\env.sh` and `env-marketplace.sh` → `http://127.0.0.1:3222/api/v1`. The originals are kept as `*.before-m02`.
- **DEMO:** not modified or restarted. The full patch (`.env.demo.local` + the `via-acceptance-demo.ps1:86` check, which must change together) is in `M-02-DEMO-CONFIG-PATCH.md`.

**Tests:** `pd3-reviews`: **27/27 PASS**, using the setting from the file itself (`logs/m02-pd3.log`).

## M-06: restriction reason after a reload
**Root cause:** `toDto()` deliberately omits `restriction_reason`, so the admin pages had nothing to show after a reload.

**Fix:**
- `restriction_reason` is added **for admin reads only**:
  - Categories: `list`, `get` and `children`, through `isPlatformAdmin()`, which uses the existing `optionalSessionUserId`.
  - Canonical products: `list` and `get`, through Codex's own M-08 `readScope` (the admin scope is `{}`).
- Visitors, customers, merchants, reviewers and invalid sessions get exactly the same responses as before: the field is absent.
- The interface shows "سبب التقييد: …" / "Restriction reason: …" under the "restricted" badge.

**Files:**
- `apps/api/src/catalog/categories.controller.ts` (+30/−5)
- `apps/api/src/matching/canonical-products.controller.ts` (+13/−3)
- `apps/web/src/app/admin/categories/page.tsx`, `canonical-products/[id]/page.tsx`, `lib/adminCatalogText.ts`

**Tests:**
- API **11/11** (`results/fixes-results.json`): the reason in admin list/get/children for categories and canonical products; absent for visitors, customers, merchants and reviewers; an invalid session gets the public view; the reason is cleared after unrestricting.
- UI **8/8** (Chrome + Edge × AR/EN): the reason appears after a fresh load.

## M-09: duplicate brand names on rename
**Root cause:** the rename endpoint had no duplicate check. It relied on a unique `normalizedName`, which doesn't match the displayed name for fixtures created with a suffix.

**Fix (`PATCH /brands/:id`):**
- **An exact match** with another brand's displayed name (case-insensitive, trimmed) → `409 BRAND_ALREADY_EXISTS`, always, even with confirmation.
- **A similar name** → `409 POSSIBLE_DUPLICATE` with details (never itself), unless `confirm_despite_duplicate_warning` is sent, as on create.
- **Keeping the brand's own name, or changing only its case,** is allowed.
- The interface shows the warning with "حفظ رغم التشابه" / "Save anyway".

**Files:** `apps/api/src/catalog/brands.controller.ts` (+33), `dto/update-brand.dto.ts` (+7/−1), `apps/web/src/app/admin/brands/page.tsx`, `lib/adminCatalogText.ts`.

**Tests:**
- API **9/9**: an exact duplicate in 3 forms → 409; similar → 409 with correct details; with confirmation → 200 and saved; own name and case-only change → 200; non-admin → 403; invalid flag → 400; create still warns.
- UI **12/12** (Chrome + Edge × AR/EN): an exact name is refused with a message, the warning appears, and "Save anyway" saves.

## M-10: collection detail overflow on phones
**Root cause:** the phone media query used `grid-template-columns: 1fr` (= `minmax(auto, 1fr)`), so the `datetime-local` fields' intrinsic width pushed the page to 399px.

**Fix:**
- `minmax(0, 1fr)`.
- `min-width: 0; max-width: 100%; box-sizing: border-box` for the form fields, inside `.admin-collection-fields` only.

**File:** `apps/web/src/app/globals.css` (+6/−1).

**Tests:**
- UI **12/12**: no overflow at 360/390px in AR/EN in Chrome + Edge, and desktop is unchanged.
- The project's own test `admin-collections-pd5b` "no sideways scroll" now **passes** in Chrome and Edge; it failed before.

## Final focused regression
| Run | Result | Notes |
|---|---|---|
| API (5 suites, new clean DB): `sprint17b`, `store-comparison`, `sprint8`, `sprint7`, `sprint24` | **149/150** | The one failure, `sprint17b` "two survivor variants ambiguously share…", tries to create a duplicate variant through the API, which M-07 now refuses by design (409 at line 209). The test needs updating; the merge's own guard is unchanged. |
| Browser (5 suites × Chrome + Edge): `admin-collections-pd5b`, `size-guide-pd4`, `size-guide-editor-access-tb3`, `admin-audit-flags-vendor-performance-s25`, `offer-moderation-2c` | **51/54**, then `s25` in Chrome **5/5** after restoring the flag | `s25` Chrome: the flag had been enabled by my own capture setup, not a defect. `tb3` × 2: in English it expects the **Arabic** name of the guide in the heading; M-01 shows `name_en` in English (an intentional behaviour change), so the test is outdated. **Needs your decision.** |
| Preserved fixes (my API test) | M-04 ✓, M-05 ✓, M-07 ✓ (8 concurrent requests → one row), M-08 ✓ (DRAFT 404 for the public, 200 for the admin) | |
| Type check and lint | web `tsc` ✓, ESLint ✓; API `tsc` ✓, ESLint ✓ | The prettier line-ending (CRLF) rule was off for the API, because CRLF is pre-existing at HEAD. |

## What remains (not done in this round)
1. **M-03** and the review-after-change condition: awaiting your decision (Option A/B, and the definition of a material change).
2. **Content Studio**: whether import should validate content the same way publish does. Awaiting decision.
3. **DEMO deployment**: apply the M-02 patch, rebuild `apps/api/dist` (it's older than all the fixes, including Codex's) and restart DEMO, after approval.
4. **Two test updates** (outside the changes I was approved to make):
   - `sprint17b` "ambiguous survivor variants" now conflicts with M-07 by design. Suggestion: build the duplicate directly in the database, or remove the test.
   - `tb3` in English expects the Arabic name. The decision: keep the English name in English (recommended, consistent with all the pages) and update the test, or show the Arabic name in both languages.
5. **Deferred:** M-11, C-02. **Left as is:** C-01.
6. **Notes outside Marketplace:** N-01 to N-04 in `../../FOLLOW-UP-NOTES.md`.

## State of the test environment
- **Clone data:** test records were added (`UI M06 *`, `Uibrand*`, `Fixbrand*`, `Keep *`…).
- **Restored:** I enabled the performance flag and returned one branch to "pending" for the capture setup, then restored both: the flag is `false` and the branch is `APPROVED`. The branch's original `reviewedAt` timestamp was replaced with the restore time.
- **New database:** `via_regression_20261127` (clean backup + this round's suites).
- **Backups of the files before the changes:** `source-backup-before-fixes/`.
