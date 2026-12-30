// Picture of the day: Draw paints the rest-mode backdrop overnight.
//
// Once a day, in a window that starts at `hour` (4 AM by default) in the
// kiosk's own time zone (nudges.ts's, since the container's clock is UTC), and
// only while the render queue is empty, this queues ONE ordinary render through
// startImage(). The request is built from three things the dashboard already
// knows: the day's weather (the keyless Open-Meteo timeline), the season and any
// holiday, and a title from the Watch/Play list that is in progress. The style
// is picked from the installed drawing styles, weighted by how often each one's
// pictures were kept rather than skipped, so the taps slowly say which models
// Daniel likes without anyone filling in a form.
//
// Four choices are deliberate:
//
//  - It is a normal render. Same queue, same style settings, same prompt
//    improver with whatever way of asking is chosen in the Draw panel: nothing
//    here writes or changes the improver's instructions. The picture is a
//    normal gallery entry, so it can be opened, redrawn or animated.
//  - It never competes. A job only starts when nothing is queued or drawing,
//    and a GPU box that does not answer is waited for (inside the window)
//    rather than counted as a failure.
//  - Skip deletes the picture. Keeping it in the gallery would leave a picture
//    nobody wanted behind every skipped morning.
//  - The tally outlives the history. The day list is capped; the per-style
//    kept/skipped counts are what the weighting reads, so they are kept apart.

import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import {
  forgetImage, getJob, imagesEnabled, listImages, pendingJobs, startImage, styleLabel,
} from './image'
import { usableDrawStyles } from './image-plan'
import { serviceUrlSettled } from './ai-devices'
import { localParts, nudgeTimeZone } from './nudges'
import { readMedia } from './routes/dashboard-tools'
import { broadcast } from './routes/system'

const PORT = Number(process.env['PORT'] ?? 3001)
const LOOPBACK = `http://127.0.0.1:${PORT}`
const TICK_MS = Number(process.env['DAILY_PICTURE_TICK_MS'] ?? 60_000)
/** How long after `hour` a picture may still be started. */
const WINDOW_HOURS = 3
/** Real failures (the box answered and the render failed) before the day is given up on. */
const MAX_ATTEMPTS = 2
const MAX_ENTRIES = 60

// ── types ───────────────────────────────────────────────────────────────────

export interface DailySettings {
  on:       boolean
  /** Local hour the window opens, 0-23. */
  hour:     number
  /** The wall is a portrait screen; a computer is landscape. */
  shape:    'portrait' | 'landscape'
  /** Styles it may choose from. Empty = every installed drawing style. */
  models:   string[]
  weather:  boolean
  season:   boolean
  watching: boolean
  /** How dark the veil over the picture is, 0-0.8, so the corners stay readable. */
  dim:      number
}

export const DEFAULT_DAILY: DailySettings = {
  on: true, hour: 4, shape: 'portrait', models: [], weather: true, season: true, watching: true, dim: 0.45,
}

export type DailyVerdict = 'kept' | 'skipped'

export interface DailyEntry {
  /** Local date it was painted for, YYYY-MM-DD. */
  day:        string
  jobId:      string
  status:     'drawing' | 'ready' | 'failed'
  style:      string
  styleLabel: string
  /** What was asked for, before the improver. */
  request:    string
  /** What went into it, in words: "Rain today", "Winter", "Frieren". */
  theme:      string[]
  /** The prompt the sampler got (the improver's rewrite when it ran). */
  prompt?:    string
  imageId?:   string
  file?:      string
  width?:     number
  height?:    number
  error?:     string
  attempts:   number
  verdict?:   DailyVerdict
  verdictAt?: string
  at:         string
}

interface Tally { label: string; kept: number; skipped: number }

interface State {
  entries: DailyEntry[]
  tally:   Record<string, Tally>
  /** Why today's picture has not started yet, when it is waiting on something. */
  waiting: string
  lastAttemptAt: number
}

