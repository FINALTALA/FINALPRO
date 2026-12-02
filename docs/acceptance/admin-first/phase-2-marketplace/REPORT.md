# Phase 2: Marketplace: final report

- **Result: PARTIAL.** All core operations work correctly through the interface and the API, and the database confirms each one. There are 2 MAJOR issues (English interface; DEMO environment setting for review images) and 9 MINOR ones. No BLOCKER.
- **Date:** 2026-11-27.
- **Code:** nothing was fixed. The code wasn't changed in this phase. No migrations were run.

## 1. Scope (from the project's structure)
Source: `docs/VIA_ADMIN_MANUAL_ACCEPTANCE_CHECKLIST.md`, the three Marketplace groups. Within Marketplace, 17 routes:

| Group | Routes |
|---|---|
| Stores and verification | `/admin/vendors` · `/admin/vendors/[id]` · `/admin/verification` · `/admin/verification/[vendorId]` |
| Offers and matching | `/admin/offers` · `/admin/offers/[id]` · `/admin/canonical-products` · `/admin/canonical-products/[id]` · `/admin/name-change-requests` |
| Supporting pages | `/admin/categories` · `/admin/brands` · `/admin/collections` · `/admin/collections/[id]` · `/admin/size-guides` · `/admin/size-guides/[id]` · `/admin/reviews` · `/admin/vendors/performance` |

**Excluded, because they're separate modules in the project's structure:**
- Orders, returns and cancellations: `/admin/orders`, `/admin/branch-orders`, `/admin/returns`, the "Orders and returns" module.
- The Approval Center and its sources: `/admin/brands/requests`, `/admin/size-guides/requests`.
- `/vendor/[id]/match-review`, which is a merchant page.

## 2. Environments and safety
| Environment | Use |
|---|---|
| **VIA DEMO** (web :3213 / API :3212 / `via_acceptance_demo_2026`) | Read-only check of 15 pages: page loads and API calls only, no button clicks and no language change. Business data before and after: `12/189/66/10/0/ar`, identical, and there was no write request. |
| **Clone** `via_marketplace_test_20261127` (container `via-analytics-test-postgres` :55462, Redis :56399/2, API :3222, web :3223) | A copy of DEMO restored from a read-only `pg_dump`. Every write operation ran here. |
| `via_analytics_test_20261127` (same container) | The project's existing API tests, in their own database. |

The development database and `C:\soft project` weren't touched. No browser was downloaded; only the installed Chrome and Edge were used.

## 3. Results by function
Legend: verdicts are final after retesting. Failures caused by my test scripts were corrected and rerun; they aren't counted as app defects.

### A. Stores and verification
| Function | API | UI (Chrome/Edge) | Evidence |
|---|---|---|---|
| Store list = DB (12), status filter ×7, search, cursor pagination, bad-input refusals | PASS | PASS | `a-stores.json`, UI-A1 |
| One-letter search: a clear message | PASS | PASS | UI-A2 |
| Store detail + suspension history; unknown ID → 404 | PASS | PASS | A-D*, `vendor-suspended.png` |
| Suspend: validation (code + reason 10–1000), Idempotency, 409 for a second suspension, 409 for a store that isn't ACTIVE, audit + outbox | PASS | PASS | A-S1..S17, UI-A3 |
| Effect of suspension: the store leaves discovery; its page shows "unavailable" with no products; the owner still sees their store | PASS | — | A-S8/S9/S10 (by design) |
| Reactivation and return to discovery and the storefront | PASS | PASS | A-S13..15, UI-A4 |
| Verification queue: Pending/Decided tabs, BRANCH/WAREHOUSE filter, matches DB | PASS | PASS | A-Q*, UI-A5 |
| Branch decision: stale revision refused, rejection without a reason refused, customer refused, reviewer approves, no second decision, audit | PASS | PASS (approval through the UI, Chrome) | A-V*, UI-A6 |
| Warehouse evidence | UNVERIFIED | UNVERIFIED | DEMO has none (0) |

