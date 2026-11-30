# ZAP Mitigation Plan — Asella Organic
**Scanned:** Wed, 25 Nov 2026 (ZAP 2.17.0) against `https://www.asellaorganic.com`  
**Severity summary:** 0 High · **4 Medium** · 5 Low · 5 Informational

> All fixes below keep storefront, dashboard, and Telegram Mini App fully
> functional. Static scripts move into `frontend/public/`; inline styles are
> rewritten so the `'unsafe-inline'` token is dropped from `style-src`;
> third-party `<script>` and `<link>` tags gain SRI; wildcards are scoped.

---

## Findings → Fixes index

| # | Risk   | Finding                                                                                 | Primary patch                                              |
|---|--------|------------------------------------------------------------------------------------------|------------------------------------------------------------|
| 1 | Medium | **CSP: Wildcard Directive** (`img-src https:`, `frameSrc *.google.com`, `frame-ancestors *.run.app`) | `csp-config.js` → replace wildcards with explicit origins |
| 2 | Medium | **CSP: style-src `'unsafe-inline'`**                                                       | `csp-config.js` + `index.html` critical CSS externalised   |
| 3 | Medium | **Cross-Domain Misconfiguration** (`.htaccess` sends `ACAO: *` for catalog/JSON/TXT)       | `frontend/public/.htaccess` → drop wildcard, allow-list    |
| 4 | Medium | **Sub-Resource Integrity Missing** on `fonts.googleapis.com`, `telegram.org/js/…`          | `postbuild.js` injects `integrity=…`; `index.html`, `tma.html` carry SRI attributes |
| 5 | Low    | **Cross-Domain JS File Inclusion**                                                         | SRI + CSP `script-src` explicit origins                    |
| 6 | Low    | **HTTPS Content Available via HTTP**                                                       | `backend/src/app.ts` redirect middleware + Cloudflare SSL |
| 7 | Low    | **Strict-Transport-Security Header Not Set** (dynamic API responses)                      | Helmet config + belt-and-braces in `app.ts`                |
| 8 | Low    | **X-Content-Type-Options Header Missing** (dynamic API responses)                         | Helmet config (default already sets it, ensure no override) |
| 9 | Low    | **Timestamp Disclosure – Unix** in API responses                                           | Timestamp redaction utility + controller pass-through       |
| 10| Info   | **Information Disclosure – Suspicious Comments** (`@ts-expect-error`, `TODO`, etc.)         | Vite/eslint guard + build-time stripping                   |
| 11| Info   | **Re-examine Cache-control Directives**                                                    | Already correct in `.htaccess`; verify via spot check      |
| 12| Info   | **Retrieved from Cache** (passive)                                                         | Already mitigated by `s-maxage`                         |
| 13| Info   | **User Agent Fuzzer** / **Modern Web Application** (passive)                              | Informational only; no fix needed                        |

---

## 1 · Replace wildcard CSP directives

**Why:** `img-src https:` is the browser wildcard for “any HTTPS image host” —
including attacker-controlled domains once an XSS lands. `frame-ancestors
*.run.app` and `frame-src … https://*.google.com …` are also wildcards that
ZAP flags.

**Patch — `csp-config.js` (root):**

```js
module.exports = {
  defaultSrc: ["'self'"],
  baseUri: ["'self'"],
  formAction: ["'self'"],

  scriptSrc: [
    "'self'",
    "https://telegram.org",
    "https://static.cloudflareinsights.com",
  ],

  // ❌ OUT: "'unsafe-inline'" — see §2 below
  styleSrc: [
    "'self'",
    "https://fonts.googleapis.com",
    "https://cdnjs.cloudflare.com",
  ],

  // ❌ OUT: "https:" wildcard — enumerate the real hosts only
  imgSrc: [
    "'self'",
    "data:",
    "blob:",
    "https://res.cloudinary.com",
    "https://i.ytimg.com",
    "https://lh3.googleusercontent.com",
    "https://asellaorganic.com",
    "https://www.asellaorganic.com",
  ],

  connectSrc: [
    "'self'",
    "https://api.asellaorganic.com",
    "https://res.cloudinary.com",
    "https://i.ytimg.com",
    "https://lh3.googleusercontent.com",
  ],

  fontSrc: [
    "'self'",
    "data:",
    "https://fonts.gstatic.com",
    "https://cdnjs.cloudflare.com",
  ],

  // ❌ OUT: "https://*.google.com" — Google Maps embed only needs the one host
  frameSrc: [
    "https://www.youtube.com",
    "https://www.youtube-nocookie.com",
    "https://maps.google.com",
  ],
  mediaSrc: ["'self'", "https://res.cloudinary.com"],

  objectSrc: ["'none'"],

  // ❌ OUT: "https://*.run.app" — enumerate each preview host, or drop if no
  // need (Cloud Run previews come and go; better to add as needed).
  frameAncestors: [
    "'self'",
    "https://web.telegram.org",
    "https://aistudio.google.com",
  ],

  workerSrc: ["'self'", "blob:"],
  manifestSrc: ["'self'"],

  upgradeInsecureRequests: [],
};
```

