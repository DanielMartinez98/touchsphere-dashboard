// The Apps corner's third screen: where the business is heading, and what a
// player is worth.
//
// The summary says what happened and the report answers any question about
// the past; neither says what comes next, which is what running the apps as a
// business needs: "what will January bring", "can I afford to spend on ads",
// "what may an install cost before it loses money". This answers those from
// the same stored days, with nothing fetched:
//
//   forecast   earnings, downloads and what is left after ads, day by day for
//              the year ahead, each with a range, and summed into this month,
//              next month, 30 / 90 / 365 days and the twelve months ahead
//   accuracy   the same method run from 4 and 8 weeks ago and checked against
//              what really happened, so the range is earned, not invented
//   apps       each app's next 30 days and its trend
//   economics  per app: players a day, what a player-day earns (ads and
//              sales), lifetime value at 7 / 30 / 90 / 180 / 365 days from its
//              retention curve, what an install costs on ads, the payback day
//              and the most an install may cost to pay back in 90 days or a year
//   advice     what the numbers suggest doing, each with its reason
//   gaps       the information that is missing, what it costs the answers here
//              and how to add it
//
// THE METHOD, deliberately plain enough to explain on screen: each figure is a
// level times a weekday pattern (a game earns more on a Sunday) times a trend.
// The weekday pattern is the last eight weeks' average by weekday, pulled
// toward flat; the level and trend are a weighted straight line through the
// last twelve weeks on a log scale (recent weeks count more); the trend is
// DAMPED, fading by 15% a week, so a good month is not extrapolated into a
// fortune. Ad spend is a decision rather than a pattern, so it is assumed to
// carry on at the last fortnight's rate, and the planner on screen changes it.
// A year of history is needed before Christmas or summer can be seen; until
// then the gaps say so.
//
// LIFETIME VALUE. Players a day are rebuilt from the install history and the
// retention curve (installs on each past day × the share still playing that
// many days later), so earnings ÷ players a day is what one player earns for
// each day they play. A player's value by day N is that × the days they are
// expected to play by then (1 + r(1) + … + r(N)). The curve is the measured
// one where enough players are behind each day and a power-law fit beyond
// day 30, the shape mobile games' retention follows.

import { addDays, readPrefs, readStats, type ForecastOverrides } from './app-store'
import { adsStatus } from './ads'
import { appleAdsStatus } from './apple-ads'
import { metaAdsStatus } from './meta-ads'
import { analyticsStatus, retentionFor } from './retention'
import { buildReport, daysBetween, type Measures, type Report } from './app-report'

// ── Shapes ───────────────────────────────────────────────────────────────────

export interface Band { value: number; lo: number; hi: number }

export interface Stretch {
  label:     string
  from:      string
  to:        string
  days:      number
  /** Earned (sales and ads), with its likely range. */
  revenue:   Band
  proceeds:  number
  adRevenue: number
  downloads: Band
  spend:     number
  costs:     number
  /** Earned − spent on ads − running costs. */
  net:       Band
  /** Part of it already happened (this month): the figure so far, included above. */
  actual?:   number
}

export interface ForecastDay { date: string; revenue: number; lo: number; hi: number; downloads: number; dlLo: number; dlHi: number; spend: number }
export interface HistoryDay { date: string; revenue: number; proceeds: number; adRevenue: number; downloads: number; spend: number }

export interface Economics {
  id: string
  name: string
  /** New players a day over the last 28 days, and where that count comes from. */
  installsPerDay: number
  installsFrom:   'firebase' | 'apple'
  /** Players on an average day of the last 28, rebuilt from installs × retention. */
  playersPerDay:  number | null
  /** What one player earns for each day they play, split into ads and sales. */
  perPlayerDay:   { total: number; ads: number; sales: number } | null
  /** Earned in the last 28 days ÷ new players in them: the simple figure, beside the lifetime one. */
  perInstall:     number | null
  retention:      { source: 'firebase' | 'apple'; d1: number | null; d7: number | null; d30: number | null; fitted: boolean; players: number } | null
  /** Value of one new player by day N. Null without a retention curve. */
  ltv:            { d7: number; d30: number; d90: number; d180: number; d365: number } | null
  /** Days a player is expected to play in their first year. */
  playDays:       number | null
  /** Ads over the last 90 days: what an install cost, as the networks count installs. Null with no spend. */
  ads:            { spend: number; installs: number; cpi: number | null; paybackDay: number | null; roas30: number | null; roas365: number | null } | null
  /** The most an install may cost to pay back within 90 days, 180 days or a year. */
  maxCpi:         { d90: number; d180: number; d365: number } | null
  /** Ads shown per player a day, and what a thousand of them paid. */
  adLoad:         { perPlayerDay: number | null; ecpm: number | null } | null
  /** How far to trust the figures: good (hundreds of players behind them), rough, or none. */
  confidence:     'good' | 'rough' | 'none'
  /** What a player is worth on each day after install, day 0..365: the planner's raw material. */
  curve:          number[]
}

export interface Advice { id: string; tone: 'good' | 'warn' | 'bad'; text: string; app?: string }
export interface Gap { id: string; tone: 'bad' | 'warn' | 'info'; title: string; why: string; fix: string }

/** A month already gone, for the bars: what was earned, spent and downloaded, in all and per app. */
export interface PastMonth {
  label: string; from: string; to: string
  revenue: number; proceeds: number; adRevenue: number; downloads: number; spend: number; costs: number
  apps: Record<string, number>
}

/** The same forecast with the user's own values in place of the measured ones. */
export interface OwnForecast {
  ahead:     ForecastDay[]
  stretches: Forecast['stretches']
  months:    Stretch[]
  trend:     { revenuePerMonth: number | null; downloadsPerMonth: number | null }
  economics: Economics[]
  /** The measured value of each field the user can set, so the form can show "now: …". */
  measured:  ForecastOverrides
}

