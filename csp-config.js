/**
 * csp-config.js
 * Single source of truth for Asella Organic Content-Security-Policy.
 * Shared between Express (Helmet) and the frontend Vite build (for .htaccess).
 *
 * This is the ONLY place a CSP directive may be declared. A hand-written
 * `Header always set Content-Security-Policy` in frontend/public/.htaccess used
 * to coexist with the header postbuild.js appends from this file. Apache emits
 * both, browsers enforce the intersection of multiple policies, and the stricter
 * one silently won — so YouTube embeds and Cloudflare Insights broke in
 * production while `npm run check-csp` still reported success.
 *
 * See DEPLOYMENT_GOTCHAS.md and MINIAPP_CLOUDFLARE_RUNBOOK.md §11.2.
 *
 * 2026-11-25 patch (ZAP remediation, see ZAP_MITIGATION_PLAN.md):
 *   • Removed the "https:" wildcard from img-src — enumerate the real image
 *     hosts only (Cloudinary, YouTube thumbs, Google avatars, self).
 *   • Removed the "*.google.com" / "*.run.app" / "*.telegram.org" wildcards
 *     from frame-src and frame-ancestors — list only the hosts the
 *     integration actually uses.
 *   • style-src: dropped 'unsafe-inline'. The inline <style> block that
 *     carried the @font-face rules moved to frontend/public/critical.css,
 *     and the three runtime <style> elements were externalised, so no
 *     stylesheet or style block is inline any more.
 *   • style-src-attr keeps 'unsafe-inline' for element style attributes
 *     only. It is deliberately narrow: it does not allow a <style> block,
 *     a stylesheet, or an inline event handler.
 *   • Added worker-src, manifest-src, media-src so worker/manifest/media
 *     requests stop falling through to default-src 'self' (which silently
 *     allows them today, but ZAP flagged as overly broad).
 */
module.exports = {
  defaultSrc: ["'self'"],
  baseUri: ["'self'"],
  formAction: ["'self'"],

  // No 'unsafe-inline': postbuild.js fails the build if an inline <script>
  // appears in index.html or tma.html. Put new scripts in frontend/public/.
  scriptSrc: ["'self'", "https://telegram.org", "https://static.cloudflareinsights.com"],

  // Critical CSS lives at /critical.css (external, same origin) and
  // postbuild.js adds its Sub-Resource Integrity hash to the tag.
  //
  // Fonts are self-hosted from /fonts, so no third-party stylesheet needs
  // to be allowed any more: the Google Fonts and cdnjs origins went away
  // with the fonts themselves.
  styleSrc: ["'self'"],

  // Only element style attributes (`style="…"`). This does NOT allow a
  // <style> block, an inline stylesheet, or an inline event handler.
  // The React components set colours and widths inline in ~150 places;
  // moving them all to utility classes is a separate refactor.
  styleSrcAttr: ["'unsafe-inline'"],

  // ── img-src ────────────────────────────────────────────────────────────────
  // Replacement for the previous "https:" wildcard. Asella images live on
  // Cloudinary (`res.cloudinary.com`) and YouTube thumbnails (`i.ytimg.com`).
  // Google account avatars come from `lh3.googleusercontent.com`. data: URIs
  // are required for inline placeholders the React app generates.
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

  // res.cloudinary.com is required by connect-src, not just img-src. The
  // Media Library uploads via fetch/XHR to that host; img-src's "https:"
  // lets the resulting image render but does nothing for the upload itself,
  // so the browser blocks the request and the console reports
  // "Fetch API cannot load ... violates connect-src". Verified in the
  // production console on 2026-10-13.
  connectSrc: [
    "'self'",
    "https://api.asellaorganic.com",
    "https://res.cloudinary.com",
    "https://i.ytimg.com",
    "https://lh3.googleusercontent.com",
  ],

  // Self-hosted only. The icon font used to live on fonts.gstatic.com:
  // on networks that block that host the Material Symbols @font-face never
  // loaded, and every <span class="material-symbols-outlined">menu</span>
  // rendered the ligature name as text instead of the glyph.
  fontSrc: ["'self'", "data:"],

  // YouTube product videos are embedded in the storefront and dashboard.
  // Google Maps is used by the storefront "View on Map" location card
  // (https://maps.google.com/maps?...&output=embed).
  frameSrc: [
    "https://www.youtube.com",
    "https://youtube.com",
    "https://www.youtube-nocookie.com",
    "https://maps.google.com",
  ],
  mediaSrc: ["'self'", "https://res.cloudinary.com"],
  objectSrc: ["'none'"],

  // The previous "*.run.app", "*.google.com" and "*.telegram.org"
  // wildcards are gone — list the concrete hosts the ancestor chain needs:
  //   web.telegram.org    — Telegram Web, which frames the Mini App
  //   aistudio.google.com  — Google AI Studio consuming the catalog
  // If a new Cloud Run preview is needed, add it EXPLICITLY here rather
  // than re-adding the wildcard ZAP flagged.
  frameAncestors: [
    "'self'",
    "https://web.telegram.org",
    "https://aistudio.google.com",
  ],

  workerSrc: ["'self'", "blob:"],          // service worker registration
  manifestSrc: ["'self'"],                  // PWA manifest
  upgradeInsecureRequests: [],
};
