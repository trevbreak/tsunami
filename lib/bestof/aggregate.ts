/**
 * Consensus + taste: merge album mentions across sources into one scored
 * candidate list, weighted by how much of each genre the user listens to.
 * Pure local computation — no network, no LLM.
 */
import { getDb, getBestOfMentions, getBestOfSources, getKnownMusic, type BestOfMention } from '../db'
import { recommend } from '../recommender'
import { getSource, discoveredWeight } from './sources'
import { canonicalGenre, normalizeArtist } from './normalize'
import { subgenreSimilarity } from './similarity'

export interface GenreShare {
  genre: string
  share: number
  subgenres: string[]
  /** Every subgenre in this genre → its share of all listening. */
  subShares: Record<string, number>
}

/**
 * Genre shares of the user's top-ranked tracks (recommender order, so the
 * favourites-spine + recency taste dominates), weighted by recommender score.
 */
export function tasteProfile(limit = 300): GenreShare[] {
  const features = new Map(
    (getDb()
      .prepare('SELECT track_id, genre, subgenre FROM track_features WHERE genre IS NOT NULL')
      .all() as Array<{ track_id: string; genre: string; subgenre: string | null }>)
      .map((r) => [r.track_id, r])
  )
  const genreW = new Map<string, number>()
  const subW = new Map<string, Map<string, number>>()
  let total = 0
  for (const { track, score } of recommend({ limit })) {
    const f = features.get(track.id)
    const genre = canonicalGenre(f?.genre)
    if (!genre) continue
    const w = Math.max(score, 0.01)
    genreW.set(genre, (genreW.get(genre) ?? 0) + w)
    if (f?.subgenre) {
      const m = subW.get(genre) ?? new Map<string, number>()
      m.set(f.subgenre.toLowerCase(), (m.get(f.subgenre.toLowerCase()) ?? 0) + w)
      subW.set(genre, m)
    }
    total += w
  }
  if (total === 0) return []
  return [...genreW.entries()]
    .map(([genre, w]) => ({
      genre,
      share: w / total,
      subgenres: [...(subW.get(genre)?.entries() ?? [])]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([s]) => s),
      subShares: Object.fromEntries(
        [...(subW.get(genre)?.entries() ?? [])].map(([s, sw]) => [s, sw / total])
      ),
    }))
    .sort((a, b) => b.share - a.share)
}

/** Default chip selection: top genres covering ~80% of listening, each ≥3%. */
export function defaultGenres(profile: GenreShare[]): string[] {
  const out: string[] = []
  let cum = 0
  for (const g of profile) {
    if (g.share < 0.03 || cum >= 0.8) break
    out.push(g.genre)
    cum += g.share
  }
  return out
}

export interface Provenance {
  label: string
  rank: number | null
  endorsements: number
  weight: number
}

export interface Candidate {
  key: string
  artist: string
  album: string
  genre: string | null
  subgenre: string | null
  consensus: number
  /** 0–1 similarity to the user's listening (genre, subgenre, similar artists). */
  affinity: number
  /** The user's artists TIDAL lists as similar to this album's artist. */
  similarTo: string[]
  score: number
  provenance: Provenance[]
  /** Artist name already appears in the library (pre-TIDAL check). */
  knownByName: boolean
}

const rankDecay = (rank: number | null) => (rank == null ? 0.5 : 1 / (1 + rank / 25))

function unitLabel(m: BestOfMention, labels: Map<string, string | null>): string {
  const src = getSource(m.source_id)
  if (m.source_id === 'everything-is-noise') {
    const month = m.source_url.match(/the-noise-of-([a-z]+)-/)?.[1]
    return month ? `Everything Is Noise, ${month[0].toUpperCase()}${month.slice(1)}` : src.name
  }
  if (src.kind === 'reddit') return `r/${m.source_url.split(':')[1]}`
  if (src.id === 'custom' || src.id === 'discovered') {
    return labels.get(m.source_url) ?? new URL(m.source_url).hostname.replace(/^www\./, '')
  }
  return src.name
}

function majority(values: Array<string | null>): string | null {
  const counts = new Map<string, number>()
  for (const v of values) if (v) counts.set(v, (counts.get(v) ?? 0) + 1)
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null
}