### B. Offers and matching
| Function | API | UI | Evidence |
|---|---|---|---|
| Offer list (189), status, store, AR/EN search and hold filters | PASS | PASS | B-L*, UI-B1 |
| **HIDE hold:** removal from discovery, the storefront and the cart (`ITEM_NOT_PURCHASABLE`); the owner sees the reason; stale-revision restore refused; restore; audit | PASS | PASS | B-H1..H13, UI-B2/B3 |
| **REQUEST_CHANGES:** restore before a correction refused, owner correction, return, re-submission, restore | PASS | — (covered by the existing browser test, PASS) | B-C1..C8 |
| Canonical product: create, duplicate warning plus confirmation, edit, restrict/unrestrict, variants, split, merge (rules: matching required, MERGED is terminal) | PASS | PASS (create) | `b-offers-2/3/4.json`, UI-B4 |
| Canonical lifecycle and publish gates (variants, restricted category) | PASS with one loophole (M-03) | REVIEW | B-P6, B-P17, B-P18, UI-B5 |
| Rename requests: owner request → queue → reject/approve applies the names → no second decision | PASS | PASS | B-N*, UI-B6 |

### C. Supporting pages
| Function | API | UI | Evidence |
|---|---|---|---|
| Categories: create, duplicate warning, child, cycle refused, rename, restrict/unrestrict, delete refused when in use, two-step delete, audit | PASS with issues (M-04, M-05, M-06) | PASS / FAIL (UI-C3, UI-C5) | `c-support.json`, UI-C1..C6b |
| Brands: create, duplicate warning, rename, delete refused when in use, delete | PASS with one issue (M-09) | PASS | C-B*, UI-C7 |
| Collections: slug, draft not public, items, publish → HOME and audience placements (minimum 4 available products), reorder, publish window, archive/reopen, delete | PASS | PASS (create + add product) | C-C*, `c-support-3.json`, UI-C8 |
| Size guides: code, draft table, min>max and duplicate rows refused, publish, published version immutable, applicability, coverage, retire | PASS | PASS (create) | `c-support-2.json`, UI-C9 |
| Reported reviews: uphold hides publicly, dismiss keeps it, no second decision, leaves the queue | PASS | PASS | C-V*, UI-C10 |
| Hiding a review image | PASS in the existing test (27/27 once the setting is fixed) | UNVERIFIED in DEMO | No review images in DEMO, plus M-02 |
| Store performance: flag off → clear message; on → data (12); the reviewer is refused | PASS | PASS | C-F* |

### D. Cross-cutting
| Function | Result | Evidence |
|---|---|---|
| Permissions: visitor 401; customer/owner/reviewer 403 on every operation; the reviewer sees only the verification pages | PASS | A-R*, B-R*, C-R1, sweep "U-role" |
| AR (RTL), desktop, Chrome + Edge: all 17 pages, no API errors | PASS | `sweep-*` |
| **EN (LTR):** only 4 pages are translated | **FAIL (M-01)** | `*-en-arabic-lines.txt` |
| Phone 390px: 16/17 with no horizontal scroll | PARTIAL (M-10) | `*-phone.png` |
| No 5xx during the UI operations | PASS | UI-Z |
| DEMO read-only: 15 pages load, data unchanged | PASS | `demo-readonly/` |

