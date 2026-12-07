# Findings register — Asella Organic

Live register of confirmed security findings. New findings are added at the
bottom of the "Open" table with the next free `ASE-YYYY-NNN` ID.

**Status values:** Open · In progress · Fixed · Accepted (with an expiry) · Retest

**Source documents:** [`../SECURITY_REVIEW.md`](../../SECURITY_REVIEW.md) ·
[`../ZAP_MITIGATION_PLAN.md`](../../ZAP_MITIGATION_PLAN.md) ·
[`../TEST_PLAN.md`](../TEST_PLAN.md)

---

## Latest verification

**Run:** 2026-11-26 · **Target:** local development instance
(`http://localhost:3001`) · **Mode:** active, writes enabled ·
**Result:** 137 checks — 96 pass, 21 fail, 14 warn, 6 skip.

| Suite | Checks | Pass | Fail | Warn | Skip |
|---|---:|---:|---:|---:|---:|
| preflight | 12 | 11 | 0 | 0 | 1 |
| passive-headers | 24 | 17 | 0 | 4 | 3 |
| auth-matrix | 26 | 9 | 13 | 3 | 1 |
| jwt-probes | 14 | 10 | 0 | 3 | 1 |
| telegram-initdata | 12 | 11 | 1 | 0 | 0 |
| order-logic | 21 | 13 | 6 | 2 | 0 |
| upload-probes | 15 | 13 | 1 | 1 | 0 |
| exposure-probes | 13 | 12 | 0 | 1 | 0 |
| **All** | **137** | **96** | **21** | **14** | **6** |

The static scan is reported separately: 12 checks — 2 pass, 6 fail, 1 warn,
3 skip (gitleaks, Semgrep, and Trivy are not installed locally).

The suite was executed against a local clone of the application to confirm the
checks behave correctly before they are pointed at staging. Findings
ASE-2026-001, -002, -006, -007, -008, -009, -010, -013, -014, -015, and -017
were reproduced live and are now confirmed rather than inferred from source
review. ASE-2026-003 and ASE-2026-004 are confirmed by the static scan and by
inspecting the working tree.

**Corrections made after an independent review of the write-ups:**

- ASE-2026-026 originally recorded 27 bits of order-id entropy. That figure
  came from a faulty estimator in ASE-BUSL-22 that classified a hex suffix as
  base 10 whenever it contained a digit. The true value is **32 bits**
  (`randomId(4)` is four random bytes). The estimator is fixed, the check now
  passes, and the finding has been re-scoped to Low.
- ASE-2026-022 was originally asserted from source reading. It has since been
  confirmed with a raw byte capture showing the replayed body begins with
  `0x22` (`"`) where the original begins with `0x7B` (`{`).
- ASE-2026-023 was originally asserted from source reading. It has since been
  confirmed empirically: three consecutive `POST /api/auth/refresh` calls with
  one token each returned 200 and each issued a fresh access token.

**False positives in the test suite itself** were found and fixed before the
findings above were accepted:

- The JWT probes replayed the session cookie alongside every forged token, so
  `alg=none`, tampered, and expired tokens all appeared to be accepted. The
  probes are now Bearer-only and are gated on a positive control.
- The exposure probe treated the SPA catch-all response as an exposed file.
  It now compares each response against the shell the server actually serves,
  and is verified against a target that does expose `/package.json`.
- A denied expected role was graded as a failure. A denial is not
  exploitable, so it is now a warning meaning the route was not exercised.
- The idempotency replay body is double-encoded, so order-id comparisons
  silently failed and two findings were reported against the wrong cause.

**Status since that run (2026-11-28).** Twenty-seven findings have been fixed
since the verification run above - ASE-2026-001, -002, -003, -006, -007, -008,
-009, -010, -011, -012, -013, -014, -015, -016, -017, -018, -019, -020, -021,
-022, -023, -024, -026, -027, -028 and -029. The pull request each fix landed in,
and the regression test that covers it, are listed in the "Fixed" table below.

ASE-2026-004 and ASE-2026-005 stay open: both are operations tickets rather
than code changes (rotate the Google service-account key; rotate the
credentials that are in the git history and then rewrite it).

---

## Open

| ID | Severity | Finding | Test | Owner | Target | Status |
|---|---|---|---|---|---|---|
| ASE-2026-004 | Critical | A Google service-account private key is present on disk in the working directory | ASE-SC-10 | Operations | Immediate | In progress |
| ASE-2026-005 | Critical | Plaintext credentials were committed and removed from the working tree, but remain in git history | ASE-SC-10 | Engineering | Immediate | In progress |

---

## Accepted

| ID | Severity | Finding | Justification | Compensating control | Owner | Expires |
|---|---|---|---|---|---|---|
| _(none)_ | — | — | — | — | — | — |

---

## Fixed

