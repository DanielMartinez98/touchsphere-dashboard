// Couch mode: the kiosk as a second screen while Plex plays on the TV.
//
// Three questions come up on a sofa and none of them is worth pausing a film
// for: who is that, what is on after this, and — before anything starts —
// what shall we watch. This module answers all three from what the server
// already reaches:
//
//   • couchNow() reads Plex's own sessions (every app, not just the kiosk's
//     player), picks the one worth showing, and fills in the cast — the
//     show's regulars plus the episode's guest stars, since "who is that"
//     is usually about the guest — what comes next in the show, and what is
//     waiting on the Watch/Play list.
//   • a poll every 15 s while a kiosk is connected broadcasts a `plex-couch`
//     frame when something starts, stops, pauses or jumps, which is how the
//     kiosk knows to put the couch screen up without asking every few seconds.
//   • couchPool() is the "pick for us" roulette's pool: the unfinished films
//     and shows on the Watch/Play list that Plex has, plus what is trending on
//     TMDB through Seerr, each marked playable (in the library) or requestable.
//     The client spins; the server only says what may come up.
//
// Nothing here starts playback on its own. The kiosk's own player is marked
// `here` and never counts as a TV session — a kiosk showing a film full screen
// is not a second screen.

import {
  nextEpisode, plexEnabled, plexItemFull, plexLeaves, plexSearch, plexSessionsDetailed,
  seerrEnabled, seerrTrending,
  type PlexItem, type PlexPerson, type PlexSession,
} from './media-stack'
import { readMedia } from './routes/dashboard-tools'
import { broadcast, kioskCount } from './routes/system'

// COUCH_POLL_MS exists for the test; 15 s is quick enough for "it started".
const POLL_MS = Math.max(1000, Number(process.env['COUCH_POLL_MS']) || 15_000)
const DETAIL_TTL_MS = 10 * 60_000

export interface CouchPerson extends PlexPerson { guest?: boolean }

export interface CouchNext {
  /** Plex ratingKey, playable. */
  key: string
  title: string
  /** "S2 · E5" for an episode. */
  label?: string
  thumb?: string
  summary?: string
}

export interface CouchListItem {
  id: string
  title: string
  type: 'movie' | 'show'
  status: string
  /** A cached cover under /api/artwork/cover/, when the list has one. */
  cover?: string
  /** Plex's poster when the row has no cover of its own. */
  thumb?: string
  /** The Plex key the row follows, when Plex has it — then it is playable. */
  plexKey?: string
}

export interface CouchNow {
  /** The session the screen is about, or null when nothing plays on a TV. */
  session: {
    key: string
    type: 'movie' | 'episode' | 'show' | 'season' | 'clip'
    title: string
    /** The show for an episode, the film's own title otherwise. */
    heading: string
    label?: string
    year?: number
    summary?: string
    thumb?: string
    art?: string
    genres?: string[]
    rating?: number
    contentRating?: string
    durationMs: number
    offsetMs: number
    /** When offsetMs was true, so the screen can run the clock between polls. */
    at: number
    player: { id: string; title: string; product?: string; state: 'playing' | 'paused' | 'buffering' }
    user?: string
    cast: CouchPerson[]
    directors: string[]
  } | null
  /** Other sessions on other apps, named only — the screen shows one at a time. */
  others: { title: string; player: string }[]
  upNext: CouchNext | null
  list: CouchListItem[]
  /** The kiosk's own player is playing something (so the screen can stay out of its way). */
  here: boolean
}

// ── Details, cached: cast does not change mid-film ──────────────────────────

const detailCache = new Map<string, { at: number; item: PlexItem | null }>()
async function full(key: string): Promise<PlexItem | null> {
  const hit = detailCache.get(key)
  if (hit && Date.now() - hit.at < DETAIL_TTL_MS) return hit.item
  const item = await plexItemFull(key).catch(() => null)
  detailCache.set(key, { at: Date.now(), item })
  if (detailCache.size > 100) detailCache.delete(detailCache.keys().next().value!)
  return item
}

const leavesCache = new Map<string, { at: number; items: PlexItem[] }>()
async function leaves(showKey: string): Promise<PlexItem[]> {
  const hit = leavesCache.get(showKey)
  if (hit && Date.now() - hit.at < DETAIL_TTL_MS) return hit.items
  const items = await plexLeaves(showKey).catch(() => [])
  leavesCache.set(showKey, { at: Date.now(), items })
  if (leavesCache.size > 30) leavesCache.delete(leavesCache.keys().next().value!)
  return items
}

