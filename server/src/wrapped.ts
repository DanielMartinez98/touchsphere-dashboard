// TouchSphere Wrapped — the year, told back by the assistant.
//
// Everything here is READ from what the dashboard already keeps; nothing new is
// recorded for it, so a section exists only where a store already had the
// answer. Each section is built on its own and a failure costs that section,
// never the whole year: Plex being down must not blank the pictures.
//
// Where a store is capped (the gallery keeps the last 200 pictures, the render
// timings the last 400), the number is a floor and the section says so in
// `notes`, because a Wrapped that quietly undercounts reads as a fact.
//
// Sources, by section:
//   watch    Plex's own watch history (/status/sessions/history/all)
//   list     media.json (the Watch/Play list has no dates, so totals only)
//   guides   guides.json, by each step's doneAt
//   draw     the gallery index, render timings and comparison boards
//   apps     the App Store / ad-network report for the year
//   claude   chats sent to a computer from this screen
//   assistant memory.json (what was learned, by topic; never the facts themselves)
//   weather  Open-Meteo's archive for DEFAULT_LAT / DEFAULT_LON (keyless)
//   calendar the iCal feed, repeats expanded

import fs from 'fs'
import path from 'path'
import axios from 'axios'
import { plexEnabled, plexHistory, plexItemsByKey, type PlexHistoryEntry } from './media-stack'
import { listGuides, loadGuide } from './guides'
import { listImages, styleLabel, type StoredImage } from './image'
import { loadSamples } from './image-timing'
import { listBoards } from './image-compare'
import { buildReport } from './app-report'
import { jobsView } from './claude-jobs'
import { loadMemories, topicOf } from './memory'
import { nudgeTimeZone } from './nudges'
import { fetchIcal } from './routes/calendar'

const cacheDir = () => process.env['CACHE_DIR'] ?? '/tmp/touchsphere-cache'
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

// ── Shapes ───────────────────────────────────────────────────────────────────

export interface Ranked { name: string; count: number; extra?: string; thumb?: string }

export interface WatchSection {
  plays: number; episodes: number; movies: number
  /** Hours, from each item's own length; null when Plex could not say. */
  hours: number | null
  shows: number
  topShows: { name: string; episodes: number; hours: number | null; thumb?: string }[]
  movieList: { name: string; thumb?: string }[]
  binge: { date: string; count: number; show?: string } | null
  months: number[]
  busiestMonth: number | null
  first: { name: string; date: string } | null
  last: { name: string; date: string } | null
  lateNight: number
}
export interface ListSection { total: number; done: number; byType: Record<string, { total: number; done: number }>; starred: number }
export interface GuidesSection {
  steps: number; chapters: number; games: { name: string; steps: number; percent: number }[]
  finished: string[]; busiestDay: { date: string; steps: number } | null
}
export interface DrawSection {
  pictures: number; clips: number; uploads: number
  renders: number; gpuMinutes: number
  topStyles: Ranked[]
  reworked: { id: string; prompt: string; versions: number } | null
  favourite: { id: string; prompt: string } | null
  months: number[]
  boards: number; picksByStyle: Ranked[]
}
export interface AppsSection {
  currency: string; approx: boolean
  downloads: number; earned: number; proceeds: number; adRevenue: number; spend: number
  impressions: number | null
  bestMonth: { month: number; downloads: number; earned: number } | null
  bestDay: { date: string; downloads: number } | null
  topApps: { name: string; downloads: number; earned: number }[]
  topCountries: { code: string; downloads: number }[]
  months: number[]
}
export interface ClaudeSection { chats: number; finished: number; machines: Ranked[]; busiestMonth: number | null }
export interface AssistantSection { learned: number; preferences: number; topics: Ranked[]; pinned: number }
export interface WeatherSection {
  place: string | null
  hottest: { date: string; c: number }; coldest: { date: string; c: number }
  wettest: { date: string; mm: number } | null
  rainyDays: number; totalRainMm: number; days: number
}
export interface CalendarSection { events: number; busiestMonth: number | null; busiestWeekday: string | null; busiestDay: { date: string; count: number } | null }

