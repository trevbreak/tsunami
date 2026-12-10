/**
 * "Sounds like what you play" signals for Best Of:
 *  - similar artists: TIDAL's similar-artist lists for the user's most-played
 *    artists (cached weekly — ~40 plain HTTP calls, no LLM);
 *  - subgenre similarity: word overlap between an album's subgenre and the
 *    subgenres in the user's listening ("progressive metal" ~ "prog metalcore").
 */
import { getSimilarArtistPairs, getStaleSimilarSeeds, replaceSimilarArtists } from '../db'
import { getSimilarArtists } from '../tidal'
import { recommend } from '../recommender'
import { normalizeArtist } from './normalize'

/** The user's top artists by summed recommender score (favourites-spine taste). */
export function topArtists(n = 40): Array<{ id: string; name: string }> {
  const byArtist = new Map<string, { id: string; name: string; score: number }>()
  for (const { track, score } of recommend({ limit: 400 })) {
    if (!track.artist_id) continue
    const cur = byArtist.get(track.artist_id) ?? { id: track.artist_id, name: track.artist, score: 0 }
    cur.score += Math.max(score, 0.01)
    byArtist.set(track.artist_id, cur)
  }
  return [...byArtist.values()].sort((a, b) => b.score - a.score).slice(0, n)
}

/** Fetch similar-artist lists for seeds not refreshed in the last week. Best effort. */
export async function refreshSimilarArtists(seeds: Array<{ id: string; name: string }>): Promise<number> {
  const stale = new Set(getStaleSimilarSeeds(seeds.map((s) => s.id)))
  const queue = seeds.filter((s) => stale.has(s.id))
  let fetched = 0
  const worker = async () => {
    for (let s = queue.shift(); s; s = queue.shift()) {
      try {
        const { similar } = await getSimilarArtists(s.id)
        replaceSimilarArtists(s, similar ?? [])
        fetched++
      } catch {
        /* one seed failing is fine; it retries next run */
      }
    }
  }
  await Promise.all([worker(), worker(), worker(), worker(), worker()])
  return fetched
}

/** normalised artist name → the user's artists it is similar to. */
export function similarIndex(seedIds: string[]): Map<string, string[]> {
  const index = new Map<string, string[]>()
  for (const p of getSimilarArtistPairs(seedIds)) {
    const key = normalizeArtist(p.name)
    const seeds = index.get(key) ?? []
    if (!seeds.includes(p.seed_name)) seeds.push(p.seed_name)
    index.set(key, seeds)
  }
  return index
}

// ---------- Subgenre similarity ----------

// Words that only restate the broad genre carry no similarity signal.
const GENERIC = new Set(['metal', 'rock', 'pop', 'hip', 'hop', 'rap', 'music', 'and', 'the', 'r', 'b', 'n'])
const ALIASES: Record<string, string> = {
  prog: 'progressive', tech: 'technical', alt: 'alternative', post: 'post', elec: 'electronic',
}

function tokens(s: string): Set<string> {
  return new Set(
    s.toLowerCase()
      .split(/[^a-z0-9]+/)
      .map((t) => ALIASES[t] ?? t)
      .filter((t) => t && !GENERIC.has(t))
  )
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0
  let inter = 0
  for (const t of a) if (b.has(t)) inter++
  return inter / (a.size + b.size - inter)
}

/**
 * 0–1: how close `subgenre` is to the subgenres the user plays, weighted by how
 * much they play each (√ so secondary subgenres still count).
 */
export function subgenreSimilarity(subgenre: string | null, userSubShares: Map<string, number>): number {
  if (!subgenre || userSubShares.size === 0) return 0
  const want = tokens(subgenre)
  const max = Math.max(...userSubShares.values())
  let best = 0
  for (const [s, share] of userSubShares) {
    const sim = s === subgenre.toLowerCase() ? 1 : jaccard(want, tokens(s))
    if (sim > 0) best = Math.max(best, sim * Math.sqrt(share / max))
  }
  return best
}