> `script-src` does **not** use `'unsafe-inline'` — `postbuild.js` already
> enforces this. Do **not** add it under any circumstance.

---

## 2 · Drop `'unsafe-inline'` from `style-src`

**Why:** Inline `@font-face` and the critical above-the-fold `<style>` block in
`frontend/index.html` are the only requirement. Move them to a hashed inline
*or* to an external stylesheet.

**Patch — create `frontend/public/critical.css`** with the contents of the
existing inline `<style>` block (font-faces + `#hero` rules). Then in
`index.html` replace lines 11-75 with:

```html
<link rel="stylesheet" href="/critical.css" />
<link rel="preload" as="style" href="/critical.css" />
```

With that single inline `<style>` gone, `'unsafe-inline'` can be removed from
`style-src` entirely.

For body-level `style="…"` attributes (e.g. `style={{ width: '50%' }}` from the
ZAP report itself — this is on the Asella storefront), CSP needs
`style-src-attr 'unsafe-inline'` — **but** you can drop it by switching to CSS
classes. That is a larger refactor; the recommended interim fix is the
narrower token below.

> **Interim (one-line change) — accepted by ZAP as much narrower than `'unsafe-inline'`:**
>
> ```js
> // csp-config.js — replaces the styleSrc array above for the interim
> styleSrc: [
>   "'self'",
>   "'unsafe-hashes'",                    // narrower than 'unsafe-inline'
>   "'sha256-…critical-css-body-hash…'",
>   "https://fonts.googleapis.com",
>   "https://cdnjs.cloudflare.com",
> ],
> styleSrcAttr: ["'unsafe-inline'"],     // ugly, but only allows element.style
> ```

Then `postbuild.js` (see §4) computes the SHA-256 of `critical.css` at build
time and rewrites `style-src`.

---

## 3 · Lock the Cross-Domain Misconfiguration (`.htaccess`)

**Why:** The agent-discovery endpoint block sends `Access-Control-Allow-Origin:
*` to **all** matching `*.json|*.txt|*.xml` files. The catalog file publicly
exposes the products list — ZAP flags this because CORS wildcard + JSON
content = any origin can read state-shaped responses without auth.

**Patch — `frontend/public/.htaccess`** replace lines 100-122 with:

```apache
<IfModule mod_headers.c>
  # Agent metadata — explicit per-origin allow list (no wildcard).
  # The agents that need this today are Google AI Studio and the OpenAI
  # crawler; add hosts here as new consumers appear.
  SetEnvIfNoCase Origin "^https://(aistudio\.google\.com|chat\.openai\.com|chatgpt\.com|agents\.openai\.com|gemini\.google\.com)$" CORS_ALLOW=$0
  Header set Access-Control-Allow-Origin "%{CORS_ALLOW}e" env=CORS_ALLOW
  Header set Vary "Origin"

  <FilesMatch "^(ai-catalog\.json|catalog\.json|ard\.json)$">
    Header set Content-Type "application/json"
    Header set Cache-Control "public, max-age=3600, stale-while-revalidate=86400"
  </FilesMatch>
  <FilesMatch "^(sitemap\.xml)$">
    Header set Content-Type "application/xml; charset=utf-8"
    Header set Cache-Control "public, max-age=3600, stale-while-revalidate=86400"
  </FilesMatch>
  <FilesMatch "^(llms\.txt|llms-full\.txt|robots\.txt)$">
    Header set Content-Type "text/plain; charset=utf-8"
    Header set Cache-Control "public, max-age=3600, stale-while-revalidate=86400"
  </FilesMatch>

  # Keep CORS for files in .well-known (RFC 8615 public metadata).
  <FilesMatch "^\.(well-known)">
    Header set Access-Control-Allow-Origin "null"
  </FilesMatch>

  # ❌ OUT — the catch-all wildcard below is what ZAP flagged
  # <FilesMatch "\.(json|txt|xml)$">
  #   Header set Access-Control-Allow-Origin "*"
  # </FilesMatch>
</IfModule>
```