export interface Wrapped {
  year: number; from: string; to: string; generatedAt: string; timeZone: string
  watch: WatchSection | null
  list: ListSection | null
  guides: GuidesSection | null
  draw: DrawSection | null
  apps: AppsSection | null
  claude: ClaudeSection | null
  assistant: AssistantSection | null
  weather: WeatherSection | null
  calendar: CalendarSection | null
  /** Plain sentences on what is a floor, missing, or not tracked. */
  notes: string[]
  /** Section → why it is absent, for the ones that failed rather than had nothing. */
  errors: Record<string, string>
}

// ── Time ─────────────────────────────────────────────────────────────────────

function tz(): string { try { return nudgeTimeZone() } catch { return 'UTC' } }

/** YYYY-MM-DD in the screen's time zone. */
export function localDate(ms: number, zone = tz()): string {
  try { return new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms)) }
  catch { return new Date(ms).toISOString().slice(0, 10) }
}
function localHour(ms: number, zone = tz()): number {
  try { return Number(new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', hourCycle: 'h23' }).format(new Date(ms))) % 24 }
  catch { return new Date(ms).getUTCHours() }
}
const monthOf = (date: string) => Number(date.slice(5, 7)) - 1
const inYear = (date: string, year: number) => date.startsWith(`${year}-`)

function topOf<T extends string>(counts: Map<T, number>, n: number): { name: T; count: number }[] {
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([name, count]) => ({ name, count }))
}
function bump<K>(m: Map<K, number>, k: K, by = 1) { m.set(k, (m.get(k) ?? 0) + by) }
function argmax(a: number[]): number | null {
  let best = -1, at: number | null = null
  a.forEach((v, i) => { if (v > best && v > 0) { best = v; at = i } })
  return at
}

// ── Sections ─────────────────────────────────────────────────────────────────

/** Durations for the keys Plex still has, in ms. Deleted files simply have none. */
async function durations(keys: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>()
  try {
    for (const item of await plexItemsByKey(keys.slice(0, 3000))) if (item.duration) out.set(item.key, item.duration)
  } catch { /* hours become null below if nothing came back */ }
  return out
}

export async function watchSection(year: number, notes: string[]): Promise<WatchSection | null> {
  if (!plexEnabled()) return null
  const zone = tz()
  const since = Date.UTC(year, 0, 1) - 14 * 3600_000   // a little early: the filter below is by local date
  const until = Date.UTC(year + 1, 0, 1) + 14 * 3600_000
  const all = (await plexHistory(since, until)).filter(e => inYear(localDate(e.viewedAt, zone), year))
  if (!all.length) return null
  // The server owner is account 1. If anyone else watches through the same
  // server, their evenings are theirs, not this screen's.
  const owner = all.some(e => e.accountId === 1)
  const plays: PlexHistoryEntry[] = owner ? all.filter(e => e.accountId === 1) : all
  if (owner && plays.length < all.length) notes.push(`Plays by other people on your Plex server (${all.length - plays.length}) are left out.`)

  const dur = await durations([...new Set(plays.map(p => p.key))])
  const lengths = { movie: [] as number[], episode: [] as number[] }
  for (const p of plays) { const d = dur.get(p.key); if (d) lengths[p.type].push(d) }
  const median = (a: number[]) => a.length ? [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)]! : 0
  const fallback = { movie: median(lengths.movie) || 105 * 60_000, episode: median(lengths.episode) || 24 * 60_000 }
  const lenOf = (p: PlexHistoryEntry) => dur.get(p.key) ?? fallback[p.type]
  const known = dur.size > 0

  const showEps = new Map<string, number>(), showMs = new Map<string, number>(), showThumb = new Map<string, string>()
  const dayCount = new Map<string, number>(), dayShow = new Map<string, Map<string, number>>()
  const months = Array<number>(12).fill(0)
  let totalMs = 0, lateNight = 0
  const movies: { name: string; thumb?: string }[] = []
  for (const p of plays) {
    const date = localDate(p.viewedAt, zone)
    months[monthOf(date)]!++
    bump(dayCount, date)
    totalMs += lenOf(p)
    const h = localHour(p.viewedAt, zone)
    if (h >= 0 && h < 4) lateNight++
    if (p.type === 'episode' && p.show) {
      bump(showEps, p.show); bump(showMs, p.show, lenOf(p))
      if (p.thumb && !showThumb.has(p.show)) showThumb.set(p.show, p.thumb)
      const m = dayShow.get(date) ?? new Map<string, number>(); bump(m, p.show); dayShow.set(date, m)
    } else if (p.type === 'movie' && !movies.some(m => m.name === p.title)) {
      movies.push({ name: p.title, ...(p.thumb ? { thumb: p.thumb } : {}) })
    }
  }
  const [bingeDate, bingeCount] = [...dayCount.entries()].sort((a, b) => b[1] - a[1])[0] ?? [null, 0]
  const bingeShow = bingeDate ? topOf(dayShow.get(bingeDate) ?? new Map<string, number>(), 1)[0]?.name : undefined
  const name = (p: PlexHistoryEntry) => p.show ? `${p.show}: ${p.title}` : p.title
  const first = plays[0]!, last = plays[plays.length - 1]!
  if (!known) notes.push('Plex could not say how long things were, so watch time is left out.')
  else if (dur.size < new Set(plays.map(p => p.key)).size) notes.push('Watch time counts a typical length for things no longer in the library.')
  return {
    plays: plays.length,
    episodes: plays.filter(p => p.type === 'episode').length,
    movies: plays.filter(p => p.type === 'movie').length,
    hours: known ? Math.round(totalMs / 3600_000) : null,
    shows: showEps.size,
    topShows: topOf(showEps, 5).map(s => ({
      name: s.name, episodes: s.count,
      hours: known ? Math.round((showMs.get(s.name) ?? 0) / 360_000) / 10 : null,
      ...(showThumb.get(s.name) ? { thumb: showThumb.get(s.name)! } : {}),
    })),
    movieList: movies.slice(-12).reverse(),
    binge: bingeDate && bingeCount >= 2 ? { date: bingeDate, count: bingeCount, ...(bingeShow ? { show: bingeShow } : {}) } : null,
    months, busiestMonth: argmax(months),
    first: { name: name(first), date: localDate(first.viewedAt, zone) },
    last: { name: name(last), date: localDate(last.viewedAt, zone) },
    lateNight,
  }
}

