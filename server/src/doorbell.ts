// The doorbell — someone rang, so the wall says so.
//
// The ring itself is already known elsewhere: Smart Calendar (the family
// calendar kiosk, its own repo) holds the Home Assistant connection and keeps
// a websocket on the EZVIZ doorbell's ring sensor, and it pushes the doorbell
// list over a Server-Sent Events stream (`/api/home/doorbells/live`) the moment
// a ring lands. This module is a client of that stream rather than a second
// Home Assistant integration: one place holds the HA token and knows which
// entities are a doorbell, and this server only needs "who rang, when, and
// which camera shows the door".
//
// On a ring it broadcasts a `doorbell` SSE frame. The kiosk does the rest:
// Miku says someone is at the door, the Plex player and any video pause, and
// the door camera comes up full screen (useDoorbell / DoorbellOverlay). The
// camera, the snapshot and the gate/door buttons are proxied through here so
// the kiosk never needs to reach Smart Calendar itself, and only the entities
// Smart Calendar named for a doorbell can be asked for.
//
// DOORBELL_URL unset = no doorbell: the routes answer `configured: false` and
// nothing connects.

import fs from 'fs'
import path from 'path'
import { broadcast } from './routes/system'

export interface Doorbell {
  id: string; name: string
  live: string | null; snapshot: string | null
  ringing: boolean; lastRing: string | null
  unlockGate: string | null; unlockDoor: string | null
  available: boolean
}

export interface DoorbellSettings {
  /** Announce rings at all. */
  enabled: boolean
  /** Miku says it out loud (else the camera comes up silently). */
  speak: boolean
  /** Open the camera full screen. */
  showCamera: boolean
  /** What she says. {name} is the doorbell's name. */
  line: string
  /** Seconds the camera stays up before closing by itself. */
  closeAfterSec: number
}

/** What the kiosk is told on a ring. No entity ids: the kiosk asks by doorbell id. */
export interface DoorbellRing {
  id: string        // a fresh id per ring, so the same ring is never handled twice
  bell: string      // the doorbell's id
  name: string
  at: string
  hasLive: boolean
  hasSnapshot: boolean
  canGate: boolean
  canDoor: boolean
  test?: boolean
  /** Opened by asking ("show me the door"), not by a ring: no announcement. */
  manual?: boolean
  settings: DoorbellSettings
}

const BASE = (process.env['DOORBELL_URL'] ?? '').trim().replace(/\/+$/, '')
const DEFAULTS: DoorbellSettings = { enabled: true, speak: true, showCamera: true, line: "Someone's at the door!", closeAfterSec: 120 }
/** A lastRing older than this when first heard is history, not a ring. */
const FRESH_MS = 90_000
/** Two rings of the same doorbell closer than this are one visitor pressing twice. */
const REPEAT_MS = 20_000
const LIVE_MAX_MS = 5 * 60_000

export const doorbellConfigured = () => !!BASE

function file() {
  const dir = process.env['CACHE_DIR'] ?? '/tmp/touchsphere-cache'
  return path.join(dir, 'doorbell.json')
}

export function readDoorbellSettings(): DoorbellSettings {
  try {
    const raw = JSON.parse(fs.readFileSync(file(), 'utf8')) as Partial<DoorbellSettings>
    return clean({ ...DEFAULTS, ...raw })
  } catch { return { ...DEFAULTS } }
}

function clean(s: DoorbellSettings): DoorbellSettings {
  const line = typeof s.line === 'string' ? s.line.replace(/\s+/g, ' ').trim().slice(0, 160) : ''
  const close = Number(s.closeAfterSec)
  return {
    enabled: s.enabled !== false,
    speak: s.speak !== false,
    showCamera: s.showCamera !== false,
    line: line || DEFAULTS.line,
    closeAfterSec: Number.isFinite(close) ? Math.min(600, Math.max(15, Math.round(close))) : DEFAULTS.closeAfterSec,
  }
}

