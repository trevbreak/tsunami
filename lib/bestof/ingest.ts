/**
 * Fetch → cache → extract every source unit for a year. Each unit is cached
 * in `bestof_sources` with a TTL and a content hash, so re-runs only spend
 * tokens on lists that actually changed.
 */
import { createHash } from 'crypto'
import {
  getBestOfSources,
  upsertBestOfSource,
  addDiscoveredSource,
  replaceBestOfMentions,
  type BestOfSourceRow,
} from '../db'
import { SOURCES, CUSTOM_SOURCE, DISCOVERED_SOURCE, REDDIT_QUERIES, type BestOfSource, type SourceUnit } from './sources'
import { fetchListText, fetchRedditText, type FetchResult } from './fetch'
import { extractAlbums } from './extract'
import { albumKey, canonicalGenre } from './normalize'

export type IngestEvent = { type: 'progress'; message: string; current: number; total: number }

interface Unit extends SourceUnit {
  source: BestOfSource
}

function allUnits(year: number, rows: BestOfSourceRow[]): Unit[] {
  const units: Unit[] = SOURCES.flatMap((s) => s.units(year, new Date()).map((u) => ({ ...u, source: s })))
  // User-added and Reddit-discovered list URLs (skipping any already covered).
  const known = new Set(units.map((u) => u.url))
  for (const r of rows) {
    const source = r.source_id === CUSTOM_SOURCE.id ? CUSTOM_SOURCE : r.source_id === DISCOVERED_SOURCE.id ? DISCOVERED_SOURCE : null
    if (!source || known.has(r.url)) continue
    units.push({ url: r.url, label: r.label ?? new URL(r.url).hostname.replace(/^www\./, ''), source })
  }
  return units
}

function isFresh(row: BestOfSourceRow | undefined, source: BestOfSource): boolean {
  if (!row) return false
  const age = Date.now() - new Date(row.fetched_at.replace(' ', 'T') + 'Z').getTime()
  // Failures retry daily; successes keep the source's TTL.
  const ttl = row.status === 'ok' ? source.ttlHours : 24
  return age < ttl * 3600_000
}

async function fetchUnit(unit: Unit, year: number, row?: BestOfSourceRow): Promise<FetchResult> {
  if (row?.pasted_text) return { status: 'ok', text: row.pasted_text, detail: 'pasted' }
  if (unit.source.kind === 'reddit') {
    const sub = unit.url.split(':')[1]
    return fetchRedditText(sub, REDDIT_QUERIES(year), year)
  }
  return fetchListText(unit.url, unit.source.maxPages ?? 1)
}

async function processUnit(unit: Unit, year: number, row: BestOfSourceRow | undefined, force: boolean) {
  const fetched = await fetchUnit(unit, year, row)
  for (const d of fetched.discovered ?? []) addDiscoveredSource(d.url, year, d.label)
  const base = { url: unit.url, source_id: unit.source.id, year, pasted_text: null }
  if (fetched.status !== 'ok') {
    upsertBestOfSource({ ...base, status: fetched.status, detail: fetched.detail, content_hash: null, album_count: 0 })
    return
  }
  const hash = createHash('sha1').update(fetched.text).digest('hex')
  if (!force && row?.status === 'ok' && row.content_hash === hash) {
    // Unchanged content — keep its mentions, just bump the fetch time.
    upsertBestOfSource({ ...base, status: 'ok', detail: row.detail, content_hash: hash, album_count: row.album_count })
    return
  }
  const albums = await extractAlbums(fetched.text, { sourceName: unit.label, kind: unit.source.kind, year })
  const seen = new Map<string, (typeof albums)[number]>()
  for (const a of albums) {
    const key = albumKey(a.artist, a.album)
    const prev = seen.get(key)
    // Same album twice in one source (e.g. across Reddit chunks): merge endorsements.
    if (prev) prev.endorsements += a.endorsements
    else seen.set(key, { ...a })
  }
  replaceBestOfMentions(
    unit.url,
    [...seen.entries()].map(([key, a]) => ({
      source_url: unit.url,
      source_id: unit.source.id,
      year,
      album_key: key,
      artist: a.artist.trim(),
      album: a.album.trim(),
      rank: a.rank,
      endorsements: Math.max(1, a.endorsements),
      genre: canonicalGenre(a.genre),
      subgenre: a.subgenre?.toLowerCase() ?? null,
    }))
  )
  upsertBestOfSource({
    ...base,
    status: 'ok',
    detail: fetched.detail,
    content_hash: hash,
    album_count: seen.size,
  })
}