export function listSection(): ListSection | null {
  let items: { type?: string; status?: string; done?: boolean; starred?: boolean }[] = []
  try { items = JSON.parse(fs.readFileSync(path.join(cacheDir(), 'media.json'), 'utf8')) } catch { return null }
  if (!Array.isArray(items) || !items.length) return null
  const byType: Record<string, { total: number; done: number }> = {}
  let done = 0, starred = 0
  for (const it of items) {
    const t = typeof it.type === 'string' ? it.type : 'other'
    const d = it.status === 'done' || it.done === true
    const slot = byType[t] ??= { total: 0, done: 0 }
    slot.total++; if (d) { slot.done++; done++ }
    if (it.starred) starred++
  }
  return { total: items.length, done, byType, starred }
}

export function guidesSection(year: number): GuidesSection | null {
  const zone = tz()
  const games: { name: string; steps: number; percent: number }[] = []
  const finished: string[] = []
  const days = new Map<string, number>()
  let steps = 0, chapters = 0
  for (const s of listGuides()) {
    const g = loadGuide(s.itemId)
    if (!g) continue
    let mine = 0, cDone = 0, cTotal = 0, lastTick = ''
    for (const sec of g.sections) {
      let secDone = true, secLast = ''
      for (const step of sec.steps) {
        if (sec.counts) { cTotal++; if (step.done) cDone++ }
        if (!step.done) { secDone = false; continue }
        if (!step.doneAt) continue
        const date = localDate(Date.parse(step.doneAt), zone)
        if (date > secLast) secLast = date
        if (date > lastTick) lastTick = date
        if (!inYear(date, year)) continue
        mine++; bump(days, date)
      }
      if (secDone && sec.steps.length && inYear(secLast, year)) chapters++
    }
    if (!mine) continue
    steps += mine
    const percent = cTotal ? Math.round((cDone / cTotal) * 100) : 0
    games.push({ name: g.title, steps: mine, percent })
    if (percent === 100 && inYear(lastTick, year)) finished.push(g.title)
  }
  if (!steps) return null
  const [bd, bn] = [...days.entries()].sort((a, b) => b[1] - a[1])[0]!
  games.sort((a, b) => b.steps - a.steps)
  return { steps, chapters, games: games.slice(0, 5), finished, busiestDay: { date: bd, steps: bn } }
}

