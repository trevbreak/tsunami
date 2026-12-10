/**
 * Best Of pipeline: ingest lists → rank by consensus × taste → resolve on
 * TIDAL → drop known artists/tracks → pick each album's most popular tracks →
 * interleave genres. Only the list extraction (cached) touches an LLM.
 */
import {
  getBestOfAlbum,
  getBestOfAlbumByTidalId,
  getBestOfMentions,
  getKnownMusic,
  upsertBestOfAlbum,
  type BestOfAlbumRow,
} from '../db'
import { searchCatalogAlbums, getCatalogAlbumTracks, type CatalogAlbum } from '../tidalCatalog'
import { ingestYear, startBackgroundRefresh } from './ingest'
import { rankCandidates, tasteProfile, provenanceLine, type Candidate } from './aggregate'
import { refreshSimilarArtists, similarIndex, topArtists } from './similarity'
import { looseMatch, normalizeArtist, normalizeName } from './normalize'
import type { BestOfConfig, StreamEvent, Track } from '@/types'

type Known = ReturnType<typeof getKnownMusic>

const FILLER = /\b(intro|interlude|skit)\b/i
const CONCURRENCY = 4
/** Used for quota estimates and for tracks TIDAL returns without a duration. */
const AVG_TRACK_SEC = 240

export function fmtDuration(sec: number): string {
  const h = Math.floor(sec / 3600)
  const m = Math.round((sec % 3600) / 60)
  return h ? (m ? `${h}h ${m}m` : `${h}h`) : `${m}m`
}

// ---------- TIDAL resolution ----------

function matchScore(a: CatalogAlbum, c: Candidate, year: number): number {
  const wantArtist = normalizeArtist(c.artist)
  const wantTitle = normalizeName(c.album)
  const artist = normalizeArtist(a.artist)
  const title = normalizeName(a.title)
  if (!(artist === wantArtist || looseMatch(artist, wantArtist))) return -1
  if (!(title === wantTitle || looseMatch(title, wantTitle))) return -1
  const y = a.releaseDate ? Number(a.releaseDate.slice(0, 4)) : null
  // Late-previous-year releases sometimes make the next year's lists.
  if (y != null && y !== year && y !== year - 1) return -1
  return (artist === wantArtist ? 2 : 1) + (title === wantTitle ? 2 : 1) + (y === year ? 2 : 0)
}

/** Find the candidate album on TIDAL (cached in bestof_albums). */
export async function resolveAlbum(c: Candidate, year: number): Promise<BestOfAlbumRow | null> {
  const cached = getBestOfAlbum(c.key, year)
  if (cached) return cached.status === 'resolved' ? cached : null

  let best: { album: CatalogAlbum; score: number } | null = null
  for (const query of [`${c.artist} ${c.album}`, c.album]) {
    for (const a of await searchCatalogAlbums(query, query === c.album ? 10 : 6)) {
      const s = matchScore(a, c, year)
      if (s > 0 && (!best || s > best.score)) best = { album: a, score: s }
    }
    if (best) break
  }

  const row: BestOfAlbumRow = best
    ? {
        album_key: c.key, year, status: 'resolved',
        tidal_album_id: best.album.id, artist_id: best.album.artistId,
        artist: best.album.artist, title: best.album.title,
        cover_url: best.album.coverUrl, release_date: best.album.releaseDate,
      }
    : {
        album_key: c.key, year, status: 'unresolved', tidal_album_id: null, artist_id: null,
        artist: null, title: null, cover_url: null, release_date: null,
      }
  upsertBestOfAlbum(row)
  return best ? row : null
}