## 4. Issues and proposed fixes
| # | Severity | Type | Issue | Proposed fix |
|---|---|---|---|---|
| **M-01** | **MAJOR** | App | **13 of 17 pages are Arabic only** (no `t()`): store detail, verification detail, canonical products and their detail, rename requests, categories, brands, collections and their detail, size guides and their detail, reviews, store performance. In English, the interface stays Arabic inside an LTR layout. Only the store list, verification queue, offer list and offer detail are translated. | Move the text to translation files (same approach as `offerModerationText`/`adminStoreVerificationText`). |
| **M-02** | **MAJOR** | **DEMO environment setting** (not code) | `API_PUBLIC_BASE_URL=http://127.0.0.1:3212` without `/api/v1`, and `via-acceptance-demo.ps1` enforces that value. The app builds review image links from it (`reviewMediaUrl`), so **every review image link is 404** (public and admin moderation view). Proved by `pd3-reviews`: 23/27 with the DEMO value, 27/27 with `/api/v1`. It's latent today only because DEMO has no review images. | Change the DEMO setting to `.../api/v1` and update the wrapper check (`.env.demo.local` + `via-acceptance-demo.ps1`). |
| M-03 | MINOR | App (lifecycle rule) | A canonical product can go **DRAFT → ARCHIVED → PUBLISHED**, skipping the review and the "at least one variant" gate. Proved with a product published with 0 variants, and the "Archive" button appears on DRAFT in the interface. | Allow ARCHIVED → PUBLISHED only for a product that was published before (or apply the same gate). Needs a business decision. |
| M-04 | MINOR | App | Categories accept **empty names**: the API on create, and the interface on edit (the Save button doesn't check). An empty row appears in the list. | Validate `trim()` in the DTO/controller, and disable Save on edit when a field is empty. |
| M-05 | MINOR | App | Deleting a category that has children **moves its children to the top level** without warning (FK `SET NULL`). | Refuse deletion when children exist (like `CATEGORY_IN_USE`), or warn explicitly. |
| M-06 | MINOR | App | **The restriction reason** (categories and canonical products) is returned only at the moment of restricting. After a reload the admin sees just the "مقيَّد" (restricted) badge, never the reason. | Return `restriction_reason` on the admin read only, and show it. |
| M-07 | MINOR | App | Duplicate **canonical variants** with the same attributes are accepted, and they then block any merge into that product (`MERGE_VARIANT_UNMATCHED`). | Refuse a variant whose `structural_attributes` match an existing one. |
| M-08 | MINOR | App | **DRAFT canonical products are visible to visitors** (`GET /canonical-products` and `GET /canonical-products/:id` without a session). | Show only PUBLISHED to anyone who isn't an admin. |
| M-09 | MINOR | App | Renaming a brand to the name of an existing brand is accepted, although creation warns about duplicates. | Apply the same duplicate check on rename. |
| M-10 | MINOR | App | The **collection detail page overflows on phones** (399px on 360/390). The project's own test `admin-collections-pd5b` confirms it, in Chrome and Edge. | Fix the field widths in the edit form. |
| M-11 | MINOR | App (usability) | **No search, filters or pagination** in canonical products (144+), categories (66) or brands. | Add a search box at least, plus pagination for canonical products. |
| C-01 | COSMETIC | App | The store performance page logs a 404 in the console while the feature is off (the page itself shows a clear message). | Treat `FEATURE_DISABLED` as an expected state without a logged error. |
| C-02 | COSMETIC | App | Rows in the "Decided" verification tab lead to "no pending evidence"; the evidence behind a decision can't be reviewed. | A business decision: read-only view, or no link. |

**Behaviour accepted as design (needs a business decision if you want it changed):**
- Publishing an empty collection is allowed, but it doesn't appear publicly with fewer than 4 available products.
- A DRAFT product can be added to a collection, but it's hidden publicly.
- Renaming a retired size guide is allowed.
- The page of a suspended store stays up as "unavailable".

## 5. DEMO data gaps (not app defects)
DEMO has none of the following:
- Platform holds on offers, rename requests, collections, size guides or their requests, review images, flag rows, or warehouse evidence.
- Category hierarchy: all 66 categories are at the top level.
- Canonical products in DRAFT or ARCHIVED: all 144 are PUBLISHED.

So these pages appear **empty** in DEMO. Their full lifecycles were tested on the clone instead. To make the demo more convincing, the DEMO seed should include examples of each one.

## 6. The project's existing tests
- **API (11 suites, `via_analytics_test_20261127`):** 266/271.
  - `pd3-reviews`: 23/27 → **27/27** after fixing the setting (M-02). The cause is the environment, not the code.
  - `sprint27-product-taxonomy`: 1 failure that reproduces (a public product's options show an out-of-stock size). That's customer browsing, outside this phase; recorded in FOLLOW-UP-NOTES (N-04).
- **Browser (5 suites, Chrome + Edge, against the clone):** 52/54. Both failures are M-10 (collection detail overflow).

## 7. Files
- `scripts/`: API tests (`a-*`, `b-*`, `c-*`), interface tests (`ui-*`), the DEMO read-only check (`demo-readonly.cjs`). They read credentials from the private file outside Git and contain no passwords.
- `results/`: every JSON result, run logs, screenshots per browser (`sweep-*`, `actions-*`, `actions2-*`, `demo-readonly/`), and the Arabic lines found in English mode (`*-en-arabic-lines.txt`).
- `existing-tests/`: logs of the project's tests, plus the Playwright traces (session tokens for test accounts on the clone only).

## 8. State left behind
- The clone `via_marketplace_test_20261127` holds the test data (stores/offers/test products, a temporary category with an empty name, collections, guides). It's kept, as is `via_analytics_test_20261127`.
- Database backups are in `C:\fpwt\via-analytics-test\db-dump\`.
- The test containers are paused, and the test servers are stopped.
- DEMO business data is unchanged.
