import { NextRequest } from 'next/server'
import { dbExists, logFeedback } from '@/lib/db'
import { getBestOfSetup } from '@/lib/bestof/status'
import { runBestOf } from '@/lib/bestof/pipeline'
import type { BestOfConfig } from '@/types'

export const runtime = 'nodejs'
export const maxDuration = 300

/** Setup-screen data: taste profile, source status, per-genre album counts. */
export async function GET(req: NextRequest) {
  const year = Number(req.nextUrl.searchParams.get('year')) || new Date().getFullYear()
  return Response.json(getBestOfSetup(year))
}

/** Generate a Best Of playlist, streaming progress + tracks (SSE). */
export async function POST(req: NextRequest) {
  let body: { config?: BestOfConfig; acceptedIds?: string[]; rejectedIds?: string[] }
  try {
    body = await req.json()
  } catch {
    return Response.json({ error: 'Invalid JSON body' }, { status: 400 })
  }
  const cfg = body.config
  if (!cfg || !Number.isInteger(cfg.year) || !Array.isArray(cfg.genres) || cfg.genres.length === 0) {
    return Response.json({ error: 'config.year and at least one genre are required' }, { status: 400 })
  }
  if (!dbExists()) {
    return Response.json({ error: 'Sync your library first — Best Of needs it to skip music you know.' }, { status: 409 })
  }
  const config: BestOfConfig = {
    year: cfg.year,
    genres: cfg.genres,
    // 15 min – 10 h, snapped to 15-minute steps.
    durationMin: Math.min(600, Math.max(15, Math.round((Number(cfg.durationMin) || 60) / 15) * 15)),
    tasteInfluence: Math.min(100, Math.max(0, Math.round(Number(cfg.tasteInfluence ?? 50)))),
    tracksPerAlbum: cfg.tracksPerAlbum === 2 ? 2 : 1,
    novelty: cfg.novelty === 'track' ? 'track' : 'artist',
    bpm: cfg.bpm && cfg.bpm.max > cfg.bpm.min ? cfg.bpm : null,
    refresh: !!cfg.refresh,
  }

  // Previous round's accept/reject feedback; rejects keep tracks out of future runs.
  const accepted = body.acceptedIds ?? []
  const rejected = body.rejectedIds ?? []
  if (accepted.length || rejected.length) {
    logFeedback([
      ...accepted.map((id) => ({ track_id: id, action: 'accept' as const, context: 'bestof' })),
      ...rejected.map((id) => ({ track_id: id, action: 'reject' as const, context: 'bestof' })),
    ])
  }

  const stream = new ReadableStream({
    async start(controller) {
      const enc = new TextEncoder()
      const send = (e: object) => controller.enqueue(enc.encode(`data: ${JSON.stringify(e)}\n\n`))
      try {
        for await (const event of runBestOf(config)) send(event)
      } catch (err) {
        send({ type: 'error', message: err instanceof Error ? err.message : String(err) })
      } finally {
        controller.close()
      }
    },
  })
  return new Response(stream, {
    headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' },
  })
}
