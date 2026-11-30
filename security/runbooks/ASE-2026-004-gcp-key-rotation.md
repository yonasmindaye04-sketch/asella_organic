# ASE-2026-004 — Rotate the Google service-account key

**Status:** Ready to execute — blocked in the agent environment
**Owner:** Operations
**Last updated:** 2026-11-28

## Current credential

| Field | Value |
|---|---|
| Project | `asella-organic-web` |
| Service account | `asela-organic-web@asella-organic-web.iam.gserviceaccount.com` |
| Key ID to retire | `afd3fbe2eab34944f89c9a9a588d86aeecf69aee` |
| OAuth scope used by the app | `https://www.googleapis.com/auth/spreadsheets` |
| Consumer | `backend/src/lib/sheets.ts` (`getAuth()`) |
| Runtime source | `.env` → `GOOGLE_SERVICE_ACCOUNT_JSON` (also `GOOGLE_PRIVATE_KEY`, `GOOGLE_SERVICE_ACCOUNT_EMAIL`) |
| Local file | `asella-organic-web-afd3fbe2eab3.json` (gitignored, redundant) |

The key is **live**: on 2026-11-28 a read-only token exchange and a
`spreadsheets.get` call with it both returned `200`.

The same key exists in three places on this machine: the JSON file, and the
`GOOGLE_SERVICE_ACCOUNT_JSON` / `GOOGLE_PRIVATE_KEY` values in `.env`.
Deleting only the JSON file would not remove the credential.

## Why this cannot run from the agent environment

- `gcloud` is not installed.
- No Application Default Credentials are configured.
- The IAM API (`iam.googleapis.com`) is **disabled** in project
  `asella-organic-web`. The key cannot list or create keys (`403`), so it
  cannot rotate itself.

Do **not** delete the current key or the local JSON until steps 1–5 are done
and verified.

## Preconditions

- An operator identity with `roles/iam.serviceAccountKeyAdmin` on the project
  (or `iam.serviceAccountKeys.create` and `iam.serviceAccountKeys.delete`).
- `gcloud` installed and authenticated with `gcloud auth login`.
- Ability to update the production secret/environment and redeploy the backend.

Set these for the commands below:

```bash
export PROJECT=asella-organic-web
export SA=asela-organic-web@asella-organic-web.iam.gserviceaccount.com
export OLD_KEY_ID=afd3fbe2eab34944f89c9a9a588d86aeecf69aee
export NEW_KEY=/secure/path/new-key.json
```

## Step 0 — Enable the IAM API (one-off)

```bash
gcloud services enable iam.googleapis.com --project="$PROJECT"
```

## Step 1 — Inventory the current keys

```bash
gcloud iam service-accounts keys list \
  --iam-account="$SA" \
  --project="$PROJECT" \
  --managed-by=user
```

Confirm `$OLD_KEY_ID` is listed and identify any other user-managed keys that
also need retirement.

## Step 2 — Create the replacement key

```bash
gcloud iam service-accounts keys create "$NEW_KEY" \
  --iam-account="$SA" \
  --project="$PROJECT"
```

Restrict the file (`chmod 600 "$NEW_KEY"`) and keep it outside the repository.

## Step 3 — Stage the replacement

**Local/development** — update `.env` from the new key. The helper backs up
`.env` first and never prints key material:

```powershell
.\security\scripts\swap-gcp-key.ps1 -NewKeyPath C:\secure\path\new-key.json
```

**Production** — store the JSON in Secret Manager and inject it into the
backend's `GOOGLE_SERVICE_ACCOUNT_JSON` at deploy time:

```bash
gcloud secrets create google-service-account-json \
  --replication-policy=automatic --project="$PROJECT"

gcloud secrets versions add google-service-account-json \
  --data-file="$NEW_KEY" --project="$PROJECT"
```

> `backend/src/lib/sheets.ts` currently reads the credential from the
> environment. Fetching it directly from Secret Manager is a code change; until
> then, inject the secret value into `GOOGLE_SERVICE_ACCOUNT_JSON` during
> deployment.

Redeploy and let the service read the new credential.

## Step 4 — Verify before deleting anything

```bash
node security/scripts/verify-gcp-key.mjs --key "$NEW_KEY"
```

Expected:

```
TOKEN_EXCHANGE: 200 ok
SHEETS_READ: 200 ok (<spreadsheet title>)
```

Also exercise the app's Sheets mirror path in staging (create a test order and
confirm the row lands in the spreadsheet). Only continue when both checks pass.

## Step 5 — Delete the old key

```bash
gcloud iam service-accounts keys delete "$OLD_KEY_ID" \
  --iam-account="$SA" \
  --project="$PROJECT"
```

Confirm the old credential is now rejected:

```bash
node security/scripts/verify-gcp-key.mjs \
  --key asella-organic-web-afd3fbe2eab3.json \
  --expect-fail
```

Expected: `TOKEN_EXCHANGE: 400 invalid_grant (expected failure)`.

## Step 6 — Remove local plaintext

```powershell
Remove-Item -LiteralPath .\asella-organic-web-afd3fbe2eab3.json
```

Then replace the three Google values in `.env` with a Secret Manager reference
or a deploy-time injected value. Check for other copies:

```powershell
Get-ChildItem -Recurse -Force -Filter '*afd3fbe2eab3*'
Select-String -Path .env,backend\.env,security\.env -Pattern 'GOOGLE_PRIVATE_KEY|private_key'
```

Remove any other service-account JSON found on the machine or deploy hosts.

## Rollback

- **Before step 5:** restore `.env` from the timestamped backup created by
  `swap-gcp-key.ps1` and redeploy. The old key is still active.
- **After step 5:** the old key is gone. Create another key with the operator
  identity and repeat steps 2–4.

## Post-rotation checklist

- [ ] New key verified for the Sheets scope.
- [ ] Old key `afd3fbe2eab34944f89c9a9a588d86aeecf69aee` deleted.
- [ ] Local JSON and `.env` plaintext copies removed.
- [ ] Production deploy host updated.
- [ ] `gitleaks` full-history scan (ASE-SC-10) clean.
- [ ] Close ASE-2026-004 in `security/findings/REGISTER.md`.

## Related

- ASE-2026-005 — unreachable/reflog-held credential blobs were purged on
  2026-11-28. Reachable history still contains the seed-script admin password
  and a Telegram bot token; see the register before any history rewrite.