/**
 * Ingest every unit for `year`. Fresh, cached units are skipped unless
 * `refresh`. Units run with modest concurrency; one failing never stops the rest.
 */
export async function* ingestYear(year: number, refresh = false): AsyncGenerator<IngestEvent> {
  // Pass 2 reads lists discovered during pass 1 (publication lists linked from Reddit).
  for (let pass = 0; pass < 2; pass++) {
    yield* ingestPass(year, pass === 0 && refresh)
  }
}

async function* ingestPass(year: number, refresh: boolean): AsyncGenerator<IngestEvent> {
  const rows = getBestOfSources(year)
  const byUrl = new Map(rows.map((r) => [r.url, r]))
  const units = allUnits(year, rows)
  const todo = units.filter((u) => refresh || !isFresh(byUrl.get(u.url), u.source))

  let done = 0
  const total = todo.length
  if (total === 0) return
  yield { type: 'progress', message: `Reading ${total} list${total > 1 ? 's' : ''}…`, current: 0, total }

  const queue = [...todo]
  const events: IngestEvent[] = []
  const worker = async () => {
    for (let u = queue.shift(); u; u = queue.shift()) {
      try {
        // Refresh re-fetches; extraction still only re-runs when content changed.
        await processUnit(u, year, byUrl.get(u.url), false)
      } catch (e) {
        upsertBestOfSource({
          url: u.url, source_id: u.source.id, year, status: 'error',
          detail: String(e).slice(0, 200), content_hash: null, pasted_text: null, album_count: 0,
        })
      }
      done++
      events.push({ type: 'progress', message: `Read ${u.label}`, current: done, total })
    }
  }
  const workers = Promise.all([worker(), worker(), worker()])
  // Drain progress events while workers run.
  let finished = false
  workers.then(() => { finished = true })
  while (!finished || events.length) {
    if (events.length) yield events.shift()!
    else await new Promise((r) => setTimeout(r, 150))
  }
  await workers
}

/** Re-extract one unit right now (used after pasting text or adding a URL). */
export async function ingestOne(url: string, year: number): Promise<void> {
  const rows = getBestOfSources(year)
  const row = rows.find((r) => r.url === url)
  const unit = allUnits(year, rows).find((u) => u.url === url)
  if (!unit) throw new Error(`Unknown source ${url}`)
  await processUnit(unit, year, row, true)
}

// ---------- Background refresh ----------
//
// A full refresh can take minutes (Reddit paging is paced for Arctic Shift), so
// it runs in the background: the Refresh button returns at once and the setup
// screen polls progress; generation uses the cached lists meanwhile.

export interface RefreshState {
  year: number
  running: boolean
  current: number
  total: number
  message: string
  finishedAt?: number
  error?: string
}

// On globalThis so dev-server module reloads don't lose a running refresh.
const g = globalThis as unknown as { __bestofRefresh?: Map<number, RefreshState> }
const refreshes = (g.__bestofRefresh ??= new Map())

export function getRefreshState(year: number): RefreshState | null {
  return refreshes.get(year) ?? null
}

/** Start refreshing `year` in the background; false if one is already running. */
export function startBackgroundRefresh(year: number, force: boolean): boolean {
  if (refreshes.get(year)?.running) return false
  const state: RefreshState = { year, running: true, current: 0, total: 0, message: 'Starting…' }
  refreshes.set(year, state)
  ;(async () => {
    try {
      for await (const ev of ingestYear(year, force)) {
        state.current = ev.current
        state.total = ev.total
        state.message = ev.message
      }
    } catch (e) {
      state.error = String(e)
    } finally {
      state.running = false
      state.finishedAt = Date.now()
    }
  })()
  return true
}
