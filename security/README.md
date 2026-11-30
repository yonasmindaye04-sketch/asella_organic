# Asella Organic — Security Test Program

A repeatable security assessment program for the Asella Organic storefront,
staff dashboard, and Telegram Mini App. It is built to be run the same way
every time, so results are comparable between releases and regressions are
visible.

It has two halves:

- **Scripts** (`security/scripts/`) — deterministic, dependency-free Node
  checks that produce a machine-readable report. This is the part that runs
  every time.
- **Scanner configurations** (`security/scanners/`) — ZAP, Nuclei, Semgrep,
  gitleaks, Trivy, testssl, sqlmap, and a Burp checklist for the manual
  passes the scripts cannot automate.

The full catalogue of tests, priorities, and exit criteria lives in
[`TEST_PLAN.md`](./TEST_PLAN.md). Open findings live in
[`findings/REGISTER.md`](./findings/REGISTER.md).

---

## Quick start

```bash
# 0. One-time setup
cp security/.env.example security/.env

# 1. Passive check — safe against production
npm run security:passive -- --target https://www.asellaorganic.com

# 2. Preflight for a staging run
npm run security:preflight -- --target https://staging.example.com --active

# 3. Full active assessment against staging
npm run security:active -- --target https://staging.example.com --active

# 4. Full assessment including writes (creates orders, uploads, races)
npm run security:active -- --target https://staging.example.com --active --allow-writes

# 5. Static, dependency, and secret analysis (no target needed)
npm run security:static
```

Every run writes a Markdown report and a JSON report to `security/reports/`.

### Rehearsing locally first

Before pointing the active suite at staging, run it against a local instance.
This catches false positives in the checks themselves, which is the failure
mode that matters most — a suite that cries wolf gets ignored.

```bash
# Start the backend on http://localhost:3001, then:
node security/scripts/seed-local-accounts.mjs --write-env
node security/scripts/run-all.mjs --target http://localhost:3001 --active --allow-writes
```

`seed-local-accounts.mjs` creates one test account per staff role in the
**local** database and writes the credentials to `security/.env`. It refuses
to run against a non-local host. The accounts are prefixed `sec_` and can be
removed with:

```sql
DELETE FROM staff_users WHERE username LIKE 'sec\_%';
```

The affiliate account also gets a linked `affiliate_profiles` row, because
`/api/affiliate/*` applies a second guard that a staff row alone does not
satisfy.

---

## Directory map

```
security/
├─ README.md                  ← you are here
├─ TEST_PLAN.md               ← the catalogue of tests and the exit criteria
├─ .env.example               ← every setting the suite understands
├─ findings/
│  └─ REGISTER.md             ← the live findings register
├─ reports/                   ← generated, gitignored
├─ scripts/
│  ├─ run-all.mjs             ← orchestrator
│  ├─ preflight.mjs           ← safety and connectivity
│  ├─ passive-headers.mjs     ← headers, CSP, CORS, TLS, SRI
│  ├─ auth-matrix.mjs         ← RBAC, IDOR, CSRF, throttling
│  ├─ jwt-probes.mjs          ← forgery, revocation, replay
│  ├─ telegram-initdata.mjs   ← Mini App trust boundary
│  ├─ order-logic.mjs         ← pricing, validation, idempotency, races
│  ├─ upload-probes.mjs       ← file validation and receipt privacy
│  ├─ exposure-probes.mjs     ← sensitive files, error verbosity, pollution
│  ├─ static-scan.mjs         ← dependencies, secrets, SAST
│  ├─ seed-local-accounts.mjs ← local fixture: one account per role
│  └─ lib/                    ← config, HTTP client, reporting
└─ scanners/
   ├─ zap/automation.yaml
   ├─ nuclei/
   ├─ semgrep/asella.yml
   ├─ gitleaks.toml
   ├─ trivy.yaml
   ├─ testssl/README.md
   ├─ sqlmap/README.md
   └─ burp/README.md
```

---

## Configuration

All settings live in `security/.env` (gitignored). Every one can also be
passed as a command-line flag.

