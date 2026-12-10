'use client'

import { useEffect, useMemo, useState } from 'react'
import Fader from './Fader'
import type { BestOfConfig as Config } from '@/types'
import type { BestOfSetup, SourceStatus } from '@/lib/bestof/status'

interface Props {
  onGenerate: (config: Config) => void
  /** Restores the previous settings when coming back from results. */
  initial?: Config | null
}

const SEG_ON = { background: 'linear-gradient(135deg,#38bdf8,#a855f7)', color: '#fff', boxShadow: '0 8px 20px -6px rgba(168,85,247,0.6)' }
const SEG_OFF = { color: 'rgba(255,255,255,0.7)' }

const STATUS_STYLE: Record<SourceStatus['status'], { dot: string; text: string }> = {
  ok: { dot: '#34d399', text: 'text-emerald-300' },
  partial: { dot: '#34d399', text: 'text-emerald-300' },
  pending: { dot: 'rgba(255,255,255,0.35)', text: 'text-white/60' },
  missing: { dot: 'rgba(255,255,255,0.35)', text: 'text-white/60' },
  blocked: { dot: '#fb923c', text: 'text-orange-300' },
  error: { dot: '#fb923c', text: 'text-orange-300' },
  'needs-credentials': { dot: '#fbbf24', text: 'text-amber-300' },
}

function influenceLabel(v: number): string {
  if (v <= 15) return "critics' picks"
  if (v <= 40) return 'mostly critics'
  if (v < 60) return 'balanced'
  if (v < 85) return 'mostly my taste'
  return 'close to my taste'
}

function fmtMinutes(min: number): string {
  const h = Math.floor(min / 60)
  const m = min % 60
  return h ? (m ? `${h}h ${m}m` : `${h}h`) : `${m}m`
}

const titleCase = (g: string) => g.replace(/(^|[\s-])\w/g, (m) => m.toUpperCase()).replace('R&b', 'R&B')

function Segmented<T extends string | number>({ options, value, onChange, label }: {
  options: Array<{ value: T; label: string }>
  value: T
  onChange: (v: T) => void
  label: string
}) {
  return (
    <div role="group" aria-label={label} className="grid gap-1.5 rounded-2xl border border-white/12 bg-white/5 p-1.5" style={{ gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }}>
      {options.map((o) => (
        <button
          key={String(o.value)}
          onClick={() => onChange(o.value)}
          aria-pressed={value === o.value}
          className="rounded-xl px-3 py-2 text-sm font-semibold transition-all"
          style={value === o.value ? SEG_ON : SEG_OFF}
        >
          {o.label}
        </button>
      ))}
    </div>
  )
}