| ID | Severity | Finding | Fixed on | Verified by |
|---|---|---|---|---|
| ASE-2026-001 | Critical | Order `unit_price` is accepted from the client and drives the total, revenue reporting, and affiliate commission | PR #3 - 2026-11-28 | PR #3 - `backend/tests/integration/order-pricing.test.ts` (7 cases) |
| ASE-2026-002 | Critical | `tech_support` bypasses every `authorise()` check, making it an effective superadmin | PR #2 - 2026-11-28 | PR #2 - `backend/tests/unit/authorise-tech-support.test.ts` (11), `backend/tests/integration/tech-support-rbac.test.ts` (18) |
| ASE-2026-003 | Critical | `JWT_SECRET` has a built-in default; if the variable is unset, the application starts with a published secret | PR #1 - 2026-11-27 | PR #1 - `backend/tests/unit/jwt-secret.test.ts`, `backend/tests/unit/env-boot-guard.test.ts` |
| ASE-2026-006 | High | `idempotencyMiddleware` runs before authentication, so keys are global and cached login responses include tokens | PR #3 - 2026-11-28 | PR #3 - `backend/tests/integration/idempotency-scope.test.ts` (8 cases) |
| ASE-2026-007 | High | A correctly signed Telegram initData payload without `auth_date` is accepted and never expires | PR #4 - 2026-11-28 | PR #4 - `backend/tests/unit/telegram-auth.test.ts` |
| ASE-2026-008 | High | Concurrent `Delivered` transitions can both succeed, risking double stock deduction and double commission | PR #4 - 2026-11-28 | PR #4 - `backend/tests/integration/order-status-concurrency.test.ts` (6 cases) |
| ASE-2026-009 | High | The idempotency key check is not atomic, so parallel retries can create duplicate orders | PR #4 - 2026-11-28 | PR #4 - `backend/tests/integration/idempotency-race.test.ts` (3 rounds of 8 parallel requests) |
| ASE-2026-010 | Medium | The rate limiter keys on a client-supplied `X-Forwarded-For` header | PR #5 - 2026-11-28 | PR #5 - `backend/tests/integration/rate-limit-spoofing.test.ts` (3 cases) |
| ASE-2026-011 | Medium | Non-production CORS trusts any `*.ngrok.io` and `*.trycloudflare.com` origin | PR #5 - 2026-11-28 | PR #5 - `backend/tests/unit/origins.test.ts` (10 cases) |
| ASE-2026-012 | Medium | `require2FA` only enforces a second factor when the caller's own account has one enrolled | PR #2 - 2026-11-28 | PR #2 - `backend/tests/unit/2fa.test.ts`, `backend/tests/integration/tech-support-rbac.test.ts` |
| ASE-2026-015 | Medium | Public order tracking returns the customer's phone, address, and internal notes | already fixed in `a26dbd7` - verified 2026-11-28 | Verification against `main`: `GET /api/orders/track/:id` returns `maskPhone()`, `coarsenLocation()` and `stripReceiptFromNotes()` output |
| ASE-2026-022 | Medium | An idempotency replay returns a double-encoded body, so the client receives a JSON string instead of the response object | PR #3 - 2026-11-28 | PR #3 - `backend/tests/integration/idempotency-scope.test.ts` (replay body is parsed back to an object) |
| ASE-2026-024 | Medium | Login responses omit `Cache-Control: no-store`, so a shared cache may retain them | PR #5 - 2026-11-28 | PR #5 - `backend/tests/integration/auth-cache-control.test.ts` (3 cases) |
| ASE-2026-013 | Medium | The public catalog exposes exact `inventory_quantity` for every product | PR #9 - 2026-11-28 | PR #9 - `backend/tests/integration/public-catalog.test.ts` (15 cases) |
| ASE-2026-014 | Medium | Archived products are enumerable by anyone via `GET /api/products?active=false` | PR #9 - 2026-11-28 | PR #9 - `backend/tests/integration/public-catalog.test.ts` (15 cases) |
| ASE-2026-016 | Medium | Twelve Telegram Mini App route handlers return raw `err.message`, which leaks SQL fragments | PR #9 - 2026-11-28 | PR #9 - `backend/tests/integration/error-disclosure.test.ts` (12 cases) |
| ASE-2026-025 | Medium | Oversized and malformed uploads return 500 instead of a 4xx, because the multer errors are not mapped | PR #9 - 2026-11-28 | PR #9 - `backend/tests/integration/error-disclosure.test.ts` (12 cases) |
| ASE-2026-017 | Medium | Orders are accepted above available stock; stock is only deducted at fulfilment | PR #11 - 2026-11-29 | PR #11 - `backend/tests/integration/stock-reservation.test.ts` (7 cases) |
| ASE-2026-018 | Medium | Changing a password does not revoke outstanding access tokens | PR #10 - 2026-11-29 | PR #10 - `backend/tests/integration/session-lifecycle.test.ts` (6 cases) |
| ASE-2026-023 | Medium | Refresh tokens are not single-use; the same token can be exchanged for a new session twice | PR #10 - 2026-11-29 | PR #10 - `backend/tests/integration/session-lifecycle.test.ts` (6 cases) |
| ASE-2026-019 | Medium | The affiliate login path has no dedicated affiliate login, so affiliates authenticate through the staff endpoint | PR #12 - 2026-11-30 | PR #12 - `backend/tests/integration/affiliate-login.test.ts` (7 cases), `frontend/tests/services/affiliateLogin.test.ts` (4 cases) |
| ASE-2026-020 | Low | `two_factor_secret` is stored in plaintext | PR #13 - 2026-11-30 | PR #13 - `backend/tests/unit/secret-box.test.ts` (14 cases), `backend/tests/integration/two-fa-encryption.test.ts` (7 cases) |
| ASE-2026-021 | Low | Password-reset "used token" tracking is in-process and wiped every 20 minutes, so tokens can be replayed across restarts | already fixed in `2dc88ef` - verified 2026-11-30; hardened in PR #14 | PR #14 - `backend/tests/integration/password-reset.test.ts` (6 cases) |
| ASE-2026-027 | Low | Access tokens carry no `iss` or `aud` claim, so a token from another environment is accepted | PR #15 - 2026-11-30 | PR #15 - `backend/tests/integration/token-audience.test.ts` (6 cases) |
| ASE-2026-028 | Low | Unknown routes fall back to the SPA shell with a 200, so scanners and clients cannot distinguish a missing route from a page | PR #15 - 2026-11-30 | PR #15 - `backend/tests/unit/spa-routes.test.ts` (6 cases), `backend/tests/integration/spa-fallback.test.ts` (4 cases) |
| ASE-2026-026 | Low | Order identifiers carry exactly 32 bits of entropy, the bare minimum for an identifier that gates customer PII | PR #16 - 2026-11-30 | PR #16 - `backend/tests/integration/order-tracking-token.test.ts` (10 cases), `frontend/tests/utils/tracking.test.ts` (6 cases) |
| ASE-2026-029 | Low | Bulk/franchise orders had no audited way to record a negotiated line price, so the only way to change one was to edit the catalogue or accept a client-supplied price | 2026-12-04 - `backend/db/sql/072_order_line_price_override.sql` | `backend/tests/integration/order-item-price-override.test.ts` (27 cases), `frontend/tests/components/OrderTracking.test.tsx` (25 cases), `frontend/tests/components/BulkOrdersPage.test.tsx` (6 cases), `frontend/tests/components/OrderForm.test.tsx` (2 cases) |
| ASE-2026-031 | Medium | Bulk/franchise identity lived only in `orders.notes`, so the first status update erased it; the order then lost its negotiated-price panel and could never be repriced | 2026-12-04 - `backend/db/sql/073_order_franchise_type.sql` | `backend/tests/integration/order-item-price-override.test.ts` (27 cases), `backend/tests/unit/order-routing.test.ts` (36 cases), `frontend/tests/components/OrderTracking.test.tsx` (25 cases), `frontend/tests/components/OrderForm.test.tsx` (2 cases) |
| ASE-2026-032 | Low | The staff leaderboard reported every order a person had entered and summed every total that was not Cancelled, so Pending, In Transit, Issue and Returned orders all read as revenue; the morning briefing counted them too and took "yesterday" from the UTC clock, so at 08:00 Addis it reported a day that stopped three hours early | 2026-12-07 - `backend/src/routes/staff.ts`, `backend/src/lib/telegram.ts`, `backend/src/server.ts` | `backend/tests/integration/staff-performance.test.ts` (6 cases), `backend/tests/unit/telegram-lib.test.ts` (53 cases), `frontend/tests/components/EmployeePerformance.test.tsx` (2 cases) |

