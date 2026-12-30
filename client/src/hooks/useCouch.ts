// Couch mode on the client: whether the couch screen is up, and what it shows.
//
// A module store for the reason every overlay here has one: a voice tool
// (`whats_on_tv`, `pick_for_us`) and a server frame (`plex-couch`, when a TV
// starts playing) both open it, and neither can reach a component's useState.
//
// The data half follows the server's `plex-couch` frames, which only arrive
// when something starts, stops, pauses or jumps; between them the clock runs
// here, from the offset and the moment it was true.

import { useEffect, useState, useSyncExternalStore } from 'react'
import { onServerEvent } from './useServerEvents'
import { plexImg, tmdbPoster } from './usePlex'

export interface CouchPerson { name: string; role?: string; thumb?: string; guest?: boolean }
export interface CouchNext { key: string; title: string; label?: string; thumb?: string; summary?: string }
export interface CouchListItem { id: string; title: string; type: 'movie' | 'show'; status: string; cover?: string; thumb?: string; plexKey?: string }
export interface CouchSession {
  key: string
  type: string
  title: string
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
  at: number
  player: { id: string; title: string; product?: string; state: 'playing' | 'paused' | 'buffering' }
  user?: string
  cast: CouchPerson[]
  directors: string[]
}
export interface CouchNow {
  session: CouchSession | null
  others: { title: string; player: string }[]
  upNext: CouchNext | null
  list: CouchListItem[]
  here: boolean
}
export interface CouchPick {
  id: string
  title: string
  type: 'movie' | 'show'
  year?: number
  summary?: string
  source: 'list' | 'trending'
  plexKey?: string
  tmdbId?: number
  mediaType?: 'movie' | 'tv'
  requested?: boolean
  thumb?: string
  cover?: string
  poster?: string
}
export type PickFrom = 'list' | 'trending' | 'both'

async function json<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init)
  const body = await res.json().catch(() => ({})) as T & { error?: string }
  if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`)
  return body
}
const post = <T,>(url: string, body: unknown) =>
  json<T>(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

export const couchApi = {
  now:  () => json<CouchNow>('/api/plex/couch'),
  pool: (from: PickFrom) => json<{ pool: CouchPick[]; trending: boolean }>(`/api/plex/couch/pick?from=${from}`),
  tv:   (player: string, action: 'pause' | 'play' | 'stop') => post<{ ok: true }>('/api/plex/couch/tv', { player, action }),
  play: (key: string, player?: string) => post<{ ok: true; key: string; title: string }>('/api/plex/couch/play', { key, ...(player ? { player } : {}) }),
}

// ── The open/closed store ────────────────────────────────────────────────────

export interface CouchTarget {
  /** Opened by a TV starting, not by a person: it goes away again when the TV stops. */
  auto: boolean
  /** Spin the roulette as it opens, landing on this pick when given (the voice tool chose it). */
  spin?: { from: PickFrom; land?: CouchPick }
  seq: number
}

let target: CouchTarget | null = null
let seq = 0
const subs = new Set<() => void>()
const emit = () => subs.forEach(f => f())

export function openCouch(opts: { auto?: boolean; spin?: CouchTarget['spin'] } = {}) {
  // A person opening it makes it theirs: it no longer leaves with the TV.
  target = { auto: !!opts.auto && (target?.auto ?? true), ...(opts.spin ? { spin: opts.spin } : {}), seq: ++seq }
  emit()
}
export function closeCouch() { if (target) { target = null; emit() } }
/** A tap inside the screen: it stays when the TV stops. */
export function keepCouch() { if (target?.auto) { target = { ...target, auto: false }; emit() } }
export function isCouchOpen(): boolean { return target !== null }
export function isCouchAuto(): boolean { return !!target?.auto }

export function useCouchTarget(): CouchTarget | null {
  return useSyncExternalStore(cb => { subs.add(cb); return () => { subs.delete(cb) } }, () => target, () => target)
}

// ── Per-device: open by itself when the TV starts ────────────────────────────

const AUTO_KEY = 'couch.auto'
export function couchAutoOn(): boolean {
  try { return localStorage.getItem(AUTO_KEY) !== '0' } catch { return true }
}
export function setCouchAuto(on: boolean) {
  try { localStorage.setItem(AUTO_KEY, on ? '1' : '0') } catch { /* private mode */ }
}

// ── The data ─────────────────────────────────────────────────────────────────

/** One reader shared by every consumer, so the pill and the screen never disagree. */
let latest: CouchNow | null = null
const dataSubs = new Set<(n: CouchNow | null) => void>()
let wired = false
function setLatest(n: CouchNow | null) {
  // The offset was true when the server read it; the clock that runs on from
  // it is this device's, so stamp it with this device's time.
  if (n?.session) n = { ...n, session: { ...n.session, at: Date.now() } }
  latest = n
  dataSubs.forEach(f => f(n))
}
function wire() {
  if (wired) return
  wired = true
  onServerEvent('plex-couch', raw => setLatest(raw as CouchNow))
}

/** Ask again now (after a pause or play command), for every reader. */
export function refreshCouch(): Promise<void> {
  return couchApi.now().then(setLatest).catch(() => { /* keep the last */ })
}

/** `refreshMs` polls while set (the screen is open); otherwise the frames alone. */
export function useCouchNow(enabled: boolean, refreshMs?: number): CouchNow | null {
  const [now, setNow] = useState<CouchNow | null>(latest)
  useEffect(() => {
    if (!enabled) return
    wire()
    dataSubs.add(setNow)
    let cancelled = false
    const load = () => couchApi.now().then(n => { if (!cancelled) setLatest(n) }).catch(() => { /* keep the last */ })
    void load()
    const t = refreshMs ? setInterval(load, refreshMs) : null
    return () => { cancelled = true; dataSubs.delete(setNow); if (t) clearInterval(t) }
  }, [enabled, refreshMs])
  return enabled ? now : null
}

/** Where the TV is now: the last offset plus the time since, while playing. */
export function liveOffset(s: CouchSession, nowMs: number): number {
  const run = s.player.state === 'playing' ? Math.max(0, nowMs - s.at) : 0
  return Math.min(s.durationMs || Infinity, s.offsetMs + run)
}

export function fmtClock(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000))
  const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`
}

/** A pick's poster: a Plex thumb (proxied), a cached list cover, or a TMDB poster. */
export function posterFor(p: Pick<CouchPick, 'thumb' | 'cover' | 'poster'>, w = 240): string | null {
  if (p.thumb) return plexImg(p.thumb, w)
  if (p.cover) return `/api/artwork/cover/${p.cover}`
  if (p.poster) return tmdbPoster(p.poster)
  return null
}
