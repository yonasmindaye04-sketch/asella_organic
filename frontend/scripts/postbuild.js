import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import crypto from 'crypto';
import { execFileSync } from 'node:child_process';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const cspConfigPath = path.resolve(__dirname, '../../csp-config.js');
const distDir = path.resolve(__dirname, '../dist');
const distIndexPath = path.join(distDir, 'index.html');
const htaccessPath = path.join(distDir, '.htaccess');
const swPath = path.join(distDir, 'sw.js');
const distTmaPath = path.join(distDir, 'tma.html');

// 1. Generate CSP string
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const cspConfig = require(cspConfigPath);

const cspString = Object.entries(cspConfig)
  .map(([key, values]) => {
    const directive = key.replace(/[A-Z]/g, m => '-' + m.toLowerCase());
    return `${directive} ${values.join(' ')}`;
  })
  .join('; ');

// 2. Append RewriteRule and CSP to .htaccess
if (fs.existsSync(htaccessPath)) {
  let htaccessContent = fs.readFileSync(htaccessPath, 'utf8');

  // Add RewriteRule if not exists
  if (!htaccessContent.includes('RewriteEngine On')) {
    htaccessContent += `\n
# ── 5. Single Page App Routing ───────────────────────────────────
<IfModule mod_rewrite.c>
  RewriteEngine On
  RewriteBase /
  RewriteRule ^index\\.html$ - [L]
  RewriteCond %{REQUEST_FILENAME} !-f
  RewriteCond %{REQUEST_FILENAME} !-d
  RewriteRule . /index.html [L]
</IfModule>
`;
  }

  // Add CSP Header (the generated one from csp-config.js).
  //
  // Any CSP already present in the file is REMOVED first, so dist/.htaccess
  // can never end up with two Content-Security-Policy headers. Apache emits
  // both and browsers enforce the intersection of multiple policies, so the
  // stricter one silently wins — that is what broke YouTube embeds and the
  // Cloudflare Insights script in production. See MINIAPP_CLOUDFLARE_RUNBOOK.md
  // section 11.2, and `npm run check-csp`, which requires exactly one.
  const cspHeaderPattern = /^[ \t]*Header (?:always )?set Content-Security-Policy.*$/gm;
  const handWrittenCsp = (htaccessContent.match(cspHeaderPattern) || []).length;
  if (handWrittenCsp > 0) {
    console.warn(`Removed ${handWrittenCsp} hand-written CSP header(s) from dist/.htaccess — the generated one from csp-config.js is the only policy.`);
  }
  htaccessContent = htaccessContent.replace(cspHeaderPattern, '');
  // Drop the section heading and any wrapper the removed header left empty.
  htaccessContent = htaccessContent.replace(/^[ \t]*#[ \t]*──[ \t]*6\.[ \t]*Content Security Policy[^\n]*\n/gm, '');
  htaccessContent = htaccessContent.replace(/<IfModule mod_headers\.c>\s*<\/IfModule>\n?/g, '');

  htaccessContent += `\n
# ── 6. Content Security Policy ───────────────────────────────────
<IfModule mod_headers.c>
  Header set Content-Security-Policy "${cspString}"
</IfModule>
`;

  fs.writeFileSync(htaccessPath, htaccessContent);
  console.log('✅ Updated dist/.htaccess with SPA RewriteRule and CSP.');
} else {
  console.warn('⚠️  dist/.htaccess not found. Skipping.');
}

// 2b. Move render-blocking <link rel="stylesheet">, <link rel="preconnect">,
// and <link rel="preload" as="font"> tags to the top of <head>. Vite injects
// CSS links at the end of <head> (after scripts), which delays first paint.
// Preconnect to cross-origin font hosts must come *before* the stylesheet
// that uses them. Font preloads must come before render-blocking CSS so the
// font download starts immediately instead of waiting for CSS to load.
// All references are external (src/href based) so this is CSP safe.
if (fs.existsSync(distIndexPath)) {
  let html = fs.readFileSync(distIndexPath, 'utf8');

  // Mask out <noscript> blocks so fallback stylesheets inside <noscript> are not extracted
  const noscriptBlocks = [];
  let processedHtml = html.replace(/<noscript>[\s\S]*?<\/noscript>/gi, (match) => {
    noscriptBlocks.push(match);
    return `<!--__NOSCRIPT_PLACEHOLDER_${noscriptBlocks.length - 1}__-->`;
  });

  // Extract preconnect links (must come first), font preloads, and stylesheet links.
  const preconnectRe = /<link[^>]+rel=["']preconnect["'][^>]*>/gi;
  const preloadFontRe = /<link[^>]+rel=["']preload["'][^>]*as=["']font["'][^>]*>/gi;
  const stylesheetRe = /<link[^>]+rel=["']stylesheet["'][^>]*>/gi;
  const preconnects = [...processedHtml.matchAll(preconnectRe)].map(m => m[0]);
  const preloadFonts = [...processedHtml.matchAll(preloadFontRe)].map(m => m[0]);
  const stylesheets = [...processedHtml.matchAll(stylesheetRe)].map(m => m[0]);

  if (preconnects.length === 0 && preloadFonts.length === 0 && stylesheets.length === 0) {
    console.log('ℹ️  No preconnect/preload-font/stylesheet links found in dist/index.html.');
  } else {
    // Remove all from their current positions.
    processedHtml = processedHtml.replace(preconnectRe, '');
    processedHtml = processedHtml.replace(preloadFontRe, '');
    processedHtml = processedHtml.replace(stylesheetRe, '');

    // Restore noscript blocks intact
    noscriptBlocks.forEach((block, idx) => {
      processedHtml = processedHtml.replace(`<!--__NOSCRIPT_PLACEHOLDER_${idx}__-->`, block);
    });

    // Insert right after the opening <head> tag: preconnects first, then font preloads,
    // then app stylesheets (render-blocking, but positioned early so download starts immediately).
    const headInsert = processedHtml.indexOf('<head>');
    if (headInsert !== -1) {
      const insertPos = headInsert + '<head>'.length;
      const block = [
        ...preconnects,
        ...preloadFonts,
        ...stylesheets,
      ].join('\n');
      const blockWithNewlines = '\n' + block + '\n';
      processedHtml = processedHtml.slice(0, insertPos) + blockWithNewlines + processedHtml.slice(insertPos);
      fs.writeFileSync(distIndexPath, processedHtml);
      console.log('✅ Moved ' + preconnects.length + ' preconnect + ' + preloadFonts.length + ' font preload + ' + stylesheets.length + ' stylesheet link(s) to top of dist/index.html head (render-blocking fix).');
    } else {
      console.warn('⚠️  No <head> tag found in dist/index.html. Skipping link reorder.');
    }
  }
}

// 2c. Sub-Resource Integrity for the resources the document references.
//
// ZAP reported "Sub-Resource Integrity Missing" on five third-party tags.
// Without `integrity`, a compromised CDN — or a tampered copy of our own
// asset — is executed by the browser as-is. The hash is computed over the
// exact bytes that ship in dist/, at build time.
//
//   • Local files — hashed from the file in dist/ (the Vite bundles and the
//     scripts copied from public/).
//   • Remote files — hashed by fetching them during the build. A fetch
//     failure (an offline build) skips the tag rather than shipping a hash
//     that cannot match.
//
// A tag is only rewritten when the resource can be hashed with certainty.
// A wrong hash is worse than no hash: the browser refuses the resource and
// the page breaks.
//
// EXCEPTION — two remote resources are deliberately NOT hashed:
//
//   • fonts.googleapis.com — the css2 responses are not byte-stable: the
//     unicode-range subsets come back in a different order on every
//     request, so a hash taken from one response would break the
//     stylesheet on the next. The host is pinned by CSP instead.
//   • telegram.org/js/telegram-web-app.js — served unversioned (the `?v=1`
//     is not a version pin), so any hash we publish breaks the Mini App
//     the moment Telegram updates the file. The host is pinned by CSP
//     instead.
//
// /critical.css gets a content-derived query string as well: it is a
// stable path, so without it a cached copy could outlive the deploy that
// changed it and the hash in the new HTML would no longer match.
const SRI_ALGORITHM = 'sha384';
const SRI_SKIP_HOSTS = new Set(['fonts.googleapis.com', 'telegram.org']);

function sriHashForBuffer(buffer) {
  return `${SRI_ALGORITHM}-${crypto.createHash(SRI_ALGORITHM).update(buffer).digest('base64')}`;
}

function sriHashForLocalFile(url) {
  const clean = url.split('#')[0].split('?')[0];
  if (!clean.startsWith('/')) return null;
  const filePath = path.resolve(distDir, `.${clean}`);
  // Never hash anything outside dist/.
  if (!filePath.startsWith(path.resolve(distDir) + path.sep)) return null;
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return null;
  return sriHashForBuffer(fs.readFileSync(filePath));
}

async function sriHashForRemoteFile(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (SRI_SKIP_HOSTS.has(parsed.hostname)) return null;
  try {
    const response = await fetch(url, { redirect: 'follow' });
    if (!response.ok) return null;
    const buffer = Buffer.from(await response.arrayBuffer());
    return sriHashForBuffer(buffer);
  } catch {
    // Offline build: skip the tag rather than guess a hash.
    return null;
  }
}

async function addSriToHtml(html) {
  const tagRe = /<(script|link)\b[^>]*>/gi;
  let out = '';
  let cursor = 0;
  let hashed = 0;
  let skipped = 0;

  for (const match of html.matchAll(tagRe)) {
    const tag = match[0];
    out += html.slice(cursor, match.index);

    // Only the tags where `integrity` means something. An <link rel="icon">
    // or <link rel="alternate"> is a hint, not a subresource the browser
    // fetches into the page, so a hash there is noise.
    const isScript = /^<script\b/i.test(tag);
    const relMatch = tag.match(/\brel\s*=\s*"([^"]+)"/i) || tag.match(/\brel\s*=\s*'([^']+)'/i);
    const rel = relMatch ? relMatch[1].toLowerCase() : '';
    const isSubresource = isScript || rel === 'stylesheet' || rel === 'modulepreload';

    const urlMatch =
      tag.match(/\b(?:src|href)\s*=\s*"([^"]+)"/i) || tag.match(/\b(?:src|href)\s*=\s*'([^']+)'/i);
    const url = urlMatch ? urlMatch[1] : null;

    let integrity = null;
    if (url && isSubresource && !/\bintegrity\b/i.test(tag)) {
      if (url.startsWith('/')) {
        integrity = sriHashForLocalFile(url);
      } else if (/^https:\/\//i.test(url)) {
        integrity = await sriHashForRemoteFile(url);
      }
    }

    if (!integrity) {
      if (url && isSubresource) skipped++;
      out += tag;
    } else {
      // Build the tag once: the closing bracket is consumed by the
      // replacement, so a second pass over the tail would not find it.
      let newTag = tag.replace(/\s*\/?>$/, '');
      newTag += ` integrity="${integrity}"`;
      // A bare `crossorigin` (no value) is the common form Vite emits.
      if (!/\bcrossorigin\b/i.test(tag)) {
        // SRI is checked on a CORS-mode response, so the request needs the
        // attribute. Same-origin resources pass the check without an
        // Access-Control-Allow-Origin header.
        newTag += ' crossorigin="anonymous"';
      }
      newTag += '>';
      out += newTag;
      hashed++;
    }
    cursor = match.index + tag.length;
  }
  out += html.slice(cursor);
  return { html: out, hashed, skipped };
}

// Version every URL-stable file the document references before hashing it.
//
// Vite's /assets/* names carry the content hash, but the helpers copied from
// public/ keep a stable path. With a 30-day TTL on .js/.css, Cloudflare keeps
// replaying the copy it cached on the day of the deploy; the SRI hash in the
// new index.html no longer matches it and the browser blocks the file. That is
// how every icon on the site turned back into the word "menu": async-css.js
// was blocked at the edge, so the font stylesheets preloaded behind it were
// never activated.
//
// ?v=<sha256 of the file> gives each version its own cache key, so the edge can
// only ever serve bytes that match the hash taken from the same build.
const STABLE_ASSETS = [
  '/critical.css',
  '/async-css.js',
  '/polyfills.js',
  '/fonts/text.css',
  '/fonts/icons.css',
  '/manifest.webmanifest',
];

function versionStableAssets(html) {
  let out = html;
  for (const assetPath of STABLE_ASSETS) {
    const quoted = [`"${assetPath}"`, `'${assetPath}'`];
    if (!quoted.some((q) => out.includes(q))) continue;
    const filePath = path.join(distDir, `.${assetPath}`);
    if (!fs.existsSync(filePath)) continue;
    const hash = crypto.createHash('sha256')
      .update(fs.readFileSync(filePath))
      .digest('hex')
      .slice(0, 8);
    for (const q of quoted) {
      out = out.split(q).join(q[0] + assetPath + `?v=${hash}` + q[0]);
    }
  }
  return out;
}

if (fs.existsSync(distIndexPath)) {
  const indexHtml = fs.readFileSync(distIndexPath, 'utf8');
  const result = await addSriToHtml(versionStableAssets(indexHtml));
  fs.writeFileSync(distIndexPath, result.html);
  console.log(`✅ Added Sub-Resource Integrity to ${result.hashed} tag(s) in dist/index.html (${result.skipped} skipped).`);
}

if (fs.existsSync(distTmaPath)) {
  const tmaHtml = fs.readFileSync(distTmaPath, 'utf8');
  const result = await addSriToHtml(versionStableAssets(tmaHtml));
  fs.writeFileSync(distTmaPath, result.html);
  console.log(`✅ Added Sub-Resource Integrity to ${result.hashed} tag(s) in dist/tma.html (${result.skipped} skipped).`);
}

// 3. Update sw.js __VERSION__
if (fs.existsSync(swPath)) {
  const hash = crypto.randomBytes(4).toString('hex');
  const swContent = fs.readFileSync(swPath, 'utf8');
  const updatedSw = swContent.replace('__VERSION__', `v-${hash}`);
  fs.writeFileSync(swPath, updatedSw);
  console.log(`✅ Updated dist/sw.js cache version to v-${hash}`);
} else {
  console.warn('⚠️  dist/sw.js not found. Skipping.');
}

// 4. Regression check — fail if any inline <script> block exists in dist/index.html
//
// WHY: The site CSP has no 'unsafe-inline' in script-src. Any inline <script>
// block (no src= attribute) will be silently blocked in production.
// Vite itself only emits <script type="module" src="..."> tags for this project
// (no @vitejs/plugin-legacy = no inline module-preload polyfill), so any
// inline <script> found here was added manually and must be externalised.
//
// Allowed patterns (must have a src= or be Vite's own type="module" tag):
//   <script type="module" src="/assets/index-xxx.js">  ← Vite bundle entry
//   <script src="/polyfills.js">                        ← externalised polyfill
// Blocked pattern (no src=):
//   <script>...code...</script>                         ← CSP violation!

if (fs.existsSync(distIndexPath)) {
  const html = fs.readFileSync(distIndexPath, 'utf8');

  // Strip HTML comments first so that comment text mentioning <script>
  // (like our own CSP notice comment) doesn't trigger a false positive.
  const htmlWithoutComments = html.replace(/<!--[\s\S]*?-->/g, '');

  // Match <script> tags that have NO src= attribute (i.e. inline scripts).
  // The negative lookahead (?![^>]*\bsrc=) skips any tag that contains src=.
  const inlineScriptRe = /<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?<\/script>/gi;
  const inlineMatches = htmlWithoutComments.match(inlineScriptRe) ?? [];


  // Filter out empty self-closing variants that Vite may emit for edge cases.
  const violations = inlineMatches.filter(tag => {
    if (/type=["\']application\/(ld\+json|json)["\']/i.test(tag)) return false;
    // Strip the opening/closing tags and check if there is actual content.
    const inner = tag.replace(/^<script[^>]*>/i, '').replace(/<\/script>/i, '').trim();
    return inner.length > 0;
  });

  if (violations.length > 0) {
    console.error('');
    console.error('❌ CSP VIOLATION DETECTED in dist/index.html!');
    console.error('   Found ' + violations.length + ' inline <script> block(s) without a src= attribute.');
    console.error('   These will be blocked by the site CSP in production (no \'unsafe-inline\').');
    console.error('');
    console.error('   Fix: move the script content to a file in frontend/public/');
    console.error('        and reference it with <script src="/yourfile.js"></script>.');
    console.error('   See DEPLOYMENT_GOTCHAS.md §6 for details.');
    console.error('');
    violations.forEach((v, i) => {
      const preview = v.length > 120 ? v.slice(0, 120) + '...' : v;
      console.error(`   Violation ${i + 1}: ${preview}`);
    });
    process.exit(1);
  } else {
    console.log('✅ No inline <script> blocks found in dist/index.html (CSP safe).');
  }
} else {
  console.warn('⚠️  dist/index.html not found. Skipping inline-script check.');
}

// The standalone Telegram Mini App has the same CSP constraint, so verify it
// too. A violation here would break the bot store in production only.
if (fs.existsSync(distTmaPath)) {
  const tmaHtml = fs.readFileSync(distTmaPath, 'utf8').replace(/<!--[\s\S]*?-->/g, '');
  const inlineScriptRe = /<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?<\/script>/gi;
  const tmaViolations = (tmaHtml.match(inlineScriptRe) ?? []).filter(tag => {
    const inner = tag.replace(/^<script[^>]*>/i, '').replace(/<\/script>/i, '').trim();
    return inner.length > 0;
  });

  if (tmaViolations.length > 0) {
    console.error('');
    console.error('❌ CSP VIOLATION DETECTED in dist/tma.html!');
    console.error('   The Telegram Mini App would be blocked in production.');
    console.error('');
    process.exit(1);
  }

  if (!tmaHtml.includes('telegram.org/js/telegram-web-app.js')) {
    console.error('');
    console.error('❌ dist/tma.html is missing the Telegram WebApp SDK script tag.');
    console.error('   window.Telegram.WebApp would be undefined and every Mini App');
    console.error('   request would fail initData verification.');
    console.error('');
    process.exit(1);
  }

  console.log('✅ dist/tma.html is CSP safe and loads the Telegram SDK.');
} else {
  console.warn('⚠️  dist/tma.html not found. Was the Mini App entry built?');
}

// 5. Describe this build for the "New version available" notice.
//
// WHY: the notice compares the running page against dist/release.json.
// Writing it here means no deploy can ship without it, so a release that
// nobody described still announces itself and offers the reload.
if (fs.existsSync(distDir)) {
  const releaseScript = path.join(__dirname, 'write-release.mjs');
  if (fs.existsSync(releaseScript)) {
    try {
      execFileSync(process.execPath, [releaseScript], { stdio: 'inherit' });
    } catch (err) {
      console.warn('⚠️  dist/release.json was not written:', err && err.message);
    }
  }
}