---

## Detail

### ASE-2026-032 — Sales figures counted orders that were never sales

**Severity:** Low · **Status:** Fixed

**Where:** `GET /api/staff`, `GET /api/staff/:id/performance`, `sendMorningBriefing`

`orders_placed_count` counted every order a person had entered, whatever its
status, and `revenue_generated` summed every total that was not `Cancelled`.
A Pending order, an In Transit order, an order returned by a customer and an
order raised as an issue were therefore all reported as revenue, and the
drill-down could not say which part of the figure had actually been delivered.
`recent_orders` was worse: it credited anyone who appeared in
`order_status_history.changed_by`, so whoever cancelled an order or marked it
as an issue saw it listed as their own work.

The morning briefing had the same counting rule plus a second problem. It took
"yesterday" from `new Date().toISOString()`, which is the UTC date, while the
cron fires at 08:00 Addis time (05:00 UTC). Ethiopia is UTC+3 with no daylight
saving, so the window it reported ended at 03:00 Addis — three hours before the
business day it claimed to describe — and it printed the raw float
`ETB 325802.4`. "Pending now" only counted `status = 'Pending'`, ignoring every
other open status and soft-deleted orders.

**Fix**

- A sale is any order that was not cancelled, returned or raised as an issue.
  It is counted once, split into delivered and still open, and the same split
  is reported by value (`delivered_value`, `open_value`).
- Diagnostics stay available without inflating anything: `cancelled_or_issue`
  counts problem orders, `of_which_delivered` counts deliveries including
  orders the person never sold, and `window_extended_days` states whether the
  call-centre drill-down reached back two extra days.
- `recent_orders` excludes problem orders and names `entered_by`, so an order
  someone only touched after it went wrong is no longer read as their sale.
- The briefing counts on the Addis calendar day (`DATE(DATE_ADD(created_at,
  INTERVAL 3 HOUR))`, taken from the stored UTC value so the session time zone
  cannot shift it), uses the same sale rule, lists the open backlog across all
  live statuses and the problem count apart, and names the day it covers.
  It is sent once per day and slot with a readable idempotency key.
- The leaderboard leaves the delivery team out: a driver handles other people's
  orders and never sells one.

**Verified by:** `backend/tests/integration/staff-performance.test.ts` (6 cases),
`backend/tests/unit/telegram-lib.test.ts` (53 cases, briefing text and Addis
day boundaries included), `frontend/tests/components/EmployeePerformance.test.tsx`
(2 cases).

### ASE-2026-001 — Client-controlled order pricing

**Severity:** Critical · **Status:** Fixed

**Fixed in:** PR #3 (2026-11-28). Verified against `main`; the regression test that
covers it is listed in the "Fixed" table above.

`CreateOrderSchema` accepts `unit_price` with `z.coerce.number().min(0)`, and
`POST /api/orders` computes `total` from it. `resolveOrderItems()` copies the
client value through as `unitPrice` while resolving only `unitCost` from the
catalogue. The order total drives revenue reporting and the
`trg_order_delivered_commission` trigger.

**Reproduction**

```bash
curl -X POST "$SECURITY_TARGET/api/orders" \
  -H 'Content-Type: application/json' \
  -H "Origin: $SECURITY_TARGET" \
  -d '{"customer_name":"Price Probe","phone":"+251900000042","city":"Addis Ababa",
       "location":"Probe","source":"other","order_type":"delivery",
       "items":[{"name":"Any product","package_size":"250g","quantity":1,"unit_price":0.01}]}'
```

A `total` of `0.01` confirms the issue.

**Fix:** remove `unit_price` from the request schema and resolve
`products.price` inside the order transaction. This is a pricing behaviour
change, so it needs its own test pass over checkout and affiliate attribution.

**Rollout note.** This fix must ship in lockstep with affiliate commission
recalculation. Orders created while the client-controlled price was accepted
are recorded against the price the client sent, and the commission trigger
fires on that value. Re-pricing historical orders silently will underpay
affiliates whose orders were correctly priced but no longer match
`products.price`; decide explicitly how to reconcile them before changing
the schema. Ship with ASE-2026-006 in the same pull request.

**Regression test:** ASE-BUSL-11, ASE-BUSL-15, ASE-BUSL-10.

---

### ASE-2026-002 — `tech_support` is a superadmin

**Severity:** Critical · **Status:** Fixed

**Fixed in:** PR #2 (2026-11-28). Verified against `main`; the regression test that
covers it is listed in the "Fixed" table above.

`backend/src/middleware/auth.ts` short-circuits `authorise()` for the
`tech_support` role before the role list is checked. The role can be assigned
through `POST /api/staff`, which an admin can reach.

**Impact:** a support account can read the order book, customer PII, stock
valuation, audit logs, and referral configuration, and can change roles.

**Fix:** remove the bypass and list `tech_support` explicitly on the routes it
needs. If the support role genuinely needs broad access, issue it as a
temporary elevation with an expiry and an audit record, not a permanent flag.

**Rollout note.** This is the widest blast radius of the Criticals. Before
deploying, audit which accounts hold the `tech_support` role in production and
decide what each of them actually needs. Removing the bypass will revoke
access that support tooling may be relying on today, and it will fail closed
rather than open, so it is a deliberate breaking change rather than an
incident. Announce it to anyone who holds the role.

**Regression test:** ASE-ATHZ-20.

---

### ASE-2026-003 — Default JWT secret

**Severity:** Critical · **Status:** Fixed

**Fixed in:** PR #1 (2026-11-27). Verified against `main`; the regression test that
covers it is listed in the "Fixed" table above.