export function drawSection(year: number, notes: string[]): DrawSection | null {
  const zone = tz()
  const all = listImages()
  const mine = all.filter(i => !i.compare && i.at && inYear(localDate(Date.parse(i.at), zone), year))
  const samples = loadSamples().filter(s => inYear(localDate(s.at, zone), year))
  const boards = listBoards().filter(b => inYear(localDate(b.createdAt, zone), year))
  if (!mine.length && !samples.length && !boards.length) return null

  const drawn = mine.filter(i => !i.origin)
  const styles = new Map<string, number>()
  for (const i of drawn) if (i.model) bump(styles, styleLabel(i.model))
  if (!drawn.length) for (const s of samples) bump(styles, styleLabel(s.style))

  // The most reworked picture: the longest chain of redraws ending in one picture.
  const byId = new Map(all.map(i => [i.id, i]))
  const sourceOf = (i: StoredImage) => (i.settings as { source?: string } | undefined)?.source
  let reworked: DrawSection['reworked'] = null
  for (const i of mine) {
    let n = 1, cur: StoredImage | undefined = i
    const seen = new Set<string>()
    while (cur && sourceOf(cur) && !seen.has(cur.id) && n < 50) { seen.add(cur.id); cur = byId.get(sourceOf(cur)!); if (cur) n++ }
    if (n > 1 && (!reworked || n > reworked.versions)) reworked = { id: i.id, prompt: i.prompt.slice(0, 160), versions: n }
  }
  const months = Array<number>(12).fill(0)
  for (const i of mine) months[monthOf(localDate(Date.parse(i.at), zone))]!++
  const favourite = reworked ?? (drawn[0] ? { id: drawn[0].id, prompt: drawn[0].prompt.slice(0, 160) } : null)

  const picks = new Map<string, number>()
  for (const b of boards) for (const styleId of Object.values(b.picks)) {
    bump(picks, b.styles.find(s => s.id === styleId)?.label ?? styleLabel(styleId))
  }
  if (all.length >= 200) notes.push('The gallery keeps your newest 200 pictures, so the picture count is at least this many.')
  if (samples.length >= 400) notes.push('Render times are kept for the last 400 renders, so GPU time is a floor.')
  return {
    pictures: drawn.filter(i => !i.video).length,
    clips: mine.filter(i => i.video).length,
    uploads: mine.filter(i => i.origin).length,
    renders: samples.length,
    gpuMinutes: Math.round(samples.reduce((t, s) => t + s.ms, 0) / 60_000),
    topStyles: topOf(styles, 3),
    reworked: reworked && reworked.versions >= 3 ? reworked : null,
    favourite,
    months,
    boards: boards.length,
    picksByStyle: topOf(picks, 3),
  }
}