| Variable | Flag | Default | Purpose |
|---|---|---|---|
| `SECURITY_TARGET` | `--target` | — | Base URL to test. Required. |
| `SECURITY_API_TARGET` | `--api-target` | same as target | API base URL, when the API is on a different host. |
| `SECURITY_ALLOW_ACTIVE` | `--active` | `0` | Enables active testing. Refused on production hosts. |
| `SECURITY_ALLOW_WRITES` | `--allow-writes` | `0` | Enables tests that create orders, uploads, and races. |
| `SECURITY_RPS` | `--rps` | `5` | Requests per second ceiling. |
| `SECURITY_TIMEOUT_MS` | `--timeout` | `15000` | Per-request timeout. |
| `SECURITY_FAIL_ON` | `--fail-on` | `high` | Severity that makes the run exit non-zero. |
| `SECURITY_STRICT` | `--strict` | `0` | Any failed check exits non-zero. |
| `SECURITY_REPORT_DIR` | `--out` | `security/reports` | Where reports are written. |
| `SECURITY_TOKEN` | — | — | A JWT to test with, instead of logging in. |
| `SECURITY_TEST_DEFAULT_SECRET` | — | `0` | Allows the default-secret forgery probe. |
| `SECURITY_RECEIPT_FILENAME` | — | — | A receipt to probe for role access. |
| `TELEGRAM_BOT_TOKEN` | — | — | Enables signed Telegram initData tests. |
| `SECURITY_<ROLE>_USER` | — | — | Test account username, e.g. `SECURITY_ADMIN_USER`. |
| `SECURITY_<ROLE>_PASS` | — | — | Test account password. |

Roles the suite knows about: `admin`, `manager`, `employee`, `store_manager`,
`call_center`, `delivery`, `affiliate`, `vendor`, `tech_support`.

---

## Safety model

The suite has three tiers and refuses to cross them.

| Tier | What it does | Production | Staging |
|---|---|---|---|
| **Passive** | Reads public responses and TLS metadata | Allowed | Allowed |
| **Active** | Sends crafted requests, logs in, probes guards | **Refused** | Allowed |
| **Write** | Creates orders, uploads files, races status transitions | **Refused** | Allowed with `--allow-writes` |

The guard is enforced in `security/scripts/lib/config.mjs`. Any hostname under
`asellaorganic.com` is treated as production, including subdomains, and the
run aborts before the first request.

```bash
# This is refused, even with --active:
node security/scripts/run-all.mjs --target https://www.asellaorganic.com --active
```

Write tests leave records on the target. Each order suite run stamps three
columns with a per-run correlation token so its records can be told apart
from real orders:

| Column | Value |
|---|---|
| `customer_name` | `Security Probe SEC-<run-token>` |
| `location` | `Security Test SEC-<run-token>` |
| `notes` | `security-suite SEC-<run-token>` |

The `SEC-` token is a run marker, not an order identifier — order ids are
assigned by the server as `ORD-<date>-<hex>`. Clean up with:

```sql
DELETE FROM orders WHERE notes LIKE '%security-suite%';
```

Verified against the local database: 87 test rows matched and 0 genuine
customer rows matched.

---

## Reports

Each suite writes two files into `security/reports/`:

- `<timestamp>-<suite>.md` — human-readable, for sharing
- `<timestamp>-<suite>.json` — machine-readable, for CI and tracking

Plus `latest-<suite>.md` / `latest-<suite>.json` for tooling that wants the
most recent run.

A JSON report looks like this:

```json
{
  "suite": "auth-matrix",
  "mode": "active",
  "target": "https://staging.example.com",
  "summary": {
    "total": 31,
    "counts": { "pass": 22, "fail": 3, "warn": 2, "skip": 4, "error": 0 },
    "failuresBySeverity": { "critical": 1, "high": 1, "medium": 1 }
  },
  "checks": [
    {
      "id": "ASE-ATHZ-20",
      "title": "tech_support is not an implicit superuser",
      "severity": "critical",
      "status": "fail",
      "evidence": [{ "path": "/api/staff?limit=1", "status": 200 }],
      "remediation": "Remove the unconditional tech_support bypass."
    }
  ]
}
```

Tokens, bot tokens, and private keys are redacted before anything is written.

---

## Continuous integration

`.github/workflows/security.yml` runs:

| Job | When | What |
|---|---|---|
| `static` | Every push and pull request | npm audit, gitleaks, Semgrep, Trivy, the source checks |
| `passive` | Nightly, plus a weekly schedule | Header, CSP, CORS, and TLS checks against production |
| `active` | Manual dispatch only | The full suite against a staging URL supplied as an input |