`backend/src/config/env.ts` gives `JWT_SECRET` a default value. If the
environment variable is absent, the application starts and signs tokens with a
secret that is published in the repository.

**Fix:** remove the default, refuse to start when `JWT_SECRET` is unset, and
require at least 32 characters of generated entropy. Rotate the secret and
invalidate outstanding sessions when this ships.

**Rollout note.** This is an operations change as much as an engineering one.
Rotating the secret invalidates every issued session, so staff and any
integration holding a token will need to re-authenticate. Schedule it for a
maintenance window with an explicit rollback, and confirm which integrations
authenticate with a long-lived token before the rotation rather than after.

**Regression test:** ASE-SESS-16, ASE-SC-02.

---

### ASE-2026-004 — Service account key on disk

**Severity:** Critical · **Status:** Open

`asella-organic-web-afd3fbe2eab3.json` exists in the working directory with a
live Google service-account private key. It is gitignored, but it is still a
plaintext credential on a developer machine and on any deploy host.

**Fix:** rotate the key in Google Cloud, delete the local copy, and serve the
credential from a secret manager or an environment variable at runtime.

**Rollout note.** This is an operations ticket, not a code change. The key
and the storage path have to be swapped together — rotating in Google Cloud
without deploying the new path breaks whichever service is reading the
credential. Check what the key is actually used for before rotating, so the
replacement is provisioned with the same scopes.

**Progress 2026-11-28.** The key was confirmed live (OAuth exchange `200`,
Sheets read `200`) and is used by `backend/src/lib/sheets.ts` with the
`spreadsheets` scope. It is stored in the JSON file and duplicated in `.env`
(`GOOGLE_SERVICE_ACCOUNT_JSON` and `GOOGLE_PRIVATE_KEY`), so deleting the file
alone is not sufficient. Rotation could not be performed from the build
environment: `gcloud` is absent, there is no ADC, and the IAM API is disabled
in the project. Runbook: `security/runbooks/ASE-2026-004-gcp-key-rotation.md`;
helper: `security/scripts/swap-gcp-key.ps1`; verifier:
`security/scripts/verify-gcp-key.mjs`. Key
`afd3fbe2eab34944f89c9a9a588d86aeecf69aee` remains active until the
replacement is deployed and verified. A dangling copy of the key in the local
git object database was purged.

---

### ASE-2026-005 — Credentials in git history

**Severity:** Critical · **Status:** Open

Seed scripts and helper scripts containing plaintext passwords were removed
from the working tree but remain in the git history. Deleting a file does not
change a password.

**Fix, in order:** confirm whether the passwords still work against
production and rotate them; then rewrite the history with `git filter-repo`
or BFG if the repository is private and nobody depends on the commit hashes.
The history rewrite is disruptive and is a separate decision.

**Progress 2026-11-28.** Four dangling or reflog-held credential objects were
purged from the local object database: a full `.env` (DB, JWT, refresh-token,
Telegram, SMTP and Google secrets), an old Apps Script containing a Telegram
bot token, an env file with DB/refresh/webhook secrets, and a dangling copy of
the service-account JSON. Reflogs were expired, the object database was
repacked and pruned, `git fsck` is clean, and all 128 refs are unchanged. No
history rewrite or force-push was performed. **Still open:** the hardcoded
admin password in `backend/create-admin-local.js` and the Telegram bot token in
`report.md` remain in reachable `origin/main` history. Purging those requires a
history rewrite plus force-push, and both credentials must be rotated first.

**Regression test:** ASE-SC-10 (gitleaks over the full history).

---

### ASE-2026-006 — Global idempotency keys and cached login responses

**Severity:** High · **Status:** Fixed

**Fixed in:** PR #3 (2026-11-28). Verified against `main`; the regression test that
covers it is listed in the "Fixed" table above.

`idempotencyMiddleware` is mounted before authentication, so `req.user` is
always undefined and every key is stored with `user_id = NULL`. The middleware
caches the whole response body, including the access and refresh tokens
returned by `POST /api/auth/login`.

**Impact:** a key collision returns another client's cached response. A
replayed login key returns a previously issued token.

**Confirmed 2026-11-26.** A second client reusing a key received the first
client's cached order rather than creating its own (ASE-BUSL-18). A replayed
login key returned a body containing a valid access token, and that token
opened a working session against `GET /api/auth/me` — the suite reports this
as `replayedTokenOpensSession: true` (ASE-SESS-04). Because the key namespace
is global, any client that guesses or reuses a key can obtain a session for
another user.

**Fix:** scope keys to the authenticated principal, skip `/api/auth/*`
entirely, and stop persisting response bodies for authentication routes.

**Regression test:** ASE-SESS-04, ASE-BUSL-18.

---

### ASE-2026-007 — Telegram initData without `auth_date`

**Severity:** High · **Status:** Fixed

**Fixed in:** PR #4 (2026-11-28). Verified against `main`; the regression test that
covers it is listed in the "Fixed" table above.

`validateTelegramInitData` only applies the freshness window when
`authDate > 0`. A signed payload with no `auth_date` passes verification and
never expires.

**Fix:** require `auth_date` and treat a missing or non-numeric value as
invalid.

**Regression test:** ASE-ATHN-26.

---

### ASE-2026-008 — Concurrent status transitions

**Severity:** High · **Status:** Fixed

**Fixed in:** PR #4 (2026-11-28). Verified against `main`; the regression test that
covers it is listed in the "Fixed" table above.

`PATCH /api/orders/:id/status` reads the current status and then updates it
without a row lock or a conditional write. Two simultaneous requests to
`Delivered` can both observe `Pending` and both succeed, firing the
commission trigger and the inventory deduction twice.

**Fix:** `SELECT ... FOR UPDATE` on the order row, or `UPDATE orders SET
status = ? WHERE id = ? AND status = ?` with the affected-row count checked.

**Regression test:** ASE-BUSL-24.

---

### ASE-2026-009 — Non-atomic idempotency

**Severity:** High · **Status:** Fixed

**Fixed in:** PR #4 (2026-11-28). Verified against `main`; the regression test that
covers it is listed in the "Fixed" table above.

The idempotency lookup and the insert are separate statements, so parallel
requests with the same key can all miss the cache and all execute the
handler.