// ── storage ─────────────────────────────────────────────────────────────────

function cacheDir(): string {
  const dir = process.env['CACHE_DIR'] ?? '/tmp/touchsphere-cache'
  try { fs.mkdirSync(dir, { recursive: true }) } catch { /* exists */ }
  return dir
}
const settingsFile = () => path.join(cacheDir(), 'daily-picture.json')
const stateFile    = () => path.join(cacheDir(), 'daily-picture-state.json')

function writeAtomic(file: string, data: unknown): void {
  const tmp = `${file}.tmp-${process.pid}`
  try { fs.writeFileSync(tmp, JSON.stringify(data, null, 2)); fs.renameSync(tmp, file) }
  catch (err) { try { fs.unlinkSync(tmp) } catch { /* nothing */ } console.error('[daily-picture] write failed:', err) }
}
function readJson(file: string): unknown {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null }
}

export function cleanDailySettings(raw: unknown, d: DailySettings = DEFAULT_DAILY): DailySettings {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<DailySettings>
  const bool = (v: unknown, x: boolean) => typeof v === 'boolean' ? v : x
  const hour = Number(r.hour)
  const dim = Number(r.dim)
  return {
    on:       bool(r.on, d.on),
    hour:     Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : d.hour,
    shape:    r.shape === 'landscape' || r.shape === 'portrait' ? r.shape : d.shape,
    models:   Array.isArray(r.models)
      ? [...new Set(r.models.filter((m): m is string => typeof m === 'string' && m.length > 0 && m.length <= 200))].slice(0, 40)
      : d.models,
    weather:  bool(r.weather, d.weather),
    season:   bool(r.season, d.season),
    watching: bool(r.watching, d.watching),
    dim:      Number.isFinite(dim) ? Math.max(0, Math.min(0.8, Math.round(dim * 100) / 100)) : d.dim,
  }
}

export function readDailySettings(): DailySettings {
  return cleanDailySettings(readJson(settingsFile()))
}

export function writeDailySettings(patch: Partial<DailySettings>): DailySettings {
  const next = cleanDailySettings({ ...readDailySettings(), ...patch })
  writeAtomic(settingsFile(), next)
  push()
  return next
}

let state: State = loadState()

function loadState(): State {
  const raw = readJson(stateFile()) as Partial<State> | null
  const entries = Array.isArray(raw?.entries)
    ? raw!.entries.filter((e): e is DailyEntry => !!e && typeof e === 'object' && typeof e.day === 'string' && typeof e.jobId === 'string')
    : []
  const tally: Record<string, Tally> = {}
  if (raw?.tally && typeof raw.tally === 'object') {
    for (const [k, v] of Object.entries(raw.tally)) {
      if (v && typeof v === 'object') {
        tally[k] = {
          label: typeof v.label === 'string' ? v.label : styleLabel(k),
          kept: Math.max(0, Number(v.kept) || 0),
          skipped: Math.max(0, Number(v.skipped) || 0),
        }
      }
    }
  }
  // A restart forgets every job: a picture still "drawing" will never finish.
  for (const e of entries) {
    if (e.status === 'drawing') { e.status = 'failed'; e.error = 'the server restarted while it was drawing' }
  }
  return { entries: entries.slice(0, MAX_ENTRIES), tally, waiting: '', lastAttemptAt: 0 }
}

function saveState(): void {
  writeAtomic(stateFile(), { entries: state.entries, tally: state.tally })
}

/** For the test: start again from what is on disk. */
export function reloadDailyState(): void { state = loadState() }

// ── the day ─────────────────────────────────────────────────────────────────

const pad = (n: number) => String(n).padStart(2, '0')
export function localDay(d = new Date()): string {
  const p = localParts(d)
  return `${p.y}-${pad(p.mo)}-${pad(p.day)}`
}

/** True inside [hour, hour + WINDOW_HOURS), wrapping past midnight. */
export function inWindow(hour: number, at = new Date()): boolean {
  const p = localParts(at)
  const since = (p.h - hour + 24) % 24
  return since < WINDOW_HOURS
}