export interface Forecast {
  asOf:      string
  currency:  string
  approx:    boolean
  horizon:   number
  /** Running costs a month the user entered, or null. */
  costs:     number | null
  goal:      { amount: number; projected: number; chance: number } | null
  history:   HistoryDay[]
  ahead:     ForecastDay[]
  stretches: { restOfMonth: Stretch; nextMonth: Stretch; next30: Stretch; next90: Stretch; next365: Stretch }
  months:    Stretch[]
  runRate:   { daily: number; monthly: number; yearly: number }
  trend:     { revenuePerMonth: number | null; downloadsPerMonth: number | null; last28vsPrev: number | null }
  weekday:   number[]
  accuracy:  { checks: number; revenueError: number | null; downloadsError: number | null; detail: string }
  method:    string
  apps:      { id: string; name: string; last28: number; next30: Band; trendPerMonth: number | null; share: number; months: number[] }[]
  economics: Economics[]
  advice:    Advice[]
  gaps:      Gap[]
  /** Up to six whole months before this one, as they happened. */
  past:      PastMonth[]
  /** Which scope the user's values were read for ('' = all apps), the values, and the forecast with them. */
  scope:     string
  overrides: ForecastOverrides | null
  own:       OwnForecast | null
  /** What the form starts from when nothing is overridden. */
  measured:  ForecastOverrides
}

// ── The model ────────────────────────────────────────────────────────────────

const FIT_DAYS = 84
const DAMP = 0.85
const MAX_WEEKLY_GROWTH = 0.2
const Z80 = 1.2816

interface Model { level: number; growth: number; weekday: number[]; sigmaDay: number }

const dow = (date: string) => (new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7   // Monday 0

function weekdayPattern(y: number[], dates: string[]): number[] {
  const n = Math.min(56, y.length)
  const ys = y.slice(-n), ds = dates.slice(-n)
  const mean = ys.reduce((a, b) => a + b, 0) / Math.max(1, n)
  if (mean <= 0 || n < 14) return Array(7).fill(1)
  const sum = Array(7).fill(0), cnt = Array(7).fill(0)
  ys.forEach((v, i) => { const d = dow(ds[i]!); sum[d] += v; cnt[d]++ })
  const raw = sum.map((s, d) => (cnt[d] ? s / cnt[d] / mean : 1))
  const pulled = raw.map(r => Math.min(2.5, Math.max(0.4, 1 + 0.7 * (r - 1))))
  const avg = pulled.reduce((a, b) => a + b, 0) / 7
  return pulled.map(f => f / avg)
}

/** A level, a damped weekly trend and a weekday pattern through the last `window` days of `y`. */
function fit(y: number[], dates: string[], window = FIT_DAYS): Model {
  const n = Math.min(window, y.length)
  const ys = y.slice(-n), ds = dates.slice(-n)
  const weekday = weekdayPattern(ys, ds)
  const z = ys.map((v, i) => Math.max(0, v) / weekday[dow(ds[i]!)]!)
  const weeks = Math.floor(n / 7)
  if (weeks < 2) {
    const level = z.reduce((a, b) => a + b, 0) / Math.max(1, z.length)
    return { level, growth: 0, weekday, sigmaDay: 0.5 }
  }
  // Weekly sums, newest last, counted back from the newest day.
  const blocks: number[] = []
  for (let j = weeks - 1; j >= 0; j--) {
    const end = z.length - j * 7
    blocks.push(z.slice(end - 7, end).reduce((a, b) => a + b, 0))
  }
  const meanBlock = blocks.reduce((a, b) => a + b, 0) / blocks.length
  if (meanBlock <= 0) return { level: 0, growth: 0, weekday, sigmaDay: 0.5 }
  const eps = Math.max(meanBlock * 0.05, 1e-6)
  let sw = 0, sx = 0, sy = 0, sxx = 0, sxy = 0
  blocks.forEach((b, j) => {
    const x = j - (weeks - 1)                       // the newest week is 0
    const w = Math.pow(0.5, -x / 6)                 // half the weight every six weeks back
    const v = Math.log(b + eps)
    sw += w; sx += w * x; sy += w * v; sxx += w * x * x; sxy += w * x * v
  })
  const den = sw * sxx - sx * sx
  const slope = den > 1e-9 ? (sw * sxy - sx * sy) / den : 0
  const intercept = (sy - slope * sx) / sw
  const growth = Math.max(-MAX_WEEKLY_GROWTH, Math.min(MAX_WEEKLY_GROWTH, slope))
  // The fitted value is the middle of the newest week; move it to its end.
  const level = Math.max(0, (Math.exp(intercept + growth * 0.5) - eps) / 7)
  // Day-to-day scatter around the fit, on a log scale.
  const e = Math.max(level * 0.05, 1e-6)
  let ss = 0, k = 0
  z.forEach((v, i) => {
    const back = (z.length - 1 - i) / 7
    const fitted = level * Math.exp(-growth * back)
    ss += Math.pow(Math.log((v + e) / (fitted + e)), 2); k++
  })
  const sigmaDay = Math.min(1.5, Math.sqrt(ss / Math.max(1, k - 2)))
  return { level, growth, weekday, sigmaDay }
}

/** The damped trend's total effect after `days`: growth × (φ + φ² + … ) in continuous weeks. */
function grown(m: Model, days: number): number {
  const w = days / 7
  return Math.exp(m.growth * DAMP * (1 - Math.pow(DAMP, w)) / (1 - DAMP))
}

function project(m: Model, from: string, days: number): number[] {
  const out: number[] = []
  for (let k = 1; k <= days; k++) {
    const date = addDays(from, k)
    out.push(m.level * grown(m, k) * m.weekday[dow(date)]!)
  }
  return out
}

/** Trend as a monthly percentage, the damping left out (what it is doing now, not where it settles). */
const perMonth = (m: Model) => (m.level > 0 ? Math.round((Math.exp(m.growth * 30.44 / 7) - 1) * 100) : null)

/**
 * Run the method from 4 and 8 weeks before the newest day (when there is the
 * history to) and compare 28 days of its forecast with what happened. Returns
 * the typical error and its log-scale spread for the ranges.
 */
function backtest(y: number[], dates: string[]): { checks: number; error: number | null; sigma: number } {
  const errs: number[] = []
  for (const back of [28, 56, 84]) {
    if (y.length < back + 56) continue
    const cut = y.length - back
    const m = fit(y.slice(0, cut), dates.slice(0, cut))
    const pred = project(m, dates[cut - 1]!, 28).reduce((a, b) => a + b, 0)
    const actual = y.slice(cut, cut + 28).reduce((a, b) => a + b, 0)
    if (actual <= 0 && pred <= 0) continue
    errs.push(Math.log((actual + 1e-6) / (pred + 1e-6)))
  }
  if (!errs.length) return { checks: 0, error: null, sigma: 0.25 }
  const rms = Math.sqrt(errs.reduce((a, b) => a + b * b, 0) / errs.length)
  const pct = errs.reduce((a, b) => a + Math.abs(Math.exp(b) - 1), 0) / errs.length
  return { checks: errs.length, error: Math.round(pct * 1000) / 10, sigma: Math.min(1, Math.max(0.08, rms)) }
}

/** A sum over `days` ahead, starting `start` days out, as a range. */
function band(value: number, sigma28: number, sigmaDay: number, days: number, start = 0): Band {
  const mid = start + days / 2
  const s = Math.sqrt(sigma28 * sigma28 * Math.max(1, mid) / 28 + (sigmaDay * sigmaDay) / Math.max(1, days))
  return { value: round(value), lo: round(value * Math.exp(-Z80 * s)), hi: round(value * Math.exp(Z80 * s)) }
}

const round = (n: number) => Math.round(n * 100) / 100

/** The standard normal distribution's CDF (Abramowitz and Stegun 7.1.26). */
function phi(x: number): number {
  const t = 1 / (1 + 0.3275911 * Math.abs(x) / Math.SQRT2)
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x / 2)
  return 0.5 * (1 + (x >= 0 ? y : -y))
}

