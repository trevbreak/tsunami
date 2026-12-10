import { NextRequest } from 'next/server'
import { getBestOfSources, upsertBestOfSource } from '@/lib/db'
import { ingestOne, startBackgroundRefresh } from '@/lib/bestof/ingest'
import { getBestOfSetup } from '@/lib/bestof/status'
import { CUSTOM_SOURCE, SOURCES } from '@/lib/bestof/sources'

export const runtime = 'nodejs'
export const maxDuration = 300

type Body =
  | { action: 'refresh'; year: number }
  | { action: 'paste'; year: number; url: string; text: string }
  | { action: 'add'; year: number; url: string }

/**
 * Manage Best Of sources, then return fresh setup data:
 *  - refresh: re-read every source (ignores the cache)
 *  - paste:   supply a blocked list's text by hand, then extract it
 *  - add:     add a list URL of the user's own, then read it
 */
export async function POST(req: NextRequest) {
  let body: Body
  try {
    body = await req.json()
  } catch {
    return Response.json({ error: 'Invalid JSON body' }, { status: 400 })
  }
  const year = Number(body.year)
  if (!Number.isInteger(year)) return Response.json({ error: 'year is required' }, { status: 400 })

  try {
    if (body.action === 'refresh') {
      // Runs in the background; the setup screen polls GET /api/bestof for progress.
      startBackgroundRefresh(year, true)
    } else if (body.action === 'paste') {
      const text = String(body.text ?? '').trim()
      if (text.length < 50) return Response.json({ error: 'Paste the full list text' }, { status: 400 })
      const row = getBestOfSources(year).find((r) => r.url === body.url)
      const builtIn = SOURCES.find((s) => s.units(year, new Date()).some((u) => u.url === body.url))
      upsertBestOfSource({
        url: body.url, source_id: row?.source_id ?? builtIn?.id ?? CUSTOM_SOURCE.id, year,
        status: 'ok', detail: 'pasted', content_hash: null, pasted_text: text.slice(0, 400_000),
      })
      await ingestOne(body.url, year)
    } else if (body.action === 'add') {
      let url: URL
      try {
        url = new URL(body.url)
        if (!/^https?:$/.test(url.protocol)) throw new Error()
      } catch {
        return Response.json({ error: 'Enter a full http(s) URL' }, { status: 400 })
      }
      upsertBestOfSource({
        url: url.toString(), source_id: CUSTOM_SOURCE.id, year,
        status: 'pending', detail: null, content_hash: null, pasted_text: null,
      })
      await ingestOne(url.toString(), year)
    } else {
      return Response.json({ error: 'Unknown action' }, { status: 400 })
    }
  } catch (e) {
    return Response.json({ error: String(e), setup: getBestOfSetup(year) }, { status: 500 })
  }
  return Response.json({ setup: getBestOfSetup(year) })
}
