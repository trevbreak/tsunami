/**
 * Fetching year-end lists as plain text for extraction. No LLM here — pages
 * are stripped to readable text, multi-page lists are followed, and Reddit is
 * read through app-only OAuth (its unauthenticated JSON returns 403).
 */

import { canonicalListUrl, publicationLabel } from './sources'

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'

export type FetchStatus = 'ok' | 'blocked' | 'missing' | 'error' | 'needs-credentials'

export interface FetchResult {
  status: FetchStatus
  text: string
  detail: string
  /** Publication lists linked from Reddit posts, to be read as list sources. */
  discovered?: Array<{ url: string; label: string }>
}

export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|noscript|svg|nav|footer|form)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/(p|div|li|h[1-6]|tr|br|article|section)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#039;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .trim()
}

/**
 * Ranked list entries embedded as JSON rather than visible text — e.g. Penske
 * Media gallery lists (Rolling Stone, Variety, Billboard) carry each entry's
 * rank in `"positionDisplay":N … "title":"Artist, 'Album'"`. Surfacing them as
 * plain "#N title" lines lets extraction keep the ranks.
 */
function embeddedRanks(html: string): string {
  const lines: string[] = []
  const re = /"positionDisplay":(\d+),[^{}]*?"title":"((?:[^"\\]|\\.)*)"/g
  for (let m = re.exec(html); m; m = re.exec(html)) {
    let title: string
    try {
      title = JSON.parse(`"${m[2]}"`)
    } catch {
      title = m[2]
    }
    lines.push(`#${m[1]} ${htmlToText(title)}`)
  }
  return lines.length ? `RANKED ENTRIES (rank, then "Artist, 'Album'"):\n${lines.join('\n')}\n\n` : ''
}