/** A stable number for the day, so one day's choices do not change between ticks. */
function dayHash(day: string, salt: string): number {
  return crypto.createHash('sha1').update(`${day}:${salt}`).digest().readUInt32BE(0)
}

// ── what the picture is about ───────────────────────────────────────────────

const SCENES = [
  'a quiet lake surrounded by hills',
  'a small mountain village',
  'a city seen from a rooftop',
  'a winding forest path',
  'a seaside town',
  'a wide field of flowers',
  'a train crossing a valley',
  'an old bridge over a river',
  'a lighthouse on a rocky coast',
  'a hillside temple above the clouds',
  'a cosy street of small shops',
  'a garden with a stone path',
]

function season(mo: number, day: number, south: boolean): { name: string; words: string; holiday?: string } {
  // Holidays first: they are the most specific thing the day can be about.
  if (mo === 12 && day === 31) return { name: "New Year's Eve", words: "on New Year's Eve, with fireworks far away in the night sky", holiday: "New Year's Eve" }
  if (mo === 1 && day === 1) return { name: "New Year's Day", words: "on New Year's Day, fresh and bright", holiday: "New Year's Day" }
  if (mo === 12 && (day === 24 || day === 25)) return { name: 'Christmas', words: 'at Christmas, with warm lights in the windows', holiday: 'Christmas' }
  if (mo === 10 && day === 31) return { name: 'Halloween', words: 'on Halloween, with glowing pumpkins', holiday: 'Halloween' }
  if (mo === 2 && day === 14) return { name: "Valentine's Day", words: "on Valentine's Day, soft pinks and reds", holiday: "Valentine's Day" }
  const north = [
    { name: 'Winter', words: 'in winter' },
    { name: 'Spring', words: 'in spring, with blossoms' },
    { name: 'Summer', words: 'in summer, long warm light' },
    { name: 'Autumn', words: 'in autumn, red and gold leaves' },
  ]
  const i = Math.floor((mo % 12) / 3) // Dec-Feb 0, Mar-May 1, Jun-Aug 2, Sep-Nov 3
  return north[south ? (i + 2) % 4 : i]!
}

interface Slot { offset_min: number; weather_code: number; temp: number; is_day: boolean }

/** WMO weather code in words, for a picture. */
function weatherWords(code: number): { name: string; words: string } {
  if (code >= 95) return { name: 'Storms today', words: 'under a dramatic stormy sky' }
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return { name: 'Snow today', words: 'with snow falling softly' }
  if ((code >= 51 && code <= 67) || (code >= 80 && code <= 82)) return { name: 'Rain today', words: 'in gentle rain, wet reflections everywhere' }
  if (code === 45 || code === 48) return { name: 'Fog today', words: 'in soft morning fog' }
  if (code === 3) return { name: 'Cloudy today', words: 'under a soft grey overcast sky' }
  if (code === 1 || code === 2) return { name: 'Some clouds today', words: 'with a few drifting clouds' }
  return { name: 'Clear today', words: 'under a clear bright sky' }
}

