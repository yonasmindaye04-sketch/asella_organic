# Next release — agreed work

Work that is agreed but deliberately not in the current deployed build.
Each item ships as its own release: build, full suite, new zips, DEPLOY.md.

## 1. Bump `react-router-dom` 7.18.2 → 7.18.7

**Why.** Dependabot reports two advisories on the default branch (1 high,
1 moderate), both in `react-router` 7.18.2, fixed in 7.18.7:

- GHSA-2rq8-3rm6-2w8f — unauthenticated DoS via route-manifest expansion
  during SSR document rendering
- GHSA-qhgm-jj2j-75wj — prototype pollution in the vendored turbo-stream
  deserializer
- plus the XSS-in-`meta`-refresh, `redirect()` tab bypass, Origin-CSRF and
  `matchPath` ReDoS advisories published in the same range

**Reachability today:** low. The app is a client-only SPA (`BrowserRouter`,
static `<Routes>`, no loaders/actions/`redirect()`/SSR), so the SSR and
data-router code paths do not execute. The bump is hygiene, not an incident.

**Change:**

```bash
npm install react-router-dom@7.18.7 --workspace=frontend
```

**Checks before packaging:**

- [ ] `npm ls react-router-dom react-router --workspace=frontend` shows one
      deduped 7.18.7
- [ ] `npm audit --omit=dev` is clean
- [ ] frontend suite (currently 14 files / 115 tests) passes
- [ ] backend unit suite (34 suites / 543 tests) passes — router is frontend-only,
      included as the release gate
- [ ] `npx tsc --noEmit` and `eslint` clean in both workspaces
- [ ] `npm run build --workspace=frontend` — `postbuild` regenerates SRI, the
      `STABLE_ASSETS` versions, the CSP check and `sw.js` CACHE_VERSION;
      `npm run build --workspace=backend` for the bundle
- [ ] built `index.html` references resolve (fonts, assets) and no `.htaccess`
      is inside the frontend zip
- [ ] release folder `asella-organic-<shortsha>` with both zips, hashes and
      `DEPLOY.md`; deploy is frontend + backend together, then restart
- [ ] smoke: dashboard loads, Order Tracking drawer, one order status change,
      POS/terminal login

**Rollback:** previous release folder stays untouched; see its `DEPLOY.md`.
