// Check-ins — the assistant speaking first.
//
// Everything else the assistant says is an answer. This is the one place she
// opens a conversation herself: "welcome back, you have a meeting at 11 and two
// overdue tasks, want me to go through them?", a heads-up before a meeting, a
// nudge to take a break. It is built to be practical before it is clever, and
// three rules carry most of that:
//
//  1. ONLY WHEN SOMEONE IS THERE. The desk sensor decides (presence.ts). With
//     no sensor, a touch on the kiosk in the last few minutes counts instead.
//     Talking to an empty room is not a feature.
//  2. NEVER IN THE WAY. The server only proposes; the KIOSK decides when to
//     say it, because only the kiosk knows whether a panel is open, a video is
//     playing, the keyboard is up or a finger touched the glass seconds ago —
//     and that is exactly what must not leave the device. A check-in waits for
//     a free moment and quietly expires if none comes; an urgent one is shown
//     as a silent banner instead of being spoken over whatever is on screen.
//  3. COUNTS, NOT CONTENTS. What is said out loud is heard by anyone in the
//     room, so mail is a number, never a sender or a subject; a Claude session
//     is the computer it is on, never its title (text another model wrote);
//     meeting titles are said only while `sayNames` is on. Nothing here goes
//     to a language model unless the user answers, and then only the sentence
//     she said, as a turn in that conversation.
//
// The lines themselves are templates, not model output: they are instant,
// cannot hallucinate a meeting, and cost nothing on a GPU that may be drawing.
// Her persona takes over from the first reply.
//
// Rate rules: quiet hours, locked mode, a snooze, at most one check-in every
// `minGapMin` (an urgent one may come sooner), nothing said twice (by key, for
// a day), and in rest mode only the urgent kind.

import { askSpeech, askSummary, onAskEvents, readAskSettings } from './agents-asks'
import fs from 'fs'
import path from 'path'
import { broadcast, kioskCount } from './routes/system'
import { presenceState, onPresenceFlip } from './presence'
import { agentsView } from './agents'

const PORT = process.env['PORT'] ?? '3001'
const LOOPBACK = `http://127.0.0.1:${PORT}`
const TICK_MS = 60_000

// ── types ───────────────────────────────────────────────────────────────────

export type NudgeLevel = 'off' | 'important' | 'helpful'
export type NudgeSource = 'arrival' | 'calendar' | 'claude' | 'break' | 'weather' | 'test'
export type NudgeUrgency = 'urgent' | 'normal'

export interface NudgeSettings {
  level: NudgeLevel
  /** HH:MM, local time. Equal values = no quiet hours. */
  quietFrom: string
  quietTo: string
  /** Say meeting titles out loud. Off: "something on your calendar". */
  sayNames: boolean
  /** Minutes between two check-ins (an urgent one may come after 5). */
  minGapMin: number
  /** Minutes away before coming back counts as "welcome back". */
  arrivalAfterMin: number
  /** Minutes at the desk before a break is suggested (helpful level). 0 = never. */
  breakAfterMin: number
  /** Minutes of warning before a calendar event. 0 = none. */
  meetingLeadMin: number
  sources: { calendar: boolean; tasks: boolean; mail: boolean; claude: boolean; weather: boolean; breaks: boolean }
  /** ISO time until which nothing is said; null = not snoozed. */
  snoozeUntil: string | null
  /** IANA zone the clocks go by; '' = the one the screens report. */
  timeZone: string
}

export interface Nudge {
  id: string
  /** Dedupe key: the same key is never said twice in DEDUPE_MS. */
  key: string
  source: NudgeSource
  urgency: NudgeUrgency
  /** What she says. */
  text: string
  /** Short, for the silent banner. */
  short: string
  /** Why she is saying it, for Settings → Check-ins. Never spoken. */
  why: string
  /** Open the mic afterwards for an answer. */
  followUp: boolean
  createdAt: number
  expiresAt: number
}

export type NudgeOutcome = 'said' | 'shown' | 'expired' | 'busy' | 'dropped'
export interface NudgeLogEntry { at: number; source: NudgeSource; text: string; why: string; outcome: NudgeOutcome; note?: string }