async function todaysWeather(): Promise<{ name: string; words: string } | null> {
  const lat = parseFloat(process.env['DEFAULT_LAT'] ?? ''), lon = parseFloat(process.env['DEFAULT_LON'] ?? '')
  if (!isFinite(lat) || !isFinite(lon)) return null
  try {
    const res = await fetch(`${LOOPBACK}/api/weather/timeline?lat=${lat}&lon=${lon}`, { signal: AbortSignal.timeout(10_000) })
    if (!res.ok) return null
    const slots = await res.json() as Slot[]
    if (!Array.isArray(slots)) return null
    // The daylight hours still ahead today: that is what "today's weather" means at 4 AM.
    const day = slots.filter(s => s.offset_min >= 0 && s.offset_min <= 16 * 60 && s.is_day)
    if (!day.length) return null
    // The most notable weather wins over the most common: one rainy afternoon makes a rainy day.
    const rank = (c: number) => c >= 95 ? 6 : (c >= 71 && c <= 77) || c === 85 || c === 86 ? 5 : (c >= 51 && c <= 67) || (c >= 80 && c <= 82) ? 4 : c === 45 || c === 48 ? 3 : c === 3 ? 2 : c >= 1 ? 1 : 0
    const counts = new Map<number, number>()
    for (const s of day) counts.set(rank(s.weather_code), (counts.get(rank(s.weather_code)) ?? 0) + 1)
    // Notable only when it lasts at least two hours; otherwise the most common.
    const notable = [...counts.entries()].filter(([r, n]) => r >= 3 && n >= 2).sort((a, b) => b[0] - a[0])[0]
    const pick = notable ?? [...counts.entries()].sort((a, b) => b[1] - a[1])[0]!
    const code = day.find(s => rank(s.weather_code) === pick[0])!.weather_code
    return weatherWords(code)
  } catch { return null }
}

function watchingTitle(day: string): string | null {
  try {
    const live = readMedia().filter(m => m.status === 'in_progress' && m.title)
    if (!live.length) return null
    const starred = live.filter(m => m.starred)
    const pool = starred.length ? starred : live
    return pool[dayHash(day, 'watching') % pool.length]!.title
  } catch { return null }
}

export interface DailyRequest { request: string; theme: string[] }

/** What tonight's picture asks for, before the prompt improver sees it. */
export async function buildRequest(day: string, s = readDailySettings(), at = new Date()): Promise<DailyRequest> {
  const p = localParts(at)
  const south = parseFloat(process.env['DEFAULT_LAT'] ?? '') < 0
  const theme: string[] = []
  const bits: string[] = []

  const title = s.watching ? watchingTitle(day) : null
  const scene = SCENES[dayHash(day, 'scene') % SCENES.length]!
  if (title) {
    bits.push(`A quiet, beautiful place from the world of ${title}: ${scene}`)
    theme.push(title)
  } else {
    bits.push(`A quiet, beautiful scene: ${scene}`)
  }
  if (s.season) {
    const se = season(p.mo, p.day, south)
    bits.push(se.words)
    theme.push(se.name)
  }
  if (s.weather) {
    const w = await todaysWeather()
    if (w) { bits.push(w.words); theme.push(w.name) }
  }
  const request = `${bits.join(', ')}. A calm wallpaper for a wall screen: rich colour, soft light, open space in the middle, no text, no logos, no frame.`
  return { request, theme }
}

// ── which model ─────────────────────────────────────────────────────────────

/** How much a style is liked: kept share, with one kept and one skipped assumed so a new style gets a fair chance. */
export function likeScore(t: Tally | undefined): number {
  const kept = t?.kept ?? 0, skipped = t?.skipped ?? 0
  return (kept + 1) / (kept + skipped + 2)
}

/** Weighted pick: liked styles come up more often, an unknown one still gets its turn. */
export function chooseStyle(pool: string[], tally: Record<string, Tally>, yesterday: string, rand = Math.random()): string {
  if (!pool.length) return ''
  const weights = pool.map(id => {
    let w = likeScore(tally[id]) ** 2
    if (pool.length > 1 && id === yesterday) w *= 0.4 // something new tomorrow, mostly
    return w
  })
  const total = weights.reduce((a, b) => a + b, 0)
  let x = rand * total
  for (let i = 0; i < pool.length; i++) { x -= weights[i]!; if (x <= 0) return pool[i]! }
  return pool[pool.length - 1]!
}

async function stylePool(s: DailySettings): Promise<string[]> {
  const usable = (await usableDrawStyles().catch(() => [])).map(x => x.id)
  if (!s.models.length) return usable
  const chosen = usable.filter(id => s.models.includes(id))
  return chosen.length ? chosen : usable
}

// ── running it ──────────────────────────────────────────────────────────────