export function episodeLabel(i: Pick<PlexItem, 'parentIndex' | 'index'>): string | undefined {
  if (i.parentIndex === undefined || i.index === undefined) return undefined
  return `S${i.parentIndex} · E${i.index}`
}

/**
 * The regulars first, then the episode's guests, each name once. An episode's
 * own Role list in Plex is its guest cast; the show's is the main cast.
 */
export function mergeCast(show: PlexPerson[] = [], episode: PlexPerson[] = [], max = 24): CouchPerson[] {
  const seen = new Set<string>()
  const out: CouchPerson[] = []
  for (const p of show) {
    const k = p.name.toLowerCase()
    if (seen.has(k)) continue
    seen.add(k); out.push({ ...p })
  }
  for (const p of episode) {
    const k = p.name.toLowerCase()
    if (seen.has(k)) continue
    seen.add(k); out.push({ ...p, guest: true })
  }
  // Guests matter most for "who is that", but a show's first few regulars
  // are who is on screen most; keep 12 regulars, then every guest, to `max`.
  const regulars = out.filter(p => !p.guest)
  const guests = out.filter(p => p.guest)
  return [...regulars.slice(0, 12), ...guests, ...regulars.slice(12)].slice(0, max)
}

/** The session the couch screen is about: a TV one, playing before paused, newest first. */
export function pickSession(sessions: PlexSession[]): PlexSession | null {
  const tv = sessions.filter(s => !s.player.here && (s.item.type === 'movie' || s.item.type === 'episode'))
  if (!tv.length) return null
  return tv.find(s => s.player.state === 'playing') ?? tv[0]!
}

async function listItems(exclude?: string): Promise<CouchListItem[]> {
  let rows: ReturnType<typeof readMedia> = []
  try { rows = readMedia() } catch { return [] }
  const order: Record<string, number> = { in_progress: 0, not_started: 1 }
  const out = rows
    .filter(r => (r.type === 'movie' || r.type === 'show') && !r.done && r.status !== 'done' && r.status !== 'dropped')
    .filter(r => !exclude || r.plexKey !== exclude)
    .sort((a, b) => (order[a.status] ?? 2) - (order[b.status] ?? 2) || Number(!!b.starred) - Number(!!a.starred))
    .slice(0, 12)
  return Promise.all(out.map(async r => {
    // Not followed yet: look it up by title, so it can be played from here.
    // No cover of its own: Plex's poster. Both cached.
    const found = !plexEnabled() ? null
      : r.plexKey ? (r.cover ? null : await full(r.plexKey))
      : await findInPlex(r.title, r.type as 'movie' | 'show')
    const key = r.plexKey ?? found?.key
    return {
      id: r.id, title: r.title, type: r.type as 'movie' | 'show', status: r.status,
      ...(r.cover ? { cover: r.cover } : found?.thumb ? { thumb: found.thumb } : {}),
      ...(key ? { plexKey: key } : {}),
    }
  }))
}

