# Phase 2 Marketplace: reassessment and fix plan

Status: **proposal, waiting for approval. No code or data has changed.** Prepared 2026-11-27 after a read-only review of the code.

## 1. Severity reassessment

| # | Before | **After** | Why |
|---|---|---|---|
| M-08 | MINOR | **MAJOR** | Wider than reported. `GET /canonical-products`, `GET /canonical-products/:id` and `GET /canonical-products/:id/variants` have no guard and no status filter. In addition, `comparison-card` and `store-comparison` (`requireCanonicalProduct`, `comparison.controller.ts:126`) and `reviews` (`review-reads.service.ts:57`) accept a product in any status. Public discovery eligibility (`eligibleProductWhere`, `comparison.service.ts:127`) depends on live offers only, **not** on the product's status, and no matching path checks the status either. So an unpublished product with a confirmed match to a live offer could appear in discovery and comparison. That's to be proven by a test during implementation. |
| M-03 | MINOR | **MAJOR** | Breaks product approval integrity. DRAFT → ARCHIVED → PUBLISHED skips both the review and the variant gate, and was proven by publishing a product with no variants. The interface offers "Archive" on DRAFT. Admin-only, but it skips a required step. |
| M-07 | MINOR | **MAJOR** | Catalog integrity. Duplicate variants (`jsonb` equality) block every later merge into the product (`canonical-product-merge.service.ts:159-181` requires exactly one match), and they make matching ambiguous. Current data is clean: DEMO has 0 duplicate groups. |
| M-01 | MAJOR | MAJOR | Unchanged. |
| M-02 | MAJOR | MAJOR | Unchanged (DEMO environment setting). |

## 2. Fix plan (priority order)

### Fix 1: M-08, unpublished products hidden from public APIs
- **Root cause:** the public read endpoints don't check status, and public eligibility is defined by offers alone.
- **Proposal:**
  1. `canonical-products.controller.ts`, `list`/`get`/`listVariants`: a `PLATFORM_ADMIN` (verified through an optional session, the pattern already used in `optional-session.ts`) sees every status. Everyone else sees **PUBLISHED** only; otherwise 404 / the product is excluded.
  2. `comparison.controller.ts` `requireCanonicalProduct` and `review-reads.service.ts`: 404 for anything that isn't PUBLISHED.
  3. `eligibleProductWhere`: add `status: 'PUBLISHED'`, so discovery, favourites, following and comparison sets share one definition. **This needs approval** (see decision Q1/Q2), because it touches public discovery surfaces.
- **Admin pages are unaffected:** they call with an admin session.
- **Tests:** visitor/customer/owner get no DRAFT, PENDING_REVIEW, ARCHIVED or MERGED products across all 6 paths; the admin sees everything; a DRAFT product with a confirmed match doesn't appear in discovery or comparison; regression suites `sprint8-storefront-discovery-comparison`, `store-comparison`, `sprint13-following-discovery`, `sprint24-favorites-comparison-alerts`, `pd3-reviews`, `sprint17b`.