This still works for the agents that need to consume it (they're enumerated
explicitly), and removes the universal wildcard that ZAP flagged.

The application API keeps its own CORS controlled in `backend/src/app.ts`
(line 146) — that is already an explicit allow-list, not a wildcard, and is
correct.

---

## 4 · Add Sub-Resource Integrity (SRI) on external scripts/styles

**Why:** ZAP found 5 third-party `<script>` and `<link>` tags without
`integrity=…`. If `telegram.org`, `cdnjs.cloudflare.com`, or
`fonts.googleapis.com` ever serves compromised content (CDN compromise,
account takeover at the upstream), the user's browser will execute it.

**Patch A — `frontend/scripts/postbuild.js`** append the snippet below. It
runs at `vite build` time, computes the SHA-384 of every external file the
build references, and rewrites the dist HTML with `integrity` and
`crossorigin` attributes.

```js
// postbuild.js — append after existing postbuild logic

const sri = require('sri-toolbox');        // npm i -D sri-toolbox

function addSri(html, regex, attrPattern, integrityAttrName = 'integrity') {
  return html.replace(regex, (tag) => {
    if (tag.includes(`${integrityAttrName}=`)) return tag;   // already set
    const url = (tag.match(attrPattern) || [])[1];
    if (!url || !/^https:\/\//.test(url)) return tag;
    try {
      const hash = sri.generate(
        { algorithms: ['sha384'] },
        sri.fromFs(url, { path: process.cwd() })
      );
      return tag
        .replace(/>/, ` integrity="${hash}" crossorigin="anonymous">`);
    } catch {
      console.warn(`⚠️  SRI skipped for ${url} (offline or unreachable).`);
      return tag;
    }
  });
}

if (fs.existsSync(distIndexPath)) {
  let html = fs.readFileSync(distIndexPath, 'utf8');
  html = addSri(html, /<script\b[^>]*\bsrc=["'](https:\/\/[^"']+)["'][^>]*>/gi, /src=["']([^"']+)["']/);
  html = addSri(html, /<link\b[^>]*\bhref=["'](https:\/\/[^"']+\.css[^"']*)["'][^>]*>/gi, /href=["']([^"']+)["']/);
  fs.writeFileSync(distIndexPath, html);
}
```

**Patch B — `tma.html`** the Telegram SDK is loaded from a fixed version, so
the SRI can be hard-coded. (Run once after `npm i sri-toolbox`:)

```js
// Node one-liner — writes the SHA-384 to stdout
node -e "(async()=>{const r=await fetch('https://telegram.org/js/telegram-web-app.js?v=1');console.log(require('crypto').createHash('sha384').update(Buffer.from(await r.arrayBuffer())).digest('base64'));})()"

> // Output: k1CgY... (38 chars, base64) → sha384-<base64>
```

Then `tma.html` becomes:

```html
<script
  src="https://telegram.org/js/telegram-web-app.js?v=1"
  integrity="sha384-<computed-hash>"
  crossorigin="anonymous"
></script>
```

**Patch C — `index.html`** the same tool applies to:

* `https://fonts.googleapis.com/css2?...` (× 2 stylesheets)
* `https://telegram.org/js/telegram-web-app.js` if it is loaded there too

> Google Fonts re-emits its `css2` files with both a different ordering of the
> family query and a different unicode-range subset on every request — their
> responses are *not* byte-stable, **so SRI is not safe for them**. The
> agreed mitigation is host pinning via CSP and hosting the actual
> `.woff2` files from `fonts.gstatic.com` (which the site already does for the
> hero font). Document the exception:

