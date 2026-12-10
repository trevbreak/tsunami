/**
 * Turn a year-end list page / Reddit thread dump into structured album
 * mentions. Uses the cheapest model with a strict JSON schema; every album it
 * returns must later resolve on TIDAL to survive, which catches hallucinations.
 */
import { anthropic } from '../claude'

const MODEL = 'claude-haiku-5-5'
const CHUNK_CHARS = 120_000

export interface ExtractedAlbum {
  artist: string
  album: string
  rank: number | null
  endorsements: number
  genre: string | null
  subgenre: string | null
  year: number | null
}

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['albums'],
  properties: {
    albums: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['artist', 'album', 'rank', 'endorsements', 'genre', 'subgenre', 'year'],
        properties: {
          artist: { type: 'string' },
          album: { type: 'string' },
          rank: { type: ['integer', 'null'] },
          endorsements: { type: 'integer' },
          genre: { type: ['string', 'null'] },
          subgenre: { type: ['string', 'null'] },
          year: { type: ['integer', 'null'] },
        },
      },
    },
  },
} as const

// Stable across calls → prompt-cached.
const SYSTEM = `You extract albums from music "best of the year" lists, monthly roundups and Reddit discussion threads.

Return every distinct ALBUM (or EP) the text recommends as one of the year's best. For each:
- "artist", "album": as written, without edition suffixes like "(Deluxe)".
- "rank": its numbered position if the text ranks it (e.g. "#12" or "12."), else null. In countdown lists the number shown next to the album is its rank.
- "endorsements": for Reddit threads, how many distinct comments/people recommend it (1 if only once); for editorial lists always 1.
- "genre": ONE broad genre, preferring this vocabulary when it fits: hip-hop, r&b, metal, indie rock, rock, pop, folk, electronic, jazz, country, punk, classical. Else your best short label, or null.
- "subgenre": a specific subgenre if clear (e.g. "progressive metal", "trap", "neo-soul"), else null.
- "year": the release year if stated or obvious from context, else null.

Rules: only albums actually recommended (not ones merely compared to or mentioned in passing); no singles or songs; never invent an album that is not in the text; skip anything you cannot attribute to a specific artist.`

async function extractChunk(text: string, context: string): Promise<ExtractedAlbum[]> {
  const res = await anthropic.messages.create({
    model: MODEL,
    max_tokens: 16000,
    output_config: {
      effort: 'low',
      format: { type: 'json_schema', schema: SCHEMA as unknown as Record<string, unknown> },
    },
    system: [{ type: 'text', text: SYSTEM, cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content: `${context}\n\n<source_text>\n${text}\n</source_text>` }],
  })
  if (res.stop_reason === 'refusal') return []
  const body = res.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('')
  try {
    const parsed = JSON.parse(body) as { albums?: ExtractedAlbum[] }
    return (parsed.albums ?? []).filter((a) => a.artist?.trim() && a.album?.trim())
  } catch {
    return []
  }
}

export async function extractAlbums(
  text: string,
  opts: { sourceName: string; kind: 'list' | 'reddit'; year: number }
): Promise<ExtractedAlbum[]> {
  const context =
    opts.kind === 'reddit'
      ? `Source: Reddit threads from ${opts.sourceName} about the best albums of ${opts.year}.`
      : `Source: "${opts.sourceName}", a list of the best albums of ${opts.year}.`
  const out: ExtractedAlbum[] = []
  for (let i = 0; i < text.length; i += CHUNK_CHARS) {
    out.push(...(await extractChunk(text.slice(i, i + CHUNK_CHARS), context)))
  }
  // Keep only albums from the requested year (or undated, which TIDAL verifies later).
  return out.filter((a) => a.year == null || a.year === opts.year)
}