export function writeDoorbellSettings(patch: Partial<DoorbellSettings>): DoorbellSettings {
  const next = clean({ ...readDoorbellSettings(), ...patch })
  const f = file()
  fs.mkdirSync(path.dirname(f), { recursive: true })
  const tmp = `${f}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2))
  fs.renameSync(tmp, f)
  broadcast('doorbell', { settings: next })
  return next
}

// ── The stream from Smart Calendar ───────────────────────────────────────────

let bells: Doorbell[] = []
let connected = false
let lastError: string | null = null
let connectedAt: string | null = null
const heard = new Map<string, number>()      // doorbell id → ms of the last ring announced
const seen = new Map<string, string | null>() // doorbell id → lastRing as last seen
const recent: { name: string; at: string; announced: boolean; test?: boolean }[] = []

export function doorbellView() {
  return {
    configured: doorbellConfigured(),
    connected,
    connectedAt,
    error: lastError,
    doorbells: bells.map(b => ({ id: b.id, name: b.name, lastRing: b.lastRing, available: b.available, hasLive: !!b.live })),
    recent: recent.slice(0, 10),
    settings: readDoorbellSettings(),
  }
}

/** Fold one doorbell list from the stream in. Exported for the test. */
export function takeDoorbells(list: Doorbell[], now = Date.now()): DoorbellRing[] {
  const rings: DoorbellRing[] = []
  for (const b of list) {
    const before = seen.has(b.id) ? seen.get(b.id) ?? null : undefined
    seen.set(b.id, b.lastRing)
    const at = b.lastRing ? Date.parse(b.lastRing) : NaN
    // A new lastRing, or the sensor reading "on" right now. The first list after
    // connecting only sets the baseline, unless what it carries is seconds old
    // (a ring that arrived while this server was reconnecting).
    const changed = before === undefined
      ? Number.isFinite(at) && now - at < FRESH_MS
      : b.lastRing !== before && Number.isFinite(at) && now - at < FRESH_MS
    if (!changed && !b.ringing) continue
    const last = heard.get(b.id) ?? 0
    if (now - last < REPEAT_MS) continue
    heard.set(b.id, now)
    const r = ring(b, Number.isFinite(at) ? new Date(at).toISOString() : new Date(now).toISOString())
    if (r) rings.push(r)
  }
  bells = list
  return rings
}

function ringFor(b: Doorbell, at: string, extra: Partial<DoorbellRing> = {}): DoorbellRing {
  return {
    id: Math.random().toString(36).slice(2, 10),
    bell: b.id, name: b.name, at,
    hasLive: !!b.live, hasSnapshot: !!b.snapshot,
    canGate: !!b.unlockGate, canDoor: !!b.unlockDoor,
    settings: readDoorbellSettings(),
    ...extra,
  }
}

function ring(b: Doorbell, at: string): DoorbellRing | null {
  const s = readDoorbellSettings()
  recent.unshift({ name: b.name, at, announced: s.enabled })
  recent.length = Math.min(recent.length, 20)
  console.log(`[doorbell] ${b.name} rang at ${at}${s.enabled ? '' : ' (announcements off)'}`)
  if (!s.enabled) return null
  const r = ringFor(b, at)
  broadcast('doorbell', { ring: r })
  return r
}

/** Settings → "Try a ring": the first doorbell, announced as a test. */
export function testRing(): DoorbellRing | null {
  const b = bells[0]
  if (!b) return null
  const r = ringFor(b, new Date().toISOString(), { test: true })
  recent.unshift({ name: b.name, at: r.at, announced: true, test: true })
  recent.length = Math.min(recent.length, 20)
  broadcast('doorbell', { ring: r })
  return r
}

/** "Show me the door" — the camera, no announcement. */
export function showDoor(name?: string): DoorbellRing | null {
  const want = (name ?? '').toLowerCase().trim()
  const b = (want && bells.find(x => x.name.toLowerCase().includes(want))) || bells[0]
  if (!b) return null
  const r = ringFor(b, new Date().toISOString(), { manual: true })
  broadcast('doorbell', { ring: r })
  return r
}

export function lastRingSummary(): string {
  if (!doorbellConfigured()) return 'No doorbell is connected to the dashboard.'
  if (!bells.length) return connected ? 'Smart Calendar reports no doorbell.' : `The doorbell feed is not connected${lastError ? ` (${lastError})` : ''}.`
  return bells.map(b => `${b.name}: ${b.lastRing ? `last rang ${b.lastRing}` : 'no ring in the last day'}`).join('; ')
}

let backoff = 5_000
let stopped = false

async function connectOnce(): Promise<void> {
  const ctrl = new AbortController()
  // No byte for 70 s (Smart Calendar pings every 25 s) means the stream is dead.
  let idle: NodeJS.Timeout | undefined
  const poke = () => { clearTimeout(idle); idle = setTimeout(() => ctrl.abort(), 70_000) }
  try {
    poke()
    const r = await fetch(`${BASE}/api/home/doorbells/live`, { headers: { Accept: 'text/event-stream' }, signal: ctrl.signal })
    if (!r.ok || !r.body) throw new Error(r.status === 503 ? 'Smart Calendar has no Home Assistant connection' : `Smart Calendar answered ${r.status}`)
    connected = true; lastError = null; connectedAt = new Date().toISOString(); backoff = 5_000
    console.log(`[doorbell] listening to ${BASE}`)
    broadcast('doorbell', { status: true })
    const reader = r.body.getReader()
    const dec = new TextDecoder()
    let buf = ''
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      poke()
      buf += dec.decode(value, { stream: true })
      let i: number
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const frame = buf.slice(0, i); buf = buf.slice(i + 2)
        const data = frame.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).join('')
        if (!data) continue
        try {
          const j = JSON.parse(data) as { doorbells?: unknown }
          if (Array.isArray(j.doorbells)) takeDoorbells(j.doorbells.filter(isBell))
        } catch { /* a malformed frame is skipped, the next list carries everything */ }
      }
    }
    throw new Error('the stream ended')
  } finally {
    clearTimeout(idle)
    ctrl.abort()
  }
}

function isBell(x: unknown): x is Doorbell {
  const b = x as Record<string, unknown>
  return !!b && typeof b['id'] === 'string' && typeof b['name'] === 'string'
}

export function startDoorbell(): void {
  if (!BASE) return
  const loop = async () => {
    while (!stopped) {
      try { await connectOnce() } catch (err) {
        const msg = (err as Error).name === 'AbortError' ? 'the stream went quiet' : (err as Error).message
        if (connected || lastError !== msg) console.warn(`[doorbell] ${msg}; retrying in ${Math.round(backoff / 1000)} s`)
        lastError = msg
      }
      if (connected) { connected = false; broadcast('doorbell', { status: false }) }
      await new Promise(ok => setTimeout(ok, backoff))
      backoff = Math.min(backoff * 2, 60_000)
    }
  }
  void loop()
}

// ── Pass-through to Smart Calendar, by doorbell id only ──────────────────────

export function bellById(id: string): Doorbell | undefined { return bells.find(b => b.id === id) }

export function upstream(pathname: string): string { return `${BASE}${pathname}` }

export { LIVE_MAX_MS }