// ── Lifetime value ───────────────────────────────────────────────────────────

const LTV_DAYS = 365

/** Share of players still playing on each day 0..365: measured where it can be, a power law beyond. */
function retentionCurve(points: { day: number; rate: number | null; of: number }[]): { curve: number[]; fitted: boolean } | null {
  const usable = points.filter(p => p.day >= 1 && p.rate !== null && p.rate > 0 && p.of >= 20)
  if (usable.length < 3) return null
  let sw = 0, sx = 0, sy = 0, sxx = 0, sxy = 0
  for (const p of usable) {
    const w = Math.sqrt(p.of), x = Math.log(p.day), v = Math.log(p.rate!)
    sw += w; sx += w * x; sy += w * v; sxx += w * x * x; sxy += w * x * v
  }
  const den = sw * sxx - sx * sx
  const b = den > 1e-9 ? Math.min(2, Math.max(0.1, -(sw * sxy - sx * sy) / den)) : 0.6
  const a = Math.min(1, Math.exp((sy + b * sx) / sw))
  const curve = [1]
  const measured = new Map(points.map(p => [p.day, p]))
  for (let t = 1; t <= LTV_DAYS; t++) {
    const p = measured.get(t)
    const model = a * Math.pow(t, -b)
    // A measured zero is usually a group too small to report (Apple leaves out
    // anything under five), not nobody: the fit stands in for it.
    const r = p && p.rate !== null && p.rate > 0 && p.of >= 50 ? p.rate : model
    // Never more players later than earlier.
    curve.push(Math.min(curve[t - 1]!, Math.max(0, r)))
  }
  return { curve, fitted: usable.length >= 5 }
}

const sumTo = (curve: number[], n: number) => curve.slice(0, n + 1).reduce((a, b) => a + b, 0)