export const DEFAULT_NUDGE_SETTINGS: NudgeSettings = {
  level: 'important',
  quietFrom: '22:00',
  quietTo: '08:00',
  sayNames: true,
  minGapMin: 20,
  arrivalAfterMin: 30,
  breakAfterMin: 90,
  meetingLeadMin: 10,
  sources: { calendar: true, tasks: true, mail: true, claude: true, weather: true, breaks: true },
  snoozeUntil: null,
  timeZone: '',
}

// ── storage ─────────────────────────────────────────────────────────────────

function cacheDir(): string {
  const dir = process.env['CACHE_DIR'] ?? '/tmp/touchsphere-cache'
  try { fs.mkdirSync(dir, { recursive: true }) } catch { /* exists */ }
  return dir
}
const settingsFile = () => path.join(cacheDir(), 'nudges.json')
const stateFile    = () => path.join(cacheDir(), 'nudges-state.json')

function writeAtomic(file: string, data: unknown): void {
  const tmp = `${file}.tmp-${process.pid}`
  try { fs.writeFileSync(tmp, JSON.stringify(data, null, 2)); fs.renameSync(tmp, file) }
  catch (err) { try { fs.unlinkSync(tmp) } catch { /* nothing */ } console.error('[nudges] write failed:', err) }
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/
const clampInt = (v: unknown, lo: number, hi: number, dflt: number) => {
  const n = Number(v)
  return Number.isFinite(n) ? Math.max(lo, Math.min(hi, Math.round(n))) : dflt
}

/** Bad or missing fields fall back to `d` (the defaults, or the current settings for a patch). */
export function cleanSettings(raw: Partial<NudgeSettings> | null | undefined, d: NudgeSettings = DEFAULT_NUDGE_SETTINGS): NudgeSettings {
  const r = raw ?? {}
  const src = (r.sources ?? {}) as Partial<NudgeSettings['sources']>
  const bool = (v: unknown, dflt: boolean) => typeof v === 'boolean' ? v : dflt
  const snooze = typeof r.snoozeUntil === 'string' && !Number.isNaN(Date.parse(r.snoozeUntil)) ? r.snoozeUntil : null
  return {
    level: r.level === 'off' || r.level === 'important' || r.level === 'helpful' ? r.level : d.level,
    quietFrom: typeof r.quietFrom === 'string' && HHMM.test(r.quietFrom) ? r.quietFrom : d.quietFrom,
    quietTo:   typeof r.quietTo   === 'string' && HHMM.test(r.quietTo)   ? r.quietTo   : d.quietTo,
    sayNames: bool(r.sayNames, d.sayNames),
    minGapMin:       clampInt(r.minGapMin, 5, 240, d.minGapMin),
    arrivalAfterMin: clampInt(r.arrivalAfterMin, 5, 720, d.arrivalAfterMin),
    breakAfterMin:   clampInt(r.breakAfterMin, 0, 480, d.breakAfterMin),
    meetingLeadMin:  clampInt(r.meetingLeadMin, 0, 60, d.meetingLeadMin),
    sources: {
      calendar: bool(src.calendar, d.sources.calendar), tasks: bool(src.tasks, d.sources.tasks), mail: bool(src.mail, d.sources.mail),
      claude: bool(src.claude, d.sources.claude), weather: bool(src.weather, d.sources.weather), breaks: bool(src.breaks, d.sources.breaks),
    },
    snoozeUntil: snooze && Date.parse(snooze) > Date.now() ? snooze : null,
    timeZone: r.timeZone === '' ? '' : typeof r.timeZone === 'string' && r.timeZone.length <= 64 && validTz(r.timeZone) ? r.timeZone : d.timeZone,
  }
}

export function readNudgeSettings(): NudgeSettings {
  try { return cleanSettings(JSON.parse(fs.readFileSync(settingsFile(), 'utf8')) as Partial<NudgeSettings>) }
  catch { return cleanSettings(null) }
}

export function writeNudgeSettings(patch: Partial<NudgeSettings>): NudgeSettings {
  const cur = readNudgeSettings()
  const next = cleanSettings({ ...cur, ...patch, sources: { ...cur.sources, ...(patch.sources ?? {}) } }, cur)
  writeAtomic(settingsFile(), next)
  console.log(`[nudges] settings: level=${next.level} quiet=${next.quietFrom}-${next.quietTo}${next.snoozeUntil ? ` snoozed until ${next.snoozeUntil}` : ''}`)
  // A level or snooze change can make the waiting check-in wrong.
  if (pending && !gate(pending.urgency, Date.now(), readNudgeSettings(), pending.source).ok) dropPending('settings changed')
  broadcastView()
  return next
}

/** "be quiet for an hour". 0 = lift the snooze. */
export function snoozeNudges(minutes: number): NudgeSettings {
  const m = Math.max(0, Math.min(24 * 60, Math.round(minutes)))
  return writeNudgeSettings({ snoozeUntil: m > 0 ? new Date(Date.now() + m * 60_000).toISOString() : null })
}

// What survives a restart: when she last spoke, what she has already said,
// and the log Settings shows. Small on purpose.
interface RunState { lastSaidAt: number; said: Record<string, number>; log: NudgeLogEntry[]; arrivalDay: string; tz: string }
const DEDUPE_MS = 24 * 3600_000
const LOG_MAX = 60
let run: RunState = { lastSaidAt: 0, said: {}, log: [], arrivalDay: '', tz: '' }
let loaded = false
function loadRun(): void {
  if (loaded) return
  loaded = true
  try {
    const raw = JSON.parse(fs.readFileSync(stateFile(), 'utf8')) as Partial<RunState>
    run = {
      lastSaidAt: Number(raw.lastSaidAt) || 0,
      said: raw.said && typeof raw.said === 'object' ? raw.said : {},
      log: Array.isArray(raw.log) ? raw.log.slice(-LOG_MAX) : [],
      arrivalDay: typeof raw.arrivalDay === 'string' ? raw.arrivalDay : '',
      tz: typeof raw.tz === 'string' && validTz(raw.tz) ? raw.tz : '',
    }
  } catch { /* first run */ }
}
function saveRun(): void {
  const now = Date.now()
  for (const [k, t] of Object.entries(run.said)) if (now - t > DEDUPE_MS) delete run.said[k]
  run.log = run.log.slice(-LOG_MAX)
  writeAtomic(stateFile(), run)
}

// ── time helpers ────────────────────────────────────────────────────────────

// The server's clock is UTC in its container, but quiet hours, "good morning",
// "today" and "at 3 PM" are the person's. Their time zone is the kiosk's: the
// browser knows it and reports it (POST /api/nudges/activity {tz}), kept in the
// run state so a restart remembers it. TZ in the env wins when set.
const isUtc = (tz: string) => /^(Etc\/)?(UTC|UCT|GMT|Universal|Zulu)([+-]?0)?$/i.test(tz)
function validTz(tz: string): boolean {
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true } catch { return false }
}
export function nudgeTimeZone(): string {
  loadRun()
  const env = process.env['TZ']
  if (env && validTz(env)) return env
  const chosen = readNudgeSettings().timeZone
  if (chosen) return chosen
  return run.tz || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
}
export function noteTimeZone(tz: unknown): void {
  if (typeof tz !== 'string' || !tz || tz.length > 64 || !validTz(tz)) return
  loadRun()
  // A Pi left on its factory clock says UTC. Once any screen has named a real
  // zone, a UTC report does not undo it.
  if (isUtc(tz) && run.tz && !isUtc(run.tz)) return
  if (run.tz !== tz) { run.tz = tz; saveRun() }
}
/** The wall clock in the person's time zone. */
export function localParts(d: Date = new Date()): { y: number; mo: number; day: number; h: number; m: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: nudgeTimeZone(), hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).formatToParts(d)
  const get = (t: string) => Number(parts.find(p => p.type === t)?.value ?? 0)
  return { y: get('year'), mo: get('month'), day: get('day'), h: get('hour') % 24, m: get('minute') }
}