async function boxAnswers(): Promise<boolean> {
  try {
    const base = await serviceUrlSettled('image')
    if (!base) return false
    const res = await fetch(`${base}/system_stats`, { signal: AbortSignal.timeout(6000) })
    return res.ok
  } catch { return false }
}

function todayEntry(day: string): DailyEntry | undefined {
  return state.entries.find(e => e.day === day)
}

let busy = false

/**
 * Start today's picture now. `force` skips the window and the idle check and
 * replaces today's entry, for "Paint one now".
 */
export async function paintNow(opts: { force?: boolean; at?: Date } = {}): Promise<{ ok: boolean; why: string; entry?: DailyEntry }> {
  if (busy) return { ok: false, why: 'already starting one' }
  busy = true
  try {
    const at = opts.at ?? new Date()
    const s = readDailySettings()
    if (!imagesEnabled()) return { ok: false, why: 'no picture machine is set up' }
    const day = localDay(at)
    const existing = todayEntry(day)
    if (existing?.status === 'drawing') return { ok: false, why: 'today’s picture is already being drawn', entry: existing }
    if (!opts.force && pendingJobs().length > 0) { state.waiting = 'waiting for the picture machine to finish other work'; return { ok: false, why: state.waiting } }
    if (!(await boxAnswers())) { state.waiting = 'the picture machine is not answering'; push(); return { ok: false, why: state.waiting } }
    const pool = await stylePool(s)
    if (!pool.length) { state.waiting = 'no drawing model is installed'; push(); return { ok: false, why: state.waiting } }

    const yesterday = state.entries.find(e => e.day !== day)?.style ?? ''
    const style = chooseStyle(pool, state.tally, yesterday)
    const { request, theme } = await buildRequest(day, s, at)
    const [width, height] = s.shape === 'landscape' ? [1216, 832] : [832, 1216]
    const job = startImage({ prompt: request, model: style, width, height })
    const entry: DailyEntry = {
      day, jobId: job.id, status: job.status === 'failed' ? 'failed' : 'drawing', style, styleLabel: styleLabel(style),
      request, theme, attempts: (opts.force ? 0 : existing?.attempts ?? 0) + 1, at: new Date().toISOString(),
      ...(job.status === 'failed' ? { error: job.error ?? 'could not start' } : {}),
    }
    // A forced repaint of a day that already had one: the old picture goes,
    // unless it was kept, in which case it stays in the gallery and its vote stands.
    if (existing && opts.force && existing.imageId && existing.verdict !== 'kept') forgetImage(existing.imageId)
    if (existing && existing.verdict) unvote(existing)
    state.entries = [entry, ...state.entries.filter(e => e.day !== day)].slice(0, MAX_ENTRIES)
    state.waiting = ''
    state.lastAttemptAt = Date.now()
    saveState()
    push()
    console.log(`[daily-picture] ${day}: drawing with ${entry.styleLabel} — ${request}`)
    if (entry.status === 'drawing') follow(entry)
    return { ok: entry.status === 'drawing', why: entry.error ?? 'drawing', entry }
  } finally {
    busy = false
  }
}

const following = new Set<string>()
function follow(e: DailyEntry): void {
  if (following.has(e.jobId)) return
  following.add(e.jobId)
  const iv = setInterval(() => {
    const job = getJob(e.jobId)
    if (!job) { finishEntry(e, 'failed', 'the render disappeared'); stop(); return }
    if (job.status === 'ready') {
      e.imageId = job.id
      const stored = listImages().find(x => x.id === job.id)
      e.file = stored?.file ?? `${job.id}.png`
      e.width = stored?.width ?? job.width
      e.height = stored?.height ?? job.height
      e.prompt = job.prompt
      finishEntry(e, 'ready')
      stop()
    } else if (job.status === 'failed' || job.status === 'cancelled') {
      finishEntry(e, 'failed', job.error ?? (job.status === 'cancelled' ? 'taken out of the queue' : 'failed'))
      stop()
    }
  }, 2000)
  const stop = () => { clearInterval(iv); following.delete(e.jobId) }
}

