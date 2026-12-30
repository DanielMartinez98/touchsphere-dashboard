// The media stack: Plex, Sonarr/Radarr, Bazarr, Seerr, Prowlarr and
// qBittorrent, as one module of thin typed clients.
//
// Seven services, one file, because the kiosk asks them one question each and
// the interesting work is stitching their answers together, not any one API:
//
//   • Plex      — what is IN the library (and how to play it)
//   • Seerr     — asking for something that ISN'T yet ("add season 2 of…")
//   • qBittorrent — whether that request is actually downloading
//   • Sonarr / Radarr — which show or film a torrent hash belongs to, since a
//                 torrent named "Show.S02.1080p.WEB-DL.x264-GROUP" is only
//                 readable by the person who set the stack up
//   • Bazarr    — which subtitle languages are still WANTED, which Plex can't
//                 say (Plex only knows what is on disk)
//   • Prowlarr  — the indexers themselves, asked directly: what is out there
//                 for a search the *arrs have no title for
//
// Every service is optional and independently so: the panel is offered when
// Plex is configured, and each other block simply says it isn't set up rather
// than failing the panel — a torrent list that is down for a VPN restart must
// not take "continue watching" with it.
//
// All addresses are OPERATOR config (MEDIA_*_URL), pointing at the docker host
// or a tailnet address — so, exactly like COMFYUI_URL and RVC_URL, they bypass
// the isPublicHttpUrl() guard that exists for MODEL-supplied URLs. Nothing a
// language model says ever becomes a URL here; the tools take titles and the
// server resolves them against the library.

import axios, { type AxiosRequestConfig } from 'axios'
import crypto from 'crypto'

const HTTP_TIMEOUT_MS = 8000

// ── Config ───────────────────────────────────────────────────────────────────

function env(name: string): string {
  return (process.env[name] ?? '').trim().replace(/\/+$/, '')
}

export const PLEX_URL    = env('MEDIA_PLEX_URL')
export const PLEX_TOKEN  = env('MEDIA_PLEX_TOKEN')
const SONARR_URL  = env('MEDIA_SONARR_URL');  const SONARR_KEY = env('MEDIA_SONARR_KEY')
const RADARR_URL  = env('MEDIA_RADARR_URL');  const RADARR_KEY = env('MEDIA_RADARR_KEY')
const BAZARR_URL  = env('MEDIA_BAZARR_URL');  const BAZARR_KEY = env('MEDIA_BAZARR_KEY')
const SEERR_URL   = env('MEDIA_SEERR_URL');   const SEERR_KEY  = env('MEDIA_SEERR_KEY')
const PROWLARR_URL = env('MEDIA_PROWLARR_URL'); const PROWLARR_KEY = env('MEDIA_PROWLARR_KEY')
const QBIT_URL    = env('MEDIA_QBIT_URL')
const QBIT_USER   = env('MEDIA_QBIT_USER');   const QBIT_PASS  = process.env['MEDIA_QBIT_PASS'] ?? ''

/** The whole feature hangs off Plex: without it there is nothing to play. */
export function plexEnabled(): boolean { return !!(PLEX_URL && PLEX_TOKEN) }
export function seerrEnabled(): boolean { return !!(SEERR_URL && SEERR_KEY) }
export function qbitEnabled(): boolean { return !!(QBIT_URL && QBIT_USER && QBIT_PASS) }
export function bazarrEnabled(): boolean { return !!(BAZARR_URL && BAZARR_KEY) }
export function sonarrEnabled(): boolean { return !!(SONARR_URL && SONARR_KEY) }
export function radarrEnabled(): boolean { return !!(RADARR_URL && RADARR_KEY) }
export function prowlarrEnabled(): boolean { return !!(PROWLARR_URL && PROWLARR_KEY) }

// One identity for every request this server makes to Plex. Plex keys
// transcode sessions, "continue watching" and the players list to it, so it is
// stable for the life of the install rather than regenerated per process.
export const PLEX_CLIENT_ID = 'touchsphere-' + crypto
  .createHash('sha1').update(PLEX_TOKEN || 'unconfigured').digest('hex').slice(0, 16)

const PLEX_HEADERS: Record<string, string> = {
  Accept: 'application/json',
  'X-Plex-Product': 'TouchSphere',
  'X-Plex-Version': '1.0',
  'X-Plex-Client-Identifier': PLEX_CLIENT_ID,
  'X-Plex-Platform': 'Chrome',
  'X-Plex-Device': 'Kiosk',
  'X-Plex-Device-Name': 'TouchSphere',
}

export function plexHeaders(): Record<string, string> {
  return { ...PLEX_HEADERS, 'X-Plex-Token': PLEX_TOKEN }
}

// ── Plex ─────────────────────────────────────────────────────────────────────

export type PlexType = 'movie' | 'show' | 'season' | 'episode' | 'clip'

/** Someone credited on an item. `thumb` is an absolute URL on Plex's public CDN. */
export interface PlexPerson { name: string; role?: string; thumb?: string }
/** One score from one source: "imdb" 6.2 audience, "rottentomatoes" 4.3 critic. */
export interface PlexRating { source: string; value: number; kind: 'audience' | 'critic' }
/** A trailer or featurette Plex fetched for the item; playable by key like anything else. */
export interface PlexExtra { key: string; title: string; subtype?: string; duration?: number; thumb?: string }
/** A shelf: "Related Shows", "More with Yuki Kaji", "Recently Added in Anime". */
export interface PlexHub { id: string; title: string; items: PlexItem[]; more?: boolean }

/** One row of the library, flattened from Plex's Metadata element. */
export interface PlexItem {
  key: string                    // ratingKey — the id everything else takes
  type: PlexType
  title: string
  year?: number
  summary?: string
  /** Plex-relative image paths; the route turns them into /api/plex/img?path= */
  thumb?: string
  art?: string
  duration?: number              // ms
  viewOffset?: number            // ms, present when part-watched
  viewCount?: number
  addedAt?: number               // unix seconds
  lastViewedAt?: number
  /** Episode context: "Show · S2E5 · Title". */
  grandparentTitle?: string
  grandparentKey?: string
  parentTitle?: string
  parentKey?: string
  index?: number                 // episode number / season number
  parentIndex?: number           // season number, on an episode
  /** Show / season progress. */
  leafCount?: number
  viewedLeafCount?: number
  childCount?: number
  /** Content rating and audience score, for the detail card. */
  contentRating?: string
  rating?: number
  /** The critics' score, when the agent found one (Rotten Tomatoes on films). */
  criticRating?: number
  /** Per-file streams; only on items fetched by key (see itemsByKey). */
  media?: PlexMedia[]

  // ── What the agent wrote on the item ──────────────────────────────────────
  // Plex's own apps draw every one of these; the panel used to draw none.
  tagline?: string
  studio?: string
  originalTitle?: string
  /** "2016-04-02" — release or first-air date. */
  originallyAvailableAt?: string
  /** Which library it lives in. */
  sectionId?: number
  sectionTitle?: string
  /** An episode's season poster and its show's poster/backdrop. */
  parentThumb?: string
  grandparentThumb?: string
  grandparentArt?: string
  genres?: string[]
  /**
   * The four corner colours Plex derives from the poster ("UltraBlurColors"),
   * as bare hex — what its new apps paint behind an item page instead of a
   * blurred backdrop, and what makes each page look like its own poster.
   */
  colors?: { topLeft: string; topRight: string; bottomLeft: string; bottomRight: string }

  // ── Only on a full fetch (plexItemFull) ───────────────────────────────────
  countries?: string[]
  directors?: PlexPerson[]
  writers?: PlexPerson[]
  cast?: PlexPerson[]
  ratings?: PlexRating[]
  /** imdb → "tt5603356", tmdb → "66103", tvdb → … */
  guids?: Record<string, string>
  extras?: PlexExtra[]
  related?: PlexHub[]
}

export interface PlexStream {
  id: number
  streamType: 1 | 2 | 3          // video / audio / subtitle
  codec?: string
  language?: string              // "English"
  languageCode?: string          // "eng"
  languageTag?: string           // "en"
  title?: string
  displayTitle?: string
  channels?: number
  forced?: boolean
  hearingImpaired?: boolean
  selected?: boolean
  /** Subtitles: false = embedded, true = sidecar file. */
  external?: boolean
}

export interface PlexMedia {
  id: number
  container?: string
  videoCodec?: string
  audioCodec?: string
  videoResolution?: string
  width?: number
  height?: number
  bitrate?: number
  parts: Array<{ id: number; file?: string; size?: number; streams: PlexStream[] }>
}

type Raw = Record<string, unknown>

function num(v: unknown): number | undefined { return typeof v === 'number' ? v : undefined }
function str(v: unknown): string | undefined { return typeof v === 'string' && v ? v : undefined }

function toStream(s: Raw): PlexStream {
  return {
    id: num(s['id']) ?? 0,
    streamType: (num(s['streamType']) ?? 0) as 1 | 2 | 3,
    ...(str(s['codec']) ? { codec: str(s['codec']) } : {}),
    ...(str(s['language']) ? { language: str(s['language']) } : {}),
    ...(str(s['languageCode']) ? { languageCode: str(s['languageCode']) } : {}),
    ...(str(s['languageTag']) ? { languageTag: str(s['languageTag']) } : {}),
    ...(str(s['title']) ? { title: str(s['title']) } : {}),
    ...(str(s['displayTitle']) ? { displayTitle: str(s['displayTitle']) } : {}),
    ...(num(s['channels']) !== undefined ? { channels: num(s['channels']) } : {}),
    ...(s['forced'] ? { forced: true } : {}),
    ...(s['hearingImpaired'] ? { hearingImpaired: true } : {}),
    ...(s['selected'] ? { selected: true } : {}),
    ...(typeof s['key'] === 'string' ? { external: true } : {}),
  }
}

function toMedia(m: Raw): PlexMedia {
  const parts = Array.isArray(m['Part']) ? (m['Part'] as Raw[]) : []
  return {
    id: num(m['id']) ?? 0,
    ...(str(m['container']) ? { container: str(m['container']) } : {}),
    ...(str(m['videoCodec']) ? { videoCodec: str(m['videoCodec']) } : {}),
    ...(str(m['audioCodec']) ? { audioCodec: str(m['audioCodec']) } : {}),
    ...(str(m['videoResolution']) ? { videoResolution: str(m['videoResolution']) } : {}),
    ...(num(m['width']) !== undefined ? { width: num(m['width']) } : {}),
    ...(num(m['height']) !== undefined ? { height: num(m['height']) } : {}),
    ...(num(m['bitrate']) !== undefined ? { bitrate: num(m['bitrate']) } : {}),
    parts: parts.map(p => ({
      id: num(p['id']) ?? 0,
      ...(str(p['file']) ? { file: str(p['file']) } : {}),
      ...(num(p['size']) !== undefined ? { size: num(p['size']) } : {}),
      streams: Array.isArray(p['Stream']) ? (p['Stream'] as Raw[]).map(toStream) : [],
    })),
  }
}

function tags(v: unknown): string[] {
  return Array.isArray(v) ? (v as Raw[]).flatMap(t => (str(t['tag']) ? [str(t['tag'])!] : [])) : []
}

function people(v: unknown): PlexPerson[] {
  if (!Array.isArray(v)) return []
  return (v as Raw[]).flatMap(p => {
    const name = str(p['tag'])
    if (!name) return []
    return [{ name, ...(str(p['role']) ? { role: str(p['role']) } : {}), ...(str(p['thumb']) ? { thumb: str(p['thumb']) } : {}) }]
  })
}

/**
 * Plex names a rating's source in the image URI it ships for its badge —
 * `imdb://image.rating`, `rottentomatoes://image.rating.rotten` — so the
 * scheme is the source.
 */
function ratings(v: unknown): PlexRating[] {
  if (!Array.isArray(v)) return []
  return (v as Raw[]).flatMap(r => {
    const value = num(r['value'])
    const image = str(r['image']) ?? ''
    const source = image.split('://')[0] ?? ''
    if (value === undefined || !source) return []
    return [{ source, value, kind: str(r['type']) === 'critic' ? 'critic' as const : 'audience' as const }]
  })
}

/**
 * `full` adds the long tail — cast, crew, per-source ratings, trailers, the
 * related shelves — which is per-item weight the list views never show and a
 * 24-item grid would otherwise carry 24 casts of.
 */
