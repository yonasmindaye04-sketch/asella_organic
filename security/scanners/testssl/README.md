# testssl.sh — TLS posture

`testssl.sh` is the detailed TLS scanner. The built-in `passive-headers.mjs`
suite does a quick handshake check; testssl.sh covers protocol versions, cipher
suites, certificate chain, and HSTS preload eligibility.

## Install

```bash
git clone --depth 1 https://github.com/drwetter/testssl.sh.git
cd testssl.sh
```

## Run

Against production (read-only, safe):

```bash
./testssl.sh --quiet --warnings off --outfile ../security/reports/testssl-$(date +%F).txt \
  https://www.asellaorganic.com
```

Against staging, including the API host:

```bash
./testssl.sh --quiet --warnings off --severity MEDIUM \
  --outfile ../security/reports/testssl-staging-$(date +%F).txt \
  "$SECURITY_TARGET" "$SECURITY_TARGET/api/health"
```

Docker, if you would rather not install it:

```bash
docker run --rm -v "$PWD/security/reports:/reports" \
  driftys3c/testssl.sh --quiet --warnings off --outfile /reports/testssl.txt \
  https://www.asellaorganic.com
```

## What to check in the output

| Check | Expected |
|---|---|
| TLS 1.0 / 1.1 | not offered |
| TLS 1.2 / 1.3 | offered |
| Forward secrecy | yes on the main ciphers |
| Certificate chain | complete, trusted |
| Certificate expiry | more than 21 days away |
| HSTS | `max-age >= 31536000`, `includeSubDomains` |
| OCSP stapling | supported |
| Server defaults | no renegotiation, no compression (CRIME) |

## Interpretation

- **Protocol support is a hard gate.** TLS 1.0 or 1.1 offered is a finding.
- **Cipher count is not a finding.** A modern server offers many ciphers; what
  matters is that none of them are broken.
- **testssl's "Vulnerable" headline is not a finding on its own.** Read the
  detail line. If it is a BEAST/ROBOT theoretical note on a cipher the server
  does not negotiate in practice, record it as informational.

## After a clean run

Check HSTS preload eligibility at <https://hstspreload.org> — but only submit
after confirming every subdomain of `asellaorganic.com` is HTTPS-only. A
premature submission breaks access to the affected hosts for a year.