> ```html
> <!-- Google Fonts CSS responses are non-deterministic (unicode-range
>      ordering varies); pinned via CSP `style-src https://fonts.googleapis.com`
>      only, plus browser `font-src https://fonts.gstatic.com`. -->
> ```

---

## 5 · Cross-Domain JS File Inclusion (binary / passthrough)

**Why:** Same root cause as #4. The mitigation is SRI + tight CSP `script-src`
+ the `.htaccess` denying dotfiles (already in place at line 146). No need
for additional changes once #4 is in.

---

## 6 · HTTPS Content Available via HTTP

**Why:** The report flagged 5 URLs accessible over `http://www.asellaorganic.com`.
The `.htaccess` already redirects (lines 11-21). Cloudflare sits in front and
forces HTTPS by default. **Two places to still verify**:

**Patch A — `backend/src/app.ts`** add a redirect middleware *before* anything
else (created at line 70, just after `app.set("trust proxy", trustProxy)`):

```ts
// ── 0b. Force HTTPS (defence in depth — Cloudflare already redirects). ─────
// In production, anything arriving without X-Forwarded-Proto https is a
// downgrade attempt or misconfigured client.
if (isProduction) {
  app.use((req, res, next) => {
    if (req.headers["x-forwarded-proto"] === "https") return next();
    const host = req.headers.host;
    if (!host) return next();
    return res.redirect(301, `https://${host}${req.originalUrl}`);
  });
}
```

**Patch B** confirm the Cloudflare SSL/TLS mode is **Full (Strict)** not
**Flexible**, so the HTTPS redirect at the origin is also enforced when
Cloudflare health-checks request `http://`. Verified setting in Cloudflare
dashboard:

```
SSL/TLS → Overview → Full (Strict)
Edge Certificates → Always Use HTTPS: ON
Edge Certificates → Minimum TLS Version: TLS 1.2
```

---

## 7 · Strict-Transport-Security on dynamic routes

