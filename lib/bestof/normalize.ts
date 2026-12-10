/**
 * Name normalisation for matching albums/artists across list sites, Reddit
 * comments and TIDAL search results, which all spell things slightly
 * differently ("The Weeknd" / "Weeknd", "Album (Deluxe Edition)" / "Album").
 */

const EDITION =
  /\s*[([][^)\]]*\b(deluxe|edition|remaster(ed)?|expanded|bonus|anniversary|version|explicit|clean)\b[^)\]]*[)\]]/gi
const FEAT = /\s*[([]?\b(feat\.?|ft\.?|featuring|with)\s.+$/i

export function normalizeName(s: string): string {
  return s
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(EDITION, ' ')
    .replace(/&/g, ' and ')
    .replace(/[‘’'`´]/g, '')
    .replace(/[^a-z0-9$]+/g, ' ')
    .replace(/^the\s+/, '')
    .trim()
}

/** Artist names additionally drop featured-artist credits. */
export function normalizeArtist(s: string): string {
  return normalizeName(s.replace(FEAT, ''))
}

export function albumKey(artist: string, album: string): string {
  return `${normalizeArtist(artist)}|${normalizeName(album)}`
}

/** Loose equality: identical, or one fully contains the other (≥4 chars). */
export function looseMatch(a: string, b: string): boolean {
  if (!a || !b) return false
  if (a === b) return true
  const [short, long] = a.length <= b.length ? [a, b] : [b, a]
  return short.length >= 4 && (long.startsWith(short + ' ') || long.endsWith(' ' + short) || long.includes(` ${short} `))
}

const GENRE_SYNONYMS: Record<string, string> = {
  'hip hop': 'hip-hop',
  hiphop: 'hip-hop',
  rap: 'hip-hop',
  'r and b': 'r&b',
  rnb: 'r&b',
  'r&b/soul': 'r&b',
  soul: 'r&b',
  'heavy metal': 'metal',
  'alternative rock': 'indie rock',
  'alt rock': 'indie rock',
  indie: 'indie rock',
  'electronica': 'electronic',
  'dance': 'electronic',
}

/** Collapse genre spellings onto the enrichment vocabulary (lib/enrich.ts). */
export function canonicalGenre(g: string | null | undefined): string | null {
  if (!g) return null
  const s = g.trim().toLowerCase()
  return GENRE_SYNONYMS[s] ?? s
}