function finishEntry(e: DailyEntry, status: 'ready' | 'failed', error?: string): void {
  e.status = status
  if (error) e.error = error; else delete e.error
  saveState()
  push()
  console.log(`[daily-picture] ${e.day}: ${status}${error ? ` (${error})` : ''}`)
}

async function tick(at = new Date()): Promise<void> {
  const s = readDailySettings()
  if (!s.on || !imagesEnabled()) return
  if (!inWindow(s.hour, at)) { if (state.waiting) { state.waiting = ''; push() } return }
  const e = todayEntry(localDay(at))
  if (e && (e.status !== 'failed' || e.attempts >= MAX_ATTEMPTS)) return
  // A failed render waits a while before its second go.
  if (e?.status === 'failed' && Date.now() - state.lastAttemptAt < 15 * 60_000) return
  await paintNow({ at })
}

// ── Keep / Skip ─────────────────────────────────────────────────────────────

function unvote(e: DailyEntry): void {
  const t = state.tally[e.style]
  if (!t || !e.verdict) return
  if (e.verdict === 'kept') t.kept = Math.max(0, t.kept - 1)
  else t.skipped = Math.max(0, t.skipped - 1)
}

export function vote(day: string, verdict: DailyVerdict): DailyEntry | null {
  const e = state.entries.find(x => x.day === day)
  if (!e || e.status !== 'ready') return null
  if (e.verdict === verdict) return e
  unvote(e)
  e.verdict = verdict
  e.verdictAt = new Date().toISOString()
  const t = state.tally[e.style] ?? (state.tally[e.style] = { label: e.styleLabel, kept: 0, skipped: 0 })
  t.label = e.styleLabel
  if (verdict === 'kept') t.kept++; else t.skipped++
  // Skip means not wanted: the picture leaves the gallery too.
  if (verdict === 'skipped' && e.imageId) forgetImage(e.imageId)
  saveState()
  push()
  return e
}

// ── what the screen reads ───────────────────────────────────────────────────

/** The picture behind the rest screen: the newest one that was not skipped and still exists. */
function backdropEntry(): DailyEntry | null {
  const have = new Set(listImages().map(x => x.id))
  return state.entries.find(e => e.status === 'ready' && e.verdict !== 'skipped' && e.imageId && have.has(e.imageId)) ?? null
}

export function dailyView() {
  const s = readDailySettings()
  const day = localDay()
  const backdrop = s.on ? backdropEntry() : null
  const likes = Object.entries(state.tally)
    .map(([id, t]) => ({ style: id, label: t.label, kept: t.kept, skipped: t.skipped, score: likeScore(t) }))
    .filter(x => x.kept + x.skipped > 0)
    .sort((a, b) => b.score - a.score || (b.kept + b.skipped) - (a.kept + a.skipped))
  return {
    settings: s,
    timeZone: nudgeTimeZone(),
    day,
    today: todayEntry(day) ?? null,
    backdrop: backdrop ? {
      day: backdrop.day, imageId: backdrop.imageId!, url: `/api/image/file/${backdrop.file}`,
      style: backdrop.style, styleLabel: backdrop.styleLabel, theme: backdrop.theme, verdict: backdrop.verdict ?? null,
      width: backdrop.width, height: backdrop.height,
    } : null,
    waiting: state.waiting,
    likes,
    history: state.entries.slice(0, 14),
  }
}

function push(): void {
  try { broadcast('daily-picture', dailyView()) } catch { /* no clients */ }
}

export function startDailyPicture(): void {
  // Resume following a picture a previous tick started (none after a restart; see loadState).
  for (const e of state.entries) if (e.status === 'drawing') follow(e)
  setInterval(() => { void tick().catch(err => console.error('[daily-picture] tick failed:', err)) }, TICK_MS).unref()
}