function economicsFor(
  app: { id: string; name: string },
  daily: Measures[], dates: string[], last90: { spend: number; paidInstalls: number },
  ov: ForecastOverrides | null = null,
): Economics {
  const n = dates.length
  const tail = (k: number) => daily.slice(Math.max(0, n - k))
  const sum = (list: Measures[], f: (m: Measures) => number) => list.reduce((a, m) => a + f(m), 0)
  const last28 = tail(28)
  const revenue28 = sum(last28, m => m.proceeds + m.adRevenue)
  const ads28 = sum(last28, m => m.adRevenue), sales28 = sum(last28, m => m.proceeds)
  const adImps28 = sum(last28, m => m.adImpressions)

  // Installs a day: Firebase counts every first open on every platform, so it
  // wins where it has the day; Apple's first-time downloads (iPhone only)
  // stand in elsewhere, scaled by how the two compared where both exist.
  const ret = retentionFor([app.id], { days: 90 })
  const apple = new Map(dates.map((d, i) => [d, daily[i]!.downloads]))
  const installs = new Map<string, number>()
  let from: 'firebase' | 'apple' = 'apple'
  if (ret?.source === 'firebase' && ret.rows.length) {
    from = 'firebase'
    let fb = 0, ap = 0
    for (const r of ret.rows) { installs.set(r.date, r.users); fb += r.users; ap += apple.get(r.date) ?? 0 }
    const ratio = ap > 0 ? Math.min(5, Math.max(0.5, fb / ap)) : 1
    for (const [d, v] of apple) if (!installs.has(d)) installs.set(d, v * ratio)
  } else {
    for (const [d, v] of apple) installs.set(d, v)
  }
  const recent = dates.slice(-28)
  const installs28 = recent.reduce((a, d) => a + (installs.get(d) ?? 0), 0)
  const installsPerDay = installs28 / Math.max(1, recent.length)

  // The user's day 1 / 7 / 30 take the place of the measured ones (as if
  // thousands of players stood behind them), the rest of the curve stays.
  const ovPoints = ov ? ([[1, ov.d1], [7, ov.d7], [30, ov.d30]] as const).filter(([, v]) => typeof v === 'number') : []
  const points = ret?.curve.filter(p => !ovPoints.some(([d]) => d === p.day)) ?? []
  const shape = ovPoints.length || ret
    ? retentionCurve([...points, ...ovPoints.map(([day, v]) => ({ day, rate: (v as number) / 100, of: 10000 }))])
      ?? (ret ? retentionCurve(ret.curve) : null)
    : null
  // Players a day are counted with the MEASURED curve, so "if more came back"
  // means each player plays more days at today's value, not today's earnings
  // spread thinner over players who were never there.
  const measuredShape = ovPoints.length && ret ? retentionCurve(ret.curve) ?? shape : shape
  const at = (day: number) => ret?.curve.find(p => p.day === day)?.rate ?? null
  const mine = (d: 1 | 7 | 30) => { const v = ov?.[`d${d}`]; return typeof v === 'number' ? v / 100 : at(d) }
  const retention = ret || ovPoints.length
    ? { source: ret?.source ?? 'firebase', d1: mine(1), d7: mine(7), d30: mine(30), fitted: !!shape?.fitted, players: ret?.users ?? 0 }
    : null

  let playersPerDay: number | null = null
  let perPlayerDay: Economics['perPlayerDay'] = null
  let ltv: Economics['ltv'] = null
  let curve: number[] = []
  let playDays: number | null = null
  if (shape && (revenue28 > 0 || typeof ov?.perPlayerDay === 'number')) {
    // Before the install history begins, the earliest four weeks' rate stands in
    // (back to the app's first sale, when the ledger knows it).
    const known = dates.filter(d => (installs.get(d) ?? 0) > 0)
    const first = known[0] ?? dates[0]!
    const early = known.slice(0, 28).reduce((a, d) => a + (installs.get(d) ?? 0), 0) / Math.max(1, Math.min(28, known.length))
    const appDays = readStats().days[app.id]
    const born = appDays ? Object.keys(appDays).sort()[0] ?? first : first
    let players = 0
    for (const d of recent) {
      for (let k = 0; k <= LTV_DAYS; k++) {
        const day = addDays(d, -k)
        const inst = installs.has(day) ? installs.get(day)! : day < first && day >= born ? early : 0
        players += inst * measuredShape!.curve[k]!
      }
    }
    playersPerDay = players / Math.max(1, recent.length)
    if (playersPerDay > 0) {
      const per = typeof ov?.perPlayerDay === 'number' ? ov.perPlayerDay : revenue28 / players
      const adShare = revenue28 > 0 ? ads28 / revenue28 : 0
      perPlayerDay = { total: per, ads: per * adShare, sales: per * (1 - adShare) }
      curve = shape.curve.map(r => Math.round(r * per * 1e5) / 1e5)
      ltv = { d7: per * sumTo(shape.curve, 7), d30: per * sumTo(shape.curve, 30), d90: per * sumTo(shape.curve, 90), d180: per * sumTo(shape.curve, 180), d365: per * sumTo(shape.curve, 365) }
      playDays = sumTo(shape.curve, 365)
    }
  }

  const perInstall = installs28 > 0 ? revenue28 / installs28 : null
  let adsBlock: Economics['ads'] = null
  if (last90.spend > 0 || typeof ov?.cpi === 'number') {
    const cpi = typeof ov?.cpi === 'number' && ov.cpi > 0 ? ov.cpi : last90.paidInstalls > 0 ? last90.spend / last90.paidInstalls : null
    let paybackDay: number | null = null
    if (cpi !== null && curve.length) {
      let acc = 0
      for (let t = 0; t <= LTV_DAYS; t++) { acc += curve[t]!; if (acc >= cpi) { paybackDay = t; break } }
    }
    adsBlock = {
      spend: round(last90.spend), installs: last90.paidInstalls, cpi: cpi === null ? null : round(cpi), paybackDay,
      roas30: cpi && ltv ? Math.round((ltv.d30 / cpi) * 100) / 100 : null,
      roas365: cpi && ltv ? Math.round((ltv.d365 / cpi) * 100) / 100 : null,
    }
  }
  const players28 = playersPerDay !== null ? playersPerDay * recent.length : null
  const confidence: Economics['confidence'] = !ltv ? 'none'
    : (retention?.players ?? 0) >= 300 && shape?.fitted && retention?.source === 'firebase' ? 'good' : 'rough'
  return {
    id: app.id, name: app.name,
    installsPerDay: Math.round(installsPerDay * 10) / 10, installsFrom: from,
    playersPerDay: playersPerDay === null ? null : Math.round(playersPerDay),
    perPlayerDay: perPlayerDay && { total: round4(perPlayerDay.total), ads: round4(perPlayerDay.ads), sales: round4(perPlayerDay.sales) },
    perInstall: perInstall === null ? null : round4(perInstall),
    retention,
    ltv: ltv && { d7: round4(ltv.d7), d30: round4(ltv.d30), d90: round4(ltv.d90), d180: round4(ltv.d180), d365: round4(ltv.d365) },
    playDays: playDays === null ? null : Math.round(playDays * 10) / 10,
    ads: adsBlock,
    maxCpi: ltv && { d90: round4(ltv.d90), d180: round4(ltv.d180), d365: round4(ltv.d365) },
    adLoad: players28 ? { perPlayerDay: Math.round((adImps28 / players28) * 10) / 10, ecpm: adImps28 > 0 ? round(ads28 / adImps28 * 1000) : null } : null,
    confidence,
    curve,
  }
}

const round4 = (n: number) => Math.round(n * 10000) / 10000

// ── The forecast ─────────────────────────────────────────────────────────────

const HISTORY = 364

function monthEnd(date: string): string {
  const d = new Date(`${date.slice(0, 7)}-01T00:00:00Z`)
  d.setUTCMonth(d.getUTCMonth() + 1)
  d.setUTCDate(0)
  return d.toISOString().slice(0, 10)
}

const monthName = (date: string) => new Date(`${date}T00:00:00Z`).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' })

let memo: { key: string; value: Forecast } | null = null