export function toItem(m: Raw, full = false): PlexItem | null {
  const key = str(m['ratingKey'])
  const type = str(m['type'])
  const title = str(m['title'])
  if (!key || !title || !type) return null
  if (type !== 'movie' && type !== 'show' && type !== 'season' && type !== 'episode' && type !== 'clip') return null
  const opt = <K extends keyof PlexItem>(k: K, v: PlexItem[K] | undefined) =>
    v === undefined ? {} : { [k]: v }
  const ultra = m['UltraBlurColors']
  const colors = ultra && typeof ultra === 'object' ? (ultra as Raw) : null
  const c = (k: string) => (str(colors?.[k]) ?? '').replace(/^#/, '')
  const genres = tags(m['Genre'])
  const related = m['Related'] && typeof m['Related'] === 'object' ? (m['Related'] as Raw)['Hub'] : undefined
  const extras = m['Extras'] && typeof m['Extras'] === 'object' ? (m['Extras'] as Raw)['Metadata'] : undefined
  const guidList = Array.isArray(m['Guid']) ? (m['Guid'] as Raw[]) : []
  const guids: Record<string, string> = {}
  for (const g of guidList) {
    const id = str(g['id']) ?? ''
    const [scheme, value] = id.split('://')
    if (scheme && value) guids[scheme] = value
  }
  return {
    key, type, title,
    ...opt('tagline', str(m['tagline'])),
    ...opt('studio', str(m['studio'])),
    ...opt('originalTitle', str(m['originalTitle'])),
    ...opt('originallyAvailableAt', str(m['originallyAvailableAt'])),
    ...opt('sectionId', num(m['librarySectionID'])),
    ...opt('sectionTitle', str(m['librarySectionTitle'])),
    ...opt('parentThumb', str(m['parentThumb'])),
    ...opt('grandparentThumb', str(m['grandparentThumb'])),
    ...opt('grandparentArt', str(m['grandparentArt'])),
    ...(genres.length ? { genres } : {}),
    ...(colors && c('topLeft') && c('topRight') && c('bottomLeft') && c('bottomRight')
      ? { colors: { topLeft: c('topLeft'), topRight: c('topRight'), bottomLeft: c('bottomLeft'), bottomRight: c('bottomRight') } }
      : {}),
    // The bare `rating` is the critics' number when Plex ships a critic badge
    // for it, and a duplicate of the audience one otherwise.
    ...(str(m['ratingImage']) && num(m['rating']) !== undefined ? { criticRating: num(m['rating']) } : {}),
    ...(full ? {
      ...(tags(m['Country']).length ? { countries: tags(m['Country']) } : {}),
      ...(people(m['Director']).length ? { directors: people(m['Director']) } : {}),
      ...(people(m['Writer']).length ? { writers: people(m['Writer']) } : {}),
      ...(people(m['Role']).length ? { cast: people(m['Role']) } : {}),
      ...(ratings(m['Rating']).length ? { ratings: ratings(m['Rating']) } : {}),
      ...(Object.keys(guids).length ? { guids } : {}),
      ...(Array.isArray(extras) ? {
        extras: (extras as Raw[]).flatMap(e => {
          const k = str(e['ratingKey']); const t = str(e['title'])
          return k && t ? [{
            key: k, title: t,
            ...(str(e['subtype']) ? { subtype: str(e['subtype']) } : {}),
            ...(num(e['duration']) !== undefined ? { duration: num(e['duration']) } : {}),
            ...(str(e['thumb']) ? { thumb: str(e['thumb']) } : {}),
          }] : []
        }),
      } : {}),
      ...(Array.isArray(related) ? { related: hubs(related as Raw[]) } : {}),
    } : {}),
    ...opt('year', num(m['year'])),
    ...opt('summary', str(m['summary'])),
    ...opt('thumb', str(m['thumb'])),
    ...opt('art', str(m['art'])),
    ...opt('duration', num(m['duration'])),
    ...opt('viewOffset', num(m['viewOffset'])),
    ...opt('viewCount', num(m['viewCount'])),
    ...opt('addedAt', num(m['addedAt'])),
    ...opt('lastViewedAt', num(m['lastViewedAt'])),
    ...opt('grandparentTitle', str(m['grandparentTitle'])),
    ...opt('grandparentKey', str(m['grandparentRatingKey'])),
    ...opt('parentTitle', str(m['parentTitle'])),
    ...opt('parentKey', str(m['parentRatingKey'])),
    ...opt('index', num(m['index'])),
    ...opt('parentIndex', num(m['parentIndex'])),
    ...opt('leafCount', num(m['leafCount'])),
    ...opt('viewedLeafCount', num(m['viewedLeafCount'])),
    ...opt('childCount', num(m['childCount'])),
    ...opt('contentRating', str(m['contentRating'])),
    ...opt('rating', num(m['audienceRating']) ?? num(m['rating'])),
    ...(Array.isArray(m['Media']) ? { media: (m['Media'] as Raw[]).map(toMedia) } : {}),
  }
}

/** Plex's shelves, dropping the empty ones and anything that isn't a library item. */
function hubs(list: Raw[]): PlexHub[] {
  return list.flatMap(h => {
    const id = str(h['hubIdentifier']) ?? str(h['key']) ?? ''
    const title = str(h['title']) ?? ''
    const items = Array.isArray(h['Metadata']) ? (h['Metadata'] as Raw[]).map(x => toItem(x)).filter((x): x is PlexItem => !!x) : []
    if (!id || !title || !items.length) return []
    return [{ id, title, items, ...(h['more'] ? { more: true } : {}) }]
  })
}

async function plexGet<T = Raw>(path: string, params: Record<string, string | number> = {}, cfg: AxiosRequestConfig = {}): Promise<T> {
  const { data } = await axios.get<T>(`${PLEX_URL}${path}`, {
    headers: plexHeaders(),
    params,
    timeout: HTTP_TIMEOUT_MS,
    ...cfg,
  })
  return data
}

function container(data: unknown): Raw {
  const mc = (data as Raw | null)?.['MediaContainer']
  return mc && typeof mc === 'object' ? (mc as Raw) : {}
}

function metadata(data: unknown): PlexItem[] {
  const list = container(data)['Metadata']
  return Array.isArray(list) ? (list as Raw[]).map(x => toItem(x)).filter((x): x is PlexItem => !!x) : []
}

/** One play from Plex's own watch history (`/status/sessions/history/all`). */
export interface PlexHistoryEntry {
  key: string
  type: 'movie' | 'episode'
  title: string
  /** The show, for an episode. */
  show?: string
  showKey?: string
  /** The show's poster for an episode, the film's own for a film. Plex-relative. */
  thumb?: string
  /** Epoch ms. */
  viewedAt: number
  accountId: number
}

/**
 * Every film and episode Plex recorded as watched between two times, oldest
 * first. Paged 500 at a time and capped at 20,000 plays, which is more than a
 * year of anyone's evenings; music and clips are left out.
 */
export async function plexHistory(sinceMs: number, untilMs: number): Promise<PlexHistoryEntry[]> {
  const out: PlexHistoryEntry[] = []
  const PAGE = 500
  for (let start = 0; start < 20_000; start += PAGE) {
    const data = await plexGet('/status/sessions/history/all', {
      sort: 'viewedAt:asc',
      'viewedAt>': Math.floor(sinceMs / 1000),
      'X-Plex-Container-Start': start,
      'X-Plex-Container-Size': PAGE,
    })
    const list = container(data)['Metadata']
    const rows = Array.isArray(list) ? (list as Raw[]) : []
    for (const m of rows) {
      const type = str(m['type'])
      const at = (num(m['viewedAt']) ?? 0) * 1000
      if ((type !== 'movie' && type !== 'episode') || !at || at < sinceMs || at >= untilMs) continue
      const key = str(m['ratingKey']) ?? ''
      const title = str(m['title']) ?? ''
      if (!title) continue
      const showKey = (str(m['grandparentKey']) ?? '').replace(/^\/library\/metadata\//, '') || undefined
      out.push({
        key, type, title, viewedAt: at, accountId: num(m['accountID']) ?? 0,
        ...(type === 'episode' && str(m['grandparentTitle']) ? { show: str(m['grandparentTitle'])! } : {}),
        ...(type === 'episode' && showKey ? { showKey } : {}),
        ...((type === 'episode' ? str(m['grandparentThumb']) : str(m['thumb'])) ? { thumb: (type === 'episode' ? str(m['grandparentThumb']) : str(m['thumb']))! } : {}),
      })
    }
    if (rows.length < PAGE) break
  }
  return out
}

export interface PlexIdentity { name: string; version: string; machineIdentifier: string }

export async function plexIdentity(): Promise<PlexIdentity> {
  const mc = container(await plexGet('/'))
  return {
    name: str(mc['friendlyName']) ?? 'Plex',
    version: str(mc['version']) ?? '',
    machineIdentifier: str(mc['machineIdentifier']) ?? '',
  }
}

export interface PlexSection { key: string; title: string; type: 'movie' | 'show' | string }

export async function plexSections(): Promise<PlexSection[]> {
  const list = container(await plexGet('/library/sections'))['Directory']
  if (!Array.isArray(list)) return []
  return (list as Raw[]).flatMap(d => {
    const key = str(d['key']); const title = str(d['title']); const type = str(d['type'])
    return key && title && type ? [{ key, title, type }] : []
  })
}

/** "Continue watching" — the strip Plex itself puts first. */
export async function plexOnDeck(limit = 12): Promise<PlexItem[]> {
  return metadata(await plexGet('/library/onDeck', { 'X-Plex-Container-Size': limit })).slice(0, limit)
}

/**
 * Newest arrivals across every movie/show section, newest first.
 *
 * Plex's recentlyAdded lists the SEASON that arrived, not the show — which
 * drew a grid of season posters captioned "Season 3", "Season 16", each one
 * a tap away from the thing anyone would look for. So a season is replaced by
 * its show (one batched fetch for all of them), once per show, in the order
 * the seasons arrived. Films pass through as they are.
 */
export async function plexRecentlyAdded(limit = 24): Promise<PlexItem[]> {
  const items = metadata(await plexGet('/library/recentlyAdded', { 'X-Plex-Container-Size': limit * 2 }))
  const showKeys = [...new Set(items.flatMap(i => (i.type === 'season' && i.parentKey ? [i.parentKey] : [])))]
  const shows = new Map<string, PlexItem>()
  if (showKeys.length) {
    try {
      for (const s of await plexItemsByKey(showKeys)) shows.set(s.key, s)
    } catch (err) {
      console.warn('[plex] recently added: could not resolve shows:', err instanceof Error ? err.message : String(err))
    }
  }
  const out: PlexItem[] = []
  const seen = new Set<string>()
  for (const i of items) {
    const item = i.type === 'season' && i.parentKey ? shows.get(i.parentKey) ?? i : i
    if (seen.has(item.key)) continue
    seen.add(item.key)
    out.push(item)
    if (out.length >= limit) break
  }
  return out
}

/**
 * Library search, movies and shows only. Plex's hub search returns every
 * kind — actors, collections, tags, individual episodes — and for "play
 * Severance" the show is the answer, so hubs are filtered to the two kinds a
 * person names, then episodes are added after them for "play the one where…".
 */
export async function plexSearch(query: string, limit = 12): Promise<PlexItem[]> {
  const data = await plexGet('/hubs/search', { query, limit, includeCollections: 0, includeExternalMedia: 0 })
  const hubs = container(data)['Hub']
  if (!Array.isArray(hubs)) return []
  const byType: Record<string, PlexItem[]> = {}
  for (const hub of hubs as Raw[]) {
    const type = str(hub['type']) ?? ''
    const list = Array.isArray(hub['Metadata']) ? (hub['Metadata'] as Raw[]).map(x => toItem(x)).filter((x): x is PlexItem => !!x) : []
    byType[type] = list
  }
  return [...(byType['movie'] ?? []), ...(byType['show'] ?? []), ...(byType['episode'] ?? [])].slice(0, limit)
}

/**
 * Full metadata — including every audio and subtitle stream — for up to a few
 * dozen items at once. Plex accepts a comma-separated list on this endpoint,
 * which is what makes "which languages does this SHOW have" affordable: the
 * list endpoints (children, allLeaves) carry Media/Part but not Stream, so
 * without batching a 200-episode series would be 200 round trips.
 */
export async function plexItemsByKey(keys: string[]): Promise<PlexItem[]> {
  const out: PlexItem[] = []
  for (let i = 0; i < keys.length; i += 25) {
    const batch = keys.slice(i, i + 25)
    out.push(...metadata(await plexGet(`/library/metadata/${batch.join(',')}`)))
  }
  return out
}

export async function plexItem(key: string): Promise<PlexItem | null> {
  const [item] = await plexItemsByKey([key])
  return item ?? null
}

/**
 * Everything the agent wrote on one item — cast with headshots, crew, every
 * rating source, the trailer, and the "Related" shelves Plex computes (similar
 * titles, more from the studio, more with each lead). One call: the extras
 * and related shelves ride along on the metadata endpoint when asked for.
 */
export async function plexItemFull(key: string): Promise<PlexItem | null> {
  const data = await plexGet(`/library/metadata/${key}`, { includeExtras: 1, includeRelated: 1, includeRelatedCount: 8 })
  const list = container(data)['Metadata']
  const raw = Array.isArray(list) ? (list[0] as Raw | undefined) : undefined
  return raw ? toItem(raw, true) : null
}

// ── Libraries, the way Plex organises them ───────────────────────────────────
//
// A Plex server is a set of LIBRARIES ("sections"): Movies, Anime, TV Shows…
// Each is a folder on disk plus a scanner (which reads the file/folder names)
// and an agent (which fetches the metadata and artwork for what the scanner
// found). Everything below is a view over one library: its shelves, its full
// list sorted and filtered, its genres, its disk folders, its collections.

export interface PlexSectionInfo {
  key: string
  title: string
  type: 'movie' | 'show' | string
  /** How many films or shows. */
  count: number
  /** A few recent posters, for a tile — libraries have no artwork of their own. */
  posters: string[]
}

export async function plexSectionsDetailed(): Promise<PlexSectionInfo[]> {
  const sections = (await plexSections()).filter(s => s.type === 'movie' || s.type === 'show')
  return Promise.all(sections.map(async s => {
    const data = await plexGet(`/library/sections/${s.key}/all`, {
      type: s.type === 'movie' ? 1 : 2, sort: 'addedAt:desc', 'X-Plex-Container-Start': 0, 'X-Plex-Container-Size': 4,
    })
    const mc = container(data)
    const items = metadata(data)
    return { ...s, count: num(mc['totalSize']) ?? num(mc['size']) ?? items.length, posters: items.flatMap(i => (i.thumb ? [i.thumb] : [])) }
  }))
}

/** The sort keys Plex's own apps offer, as `sort=` values. */
export const SECTION_SORTS: Record<string, string> = {
  title:    'titleSort:asc',
  added:    'addedAt:desc',
  released: 'originallyAvailableAt:desc',
  rating:   'audienceRating:desc',
  watched:  'lastViewedAt:desc',
  random:   'random',
}

export interface SectionQuery { sort?: string; genre?: string; unwatched?: boolean; offset?: number; limit?: number }

/** One page of a library, sorted and filtered the way Plex does it. */
export async function plexSectionItems(section: PlexSection, q: SectionQuery): Promise<{ items: PlexItem[]; total: number }> {
  const params: Record<string, string | number> = {
    type: section.type === 'movie' ? 1 : 2,
    sort: SECTION_SORTS[q.sort ?? 'title'] ?? SECTION_SORTS['title']!,
    'X-Plex-Container-Start': q.offset ?? 0,
    'X-Plex-Container-Size': q.limit ?? 30,
  }
  if (q.genre) params['genre'] = q.genre
  // A film is unwatched; a show has unwatched episodes left. Different flags.
  if (q.unwatched) params[section.type === 'movie' ? 'unwatched' : 'unwatchedLeaves'] = 1
  const data = await plexGet(`/library/sections/${section.key}/all`, params)
  const mc = container(data)
  const items = metadata(data)
  return { items, total: num(mc['totalSize']) ?? num(mc['size']) ?? items.length }
}

export async function plexSectionGenres(sectionKey: string): Promise<{ id: string; title: string }[]> {
  const list = container(await plexGet(`/library/sections/${sectionKey}/genre`))['Directory']
  if (!Array.isArray(list)) return []
  return (list as Raw[]).flatMap(d => (str(d['key']) && str(d['title']) ? [{ id: str(d['key'])!, title: str(d['title'])! }] : []))
}

/** The shelves Plex draws at the top of a library: continue watching, recently added, start watching, top rated… */
export async function plexSectionHubs(sectionKey: string, count = 10): Promise<PlexHub[]> {
  const list = container(await plexGet(`/hubs/sections/${sectionKey}`, { count }))['Hub']
  return Array.isArray(list) ? hubs(list as Raw[]) : []
}

export interface PlexFolderEntry { parent: string; title: string }

/**
 * The library as it is on disk. Plex keeps the folder tree beside the
 * metadata tree, and `folder?parent=` walks it: a folder row has no
 * ratingKey and a `key` pointing one level down; a file is a real item.
 */
export async function plexFolder(sectionKey: string, parent?: string): Promise<{ title: string; folders: PlexFolderEntry[]; items: PlexItem[] }> {
  const data = await plexGet(`/library/sections/${sectionKey}/folder`, parent ? { parent } : {})
  const mc = container(data)
  const list = Array.isArray(mc['Metadata']) ? (mc['Metadata'] as Raw[]) : []
  const folders: PlexFolderEntry[] = []
  const items: PlexItem[] = []
  for (const m of list) {
    if (str(m['ratingKey'])) { const it = toItem(m); if (it) items.push(it); continue }
    const key = str(m['key']) ?? ''
    const p = key.match(/[?&]parent=(\d+)/)?.[1]
    const title = str(m['title'])
    if (p && title) folders.push({ parent: p, title })
  }
  return { title: str(mc['title2']) ?? str(mc['title1']) ?? '', folders, items }
}

export interface PlexCollection { key: string; title: string; count: number; thumb?: string; art?: string }

export async function plexCollections(sectionKey: string): Promise<PlexCollection[]> {
  const list = container(await plexGet(`/library/sections/${sectionKey}/collections`))['Metadata']
  if (!Array.isArray(list)) return []
  return (list as Raw[]).flatMap(m => {
    const key = str(m['ratingKey']); const title = str(m['title'])
    if (!key || !title) return []
    return [{
      key, title, count: num(m['childCount']) ?? 0,
      ...(str(m['thumb']) ? { thumb: str(m['thumb']) } : {}),
      ...(str(m['art']) ? { art: str(m['art']) } : {}),
    }]
  })
}

/** What is playing right now, on every Plex client — the kiosk, the TV app, a phone. */
export async function plexSessions(): Promise<PlexItem[]> {
  return metadata(await plexGet('/status/sessions'))
}

/** Who is playing a session: the Plex app, its device, and whether it is paused. */
export interface PlexSessionPlayer {
  /** The player's machineIdentifier — what Plex Companion commands are addressed to. */
  id: string
  title: string
  product?: string
  device?: string
  state: 'playing' | 'paused' | 'buffering'
  /** True when this dashboard is the player (the kiosk's own full-screen player). */
  here: boolean
}
export interface PlexSession { item: PlexItem; player: PlexSessionPlayer; user?: string }

/**
 * The same /status/sessions as plexSessions(), keeping the half that one
 * drops: which app is playing it and whether it is paused. Couch mode needs
 * both — "on the Living Room TV, paused" — and needs to tell the kiosk's own
 * player apart, since the kiosk showing a film is not a second screen.
 */
export async function plexSessionsDetailed(): Promise<PlexSession[]> {
  const list = container(await plexGet('/status/sessions'))['Metadata']
  if (!Array.isArray(list)) return []
  return (list as Raw[]).flatMap(m => {
    const item = toItem(m)
    const p = (m['Player'] ?? {}) as Raw
    const id = str(p['machineIdentifier']) ?? ''
    if (!item) return []
    const st = str(p['state'])
    const user = str(((m['User'] ?? {}) as Raw)['title'])
    return [{
      item,
      player: {
        id,
        title: str(p['title']) ?? str(p['product']) ?? 'Plex',
        ...(str(p['product']) ? { product: str(p['product']) } : {}),
        ...(str(p['device']) ? { device: str(p['device']) } : {}),
        state: st === 'paused' ? 'paused' as const : st === 'buffering' ? 'buffering' as const : 'playing' as const,
        here: id === PLEX_CLIENT_ID || str(p['product']) === 'TouchSphere',
      },
      ...(user ? { user } : {}),
    }]
  })
}

/**
 * Pause, resume or stop another Plex app, through the server's Companion
 * relay (the same route plexPlayOn uses). Not every app accepts it — a smart
 * TV app that only advertises "timeline" ignores it — and the error says so.
 */
export async function plexPlayerCommand(playerId: string, command: 'pause' | 'play' | 'stop' | 'skipNext'): Promise<void> {
  await axios.get(`${PLEX_URL}/player/playback/${command}`, {
    headers: { ...plexHeaders(), 'X-Plex-Target-Client-Identifier': playerId },
    params: { type: 'video', commandID: Date.now() % 100000 },
    timeout: HTTP_TIMEOUT_MS,
  })
}

/** Seasons of a show, or episodes of a season. */
export async function plexChildren(key: string): Promise<PlexItem[]> {
  return metadata(await plexGet(`/library/metadata/${key}/children`))
}

/** Every episode of a show, in order. */
export async function plexLeaves(key: string): Promise<PlexItem[]> {
  return metadata(await plexGet(`/library/metadata/${key}/allLeaves`))
}

/**
 * The episode "play" means for a show or season with none named: where they
 * left off, else the first unwatched, else the first. The same rule Plex's own
 * play button uses, shared by the voice tool and the panel so a spoken "play
 * Severance" and a tap on its poster start the same episode.
 */
export async function nextEpisode(key: string, type: 'show' | 'season'): Promise<PlexItem | null> {
  const leaves = type === 'show' ? await plexLeaves(key) : await plexChildren(key)
  if (!leaves.length) return null
  return leaves.find(e => e.viewOffset) ?? leaves.find(e => !e.viewCount) ?? leaves[0]!
}

// ── Languages ────────────────────────────────────────────────────────────────

export interface LanguageSummary {
  /** Distinct audio languages, most common first: "English (5.1)", "Japanese". */
  audio: string[]
  subtitles: string[]
  /** Episodes (or files) examined. */
  files: number
  /** Per-language counts, so the panel can say "Japanese on 8 of 12 episodes". */
  audioCount: Record<string, number>
  subtitleCount: Record<string, number>
}

export function streamLabel(s: PlexStream): string {
  const lang = s.language ?? (s.languageCode ? s.languageCode.toUpperCase() : '') ?? ''
  const base = lang || (s.streamType === 2 ? 'Unknown audio' : 'Unknown')
  const flags: string[] = []
  if (s.streamType === 3) {
    if (s.forced) flags.push('forced')
    if (s.hearingImpaired) flags.push('SDH')
  }
  return flags.length ? `${base} (${flags.join(', ')})` : base
}

/** Fold the streams of many files into one answer. */
export function summarizeLanguages(items: PlexItem[]): LanguageSummary {
  const audioCount: Record<string, number> = {}
  const subtitleCount: Record<string, number> = {}
  let files = 0
  for (const it of items) {
    for (const m of it.media ?? []) for (const p of m.parts) {
      files++
      const seenA = new Set<string>(); const seenS = new Set<string>()
      for (const s of p.streams) {
        const label = streamLabel(s)
        if (s.streamType === 2 && !seenA.has(label)) { seenA.add(label); audioCount[label] = (audioCount[label] ?? 0) + 1 }
        if (s.streamType === 3 && !seenS.has(label)) { seenS.add(label); subtitleCount[label] = (subtitleCount[label] ?? 0) + 1 }
      }
    }
  }
  const order = (c: Record<string, number>) => Object.entries(c).sort((a, b) => b[1] - a[1]).map(([k]) => k)
  return { audio: order(audioCount), subtitles: order(subtitleCount), files, audioCount, subtitleCount }
}

/**
 * The languages of one library item, whatever its kind. A movie is its own
 * file; a season or show is every episode under it, fetched in batches.
 */
export async function plexLanguages(key: string): Promise<{ item: PlexItem; summary: LanguageSummary; episodes: PlexItem[] } | null> {
  const item = await plexItem(key)
  if (!item) return null
  if (item.type === 'movie' || item.type === 'episode') {
    return { item, summary: summarizeLanguages([item]), episodes: [] }
  }
  const leaves = item.type === 'show' ? await plexLeaves(key) : await plexChildren(key)
  const episodes = await plexItemsByKey(leaves.map(e => e.key))
  return { item, summary: summarizeLanguages(episodes), episodes }
}

// ── Players (other Plex apps on the network) ─────────────────────────────────

export interface PlexPlayer {
  id: string        // machineIdentifier of the client
  name: string
  product?: string
  address?: string
  port?: number
  protocolCapabilities?: string
}

/** Plex apps that have announced themselves to the server (GDM / Companion). */
export async function plexPlayers(): Promise<PlexPlayer[]> {
  const list = container(await plexGet('/clients'))['Server']
  if (!Array.isArray(list)) return []
  return (list as Raw[]).flatMap(s => {
    const id = str(s['machineIdentifier']); const name = str(s['name'])
    if (!id || !name) return []
    const caps = str(s['protocolCapabilities']) ?? ''
    // Only players that accept playback commands — a Plexamp that only
    // advertises "timeline" can't be told to start a film.
    if (!/playback/.test(caps)) return []
    return [{
      id, name,
      ...(str(s['product']) ? { product: str(s['product']) } : {}),
      ...(str(s['address']) ? { address: str(s['address']) } : {}),
      ...(num(s['port']) !== undefined ? { port: num(s['port']) } : {}),
      protocolCapabilities: caps,
    }]
  })
}

/**
 * The address OTHER devices reach this Plex server on — the LAN one, which is
 * not the docker-gateway address this container uses. Plex lists itself under
 * /servers with that address, so it is asked rather than configured.
 */
async function plexAdvertisedAddress(): Promise<{ address: string; port: number; machineIdentifier: string }> {
  const list = container(await plexGet('/servers'))['Server']
  const first = Array.isArray(list) ? (list as Raw[])[0] : undefined
  const fallback = new URL(PLEX_URL)
  return {
    address: str(first?.['address']) ?? fallback.hostname,
    port: num(first?.['port']) ?? Number(fallback.port || 32400),
    machineIdentifier: str(first?.['machineIdentifier']) ?? (await plexIdentity()).machineIdentifier,
  }
}

/** Tell another Plex app to start playing an item (Plex Companion, via the server's proxy). */
export async function plexPlayOn(playerId: string, key: string, offsetMs = 0): Promise<void> {
  const srv = await plexAdvertisedAddress()
  await axios.get(`${PLEX_URL}/player/playback/playMedia`, {
    headers: { ...plexHeaders(), 'X-Plex-Target-Client-Identifier': playerId },
    params: {
      key: `/library/metadata/${key}`,
      containerKey: `/library/metadata/${key}`,
      offset: offsetMs,
      machineIdentifier: srv.machineIdentifier,
      address: srv.address,
      port: srv.port,
      protocol: 'http',
      commandID: Date.now() % 100000,
      type: 'video',
    },
    timeout: HTTP_TIMEOUT_MS,
  })
}

// ── Playback on the kiosk itself ─────────────────────────────────────────────

export interface PlaySession {
  session: string
  key: string
  /** Path under /video/:/transcode/universal/ for the master playlist. */
  startPath: string
}

/**
 * Parameters for Plex's universal transcoder, the same endpoint Plex Web uses.
 * HLS rather than the raw file, because the kiosk is a Chromium on a Pi: an
 * MKV with DTS audio or HEVC video plays nowhere in a browser, and Plex knows
 * how to turn any of its files into something that does. `directStream=1`
 * lets it remux rather than re-encode when the video track is already fine —
 * an H.264 file costs the server an audio transcode and nothing else.
 */
export function transcodeParams(key: string, session: string, opts: { offsetMs?: number; maxHeight?: number; bitrate?: number } = {}): Record<string, string | number> {
  const height = opts.maxHeight ?? 720
  return {
    path: `/library/metadata/${key}`,
    mediaIndex: 0,
    partIndex: 0,
    protocol: 'hls',
    fastSeek: 1,
    directPlay: 0,
    directStream: 1,
    subtitleSize: 100,
    audioBoost: 100,
    videoQuality: 100,
    videoResolution: `${Math.round(height * 16 / 9)}x${height}`,
    maxVideoBitrate: opts.bitrate ?? (height >= 1080 ? 8000 : 4000),
    session,
    offset: Math.max(0, Math.round((opts.offsetMs ?? 0) / 1000)),
    'X-Plex-Session-Identifier': session,
    'X-Plex-Platform': 'Chrome',
    'X-Plex-Client-Profile-Extra':
      // The kiosk's Chromium: H.264 + AAC in an MPEG-TS segment, nothing else.
      'add-transcode-target(type=videoProfile&context=streaming&protocol=hls&container=mpegts&videoCodec=h264&audioCodec=aac&subtitleCodec=&replace=true)',
  }
}

/** Choose the audio/subtitle stream Plex will use for the next play of this file. */
export async function plexSelectStreams(partId: number, audioStreamId?: number, subtitleStreamId?: number | 0): Promise<void> {
  const params: Record<string, number> = { allParts: 1 }
  if (audioStreamId !== undefined) params['audioStreamID'] = audioStreamId
  if (subtitleStreamId !== undefined) params['subtitleStreamID'] = subtitleStreamId
  await axios.put(`${PLEX_URL}/library/parts/${partId}`, null, { headers: plexHeaders(), params, timeout: HTTP_TIMEOUT_MS })
}

/** Stop a transcode session so the server stops burning CPU on a closed window. */
export async function plexStopTranscode(session: string): Promise<void> {
  try {
    await axios.get(`${PLEX_URL}/video/:/transcode/universal/stop`, {
      headers: plexHeaders(), params: { session }, timeout: HTTP_TIMEOUT_MS,
    })
  } catch { /* already gone */ }
}

/** Report where playback is, which is what makes "continue watching" work. */
export async function plexTimeline(key: string, state: 'playing' | 'paused' | 'stopped', timeMs: number, durationMs: number): Promise<void> {
  try {
    await axios.get(`${PLEX_URL}/:/timeline`, {
      headers: plexHeaders(),
      params: {
        ratingKey: key, key: `/library/metadata/${key}`, state,
        time: Math.round(timeMs), duration: Math.round(durationMs),
        'X-Plex-Session-Identifier': PLEX_CLIENT_ID,
      },
      timeout: HTTP_TIMEOUT_MS,
    })
  } catch (err) {
    console.warn('[plex] timeline update failed:', err instanceof Error ? err.message : err)
  }
}

// ── Sonarr / Radarr ──────────────────────────────────────────────────────────

export interface ArrQueueItem {
  /** Torrent hash, lowercased — the join key against qBittorrent. */
  downloadId: string
  /** The *arr's own queue row id — what DELETE /api/v3/queue/{id} takes. */
  queueId: number
  /**
   * What to search FOR. Sonarr searches by episode, Radarr by movie, and an
   * interactive search needs one of these — without it the only offer is
   * "delete and hope the automatic search does better".
   */
  episodeId?: number
  seriesId?: number
  movieId?: number
  title: string          // "Severance · S2E3 · Who Is Alive?" or the film's title
  kind: 'show' | 'movie'
  status?: string
  trackedState?: string
  sizeleft?: number
  size?: number
  /**
   * Why it is where it is, in Sonarr/Radarr's own words: "waiting for a
   * better release", "import failed: file already exists", "no files found
   * eligible for import". The one thing anyone looking at a stuck row wants.
   */
  note?: string
}

/**
 * Sonarr/Radarr keep the explanation in two places: `statusMessages` (a list
 * of {title, messages[]}) and, for an outright failure, `errorMessage`. Both
 * are flattened to one line; a queue row usually has one sentence and never
 * needs more than a couple.
 */
function arrNote(r: Raw): string | undefined {
  const parts: string[] = []
  const sm = r['statusMessages']
  if (Array.isArray(sm)) {
    for (const m of sm as Raw[]) {
      const msgs = Array.isArray(m['messages']) ? (m['messages'] as unknown[]).filter((x): x is string => typeof x === 'string') : []
      for (const t of msgs) if (t && !parts.includes(t)) parts.push(t)
    }
  }
  const err = str(r['errorMessage'])
  if (err && !parts.includes(err)) parts.unshift(err)
  const line = parts.join(' · ').trim()
  return line ? line.slice(0, 240) : undefined
}

async function arrGet<T>(base: string, key: string, path: string, params: Record<string, string | number> = {}): Promise<T> {
  const { data } = await axios.get<T>(`${base}${path}`, {
    headers: { 'X-Api-Key': key, Accept: 'application/json' },
    params, timeout: HTTP_TIMEOUT_MS,
  })
  return data
}

/** What Sonarr and Radarr are each waiting on, keyed by torrent hash. */
export async function arrQueue(): Promise<Map<string, ArrQueueItem>> {
  const out = new Map<string, ArrQueueItem>()
  const jobs: Promise<void>[] = []
  if (sonarrEnabled()) jobs.push((async () => {
    try {
      const data = await arrGet<{ records?: Raw[] }>(SONARR_URL, SONARR_KEY, '/api/v3/queue',
        { pageSize: 200, includeSeries: 'true', includeEpisode: 'true' })
      for (const r of data.records ?? []) {
        const id = str(r['downloadId'])?.toLowerCase(); if (!id) continue
        const series = r['series'] as Raw | undefined; const ep = r['episode'] as Raw | undefined
        const show = str(series?.['title']) ?? str(r['title']) ?? 'Unknown show'
        const se = ep ? ` · S${num(ep['seasonNumber']) ?? '?'}E${num(ep['episodeNumber']) ?? '?'}` : ''
        const epTitle = str(ep?.['title']) ? ` · ${str(ep?.['title'])}` : ''
        out.set(id, {
          downloadId: id, queueId: num(r['id']) ?? 0, title: `${show}${se}${epTitle}`, kind: 'show',
          ...(num(r['episodeId']) !== undefined ? { episodeId: num(r['episodeId']) } : {}),
          ...(num(ep?.['id']) !== undefined ? { episodeId: num(ep?.['id']) } : {}),
          ...(num(r['seriesId']) !== undefined ? { seriesId: num(r['seriesId']) } : {}),
          ...(str(r['status']) ? { status: str(r['status']) } : {}),
          ...(str(r['trackedDownloadState']) ? { trackedState: str(r['trackedDownloadState']) } : {}),
          ...(num(r['sizeleft']) !== undefined ? { sizeleft: num(r['sizeleft']) } : {}),
          ...(num(r['size']) !== undefined ? { size: num(r['size']) } : {}),
          ...(arrNote(r) ? { note: arrNote(r) } : {}),
        })
      }
    } catch (err) { console.warn('[media] sonarr queue:', err instanceof Error ? err.message : err) }
  })())
  if (radarrEnabled()) jobs.push((async () => {
    try {
      const data = await arrGet<{ records?: Raw[] }>(RADARR_URL, RADARR_KEY, '/api/v3/queue',
        { pageSize: 200, includeMovie: 'true' })
      for (const r of data.records ?? []) {
        const id = str(r['downloadId'])?.toLowerCase(); if (!id) continue
        const movie = r['movie'] as Raw | undefined
        const title = str(movie?.['title']) ?? str(r['title']) ?? 'Unknown film'
        const year = num(movie?.['year'])
        out.set(id, {
          downloadId: id, queueId: num(r['id']) ?? 0, title: year ? `${title} (${year})` : title, kind: 'movie',
          ...(num(r['movieId']) ?? num(movie?.['id'])) !== undefined ? { movieId: num(r['movieId']) ?? num(movie?.['id']) } : {},
          ...(str(r['status']) ? { status: str(r['status']) } : {}),
          ...(str(r['trackedDownloadState']) ? { trackedState: str(r['trackedDownloadState']) } : {}),
          ...(num(r['sizeleft']) !== undefined ? { sizeleft: num(r['sizeleft']) } : {}),
          ...(num(r['size']) !== undefined ? { size: num(r['size']) } : {}),
          ...(arrNote(r) ? { note: arrNote(r) } : {}),
        })
      }
    } catch (err) { console.warn('[media] radarr queue:', err instanceof Error ? err.message : err) }
  })())
  await Promise.all(jobs)
  return out
}

// ── qBittorrent ──────────────────────────────────────────────────────────────

export interface Torrent {
  hash: string
  name: string
  /** Sonarr/Radarr's explanation of the row's state, when it has one. */
  note?: string
  /**
   * The verdict, attached by the route rather than by the client here — see
   * server/src/downloads.ts. Optional because the list builder does not know
   * about it; everything that reads a Torrent may or may not find one.
   */
  advice?: { level: string; headline: string; detail: string; actions: string[]; evidence: string[] }
  /** What the *arr stack says this is, when it knows: "Severance · S2E3". */
  label?: string
  kind?: 'show' | 'movie'
  state: string           // qBittorrent's own: downloading, stalledDL, uploading, pausedDL, …
  /** Plain-English state for the screen and the voice: "downloading", "seeding", "paused", "stalled", "queued", "checking", "error". */
  phase: 'downloading' | 'seeding' | 'paused' | 'stalled' | 'queued' | 'checking' | 'done' | 'error'
  progress: number        // 0–1
  size: number            // bytes
  downloaded: number
  dlspeed: number         // bytes/s
  upspeed: number
  eta: number             // seconds; 8640000 = ∞ in qBittorrent
  /** Seeders and leechers CONNECTED to right now. */
  seeds: number
  peers: number
  /**
   * Seeders and leechers the tracker says EXIST in the swarm. The difference
   * between these and the connected pair is the whole diagnosis: 40 seeders
   * in the swarm and 0 connected is a connection problem, while 0 in the
   * swarm is a dead torrent, and the two want opposite advice.
   */
  swarmSeeds: number
  swarmPeers: number
  ratio: number
  addedOn: number         // unix seconds
  category?: string
}

let qbitCookie: string | null = null

// A failed login is remembered for a while rather than retried on every poll:
// qBittorrent bans the caller's IP after a handful of bad attempts (an hour by
// default), and the status probe alone would burn through that in minutes —
// which is exactly what a wrong MEDIA_QBIT_PASS did the first time it shipped.
const LOGIN_BACKOFF_MS = 10 * 60_000
let qbitLoginFailedAt = 0
let qbitLoginError = ''

async function qbitLogin(): Promise<void> {
  if (qbitLoginFailedAt && Date.now() - qbitLoginFailedAt < LOGIN_BACKOFF_MS) {
    throw new Error(`${qbitLoginError} — not retrying for a few minutes`)
  }
  const body = new URLSearchParams({ username: QBIT_USER, password: QBIT_PASS })
  const res = await axios.post<string>(`${QBIT_URL}/api/v2/auth/login`, body.toString(), {
    headers: { 'content-type': 'application/x-www-form-urlencoded', Referer: QBIT_URL, Origin: QBIT_URL },
    timeout: HTTP_TIMEOUT_MS,
    validateStatus: () => true,
  })
  // Two generations of qBittorrent answer this differently and both are in the
  // wild: 4.x replies `200 "Ok."` (and `200 "Fails."` for a wrong password),
  // 5.1+ replies `204 No Content` with the cookie and nothing else. The cookie
  // moved too — `SID` became `QBT_SID_<port>` — so it is matched by shape
  // rather than by name. The first version of this check accepted only the
  // old pair, which read a *successful* login on a current build as
  // "login failed (204)" and fell back to the *arr queue for good.
  const reply = String(res.data ?? '').trim()
  const ok = (res.status === 200 && /^Ok\.?$/i.test(reply)) || res.status === 204
  if (!ok) {
    qbitLoginFailedAt = Date.now()
    qbitLoginError = res.status === 403
      ? 'qBittorrent refused the login (banned IP or wrong password)'
      : `qBittorrent login failed (${res.status === 200 || res.status === 401 ? 'wrong password' : res.status})`
    throw new Error(qbitLoginError)
  }
  qbitLoginFailedAt = 0
  const cookie = (res.headers['set-cookie'] ?? [])
    .map((c: string) => c.split(';')[0])
    .find((c: string) => /^(QBT_)?SID(_\d+)?=/.test(c))
  if (!cookie) throw new Error('qBittorrent login returned no session cookie')
  qbitCookie = cookie
}

async function qbitFetch<T>(path: string, params: Record<string, string | number> = {}, method: 'get' | 'post' = 'get'): Promise<T> {
  const attempt = async (): Promise<{ status: number; data: T }> => {
    if (!qbitCookie) await qbitLogin()
    const cfg: AxiosRequestConfig = {
      headers: { Cookie: qbitCookie ?? '', Referer: QBIT_URL, ...(method === 'post' ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) },
      timeout: HTTP_TIMEOUT_MS,
      validateStatus: () => true,
    }
    const res = method === 'get'
      ? await axios.get<T>(`${QBIT_URL}${path}`, { ...cfg, params })
      : await axios.post<T>(`${QBIT_URL}${path}`, new URLSearchParams(params as Record<string, string>).toString(), cfg)
    return { status: res.status, data: res.data }
  }
  let r = await attempt()
  if (r.status === 403) {           // session expired (qBittorrent restarts with gluetun) — log in once more
    qbitCookie = null
    r = await attempt()
  }
  if (r.status !== 200) throw new Error(`qBittorrent ${path} → ${r.status}`)
  return r.data
}

function phaseOf(state: string, progress: number): Torrent['phase'] {
  if (/error|missingFiles/.test(state)) return 'error'
  if (/^(pausedDL|stoppedDL)$/.test(state)) return 'paused'
  if (/^(pausedUP|stoppedUP)$/.test(state)) return 'done'
  if (/checking|allocating|moving/.test(state)) return 'checking'
  if (/queued/.test(state)) return 'queued'
  if (/stalledDL/.test(state)) return 'stalled'
  if (/^(uploading|stalledUP|forcedUP)$/.test(state)) return 'seeding'
  if (progress >= 1) return 'done'
  return 'downloading'
}

/** Every torrent qBittorrent knows about, newest first, with the *arr label joined in. */
export async function torrents(): Promise<Torrent[]> {
  const [raw, labels] = await Promise.all([
    qbitFetch<Raw[]>('/api/v2/torrents/info', { sort: 'added_on', reverse: 'true' }),
    arrQueue(),
  ])
  return raw.flatMap(t => {
    const hash = str(t['hash'])?.toLowerCase(); const name = str(t['name'])
    if (!hash || !name) return []
    const state = str(t['state']) ?? 'unknown'
    const progress = num(t['progress']) ?? 0
    const label = labels.get(hash)
    return [{
      hash, name, state, progress,
      phase: phaseOf(state, progress),
      ...(label ? { label: label.title, kind: label.kind } : {}),
      ...(label?.note ? { note: label.note } : {}),
      size: num(t['size']) ?? 0,
      downloaded: num(t['downloaded']) ?? num(t['completed']) ?? 0,
      dlspeed: num(t['dlspeed']) ?? 0,
      upspeed: num(t['upspeed']) ?? 0,
      eta: num(t['eta']) ?? 8640000,
      seeds: num(t['num_seeds']) ?? 0,
      peers: num(t['num_leechs']) ?? 0,
      swarmSeeds: num(t['num_complete']) ?? 0,
      swarmPeers: num(t['num_incomplete']) ?? 0,
      ratio: num(t['ratio']) ?? 0,
      addedOn: num(t['added_on']) ?? 0,
      ...(str(t['category']) ? { category: str(t['category']) } : {}),
    }]
  })
}

/** One tracker's opinion of this torrent. `msg` is where the real answer lives. */
export interface TorrentTracker {
  url: string
  /** qBittorrent's codes: 0 disabled, 1 not contacted, 2 working, 3 updating, 4 not working. */
  status: number
  msg?: string
  peers: number
  seeds: number
}

/** The per-torrent detail qBittorrent keeps but does not put in the list. */
export interface TorrentProps {
  savePath?: string
  seeds: number
  seedsTotal: number
  peers: number
  peersTotal: number
  connections: number
  uploaded: number
  wasted: number
  timeElapsedSec: number
  seedingTimeSec: number
  lastSeenComplete: number
  piecesHave: number
  piecesNum: number
  reannounceInSec: number
}

/** What every torrent shares: the connection, the limits, the disk. */
export interface StackHealth {
  connection: 'connected' | 'firewalled' | 'disconnected' | 'unknown'
  dhtNodes: number
  altSpeed: boolean
  /** The alternative limits, in kB/s. 0 means unlimited even when they are on. */
  altDownKB: number
  altUpKB: number
  /** How many torrents can talk to how many peers at once. 0 = unlimited. */
  maxConnections: number
  maxActiveDownloads: number
  queueing: boolean
  /** Free space on the mount the downloads actually land on. */
  freeSpaceGB: number | null
  /** Free space on the *arr's root filesystem — a different disk, and a different problem. */
  systemFreeGB: number | null
  downloadPath: string | null
}

/** Trackers for one torrent, including qBittorrent's DHT/PeX/LSD pseudo-rows. */
export async function torrentTrackers(hash: string): Promise<TorrentTracker[]> {
  const raw = await qbitFetch<Raw[]>('/api/v2/torrents/trackers', { hash })
  if (!Array.isArray(raw)) return []
  return raw.flatMap(t => {
    const url = str(t['url'])
    if (!url) return []
    return [{
      url,
      status: num(t['status']) ?? 0,
      ...(str(t['msg']) ? { msg: str(t['msg']) } : {}),
      peers: num(t['num_peers']) ?? 0,
      seeds: num(t['num_seeds']) ?? 0,
    }]
  })
}

export async function torrentProperties(hash: string): Promise<TorrentProps | null> {
  const p = await qbitFetch<Raw>('/api/v2/torrents/properties', { hash })
  if (!p || typeof p !== 'object') return null
  return {
    ...(str(p['save_path']) ? { savePath: str(p['save_path']) } : {}),
    seeds: num(p['seeds']) ?? 0,
    seedsTotal: num(p['seeds_total']) ?? 0,
    peers: num(p['peers']) ?? 0,
    peersTotal: num(p['peers_total']) ?? 0,
    connections: num(p['nb_connections']) ?? 0,
    uploaded: num(p['total_uploaded']) ?? 0,
    wasted: num(p['total_wasted']) ?? 0,
    timeElapsedSec: num(p['time_elapsed']) ?? 0,
    seedingTimeSec: num(p['seeding_time']) ?? 0,
    lastSeenComplete: num(p['last_seen']) ?? 0,
    piecesHave: num(p['pieces_have']) ?? 0,
    piecesNum: num(p['pieces_num']) ?? 0,
    reannounceInSec: num(p['reannounce']) ?? 0,
  }
}

/**
 * The stack-wide facts: whether peers can reach this box (behind a VPN the
 * usual answer is "firewalled"), whether the slow speed limits are on, how
 * many downloads qBittorrent will run at once, and how much disk is left.
 * Every part is optional — a missing one reports as unknown rather than
 * failing the whole call, since this only ever decorates a list.
 */
export async function stackDownloadHealth(): Promise<StackHealth> {
  const out: StackHealth = {
    connection: 'unknown', dhtNodes: 0, altSpeed: false, altDownKB: 0, altUpKB: 0, maxConnections: 0,
    maxActiveDownloads: 0, queueing: false, freeSpaceGB: null, systemFreeGB: null, downloadPath: null,
  }
  await Promise.all([
    (async () => {
      try {
        const t = await qbitFetch<Raw>('/api/v2/transfer/info')
        const c = str(t['connection_status']) ?? ''
        out.connection = c === 'connected' || c === 'firewalled' || c === 'disconnected' ? c : 'unknown'
        out.dhtNodes = num(t['dht_nodes']) ?? 0
      } catch { /* leave unknown */ }
    })(),
    (async () => {
      try { out.altSpeed = String(await qbitFetch<unknown>('/api/v2/transfer/speedLimitsMode')).trim() === '1' } catch { /* no */ }
    })(),
    (async () => {
      try {
        const p = await qbitFetch<Raw>('/api/v2/app/preferences')
        out.maxActiveDownloads = num(p['max_active_downloads']) ?? 0
        out.queueing = p['queueing_enabled'] === true
        out.downloadPath = str(p['save_path']) ?? null
        // qBittorrent keeps these in bytes/s; 0 or -1 both mean unlimited.
        const kb = (v: unknown) => { const n = num(v) ?? 0; return n > 0 ? Math.round(n / 1024) : 0 }
        out.altDownKB = kb(p['alt_dl_limit'])
        out.altUpKB = kb(p['alt_up_limit'])
        out.maxConnections = num(p['max_connec']) ?? 0
      } catch { /* no */ }
    })(),
    (async () => {
      // Disk space comes from whichever *arr is configured; both report the
      // same mounts, and neither needs qBittorrent to be reachable.
      const base = sonarrEnabled() ? SONARR_URL : radarrEnabled() ? RADARR_URL : ''
      const key = sonarrEnabled() ? SONARR_KEY : radarrEnabled() ? RADARR_KEY : ''
      if (!base) return
      try {
        const disks = await arrGet<Raw[]>(base, key, '/api/v3/diskspace')
        if (!Array.isArray(disks) || !disks.length) return
        // Which mount matters depends on the question. Reporting the FULLEST
        // one was wrong and said so out loud: a 98 GB root filesystem at 8 GB
        // free was announced as "8 GB left on the download disk" while the
        // download volume had 237 GB. So the download figure comes from the
        // mount the downloads land on, and the system disk is reported
        // separately — it is a real problem, just a different one.
        const gbOf = (d: Raw) => { const f = num(d['freeSpace']); return f === undefined ? null : f / 1e9 }
        const dl = disks.find(d => str(d['path']) === '/downloads')
          ?? disks.find(d => { const p = str(d['path']) ?? ''; return p !== '/' && /down|torrent|media|data/i.test(p) })
        const root = disks.find(d => str(d['path']) === '/')
        // Falling back to the fullest is still better than nothing when no
        // path looks like a download folder.
        out.freeSpaceGB = dl ? gbOf(dl) : disks.reduce<number | null>((w, d) => {
          const gb = gbOf(d); return gb === null ? w : w === null || gb < w ? gb : w
        }, null)
        out.systemFreeGB = root ? gbOf(root) : null
      } catch { /* no */ }
    })(),
  ])
  return out
}

/**
 * Every mount Sonarr (else Radarr) can see, with its free and total space.
 * The morning check-up reads the whole list: the download mount is only one
 * of them, and the library drive filling up is the one that bit before.
 */
export async function arrDiskSpace(): Promise<{ path: string; label: string; freeBytes: number; totalBytes: number }[]> {
  const base = sonarrEnabled() ? SONARR_URL : radarrEnabled() ? RADARR_URL : ''
  const key = sonarrEnabled() ? SONARR_KEY : radarrEnabled() ? RADARR_KEY : ''
  if (!base) return []
  const disks = await arrGet<Raw[]>(base, key, '/api/v3/diskspace')
  if (!Array.isArray(disks)) return []
  return disks.flatMap(d => {
    const free = num(d['freeSpace']); const total = num(d['totalSpace'])
    if (free === undefined || !total) return []
    return [{ path: str(d['path']) ?? '', label: str(d['label']) ?? '', freeBytes: free, totalBytes: total }]
  })
}

/** Ask the trackers again now, verify the data, or jump the queue. */
export async function torrentCommand(hash: string, action: 'recheck' | 'reannounce' | 'force-start' | 'top'): Promise<void> {
  if (action === 'recheck')    { await qbitFetch('/api/v2/torrents/recheck', { hashes: hash }, 'post'); return }
  if (action === 'reannounce') { await qbitFetch('/api/v2/torrents/reannounce', { hashes: hash }, 'post'); return }
  if (action === 'top')        { await qbitFetch('/api/v2/torrents/topPrio', { hashes: hash }, 'post'); return }
  // Force-start also needs the torrent started, or it sits there forced and stopped.
  await qbitFetch('/api/v2/torrents/setForceStart', { hashes: hash, value: 'true' }, 'post')
  try { await torrentControl(hash, 'resume') } catch { /* already running */ }
}

/** Remove a torrent from qBittorrent, optionally deleting what it downloaded. */
export async function torrentRemove(hash: string, deleteFiles: boolean): Promise<void> {
  await qbitFetch('/api/v2/torrents/delete', { hashes: hash, deleteFiles: deleteFiles ? 'true' : 'false' }, 'post')
}

// ── The *arr side of removing something ──────────────────────────────────────

function arrFor(kind: 'show' | 'movie'): { base: string; key: string; name: string } | null {
  if (kind === 'show') return sonarrEnabled() ? { base: SONARR_URL, key: SONARR_KEY, name: 'Sonarr' } : null
  return radarrEnabled() ? { base: RADARR_URL, key: RADARR_KEY, name: 'Radarr' } : null
}

async function arrSend(base: string, key: string, path: string, method: 'delete' | 'post', params: Record<string, string | number> = {}, body?: unknown): Promise<void> {
  await axios.request({
    url: `${base}${path}`,
    method,
    headers: { 'X-Api-Key': key, Accept: 'application/json' },
    params,
    ...(body !== undefined ? { data: body } : {}),
    timeout: HTTP_TIMEOUT_MS,
  })
}

/**
 * Take one row out of Sonarr/Radarr's queue.
 *
 * `blocklist` is the interesting half: it records the release as bad so the
 * *arr never grabs that same file again, which is the difference between
 * "delete it" and "delete it and stop it coming back". `search` then asks for
 * a replacement — the two together are what the panel calls "Find another".
 * `removeFromClient` is left to the caller, because the panel deletes from
 * qBittorrent itself (and decides about the files there).
 */
export async function arrQueueRemove(
  item: ArrQueueItem,
  opts: { blocklist: boolean; search: boolean; removeFromClient: boolean },
): Promise<string | null> {
  const arr = arrFor(item.kind)
  if (!arr || !item.queueId) return null
  await arrSend(arr.base, arr.key, `/api/v3/queue/${item.queueId}`, 'delete', {
    removeFromClient: opts.removeFromClient ? 'true' : 'false',
    blocklist: opts.blocklist ? 'true' : 'false',
    // The *arr's own flag is the negative: skipping redownload means NOT
    // searching for a replacement.
    skipRedownload: opts.search ? 'false' : 'true',
  })
  return arr.name
}

/**
 * Make Sonarr/Radarr look at its queue again and import anything ready.
 * The one useful answer to "it downloaded but never appeared".
 */
export async function arrRefreshImports(kind?: 'show' | 'movie'): Promise<string[]> {
  const done: string[] = []
  for (const k of (kind ? [kind] : ['show', 'movie'] as const)) {
    const arr = arrFor(k)
    if (!arr) continue
    try {
      await arrSend(arr.base, arr.key, '/api/v3/command', 'post', {}, { name: 'RefreshMonitoredDownloads' })
      done.push(arr.name)
    } catch (err) { console.warn(`[media] ${arr.name} refresh failed:`, err instanceof Error ? err.message : err) }
  }
  return done
}

/**
 * One candidate release from an indexer, as Sonarr and Radarr's interactive
 * search returns them. `rejections` is the interesting field: it is why the
 * *arr would not have taken this automatically — "below quality cutoff",
 * "already imported" — and it is exactly what someone doing a manual search
 * needs to see before overriding it.
 */
export interface ArrRelease {
  guid: string
  indexerId: number
  indexer: string
  title: string
  size: number
  seeders: number | null
  leechers: number | null
  ageHours: number
  quality: string
  languages: string[]
  protocol: string
  /** True when the *arr would accept this release as-is. */
  approved: boolean
  rejections: string[]
  publishDate: string
}

function toRelease(r: Raw): ArrRelease | null {
  const guid = str(r['guid'])
  const title = str(r['title'])
  if (!guid || !title) return null
  const q = r['quality'] as Raw | undefined
  const qq = q?.['quality'] as Raw | undefined
  const langs = Array.isArray(r['languages']) ? (r['languages'] as Raw[]).flatMap(l => (str(l['name']) ? [str(l['name'])!] : [])) : []
  const rejections = Array.isArray(r['rejections'])
    ? (r['rejections'] as unknown[]).map(x => (typeof x === 'string' ? x : str((x as Raw)?.['reason']) ?? '')).filter(Boolean)
    : []
  return {
    guid,
    indexerId: num(r['indexerId']) ?? 0,
    indexer: str(r['indexer']) ?? 'unknown',
    title,
    size: num(r['size']) ?? 0,
    seeders: num(r['seeders']) ?? null,
    leechers: num(r['leechers']) ?? null,
    ageHours: num(r['ageHours']) ?? (num(r['age']) ?? 0) * 24,
    quality: str(qq?.['name']) ?? '',
    languages: langs,
    protocol: str(r['protocol']) ?? '',
    approved: r['rejected'] !== true && rejections.length === 0,
    rejections,
    publishDate: str(r['publishDate']) ?? '',
  }
}

/**
 * Ask the indexers what they have, without grabbing anything — Sonarr and
 * Radarr call this an interactive search. Slow by nature (every indexer is
 * queried live), so the caller gives it room.
 */
export async function arrReleases(kind: 'show' | 'movie', ids: { episodeId?: number; seriesId?: number; seasonNumber?: number; movieId?: number }): Promise<ArrRelease[]> {
  const arr = arrFor(kind)
  if (!arr) return []
  const params: Record<string, string | number> = {}
  if (kind === 'show') {
    if (ids.episodeId) params['episodeId'] = ids.episodeId
    else if (ids.seriesId) { params['seriesId'] = ids.seriesId; params['seasonNumber'] = ids.seasonNumber ?? 1 }
    else return []
  } else {
    if (!ids.movieId) return []
    params['movieId'] = ids.movieId
  }
  const { data } = await axios.get<Raw[]>(`${arr.base}/api/v3/release`, {
    headers: { 'X-Api-Key': arr.key, Accept: 'application/json' },
    params,
    // Every indexer is queried live; 30 s is not enough for a slow one.
    timeout: 120_000,
  })
  if (!Array.isArray(data)) return []
  return data.flatMap(r => { const x = toRelease(r); return x ? [x] : [] })
}

/**
 * Grab one release by hand, overriding whatever the *arr would have chosen.
 * Posting `{guid, indexerId}` is the documented minimum and is what the *arr's
 * own UI sends.
 */
export async function arrGrab(kind: 'show' | 'movie', guid: string, indexerId: number): Promise<string> {
  const arr = arrFor(kind)
  if (!arr) throw new Error(`${kind === 'show' ? 'Sonarr' : 'Radarr'} is not configured`)
  await arrSend(arr.base, arr.key, '/api/v3/release', 'post', {}, { guid, indexerId })
  return arr.name
}

// ── What is missing ──────────────────────────────────────────────────────────
//
// The queue answers "what is coming". This answers the question underneath it:
// what do I want that I do not have. Sonarr already knows — every series it
// monitors carries a count of episodes against episodes-with-files — but that
// figure lives on a page nobody opens, and the gap it describes is the reason
// most of the queue exists.

export interface MissingSeason {
  season: number
  monitored: boolean
  episodes: number
  onDisk: number
  missing: number
}

export interface MissingSeries {
  id: number
  title: string
  year: number
  monitored: boolean
  status: string
  /** Episodes that have aired and are monitored, and how many are on disk. */
  episodes: number
  onDisk: number
  missing: number
  sizeOnDisk: number
  seasons: MissingSeason[]
  network: string
}

export interface MissingEpisode {
  id: number
  season: number
  episode: number
  title: string
  airDate: string
  hasFile: boolean
  monitored: boolean
  /** True once it has aired; an unaired episode is not "missing". */
  aired: boolean
  size: number
  quality: string
}

/**
 * Every monitored series with at least one gap, worst first.
 *
 * Counts come from Sonarr's own per-season statistics rather than being
 * derived from the episode list, which would be a call per series. "Missing"
 * means monitored, aired, and no file — an unaired episode is not missing and
 * counting it would put every ongoing show permanently in the list.
 */
export async function arrMissingSeries(): Promise<MissingSeries[]> {
  if (!sonarrEnabled()) return []
  const list = await arrGet<Raw[]>(SONARR_URL, SONARR_KEY, '/api/v3/series')
  if (!Array.isArray(list)) return []
  const out: MissingSeries[] = []
  for (const s of list) {
    const stats = (s['statistics'] as Raw | undefined) ?? {}
    const seasonsRaw = Array.isArray(s['seasons']) ? (s['seasons'] as Raw[]) : []
    const seasons: MissingSeason[] = seasonsRaw.flatMap(sn => {
      const n = num(sn['seasonNumber'])
      if (n === undefined) return []
      const st = (sn['statistics'] as Raw | undefined) ?? {}
      const eps = num(st['episodeCount']) ?? 0          // aired + monitored
      const files = num(st['episodeFileCount']) ?? 0
      return [{
        season: n,
        monitored: sn['monitored'] === true,
        episodes: eps,
        onDisk: files,
        missing: Math.max(0, eps - files),
      }]
    }).sort((a, b) => a.season - b.season)

    const episodes = num(stats['episodeCount']) ?? 0
    const onDisk = num(stats['episodeFileCount']) ?? 0
    const missing = Math.max(0, episodes - onDisk)
    if (missing === 0) continue
    out.push({
      id: num(s['id']) ?? 0,
      title: str(s['title']) ?? '',
      year: num(s['year']) ?? 0,
      monitored: s['monitored'] === true,
      status: str(s['status']) ?? '',
      episodes, onDisk, missing,
      sizeOnDisk: num(stats['sizeOnDisk']) ?? 0,
      seasons,
      network: str(s['network']) ?? '',
    })
  }
  return out.sort((a, b) => b.missing - a.missing || a.title.localeCompare(b.title))
}

/** Every episode of one series, so a season can be shown file by file. */
export async function arrSeriesEpisodes(seriesId: number): Promise<{ title: string; episodes: MissingEpisode[] }> {
  if (!sonarrEnabled()) return { title: '', episodes: [] }
  const [series, eps] = await Promise.all([
    arrGet<Raw>(SONARR_URL, SONARR_KEY, `/api/v3/series/${seriesId}`),
    arrGet<Raw[]>(SONARR_URL, SONARR_KEY, '/api/v3/episode', { seriesId }),
  ])
  const now = Date.now()
  const episodes: MissingEpisode[] = (Array.isArray(eps) ? eps : []).flatMap(e => {
    const id = num(e['id'])
    const season = num(e['seasonNumber'])
    const episode = num(e['episodeNumber'])
    if (id === undefined || season === undefined || episode === undefined) return []
    const air = str(e['airDateUtc']) ?? str(e['airDate']) ?? ''
    const file = (e['episodeFile'] as Raw | undefined) ?? {}
    const q = ((file['quality'] as Raw | undefined)?.['quality'] as Raw | undefined) ?? {}
    return [{
      id, season, episode,
      title: str(e['title']) ?? '',
      airDate: air,
      hasFile: e['hasFile'] === true,
      monitored: e['monitored'] === true,
      aired: air ? new Date(air).getTime() <= now : false,
      size: num(file['size']) ?? 0,
      quality: str(q['name']) ?? '',
    }]
  }).sort((a, b) => a.season - b.season || a.episode - b.episode)
  return { title: str(series?.['title']) ?? '', episodes }
}

export interface MissingMovie {
  id: number
  title: string
  year: number
  monitored: boolean
  /** True once it has been released; an unreleased film is not missing. */
  available: boolean
  status: string
}

export async function arrMissingMovies(): Promise<MissingMovie[]> {
  if (!radarrEnabled()) return []
  const list = await arrGet<Raw[]>(RADARR_URL, RADARR_KEY, '/api/v3/movie')
  if (!Array.isArray(list)) return []
  return list.flatMap(m => {
    if (m['hasFile'] === true || m['monitored'] !== true) return []
    const status = str(m['status']) ?? ''
    return [{
      id: num(m['id']) ?? 0,
      title: str(m['title']) ?? '',
      year: num(m['year']) ?? 0,
      monitored: true,
      available: status === 'released' || status === 'inCinemas',
      status,
    }]
  }).sort((a, b) => Number(b.available) - Number(a.available) || a.title.localeCompare(b.title))
}

/** Search a whole season, or one episode, on demand. */
export async function arrSeasonSearch(seriesId: number, season: number): Promise<string> {
  const arr = arrFor('show')
  if (!arr) throw new Error('Sonarr is not configured')
  await arrSend(arr.base, arr.key, '/api/v3/command', 'post', {}, { name: 'SeasonSearch', seriesId, seasonNumber: season })
  return arr.name
}

export async function arrMovieSearch(movieId: number): Promise<string> {
  const arr = arrFor('movie')
  if (!arr) throw new Error('Radarr is not configured')
  await arrSend(arr.base, arr.key, '/api/v3/command', 'post', {}, { name: 'MoviesSearch', movieIds: [movieId] })
  return arr.name
}

/** The *arr's own cached poster, so the browser never needs the API key. */
export async function arrPoster(kind: 'show' | 'movie', id: number): Promise<{ data: Buffer; type: string } | null> {
  const arr = arrFor(kind)
  if (!arr) return null
  try {
    const res = await axios.get<ArrayBuffer>(`${arr.base}/api/v3/mediacover/${id}/poster-250.jpg`, {
      headers: { 'X-Api-Key': arr.key },
      responseType: 'arraybuffer',
      timeout: HTTP_TIMEOUT_MS,
    })
    return { data: Buffer.from(res.data), type: String(res.headers['content-type'] ?? 'image/jpeg') }
  } catch { return null }
}

/** The ordinary automatic search: the *arr picks the release itself. */
export async function arrAutoSearch(kind: 'show' | 'movie', ids: { episodeId?: number; seriesId?: number; movieId?: number }): Promise<string> {
  const arr = arrFor(kind)
  if (!arr) throw new Error(`${kind === 'show' ? 'Sonarr' : 'Radarr'} is not configured`)
  const body = kind === 'show'
    ? (ids.episodeId ? { name: 'EpisodeSearch', episodeIds: [ids.episodeId] } : { name: 'SeriesSearch', seriesId: ids.seriesId })
    : { name: 'MoviesSearch', movieIds: [ids.movieId] }
  await arrSend(arr.base, arr.key, '/api/v3/command', 'post', {}, body)
  return arr.name
}

export interface TransferInfo { dlspeed: number; upspeed: number; connected: boolean }

export async function transferInfo(): Promise<TransferInfo> {
  const t = await qbitFetch<Raw>('/api/v2/transfer/info')
  return {
    dlspeed: num(t['dl_info_speed']) ?? 0,
    upspeed: num(t['up_info_speed']) ?? 0,
    connected: str(t['connection_status']) === 'connected',
  }
}

/**
 * Pause / resume are the only two controls offered. Deleting a torrent by
 * voice or by a mis-tap on a 7" screen throws away hours of download, and the
 * *arr stack would only re-grab it — so it stays in qBittorrent's own UI.
 */
export async function torrentControl(hash: string, action: 'pause' | 'resume'): Promise<void> {
  // qBittorrent 5 renamed pause/resume to stop/start; try the new name first
  // and fall back, since either may be what is installed.
  const paths = action === 'pause' ? ['/api/v2/torrents/stop', '/api/v2/torrents/pause'] : ['/api/v2/torrents/start', '/api/v2/torrents/resume']
  let lastErr: unknown
  for (const p of paths) {
    try { await qbitFetch(p, { hashes: hash }, 'post'); return } catch (err) { lastErr = err }
  }
  throw lastErr instanceof Error ? lastErr : new Error('qBittorrent refused the command')
}

// ── Seerr (requests) ─────────────────────────────────────────────────────────

/** Seerr's own media status codes. */
export type SeerrStatus = 'unknown' | 'pending' | 'processing' | 'partial' | 'available'
const SEERR_STATUS: Record<number, SeerrStatus> = { 1: 'unknown', 2: 'pending', 3: 'processing', 4: 'partial', 5: 'available' }

export interface SeerrResult {
  tmdbId: number
  mediaType: 'movie' | 'tv'
  title: string
  year?: number
  overview?: string
  /** TMDB poster path, e.g. /abc.jpg — the route proxies it. */
  poster?: string
  /** Where the library stands on it: unknown = not requested, available = on Plex. */
  status: SeerrStatus
}

export interface SeerrRequest {
  id: number
  mediaType: 'movie' | 'tv'
  tmdbId: number
  title: string
  year?: number
  poster?: string
  /** Request state: pending approval / approved / declined. */
  requestStatus: 'pending' | 'approved' | 'declined'
  /** Media state: where the download stands. */
  status: SeerrStatus
  createdAt: string
  seasons?: number[]
}

async function seerrGet<T>(path: string, params: Record<string, string | number> = {}): Promise<T> {
  const { data } = await axios.get<T>(`${SEERR_URL}/api/v1${path}`, {
    headers: { 'X-Api-Key': SEERR_KEY, Accept: 'application/json' },
    params, timeout: HTTP_TIMEOUT_MS,
  })
  return data
}

function toSeerrResult(r: Raw): SeerrResult | null {
  const mediaType = str(r['mediaType'])
  const id = num(r['id'])
  if (!id || (mediaType !== 'movie' && mediaType !== 'tv')) return null
  const title = str(r['title']) ?? str(r['name'])
  if (!title) return null
  const date = str(r['releaseDate']) ?? str(r['firstAirDate'])
  const year = date ? Number(date.slice(0, 4)) : NaN
  const info = r['mediaInfo'] as Raw | undefined
  return {
    tmdbId: id, mediaType, title,
    ...(Number.isFinite(year) ? { year } : {}),
    ...(str(r['overview']) ? { overview: str(r['overview']) } : {}),
    ...(str(r['posterPath']) ? { poster: str(r['posterPath']) } : {}),
    status: SEERR_STATUS[num(info?.['status']) ?? 1] ?? 'unknown',
  }
}

/** Search TMDB through Seerr, which annotates each hit with whether it is already in the library. */
export async function seerrSearch(query: string, limit = 10): Promise<SeerrResult[]> {
  const data = await seerrGet<{ results?: Raw[] }>('/search', { query, page: 1, language: 'en' })
  return (data.results ?? []).map(toSeerrResult).filter((x): x is SeerrResult => !!x)
    .filter(r => r.mediaType === 'movie' || r.mediaType === 'tv')
    .slice(0, limit)
}

/** What is popular this week on TMDB, through Seerr, each with its library status. */
export async function seerrTrending(limit = 20): Promise<SeerrResult[]> {
  const data = await seerrGet<{ results?: Raw[] }>('/discover/trending', { page: 1, language: 'en' })
  return (data.results ?? []).map(toSeerrResult).filter((x): x is SeerrResult => !!x).slice(0, limit)
}

/** Ask for a film, or every season of a show. */
export async function seerrRequest(mediaType: 'movie' | 'tv', tmdbId: number, seasons?: number[]): Promise<SeerrRequest> {
  const body: Raw = { mediaType, mediaId: tmdbId }
  if (mediaType === 'tv') body['seasons'] = seasons && seasons.length ? seasons : 'all'
  const { data } = await axios.post<Raw>(`${SEERR_URL}/api/v1/request`, body, {
    headers: { 'X-Api-Key': SEERR_KEY, Accept: 'application/json' },
    timeout: HTTP_TIMEOUT_MS,
  })
  const req = await toSeerrRequest(data)
  if (!req) throw new Error('Seerr accepted the request but returned nothing usable')
  return req
}

const REQ_STATUS: Record<number, SeerrRequest['requestStatus']> = { 1: 'pending', 2: 'approved', 3: 'declined' }

async function toSeerrRequest(r: Raw, titles?: Map<string, { title: string; year?: number; poster?: string }>): Promise<SeerrRequest | null> {
  const id = num(r['id']); const media = r['media'] as Raw | undefined
  const mediaType = str(media?.['mediaType']) ?? str(r['type'])
  const tmdbId = num(media?.['tmdbId'])
  if (!id || !tmdbId || (mediaType !== 'movie' && mediaType !== 'tv')) return null
  const cacheKey = `${mediaType}:${tmdbId}`
  let t = titles?.get(cacheKey)
  if (!t) {
    // A request carries ids only; the title lives on TMDB, which Seerr proxies.
    try {
      const d = await seerrGet<Raw>(`/${mediaType}/${tmdbId}`)
      const title = str(d['title']) ?? str(d['name']) ?? `#${tmdbId}`
      const date = str(d['releaseDate']) ?? str(d['firstAirDate'])
      const year = date ? Number(date.slice(0, 4)) : NaN
      t = { title, ...(Number.isFinite(year) ? { year } : {}), ...(str(d['posterPath']) ? { poster: str(d['posterPath']) } : {}) }
    } catch { t = { title: `#${tmdbId}` } }
    titles?.set(cacheKey, t)
  }
  const seasons = Array.isArray(r['seasons'])
    ? (r['seasons'] as Raw[]).map(s => num(s['seasonNumber'])).filter((n): n is number => n !== undefined)
    : []
  return {
    id, mediaType, tmdbId, title: t.title,
    ...(t.year ? { year: t.year } : {}),
    ...(t.poster ? { poster: t.poster } : {}),
    requestStatus: REQ_STATUS[num(r['status']) ?? 1] ?? 'pending',
    status: SEERR_STATUS[num(media?.['status']) ?? 1] ?? 'unknown',
    createdAt: str(r['createdAt']) ?? '',
    ...(seasons.length ? { seasons } : {}),
  }
}

/** The most recent requests, newest first. */
export async function seerrRequests(limit = 15): Promise<SeerrRequest[]> {
  const data = await seerrGet<{ results?: Raw[] }>('/request', { take: limit, skip: 0, sort: 'added', filter: 'all' })
  const titles = new Map<string, { title: string; year?: number; poster?: string }>()
  const out: SeerrRequest[] = []
  for (const r of data.results ?? []) {
    const req = await toSeerrRequest(r, titles)
    if (req) out.push(req)
  }
  return out
}

// ── Bazarr (subtitles still wanted) ──────────────────────────────────────────

export interface BazarrWanted {
  /** Subtitle languages Bazarr is configured to fetch for this title. */
  wanted: string[]
  /** Of those, the ones still missing on at least one file: "Spanish (3 episodes)". */
  missing: string[]
}

async function bazarrGet<T>(path: string, params: Record<string, string | number> = {}): Promise<T> {
  const { data } = await axios.get<T>(`${BAZARR_URL}/api${path}`, {
    headers: { 'X-API-KEY': BAZARR_KEY, Accept: 'application/json' },
    params, timeout: HTTP_TIMEOUT_MS,
  })
  return data
}

function normTitle(t: string): string {
  return t.toLowerCase().replace(/\(\d{4}\)/g, '').replace(/[^a-z0-9]+/g, ' ').trim()
}

/**
 * What Bazarr still wants for a title. Matched by name, since Plex and Bazarr
 * share no id — Bazarr keys on Sonarr/Radarr ids and Plex on its own. A title
 * Bazarr doesn't track returns null, which the panel shows as nothing rather
 * than as "no subtitles wanted".
 */
export async function bazarrWanted(kind: 'movie' | 'show', title: string, year?: number): Promise<BazarrWanted | null> {
  const want = normTitle(title)
  const pick = (rows: Raw[]): Raw | undefined => {
    const hits = rows.filter(r => normTitle(str(r['title']) ?? '') === want)
    if (hits.length > 1 && year) return hits.find(r => num(r['year']) === year || str(r['year']) === String(year)) ?? hits[0]
    return hits[0]
  }
  if (kind === 'movie') {
    const data = await bazarrGet<{ data?: Raw[] }>('/movies', { start: 0, length: -1 })
    const m = pick(data.data ?? [])
    if (!m) return null
    const missing = Array.isArray(m['missing_subtitles']) ? (m['missing_subtitles'] as Raw[]).map(s => str(s['name']) ?? '').filter(Boolean) : []
    const have = Array.isArray(m['subtitles']) ? (m['subtitles'] as Raw[]).map(s => str(s['name']) ?? '').filter(Boolean) : []
    return { wanted: [...new Set([...have, ...missing])], missing: [...new Set(missing)] }
  }
  const series = await bazarrGet<{ data?: Raw[] }>('/series', { start: 0, length: -1 })
  const s = pick(series.data ?? [])
  const sid = s ? num(s['sonarrSeriesId']) : undefined
  if (!sid) return null
  const eps = await bazarrGet<{ data?: Raw[] }>('/episodes', { 'seriesid[]': sid })
  const missingCount: Record<string, number> = {}
  const wanted = new Set<string>()
  for (const e of eps.data ?? []) {
    for (const sub of Array.isArray(e['subtitles']) ? (e['subtitles'] as Raw[]) : []) { const n = str(sub['name']); if (n) wanted.add(n) }
    for (const sub of Array.isArray(e['missing_subtitles']) ? (e['missing_subtitles'] as Raw[]) : []) {
      const n = str(sub['name']); if (!n) continue
      wanted.add(n); missingCount[n] = (missingCount[n] ?? 0) + 1
    }
  }
  return {
    wanted: [...wanted],
    missing: Object.entries(missingCount).map(([n, c]) => `${n} (${c} episode${c === 1 ? '' : 's'})`),
  }
}

// ── Prowlarr (the indexers themselves) ───────────────────────────────────────
//
// Sonarr and Radarr search their indexers FOR something they already track —
// an episode id, a movie id — and the Downloads tab reaches that through
// arrReleases(). What they cannot do is answer a bare question: "what is out
// there for 'Cowboy Bebop remux'", a concert film no *arr has a category for,
// a game soundtrack. Prowlarr is where the indexers are actually configured,
// and its own search page answers exactly that, so this asks it the same way
// its page does: every enabled indexer live, one query, the results as the
// indexers returned them. A grab hands the release to the download client
// Prowlarr has for that protocol — the same qBittorrent the *arrs feed — so
// nothing here ever holds a magnet link or a torrent file; Prowlarr keeps
// the release in its own cache for half an hour after a search, and a grab is
// `{guid, indexerId}` against that cache, which is what its UI sends too.

export interface Indexer {
  id: number
  name: string
  protocol: string           // "torrent" | "usenet"
  privacy: string            // "public" | "private" | "semiPrivate"
  enabled: boolean
}

/** One hit from an indexer, as Prowlarr's search returns it. */
export interface IndexerRelease {
  guid: string
  indexerId: number
  indexer: string
  title: string
  size: number
  /** Files in the release, when the indexer says. */
  files: number | null
  seeders: number | null
  leechers: number | null
  /** How many times the indexer has seen it grabbed, when it says. */
  grabs: number | null
  /** Prowlarr's three age fields, which its own formatAge() needs together. */
  age: number
  ageHours: number
  ageMinutes: number
  publishDate: string
  protocol: string
  /** Newznab categories, sorted by id: {2000 Movies}, {2040 Movies/HD}. */
  categories: { id: number; name: string }[]
  /** The release's page on the indexer, when there is one. */
  infoUrl?: string
  /** A poster some indexers attach, absolute http(s). */
  posterUrl?: string
  /** An indexer flag the tracker attached: "freeleech", "internal", … */
  flags: string[]
  imdbId?: number
  tmdbId?: number
  tvdbId?: number
  tvMazeId?: number
}

/** A Newznab category with its subcategories, as Prowlarr's own picker lists them. */
export interface IndexerCategory { id: number; name: string; subCategories: { id: number; name: string }[] }

/** Prowlarr's search types; each maps to a Newznab `t=` and its own id tokens in the query. */
export const INDEXER_SEARCH_TYPES = ['search', 'tvsearch', 'movie', 'music', 'book'] as const
export type IndexerSearchType = typeof INDEXER_SEARCH_TYPES[number]

/**
 * Prowlarr answers a refused request with `{ message }` — "Search failed due
 * to all selected indexers being unavailable", "Failed to grab any release"
 * — and axios's own "Request failed with status code 400" hides exactly the
 * half that says what to do, so the body's sentence is what gets thrown.
 */
function prowlarrError(err: unknown): Error {
  if (axios.isAxiosError(err)) {
    const body = err.response?.data as Raw | string | undefined
    const message = typeof body === 'object' && body ? str(body['message']) : typeof body === 'string' ? body.slice(0, 200) : undefined
    if (message) return new Error(message)
    if (err.response) return new Error(`Prowlarr answered ${err.response.status}`)
  }
  return err instanceof Error ? err : new Error(String(err))
}

async function prowlarrGet<T>(path: string, params: URLSearchParams | Record<string, string | number> = {}, timeout = HTTP_TIMEOUT_MS): Promise<T> {
  const qs = params instanceof URLSearchParams ? params.toString() : new URLSearchParams(params as Record<string, string>).toString()
  try {
    const { data } = await axios.get<T>(`${PROWLARR_URL}/api/v1${path}${qs ? `?${qs}` : ''}`, {
      headers: { 'X-Api-Key': PROWLARR_KEY, Accept: 'application/json' },
      timeout,
    })
    return data
  } catch (err) { throw prowlarrError(err) }
}

/** The indexers Prowlarr has, enabled ones first, then by name. */
export async function prowlarrIndexers(): Promise<Indexer[]> {
  const data = await prowlarrGet<Raw[]>('/indexer')
  if (!Array.isArray(data)) return []
  return data.flatMap(r => {
    const id = num(r['id']); const name = str(r['name'])
    if (!id || !name) return []
    return [{
      id, name,
      protocol: str(r['protocol']) ?? 'torrent',
      privacy: str(r['privacy']) ?? 'public',
      enabled: r['enable'] !== false,
    }]
  }).sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.name.localeCompare(b.name))
}

/** The Newznab category tree Prowlarr's own search page offers — parents with their subcategories. */
export async function prowlarrCategories(): Promise<IndexerCategory[]> {
  const data = await prowlarrGet<Raw[]>('/indexer/categories')
  if (!Array.isArray(data)) return []
  const sub = (v: unknown) => (Array.isArray(v) ? (v as Raw[]) : [])
    .flatMap(c => (num(c['id']) && str(c['name']) ? [{ id: num(c['id'])!, name: str(c['name'])! }] : []))
    .sort((a, b) => a.id - b.id)
  return data.flatMap(c => (num(c['id']) && str(c['name'])
    ? [{ id: num(c['id'])!, name: str(c['name'])!, subCategories: sub(c['subCategories']) }] : []))
    .sort((a, b) => a.id - b.id)
}

/**
 * Whether a grab has anywhere to go. Prowlarr sends a grabbed release to a
 * download client of ITS OWN configuring (Settings → Download Clients), which
 * is a separate list from Sonarr's — and a box that has never opened that
 * page fails every grab with a bare 500. Asked up front so the panel can say
 * so before anyone taps.
 */
export async function prowlarrDownloadClients(): Promise<{ torrent: boolean; usenet: boolean }> {
  const data = await prowlarrGet<Raw[]>('/downloadclient')
  const out = { torrent: false, usenet: false }
  for (const c of Array.isArray(data) ? data : []) {
    if (c['enable'] === false) continue
    const p = str(c['protocol'])
    if (p === 'torrent') out.torrent = true
    if (p === 'usenet') out.usenet = true
  }
  return out
}

function toIndexerRelease(r: Raw): IndexerRelease | null {
  const guid = str(r['guid']); const title = str(r['title']); const indexerId = num(r['indexerId'])
  if (!guid || !title || !indexerId) return null
  const cats = Array.isArray(r['categories'])
    ? (r['categories'] as Raw[]).flatMap(c => (num(c['id']) && str(c['name']) ? [{ id: num(c['id'])!, name: str(c['name'])! }] : []))
    : []
  const flags = Array.isArray(r['indexerFlags'])
    ? (r['indexerFlags'] as unknown[]).flatMap(f => (typeof f === 'string' ? [f] : str((f as Raw)?.['name']) ? [str((f as Raw)['name'])!] : []))
    : []
  const poster = str(r['posterUrl'])
  const idOf = (k: string) => { const n = num(r[k]); return n && n > 0 ? n : undefined }
  const age = num(r['age']) ?? 0
  return {
    guid, indexerId, title,
    indexer: str(r['indexer']) ?? 'unknown',
    size: num(r['size']) ?? 0,
    files: num(r['files']) ?? null,
    seeders: num(r['seeders']) ?? null,
    leechers: num(r['leechers']) ?? null,
    grabs: num(r['grabs']) ?? null,
    age,
    ageHours: num(r['ageHours']) ?? age * 24,
    ageMinutes: num(r['ageMinutes']) ?? (num(r['ageHours']) ?? age * 24) * 60,
    publishDate: str(r['publishDate']) ?? '',
    protocol: str(r['protocol']) ?? 'torrent',
    categories: [...new Map(cats.map(c => [c.id, c])).values()].sort((a, b) => a.id - b.id),
    ...(str(r['infoUrl']) ? { infoUrl: str(r['infoUrl']) } : {}),
    ...(poster && /^https?:\/\//i.test(poster) ? { posterUrl: poster } : {}),
    flags,
    ...(idOf('imdbId') ? { imdbId: idOf('imdbId') } : {}),
    ...(idOf('tmdbId') ? { tmdbId: idOf('tmdbId') } : {}),
    ...(idOf('tvdbId') ? { tvdbId: idOf('tvdbId') } : {}),
    ...(idOf('tvMazeId') ? { tvMazeId: idOf('tvMazeId') } : {}),
  }
}

/**
 * Newznab's top-level categories, which every indexer Prowlarr speaks to maps
 * its own onto. The panel offers these as chips; anything finer ("Movies/HD")
 * is the indexer's business and comes back on each release.
 */
export const INDEXER_CATEGORIES: Record<string, { label: string; ids: number[] }> = {
  movies: { label: 'Films',  ids: [2000] },
  tv:     { label: 'TV',     ids: [5000] },
  anime:  { label: 'Anime',  ids: [5070] },
  music:  { label: 'Music',  ids: [3000] },
  books:  { label: 'Books',  ids: [7000] },
  games:  { label: 'Games',  ids: [1000, 4050] },
}

export interface IndexerSearchOptions {
  type?: string
  /** Prowlarr's own ids, plus its two groups: -1 = every usenet indexer, -2 = every torrent one. */
  indexerIds?: number[]
  categories?: number[]
  limit?: number
  offset?: number
}

/**
 * Ask the indexers what they have. Slow by nature — each indexer is queried
 * live and a private tracker may take twenty seconds — so it gets the same
 * room the *arr interactive search does. Two things about the query string
 * are Prowlarr's, not a preference: `indexerIds` and `categories` are
 * REPEATED keys (not the `ids[]=` axios writes for an array), and "every
 * enabled indexer" is NO indexerIds at all — -1 and -2 are its usenet and
 * torrent groups, which is what its own picker sends for "Usenet" / "Torrent".
 * The first version sent -1 for "all" and searched only usenet indexers,
 * which on a torrent-only box is "all selected indexers unavailable".
 */
export async function prowlarrSearch(query: string, opts: IndexerSearchOptions = {}): Promise<IndexerRelease[]> {
  const q = query.trim()
  if (!q) return []
  const type = (INDEXER_SEARCH_TYPES as readonly string[]).includes(opts.type ?? '') ? opts.type! : 'search'
  const params = new URLSearchParams({ query: q, type, limit: String(opts.limit ?? 100), offset: String(opts.offset ?? 0) })
  for (const id of opts.indexerIds ?? []) params.append('indexerIds', String(id))
  for (const c of opts.categories ?? []) params.append('categories', String(c))
  const data = await prowlarrGet<Raw[]>('/search', params, 120_000)
  if (!Array.isArray(data)) return []
  return data.flatMap(r => { const x = toIndexerRelease(r); return x ? [x] : [] })
}

function prowlarrPostHeaders(): Record<string, string> {
  return { 'X-Api-Key': PROWLARR_KEY, Accept: 'application/json', 'content-type': 'application/json' }
}

/**
 * Send one release to Prowlarr's download client for its protocol. Prowlarr
 * answers a release it no longer has cached (searches expire after half an
 * hour) with a 404 and a sentence, and a box with no download client with a
 * 500 — both relayed as-is, since each names the fix.
 */
export async function prowlarrGrab(guid: string, indexerId: number): Promise<void> {
  try {
    await axios.post<Raw>(`${PROWLARR_URL}/api/v1/search`, { guid, indexerId }, { headers: prowlarrPostHeaders(), timeout: 30_000 })
  } catch (err) {
    const e = prowlarrError(err)
    if (axios.isAxiosError(err) && err.response?.status === 404 && !/cache/i.test(e.message)) {
      throw new Error('Prowlarr no longer has that release cached — search again and grab it fresh')
    }
    throw e
  }
}

/**
 * Several at once — Prowlarr's "Grab Release(s)" over a selection. Its bulk
 * endpoint skips what it can't grab and answers with what it did, so the
 * caller learns exactly which rows landed; it 400s only when none did.
 */
export async function prowlarrGrabMany(releases: { guid: string; indexerId: number }[]): Promise<{ guid: string; indexerId: number }[]> {
  if (!releases.length) return []
  try {
    const { data } = await axios.post<Raw[]>(`${PROWLARR_URL}/api/v1/search/bulk`, releases, { headers: prowlarrPostHeaders(), timeout: 120_000 })
    return (Array.isArray(data) ? data : []).flatMap(r => (str(r['guid']) && num(r['indexerId']) ? [{ guid: str(r['guid'])!, indexerId: num(r['indexerId'])! }] : []))
  } catch (err) { throw prowlarrError(err) }
}

// ── Health ───────────────────────────────────────────────────────────────────

export interface ServiceHealth { configured: boolean; ok: boolean; detail?: string }

async function check(configured: boolean, probe: () => Promise<string>): Promise<ServiceHealth> {
  if (!configured) return { configured: false, ok: false }
  try { return { configured: true, ok: true, detail: await probe() } }
  catch (err) { return { configured: true, ok: false, detail: err instanceof Error ? err.message : String(err) } }
}

export async function stackHealth(): Promise<Record<'plex' | 'sonarr' | 'radarr' | 'bazarr' | 'seerr' | 'prowlarr' | 'qbit', ServiceHealth>> {
  const [plex, sonarr, radarr, bazarr, seerr, prowlarr, qbit] = await Promise.all([
    check(plexEnabled(), async () => { const i = await plexIdentity(); return `${i.name} ${i.version}` }),
    check(sonarrEnabled(), async () => { const d = await arrGet<Raw>(SONARR_URL, SONARR_KEY, '/api/v3/system/status'); return `Sonarr ${str(d['version']) ?? ''}` }),
    check(radarrEnabled(), async () => { const d = await arrGet<Raw>(RADARR_URL, RADARR_KEY, '/api/v3/system/status'); return `Radarr ${str(d['version']) ?? ''}` }),
    check(bazarrEnabled(), async () => { const d = await bazarrGet<Raw>('/system/status'); const v = (d['data'] as Raw | undefined)?.['bazarr_version']; return `Bazarr ${str(v) ?? ''}` }),
    check(seerrEnabled(), async () => { const d = await seerrGet<Raw>('/status'); return `Seerr ${str(d['version']) ?? ''}` }),
    check(prowlarrEnabled(), async () => { const d = await prowlarrGet<Raw>('/system/status'); return `Prowlarr ${str(d['version']) ?? ''}` }),
    check(qbitEnabled(), async () => { const t = await transferInfo(); return t.connected ? 'connected' : 'no peers connection' }),
  ])
  return { plex, sonarr, radarr, bazarr, seerr, prowlarr, qbit }
}