/** The album's most popular tracks that pass the novelty + tempo filters. */
async function pickTracks(
  row: BestOfAlbumRow,
  c: Candidate,
  cfg: BestOfConfig,
  known: Known,
  exclude: Set<string>,
  count: number,
  reasonPrefix = ''
): Promise<Track[]> {
  const { tracks } = await getCatalogAlbumTracks(row.tidal_album_id!)
  const eligible = tracks
    .filter((t) => !FILLER.test(t.title) && (t.duration == null || t.duration >= 90))
    .filter((t) => !known.trackIds.has(t.id) && !known.rejectedTrackIds.has(t.id) && !exclude.has(t.id))
    .filter((t) => !cfg.bpm || (t.bpm != null && t.bpm >= cfg.bpm.min && t.bpm <= cfg.bpm.max))
    .sort((a, b) => (b.popularity ?? -1) - (a.popularity ?? -1) || (a.trackNumber ?? 99) - (b.trackNumber ?? 99))

  const isNewArtist = !row.artist_id || !known.artistIds.has(row.artist_id)
  return eligible.slice(0, count).map((t) => ({
    tidal_id: t.id,
    title: t.title,
    artist: t.artist,
    album: t.album ?? row.title ?? c.album,
    duration: t.duration ?? undefined,
    cover_url: t.coverUrl ?? row.cover_url ?? undefined,
    tidal_url: t.url ?? undefined,
    reason: reasonPrefix + provenanceLine(c.provenance, c.similarTo),
    album_id: row.tidal_album_id!,
    genre: c.genre ?? undefined,
    popularity: t.popularity ?? undefined,
    is_new_artist: isNewArtist,
  }))
}

/** Resolve + novelty-check + pick for one candidate; null when it doesn't qualify. */
async function tryCandidate(
  c: Candidate,
  cfg: BestOfConfig,
  known: Known,
  exclude: Set<string>,
  excludeAlbums: Set<string>,
  count: number,
  reasonPrefix = ''
): Promise<Track[] | null> {
  const row = await resolveAlbum(c, cfg.year)
  if (!row?.tidal_album_id || excludeAlbums.has(row.tidal_album_id)) return null
  if (cfg.novelty === 'artist' && row.artist_id && known.artistIds.has(row.artist_id)) return null
  const picks = await pickTracks(row, c, cfg, known, exclude, count, reasonPrefix)
  return picks.length ? picks : null
}

// ---------- Main pipeline ----------

/** Similar-artist index from the weekly cache (no network). */
function cachedSimilarIndex() {
  return similarIndex(topArtists().map((a) => a.id))
}

function candidatePool(cfg: BestOfConfig, similar = cachedSimilarIndex()) {
  const profile = tasteProfile()
  const selected = new Set(cfg.genres)
  const all = rankCandidates(cfg.year, profile, { influence: cfg.tasteInfluence, similar })
  const pool = all.filter(
    (c) => c.genre && selected.has(c.genre) && !(cfg.novelty === 'artist' && c.knownByName)
  )
  return { profile, all, pool }
}

/** TIDAL is down or logged out — no point trying more albums. */
function isFatal(e: unknown) {
  const msg = `${String(e)} ${String((e as { cause?: unknown })?.cause ?? '')}`
  return /not authenticated|authentication failed|401|fetch failed|ECONNREFUSED|ECONNRESET|timed? ?out|aborted/i.test(msg)
}
const MAX_CONSECUTIVE_FAILURES = 8

