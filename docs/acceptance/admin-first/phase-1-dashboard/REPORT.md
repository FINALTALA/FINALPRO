# Phase 1: Admin Dashboard: final report

- **Result:** PASS, approved by the owner on 2026-11-27.
- **Environment:** VIA DEMO only. Web 127.0.0.1:3213, API :3212, database `via_acceptance_demo_2026` (:55442), Redis :56389/1.
- **Not touched:** the development database and the `C:\soft project` environment.
- **Not committed:** the changes are in the working tree of `C:\fpwt\FINALPRO-v1-local` (branch `feat/homepage-v1-updates`), alongside earlier uncommitted work that belongs to someone else.

## Defects fixed

| # | Problem | Fix | Result |
|---|---|---|---|
| D15 | When the approvals summary failed to load, the panel stayed a skeleton forever | A clear message and a Retry button | PASS in Chrome + Edge |
| D16 | A server error during the permission check showed an admin "this page is for platform staff only" (in Arabic even in the English interface) | `useAdminGate("ANY", { reportErrors: true })`: an error with Retry, kept separate from "no permission". Translated text. | PASS in Chrome + Edge, AR + EN |
| D17 | In English, the descriptions of the 24 shortcuts stayed in Arabic | English descriptions in `adminNavText.ts` | PASS |
| — | Activity events showed as raw codes (`user.login`) | Arabic/English names (`auditActionText.ts`). The Audit Log and the events shown are unchanged. | PASS |

## Changed files (`C:\fpwt\FINALPRO-v1-local`)
- `apps/web/src/app/admin/page.tsx`
- `apps/web/src/lib/analyticsText.ts` (new keys: `an.approvals_failed`, `an.gate_failed`, `an.hub_forbidden`, `an.my_account`)
- `apps/web/src/lib/adminNavText.ts` (`admin.desc.*` keys)
- `apps/web/src/lib/auditActionText.ts` (new)
- `apps/api/scripts/seed-via-acceptance-commerce.ts` (DEMO data consistency)
- Copies of these files from before the change: `source-backup-before-fix/`

## DEMO data correction
- **Rows fixed:**
  - 4 COMPLETED orders without `completedAt`: date set, plus `pickedUpAt` for the 2 pickup orders.
  - The lines of 16 cancelled orders: `cancelledAt` = one hour after the order was placed.
- **Repeatable:** `seed-via-acceptance-commerce.ts` now creates new commerce orders correctly, and ends with an idempotent consistency step. Run it with `via-acceptance-demo.ps1 -Action Commerce`; it was run 3 times with identical results.
- **Backups of the rows before the change:** `data-backups/`
- **Figures after the change:** GMV 4,925.00 · completed orders 32 · cancelled lines 16 · orders 94
- **Remaining notes:** see `../FOLLOW-UP-NOTES.md` (N-01, N-02)

## Tests
- **Type check:** `tsc --noEmit` on the web app passes.
- **Lint:** ESLint on the changed files passes.
- **Post-fix check** (`scripts/ui3.cjs`): 11/11 PASS in Chrome and 11/11 PASS in Edge, covering AR + EN and phone width 390px.
- **Full regression** (`scripts/ui1.cjs`): no new failures. The 5 remaining non-PASS items come from the test script, not the app:
  - The "404" check matched text on the Audit Log page; the page works.
  - Store performance is disabled by design and says so.
  - In the old script, D14 used a wrong selector and D17 changed the language through localStorage. Both were verified with the real methods in `ui3.cjs`.
  - D20: the customer sees "you don't have access to this workspace", which is correct.
- **Existing tests on a separate database** (`via_analytics_test_20261127`):
  - API `analytics-4.e2e-spec.ts`: 7/7 PASS.
  - Browser `analytics-4.spec.ts`: 8/8 PASS on the second run. The first run was 7/8 because the dev server's first compile of `/admin/analytics` took 6.1 s, over the test's 5 s limit.

## Folder contents
| Folder | Contents |
|---|---|
| `screenshots/run1`, `run2-partial`, `run3` | Before the fix (pre-fix runs) |
| `screenshots/chrome-2`, `msedge-2` | Focused checks before the fix |
| `screenshots/after-chrome`, `after-msedge` | After the fix |
| `screenshots/regress-chrome`, `regress-edge` | Full regression after the fix |
| `results/` | Run logs, API responses, the list of audit events |
| `playwright-results/` | Trace of the first `analytics-4.spec.ts` run (the timeout) |
| `scripts/` | Test scripts and the Playwright config |

The scripts read account credentials from `C:\fpwt\via-acceptance-demo\docs\demo-scenarios.json` (private, outside Git) and contain no passwords. They write their output next to themselves; when rerunning, copy them to a separate working folder.

## Lessons for the next phases
- Admins pass through `/workspaces/enter` after signing in. The workspace token is kept per tab.
- The language button saves the preference to the account (`PATCH /customers/me`). Every test that changes the language must switch it back. The test admin `+970560000004` was restored to `ar`.
- The Next.js dev badge covers the language button in English mode (dev only), so send the click to the button directly (`dispatchEvent`).
