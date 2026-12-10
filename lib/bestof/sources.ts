/**
 * Year-end list sources for Best Of. Plain config: add a list by adding an
 * entry. Each source expands to one or more fetchable "units" (a URL, a month
 * of a monthly series, or a subreddit search), each cached and extracted
 * independently in `bestof_sources` / `bestof_mentions`.
 *
 * Fetchability (checked Dec 2026): Rolling Stone and Everything Is Noise serve
 * plain HTML. Metal Injection and Album of the Year sit behind a Cloudflare
 * challenge, so they're read from their latest Wayback Machine snapshot (see
 * fetch.ts); pasting list text remains the last resort. Reddit login-walls
 * anonymous requests, so subreddits are read through the Arctic Shift archive
 * API (no keys), or Reddit's own API if REDDIT_CLIENT_ID/SECRET are set.
 */

export type SourceKind = 'list' | 'reddit'

export interface SourceUnit {
  /** Cache key; a real URL for lists, `reddit:<sub>:<year>` for Reddit. */
  url: string
  /** Short human label for this unit, used in per-track provenance. */
  label: string
}

export interface BestOfSource {
  id: string
  name: string
  kind: SourceKind
  /** Genres this source covers; null = all genres. */
  genres: string[] | null
  /** Relative credibility used in the consensus score. */
  weight: number
  /** Follow "next page" links up to this many pages (lists only). */
  maxPages?: number
  /** Re-fetch after this many hours. */
  ttlHours: number
  /** Subreddits searched (reddit only). */
  subreddits?: string[]
  units: (year: number, now: Date) => SourceUnit[]
}

const MONTHS = [
  'january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december',
]

const cap = (s: string) => s[0].toUpperCase() + s.slice(1)

/** Year-specific URLs that can't be derived from the year alone. */
const YEAR_URLS: Record<string, Record<number, string>> = {
  'rolling-stone': {
    2026: 'https://www.rollingstone.com/music/music-lists/best-albums-of-2026-1235656512/',
  },
}

function reddit(id: string, subreddits: string[], genres: string[] | null): BestOfSource {
  return {
    id,
    name: subreddits.map((s) => `r/${s}`).join(' · '),
    kind: 'reddit',
    genres,
    weight: 0.6,
    ttlHours: 24,
    subreddits,
    units: (year) => subreddits.map((s) => ({ url: `reddit:${s}:${year}`, label: `r/${s}` })),
  }
}

export const SOURCES: BestOfSource[] = [
  {
    id: 'rolling-stone',
    name: 'Rolling Stone',
    kind: 'list',
    genres: null,
    weight: 0.8,
    maxPages: 3,
    ttlHours: 24 * 30,
    units: (year) => {
      const url = YEAR_URLS['rolling-stone'][year]
      return url ? [{ url, label: 'Rolling Stone' }] : []
    },
  },
  {
    id: 'everything-is-noise',
    name: 'Everything Is Noise',
    kind: 'list',
    genres: ['metal', 'indie rock', 'electronic', 'r&b', 'jazz', 'hip-hop'],
    weight: 0.7,
    ttlHours: 24 * 30,
    // Monthly series only — one unit per month published so far.
    units: (year, now) => {
      const last = year < now.getFullYear() ? 11 : year === now.getFullYear() ? now.getMonth() : -1
      return MONTHS.slice(0, last + 1).map((m) => ({
        url: `https://everythingisnoise.net/features/the-noise-of-${m}-${year}/`,
        label: `Everything Is Noise, ${cap(m)}`,
      }))
    },
  },
  {
    id: 'metal-injection',
    name: 'Metal Injection',
    kind: 'list',
    genres: ['metal'],
    weight: 0.9,
    ttlHours: 24 * 30,
    units: (year) => [
      { url: `https://metalinjection.net/lists/best-metal-albums-${year}`, label: 'Metal Injection' },
    ],
  },
  {
    id: 'aoty',
    name: 'Album of the Year',
    kind: 'list',
    genres: null,
    weight: 1.0,
    ttlHours: 24 * 7,
    units: (year) => [
      { url: `https://www.albumoftheyear.org/list/summary/${year}/`, label: 'Album of the Year' },
    ],
  },
  reddit('reddit-hiphop', ['hiphopheads'], ['hip-hop']),
  reddit('reddit-indie', ['indieheads', 'LetsTalkMusic'], ['indie rock', 'pop', 'folk', 'r&b', 'hip-hop', 'electronic']),
  reddit('reddit-rnb', ['rnb'], ['r&b']),
  reddit('reddit-metal', ['Metal', 'progmetal', 'postmetal'], ['metal']),
  reddit('reddit-folk', ['indiefolk'], ['folk']),
]