export async function couchNow(): Promise<CouchNow> {
  if (!plexEnabled()) return { session: null, others: [], upNext: null, list: await listItems(), here: false }
  const sessions = await plexSessionsDetailed()
  const here = sessions.some(s => s.player.here)
  const s = pickSession(sessions)
  const others = sessions.filter(x => x !== s && !x.player.here)
    .map(x => ({ title: x.item.type === 'episode' ? `${x.item.grandparentTitle ?? ''} ${episodeLabel(x.item) ?? ''}`.trim() : x.item.title, player: x.player.title }))
  if (!s) return { session: null, others, upNext: null, list: await listItems(), here }

  const it = s.item
  const isEp = it.type === 'episode'
  const [detail, show] = await Promise.all([
    full(it.key),
    isEp && it.grandparentKey ? full(it.grandparentKey) : Promise.resolve(null),
  ])
  const cast = isEp ? mergeCast(show?.cast, detail?.cast) : mergeCast(detail?.cast)

  let upNext: CouchNext | null = null
  if (isEp && it.grandparentKey) {
    const all = await leaves(it.grandparentKey)
    const i = all.findIndex(e => e.key === it.key)
    const n = i >= 0 ? all[i + 1] : undefined
    if (n) {
      upNext = {
        key: n.key, title: n.title,
        ...(episodeLabel(n) ? { label: episodeLabel(n) } : {}),
        ...(n.thumb ? { thumb: n.thumb } : {}),
        ...(n.summary ? { summary: n.summary } : {}),
      }
    }
  }

  const root = isEp ? it.grandparentKey : it.key
  return {
    session: {
      key: it.key,
      type: it.type,
      title: it.title,
      heading: isEp ? (it.grandparentTitle ?? it.title) : it.title,
      ...(isEp && episodeLabel(it) ? { label: episodeLabel(it) } : {}),
      ...(it.year ?? show?.year ? { year: it.year ?? show?.year } : {}),
      ...(it.summary ?? detail?.summary ? { summary: it.summary ?? detail?.summary } : {}),
      ...(isEp ? (it.grandparentThumb ? { thumb: it.grandparentThumb } : {}) : (it.thumb ? { thumb: it.thumb } : {})),
      ...((isEp ? (show?.art ?? it.grandparentArt) : (detail?.art ?? it.art)) ? { art: isEp ? (show?.art ?? it.grandparentArt) : (detail?.art ?? it.art) } : {}),
      ...((isEp ? show?.genres : detail?.genres)?.length ? { genres: (isEp ? show?.genres : detail?.genres)!.slice(0, 3) } : {}),
      ...((detail?.rating ?? show?.rating) !== undefined ? { rating: detail?.rating ?? show?.rating } : {}),
      ...((detail?.contentRating ?? show?.contentRating) ? { contentRating: detail?.contentRating ?? show?.contentRating } : {}),
      durationMs: it.duration ?? detail?.duration ?? 0,
      offsetMs: it.viewOffset ?? 0,
      at: Date.now(),
      player: { id: s.player.id, title: s.player.title, ...(s.player.product ? { product: s.player.product } : {}), state: s.player.state },
      ...(s.user ? { user: s.user } : {}),
      cast,
      directors: (detail?.directors ?? []).map(d => d.name).slice(0, 3),
    },
    others,
    upNext,
    list: await listItems(root),
    here,
  }
}

// ── The poll: tell the kiosk when something starts, stops or jumps ──────────

let last: { sig: string; offset: number; at: number; state: string } | null = null
let timer: NodeJS.Timeout | null = null
let polling = false

/** What changed enough to say: a different item or player, a pause, a seek. */
export function changed(prev: typeof last, now: CouchNow['session']): boolean {
  const sig = now ? `${now.key}|${now.player.id}` : ''
  if (!prev) return true
  if (prev.sig !== sig) return true
  if (!now) return false
  if (prev.state !== now.player.state) return true
  // Running clock: where it should be now if it kept playing.
  const expected = prev.state === 'playing' ? prev.offset + (now.at - prev.at) : prev.offset
  return Math.abs(now.offsetMs - expected) > 20_000
}

async function poll(): Promise<void> {
  if (polling || kioskCount() === 0) return
  polling = true
  try {
    const now = await couchNow()
    if (changed(last, now.session)) broadcast('plex-couch', now)
    last = now.session
      ? { sig: `${now.session.key}|${now.session.player.id}`, offset: now.session.offsetMs, at: now.session.at, state: now.session.player.state }
      : { sig: '', offset: 0, at: Date.now(), state: '' }
  } catch (err) {
    // Plex offline: say nothing new, try again next time.
    if (last?.sig) console.warn('[couch] poll failed:', err instanceof Error ? err.message : String(err))
  } finally {
    polling = false
  }
}

export function startCouchPoll(): void {
  if (!plexEnabled() || timer) return
  timer = setInterval(() => { void poll() }, POLL_MS)
  timer.unref?.()
}

// ── "Pick for us": the roulette's pool ───────────────────────────────────────

export interface CouchPick {
  /** Stable within one pool: "list:<id>", "plex:<key>", "tmdb:<type>:<id>". */
  id: string
  title: string
  type: 'movie' | 'show'
  year?: number
  summary?: string
  /** Where it came from: the Watch/Play list, or what is trending this week. */
  source: 'list' | 'trending'
  /** In the Plex library: a key to play. */
  plexKey?: string
  /** Not in the library yet: what Seerr needs to request it. */
  tmdbId?: number
  mediaType?: 'movie' | 'tv'
  requested?: boolean
  /** Poster: a Plex thumb path, a cached cover file, or a TMDB path. */
  thumb?: string
  cover?: string
  poster?: string
}