export default function BestOfConfig({ onGenerate, initial }: Props) {
  const thisYear = new Date().getFullYear()
  const [year, setYear] = useState(initial?.year ?? thisYear)
  const [setup, setSetup] = useState<BestOfSetup | null>(null)
  const [genres, setGenres] = useState<string[] | null>(initial?.genres ?? null)
  const [durationMin, setDurationMin] = useState(initial?.durationMin ?? 60)
  const [influence, setInfluence] = useState(initial?.tasteInfluence ?? 50)
  const [perAlbum, setPerAlbum] = useState<1 | 2>(initial?.tracksPerAlbum ?? 1)
  const [novelty, setNovelty] = useState<'artist' | 'track'>(initial?.novelty ?? 'artist')
  const [bpmOn, setBpmOn] = useState(!!initial?.bpm)
  const [bpmMin, setBpmMin] = useState(initial?.bpm?.min ?? 90)
  const [bpmMax, setBpmMax] = useState(initial?.bpm?.max ?? 140)
  const [busy, setBusy] = useState<string | null>(null)
  const [sourceError, setSourceError] = useState('')
  const [pasteFor, setPasteFor] = useState<string | null>(null)
  const [pasteText, setPasteText] = useState('')
  const [addingUrl, setAddingUrl] = useState(false)
  const [newUrl, setNewUrl] = useState('')

  useEffect(() => {
    let cancelled = false
    fetch(`/api/bestof?year=${year}`)
      .then((res) => res.json() as Promise<BestOfSetup>)
      .then((data) => {
        if (cancelled) return
        setSetup(data)
        setGenres((g) => g ?? data.defaultGenres)
      })
      .catch(() => {})
    return () => { cancelled = true }
  }, [year])

  // While a background source refresh runs, poll for progress and fresh counts.
  const refreshState = setup?.refresh
  const refreshing = !!refreshState?.running
  useEffect(() => {
    if (!refreshing) return
    const id = setInterval(() => {
      fetch(`/api/bestof?year=${year}`)
        .then((res) => res.json() as Promise<BestOfSetup>)
        .then(setSetup)
        .catch(() => {})
    }, 4000)
    return () => clearInterval(id)
  }, [refreshing, year])
  const loading = !setup || setup.year !== year

  async function sourceAction(body: Record<string, unknown>, label: string) {
    setBusy(label)
    setSourceError('')
    try {
      const res = await fetch('/api/bestof/sources', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ year, ...body }),
      })
      const data = await res.json()
      if (data.setup) setSetup(data.setup)
      if (!res.ok) setSourceError(data.error ?? 'Something went wrong')
      return res.ok
    } catch (e) {
      setSourceError(String(e))
      return false
    } finally {
      setBusy(null)
    }
  }

  const selected = useMemo(() => new Set(genres ?? []), [genres])
  const toggleGenre = (g: string) =>
    setGenres((prev) => {
      const s = new Set(prev ?? [])
      if (s.has(g)) s.delete(g)
      else s.add(g)
      return [...s]
    })

  // Genres that appear in the lists but not in the user's profile can still be added.
  const extraGenres = useMemo(() => {
    if (!setup) return []
    const inProfile = new Set(setup.profile.map((p) => p.genre))
    return Object.entries(setup.genreCounts)
      .filter(([g, c]) => !inProfile.has(g) && c.albums >= 3)
      .sort((a, b) => b[1].albums - a[1].albums)
      .map(([g]) => g)
  }, [setup])
  const [showExtra, setShowExtra] = useState(false)

  const summary = useMemo(() => {
    if (!setup) return null
    let inGenres = 0
    let newArtists = 0
    for (const g of selected) {
      inGenres += setup.genreCounts[g]?.albums ?? 0
      newArtists += setup.genreCounts[g]?.newArtists ?? 0
    }
    return { total: setup.totalAlbums, inGenres, newArtists }
  }, [setup, selected])

  const canGenerate = selected.size > 0 && (!bpmOn || bpmMax > bpmMin)

  function handleGenerate() {
    if (!canGenerate) return
    onGenerate({
      year,
      genres: [...selected],
      durationMin,
      tasteInfluence: influence,
      tracksPerAlbum: perAlbum,
      novelty,
      bpm: bpmOn ? { min: bpmMin, max: bpmMax } : null,
    })
  }

  return (
    <div className="glass overflow-hidden rounded-3xl p-5 sm:p-6" style={{ animation: 'springIn 0.4s ease both' }}>
      {/* Header */}
      <div className="mb-5 flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <h2 className="text-2xl font-extrabold tracking-tight gradient-text">Best of {year}</h2>
          <p className="mt-1 text-xs text-white/60">
            Year-end picks from critics and communities, filtered to your genres, minus anything you already know.
          </p>
        </div>
        <Segmented
          label="Year"
          value={year}
          onChange={(y) => { setYear(y); setGenres(null) }}
          options={[thisYear, thisYear - 1].map((y) => ({ value: y, label: String(y) }))}
        />
      </div>

      {/* Genres */}
      <div className="mb-5">
        <div className="mb-2 flex items-baseline justify-between gap-2">
          <h3 className="text-[11px] uppercase tracking-[0.12em] text-white/60">Genres · from your listening</h3>
          <span className="text-[11px] text-white/55">share of your top-ranked tracks</span>
        </div>
        {loading && !setup ? (
          <div className="h-14 animate-pulse rounded-xl bg-white/5" />
        ) : setup && setup.profile.length === 0 ? (
          <p className="text-xs text-amber-300/90">
            No genre data yet — sync your library and run enrichment so Best Of knows what you listen to.
          </p>
        ) : (
          <div className="flex flex-wrap gap-2">
            {setup?.profile.filter((p) => p.share >= 0.01).map((p) => {
              const on = selected.has(p.genre)
              return (
                <button
                  key={p.genre}
                  onClick={() => toggleGenre(p.genre)}
                  aria-pressed={on}
                  className="flex flex-col items-start rounded-xl border px-3.5 py-2 text-left transition-all"
                  style={on
                    ? { background: 'rgba(168,85,247,0.22)', borderColor: 'rgba(196,181,253,0.7)', color: '#fff' }
                    : { background: 'transparent', borderColor: 'rgba(255,255,255,0.16)', color: 'rgba(255,255,255,0.75)' }}
                >
                  <span className="text-sm font-bold">
                    {titleCase(p.genre)} <span className="font-medium text-white/70">{Math.round(p.share * 100)}%</span>
                  </span>
                  <span className="text-[11px] text-white/60">
                    {p.subgenres.length ? p.subgenres.join(' · ') : `${setup.genreCounts[p.genre]?.albums ?? 0} albums listed`}
                  </span>
                </button>
              )
            })}
            {showExtra && extraGenres.map((g) => {
              const on = selected.has(g)
              return (
                <button
                  key={g}
                  onClick={() => toggleGenre(g)}
                  aria-pressed={on}
                  className="rounded-xl border px-3.5 py-2 text-sm font-semibold transition-all"
                  style={on
                    ? { background: 'rgba(168,85,247,0.22)', borderColor: 'rgba(196,181,253,0.7)', color: '#fff' }
                    : { borderColor: 'rgba(255,255,255,0.16)', color: 'rgba(255,255,255,0.75)' }}
                >
                  {titleCase(g)} <span className="font-medium text-white/60">new to you</span>
                </button>
              )
            })}
            {extraGenres.length > 0 && !showExtra && (
              <button
                onClick={() => setShowExtra(true)}
                className="rounded-xl border border-dashed border-white/30 px-3.5 py-2 text-sm font-semibold text-white/75 hover:text-white"
              >
                + Add genre
              </button>
            )}
          </div>
        )}
      </div>

      {/* Taste influence */}
      <div className="mb-3">
        <Fader
          label="taste influence" display={`${influence}% · ${influenceLabel(influence)}`}
          value={influence} min={0} max={100} step={5}
          onChange={setInfluence} from="#f472b6" to="#a855f7"
          ticks={["Critics' picks", 'Balanced', 'Close to my taste']}
        />
        <p className="mt-1.5 px-1 text-[11px] text-white/55">
          {influence <= 15
            ? 'Ranked by how highly the lists rate each album; genres split evenly.'
            : influence >= 85
              ? 'Favours albums closest to your genres, subgenres and artists similar to the ones you play; genre mix follows your listening.'
              : 'Blends list rankings with how close each album is to your genres, subgenres and the artists you play.'}
        </p>
      </div>

      {/* Controls */}
      <div className="mb-3 grid grid-cols-1 gap-3 sm:grid-cols-3">
        <Fader
          label="duration" display={fmtMinutes(durationMin)}
          value={durationMin} min={15} max={600} step={15}
          onChange={setDurationMin} from="#34d399" to="#38bdf8"
          ticks={['15m', '5h', '10h']}
        />
        <div className="flex flex-col gap-2.5 rounded-2xl border border-white/10 bg-white/5 px-4 py-3.5">
          <span className="text-[11px] uppercase tracking-[0.12em] text-white/60">Tracks per album</span>
          <Segmented
            label="Tracks per album"
            value={perAlbum}
            onChange={setPerAlbum}
            options={[{ value: 1, label: '1 · top track' }, { value: 2, label: '2' }]}
          />
          <span className="text-[11px] text-white/55">Ranked by TIDAL popularity, intros and skits skipped</span>
        </div>
        <div className="flex flex-col gap-2.5 rounded-2xl border border-white/10 bg-white/5 px-4 py-3.5">
          <span className="text-[11px] uppercase tracking-[0.12em] text-white/60">Novelty</span>
          <Segmented
            label="Novelty"
            value={novelty}
            onChange={setNovelty}
            options={[{ value: 'artist', label: 'New artists' }, { value: 'track', label: 'New tracks' }]}
          />
          <span className="text-[11px] text-white/55">
            {novelty === 'artist'
              ? 'Skips artists in your favourites, history and playlists'
              : 'Allows artists you know, skips tracks you have'}
          </span>
        </div>
      </div>

      {/* Optional tempo filter */}
      <div className="mb-5 rounded-2xl border border-white/10 bg-white/5 px-4 py-3">
        <label className="flex items-center gap-3 text-sm font-semibold">
          <input type="checkbox" checked={bpmOn} onChange={(e) => setBpmOn(e.target.checked)} className="h-4 w-4 accent-fuchsia-500" />
          Limit by tempo
          <span className="text-xs font-normal text-white/55">Optional · tracks without a known BPM are skipped</span>
        </label>
        {bpmOn && (
          <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Fader label="min bpm" display={`${bpmMin}`} value={bpmMin} min={60} max={200} step={1}
              onChange={(v) => setBpmMin(Math.min(v, bpmMax - 5))} from="#fbbf24" to="#f472b6" />
            <Fader label="max bpm" display={`${bpmMax}`} value={bpmMax} min={60} max={200} step={1}
              onChange={(v) => setBpmMax(Math.max(v, bpmMin + 5))} from="#f472b6" to="#a855f7" />
          </div>
        )}
      </div>

      {/* Sources */}
      <div className="mb-4">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-[11px] uppercase tracking-[0.12em] text-white/60">Sources</h3>
          <div className="flex gap-2">
            <button
              onClick={() => sourceAction({ action: 'refresh' }, 'refresh')}
              disabled={!!busy || refreshing}
              title="Re-read every list (runs in the background, a few minutes)"
              className="rounded-lg border border-white/18 px-3 py-1.5 text-xs font-semibold text-white/85 hover:bg-white/10 disabled:opacity-50"
            >
              {refreshing
                ? `Reading lists… ${refreshState!.total ? `${refreshState!.current}/${refreshState!.total}` : ''}`
                : busy === 'refresh' ? 'Starting…' : 'Refresh'}
            </button>
            <button
              onClick={() => setAddingUrl((v) => !v)}
              disabled={!!busy}
              className="rounded-lg border border-white/18 px-3 py-1.5 text-xs font-semibold text-white/85 hover:bg-white/10 disabled:opacity-50"
            >
              + Add list URL
            </button>
          </div>
        </div>

        {addingUrl && (
          <form
            className="mb-2 flex gap-2"
            onSubmit={async (e) => {
              e.preventDefault()
              if (await sourceAction({ action: 'add', url: newUrl }, 'add')) { setNewUrl(''); setAddingUrl(false) }
            }}
          >
            <label className="sr-only" htmlFor="bestof-url">List URL</label>
            <input
              id="bestof-url" type="url" required value={newUrl} onChange={(e) => setNewUrl(e.target.value)}
              placeholder="https://… best albums of the year"
              className="min-w-0 flex-1 rounded-lg border border-white/15 bg-black/30 px-3 py-2 text-sm text-white placeholder:text-white/40"
            />
            <button type="submit" disabled={!!busy} className="rounded-lg bg-white/15 px-3 py-2 text-xs font-semibold hover:bg-white/25 disabled:opacity-50">
              {busy === 'add' ? 'Reading…' : 'Add'}
            </button>
          </form>
        )}

        <div className="overflow-hidden rounded-2xl border border-white/10 bg-black/20">
          {setup?.sources.map((s) => (
            <div key={s.id} className="border-b border-white/[0.07] last:border-b-0">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5">
                <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: STATUS_STYLE[s.status].dot }} />
                <span className="w-48 shrink-0 truncate text-sm font-semibold">{s.name}</span>
                <span className="min-w-0 flex-1 truncate text-xs text-white/60">{s.detail}</span>
                {s.pasteUrls.length > 0 ? (
                  <button
                    onClick={() => { setPasteFor(pasteFor === s.pasteUrls[0] ? null : s.pasteUrls[0]); setPasteText('') }}
                    className={`text-xs font-semibold underline-offset-2 hover:underline ${STATUS_STYLE[s.status].text}`}
                  >
                    Paste list
                  </button>
                ) : (
                  <span className={`text-xs font-semibold ${STATUS_STYLE[s.status].text}`}>
                    {s.albumCount > 0 ? `${s.albumCount} albums` : s.status === 'pending' ? 'not read yet' : ''}
                  </span>
                )}
              </div>
              {pasteFor && s.pasteUrls.includes(pasteFor) && (
                <form
                  className="flex flex-col gap-2 px-4 pb-3"
                  onSubmit={async (e) => {
                    e.preventDefault()
                    if (await sourceAction({ action: 'paste', url: pasteFor, text: pasteText }, 'paste')) setPasteFor(null)
                  }}
                >
                  <label className="text-xs text-white/65" htmlFor={`paste-${s.id}`}>
                    Open <a className="text-fuchsia-300 underline" href={pasteFor} target="_blank" rel="noreferrer">the list</a>, select all, copy, and paste it here.
                  </label>
                  <textarea
                    id={`paste-${s.id}`} value={pasteText} onChange={(e) => setPasteText(e.target.value)} rows={5}
                    className="rounded-lg border border-white/15 bg-black/30 px-3 py-2 text-xs text-white"
                  />
                  <button type="submit" disabled={!!busy || pasteText.trim().length < 50}
                    className="self-start rounded-lg bg-white/15 px-3 py-1.5 text-xs font-semibold hover:bg-white/25 disabled:opacity-50">
                    {busy === 'paste' ? 'Reading albums…' : 'Use this list'}
                  </button>
                </form>
              )}
            </div>
          ))}
        </div>
        {sourceError && <p className="mt-2 text-xs text-red-300">{sourceError}</p>}
      </div>

      {/* Summary */}
      {summary && (
        <div className="mb-4 rounded-2xl border border-white/10 bg-black/20 px-4 py-3 text-xs text-white/80">
          {summary.total > 0 ? (
            <>
              <span className="font-semibold text-white">{summary.total} albums found</span>
              <span className="text-white/60"> · {summary.inGenres} in your genres · ~{summary.newArtists} by artists new to you</span>
            </>
          ) : (
            <span className="text-white/65">Lists haven&apos;t been read yet — the first run reads them (about a minute), later runs use the cache.</span>
          )}
        </div>
      )}

      <button
        onClick={handleGenerate}
        disabled={!canGenerate}
        className="w-full rounded-2xl py-4 text-sm font-extrabold text-[#10031f] transition-transform enabled:hover:scale-[1.01] enabled:active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-50"
        style={{ background: 'linear-gradient(135deg,#f0abfc,#a5f3fc 55%,#7dd3fc)', boxShadow: '0 14px 34px -8px rgba(165,243,252,0.55)' }}
      >
        Find new music
      </button>
    </div>
  )
}
