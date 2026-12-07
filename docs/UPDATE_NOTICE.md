# Deploying a new version

The shop tells people, by itself, that it has been updated. Nothing has to
be announced by hand - but if you have one second, a line about what changed
makes the notice useful instead of mysterious.

## What a visitor sees

A small card at the bottom of the screen, over whatever page they are on:

```
  Shop updated
  - Price editing in the order drawer
  - A shorter orders list
  Updated 07 Dec 2026, 17:05
  [ Reload ]   [ Later ]
```

- One line of what changed (max two), the time in Addis, a Reload button and
  a quiet Later button. No modal, no auto-dismiss, and the page NEVER
  reloads itself - somebody may be halfway through an order.
- Reload is a hard reload: it empties the cached files, unregisters the
  service worker, then goes to the same page with a one-off ?v=...
  parameter so neither the browser nor Cloudflare can replay the old HTML.
  The parameter is removed from the address bar immediately after.
- Later hides that one notice for the rest of the visit. The next deploy
  shows a new one.
- Open tabs ask the server every 5 minutes, when the tab regains focus, and
  when it becomes visible again - that last one is what catches somebody
  coming back to a tab left open overnight.

## What makes it work

/release.json is written into dist/ by `npm run build`
(scripts/write-release.mjs, called from scripts/postbuild.js), so it is
in the archive and every deploy ships it:

```json
{
  "id": "v-982f742c-c5440b10e363219f",
  "released_at": "2026-12-07T14:33:45.570Z",
  "title": "Shop updated",
  "notes": ["Price editing in the order drawer"]
}
```

`id` comes from the build itself - the CACHE_VERSION the postbuild step
stamps into sw.js plus a hash of index.html. Rebuilding an unchanged site
therefore does not announce a new version; only new output does.

## Optional: say what changed

Before building (or before packaging, if you only need the manifest):

```bash
cd frontend
RELEASE_TITLE="Shop updated" \
RELEASE_NOTES="Price editing in the order drawer" \
node scripts/write-release.mjs --force
```

- RELEASE_NOTES may hold two lines separated by a newline; a third is
  dropped, so the card stays a reminder rather than a changelog.
- --force rewrites the timestamp even when the bundle is unchanged.
- A file works too: `node scripts/write-release.mjs --notes-file notes.txt`.
- Skipping this step is fine: the card then simply reads
  "New version available" with just the update time.

## Deploy order (unchanged)

1. Build the frontend once, so dist/ has the new index.html, assets, sw.js
   and release.json.
2. `python scripts/package-archives.py`, upload, `unzip -o` in ~/public_html.
3. Backend bundle and restart, as described in the release DEPLOY.md.

release.json travels in the same zip as the bundle it describes, so a
normal deploy is already correct.

## Checking it

```bash
curl -s https://www.asellaorganic.com/release.json
```

Then open the site in two tabs. Deploy anything (even a one-line change),
wait for the poll or click the other tab, and the card appears in the tab
that was already open. Reload it: sw.js shows the new CACHE_VERSION and the
address bar has no ?v=.