The active job is bound to a `staging` GitHub environment and refuses to run
without an explicit target. It never receives production credentials.

---

## Adding a test

1. Pick the next free ID in the series for that area. The prefix is the
   area, the number is the test.
2. Add the test to `security/TEST_PLAN.md` with its priority, mode, and
   expected result.
3. Implement it in the matching script under `security/scripts/`, using
   `suite.pass`, `suite.fail`, `suite.warn`, or `suite.skip` so it lands in
   the report with a severity.
4. If it needs a new tool, add a configuration under `security/scanners/`.
5. Run the suite against staging and confirm the new test produces the
   expected status.
6. Update `security/findings/REGISTER.md` if the test reproduces a known
   issue.

IDs are never reused. A retired test keeps its number and is marked retired
in the plan, so a historical report always maps to a plan entry.

---

## Rules for writing a check

A security suite that produces false positives is worse than no suite, because
it trains people to ignore it. These rules exist because each one was broken
at least once during development:

- **Prove the negative.** A check that expects a rejection is only meaningful
  when the same request shape is known to succeed with valid input. The JWT
  suite sends a valid token first as a positive control and skips the forgery
  checks if that control fails. Without it, a broken endpoint looks like a
  secure one.
- **Do not let one credential authenticate another probe.** The application
  reads the `access_token` cookie first and falls back to the Bearer header.
  A forged token sent alongside a valid cookie is accepted for the wrong
  reason. Probes that test a token send `useCookies: false`.
- **Compare against what the server actually serves.** The SPA returns its
  shell with a 200 for every unknown path, so a status check alone reports
  every probed path as an exposure. The exposure suite fetches the shell once
  and compares against it.
- **Read the rejection, not just the status.** A 403 from the CSRF guard and
  a 403 from a role guard mean different things. Where a status is
  ambiguous, the suite inspects the body and reports the check as
  inconclusive instead of guessing.
- **Never report a denial as a vulnerability.** An unexpected 2xx is a
  bypass. An expected role that was denied means the test could not complete
  — usually an incomplete fixture — so it is a warning, not a failure.
- **Test a race more than once.** Concurrency bugs are intermittent. The
  order suite runs three rounds of parallel requests and fails if any round
  produced a duplicate.
- **Parse the body before comparing fields.** A response body may be
  double-encoded; `parseJsonBody()` unwraps it so a replay is not mistaken
  for a new record.

---

## Troubleshooting

**"Refusing active testing against production host"** — expected. Point
`--target` at staging.

**"No SECURITY_<ROLE>_USER / _PASS pairs found"** — copy
`security/.env.example` to `security/.env` and fill in the accounts. The
authorization suite skips every check that needs a role.

**Everything returns 401 on staging** — the staging origin is probably not in
`ALLOWED_ORIGINS`. The API enforces `Origin` on writes, and the suite sends
the target origin by default.

**429 Too many requests** — the login limiter allows 10 attempts per 5
minutes, and the order limiter 10 orders per 5 minutes. The suite rotates
`X-Forwarded-For` between the documentation ranges to keep separate buckets.
If you see 429s, lower `SECURITY_RPS` or wait five minutes.

**The order tests were skipped** — they need `--allow-writes`.

**Cleaning up after a local rehearsal** — the fixture accounts and the test
orders are easy to remove:

```sql
DELETE FROM staff_users WHERE username LIKE 'sec\_%';
DELETE FROM affiliate_profiles WHERE full_name = 'Security Suite Affiliate';
DELETE FROM orders WHERE notes LIKE '%security-suite%';
```

Keep the `sec_` accounts if you intend to re-run the suite; they are inert
outside the local database and the seed tool refuses to target anything but a
local host.

**`npm run security:static` skips gitleaks/semgrep/trivy** — those tools are
optional. Install them to enable those checks; the source-level checks always
run.

---

## Related documents

- [`TEST_PLAN.md`](./TEST_PLAN.md) — test catalogue, cadence, exit criteria
- [`findings/REGISTER.md`](./findings/REGISTER.md) — open findings and owners
- [`../SECURITY_REVIEW.md`](../SECURITY_REVIEW.md) — the code review that
  started this program
- [`../ZAP_MITIGATION_PLAN.md`](../ZAP_MITIGATION_PLAN.md) — the ZAP findings
  this program regression-tests