**Confirmed 2026-11-26.** The race is intermittent, so ASE-BUSL-19 runs three
rounds of eight parallel requests. A single round produced one order; the
failing rounds produced two distinct order ids for the same key. A one-round
test therefore misses this roughly two times in three, which is why the
check runs several rounds before reporting.

**Fix:** reserve the key with an atomic insert against a unique index before
running the handler, and treat a conflict as "already in flight".

**Regression test:** ASE-BUSL-19.

---

### ASE-2026-021 — Password-reset "used token" tracking is in-process

**Severity:** Low · **Status:** Fixed

**Fixed in:** already fixed in `2dc88ef` (2026-10-29) — verified against
`main` on 2026-11-30 — and hardened in PR #14 (2026-11-30). The regression
test that covers it is listed in the "Fixed" table above.

The register recorded that the record of the reset tokens that had already
been used lived in the process: a `Set` that was emptied every twenty
minutes. A token could therefore be presented again after a restart, and a
token that was still inside its fifteen-minute life could be replayed
whenever the sweep ran.

**Corrected.** The premise was already stale when the verification run
recorded it. Commit `2dc88ef` replaced the in-process set with the
`used_reset_tokens` table on 2026-10-29 — a month before the run — so the
tracking has been in the database ever since, and it is shared by every
process behind the load balancer. There is no in-process copy of it left in
the tree.

**What PR #14 adds.** The record was in the right place, but it was written
in two statements: a `SELECT` that asked whether the token had been used,
and then an `INSERT` that recorded the use. Two presentations of the same
token that arrived at the same moment could both pass the `SELECT`, and both
went on to set a password — the second one with whatever password the
sender chose. The token is now consumed with a single `INSERT IGNORE`, and
the affected row count *is* the decision, so only one presentation can win.
The signature is verified before the row is written as well, so a token that
was never valid leaves nothing behind, and the expired rows are cleaned up
on the way: the ledger is a replay record, not an archive.

**Regression test:** ASE-MAN-07.

---

### ASE-2026-020 — The two-factor seeds are stored in plaintext

**Severity:** Low · **Status:** Fixed

**Fixed in:** PR #13 (2026-11-30). Verified against `main`; the regression test
that covers it is listed in the "Fixed" table above.

The shared secret of a TOTP enrolment — the `two_factor_secret` column of
`staff_users` — was written to the database in the clear.

**Impact:** the seed IS the second factor. Whoever can read it can generate the
codes, so it does not take a stolen authenticator to take over an enrolled
account: a database dump, a backup, a replica, or a read-only mistake is
enough. The control that was supposed to stop an attacker who had the
password did not survive the database boundary.

**Fix:** the seed is encrypted with AES-256-GCM before it is written, under a
key that lives in the environment and not in the database
(`TWO_FA_ENCRYPTION_KEY`, 32 bytes). There is no default and no fallback —
a hard-coded key would protect exactly as much as the plaintext did. GCM is
authenticated, so a ciphertext that was edited in the database does not
decrypt, it raises; a wrong key raises as well. The stored value carries an
`enc:v1:` marker so the format is recognisable without guessing.

Two things are deliberate:

  - A seed **without** the marker is still read as-is. Every seed written
    before this change keeps working, so a deployment that has not been
    re-encrypted yet is not locked out of the routes that demand a second
    factor.
  - The server re-encrypts the old rows once, at boot. It only touches the
    rows that are not encrypted yet, so it is safe to run again.

Without the key the server says so plainly (503 on the two-factor routes and
a warning at boot) rather than pretending a code was wrong. Losing the key
means every enrolled device enrols again — that is the price of not keeping
it next to the data.

**Regression test:** ASE-SC-14.

---

### ASE-2026-019 — The affiliate portal has no login of its own

**Severity:** Medium · **Status:** Fixed

**Fixed in:** PR #12 (2026-11-30). Verified against `main`; the regression test
that covers it is listed in the "Fixed" table above.

The affiliate portal exposed `/api/affiliate/me` and the rest of its portal
API, but it had no login of its own. An affiliate therefore signed in through
`POST /api/auth/login` - the staff door - and the portal API only checked the
role that came back in the token.

**Impact:** the two populations shared one door. Affiliate guesses spent the
staff login's rate limit bucket, affiliate logins were audited as staff
logins, and an affiliate account was a session the staff dashboard counted as
a member of staff. The separation existed only inside the portal's own
middleware, one request later, and only for the routes that middleware
guards.

**Fix:** give the portal its own door. `POST /api/affiliate/login` accepts
only accounts that really are affiliates - the staff account is live, its role
is `affiliate`, and it has a linked, active `affiliate_profiles` row - and it
has its own rate limit bucket and its own audit action. The staff login
refuses an affiliate account and says so, and the client then signs the
affiliate in at the portal door, so a person still types one name and one
password either way.

The refusals are ordered so that the endpoint cannot be used to find out
which accounts exist: a wrong password and an unknown account are answered
identically ("Invalid credentials", 401), and "that is not an affiliate
account" is only said once the password was right.

**Regression test:** ASE-ATHN-01.

---

### ASE-2026-017 — Orders are accepted above the available stock

**Severity:** Medium · **Status:** Fixed

**Fixed in:** PR #11 (2026-11-29). Verified against `main`; the regression test
that covers it is listed in the "Fixed" table above.

The stock was only checked when an order was marked "Delivered". Until then
the stock on hand was free for everybody: two orders for the same last units
were both accepted, the shop window said the product was in stock, and the
second order failed at fulfilment — long after the customer had paid for it.
A product with `inventory_quantity = 0` was "in stock" for the ordering
endpoint and out of stock for the shop window at the same time.

**Impact:** the order book could promise more than the business had, and the
customer found out at the door.

**Fix:** the stock is held when the order is accepted and taken when it is
fulfilled. `products.reserved_quantity` is the total of the holds, so the
stock a new order may claim is `inventory_quantity - reserved_quantity`. The
hold is taken with one conditional UPDATE — the condition and the increment
are the same statement — so two orders that race for the same last units
cannot both win.

**Rollout note.** This is a behaviour change: from this deploy, an order for
more than the available stock is refused when it is placed, with the numbers
in the answer. Staff who need to sell beyond the current stock must adjust
the stock first (`POST /api/stock/adjust`) — the fulfilment-time check has
always refused such an order, and now it happens at the counter instead of
at the door. The catalogue's `in_stock` flag follows the available stock, so
the shop window and the ordering endpoint finally agree.