/** User-added list URLs live only in the DB, under this source id. */
export const CUSTOM_SOURCE: BestOfSource = {
  id: 'custom',
  name: 'Added list',
  kind: 'list',
  genres: null,
  weight: 0.8,
  maxPages: 3,
  ttlHours: 24 * 30,
  units: () => [],
}

/** Publication lists found through Reddit link posts (e.g. Pitchfork, Stereogum). */
export const DISCOVERED_SOURCE: BestOfSource = {
  ...CUSTOM_SOURCE,
  id: 'discovered',
  name: 'Found on Reddit',
  weight: 0.8,
}

export function getSource(id: string): BestOfSource {
  if (id === DISCOVERED_SOURCE.id) return DISCOVERED_SOURCE
  return SOURCES.find((s) => s.id === id) ?? CUSTOM_SOURCE
}

export const REDDIT_QUERIES = (year: number) => [
  `best albums of ${year}`,
  `${year} AOTY`,
  `favorite albums ${year}`,
]

// ---------- Publications discovered via Reddit ----------

/** Recognised music publications: proper names + full credibility weight. */
const PUBLICATIONS: Record<string, string> = {
  'pitchfork.com': 'Pitchfork', 'stereogum.com': 'Stereogum', 'consequence.net': 'Consequence',
  'pastemagazine.com': 'Paste', 'crackmagazine.net': 'Crack', 'exclaim.ca': 'Exclaim!',
  'mojo4music.com': 'MOJO', 'popmatters.com': 'PopMatters', 'timeout.com': 'Time Out',
  'dazeddigital.com': 'Dazed', 'decibelmagazine.com': 'Decibel', 'ra.co': 'Resident Advisor',
  'theguardian.com': 'The Guardian', 'npr.org': 'NPR', 'nme.com': 'NME', 'thequietus.com': 'The Quietus',
  'daily.bandcamp.com': 'Bandcamp Daily', 'uproxx.com': 'Uproxx', 'complex.com': 'Complex',
  'hiphopdx.com': 'HipHopDX', 'billboard.com': 'Billboard', 'vulture.com': 'Vulture',
  'nytimes.com': 'The New York Times', 'theringer.com': 'The Ringer', 'spin.com': 'SPIN',
  'kerrang.com': 'Kerrang!', 'revolvermag.com': 'Revolver', 'loudwire.com': 'Loudwire',
  'metalsucks.net': 'MetalSucks', 'invisibleoranges.com': 'Invisible Oranges',
  'angrymetalguy.com': 'Angry Metal Guy', 'brooklynvegan.com': 'BrooklynVegan',
  'thelineofbestfit.com': 'The Line of Best Fit', 'clashmusic.com': 'Clash', 'rollingstone.com': 'Rolling Stone',
  'metalinjection.net': 'Metal Injection', 'everythingisnoise.net': 'Everything Is Noise',
}

const hostOf = (url: string) => new URL(url).hostname.replace(/^www\./, '')

/** Discovered list URLs without tracking/share parameters, so one list is stored once. */
export function canonicalListUrl(url: string): string {
  const u = new URL(url)
  u.search = ''
  u.hash = ''
  return u.toString()
}

/** Discovered lists from recognised publications count fully; blogs and newsletters less. */
export function discoveredWeight(url: string): number {
  try {
    return PUBLICATIONS[hostOf(url)] ? 0.8 : 0.4
  } catch {
    return 0.4
  }
}

/** "Pitchfork · 30 Best Rock Albums" — publication name plus what the list covers. */
export function publicationLabel(url: string, title = ''): string {
  const host = hostOf(url)
  // open.substack.com/pub/<name>/… → <name>; <name>.substack.com → <name>
  const substack = host === 'open.substack.com'
    ? new URL(url).pathname.split('/')[2]
    : host.endsWith('.substack.com') ? host.split('.')[0] : null
  const pub = PUBLICATIONS[host] ?? (substack ? `${substack} (Substack)` : host)
  const slug = decodeURIComponent(new URL(url).pathname).replace(/[-_/]+/g, ' ')
  const m = `${title} ${slug}`.match(/\b(\d{1,3})\s+(?:best|favou?rite|top)\s+([a-z&' ]{0,30}?)\s*(albums|records|lps)\b/i)
  if (!m) return pub
  const what = `${m[1]} Best ${m[2].trim() ? `${m[2].trim()} ` : ''}${m[3]}`.replace(/\b\w/g, (c) => c.toUpperCase())
  return `${pub} · ${what.replace(/\bAnd\b/g, '&')}`
}