export function appsSection(year: number): AppsSection | null {
  const from = `${year}-01-01`
  const today = new Date().toISOString().slice(0, 10)
  const to = today < `${year}-12-31` ? today : `${year}-12-31`
  if (to < from) return null
  const r = buildReport({ from, to, group: 'day' })
  const t = r.totals
  if (!t.downloads && !t.proceeds && !t.adRevenue && !t.spend) return null
  const months = Array<number>(12).fill(0), monthEarned = Array<number>(12).fill(0)
  let bestDay: AppsSection['bestDay'] = null
  for (const d of r.series) {
    if (!inYear(d.from, year)) continue
    months[monthOf(d.from)]! += d.downloads
    monthEarned[monthOf(d.from)]! += d.proceeds + d.adRevenue
    if (d.downloads && (!bestDay || d.downloads > bestDay.downloads)) bestDay = { date: d.from, downloads: d.downloads }
  }
  const bm = argmax(months)
  const round = (n: number) => Math.round(n * 100) / 100
  return {
    currency: r.currency, approx: r.approx,
    downloads: t.downloads,
    earned: round(t.proceeds + t.adRevenue), proceeds: round(t.proceeds), adRevenue: round(t.adRevenue), spend: round(t.spend),
    impressions: t.impressions,
    bestMonth: bm === null ? null : { month: bm, downloads: months[bm]!, earned: round(monthEarned[bm]!) },
    bestDay,
    topApps: [...r.byApp].sort((a, b) => b.totals.downloads - a.totals.downloads).slice(0, 3)
      .map(a => ({ name: a.name, downloads: a.totals.downloads, earned: round(a.totals.proceeds + a.totals.adRevenue) })),
    topCountries: [...r.byCountry].sort((a, b) => b.downloads - a.downloads).filter(c => c.downloads > 0).slice(0, 3)
      .map(c => ({ code: c.code, downloads: c.downloads })),
    months,
  }
}

export function claudeSection(year: number): ClaudeSection | null {
  const zone = tz()
  const jobs = jobsView().jobs.filter(j => inYear(localDate(j.createdAt, zone), year))
  const chats = new Map<string, typeof jobs[number]>()
  for (const j of jobs) if (!chats.has(j.chat)) chats.set(j.chat, j)
  if (!chats.size) return null
  const machines = new Map<string, number>(), months = Array<number>(12).fill(0)
  for (const j of chats.values()) { bump(machines, j.machine); months[monthOf(localDate(j.createdAt, zone))]!++ }
  return {
    chats: chats.size,
    finished: jobs.filter(j => j.state === 'done').length,
    machines: topOf(machines, 3),
    busiestMonth: argmax(months),
  }
}

export function assistantSection(year: number): AssistantSection | null {
  const zone = tz()
  const long = loadMemories().longTerm.filter(m => m.createdAt && inYear(localDate(Date.parse(m.createdAt), zone), year))
  if (!long.length) return null
  const topics = new Map<string, number>()
  for (const m of long) if (m.kind !== 'preference') bump(topics, topicOf(m))
  return {
    learned: long.filter(m => m.kind !== 'preference').length,
    preferences: long.filter(m => m.kind === 'preference').length,
    topics: topOf(topics, 4),
    pinned: long.filter(m => m.pinned).length,
  }
}