export function appForecast(opts: { apps?: string[] } = {}): Forecast {
  const prefs = readPrefs()
  const stats = readStats()
  const probe = buildReport({ from: '', to: '' })
  // Forecast from the newest day the sales ledger has, so a day the ads have
  // and Apple has not published yet does not read as a collapse.
  const asOf = probe.coverage.sales ?? [probe.coverage.admob, probe.coverage.unity].filter((x): x is string => !!x).sort().pop() ?? probe.to
  const key = JSON.stringify([asOf, stats.lastRun?.at, prefs, opts.apps ?? [], probe.coverage, Object.keys(stats.salesDays).length, analyticsStatus().lastRun?.at ?? null, analyticsStatus().streams.map(st => st.app)])
  if (memo?.key === key) return memo.value

  const from = addDays(asOf, -(HISTORY - 1))
  const r: Report = buildReport({ from, to: asOf, group: 'day', apps: opts.apps })
  const dates = r.series.map(s => s.key)
  const revenue = r.series.map(s => s.proceeds + s.adRevenue)
  const proceeds = r.series.map(s => s.proceeds)
  const adRevenue = r.series.map(s => s.adRevenue)
  const downloads = r.series.map(s => s.downloads)
  const spend = r.series.map(s => s.spend)
  // An app's history starts at its first figure; the empty days before it are not a trend.
  const firstAt = revenue.findIndex((v, i) => v > 0 || downloads[i]! > 0)
  const start = firstAt < 0 ? Math.max(0, dates.length - 28) : firstAt
  const cut = <T,>(a: T[]) => a.slice(start)
  const D = cut(dates), Y = cut(revenue), P = cut(proceeds), A = cut(adRevenue), N = cut(downloads)

  const mRev = fit(Y, D), mPro = fit(P, D), mAds = fit(A, D), mDl = fit(N, D)
  const btRev = backtest(Y, D), btDl = backtest(N, D)
  // Projected a little past a year, so the twelfth whole month is complete.
  const horizon = 400
  const fRev = project(mRev, asOf, horizon)
  const fPro = project(mPro, asOf, horizon), fAds = project(mAds, asOf, horizon)
  // The halves are fitted on their own; scale them to the whole so they add up.
  const parts = fPro.map((p, i) => p + fAds[i]!)
  const fDl = project(mDl, asOf, horizon)
  const spend14 = spend.slice(-14).reduce((a, b) => a + b, 0) / 14
  const costsDay = (prefs.costs ?? 0) * 12 / 365

  // The user's own values for this view: one app's when one app is picked, else all apps'.
  const scope = opts.apps?.length === 1 ? opts.apps[0]! : ''
  const ov = prefs.forecast[scope] ?? null

  /** One way the year could go, day by day: what the stretches and months add up. */
  interface Series { rev: number[]; pro: number[]; ads: number[]; dl: number[]; spendDay: number; costsDay: number }
  const base: Series = { rev: fRev, pro: fPro, ads: fAds, dl: fDl, spendDay: spend14, costsDay }

  const toDays = (S: Series): ForecastDay[] =>
    S.rev.slice(0, 365).map((v, i) => {
      const k = i + 1
      const s = Math.sqrt(mRev.sigmaDay ** 2 + btRev.sigma ** 2 * k / 28)
      const sd = Math.sqrt(mDl.sigmaDay ** 2 + btDl.sigma ** 2 * k / 28)
      return {
        date: addDays(asOf, k), revenue: round(v), lo: round(v * Math.exp(-Z80 * s)), hi: round(v * Math.exp(Z80 * s)),
        downloads: Math.round(S.dl[i]! * 10) / 10, dlLo: Math.round(S.dl[i]! * Math.exp(-Z80 * sd) * 10) / 10, dlHi: Math.round(S.dl[i]! * Math.exp(Z80 * sd) * 10) / 10,
        spend: round(S.spendDay),
      }
    })
  const ahead = toDays(base)

  type Actual = { revenue: number; downloads: number; spend: number; proceeds: number; adRevenue: number; days: number }
  const stretchOf = (S: Series) => (label: string, a: string, b: string, actual?: Actual): Stretch => {
    const i0 = Math.max(0, daysBetween(asOf, a) - 1), i1 = Math.min(horizon - 1, daysBetween(asOf, b) - 1)
    let rev = 0, pro = 0, ads = 0, dl = 0, sp = 0
    for (let i = i0; i <= i1; i++) {
      rev += S.rev[i]!; dl += S.dl[i]!; sp += S.spendDay
      const whole = S.pro[i]! + S.ads[i]!
      const share = whole > 0 ? S.rev[i]! / whole : 0
      pro += S.pro[i]! * share; ads += S.ads[i]! * share
    }
    const days = i1 - i0 + 1
    const rb = band(rev, btRev.sigma, mRev.sigmaDay, days, i0)
    const db = band(dl, btDl.sigma, mDl.sigmaDay, days, i0)
    const add = actual ?? { revenue: 0, downloads: 0, spend: 0, proceeds: 0, adRevenue: 0, days: 0 }
    const totalDays = days + add.days
    const costs = S.costsDay * totalDays
    const revenueBand = { value: round(rb.value + add.revenue), lo: round(rb.lo + add.revenue), hi: round(rb.hi + add.revenue) }
    const spent = sp + add.spend
    return {
      label, from: actual ? addDays(a, -add.days) : a, to: b, days: totalDays,
      revenue: revenueBand, proceeds: round(pro + add.proceeds), adRevenue: round(ads + add.adRevenue),
      downloads: { value: Math.round(db.value + add.downloads), lo: Math.round(db.lo + add.downloads), hi: Math.round(db.hi + add.downloads) },
      spend: round(spent), costs: round(costs),
      net: { value: round(revenueBand.value - spent - costs), lo: round(revenueBand.lo - spent - costs), hi: round(revenueBand.hi - spent - costs) },
      ...(actual ? { actual: round(add.revenue) } : {}),
    }
  }

  // This month: what already happened plus the rest of it.
  const monthStart = `${addDays(asOf, 1).slice(0, 7)}-01`
  const soFarIdx = dates.findIndex(d => d >= monthStart)
  const soFar = soFarIdx < 0 ? null : r.series.slice(soFarIdx)
  const actual = soFar ? {
    revenue: soFar.reduce((a, s) => a + s.proceeds + s.adRevenue, 0), downloads: soFar.reduce((a, s) => a + s.downloads, 0),
    spend: soFar.reduce((a, s) => a + s.spend, 0), proceeds: soFar.reduce((a, s) => a + s.proceeds, 0),
    adRevenue: soFar.reduce((a, s) => a + s.adRevenue, 0), days: soFar.length,
  } : undefined
  const thisEnd = monthEnd(addDays(asOf, 1))
  const nextStart = addDays(thisEnd, 1)
  const calendarOf = (S: Series) => {
    const st = stretchOf(S)
    const months: Stretch[] = []
    for (let s = nextStart, k = 0; k < 12 && daysBetween(asOf, s) <= horizon; k++) {
      const e = monthEnd(s)
      if (daysBetween(asOf, e) > horizon) break
      months.push(st(monthName(s), s, e))
      s = addDays(e, 1)
    }
    return {
      stretches: {
        restOfMonth: st(monthName(addDays(asOf, 1)), addDays(asOf, 1), thisEnd, actual),
        nextMonth: st(monthName(nextStart), nextStart, monthEnd(nextStart)),
        next30: st('Next 30 days', addDays(asOf, 1), addDays(asOf, 30)),
        next90: st('Next 90 days', addDays(asOf, 1), addDays(asOf, 90)),
        next365: st('Next 12 months', addDays(asOf, 1), addDays(asOf, 365)),
      },
      months,
    }
  }
  const cal = calendarOf(base)
  const { restOfMonth } = cal.stretches
  const months = cal.months

  const last28 = Y.slice(-28).reduce((a, b) => a + b, 0)
  const prev28 = Y.length >= 56 ? Y.slice(-56, -28).reduce((a, b) => a + b, 0) : 0

  let goal: Forecast['goal'] = null
  if (prefs.goal) {
    const sigma = Math.max(0.03, Math.log(Math.max(1e-6, restOfMonth.revenue.hi) / Math.max(1e-6, restOfMonth.revenue.value)) / Z80)
    const chance = restOfMonth.revenue.value > 0 ? 1 - phi(Math.log(prefs.goal / restOfMonth.revenue.value) / sigma) : 0
    goal = { amount: prefs.goal, projected: restOfMonth.revenue.value, chance: Math.round(chance * 100) / 100 }
  }

  // Per app.
  const appRows: Forecast['apps'] = []
  const economics: Economics[] = []
  const ownEconomics: Economics[] = []
  const appMonthly = new Map<string, number[]>()
  const last90From = Math.max(0, dates.length - 90)
  for (const a of r.byApp) {
    // byApp is the report's app picker and ignores the filter; here it is the answer.
    if (opts.apps && !opts.apps.includes(a.id)) continue
    const daily = a.series
    const y = daily.map(m => m.proceeds + m.adRevenue)
    const begin = y.findIndex((v, i) => v > 0 || daily[i]!.downloads > 0)
    if (begin < 0) continue
    const m = fit(y.slice(begin), dates.slice(begin))
    const bt = backtest(y.slice(begin), dates.slice(begin))
    const path = project(m, asOf, horizon)
    const next = path.slice(0, 30).reduce((s, v) => s + v, 0)
    appMonthly.set(a.id, months.map(mo => {
      let t = 0
      for (let i = Math.max(0, daysBetween(asOf, mo.from) - 1); i <= Math.min(horizon - 1, daysBetween(asOf, mo.to) - 1); i++) t += path[i]!
      return t
    }))
    const l28 = y.slice(-28).reduce((s, v) => s + v, 0)
    appRows.push({ id: a.id, name: a.name, last28: round(l28), next30: band(next, bt.sigma, m.sigmaDay, 30), trendPerMonth: perMonth(m), share: last28 > 0 ? Math.round((l28 / last28) * 1000) / 1000 : 0, months: [] })
    const l90 = daily.slice(last90From).reduce((acc, d) => {
      acc.spend += d.spend; acc.paidInstalls += d.paidInstalls; return acc
    }, { spend: 0, paidInstalls: 0 })
    const e = economicsFor({ id: a.id, name: a.name }, daily, dates, l90)
    if (e.installsPerDay > 0 || e.ads) {
      economics.push(e)
      if (ov) ownEconomics.push(economicsFor({ id: a.id, name: a.name }, daily, dates, l90, ov))
    }
  }
  appRows.sort((x, y) => y.next30.value - x.next30.value)
  // Each app's months, scaled so they add up to the whole's (each app is fitted on its own).
  months.forEach((mo, k) => {
    const sum = appRows.reduce((t, a) => t + (appMonthly.get(a.id)?.[k] ?? 0), 0)
    const f = sum > 0 ? mo.revenue.value / sum : 0
    for (const a of appRows) a.months.push(round((appMonthly.get(a.id)?.[k] ?? 0) * f))
  })
  ownEconomics.sort((x, y) => economics.findIndex(e => e.id === x.id) - economics.findIndex(e => e.id === y.id))

  // The months already gone, for the bars: whole months only, the last six.
  const past: PastMonth[] = []
  for (let mo = `${dates[0]!.slice(0, 7)}-01`; mo < monthStart; mo = addDays(monthEnd(mo), 1)) {
    if (mo < dates[0]!) continue
    const end = monthEnd(mo)
    const i0 = dates.indexOf(mo), i1 = dates.indexOf(end)
    if (i0 < 0 || i1 < 0) continue
    const slice = r.series.slice(i0, i1 + 1)
    const sum = (f: (m: Measures) => number) => round(slice.reduce((t, x) => t + f(x), 0))
    const apps: Record<string, number> = {}
    for (const a of r.byApp) {
      if (opts.apps && !opts.apps.includes(a.id)) continue
      const v = a.series.slice(i0, i1 + 1).reduce((t, x) => t + x.proceeds + x.adRevenue, 0)
      if (v > 0) apps[a.id] = round(v)
    }
    past.push({
      label: monthName(mo), from: mo, to: end,
      revenue: sum(x => x.proceeds + x.adRevenue), proceeds: sum(x => x.proceeds), adRevenue: sum(x => x.adRevenue),
      downloads: Math.round(slice.reduce((t, x) => t + x.downloads, 0)), spend: sum(x => x.spend), costs: round(costsDay * slice.length),
      apps,
    })
  }
  const pastMonths = past.filter(p => p.revenue > 0 || p.downloads > 0).slice(-6)

  // What the form starts from: the measured values, the app with most players standing in for "all".
  const lead = [...economics].sort((x, y) => y.installsPerDay - x.installsPerDay)[0]
  const measured: ForecastOverrides = {
    earnDay: round(mRev.level), growth: perMonth(mRev), dlDay: Math.round(mDl.level * 10) / 10, dlGrowth: perMonth(mDl),
    spendDay: round(spend14), costs: prefs.costs,
    d1: lead?.retention?.d1 != null ? Math.round(lead.retention.d1 * 1000) / 10 : null,
    d7: lead?.retention?.d7 != null ? Math.round(lead.retention.d7 * 1000) / 10 : null,
    d30: lead?.retention?.d30 != null ? Math.round(lead.retention.d30 * 1000) / 10 : null,
    perPlayerDay: lead?.perPlayerDay?.total ?? null,
    cpi: lead?.ads?.cpi ?? null,
  }

  // The same year with the user's values: their starting level and steady
  // monthly growth where they gave one, the measured model where they did not.
  let own: OwnForecast | null = null
  if (ov) {
    const path = (m: Model, measuredPath: number[], level?: number | null, growth?: number | null) =>
      level == null && growth == null ? measuredPath : measuredPath.map((_, i) => {
        const k = i + 1
        const trend = growth != null ? Math.pow(1 + growth / 100, k / 30.44) : grown(m, k)
        return (level ?? m.level) * trend * m.weekday[dow(addDays(asOf, k))]!
      })
    const rev = path(mRev, fRev, ov.earnDay, ov.growth)
    const ratio = rev.map((v, i) => (fRev[i]! > 0 ? v / fRev[i]! : 0))
    // A level typed for an app with no measured split: call it all sales.
    const pro = fPro.map((v, i) => (fRev[i]! > 0 ? v * ratio[i]! : rev[i]!))
    const ads = fAds.map((v, i) => (fRev[i]! > 0 ? v * ratio[i]! : 0))
    const S: Series = {
      rev, pro, ads, dl: path(mDl, fDl, ov.dlDay, ov.dlGrowth),
      spendDay: ov.spendDay ?? spend14, costsDay: ov.costs != null ? ov.costs * 12 / 365 : costsDay,
    }
    const c = calendarOf(S)
    own = {
      ahead: toDays(S), stretches: c.stretches, months: c.months,
      trend: { revenuePerMonth: ov.growth ?? perMonth(mRev), downloadsPerMonth: ov.dlGrowth ?? perMonth(mDl) },
      economics: ownEconomics, measured,
    }
  }
  economics.sort((x, y) => (y.ltv?.d365 ?? -1) * y.installsPerDay - (x.ltv?.d365 ?? -1) * x.installsPerDay)

  const checks = Math.max(btRev.checks, btDl.checks)
  const accuracy = {
    checks, revenueError: btRev.error, downloadsError: btDl.error,
    detail: checks
      ? `Run from ${checks === 1 ? '4 weeks' : `${checks * 4} weeks`} back and checked against what happened, the 28-day earnings forecast was off by ${btRev.error ?? '?'}% on average${btDl.error !== null ? ` and downloads by ${btDl.error}%` : ''}.`
      : 'Not enough history to test the method on yet (it needs twelve weeks); the ranges are wider until it can be.',
  }

  const value: Forecast = {
    asOf, currency: r.currency, approx: r.approx, horizon: 365,
    costs: prefs.costs,
    goal,
    history: r.series.slice(-120).map(s => ({ date: s.key, revenue: round(s.proceeds + s.adRevenue), proceeds: round(s.proceeds), adRevenue: round(s.adRevenue), downloads: s.downloads, spend: round(s.spend) })),
    ahead,
    stretches: cal.stretches,
    months,
    runRate: { daily: round(last28 / 28), monthly: round(last28 / 28 * 30.44), yearly: round(last28 / 28 * 365) },
    trend: { revenuePerMonth: perMonth(mRev), downloadsPerMonth: perMonth(mDl), last28vsPrev: prev28 > 0 ? Math.round(((last28 - prev28) / prev28) * 100) : null },
    weekday: mRev.weekday.map(w => Math.round(w * 100) / 100),
    accuracy,
    method: 'Each figure is a level × a weekday pattern × a trend, fitted on the last twelve weeks (recent weeks count more). The trend fades by 15% a week, so a good month is not stretched into a fortune. Ad spend is assumed to carry on at the last two weeks’ rate. The range is where 8 out of 10 outcomes should land, sized by how wrong the same method was on the weeks already gone.',
    apps: appRows,
    economics,
    advice: [],
    gaps: [],
    past: pastMonths,
    scope, overrides: ov, own, measured,
  }
  value.advice = adviceFor(value)
  value.gaps = gapsFor(value, r, D.length)
  memo = { key, value }
  return value
}

