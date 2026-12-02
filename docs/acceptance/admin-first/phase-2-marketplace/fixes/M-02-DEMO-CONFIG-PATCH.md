# M-02: DEMO configuration patch (prepared, NOT applied)

Status: ready to apply when DEMO deployment is approved. DEMO wasn't modified or restarted.

## Root cause
`reviewMediaUrl()` (`apps/api/src/reviews/review-media.util.ts`) builds review image links as `${API_PUBLIC_BASE_URL}/review-media/<id>` and expects the address to include `/api/v1` (the default is `http://localhost:<port>/api/v1`). DEMO sets the address without `/api/v1`, and the wrapper enforces that value, so every review image link returns 404.

## Both changes must be applied together
If only one changes, `via-acceptance-demo.ps1` refuses to run (Verify/Start).

1. `C:\fpwt\via-acceptance-demo\.env.demo.local` (line 6, outside Git):
   ```diff
   -API_PUBLIC_BASE_URL=http://127.0.0.1:3212
   +API_PUBLIC_BASE_URL=http://127.0.0.1:3212/api/v1
   ```
2. `apps/api/scripts/via-acceptance-demo.ps1` (line 86, the endpoint check):
   ```diff
   -... -or $config.API_PUBLIC_BASE_URL -cne 'http://127.0.0.1:3212' -or ...
   +... -or $config.API_PUBLIC_BASE_URL -cne 'http://127.0.0.1:3212/api/v1' -or ...
   ```

## Apply (after approval)
1. Apply both changes.
2. Run `via-acceptance-demo.ps1 -Action Verify` (read-only).
3. Run `-Action Stop`, then `-Action Start` (restarts the DEMO API so it reads the new value). No data changes.
4. Check: an API response that contains a review image link starts with `http://127.0.0.1:3212/api/v1/review-media/`.

## Already verified on the isolated environment
- The test settings (`C:\fpwt\via-analytics-test\private\env*.sh`) were corrected to `.../api/v1`.
- `pd3-reviews` (27 checks) and a real image upload: see `FIX-REPORT.md`.