### Fix 2: M-03, the review bypass closed
- **Root cause:** `canonical-product-state-machine.ts` allows `DRAFT → ARCHIVED` and `ARCHIVED → PUBLISHED`, and the publish gate checks only restrictions, not variants.
- **Proposal (recommended, with no migration):**
  1. Remove `DRAFT → ARCHIVED`. ARCHIVED then becomes reachable only from PUBLISHED, so `ARCHIVED → PUBLISHED` is always a re-publication of a product that was approved before, and the existing behaviour and its tests are kept.
  2. Apply the "at least one variant" gate to **every** move to PUBLISHED too (defence in depth, because a split can strip an archived product's variants).
  3. `admin/canonical-products/[id]/page.tsx`: remove "Archive" from DRAFT.
- **Alternative:** make `ARCHIVED → PENDING_REVIEW` mandatory before re-publishing. It's stricter, but it changes an existing, tested behaviour.
- **Impact on existing tests:** the transition-pair table in `canonical-product-state-machine.spec.ts` is updated (`DRAFT→ARCHIVED` becomes illegal). `sprint17b` archives from PUBLISHED, so it isn't affected.
- **Tests:** DRAFT→ARCHIVED → 422; the full legal path still passes; publishing with 0 variants → 422; a split that empties an archived product and then re-publishing → 422; the UI shows no Archive on DRAFT.

### Fix 3: M-07, no duplicate variants
- **Root cause:** `createVariant` (`canonical-products.controller.ts:~404`, the only creation path in the API) doesn't check for an existing variant with the same attributes.
- **Proposal:**
  1. Inside the same transaction, lock the product row (`SELECT … FOR UPDATE`) and look for a variant with `"structuralAttributes" = $1::jsonb` (the same equality the merge uses). If one exists → 409 `DUPLICATE_VARIANT`. Key order doesn't matter under `jsonb` equality.
  2. A clearer merge message: separate `match_count > 1` into `MERGE_VARIANT_AMBIGUOUS` with the IDs of the duplicate variants, so the admin knows the cause instead of the generic `MERGE_VARIANT_UNMATCHED`.
  3. A read-only detection query for existing duplicates (DEMO: 0). No unique index is added, because that would need a migration.
- **Tests:** an identical duplicate → 409; the same attributes in a different key order → 409; different values → 201; two concurrent requests → only one succeeds; a merge with ambiguous duplicates → the new, clear code; `sprint17b` and the existing merge suites.

### Fix 4: M-01, English for 13 pages
- **Pages (≈430 lines of fixed text):** store detail (24), verification detail (30), canonical products (21) and detail (74), rename requests (10), categories (33), brands (18), collections (26) and detail (49), size guides (44) and detail (62), reviews (20), store performance (15).
- **Proposal:** text modules in the same style as `offerModerationText`/`adminStoreVerificationText`. The plan is new files `adminCatalogText.ts` (canonical, rename, categories, brands), `adminCollectionsText.ts`, `adminSizeGuidesText.ts`, `adminReviewsText.ts` and `adminVendorPerformanceText.ts`, plus extending `adminStoreVerificationText.ts` for the two detail pages. Dates and numbers follow the language, and API error messages go through `apiErrorMessage(err, lang)`.
- **Arabic stays identical** (the same text, keys only).
- **Tests:** an EN sweep where the only Arabic left is user data, checked against a list; AR screenshots compared with before the change; phone 390px in both languages; Chrome + Edge.

### Fix 5: M-02, the DEMO setting
- **Root cause:** `.env.demo.local` sets `API_PUBLIC_BASE_URL=http://127.0.0.1:3212`, and `via-acceptance-demo.ps1:86` enforces that value. `reviewMediaUrl()` expects the address to include `/api/v1`.
- **Proposal:**
  1. Change the value to `http://127.0.0.1:3212/api/v1` and update the wrapper check (`.env.demo.local` is outside Git; the wrapper is an untracked file in the repo).
  2. The same correction in the test environment settings (`private/env*.sh`).
  3. Restarting the DEMO API is needed for the change to take effect. That's a process restart only, with no data change, and needs your approval (see Q4).
- **Tests:** `pd3-reviews` with the DEMO value (fails) and then the corrected value (27/27); `via-acceptance-demo.ps1 -Action Verify` (read-only); upload a review image on the clone configured like DEMO, then open its link in Chrome and Edge.

## 3. Proposed fixes for the remaining issues (implemented only after approval)
| # | Proposal | Files |
|---|---|---|
| M-04 | Empty category names: `trim()` and reject empty values in create/update (400), and disable Save in the edit form when a field is empty. | `catalog/categories.controller.ts` (or DTO), `admin/categories/page.tsx` |
| M-05 | Refuse to delete a category with children: 409 `CATEGORY_HAS_CHILDREN` plus a clear message. | `catalog/categories.controller.ts`, `admin/categories/page.tsx` |
| M-06 | `restriction_reason` in the admin read only (the same optional session as Fix 1), shown next to the "restricted" badge. | `categories.controller.ts`, `canonical-products.controller.ts`, both admin pages |
| M-09 | Duplicate check on brand rename (409 `POSSIBLE_DUPLICATE` + `confirm_despite_duplicate_warning`), the same as create. | `catalog/brands.controller.ts`, `update-brand.dto.ts`, `admin/brands/page.tsx` |
| M-10 | Field widths in the collection editing form (`min-width:0; max-width:100%`). | `admin/collections/[id]/page.tsx` (or its styles) |
| M-11 | A client-side search box for canonical products, categories and brands, plus simple paging for canonical products, with no API change. | The three pages |
| C-01 | Leave as is: the browser logs any 404 response, and the page's message is clear. Suppressing it would need the API response changed. | — |
| C-02 | In the "Decided" tab, show the status without a link to a page that can't show anything. | `admin/verification/page.tsx` |

## 4. Implementation and verification plan
1. Back up the files before editing (as in Phase 1), with no change to other people's work.
2. Implement Fix 1→5, then the approved minor fixes.
3. Run everything on the isolated databases only (clone + `via_analytics_test`), with no migrations and no database reset.
4. For each fix: root cause, changed files, expected behaviour, new API tests, Chrome + Edge results, AR + EN, regression results.
5. Run the existing suites again: the 11 API suites + the 5 browser suites, plus the related discovery and comparison suites.
6. Deploying to DEMO (rebuild `apps/api/dist` + restart DEMO) is a separate step that needs its own approval.
