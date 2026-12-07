/**
 * frontend/scripts/write-release.mjs
 *
 * Writes dist/release.json — the description of the build that is about to
 * be uploaded. Frontend/src/components/ui/UpdateNotice.tsx polls it, and a
 * change of `id` is what tells an open tab that the shop was updated.
 *
 * Run by postbuild.js, so it is part of every `npm run build` and cannot be
 * forgotten during a deploy. Nothing here reads the database or the
 * network: the notes come from --notes (or a --notes-file) and from
 * RELEASE_NOTES in the environment.
 *
 *   node scripts/write-release.mjs
 *   node scripts/write-release.mjs --notes "Price editing in the order drawer" --title "Shop updated"
 *
 * The id is derived from the build (the CACHE_VERSION the postbuild step
 * just stamped into sw.js), so rebuilding the same catalogue does not
 * announce a new version — only real new output does. `--force` overrides
 * that for a hand-made announcement.
 */

import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const distDir = path.resolve(here, '..', 'dist')
const swPath = path.join(distDir, 'sw.js')

function arg(name) {
  const index = process.argv.indexOf(`--${name}`)
  if (index === -1) return undefined
  const value = process.argv[index + 1]
  return value && !value.startsWith('--') ? value : undefined
}

function collectNotes() {
  const notes = []

  const single = arg('note')
  if (single && single.trim()) notes.push(single.trim())

  const list = arg('notes')
  if (list && list.trim()) {
    for (const line of list.split(/\r?\n/)) {
      const cleaned = line.replace(/^\s*[-*·]\s*/, '').trim()
      if (cleaned) notes.push(cleaned)
    }
  }

  const notesFile = arg('notes-file')
  if (notesFile && fs.existsSync(notesFile)) {
    for (const line of fs.readFileSync(notesFile, 'utf8').split(/\r?\n/)) {
      const cleaned = line.replace(/^\s*[-*·]\s*/, '').trim()
      if (cleaned) notes.push(cleaned)
    }
  }

  const fromEnv = (process.env.RELEASE_NOTES || '').trim()
  if (fromEnv) {
    for (const line of fromEnv.split(/\r?\n/)) {
      const cleaned = line.replace(/^\s*[-*·]\s*/, '').trim()
      if (cleaned) notes.push(cleaned)
    }
  }

  // Two lines is all the notice shows; a third would be a changelog in a
  // corner of somebody's screen.
  return [...new Set(notes)].slice(0, 2)
}

function buildId() {
  const parts = []
  // The postbuild step stamps a content hash of the build into sw.js. That
  // is the most honest fingerprint of "this deploy is different".
  if (fs.existsSync(swPath)) {
    const sw = fs.readFileSync(swPath, 'utf8')
    const match = sw.match(/CACHE_VERSION\s*=\s*'([^']+)'/)
    if (match) parts.push(match[1])
  }
  if (fs.existsSync(path.join(distDir, 'index.html'))) {
    parts.push(createHash('sha256')
      .update(fs.readFileSync(path.join(distDir, 'index.html')))
      .digest('hex')
      .slice(0, 16))
  }
  return parts.length > 0 ? parts.join('-') : Date.now().toString(36)
}

const target = path.join(distDir, 'release.json')
if (!fs.existsSync(distDir)) {
  console.error('[release] dist/ does not exist — build first')
  process.exit(1)
}

const notes = collectNotes()
const title = (arg('title') || process.env.RELEASE_TITLE || '').trim() || undefined
const computed = buildId()

// Keep the timestamp of an unchanged build, so re-running a build does not
// look like a deploy that just happened.
let previous = null
try { previous = JSON.parse(fs.readFileSync(target, 'utf8')) } catch { /* first build */ }

const forced = process.argv.includes('--force')
const unchanged = previous && previous.id === computed && !forced

const payload = {
  id: computed,
  released_at: unchanged ? previous.released_at : new Date().toISOString(),
  title: title ?? previous?.title,
  notes: notes.length > 0 ? notes : (previous?.notes ?? []),
}

if (!payload.title) delete payload.title

fs.writeFileSync(target, JSON.stringify(payload, null, 2) + '\n')
console.log(`✅ dist/release.json → id ${payload.id}${unchanged ? ' (unchanged build)' : ''}`)