// ── What the numbers suggest ────────────────────────────────────────────────

function cash(v: number, currency: string): string {
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency, maximumFractionDigits: Math.abs(v) >= 100 ? 0 : Math.abs(v) >= 1 ? 2 : 3 }).format(v)
  } catch { return `${v.toFixed(2)} ${currency}` }
}

function adviceFor(f: Forecast): Advice[] {
  const out: Advice[] = []
  const c = (v: number) => cash(v, f.currency)
  for (const e of f.economics) {
    if (e.ads?.cpi && e.ltv) {
      if (e.ads.paybackDay !== null && e.ads.paybackDay <= 90) {
        out.push({ id: `pays-${e.id}`, tone: 'good', app: e.id, text: `${e.name}: an install bought on ads costs ${c(e.ads.cpi)} and pays itself back in about ${e.ads.paybackDay} days. Room to spend more while that holds — up to ${c(e.ltv.d90)} an install still pays back in 90 days.` })
      } else if (e.ads.paybackDay !== null) {
        out.push({ id: `slow-${e.id}`, tone: 'warn', app: e.id, text: `${e.name}: an ad install costs ${c(e.ads.cpi)} and takes about ${e.ads.paybackDay} days to pay back. To pay back in 90 days it should cost under ${c(e.ltv.d90)} — lower the bids or the target cost.` })
      } else {
        out.push({ id: `loses-${e.id}`, tone: 'bad', app: e.id, text: `${e.name}: an ad install costs ${c(e.ads.cpi)} but a player earns about ${c(e.ltv.d365)} in a whole year, so each one loses ${c(e.ads.cpi - e.ltv.d365)}. Cap the cost per install at ${c(e.ltv.d180)} or pause until retention or earnings per player go up.` })
      }
    }
    const d1 = e.retention?.d1 ?? null, d7 = e.retention?.d7 ?? null
    if (d1 !== null && e.retention!.players >= 100 && d1 < 0.25) {
      out.push({ id: `d1-${e.id}`, tone: 'warn', app: e.id, text: `${e.name}: ${Math.round(d1 * 100)}% come back the day after installing, under the 25% aim. The first minutes decide that: a shorter tutorial, an early win, a reason to return tomorrow (a daily puzzle, a streak). Each extra point of day-1 retention is worth roughly ${e.ltv ? c(e.ltv.d365 * 0.01 / d1) : 'a little'} more per player over a year.` })
    } else if (d7 !== null && e.retention!.players >= 100 && d7 < 0.1) {
      out.push({ id: `d7-${e.id}`, tone: 'warn', app: e.id, text: `${e.name}: ${Math.round(d7 * 100)}% are still playing after a week, under the 10% aim. Reasons to come back (daily challenges, streaks, a reminder notification) move this most.` })
    }
    if (e.perPlayerDay && e.perPlayerDay.total > 0 && e.perPlayerDay.sales / e.perPlayerDay.total < 0.05 && e.playersPerDay && e.playersPerDay >= 50) {
      out.push({ id: `iap-${e.id}`, tone: 'warn', app: e.id, text: `${e.name} earns almost only from ads (${c(e.perPlayerDay.ads)} a player a day). A "remove ads" purchase or a small premium pack usually adds 10–30% for games like this, from the players who play most.` })
    }
    if (e.adLoad?.perPlayerDay !== null && e.adLoad?.perPlayerDay !== undefined && e.playersPerDay && e.playersPerDay >= 50) {
      if (e.adLoad.perPlayerDay < 2) out.push({ id: `adload-${e.id}`, tone: 'warn', app: e.id, text: `${e.name} shows about ${e.adLoad.perPlayerDay} ads a player a day. A rewarded ad (a hint, an extra life) earns more per view and players choose it, so it rarely costs retention.` })
    }
  }
  const t = f.trend.revenuePerMonth
  if (t !== null && t <= -15) out.push({ id: 'trend-down', tone: 'bad', text: `Earnings are falling about ${Math.abs(t)}% a month. At that pace the next 12 months come to ${c(f.stretches.next365.revenue.value)}, against ${c(f.runRate.yearly)} if today's rate held.` })
  else if (t !== null && t >= 15) out.push({ id: 'trend-up', tone: 'good', text: `Earnings are growing about ${t}% a month. The forecast lets that fade, so it is cautious: ${c(f.stretches.next365.revenue.value)} over the next 12 months.` })
  if (f.goal) {
    const p = Math.round(f.goal.chance * 100)
    out.push({ id: 'goal', tone: p >= 60 ? 'good' : p >= 30 ? 'warn' : 'bad', text: `The month's goal of ${c(f.goal.amount)}: about a ${p}% chance, heading for ${c(f.goal.projected)}.` })
  }
  const top = f.apps[0]
  if (top && top.share >= 0.8 && f.apps.length > 1) out.push({ id: 'concentration', tone: 'warn', app: top.id, text: `${top.name} makes ${Math.round(top.share * 100)}% of the money. Anything that hits it (a policy change, an ad network, a bad update) hits the whole business; its retention and ads are where an hour is worth most.` })
  return out.slice(0, 8)
}