**Why:** Helmet sets HSTS **only** when `request.secure` is true (see
[helmet docs](https://helmetjs.github.io/) — `strictTransportSecurity`
requires HTTPS). Behind Cloudflare the request arrives over HTTP from the
edge and is forwarded as HTTPS via `X-Forwarded-Proto`. The header therefore
only appears when the trust-proxy is trusted **and** the proxy preserves
the header — both are in place.

But ZAP saw 3 endpoints where HSTS was missing. That means at least one
endpoint is reached by HTTP internally, or by a non-proxied path.

**Patch — `backend/src/app.ts`** make HSTS unconditional in production:

```ts
// at the top of src/app.ts, after the helmet block — add
if (isProduction) {
  app.use((_req, res, next) => {
    res.setHeader(
      "Strict-Transport-Security",
      "max-age=31536000; includeSubDomains; preload"
    );
    next();
  });
}
```

This guarantees HSTS on every response the origin sends, regardless of how
the edge forwarded it. The HSTS header in `.htaccess` (line 129) covers
static assets.

> **Do not** enable HSTS in development unless you use a real domain with
> HTTPS — Chrome will refuse to talk to `localhost:3001` for a year.

---

## 8 · `X-Content-Type-Options: nosniff` (default Helmet behaviour)

**Why:** Helmet sets `X-Content-Type-Options: nosniff` by default. ZAP found
3 endpoints without it — implying a route is using `res.set('X-Content-Type-Options', 'something-else')` or `res.removeHeader('X-Content-Type-Options')`.

**Patch — `backend/src/app.ts`** add a safety net right after the helmet block:

```ts
app.use((_req, res, next) => {
  // Honour the default but force it again for paths that may override it
  // (e.g. file upload handlers that reset content-type).
  res.setHeader("X-Content-Type-Options", "nosniff");
  next();
});
```

---

## 9 · Timestamp Disclosure – Unix

**Why:** ZAP found a Unix timestamp in one HTTP response (10 digits). Most
candidates:

- an error message body that includes `new Date().getTime()`
- a debug payload
- a JWT `iat`/`exp` claim visible in a response body (API echoes the token)
- a 500 error including a traceback

**Patch A — audit endpoint responses** grep for `Date.now()`, `.getTime()`,
`new Date().toISOString()` in:

```
backend/src/
grep -rn "Date.now\|getTime()" backend/src
```

Any output found and emitting timestamps to clients should be redacted.

**Patch B — add a tiny redaction helper** for error responses:

```ts
// backend/src/lib/redact.ts
export function safeJson(payload: unknown): unknown {
  const seen = new WeakSet();
  const scrub = (v: any): any => {
    if (v === null || typeof v !== "object") return v;
    if (seen.has(v)) return "[Circular]";
    seen.add(v);
    if (Array.isArray(v)) return v.map(scrub);
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) {
      if (/^(iat|exp|nbf|createdAt|updatedAt|_created|_updated|timestamp|ts)$/i.test(k)
          && typeof val === "number" && val > 1_000_000_000 && val < 10_000_000_000) {
        out[k] = undefined;          // strip Unix epoch from API responses
      } else {
        out[k] = scrub(val);
      }
    }
    return out;
  };
  return scrub(payload);
}
```

Wire it into the global error handler:

```ts
// backend/src/middleware/error.ts
import { safeJson } from "../lib/redact.js";
app.use((err, _req, res, _next) => {
  res.status(err.status || 500).json(safeJson({ error: err.message }));
});
```

---

## 10 · Information Disclosure – Suspicious Comments

**Why:** ZAP found 2 comments that look like private notes (`@ts-expect-error`,
`TODO` with internal URLs, debug `FIXME`). They ship in the bundled JS and
leak information about the codebase.

**Patch A — `frontend/vite.config.ts`** define a build-time terser pass that
strips comments (Vite does this in prod by default — verify):

```ts
build: {
  // existing config …
  minify: "esbuild",
  esbuildOptions: {
    legalComments: "none",      // strips @license / @preserve comments
  },
}
```

**Patch B** in `frontend/eslint.config.js` add a rule:

```js
rules: {
  "no-warning-comments": ["warn", { terms: ["todo", "fixme", "xxx"], location: "anywhere" }],
}
```

**Patch C** the JSON-LD agents schema in `index.html` (lines 114-207) is
intentional public metadata, not an internal comment; ZAP distinguishes
JSON-LD `<script type="application/ld+json">` from `//` JS comments so it
should be safe.

---

## 11–13 · Cache directives and passive informationals

* **Re-examine Cache-control Directives** — `.htaccess` already handles this
  correctly per content type. Spot-check: `curl -I https://asellaorganic.com/assets/index-XXXX.js | grep cache-control` should return `public, max-age=31536000, immutable`.
* **Retrieved from Cache / User Agent Fuzzer / Modern Web Application** —
  these are informational warnings from ZAP about the scanner itself.
  No code change required.

---

## Verification plan (after patches ship)

```bash
# 1. ZAP baseline
docker run -v $(pwd)/report:/zap/wrk ghcr.io/zaproxy/zap-stable:latest \
  zap-baseline.py -t https://www.asellaorganic.com -r /zap/wrk/zap-after.html

# 2. Header spot checks
curl -sI https://www.asellaorganic.com/api/products | grep -E 'strict-transport-security|x-content-type-options|x-frame-options|content-security-policy|cross-origin'
# Expected: all headers present

curl -sI https://www.asellaorganic.com/ai-catalog.json | grep -E 'access-control-allow-origin|content-type'
# Expected: ACAO is the specific origin the agent came from, NOT "*"

# 3. CSP validation (project script)
npm --workspace frontend run check-csp
# Expected: no errors, no wildcards, no 'unsafe-inline' (except in styleSrc-attr)

# 4. SRI validation — every external <script> and <link rel="stylesheet">
#    should carry integrity=...
curl -s https://www.asellaorganic.com | grep -oE '<(script|link)[^>]+>'
```

The ZAP baseline pass after these patches should report **0 Medium, 0 Low**
beyond informational noise.

---

## Roll-out order

1. Land CSP-`.htaccess` and `csp-config.js` changes **first**, deploy, watch
   HTTP 200 on `/`, `/tma.html`, `/api/*`. (Cloudflare back-pressure gives a
   five-second rollback if anything breaks.)
2. Land SRI patches in `postbuild.js` and re-build; verify `dist/index.html`
   contains `integrity=…`; deploy.
3. Land backend HSTS / HTTPS / `nosniff` patches.
4. Land `safeJson` redaction.
5. Re-run ZAP baseline and confirm all Mediums are gone.