/** Human provenance line, strongest sources first, plus why it fits the user. */
export function provenanceLine(p: Provenance[], similarTo: string[] = []): string {
  const sources = [...p]
    .sort((a, b) => b.weight * rankDecay(b.rank) - a.weight * rankDecay(a.rank))
    .slice(0, 3)
    .map((x) =>
      x.rank != null
        ? `#${x.rank} ${x.label}`
        : x.endorsements > 1
          ? `${x.endorsements} mentions on ${x.label}`
          : x.label
    )
    .join(' · ')
  return similarTo.length ? `${sources} · similar to ${similarTo.slice(0, 2).join(' & ')}` : sources
}

export interface RankOptions {
  /**
   * 0–100. 0 = pure critic/community consensus; 100 = ranked by similarity to
   * the user's listening, with consensus only breaking ties.
   */
  influence: number
  /** normalised artist name → user's artists it is similar to (see similarity.ts). */
  similar?: Map<string, string[]>
}

/**
 * Every album mentioned for `year`, merged across sources and scored:
 *   affinity = 0.45·genre share (relative to top genre)
 *            + 0.30·subgenre similarity
 *            + 0.45·similar-artist match (½ for one of your artists, 1 for two+), capped at 1
 *   score    = (1−w)·consensus + w·(affinity + 0.15·consensus), consensus normalised to 0–1
 */
export function rankCandidates(year: number, profile: GenreShare[], opts: RankOptions): Candidate[] {
  const byKey = new Map<string, BestOfMention[]>()
  const labels = new Map(getBestOfSources(year).map((r) => [r.url, r.label]))
  for (const m of getBestOfMentions(year)) {
    const list = byKey.get(m.album_key) ?? []
    list.push(m)
    byKey.set(m.album_key, list)
  }

  const known = getKnownMusic()
  const knownNames = new Set(known.artistNames.map(normalizeArtist))
  const maxShare = profile[0]?.share ?? 1
  const shareOf = new Map(profile.map((g) => [g.genre, g.share / maxShare]))
  const subShares = new Map<string, number>()
  for (const g of profile) for (const [sub, sh] of Object.entries(g.subShares)) subShares.set(sub, sh)
  const w = Math.max(0, Math.min(100, opts.influence)) / 100

  const out: Candidate[] = []
  for (const [key, mentions] of byKey) {
    const provenance = mentions.map((m) => ({
      label: unitLabel(m, labels),
      rank: m.rank,
      endorsements: m.endorsements,
      weight: m.source_id === 'discovered' ? discoveredWeight(m.source_url) : getSource(m.source_id).weight,
    }))
    const consensus = provenance.reduce(
      (s, p) => s + p.weight * rankDecay(p.rank) * (1 + Math.log2(Math.min(p.endorsements, 8))),
      0
    )
    const genre = majority(mentions.map((m) => m.genre))
    const subgenre = majority(mentions.map((m) => m.subgenre))
    const artistNorm = normalizeArtist(mentions[0].artist)
    const similarTo = opts.similar?.get(artistNorm) ?? []
    const affinity = Math.min(
      1,
      0.45 * (genre ? shareOf.get(genre) ?? 0 : 0) +
        0.3 * subgenreSimilarity(subgenre, subShares) +
        0.45 * Math.min(1, similarTo.length / 2)
    )
    out.push({
      key,
      artist: mentions[0].artist,
      album: mentions[0].album,
      genre,
      subgenre,
      consensus,
      affinity,
      similarTo,
      score: 0,
      provenance,
      // Exact normalised match only; fuzzy matching here would wrongly drop
      // e.g. "Future Islands" for a "Future" fan. The artist-ID check after
      // TIDAL resolution is the authoritative one.
      knownByName: knownNames.has(artistNorm),
    })
  }

  const maxConsensus = Math.max(...out.map((c) => c.consensus), 1e-9)
  for (const c of out) {
    const cn = c.consensus / maxConsensus
    c.score = (1 - w) * cn + w * (c.affinity + 0.15 * cn)
  }
  return out.sort((a, b) => b.score - a.score)
}