**Regression test:** ASE-BUSL-23.

---

### ASE-2026-018 — Password change does not revoke outstanding access tokens

**Severity:** Medium · **Status:** Fixed

**Fixed in:** PR #10 (2026-11-29). Verified against `main`; the regression test
that covers it is listed in the "Fixed" table above.

Changing a password deleted the refresh tokens and stopped there. Access
tokens are stateless JWTs with a one-hour lifetime and nothing in them said
"this was minted before the password changed", so a stolen access token kept
working for the rest of its hour. Logging out did not help either: logout
blocklists the JTI of the token that was presented, not the other access
tokens minted for the same account.

**Impact:** the step a person takes because they believe the old credential
may be compromised - changing the password - left the compromised sessions
running.

**Fix:** give every account a session epoch, write it into each access
token as the `epoch` claim, and move the epoch on whenever a credential
changes or an account is deactivated. A token whose epoch is behind the
account's is refused from the next request onwards. The device that changed
its own password is handed a fresh session in the same response, so it stays
signed in and every other device is signed out.

**Regression test:** ASE-SESS-17.

---

### ASE-2026-022 — Idempotency replay returns a double-encoded body

**Severity:** Medium · **Status:** Fixed

**Fixed in:** PR #3 (2026-11-28). Verified against `main`; the regression test that
covers it is listed in the "Fixed" table above.

`backend/src/middleware/idempotency.ts` overrides both `res.json` and
`res.send` to capture the response body. Express implements `res.json` by
serialising the object and calling `this.send(...)`, so the `res.send`
wrapper runs *after* the `res.json` wrapper and overwrites the captured
object with the already-serialised string. `JSON.stringify` is then applied
to that string, and the cached body is stored double-encoded.

**Impact:** the replay path parses the stored value back into a string and
returns it with `res.json`, so the client receives `"{\"success\":true,...}"`
instead of `{"success":true,...}`. Any client that reads `response.data.id`
or `response.data.token` on a replayed request gets `undefined`. The
idempotency contract is broken in exactly the situation it exists to
protect — the retry after a network failure.

**Confirmed 2026-11-26 — raw response capture.** The same key was sent twice
against `POST /api/orders` with an identical body. The first response began
with byte `0x7B` (`{`) and was 67 bytes long; the replayed response began
with byte `0x22` (`"`) and was 79 bytes long:

```
request1: 7B-22-73-75-63-63-65-73-73-22-3A-74-72-75-65-2C
{"success":true,"data":{"id":"ORD-20261126-255BF227","total":3000}}

request2: 22-7B-5C-22-73-75-63-63-65-73-73-5C-22-3A-74-72
"{\"success\":true,\"data\":{\"id\":\"ORD-20261126-255BF227\",\"total\":3000}}"
```

Both responses carry the same order id, so no duplicate order was created —
the defect is purely in the encoding of the replayed body.

**Reproduction**

```bash
KEY="idem-probe-$(date +%s)"
curl -s -X POST "$SECURITY_TARGET/api/orders" \
  -H 'Content-Type: application/json' -H "Origin: $SECURITY_TARGET" \
  -H "Idempotency-Key: $KEY" -d @order.json

# Second call with the same key and body:
curl -si -X POST "$SECURITY_TARGET/api/orders" \
  -H 'Content-Type: application/json' -H "Origin: $SECURITY_TARGET" \
  -H "Idempotency-Key: $KEY" -d @order.json | tail -n 2
```

The second response carries `Idempotency-Replay: true` and a body whose first
character is a quote.

**Fix:** capture the body in the `res.json` wrapper only, and ignore
`res.send` for JSON responses — or capture the object and serialise it once.

**Regression test:** ASE-BUSL-05.

---

### ASE-2026-023 — Refresh tokens are not single-use

**Severity:** Medium · **Status:** Fixed

**Fixed in:** PR #10 (2026-11-29). Verified against `main`; the regression test
that covers it is listed in the "Fixed" table above.

`POST /api/auth/refresh` accepts the same refresh token more than once and
issues a new session each time. The token is neither rotated nor revoked on
use.

**Impact:** a refresh token that is captured can be used indefinitely, and a
stolen token can be redeemed in parallel without invalidating the legitimate
client's copy. Reuse cannot be detected, so a stolen token cannot be revoked
in time.

**Confirmed 2026-11-26.** The same refresh token was exchanged three times
in a row. Every call returned 200 and issued a fresh access token:

```
attempt 1: POST /api/auth/refresh -> 200  issuedNewAccessToken=true
attempt 2: POST /api/auth/refresh -> 200  issuedNewAccessToken=true
attempt 3: POST /api/auth/refresh -> 200  issuedNewAccessToken=true
```

The endpoint is `POST`, not `GET` — `GET /api/auth/refresh` returns 404.

**Reproduction**

```bash
# Capture a refresh token from a login.
TOKEN=$(curl -s -X POST "$SECURITY_TARGET/api/auth/login" \
  -H 'Content-Type: application/json' -H "Origin: $SECURITY_TARGET" \
  -d '{"username":"<user>","password":"<pass>"}' \
  | sed -n 's/.*"refreshToken":"\([^"]*\)".*/\1/p')

# Exchange the same token three times.
for i in 1 2 3; do
  curl -s -o /dev/null -w "attempt $i -> %{http_code}\n" \
    -X POST "$SECURITY_TARGET/api/auth/refresh" \
    -H 'Content-Type: application/json' -H "Origin: $SECURITY_TARGET" \
    -d "{\"refreshToken\":\"$TOKEN\"}"
done
```

Three `200` responses confirm the token is not single-use.

**Fix:** rotate the refresh token on every exchange, revoke the presented
token, and treat a replay of an already-rotated token as a compromise and
revoke the whole family.

**What PR #10 does.** Every exchange now happens inside one transaction with
the token row locked, and the token is spent by a conditional `UPDATE`
(`used_at IS NULL`) whose affected-row count is the decision. The successor
token is a new row in the same family, so the chain can be revoked in one
statement. A token that is presented after it was spent is a replay: if the
caller also holds a live session of their own - the browser that kept an old
copy of the token beside the new cookie - only that request is refused; if
they do not, the whole family is revoked and the replay is audited. A short
grace window (`REFRESH_REUSE_GRACE_MS`, 10 seconds by default) keeps two
clients that present the same token at the same moment from being read as a
theft.