const minutesOfDay = (d: Date) => { const p = localParts(d); return p.h * 60 + p.m }
const parseHHMM = (s: string) => { const [h, m] = s.split(':').map(Number); return (h ?? 0) * 60 + (m ?? 0) }

export function inQuietHours(s: Pick<NudgeSettings, 'quietFrom' | 'quietTo'>, at = new Date()): boolean {
  const from = parseHHMM(s.quietFrom), to = parseHHMM(s.quietTo), now = minutesOfDay(at)
  if (from === to) return false
  return from < to ? now >= from && now < to : now >= from || now < to
}

function dayKey(d = new Date()): string {
  const p = localParts(d)
  return `${p.y}-${String(p.mo).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`
}

function clock(iso: string): string {
  const { h, m } = localParts(new Date(iso))
  const h12 = h % 12 === 0 ? 12 : h % 12
  return m === 0 ? `${h12} ${h < 12 ? 'AM' : 'PM'}` : `${h12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`
}

function duration(min: number): string {
  const h = Math.floor(min / 60), m = min % 60
  if (h === 0) return `${m} minutes`
  const hs = h === 1 ? 'an hour' : `${h} hours`
  return m < 5 ? hs : `${hs} and ${m} minutes`
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

// ── the gate ────────────────────────────────────────────────────────────────

function appMode(): 'work' | 'rest' | 'locked' {
  try {
    const m = (JSON.parse(fs.readFileSync(path.join(cacheDir(), 'mode.json'), 'utf8')) as { mode?: string }).mode
    return m === 'rest' || m === 'locked' ? m : 'work'
  } catch { return 'work' }
}

/** The last time the kiosk saw a touch, reported by it (no sensor needed). */
let touchedAt = 0
export function noteActivity(touch = true, tz?: unknown): void {
  if (touch) touchedAt = Date.now()
  noteTimeZone(tz)
}

/** Is someone at the kiosk? The sensor when it is live, else a recent touch. */
export function someoneThere(now = Date.now()): { there: boolean; how: string } {
  const p = presenceState()
  if (p.sensor && !p.stale && p.present !== null) return { there: p.present, how: p.present ? 'the desk sensor sees you' : 'the desk sensor says you are away' }
  if (now - touchedAt < 5 * 60_000) return { there: true, how: 'the screen was touched in the last 5 minutes' }
  return { there: false, how: 'no sensor reading and no recent touch' }
}

export function gate(urgency: NudgeUrgency, now = Date.now(), s = readNudgeSettings(), source?: Nudge['source'], ask = false): { ok: boolean; why: string } {
  loadRun()
  // A question from Claude has its own switch (Settings → Check-ins → Claude's questions):
  // check-ins being off, and the gap between two of them, do not hold it back.
  if (s.level === 'off' && !ask) return { ok: false, why: 'Check-ins are off.' }
  if (s.snoozeUntil && Date.parse(s.snoozeUntil) > now) return { ok: false, why: `Snoozed until ${clock(s.snoozeUntil)}.` }
  if (inQuietHours(s, new Date(now))) return { ok: false, why: `Quiet hours (${s.quietFrom} to ${s.quietTo}).` }
  const mode = appMode()
  if (mode === 'locked') return { ok: false, why: 'The screen is locked.' }
  // Rest mode keeps work things (breaks, Claude) quiet, but a welcome back is
  // for whenever you sit down.
  if (mode === 'rest' && urgency !== 'urgent' && source !== 'arrival') return { ok: false, why: 'Rest mode: only urgent things and the welcome back.' }
  if (kioskCount() === 0) return { ok: false, why: 'No kiosk is connected.' }
  const who = someoneThere(now)
  if (!who.there) return { ok: false, why: `Nobody there (${who.how}).` }
  const gap = (now - run.lastSaidAt) / 60_000
  const need = urgency === 'urgent' ? 5 : s.minGapMin
  if (gap < need && !ask) return { ok: false, why: `Spoke ${Math.round(gap)} min ago; waits ${need} min between check-ins.` }
  return { ok: true, why: `Ready (${who.how}).` }
}

// ── what there is to say ────────────────────────────────────────────────────

async function localGet<T>(p: string, timeoutMs = 8000): Promise<T | null> {
  try {
    const res = await fetch(`${LOOPBACK}${p}`, { signal: AbortSignal.timeout(timeoutMs) })
    if (!res.ok) return null
    return await res.json() as T
  } catch { return null }
}

interface CalEvent { id: string; title: string; start: string; end: string; allDay: boolean }
async function todaysEvents(): Promise<CalEvent[] | null> {
  if (!process.env['CALENDAR_ICAL_URL']) return null
  const j = await localGet<{ events?: CalEvent[] }>('/api/calendar/today')
  return j?.events ?? null
}

interface TaskLite { done: boolean; due: string | null; mine?: boolean }
async function myTaskCounts(): Promise<{ overdue: number; today: number } | null> {
  const j = await localGet<{ tasks?: TaskLite[] }>('/api/notion/tasks', 8000)
  if (!j?.tasks) return null
  const today = dayKey()
  const mine = j.tasks.filter(t => !t.done && t.mine !== false && t.due)
  return {
    overdue: mine.filter(t => t.due!.slice(0, 10) < today).length,
    today:   mine.filter(t => t.due!.slice(0, 10) === today).length,
  }
}

async function primaryUnread(): Promise<number | null> {
  const j = await localGet<{ accounts?: { unread: number; error?: string }[] }>('/api/mail/unread', 8000)
  if (!j?.accounts || j.accounts.length === 0) return null
  return j.accounts.filter(a => !a.error).reduce((n, a) => n + (a.unread || 0), 0)
}

/** Computers with a Claude session waiting for an answer. Machine names only. */
function claudeWaiting(): { machines: string[]; keys: string[] } {
  try {
    const v = agentsView()
    const machines: string[] = [], keys: string[] = []
    for (const m of v.machines) {
      const w = m.sessions.filter(s => !s.jobId && s.state === 'waiting')
      if (w.length) { machines.push(m.machine); keys.push(...w.map(s => s.key)) }
    }
    return { machines, keys }
  } catch { return { machines: [], keys: [] } }
}

interface Slot { dt: number; offset_min: number; rain_chance: number; precip: number }
async function rainSoon(): Promise<{ inMin: number } | null> {
  const lat = parseFloat(process.env['DEFAULT_LAT'] ?? ''), lon = parseFloat(process.env['DEFAULT_LON'] ?? '')
  if (!isFinite(lat) || !isFinite(lon)) return null
  const j = await localGet<{ slots?: Slot[] } | Slot[]>(`/api/weather/timeline?lat=${lat}&lon=${lon}`)
  const slots = Array.isArray(j) ? j : j?.slots
  if (!slots) return null
  const hit = slots.find(s => s.offset_min >= 0 && s.offset_min <= 180 && s.rain_chance >= 0.6 && s.precip >= 0.3)
  return hit ? { inMin: hit.offset_min } : null
}

function names(list: string[]): string {
  if (list.length <= 1) return list[0] ?? ''
  return `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`
}

let seq = 0
function make(n: Omit<Nudge, 'id' | 'createdAt'>): Nudge {
  return { ...n, id: `n${Date.now().toString(36)}${(seq++).toString(36)}`, createdAt: Date.now() }
}

/** "Welcome back" — the one check-in that gathers several things at once. */
export async function buildArrival(awayMin: number, s = readNudgeSettings(), now = new Date()): Promise<Nudge | null> {
  const morning = run.arrivalDay !== dayKey(now)
  const bits: string[] = []
  const why: string[] = [morning ? 'first time at the desk today' : `back after ${duration(awayMin)} away`]
  // Asked all at once: one after the other, a slow Notion or Gmail made the
  // welcome (and "Try one now") take most of a minute.
  const [evP, taskP, mailP, rainP] = [
    s.sources.calendar ? todaysEvents() : Promise.resolve(null),
    s.sources.tasks ? myTaskCounts() : Promise.resolve(null),
    s.sources.mail ? primaryUnread() : Promise.resolve(null),
    s.level === 'helpful' && s.sources.weather ? rainSoon() : Promise.resolve(null),
  ]

  if (s.sources.calendar) {
    const ev = await evP
    const upcoming = (ev ?? []).filter(e => !e.allDay && Date.parse(e.start) > now.getTime()).sort((a, b) => a.start.localeCompare(b.start))
    if (upcoming.length) {
      const first = upcoming[0]!
      const what = s.sayNames ? first.title : 'something'
      bits.push(morning && upcoming.length > 1
        ? `You have ${plural(upcoming.length, 'event')} today, the first is ${what} at ${clock(first.start)}.`
        : `Next up is ${what} at ${clock(first.start)}.`)
      why.push(`${upcoming.length} event(s) left today`)
    }
  }
  if (s.sources.tasks) {
    const t = await taskP
    if (t && (t.overdue || t.today)) {
      const parts = [t.overdue ? `${plural(t.overdue, 'task')} overdue` : '', t.today ? `${t.today} due today` : ''].filter(Boolean)
      bits.push(`You have ${parts.join(' and ')}.`)
      why.push(`tasks: ${t.overdue} overdue, ${t.today} today`)
    }
  }
  if (s.sources.mail) {
    const n = await mailP
    if (n && n > 0) { bits.push(`${plural(n, 'unread email')} in Primary.`); why.push(`${n} unread in Primary`) }
  }
  if (s.sources.claude) {
    const c = claudeWaiting()
    if (c.machines.length) {
      bits.push(`Claude is waiting for you on ${names(c.machines)}.`)
      why.push(`${c.keys.length} Claude session(s) waiting`)
    }
  }
  if (s.level === 'helpful' && s.sources.weather) {
    const r = await rainP
    if (r) { bits.push(r.inMin < 45 ? 'Rain is coming soon, if you are heading out.' : `Rain is likely in about ${duration(Math.round(r.inMin / 15) * 15)}.`); why.push('rain likely within 3 h') }
  }

  const hello = morning ? (localParts(now).h < 12 ? 'Good morning.' : (localParts(now).h >= 18 ? 'Good evening.' : 'Hi.')) : 'Welcome back.'
  if (bits.length === 0) {
    // Nothing to report: on the helpful level she still asks, once.
    if (s.level !== 'helpful') return null
    return make({
      key: `arrival:${dayKey(now)}:${Math.floor(localParts(now).h / 2)}`, source: 'arrival', urgency: 'normal',
      text: `${hello} Anything I can do for you?`, short: hello, why: why.join('; ') + '; nothing new to report',
      followUp: true, expiresAt: now.getTime() + 10 * 60_000,
    })
  }
  const shown = bits.slice(0, 4)
  return make({
    key: `arrival:${dayKey(now)}:${localParts(now).h}`, source: 'arrival', urgency: 'normal',
    text: `${hello} ${shown.join(' ')} Want me to go through any of it?`,
    short: `${hello} ${shown[0]}`,
    why: why.join('; '), followUp: true, expiresAt: now.getTime() + 10 * 60_000,
  })
}

/** The things worth saying on an ordinary tick, most urgent first. */
export async function buildTick(s = readNudgeSettings(), now = new Date()): Promise<Nudge[]> {
  const out: Nudge[] = []
  const t = now.getTime()

  if (s.sources.calendar && s.meetingLeadMin > 0) {
    for (const e of (await todaysEvents()) ?? []) {
      if (e.allDay) continue
      const inMin = Math.round((Date.parse(e.start) - t) / 60_000)
      if (inMin < 1 || inMin > s.meetingLeadMin) continue
      const what = s.sayNames ? e.title : 'Something on your calendar'
      out.push(make({
        key: `cal:${e.id}:${e.start}`, source: 'calendar', urgency: 'urgent',
        text: `Heads up: ${what} starts in ${plural(inMin, 'minute')}, at ${clock(e.start)}.`,
        short: `${what} at ${clock(e.start)}`,
        why: `calendar event in ${inMin} min`, followUp: false,
        expiresAt: Date.parse(e.start),
      }))
    }
  }

  if (s.sources.claude) {
    const c = claudeWaiting()
    if (c.machines.length) {
      out.push(make({
        key: `claude:${[...c.keys].sort().join(',')}`, source: 'claude', urgency: 'normal',
        text: `A Claude session on ${names(c.machines)} is waiting for your answer.`,
        short: `Claude is waiting on ${names(c.machines)}`,
        why: `${c.keys.length} Claude session(s) waiting for you`, followUp: false,
        expiresAt: t + 30 * 60_000,
      }))
    }
  }

  if (s.level === 'helpful' && s.sources.breaks && s.breakAfterMin > 0 && appMode() === 'work') {
    const p = presenceState()
    if (p.sensor && !p.stale && p.present && p.since) {
      const atDesk = Math.round((t - Date.parse(p.since)) / 60_000)
      if (atDesk >= s.breakAfterMin) {
        out.push(make({
          key: `break:${p.since}:${Math.floor(atDesk / s.breakAfterMin)}`, source: 'break', urgency: 'normal',
          text: `You've been at the desk for ${duration(atDesk)}. Want me to set a five-minute break timer?`,
          short: `${duration(atDesk)} at the desk`,
          why: `at the desk for ${atDesk} min without a break`, followUp: true,
          expiresAt: t + 15 * 60_000,
        }))
      }
    }
  }
  return out.sort((a, b) => (a.urgency === b.urgency ? 0 : a.urgency === 'urgent' ? -1 : 1))
}

// ── offering one to the kiosk ───────────────────────────────────────────────

let pending: Nudge | null = null
let claimedBy: string | null = null

function log(n: Nudge, outcome: NudgeOutcome, note?: string): void {
  run.log.push({ at: Date.now(), source: n.source, text: n.text, why: n.why, outcome, ...(note ? { note } : {}) })
  saveRun()
}

function dropPending(note: string): void {
  if (!pending) return
  log(pending, 'dropped', note)
  pending = null; claimedBy = null
  broadcast('nudge', { nudge: null }, 'kiosk')
}

/** Put one up for the kiosk, if the gate allows and it was not said already. */
export function offer(n: Nudge, opts: { force?: boolean; ask?: boolean } = {}): boolean {
  loadRun()
  if (!opts.force) {
    if (run.said[n.key]) return false
    const g = gate(n.urgency, Date.now(), readNudgeSettings(), n.source, opts.ask)
    if (!g.ok) return false
    // An urgent one replaces a waiting ordinary one; otherwise first come.
    // A question from Claude goes first: a computer is waiting on it.
    if (pending && !opts.ask && !(n.urgency === 'urgent' && pending.urgency !== 'urgent')) return false
    if (pending && opts.ask && pending.key.startsWith('ask:')) return false
  }
  if (pending) dropPending('replaced')
  pending = n; claimedBy = null
  run.said[n.key] = Date.now()
  saveRun()
  console.log(`[nudges] offering (${n.source}, ${n.urgency}): "${n.text.slice(0, 120)}" — ${n.why}`)
  broadcast('nudge', { nudge: n }, 'kiosk')
  broadcastView()
  return true
}

/** The kiosk wants to say it. Only one kiosk gets a yes. */
export function claim(id: string, client: string): Nudge | null {
  if (!pending || pending.id !== id) return null
  if (claimedBy && claimedBy !== client) return null
  if (Date.now() > pending.expiresAt) { finish(id, 'expired'); return null }
  claimedBy = client
  return pending
}

/** How it ended, from the kiosk. */
export function finish(id: string, outcome: NudgeOutcome, note?: string): boolean {
  if (!pending || pending.id !== id) return false
  if (outcome === 'said') run.lastSaidAt = Date.now()
  log(pending, outcome, note)
  console.log(`[nudges] ${outcome}${note ? ` (${note})` : ''}: "${pending.text.slice(0, 80)}"`)
  pending = null; claimedBy = null
  broadcast('nudge', { nudge: null }, 'kiosk')
  broadcastView()
  return true
}

export function currentNudge(): Nudge | null {
  if (pending && Date.now() > pending.expiresAt) finish(pending.id, 'expired')
  return pending
}

// ── what Settings shows ─────────────────────────────────────────────────────

export function nudgesView() {
  loadRun()
  const s = readNudgeSettings()
  return {
    settings: s,
    pending: currentNudge(),
    status: gate('normal', Date.now(), s),
    urgentStatus: gate('urgent', Date.now(), s),
    there: someoneThere(),
    timeZone: nudgeTimeZone(),
    localTime: (() => { const p = localParts(); return `${String(p.h).padStart(2, '0')}:${String(p.m).padStart(2, '0')}` })(),
    log: [...run.log].reverse().slice(0, 30),
  }
}
function broadcastView(): void { broadcast('nudges', nudgesView()) }

/** A line for the assistant's system prompt, so "not now" goes to the right tool. */
export function nudgesForPrompt(): string {
  const s = readNudgeSettings()
  if (s.level === 'off') return ''
  return ' CHECK-INS: you sometimes speak first (a "welcome back", a meeting heads-up, a break suggestion). ' +
    'If the user answers one with "not now", "stop", "be quiet for a while" or "stop checking in", call check_ins ' +
    'with the matching action instead of arguing; a plain "no thanks" just ends the conversation.'
}

// ── the loop ────────────────────────────────────────────────────────────────

let ticking = false
async function tick(): Promise<void> {
  if (ticking) return
  ticking = true
  try {
    currentNudge()
    const s = readNudgeSettings()
    if (!gate('urgent', Date.now(), s).ok) return
    for (const n of await buildTick(s)) if (offer(n)) return
    // The day's first welcome. It used to need the sensor to see you sit down,
    // which never happens when you were already there (or the server had just
    // restarted and had no "before" to compare with), so a whole day could pass
    // without one.
    if (run.arrivalDay !== dayKey() && !pending && someoneThere().there && gate('normal', Date.now(), s, 'arrival').ok) {
      const n = await buildArrival(0, s)
      if (n && offer(n)) { run.arrivalDay = dayKey(); saveRun() }
    }
  } catch (err) {
    console.error('[nudges] tick failed:', err)
  } finally { ticking = false }
}

async function arrived(awayMs: number): Promise<void> {
  loadRun()
  const s = readNudgeSettings()
  const awayMin = Math.round(awayMs / 60_000)
  const morning = run.arrivalDay !== dayKey()
  if (!morning && awayMin < s.arrivalAfterMin) return
  // Give the reader a moment: sitting down is not the same as settling in, and
  // a greeting the instant a chair moves is a jump scare.
  await new Promise(r => setTimeout(r, 8_000))
  if (!someoneThere().there || !gate('normal', Date.now(), s, 'arrival').ok) return
  const n = await buildArrival(awayMin, s)
  if (n && offer(n)) { run.arrivalDay = dayKey(); saveRun() }
}

export function startNudges(): void {
  loadRun()
  // Claude asks something on a computer: she reads it out, and the answer goes back (agents-asks.ts).
  onAskEvents({
    added: a => {
      if (!readAskSettings().speak) return
      const n = make({
        key: `ask:${a.id}`, source: 'claude', urgency: 'urgent', text: askSpeech(a),
        short: `Claude on ${a.machine} asks: ${askSummary(a)}`.slice(0, 140),
        why: `Claude on ${a.machine} is waiting for an answer`, followUp: true, expiresAt: a.expiresAt - 3000,
      })
      if (!offer(n, { ask: true })) console.log(`[nudges] Claude's question not read out: ${gate('urgent', Date.now(), readNudgeSettings(), 'claude', true).why}`)
    },
    ended: a => { if (pending?.key === `ask:${a.id}` && !claimedBy) dropPending(a.state === 'answered' ? 'answered on a screen' : 'no longer waiting') },
  })
  onPresenceFlip((present, previousForMs) => {
    if (present && previousForMs > 0) void arrived(previousForMs)
  })
  setTimeout(() => void tick(), 20_000)
  setInterval(() => void tick(), TICK_MS)
  console.log(`[nudges] check-ins: ${readNudgeSettings().level}`)
}

/** Settings' "Try one now": the welcome-back brief, gate bypassed, so its wording can be judged. */
export async function testNudge(): Promise<Nudge> {
  const s = readNudgeSettings()
  const n = (await buildArrival(60, { ...s, level: 'helpful' })) ?? make({
    key: `test:${Date.now()}`, source: 'test', urgency: 'normal', text: 'This is how a check-in sounds. Anything I can do for you?',
    short: 'Test check-in', why: 'test from Settings', followUp: true, expiresAt: Date.now() + 5 * 60_000,
  })
  const t = { ...n, source: 'test' as const, key: `test:${Date.now()}`, why: `test from Settings: ${n.why}` }
  offer(t, { force: true })
  return t
}