export async function weatherSection(year: number): Promise<WeatherSection | null> {
  const lat = Number(process.env['DEFAULT_LAT']), lon = Number(process.env['DEFAULT_LON'])
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || (!lat && !lon)) return null
  const api = process.env['WRAPPED_WEATHER_API'] ?? 'https://archive-api.open-meteo.com/v1/archive'
  // The archive runs a few days behind; ask up to yesterday and take what comes.
  const end = new Date(Date.now() - 86400_000).toISOString().slice(0, 10)
  const last = end < `${year}-12-31` ? end : `${year}-12-31`
  if (last < `${year}-01-01`) return null
  const { data } = await axios.get(api, {
    params: {
      latitude: lat, longitude: lon, start_date: `${year}-01-01`, end_date: last,
      daily: 'temperature_2m_max,temperature_2m_min,precipitation_sum', timezone: 'auto',
    },
    timeout: 15_000,
  })
  const d = (data as { daily?: Record<string, unknown[]> }).daily
  const time = (d?.['time'] ?? []) as string[]
  const hi = (d?.['temperature_2m_max'] ?? []) as (number | null)[]
  const lo = (d?.['temperature_2m_min'] ?? []) as (number | null)[]
  const rain = (d?.['precipitation_sum'] ?? []) as (number | null)[]
  let hottest: WeatherSection['hottest'] | null = null, coldest: WeatherSection['coldest'] | null = null, wettest: WeatherSection['wettest'] = null
  let rainyDays = 0, total = 0, days = 0
  time.forEach((date, i) => {
    const h = hi[i], l = lo[i], r = rain[i]
    if (typeof h === 'number') { days++; if (!hottest || h > hottest.c) hottest = { date, c: Math.round(h * 10) / 10 } }
    if (typeof l === 'number' && (!coldest || l < coldest.c)) coldest = { date, c: Math.round(l * 10) / 10 }
    if (typeof r === 'number') {
      total += r
      if (r >= 1) rainyDays++
      if (r > 0 && (!wettest || r > wettest.mm)) wettest = { date, mm: Math.round(r * 10) / 10 }
    }
  })
  if (!hottest || !coldest) return null
  return { place: process.env['WRAPPED_PLACE'] ?? null, hottest, coldest, wettest, rainyDays, totalRainMm: Math.round(total), days }
}

export async function calendarSection(year: number): Promise<CalendarSection | null> {
  const url = process.env['CALENDAR_ICAL_URL']
  if (!url) return null
  const zone = tz()
  const data = await fetchIcal(url) as Record<string, unknown>
  const start = new Date(Date.UTC(year, 0, 1) - 14 * 3600_000), end = new Date(Date.UTC(year + 1, 0, 1) + 14 * 3600_000)
  const dates: string[] = []
  for (const key in data) {
    const ev = data[key] as { type?: string; start?: Date | string; rrule?: { between(a: Date, b: Date, inc: boolean): Date[] }; exdate?: Record<string, unknown>; recurrenceid?: unknown }
    if (!ev || ev.type !== 'VEVENT' || !ev.start) continue
    if (ev.recurrenceid) continue   // a moved instance; its series' expansion already counts that day
    const starts = ev.rrule ? ev.rrule.between(start, end, true) : [ev.start instanceof Date ? ev.start : new Date(ev.start)]
    const skip = new Set(Object.keys(ev.exdate ?? {}).map(k => k.slice(0, 10)))
    for (const s of starts) {
      const date = localDate(s.getTime(), zone)
      if (inYear(date, year) && !skip.has(s.toISOString().slice(0, 10))) dates.push(date)
    }
  }
  if (!dates.length) return null
  const months = Array<number>(12).fill(0), weekdays = Array<number>(7).fill(0), days = new Map<string, number>()
  for (const d of dates) {
    months[monthOf(d)]!++
    weekdays[new Date(`${d}T12:00:00Z`).getUTCDay()]!++
    bump(days, d)
  }
  const wd = argmax(weekdays)
  const [bd, bn] = [...days.entries()].sort((a, b) => b[1] - a[1])[0]!
  return { events: dates.length, busiestMonth: argmax(months), busiestWeekday: wd === null ? null : WEEKDAYS[wd]!, busiestDay: bn >= 2 ? { date: bd, count: bn } : null }
}

// ── The year ─────────────────────────────────────────────────────────────────

const memo = new Map<number, { at: number; value: Wrapped }>()
const inflight = new Map<number, Promise<Wrapped>>()
const MEMO_MS = 30 * 60_000

async function safe<T>(name: string, errors: Record<string, string>, fn: () => T | Promise<T>): Promise<T | null> {
  try { return await fn() } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    errors[name] = msg.slice(0, 200)
    console.warn(`[wrapped] ${name} skipped: ${msg}`)
    return null
  }
}