export async function* runBestOf(cfg: BestOfConfig): AsyncGenerator<StreamEvent> {
  if (getBestOfMentions(cfg.year).length > 0 && !cfg.refresh) {
    // Use cached lists now; anything stale (e.g. daily Reddit) refreshes in the background.
    startBackgroundRefresh(cfg.year, false)
    yield { type: 'status', phase: 'sources', message: 'Using saved lists…' }
  } else {
    // First run for this year: nothing cached, so read the lists inline.
    yield { type: 'status', phase: 'sources', message: 'Reading year-end lists…' }
    for await (const ev of ingestYear(cfg.year, cfg.refresh)) {
      yield { type: 'status', phase: 'sources', message: `${ev.message} (${ev.current}/${ev.total})` }
    }
  }

  yield { type: 'status', phase: 'matching', message: 'Matching albums to your taste…' }
  if (cfg.tasteInfluence > 0) {
    // Weekly-cached TIDAL similar-artist lists for the user's top artists. Best
    // effort: without them, genre + subgenre similarity still apply.
    const seeds = topArtists()
    const fetched = await refreshSimilarArtists(seeds).catch(() => 0)
    if (fetched) yield { type: 'status', phase: 'matching', message: `Learned artists similar to ${fetched} of yours…` }
  }
  const { profile, all, pool } = candidatePool(cfg)
  if (all.length === 0) {
    yield { type: 'error', message: 'No albums found in any source yet — check the Sources panel.' }
    return
  }
  if (pool.length === 0) {
    yield { type: 'error', message: 'No new-to-you albums in the selected genres. Try adding genres or switching novelty to "New tracks".' }
    return
  }

  // The playlist is filled to a duration, not a track count. Genre quotas use an
  // album estimate (~4 min per track); the loop itself runs until the picked
  // tracks cover the target time.
  const perAlbum = cfg.tracksPerAlbum
  const targetSec = cfg.durationMin * 60
  const slots = Math.ceil(targetSec / (AVG_TRACK_SEC * perAlbum))
  // Genre mix: an even split at 0% taste influence → the user's listening
  // shares at 100%.
  const w = cfg.tasteInfluence / 100
  const shareOf = new Map(profile.map((g) => [g.genre, g.share]))
  const shareSum = cfg.genres.reduce((s, g) => s + (shareOf.get(g) ?? 0), 0) || 1
  const quota = new Map(
    cfg.genres.map((g) => {
      const mix = (1 - w) / cfg.genres.length + (w * (shareOf.get(g) ?? 0)) / shareSum
      return [g, Math.max(1, Math.round(slots * mix))]
    })
  )
  const queues = new Map<string, Candidate[]>()
  for (const c of pool) queues.set(c.genre!, [...(queues.get(c.genre!) ?? []), c])

  yield { type: 'status', phase: 'resolving', message: 'Finding the albums on TIDAL…' }
  const known = getKnownMusic()
  const exclude = new Set<string>()
  const usedAlbums = new Set<string>()
  const usedArtists = new Set<string>()
  const byGenre = new Map<string, Track[][]>()
  let albumsPicked = 0
  let pickedSec = 0
  let failures = 0
  let consecutiveFailures = 0

  // Each lookup slot goes to the genre least filled relative to its quota, so
  // every selected genre gets its turn even when the time target fills early.
  const nextBatch = (fill: boolean): Candidate[] => {
    const batch: Candidate[] = []
    const taken = new Map<string, number>()
    const filled = (g: string) => ((byGenre.get(g)?.length ?? 0) + (taken.get(g) ?? 0)) / (quota.get(g) || 1)
    while (batch.length < CONCURRENCY) {
      const eligible = [...queues.entries()]
        .filter(([g, q]) => q.length > 0 && (fill || filled(g) < 1))
        .sort(([a], [b]) => filled(a) - filled(b))
      if (!eligible.length) break
      const [g, q] = eligible[0]
      batch.push(q.shift()!)
      taken.set(g, (taken.get(g) ?? 0) + 1)
    }
    return batch
  }

  for (const fill of [false, true]) {
    while (pickedSec < targetSec) {
      const batch = nextBatch(fill)
      if (!batch.length) break
      let batchFailures = 0
      const results = await Promise.all(
        batch.map((c) =>
          tryCandidate(c, cfg, known, exclude, usedAlbums, perAlbum).catch((e) => {
            if (isFatal(e)) throw e
            failures++
            batchFailures++
            return null
          })
        )
      ).catch((e) => {
        throw new Error(`Can't reach TIDAL — is tidal-mcp running and logged in? (${String(e)})`)
      })
      // Any lookup that didn't error resets the streak.
      consecutiveFailures = batchFailures < batch.length ? 0 : consecutiveFailures + batchFailures
      if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        throw new Error(`TIDAL lookups keep failing (${failures} so far) — check tidal-mcp and try again.`)
      }
      for (let i = 0; i < batch.length; i++) {
        const picks = results[i]
        if (!picks || pickedSec >= targetSec) continue
        const artistKey = normalizeArtist(batch[i].artist)
        if (usedArtists.has(artistKey) || usedAlbums.has(picks[0].album_id!)) continue
        usedArtists.add(artistKey)
        usedAlbums.add(picks[0].album_id!)
        picks.forEach((t) => exclude.add(t.tidal_id))
        const g = batch[i].genre!
        byGenre.set(g, [...(byGenre.get(g) ?? []), picks])
        albumsPicked++
        pickedSec += picks.reduce((s, t) => s + (t.duration ?? AVG_TRACK_SEC), 0)
      }
      yield {
        type: 'status',
        phase: 'resolving',
        message: `Found ${fmtDuration(Math.min(pickedSec, targetSec))} of ${fmtDuration(targetSec)} (${albumsPicked} albums)…`,
      }
    }
  }

  if (albumsPicked === 0) {
    yield {
      type: 'error',
      message: failures
        ? `Couldn't reach TIDAL for any album (${failures} lookups failed).`
        : 'None of the listed albums could be matched on TIDAL as new-to-you.',
    }
    return
  }

  // Interleave genres (largest share first) so the playlist alternates styles.
  const order = [...byGenre.keys()].sort((a, b) => (quota.get(b) ?? 0) - (quota.get(a) ?? 0))
  const tracks: Track[] = []
  for (let i = 0; ; i++) {
    let added = false
    for (const g of order) {
      const group = byGenre.get(g)![i]
      if (group) {
        tracks.push(...group)
        added = true
      }
    }
    if (!added) break
  }
  // Trim to the target time: keep tracks until the running total reaches it.
  const out: Track[] = []
  let total = 0
  for (const t of tracks) {
    if (total >= targetSec) break
    out.push(t)
    total += t.duration ?? AVG_TRACK_SEC
  }
  if (total < targetSec) {
    yield {
      type: 'status',
      phase: 'resolving',
      message: `Only ${fmtDuration(total)} of new music matched — add genres or sources for more`,
    }
  }

  yield { type: 'tracks', tracks: out }
  yield { type: 'done' }
}