/** Next page of a paginated list: `<link rel="next">` or a `"nextPageLink"` JSON field. */
function findNextPage(html: string, current: string): string | null {
  const rel = html.match(/<link[^>]+rel=["']next["'][^>]*href=["']([^"']+)["']/i)
    ?? html.match(/<link[^>]+href=["']([^"']+)["'][^>]*rel=["']next["']/i)
  const json = html.match(/"nextPageLink"\s*:\s*"([^"]+)"/)
  const raw = rel?.[1] ?? json?.[1]
  if (!raw) return null
  try {
    const next = new URL(raw.replace(/\\\//g, '/'), current).toString()
    return next !== current ? next : null
  } catch {
    return null
  }
}

function statusFor(code: number): FetchStatus {
  if (code === 404 || code === 410) return 'missing'
  if (code === 401 || code === 403 || code === 429 || code === 503) return 'blocked'
  return 'error'
}

type PageFetch =
  | { ok: true; html: string; via: 'direct' | 'archive'; snapshot?: string }
  | { ok: false; status: FetchStatus; detail: string }

async function getHtml(url: string): Promise<{ ok: true; html: string } | { ok: false; status: FetchStatus; detail: string }> {
  let res: Response
  try {
    res = await fetch(url, {
      headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml' },
      signal: AbortSignal.timeout(30_000),
      redirect: 'follow',
    })
  } catch (e) {
    return { ok: false, status: 'error', detail: String(e) }
  }
  if (!res.ok) return { ok: false, status: statusFor(res.status), detail: `HTTP ${res.status}` }
  const html = await res.text()
  // Bot walls sometimes answer 200 with a challenge page.
  if (/<title>\s*(Just a moment|Attention Required|Access denied)/i.test(html)) {
    return { ok: false, status: 'blocked', detail: 'Bot challenge page' }
  }
  return { ok: true, html }
}

/**
 * Latest Wayback Machine snapshot of `url`, as the archived ORIGINAL html
 * (`id_` = no Wayback toolbar or link rewriting). Used when a site bot-walls
 * server requests (Cloudflare on Metal Injection / Album of the Year).
 */
async function getArchivedHtml(url: string): Promise<{ html: string; timestamp: string } | null> {
  try {
    const res = await fetch(`https://archive.org/wayback/available?url=${encodeURIComponent(url)}`, {
      signal: AbortSignal.timeout(20_000),
    })
    if (!res.ok) return null
    const json = (await res.json()) as {
      archived_snapshots?: { closest?: { available?: boolean; status?: string; timestamp?: string } }
    }
    const snap = json.archived_snapshots?.closest
    if (!snap?.available || snap.status !== '200' || !snap.timestamp) return null
    const page = await getHtml(`https://web.archive.org/web/${snap.timestamp}id_/${url}`)
    return page.ok ? { html: page.html, timestamp: snap.timestamp } : null
  } catch {
    return null
  }
}

async function fetchPage(url: string): Promise<PageFetch> {
  const direct = await getHtml(url)
  if (direct.ok) return { ok: true, html: direct.html, via: 'direct' }
  if (direct.status !== 'blocked') return direct
  const archived = await getArchivedHtml(url)
  if (archived) return { ok: true, html: archived.html, via: 'archive', snapshot: archived.timestamp }
  return { ok: false, status: 'blocked', detail: `${direct.detail}; no Web Archive copy` }
}

function snapshotDate(ts: string): string {
  const d = new Date(Date.UTC(+ts.slice(0, 4), +ts.slice(4, 6) - 1, +ts.slice(6, 8)))
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' })
}

export async function fetchListText(url: string, maxPages = 1): Promise<FetchResult> {
  const pages: string[] = []
  const seen = new Set<string>()
  let snapshot: string | undefined
  let next: string | null = url
  while (next && pages.length < maxPages && !seen.has(next)) {
    seen.add(next)
    const page = await fetchPage(next)
    if (!page.ok) {
      if (pages.length) break // keep what we have from earlier pages
      return { status: page.status, text: '', detail: page.detail }
    }
    if (page.via === 'archive') snapshot ??= page.snapshot
    pages.push(embeddedRanks(page.html) + htmlToText(page.html))
    next = findNextPage(page.html, next)
  }
  const text = pages.join('\n\n')
  if (text.length < 500) return { status: 'blocked', text: '', detail: 'Page had no readable content' }
  const count = `${pages.length} page${pages.length > 1 ? 's' : ''}`
  return {
    status: 'ok',
    text,
    detail: snapshot ? `${count} · via Web Archive (${snapshotDate(snapshot)})` : count,
  }
}

// ---------- Reddit ----------
//
// Reddit answers every anonymous request with a login wall, so threads are read
// from Arctic Shift (a public, credential-free Reddit archive API that stays
// current to within a day). If REDDIT_CLIENT_ID / REDDIT_CLIENT_SECRET are set,
// Reddit's own API is used instead.

let redditToken: { token: string; expires: number } | null = null

async function getRedditToken(): Promise<string | null> {
  const id = process.env.REDDIT_CLIENT_ID
  const secret = process.env.REDDIT_CLIENT_SECRET
  if (!id || !secret) return null
  if (redditToken && redditToken.expires > Date.now() + 60_000) return redditToken.token
  const res = await fetch('https://www.reddit.com/api/v1/access_token', {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': 'tsunami-playlist-curator/1.0',
    },
    body: 'grant_type=client_credentials',
    signal: AbortSignal.timeout(15_000),
  })
  if (!res.ok) throw new Error(`Reddit auth HTTP ${res.status}`)
  const json = (await res.json()) as { access_token: string; expires_in: number }
  redditToken = { token: json.access_token, expires: Date.now() + json.expires_in * 1000 }
  return redditToken.token
}

async function redditGet<T>(token: string, path: string): Promise<T> {
  const res = await fetch(`https://oauth.reddit.com${path}`, {
    headers: { Authorization: `Bearer ${token}`, 'User-Agent': 'tsunami-playlist-curator/1.0' },
    signal: AbortSignal.timeout(20_000),
  })
  if (!res.ok) throw Object.assign(new Error(`Reddit HTTP ${res.status}`), { status: res.status })
  return res.json() as Promise<T>
}

interface RedditPostData {
  id: string
  title: string
  selftext: string
  score: number
  num_comments: number
  created_utc: number
}
interface RedditCommentData { body?: string; score?: number }

/**
 * Year-end threads in a subreddit as one text blob: thread titles + bodies +
 * top-level comments (where people list their favourites), highest score first.
 */
async function fetchRedditViaOAuth(
  subreddit: string,
  queries: string[],
  year: number,
  maxThreads = 4
): Promise<FetchResult> {
  let token: string | null
  try {
    token = await getRedditToken()
  } catch (e) {
    return { status: 'error', text: '', detail: String(e) }
  }
  if (!token) {
    return { status: 'needs-credentials', text: '', detail: 'Set REDDIT_CLIENT_ID / REDDIT_CLIENT_SECRET' }
  }

  const start = Date.UTC(year, 0, 1) / 1000
  const end = Date.UTC(year + 1, 1, 15) / 1000 // year-end threads run into January
  const posts = new Map<string, RedditPostData>()
  try {
    for (const q of queries) {
      const listing = await redditGet<{ data: { children: Array<{ data: RedditPostData }> } }>(
        token,
        `/r/${subreddit}/search?q=${encodeURIComponent(q)}&restrict_sr=1&sort=top&t=year&limit=10&raw_json=1`
      )
      for (const { data } of listing.data.children) {
        if (data.created_utc >= start && data.created_utc <= end && data.num_comments >= 5) {
          posts.set(data.id, data)
        }
      }
    }
  } catch (e) {
    const code = (e as { status?: number }).status
    return { status: code ? statusFor(code) : 'error', text: '', detail: String(e) }
  }

  const threads = [...posts.values()].sort((a, b) => b.score - a.score).slice(0, maxThreads)
  if (threads.length === 0) return { status: 'missing', text: '', detail: 'No year-end threads found' }

  const parts: string[] = []
  for (const t of threads) {
    let comments: RedditCommentData[] = []
    try {
      const [, c] = await redditGet<Array<{ data: { children: Array<{ data: RedditCommentData }> } }>>(
        token,
        `/comments/${t.id}?sort=top&limit=60&depth=1&raw_json=1`
      )
      comments = c.data.children.map((x) => x.data)
    } catch {
      /* thread body alone is still useful */
    }
    parts.push(
      `### THREAD: ${t.title} (score ${t.score})\n${t.selftext.slice(0, 8000)}\n` +
        comments
          .filter((c) => c.body && c.body !== '[deleted]')
          .map((c) => `--- comment (score ${c.score ?? 0}):\n${c.body!.slice(0, 1500)}`)
          .join('\n')
    )
  }
  return { status: 'ok', text: parts.join('\n\n'), detail: `${threads.length} thread${threads.length > 1 ? 's' : ''}` }
}

const ARCTIC = 'https://arctic-shift.photon-reddit.com/api'

/** A year-end "best albums" thread, not an all-time list or a daily thread. */
function isYearEndThread(title: string, year: number): boolean {
  return (
    title.includes(String(year)) &&
    /\b(best|top|favou?rite|aoty|eoty|album of the year)\b/i.test(title) &&
    !/all[- ]time|daily discussion|general discussion|most anticipated|singles?\b|songs?\b|tracks?\b/i.test(title)
  )
}

interface ArcticPost {
  id: string
  title: string
  selftext?: string
  num_comments?: number
  created_utc: number
  url?: string
}
interface ArcticComment { body?: string; score?: number; parent_id?: string }

/** Links that are never year-end album lists. */
const NON_LIST_HOSTS =
  /(^|\.)(reddit\.com|redd\.it|imgur\.com|youtube\.com|youtu\.be|spotify\.com|apple\.com|tidal\.com|twitter\.com|x\.com|instagram\.com|tiktok\.com|soundcloud\.com|genius\.com|wikipedia\.org|albumoftheyear\.org|rateyourmusic\.com)$/i

// Arctic Shift is a free community service: requests go one at a time, ~1s
// apart, and back off on its "slow down" (422) and rate-limit (429) replies.
let arcticChain: Promise<unknown> = Promise.resolve()
const ARCTIC_GAP_MS = 1100

async function arcticGetOnce<T>(path: string): Promise<T[]> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${ARCTIC}${path}`, {
      headers: { 'User-Agent': 'tsunami-playlist-curator/1.0' },
      signal: AbortSignal.timeout(45_000),
    })
    if ((res.status === 429 || res.status === 422) && attempt < 2) {
      const reset = Number(res.headers.get('x-ratelimit-reset'))
      const waitS = res.status === 429 && reset > 0 ? Math.min(reset + 1, 60) : 10 * 2 ** attempt
      await new Promise((r) => setTimeout(r, waitS * 1000))
      continue
    }
    if (!res.ok) throw Object.assign(new Error(`Arctic Shift HTTP ${res.status}`), { status: res.status })
    const json = (await res.json()) as { data?: T[]; error?: string }
    if (json.error) throw new Error(`Arctic Shift: ${json.error}`)
    return json.data ?? []
  }
}

function arcticGet<T>(path: string): Promise<T[]> {
  const run = arcticChain.then(async () => {
    try {
      return await arcticGetOnce<T>(path)
    } finally {
      await new Promise((r) => setTimeout(r, ARCTIC_GAP_MS))
    }
  })
  arcticChain = run.catch(() => undefined)
  return run
}

async function fetchRedditViaArcticShift(
  subreddit: string,
  year: number,
  maxThreads = 4,
  maxPages = 25
): Promise<FetchResult> {
  // Page through the season's posts newest-first and filter titles locally.
  // Arctic Shift's title search is cheaper to call but times out ("422 Timeout.
  // Maybe slow down a bit") on big subreddits; plain listing is ~2s per 100 posts.
  const start = Date.UTC(year, 10, 15) / 1000 // year-end lists start mid-November
  const end = Math.min(Date.UTC(year + 1, 1, 15) / 1000, Math.floor(Date.now() / 1000))
  const threads: ArcticPost[] = []
  const discovered = new Map<string, string>()
  let before = end
  try {
    for (let page = 0; page < maxPages; page++) {
      const posts = await arcticGet<ArcticPost>(
        `/posts/search?subreddit=${encodeURIComponent(subreddit)}&after=${start}&before=${before}` +
          `&limit=100&sort=desc&fields=id,title,num_comments,created_utc,url,selftext`
      )
      for (const p of posts) {
        if (!isYearEndThread(p.title, year)) continue
        let host: string | null = null
        try {
          host = p.url ? new URL(p.url).hostname.replace(/^www\./, '') : null
        } catch { /* not a link post */ }
        const isLink = host && !NON_LIST_HOSTS.test(host) && !(host.endsWith('bandcamp.com') && host !== 'daily.bandcamp.com')
        // A link post to a publication's list → read that list directly too.
        if (isLink && /album|lp|record/i.test(p.title)) {
          const url = canonicalListUrl(p.url!)
          discovered.set(url, publicationLabel(url, p.title))
        }
        if ((p.num_comments ?? 0) >= 5) threads.push(p)
      }
      if (posts.length < 100) break
      before = posts[posts.length - 1].created_utc
    }
  } catch (e) {
    const code = (e as { status?: number }).status
    return { status: code ? statusFor(code) : 'error', text: '', detail: String(e) }
  }

  const found = [...discovered.entries()].map(([url, label]) => ({ url, label }))
  const top = threads.sort((a, b) => (b.num_comments ?? 0) - (a.num_comments ?? 0)).slice(0, maxThreads)
  if (top.length === 0) {
    return { status: 'missing', text: '', detail: 'No year-end threads yet', discovered: found }
  }

  const parts: string[] = []
  for (const t of top) {
    let comments: ArcticComment[] = []
    try {
      comments = (await arcticGet<ArcticComment>(`/comments/search?link_id=${t.id}&limit=100`))
        // Top-level replies are where people list their picks.
        .filter((c) => c.parent_id?.startsWith('t3_') && c.body && c.body !== '[deleted]' && c.body !== '[removed]')
        .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
        .slice(0, 60)
    } catch {
      /* thread body alone is still useful */
    }
    parts.push(
      `### THREAD: ${t.title} (${t.num_comments ?? 0} comments)\n${(t.selftext ?? '').slice(0, 8000)}\n` +
        comments.map((c) => `--- comment (score ${c.score ?? 0}):\n${c.body!.slice(0, 1500)}`).join('\n')
    )
  }
  return {
    status: 'ok',
    text: parts.join('\n\n'),
    detail: `${top.length} thread${top.length > 1 ? 's' : ''} via Arctic Shift` +
      (found.length ? ` · ${found.length} linked list${found.length > 1 ? 's' : ''}` : ''),
    discovered: found,
  }
}

/** Year-end threads in a subreddit as one text blob for extraction. */
export async function fetchRedditText(subreddit: string, queries: string[], year: number): Promise<FetchResult> {
  if (process.env.REDDIT_CLIENT_ID && process.env.REDDIT_CLIENT_SECRET) {
    return fetchRedditViaOAuth(subreddit, queries, year)
  }
  return fetchRedditViaArcticShift(subreddit, year)
}