// ── What is missing ──────────────────────────────────────────────────────────

function gapsFor(f: Forecast, r: Report, days: number): Gap[] {
  const out: Gap[] = []
  const prefs = readPrefs()
  const ads = adsStatus()
  const analytics = analyticsStatus()
  if (!r.coverage.sales) out.push({ id: 'appstore', tone: 'bad', title: 'App Store sales are not read', why: 'Downloads and sales are the base of every figure here.', fix: 'Settings → App Store: paste the App Store Connect key.' })
  if (r.coverage.sales && !r.coverage.analytics) out.push({ id: 'analytics', tone: 'warn', title: 'Apple\'s analytics have not arrived', why: 'Without them there is no store traffic, sessions or Apple retention.', fix: 'Nothing to do but wait a day or two after the key is added; if it lasts, read again from the corner.' })
  if (!ads.admob.connected) out.push({ id: 'admob', tone: 'warn', title: 'AdMob is not connected', why: 'Ad earnings from AdMob are missing from every total and forecast, and from what a player is worth.', fix: 'Settings → App Store → AdMob: sign in with Google.' })
  else if (ads.admob.lastRun && !ads.admob.lastRun.ok) out.push({ id: 'admob-fail', tone: 'bad', title: 'AdMob\'s last read failed', why: ads.admob.lastRun.detail, fix: 'Settings → App Store → AdMob: sign in again.' })
  if (!ads.unity.connected) out.push({ id: 'unity', tone: 'info', title: 'Unity Ads is not connected', why: 'Only matters if an app shows Unity ads.', fix: 'Settings → App Store → Unity Ads: the organization id and a key.' })
  const noLtv = f.economics.filter(e => !e.ltv && e.installsPerDay >= 1)
  if (noLtv.length) out.push({
    id: 'retention', tone: 'warn', title: `No retention for ${noLtv.map(e => e.name).join(', ')}`,
    why: 'Without who comes back, a player\'s lifetime value, the payback day and the most an install may cost cannot be worked out.',
    fix: analytics.connected ? 'Add Firebase (Google Analytics) to the app and link its stream in Settings → App Store → Firebase retention.' : 'Settings → App Store → Firebase retention: sign in with Google; apps without Firebase fall back to Apple\'s sample once it arrives.',
  })
  const appleOnly = f.economics.filter(e => e.retention?.source === 'apple')
  if (appleOnly.length) out.push({ id: 'retention-apple', tone: 'info', title: `${appleOnly.map(e => e.name).join(', ')}: retention from Apple's sample only`, why: 'Apple counts only devices that share analytics (often a third), so lifetime value is rougher.', fix: 'Add Firebase to the app for every player.' })
  const android = f.economics.some(e => e.installsFrom === 'firebase') || r.ads.byPlatform.some(p => /android/i.test(p.label) && p.revenue > 0)
  out.push({
    id: 'play', tone: android ? 'warn' : 'info', title: 'Google Play is not read',
    why: android
      ? 'Android players\' ad earnings are counted (AdMob) but Android downloads, Play purchases, ratings and Play\'s own retention are not, so Android is only half in the picture.'
      : 'Any Android version\'s downloads and purchases would be missing.',
    fix: 'Needs a Google Cloud service account invited to Play Console with "View financial data", reading the monthly reports from its Cloud Storage bucket. Not built yet: ask for it once a service account exists.',
  })
  out.push({ id: 'payouts', tone: 'info', title: 'Apple\'s payments are not read', why: 'Sales figures are Apple\'s daily estimates before tax withholding and adjustments; what reaches the bank can differ by a few percent, and arrives about 33 days after each fiscal month.', fix: 'Apple\'s Finance Reports use the same key (Finance role). Ask for it to be added when the payout figure matters.' })
  if (!appleAdsStatus().connected && !metaAdsStatus().connected) out.push({ id: 'spend', tone: 'info', title: 'No ad spend connected', why: 'What is left after advertising and the cost of an install need it.', fix: 'Settings → App Store → Apple Ads or Meta Ads.' })
  else out.push({ id: 'attribution', tone: 'info', title: 'Installs are matched to ads by the networks\' own counts', why: 'There is no measurement inside the apps saying which player came from which ad, so a campaign\'s return is an estimate (its credited installs × what an average player earns).', fix: 'Apple\'s AdServices token and Meta\'s SDK install events inside Sudoku would make it exact; that is an app change.' })
  if (days < 365) out.push({ id: 'seasons', tone: 'info', title: `${days} days of history`, why: 'A forecast sees the weekly pattern and the trend, but not the seasons (Christmas, summer, back to school) until there is a year behind it. Expect those months to land outside the range.', fix: 'Nothing to do: it fills in by itself. Apple keeps a year; the dashboard keeps it after that.' })
  if (prefs.costs === null) out.push({ id: 'costs', tone: 'info', title: 'Running costs are not entered', why: 'What is left counts ads but not the developer programme, servers or tools.', fix: 'Enter a monthly figure on this screen.' })
  const order = { bad: 0, warn: 1, info: 2 }
  return out.sort((a, b) => order[a.tone] - order[b.tone])
}