// ---------- Swap alternatives ----------

/**
 * Alternatives for a removed Best Of track: the same album's next most popular
 * tracks first, then the top tracks of the next-ranked new albums in its genre.
 */
export async function bestOfAlternatives(opts: {
  cfg: BestOfConfig
  albumId?: string
  genre?: string
  excludeIds: string[]
  excludeAlbumIds: string[]
  max?: number
}): Promise<Track[]> {
  const { cfg, max = 5 } = opts
  const known = getKnownMusic()
  const exclude = new Set(opts.excludeIds)
  const { all, pool } = candidatePool(cfg)
  const out: Track[] = []

  if (opts.albumId) {
    const row = getBestOfAlbumByTidalId(opts.albumId, cfg.year)
    const cand = row && all.find((c) => c.key === row.album_key)
    if (row && cand) {
      out.push(...(await pickTracks(row, cand, cfg, known, exclude, 2, 'Same album · ')))
    }
  }

  const excludeAlbums = new Set(opts.excludeAlbumIds)
  const genreLabel = opts.genre ? opts.genre.replace(/\b\w/g, (m) => m.toUpperCase()) : null
  const queue = pool.filter((c) => !opts.genre || c.genre === opts.genre)
  while (out.length < max && queue.length) {
    const batch = queue.splice(0, CONCURRENCY)
    const results = await Promise.all(
      batch.map((c) =>
        tryCandidate(c, cfg, known, exclude, excludeAlbums, 1, genreLabel ? `Next in ${genreLabel} · ` : '').catch(() => null)
      )
    )
    for (const picks of results) {
      if (!picks || out.length >= max) continue
      excludeAlbums.add(picks[0].album_id!)
      out.push(picks[0])
    }
  }
  return out.slice(0, max)
}