**Regression test:** ASE-SESS-18.

---

### ASE-2026-024 — Login responses are not marked `no-store`

**Severity:** Medium · **Status:** Fixed

**Fixed in:** PR #5 (2026-11-28). Verified against `main`; the regression test that
covers it is listed in the "Fixed" table above.

`POST /api/auth/login` and `POST /api/auth/refresh` do not set
`Cache-Control: no-store`. The response contains a bearer token and a
refresh token.

**Impact:** an intermediary or a shared proxy may retain a response that
contains live credentials.

**Fix:** set `Cache-Control: no-store, private` and `Pragma: no-cache` on
the authentication routes.

**Regression test:** ASE-SESS-03, ASE-SESS-22.

---

### ASE-2026-025 — Upload size and field errors return 500

**Severity:** Medium · **Status:** Fixed

**Fixed in:** PR #9 (2026-11-28). Verified against `main`; the regression test
that covers it is listed in the "Fixed" table above.

An upload that exceeds the size limit, or that uses an unexpected multipart
field name, returns 500. The multer errors (`LIMIT_FILE_SIZE`,
`LIMIT_UNEXPECTED_FILE`) are not mapped to a client error.

**Impact:** the server logs an unhandled exception for what is a client
mistake, and the 500 makes a normal rejection look like a server fault. It
also gives an attacker an unbounded error path to exercise.

**Fix:** map the multer error codes to 413 and 400 in the upload error
handler.

**Regression test:** ASE-FILE-08, ASE-FILE-09.

---

### ASE-2026-026 — Order identifiers are only 32 bits

**Severity:** Low · **Status:** Fixed

**Fixed in:** PR #16 (2026-11-30). Verified against `main`; the regression test
that covers it is listed in the "Fixed" table above.

Order ids are built as `ORD-${date}-${randomId(4)}` at
`backend/src/routes/orders.ts:186`, where `randomId(4)` is
`crypto.randomBytes(4).toString("hex").toUpperCase()`
(`backend/src/lib/security.ts:106`). Four random bytes rendered as eight hex
characters is **32 bits**, with the date prefix in public view.

**Correction.** An earlier revision of this register recorded roughly 27 bits.
That figure was wrong: it came from a faulty estimator in ASE-BUSL-22 that
classified a hex suffix as base 10 whenever it contained a digit, understating
the entropy by a quarter. The estimator now detects the alphabet from the
suffix itself, and the check reports `alphabetSize: 16, approxBits: 32`.

**Impact.** 32 bits is not below any practical threshold on its own — the
tracking limiter allows 30 requests per 15 minutes per IP, so enumerating
2^32 is not feasible. The concern is the combination with ASE-2026-015: the
public tracking endpoint returns the customer's phone, address, and notes for
any valid order id. An order id is a database key being used as a capability,
and a 32-bit key is a weak capability.

**Fix.** The order id stopped being the capability. Every order now carries a
**tracking token** — a UUIDv4 (122 bits), issued once, when the order is
placed — and `GET /api/orders/track/:id` requires it. The customer receives
it on the page that confirms the order, and the client keeps it so that the
order can be tracked again from the same browser. The order id stays what it
is: a database key that is printed on a receipt, shown to the staff and
written into a chat message.

A wrong token and an unknown order give the same answer, so the endpoint
cannot be used to find out which order ids exist.

The id itself also got eight random bytes instead of four — 64 bits rather
than 32. That does not make it a secret, and it is not meant to: an identifier
that is not a capability should not be one bit away from being one.

**Rollout.** `backend/db/sql/070_order_tracking_token.sql` adds the column,
gives the orders that are already there a token, and makes the column
`NOT NULL DEFAULT (UUID())` with a unique index. Those older tokens are not
known to the customers who placed the orders: a customer who tracked an old
order by its id has to ask the shop for the tracking link. That is the point
of the change — the id was never meant to be the key to somebody else's
address.

**Regression test:** ASE-BUSL-22.

---

### ASE-2026-027 — Access tokens carry no issuer or audience

**Severity:** Low · **Status:** Fixed

**Fixed in:** PR #15 (2026-11-30). Verified against `main`; the regression test
that covers it is listed in the "Fixed" table above.

An access token carried `id`, `username`, `role`, `jti`, `iat` and `exp` — and
nothing that said which environment minted it or what it was minted for.

**Impact:** a signature only proves that the holder of the signing secret made
the token. A token minted by another environment that shares the secret was
accepted here, and a token issued for one audience worked at every place that
secret was used. The two claims are what say "this token is for *this*
application, in *this* environment".

**Fix:** every access token now carries `iss` (who minted it) and `aud` (what
it is for), and the session resolver refuses a token whose claims do not match
the server's own. The values come from `JWT_ISSUER` and `JWT_AUDIENCE`, so
every environment can name itself; a staging token is then refused by
production even when the two share a signing secret.

A token without the claims is refused as well. It was minted before this
change, and the client recovers from that silently: the refresh call the
frontend already makes on a 401 hands out a token that carries them.

**Regression test:** ASE-SESS-02, ASE-SESS-21.

---

### ASE-2026-028 — Unknown routes fall back to the SPA shell

**Severity:** Low · **Status:** Fixed

**Fixed in:** PR #15 (2026-11-30). Verified against `main`; the regression test
that covers it is listed in the "Fixed" table above.

Any unmatched path was answered with the frontend's `index.html` and a 200.

**Impact:** to a scanner a path that does not exist and a page that does were
the same thing, and a crawler indexed the fallback. On its own this leaks
nothing, but it is the reason the exposure checks have to compare every
response against the shell the server serves before they can report an
exposure — which makes a real exposure harder to see.

**Fix:** the shell is served only for the routes the frontend actually has,
and everything else falls through to the 404 handler. The list lives in
`backend/src/lib/spaRoutes.ts` and a test reads `frontend/src/App.tsx` and
fails when the two drift apart, so a new page cannot quietly become a 404 and
a removed page cannot quietly stay one.

**Regression test:** ASE-EXPO-02.

---

### ASE-2026-029 — Bulk orders had no audited way to carry a negotiated line price

**Severity:** Low · **Status:** Fixed

**Fixed in:** 2026-12-04, with migration
`backend/db/sql/072_order_line_price_override.sql`.

