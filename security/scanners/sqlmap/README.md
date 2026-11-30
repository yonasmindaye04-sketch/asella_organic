# sqlmap — targeted injection regression

Every query in this codebase is parameterised, so a broad sqlmap run has a
very low yield and a high noise rate. Run it as a **targeted regression** on
the handful of parameters that reach a query with a dynamic shape.

## Install

```bash
git clone --depth 1 https://github.com/sqlmapproject/sqlmap.git
cd sqlmap
python3 sqlmap.py -r ../security/scanners/sqlmap/orders.request -p phone,city,location,notes --batch
```

## Targets worth running

| Parameter | Endpoint | Why |
|---|---|---|
| `search`, `tag` | `GET /api/products` | Free-text `LIKE` filter |
| `search`, `city`, `source` | `GET /api/customers` | Multiple free-text filters |
| `search`, `status` | `GET /api/stock` | Free-text and enum filters |
| `phone`, `city`, `location`, `notes` | `POST /api/orders` | Customer-supplied strings written to the database |
| `sort`, `dir` | `GET /api/products`, `GET /api/customers` | `ORDER BY` allow-list |

`sort` and `dir` are the interesting ones, because `ORDER BY` cannot take a
bound parameter. The code resolves them through an allow-list — confirm that
still holds.

## Rules

1. **Staging only.** sqlmap sends real attack payloads.
2. **Use `--level=2 --risk=1`**, not `--risk=3 --level=5`. The higher settings
   add time-based and OR-heavy payloads that mostly produce false positives
   on a well-parameterised API.
3. **Do not use `--os-shell` or `--sql-shell`.** There is no need to touch the
   database host.
4. **Set `--time-sec=5`** so slow MariaDB instances do not look vulnerable.
5. **One parameter at a time** with `-p`, so a clean result is unambiguous.

## If sqlmap reports an injectable parameter

Do not accept the result as-is. Reproduce it manually:

1. Take the reported payload.
2. Send it by hand with `curl` and confirm the response differs.
3. Check whether the difference is a generic validation error (a false
   positive) or genuinely altered data.
4. Only then raise a finding, and include the exact request and response.

The deterministic timing probe in `security/scripts/exposure-probes.mjs`
(`ASE-EXPO-05`) already covers the time-based case on the search parameter.
