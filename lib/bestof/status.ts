/**
 * Setup-screen data for Best Of: taste profile, per-source status and
 * per-genre album counts. Local DB only — cheap enough to call on every view.
 */
import { getBestOfSources, dbExists } from '../db'
import { SOURCES, CUSTOM_SOURCE } from './sources'
import { getRefreshState, type RefreshState } from './ingest'
import { rankCandidates, tasteProfile, defaultGenres, type GenreShare } from './aggregate'

export interface SourceStatus {
  id: string
  name: string
  detail: string
  status: 'ok' | 'partial' | 'pending' | 'blocked' | 'needs-credentials' | 'missing' | 'error'
  albumCount: number
  /** Units that can't be fetched and accept pasted list text instead. */
  pasteUrls: string[]
}

export interface BestOfSetup {
  year: number
  profile: GenreShare[]
  defaultGenres: string[]
  sources: SourceStatus[]
  genreCounts: Record<string, { albums: number; newArtists: number }>
  totalAlbums: number
  /** Background source refresh, if one is running or recently finished. */
  refresh: RefreshState | null
}

export function getBestOfSetup(year: number): BestOfSetup {
  if (!dbExists()) {
    return { year, profile: [], defaultGenres: [], sources: [], genreCounts: {}, totalAlbums: 0, refresh: null }
  }
  const rows = getBestOfSources(year)
  const byUrl = new Map(rows.map((r) => [r.url, r]))
  const now = new Date()

  const sources: SourceStatus[] = []
  for (const s of SOURCES) {
    const units = s.units(year, now)
    if (units.length === 0) {
      sources.push({ id: s.id, name: s.name, detail: `No ${year} list configured — add its URL`, status: 'missing', albumCount: 0, pasteUrls: [] })
      continue
    }
    const unitRows = units.map((u) => byUrl.get(u.url))
    const ok = unitRows.filter((r) => r?.status === 'ok')
    const albums = ok.reduce((n, r) => n + (r?.album_count ?? 0), 0)
    // Pasting is only offered for list pages; a subreddit has nothing to paste.
    const blocked = s.kind === 'list'
      ? units.filter((u, i) => ['blocked', 'error'].includes(unitRows[i]?.status ?? ''))
      : []
    const failed = units.filter((u, i) => ['blocked', 'error'].includes(unitRows[i]?.status ?? ''))
    const statuses = new Set(unitRows.map((r) => r?.status ?? 'pending'))

    let status: SourceStatus['status']
    let detail: string
    if (statuses.has('needs-credentials')) {
      status = 'needs-credentials'
      detail = 'Needs Reddit API keys (REDDIT_CLIENT_ID / REDDIT_CLIENT_SECRET)'
    } else if (ok.length === units.length) {
      status = 'ok'
      detail = units.length > 1 ? `${units.length} ${s.kind === 'reddit' ? 'subreddits' : 'lists'} read` : (ok[0]?.detail ?? 'read')
    } else if (ok.length > 0) {
      status = 'partial'
      detail = `${ok.length} of ${units.length} ${s.id === 'everything-is-noise' ? 'months' : s.kind === 'reddit' ? 'subreddits' : 'lists'} read`
    } else if (s.kind === 'reddit' && failed.length) {
      status = 'error'
      detail = 'Reddit archive (Arctic Shift) is busy — Refresh again later'
    } else if (blocked.length) {
      status = 'blocked'
      detail = 'Site blocked the request and has no Web Archive copy — paste the list instead'
    } else if (statuses.has('missing')) {
      status = 'missing'
      detail = s.kind === 'reddit' ? 'No year-end threads yet' : 'Not published yet'
    } else {
      status = 'pending'
      detail = 'Not read yet'
    }
    sources.push({ id: s.id, name: s.name, detail, status, albumCount: albums, pasteUrls: blocked.map((u) => u.url) })
  }
  // User-added lists, then publication lists discovered via Reddit link posts.
  const extra = rows
    // Dead links found on Reddit (404s) are just noise; user-added ones always show.
    .filter((r) => r.source_id === CUSTOM_SOURCE.id || (r.source_id === 'discovered' && r.status !== 'missing'))
    .sort((a, b) => (a.source_id === b.source_id ? b.album_count - a.album_count : a.source_id === 'custom' ? -1 : 1))
  for (const r of extra) {
    const origin = r.source_id === 'custom' ? 'Added list' : 'Linked on Reddit'
    const ok = r.status === 'ok'
    sources.push({
      id: r.url,
      name: r.label ?? new URL(r.url).hostname.replace(/^www\./, ''),
      detail: ok
        ? `${origin}${r.detail && r.detail.includes('Web Archive') ? ` · ${r.detail.split(' · ').pop()}` : ''}`
        : r.status === 'pending'
          ? `${origin} · not read yet`
          : `${origin} — couldn't be read, paste it instead`,
      status: ok ? 'ok' : r.status === 'pending' ? 'pending' : 'blocked',
      albumCount: r.album_count,
      pasteUrls: ok || r.status === 'pending' ? [] : [r.url],
    })
  }

  const profile = tasteProfile()
  const genreCounts: BestOfSetup['genreCounts'] = {}
  // Counts only — ranking order doesn't matter here.
  const candidates = rankCandidates(year, profile, { influence: 0 })
  for (const c of candidates) {
    if (!c.genre) continue
    const g = (genreCounts[c.genre] ??= { albums: 0, newArtists: 0 })
    g.albums++
    if (!c.knownByName) g.newArtists++
  }

  return {
    year,
    profile,
    defaultGenres: defaultGenres(profile),
    sources,
    genreCounts,
    totalAlbums: candidates.length,
    refresh: getRefreshState(year),
  }
}