ASE-2026-001 closed the client-controlled price loophole: every order line is
priced from `products.price` on the server, and the client cannot say what it
costs. That was the right call for a public order form, but it left the
business with no way to record a price it had agreed with a franchise partner.
The admin-only price field on the bulk order form was a dead control — the
value was never sent, so it vanished without a word — and the only way to
change a line price after the fact was to edit the catalogue, which changes
every order from then on.

**Fix.** A narrow, audited capability:

- `order_items` gains `original_price` (the catalogue price at the time of the
  order), `override_reason`, `override_by` and `override_at`.
  `unit_price` remains the price actually charged, so revenue, customer-spend
  and product-performance reports keep summing the real number. `unit_cost` is
  untouched, so COGS and gross margin are unaffected.
- `PATCH /api/orders/:id/items/prices` sets the price of one or more lines.
  `authorise("admin")` only — no manager, no store manager. The reason is
  mandatory, the price may only lower a line (never mark it up), and the whole
  batch is committed in one transaction with the order total and the audit log.
- The same is available at creation time through `negotiated_prices` on
  `POST /api/orders`. For an anonymous caller or a signed-in non-admin the
  whole request is refused with 403 — deliberately not ignored, because a
  silently dropped negotiated price is the same silent failure this change
  exists to remove: the administrator would get a catalogue-priced order
  and no indication that the price they agreed was lost.
- Only bulk/franchise orders qualify. A retail order is refused with 403.
- A later quantity edit by a manager preserves a negotiated line's price and
  its override metadata. The general item-replacement endpoint still cannot set
  a price: `unit_price` is not part of `UpdateItemsSchema`.

**Why this is not ASE-2026-001 reopening.** The original finding was that the
*client* chose the price. Here the price is chosen by an authenticated
administrator on the server, is bounded by the catalogue price, is recorded
against the administrator's identity with a mandatory reason, and cannot be
used on a public or retail order.

**Rollout.** Migration 072 adds the columns and backfills `original_price`
from `unit_price` for existing lines. Orders created before the migration
therefore show their charged price as the catalogue price, which is the
honest reading: nothing was negotiated on them.

**Regression test:** `backend/tests/integration/order-item-price-override.test.ts`
(27 cases), `frontend/tests/components/OrderTracking.test.tsx` (25 cases),
`frontend/tests/components/BulkOrdersPage.test.tsx` (6 cases),
`frontend/tests/components/OrderForm.test.tsx` (2 cases).

---

### ASE-2026-031 — A bulk order forgot it was a bulk order on its first status change

**Severity:** Medium · **Status:** Fixed

**Fixed in:** 2026-12-04, with migration
`backend/db/sql/073_order_franchise_type.sql`.

A bulk order was a bulk order only because its `notes` contained a line like
`Franchise Type: Distributor`. The application never wrote
`orders.franchise_type`, and `PATCH /api/orders/:id/status` updated the
order with `notes = IFNULL(?, notes)` — the new status note replaced the
whole column. A status note is always non-null, so on the first move the
marker was erased. From then on `isFranchiseOrder()` was false: the admin
drawer hid the negotiated-price panel and
`PATCH /api/orders/:id/items/prices` answered 403 "Negotiated prices are
available only on bulk or franchise orders". The price the partner had agreed
could no longer be recorded, and nothing said why.

Reported on `ORD-20261130-C4C224648A5ED989` (Kerbe Powder 100 g at 800 ETB,
Cinnamon 100 g at 600 ETB); its notes were down to
`[Status → In Transit by yonas.asella]`. Of 1308 orders, 0 had
`franchise_type` populated and 8 still carried the notes marker.

**Fix.**

- `franchise_type` is now written when an order is created. Both order forms
  send it, `POST /api/orders` falls back to the legacy notes marker for older
  clients, and migration 073 copies the marker out of notes for existing rows.
  Pricing, routing and the drawer all read `isBulkOrFranchiseOrder()`, which
  trusts the column first and keeps accepting the historical shapes.
- A status update appends its note (`appendOrderNote()`) instead of replacing
  the column, so customer instructions and every earlier note survive.
- `PATCH /api/orders/:id/franchise-type` lets an administrator repair an order
  whose marker was already lost, and clear a mistaken classification. Admin
  only, audited as `ORDER_FRANCHISE_TYPE_UPDATED`, and refused with 409 while
  the order still carries a negotiated price (clearing the marker would hide
  the panel and orphan the agreed prices). Clearing also removes the legacy
  `Franchise Type:` line from notes; otherwise the fallback path would
  immediately re-classify the order and the 403 gate would stay open.
- The legacy parser stays on the marker's own line: an empty marker
  ("Franchise Type:" with nothing after it) is not a classification and no
  longer borrows the next note line as the type.
- Zero and blank negotiated prices are refused at both ends. A blank field
  used to be coerced to `0` by `Number('')`, and the schema accepted `0`, so
  clearing the box and saving made the line free. This is a latent defect the
  investigation exposed, not the cause of the missing panel.

**Rollout.** Migration 073 backfills the 8 orders that still had the marker.
Orders whose notes were already overwritten cannot be reconstructed from
data — the reported order among them — and are repaired once from the drawer
("Bulk or franchise order? Enable negotiated prices").

**Regression test:** `backend/tests/integration/order-item-price-override.test.ts`
(27 cases: the marker survives status updates, a status change with no note
leaves the notes untouched, clearing strips the notes line and re-locks
pricing, blank/unknown classifications are refused, reclassification is
audited, and the reclassified order can be repriced),
`backend/tests/unit/order-routing.test.ts` (36 cases, including note parsing
and the empty-marker case), `frontend/tests/components/OrderTracking.test.tsx`
(25 cases: panel from the column, classify and reprice, server refusal,
paid/delivered locks), `frontend/tests/components/BulkOrdersPage.test.tsx`
(6 cases: the form sends the column) and
`frontend/tests/components/OrderForm.test.tsx` (2 cases: storefront franchise
orders send it, retail orders do not).

---

### Register conventions

When adding a finding:

1. Give it the next `ASE-YYYY-NNN` ID.
2. Link the test ID that found it, so the finding can be re-tested.
3. Write the reproduction as commands someone else can run.
4. Set the owner and a target date from the severity table in `TEST_PLAN.md`.
5. Move it to **Fixed** only after the automated test reports **pass**.
