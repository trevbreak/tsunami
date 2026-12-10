/**
 * TIDAL catalog access for Best Of (album search, album → tracks with
 * popularity). Plain HTTP, no LLM.
 *
 * Backed by tidal-mcp (tidalapi = the same private API the TIDAL web app
 * uses, via the already-logged-in session). TIDAL's official v2 API
 * (openapi.tidal.com — searchResults, albums/{id}/relationships/items, track
 * `popularity`, all with client credentials) can slot in behind this
 * interface once a developer app is registered; nothing else needs to change.
 */
import { searchAlbums, getAlbumTracks } from './tidal'

export interface CatalogAlbum {
  id: string
  title: string
  artist: string
  artistId: string | null
  releaseDate: string | null
  coverUrl: string | null
}

export interface CatalogTrack {
  id: string
  title: string
  artist: string
  artistId: string | null
  album: string | null
  albumId: string | null
  duration: number | null
  /** 0–100, higher = more played on TIDAL. */
  popularity: number | null
  bpm: number | null
  coverUrl: string | null
  url: string | null
  trackNumber: number | null
}

const str = (v: unknown) => (v == null ? null : String(v).replace(/\.0+$/, ''))

export async function searchCatalogAlbums(query: string, limit = 8): Promise<CatalogAlbum[]> {
  const items = await searchAlbums(query, limit)
  return items.map((a) => ({
    id: str(a.id)!,
    title: a.title,
    artist: a.artist,
    artistId: str(a.artist_id),
    releaseDate: a.release_date ?? null,
    coverUrl: a.cover_url ?? null,
  }))
}

export async function getCatalogAlbumTracks(
  albumId: string
): Promise<{ album: CatalogAlbum; tracks: CatalogTrack[] }> {
  const { album, tracks } = await getAlbumTracks(albumId)
  const cover = album.cover_url ?? null
  return {
    album: {
      id: str(album.id)!,
      title: album.title,
      artist: album.artist,
      artistId: str(album.artist_id),
      releaseDate: album.release_date ?? null,
      coverUrl: cover,
    },
    tracks: tracks.map((t) => ({
      id: str(t.id)!,
      title: t.title,
      artist: t.artist,
      artistId: str(t.artist_id),
      album: t.album ?? album.title,
      albumId: str(t.album_id) ?? str(album.id),
      duration: t.duration ?? null,
      popularity: typeof t.popularity === 'number' ? t.popularity : null,
      bpm: typeof t.bpm === 'number' && t.bpm > 0 ? t.bpm : null,
      coverUrl: t.cover_url ?? cover,
      url: t.url ?? null,
      trackNumber: (t as { track_number?: number }).track_number ?? null,
    })),
  }
}
