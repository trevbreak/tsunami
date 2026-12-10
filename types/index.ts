export type Mood = 'romance' | 'energetic' | 'chill' | 'melancholy' | 'focus' | 'party'

export interface Track {
  tidal_id: string
  title: string
  artist: string
  album?: string
  duration?: number
  reason?: string
  cover_url?: string
  tidal_url?: string
  /** Best Of: TIDAL album the track was picked from (for swaps / de-duping). */
  album_id?: string
  /** Best Of: broad genre of the source album. */
  genre?: string
  /** Best Of: TIDAL popularity, 0–100. */
  popularity?: number
  /** Best Of: the artist is not in the user's library. */
  is_new_artist?: boolean
}

export type TrackStatus = 'pending' | 'accepted' | 'rejected'

export interface PlaylistTrack extends Track {
  status: TrackStatus
}

export interface Message {
  role: 'user' | 'assistant'
  content: string
}

export interface GenerateRequest {
  messages: Message[]
  acceptedIds: string[]
  rejectedIds: string[]
  prompt?: string
  mood?: Mood
}

export interface RunConfig {
  targetBpm: number
  bpmTolerance: number
  targetDurationSec: number
  label: string
}

export interface ExistingPlaylist {
  id: string
  title: string
  description: string
  track_count: number
  last_updated: string | null
  url: string
}

export interface RedditPost {
  title: string
  url: string
  subreddit: string
  score: number
  selftext?: string
}

export type StreamEvent =
  | { type: 'status'; phase: string; message: string }
  | { type: 'tracks'; tracks: Track[] }
  | { type: 'done' }
  | { type: 'error'; message: string }

export interface AlternativesRequest {
  mode: 'create' | 'enhance' | 'run' | 'bestof'
  /** The track the user is removing — alternatives should suit its slot. */
  removedTrackId: string
  /** Adjacent track IDs (for context-aware radio seeding in create/enhance). */
  neighborIds?: string[]
  /** Tracks already in the playlist or previously rejected — never suggest these. */
  excludeIds: string[]
  /** Present in run mode: target cadence to match if the removed track has no local BPM. */
  runConfig?: RunConfig
  /** Present in bestof mode: the run's settings + albums already used. */
  bestOf?: { config: BestOfConfig; albumId?: string; genre?: string; excludeAlbumIds: string[] }
}

export interface BestOfConfig {
  year: number
  genres: string[]
  /** Target playlist duration in minutes (15–600, 15-minute steps). */
  durationMin: number
  tracksPerAlbum: 1 | 2
  /**
   * 0–100: how much ranking + genre mix follow the user's listening. 0 = pure
   * critic/community consensus with an even genre split; 100 = closest to the
   * user's genres, subgenres and similar artists, mixed by listening share.
   */
  tasteInfluence: number
  /** 'artist' = only artists not in the library; 'track' = only tracks not in it. */
  novelty: 'artist' | 'track'
  /** Optional tempo filter; tracks without a known BPM are dropped when set. */
  bpm?: { min: number; max: number } | null
  /** Re-fetch every source, ignoring the cache. */
  refresh?: boolean
}

export interface AlternativesResponse {
  alternatives: Track[]
}