export async function buildWrapped(year: number): Promise<Wrapped> {
  const notes: string[] = [], errors: Record<string, string> = {}
  const [watch, weather, calendar] = await Promise.all([
    safe('watch', errors, () => watchSection(year, notes)),
    safe('weather', errors, () => weatherSection(year)),
    safe('calendar', errors, () => calendarSection(year)),
  ])
  const w: Wrapped = {
    year,
    from: `${year}-01-01`, to: `${year}-12-31`,
    generatedAt: new Date().toISOString(),
    timeZone: tz(),
    watch,
    list: await safe('list', errors, () => listSection()),
    guides: await safe('guides', errors, () => guidesSection(year)),
    draw: await safe('draw', errors, () => drawSection(year, notes)),
    apps: await safe('apps', errors, () => appsSection(year)),
    claude: await safe('claude', errors, () => claudeSection(year)),
    assistant: await safe('assistant', errors, () => assistantSection(year)),
    weather, calendar,
    notes, errors,
  }
  notes.push('Time at the desk and focus rounds are not kept day by day yet, so they are not here.')
  console.log(`[wrapped] ${year}: ${Object.entries(w).filter(([k, v]) => v && typeof v === 'object' && !['notes', 'errors'].includes(k)).map(([k]) => k).join(', ')}`)
  return w
}

/** The year, built at most every half hour (Plex history and the iCal feed are the slow parts). */
export function getWrapped(year: number, fresh = false): Promise<Wrapped> {
  const hit = memo.get(year)
  if (!fresh && hit && Date.now() - hit.at < MEMO_MS) return Promise.resolve(hit.value)
  const running = inflight.get(year)
  if (running) return running
  const p = buildWrapped(year)
    .then(v => { memo.set(year, { at: Date.now(), value: v }); return v })
    .finally(() => inflight.delete(year))
  inflight.set(year, p)
  return p
}

/** Which year a Wrapped is for right now: this one from December, last year in January. */
export function wrappedYear(now = new Date()): number {
  const m = now.getMonth()
  return m === 0 ? now.getFullYear() - 1 : now.getFullYear()
}

/** A few sentences of the year for the assistant to say out loud. */
export function wrappedForSpeech(w: Wrapped): string {
  const out: string[] = [`${w.year} on this screen:`]
  if (w.watch) out.push(`${w.watch.episodes} episodes and ${w.watch.movies} films${w.watch.hours ? `, about ${w.watch.hours} hours` : ''}; most watched ${w.watch.topShows[0]?.name ?? 'nothing'}${w.watch.topShows[0] ? ` (${w.watch.topShows[0].episodes} episodes)` : ''}.`)
  if (w.guides) out.push(`${w.guides.steps} guide steps ticked across ${w.guides.games.length} games${w.guides.finished.length ? `, finished ${w.guides.finished.join(' and ')}` : ''}.`)
  if (w.draw) out.push(`${w.draw.pictures} pictures and ${w.draw.clips} clips drawn; favourite style ${w.draw.topStyles[0]?.name ?? 'none'}.`)
  if (w.apps) out.push(`The apps had ${w.apps.downloads} downloads and earned ${w.apps.earned} ${w.apps.currency}${w.apps.bestMonth ? `; best month ${MONTHS[w.apps.bestMonth.month]}` : ''}.`)
  if (w.claude) out.push(`${w.claude.chats} chats sent to Claude.`)
  if (w.assistant) out.push(`You learned ${w.assistant.learned} things about them.`)
  if (w.weather) out.push(`Hottest day ${w.weather.hottest.c}°C on ${w.weather.hottest.date}, coldest ${w.weather.coldest.c}°C.`)
  if (w.calendar) out.push(`${w.calendar.events} calendar events, busiest on ${w.calendar.busiestWeekday ?? 'no day in particular'}s.`)
  return out.join(' ')
}