const norm = (s: string) => s.toLowerCase().replace(/\s*\(\d{4}\)\s*$/, '').replace(/[^a-z0-9]+/g, ' ').trim()

const searchCache = new Map<string, { at: number; item: PlexItem | null }>()
/** A title in the library, by exact (normalised) name and type; cached, since the poll asks often. */
async function findInPlex(title: string, type: 'movie' | 'show', year?: number): Promise<PlexItem | null> {
  const ck = `${type}|${norm(title)}|${year ?? ''}`
  const hit = searchCache.get(ck)
  if (hit && Date.now() - hit.at < DETAIL_TTL_MS) return hit.item
  const hits = await plexSearch(title, 8).catch(() => [])
  const want = norm(title)
  const item = hits.find(h => h.type === type && norm(h.title) === want && (!year || !h.year || Math.abs(h.year - year) <= 1)) ?? null
  searchCache.set(ck, { at: Date.now(), item })
  if (searchCache.size > 300) searchCache.delete(searchCache.keys().next().value!)
  return item
}

/**
 * Up to 16 candidates. `from` narrows it: the list only, trending only, or
 * both. A list row Plex does not have is still offered, since "watch the thing
 * we said we would" is the point of the list, but only playable ones when
 * `playable` is set (the TV can only start what the library has).
 */
export async function couchPool(from: 'list' | 'trending' | 'both', playable = false): Promise<CouchPick[]> {
  const out: CouchPick[] = []
  const seen = new Set<string>()
  if (from !== 'trending') {
    let rows: ReturnType<typeof readMedia> = []
    try { rows = readMedia() } catch { /* no list */ }
    const open = rows.filter(r => (r.type === 'movie' || r.type === 'show') && !r.done && r.status !== 'done' && r.status !== 'dropped')
    for (const r of open.slice(0, 40)) {
      let key = r.plexKey
      let found: PlexItem | null = null
      if (!key && plexEnabled()) { found = await findInPlex(r.title, r.type as 'movie' | 'show'); key = found?.key }
      else if (key && !r.cover) found = await full(key)
      if (playable && !key) continue
      const k = norm(r.title)
      if (seen.has(k)) continue
      seen.add(k)
      out.push({
        id: `list:${r.id}`, title: r.title, type: r.type as 'movie' | 'show', source: 'list',
        ...(key ? { plexKey: key } : {}),
        ...(found?.year ? { year: found.year } : {}),
        ...(found?.summary ? { summary: found.summary } : {}),
        ...(found?.thumb ? { thumb: found.thumb } : {}),
        ...(r.cover ? { cover: r.cover } : {}),
      })
    }
  }
  if (from !== 'list' && seerrEnabled()) {
    const trending = await seerrTrending(20).catch(() => [])
    for (const t of trending) {
      const k = norm(t.title)
      if (seen.has(k)) continue
      const type = t.mediaType === 'tv' ? 'show' : 'movie'
      let plexKey: string | undefined
      if (t.status === 'available' || t.status === 'partial') {
        plexKey = (await findInPlex(t.title, type, t.year))?.key
      }
      if (playable && !plexKey) continue
      seen.add(k)
      out.push({
        id: plexKey ? `plex:${plexKey}` : `tmdb:${t.mediaType}:${t.tmdbId}`,
        title: t.title, type, source: 'trending',
        ...(t.year ? { year: t.year } : {}),
        ...(t.overview ? { summary: t.overview } : {}),
        ...(plexKey ? { plexKey } : { tmdbId: t.tmdbId, mediaType: t.mediaType }),
        ...(t.status === 'pending' || t.status === 'processing' ? { requested: true } : {}),
        ...(t.poster ? { poster: t.poster } : {}),
      })
    }
  }
  return out.slice(0, 16)
}

/** For a show, the episode "play" means; for a film, itself. */
export async function playableKey(key: string): Promise<string> {
  const item = await full(key)
  if (item?.type === 'show' || item?.type === 'season') return (await nextEpisode(key, item.type))?.key ?? key
  return key
}
