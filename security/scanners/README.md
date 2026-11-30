# Scanner configurations

Everything in this folder is optional tooling that sits **on top of** the
scripts in `security/scripts/`. The scripts are the program; these are extra
coverage for people who prefer GUI scanners or need a tool the scripts do
not cover.

| Tool | Config here | When to run |
|---|---|---|
| OWASP ZAP | `zap/automation.yaml` | Every release, against staging |
| Nuclei | `nuclei/*.yaml`, `nuclei/config.yaml` | Weekly, against staging |
| Semgrep | `semgrep/asella.yml` | Every pull request |
| gitleaks | `gitleaks.toml` | Every pull request and weekly |
| Trivy | `trivy.yaml` | Every pull request and weekly |
| testssl.sh | `testssl/README.md` | Monthly, against production is fine |
| sqlmap | `sqlmap/README.md` | Quarterly, against staging, targeted only |
| Burp Suite | `burp/README.md` | Quarterly manual review, staging |

## Ground rules

1. **Active scanners run against staging only.** The only thing you point at
   production is a passive check (headers, TLS, public metadata).
2. **One scanner at a time.** ZAP, Nuclei, and sqlmap together will make a
   staging environment unusable and produce false positives.
3. **Keep the output.** Every run writes into `security/reports/`. Those files
   are the evidence for the findings register.
4. **Triage before you report.** A Nuclei match is a lead, not a finding.
   Reproduce it by hand and confirm it in the application before it enters
   `findings/REGISTER.md`.

---

## ZAP

```bash
docker run --rm \
  -e ZAP_TARGET="$SECURITY_TARGET" \
  -v "$PWD/security/scanners/zap:/zap/wrk" \
  -v "$PWD/security/reports:/zap/wrk/reports" \
  ghcr.io/zaproxy/zap-stable:latest \
  zap.sh -cmd automation.run -autorun /zap/wrk/automation.yaml
```

The plan runs a traditional spider, the AJAX spider (the storefront is a React
SPA, so the classic crawler misses most routes), a passive scan, and an active
scan. It excludes the Telegram webhook and the payment callback, because those
are external POST targets that generate noise.

**Authenticated scanning** is not in the plan because it needs a session. To
add it, use the ZAP "replay" add-on with a HAR file captured from a staff
session, or run `zap.sh -cmd openurl` with the `Authorization` header set by
an add-on. Capture the HAR from staging only.

## Nuclei

```bash
nuclei -u "$SECURITY_TARGET" \
  -config security/scanners/nuclei/config.yaml \
  -t security/scanners/nuclei/ \
  -t cves/ -t misconfiguration/ -t exposures/ \
  -o security/reports/nuclei-$(date +%F).txt
```

The custom templates in `nuclei/` are specific to this application:

| Template | What it finds |
|---|---|
| `asella-public-catalog-inventory.yaml` | Exact stock levels on the public catalog |
| `asella-public-archived-product-enumeration.yaml` | Archived products readable anonymously |
| `asella-cors-wildcard-or-reflection.yaml` | CORS approval for an untrusted origin |
| `asella-missing-security-headers.yaml` | API responses without HSTS or nosniff |
| `asella-order-price-tampering.yaml` | Order total following the client price (**creates an order**) |

Expect mostly informational findings from the community templates. The
interesting output is `exposures/` and `misconfiguration/`.

## Semgrep

```bash
semgrep --config security/scanners/semgrep/asella.yml \
        --config p/security-audit \
        --sarif --output security/reports/semgrep.sarif \
        backend/src frontend/src
```

`asella.yml` encodes the issues this codebase has already surfaced, so a
regression is caught in review rather than in the next quarterly scan.

## gitleaks

```bash
# Working tree
gitleaks dir --source . --config security/scanners/gitleaks.toml --redact

# Full git history
gitleaks git --source . --config security/scanners/gitleaks.toml --redact
```

Both are worth running. The history scan is the one that finds credentials
that were removed from the working tree but are still in old commits.

## Trivy

```bash
trivy fs --config security/scanners/trivy.yaml --format json \
  --output security/reports/trivy.json .
```

## testssl.sh

See `testssl/README.md`.

## sqlmap

See `sqlmap/README.md`.

## Burp Suite

See `burp/README.md`.
