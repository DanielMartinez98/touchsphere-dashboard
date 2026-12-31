// The Apps corner's first screen: what happened, said before anything is asked.
//
// The report (app-report.ts) answers any question about any range, which is
// also its weakness: it only answers. Somebody has to pick the range, the
// figure and the cut before a drop in one country or an ad network that
// stopped filling shows up. This reads the same stored days and says those
// things outright:
//
//   day      the newest published day against a usual one for that weekday
//   week     the last seven days against the seven before
//   month    so far, where it is heading, last month, and the goal if one is set
//   notes    what changed: an app up or down by a quarter, the country behind
//            it, a network filling less or paying less per ad, a source that
//            went quiet, crashes doubling, a record day
//   apps     one row per app: yesterday, the week, what a download is worth,
//            its best day and what it has made since the history starts
//   records  the best day and the best month on record
//
// "Usual" is the mean of the same weekday over the four weeks before, never
// yesterday against the day before it: a Saturday always beats a Friday for a
// game, and a note that fires every weekend is a note nobody reads.
//
// Nothing here is fetched: it is arithmetic over one long report, memoised on
// what that report is made from (the last read of each source and the prefs).

import { addDays, appStoreConfigured, latestDay, readPrefs, readStats } from './app-store'
import { adsStatus, readAds } from './ads'
import { listingBrief, listingNotes, type ListingBrief } from './app-listing'
import { appleAdsStatus, readAppleAds } from './apple-ads'
import { metaAdsStatus, readMetaAds } from './meta-ads'
import { analyticsStatus, retentionBrief } from './retention'

type RetentionBrief = NonNullable<ReturnType<typeof retentionBrief>>
import { NETWORK_NAME, add, buildReport, daysBetween, tidy, zero, type Measures, type Report } from './app-report'

export type NoteTone = 'warn' | 'bad' | 'good'

export interface SummaryNote {
  id:    string
  tone:  NoteTone
  text:  string
  /** The app the note is about, when it is about one: the screen opens it on a tap. */
  app?:  string
}

export interface AppRow {
  id:       string
  name:     string
  day:      Measures
  week:     Measures
  weekPrev: Measures
  /** Earnings per first-time download over the last 30 days; null with too few downloads to mean anything. */
  perDownload:   number | null
  /** Ads shown per session over the last 30 days. Sessions count only users who share analytics, so this runs high. */
  adsPerSession: number | null
  /** What it earned on each of the last 14 days, oldest first. */
  trend:    number[]
  best:     { date: string; revenue: number } | null
  lifetime: { since: string; downloads: number; revenue: number } | null
  /** Its store page (stars, the version on sale, the one in review). Null for an app only an ad network knows. */
  listing:  ListingBrief | null
  /** Day 1 and day 7 retention over the last 30 days of installs, from Firebase or else Apple. Null with neither. */
  retention: RetentionBrief | null
}

export interface AppSummary {
  asOf:     string
  currency: string
  approx:   boolean
  /** False while Apple has not published the newest day yet: its figures are the ads alone. */
  dayComplete: boolean
  weekday:  string
  day:      { totals: Measures; usual: { revenue: number; downloads: number } | null; verdict: 'above' | 'below' | 'usual' | null }
  week:     { from: string; to: string; totals: Measures; prev: Measures }
  month:    {
    from: string; daysIn: number; daysTotal: number
    soFar: number; downloads: number; projected: number
    last: { total: number; sameDays: number } | null
    goal: number | null
  }
  notes:    SummaryNote[]
  apps:     AppRow[]
  records:  { bestDay: { date: string; revenue: number } | null; bestMonth: { month: string; revenue: number } | null; since: string | null }
}

const HISTORY = 400
const revenueOf = (m: Measures) => m.proceeds + m.adRevenue
const round2 = (n: number) => Math.round(n * 100) / 100

function sum(list: Measures[], from: number, to: number): Measures {
  const out = zero()
  for (let i = Math.max(0, from); i <= to && i < list.length; i++) add(out, list[i]!)
  return tidy(out)
}

function cash(v: number, currency: string): string {
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency, maximumFractionDigits: Math.abs(v) >= 100 ? 0 : 2 }).format(v)
  } catch {
    return `${v.toFixed(2)} ${currency}`
  }
}

const count = (n: number) => Math.round(n).toLocaleString('en-US')

function countryName(code: string): string {
  try {
    return new Intl.DisplayNames(['en'], { type: 'region' }).of(code) ?? code
  } catch {
    return code
  }
}

function dayWords(date: string): string {
  return new Date(`${date}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })
}

function weekdayOf(date: string): string {
  return new Date(`${date}T00:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' })
}

/** "up 12%" / "down 38%", or null when there is nothing to compare with. */
function moved(now: number, before: number): { pct: number; words: string } | null {
  if (before <= 0) return null
  const pct = Math.round(((now - before) / before) * 100)
  return { pct, words: `${pct >= 0 ? 'up' : 'down'} ${Math.abs(pct)}%` }
}

/** The country that accounts for most of a change in downloads, when one does. */
function countryBehind(now: Report, before: Report, delta: number): string | null {
  const was = new Map(before.byCountry.map(c => [c.code, c.downloads]))
  const codes = new Set([...now.byCountry.map(c => c.code), ...was.keys()])
  let top: { code: string; d: number } | null = null
  for (const code of codes) {
    const d = (now.byCountry.find(c => c.code === code)?.downloads ?? 0) - (was.get(code) ?? 0)
    if (Math.sign(d) === Math.sign(delta) && (!top || Math.abs(d) > Math.abs(top.d))) top = { code, d }
  }
  if (!top || top.code === '??' || Math.abs(top.d) < Math.abs(delta) * 0.4) return null
  return countryName(top.code)
}

let memo: { key: string; value: AppSummary } | null = null

export function appSummary(): AppSummary {
  const stats = readStats()
  const adStore = readAds()
  const prefs = readPrefs()
  const asOf = latestDay()
  const key = JSON.stringify([asOf, stats.lastRun?.at, adStore.lastRun, readAppleAds().lastRun, readMetaAds().lastRun, prefs, Object.keys(stats.salesDays).length, analyticsStatus().lastRun?.at ?? null])
  if (memo?.key === key) return memo.value

  const currency = prefs.currency
  const start = addDays(asOf, -(HISTORY - 1))
  const r = buildReport({ from: start, to: asOf, group: 'day' })
  const all = r.series as Measures[]
  const t = all.length - 1
  const at = (date: string) => daysBetween(start, date)

  // Where the history starts: the first day anything at all happened.
  let first = all.findIndex(m => m.downloads || m.updates || m.proceeds || m.adRevenue || m.adImpressions)
  if (first < 0) first = t + 1
  const have = t - first + 1
  const since = first <= t ? addDays(start, first) : null

  // ── The newest day against a usual one ──
  const dayComplete = !appStoreConfigured() || stats.salesDays[asOf] !== undefined
  const dayTotals = tidy({ ...(all[t] ?? zero()) })
  const same: Measures[] = []
  for (let k = 1; k <= 4; k++) if (t - 7 * k >= first) same.push(all[t - 7 * k]!)
  const usual = same.length >= 2
    ? { revenue: round2(same.reduce((n, m) => n + revenueOf(m), 0) / same.length), downloads: Math.round(same.reduce((n, m) => n + m.downloads, 0) / same.length) }
    : null
  let verdict: AppSummary['day']['verdict'] = null
  if (usual && dayComplete && usual.revenue > 0) {
    const ratio = revenueOf(dayTotals) / usual.revenue
    verdict = ratio >= 1.15 ? 'above' : ratio <= 0.85 ? 'below' : 'usual'
  }

  // ── The week ── asked of the report itself, so the figures here and on the
  // report's "7 days" agree to the cent (a sum of rounded days would not).
  const weekFrom = addDays(asOf, -6)
  const weekReport = buildReport({ from: weekFrom, to: asOf })
  const prevReport = buildReport({ from: addDays(asOf, -13), to: addDays(asOf, -7) })
  const week = weekReport.totals
  const weekPrev = prevReport.totals
  const twoWeeks = have >= 14

  // ── The month ──
  const monthFrom = `${asOf.slice(0, 7)}-01`
  const daysIn = Number(asOf.slice(8, 10))
  const daysTotal = new Date(Date.UTC(Number(asOf.slice(0, 4)), Number(asOf.slice(5, 7)), 0)).getUTCDate()
  const monthSoFar = buildReport({ from: monthFrom, to: asOf }).totals
  const recentDays = Math.max(1, Math.min(7, have))
  const recent = revenueOf(sum(all, t - recentDays + 1, t)) / recentDays
  const lastMonthEnd = addDays(monthFrom, -1)
  const lastMonthFrom = `${lastMonthEnd.slice(0, 7)}-01`
  const lastMonth = at(lastMonthFrom) >= first
    ? {
        total: round2(revenueOf(sum(all, at(lastMonthFrom), at(lastMonthEnd)))),
        sameDays: round2(revenueOf(sum(all, at(lastMonthFrom), Math.min(at(lastMonthEnd), at(lastMonthFrom) + daysIn - 1)))),
      }
    : null

  // ── Records ──
  let bestDay: { date: string; revenue: number } | null = null
  const months = new Map<string, number>()
  for (let i = first; i <= t; i++) {
    const v = revenueOf(all[i]!)
    const date = addDays(start, i)
    if (v > 0 && (!bestDay || v > bestDay.revenue)) bestDay = { date, revenue: round2(v) }
    months.set(date.slice(0, 7), (months.get(date.slice(0, 7)) ?? 0) + v)
  }
  let bestMonth: { month: string; revenue: number } | null = null
  for (const [month, v] of months) if (v > 0 && (!bestMonth || v > bestMonth.revenue)) bestMonth = { month, revenue: round2(v) }

  // ── One row per app ──
  const apps: AppRow[] = r.byApp.map(a => {
    const s = a.series
    let f = s.findIndex(m => m.downloads || m.updates || m.proceeds || m.adRevenue || m.adImpressions)
    if (f < 0) f = t + 1
    const month30 = sum(s, t - 29, t)
    let best: AppRow['best'] = null
    for (let i = f; i <= t; i++) {
      const v = revenueOf(s[i]!)
      if (v > 0 && (!best || v > best.revenue)) best = { date: addDays(start, i), revenue: round2(v) }
    }
    const life = sum(s, f, t)
    return {
      id: a.id, name: a.name,
      day: tidy({ ...(s[t] ?? zero()) }),
      week: weekReport.byApp.find(x => x.id === a.id)?.totals ?? sum(s, t - 6, t),
      weekPrev: prevReport.byApp.find(x => x.id === a.id)?.totals ?? sum(s, t - 13, t - 7),
      perDownload: month30.downloads >= 20 ? round2(revenueOf(month30) / month30.downloads) : null,
      adsPerSession: month30.sessions && month30.sessions >= 100 && month30.adImpressions > 0
        ? Math.round((month30.adImpressions / month30.sessions) * 10) / 10 : null,
      trend: s.slice(Math.max(0, t - 13), t + 1).map(m => round2(revenueOf(m))),
      best,
      lifetime: f <= t ? { since: addDays(start, f), downloads: life.downloads, revenue: round2(revenueOf(life)) } : null,
      listing: stats.apps[a.id] ? listingBrief(a.id) : null,
      retention: retentionBrief(a.id),
    }
  }).sort((a, b) => revenueOf(b.week) - revenueOf(a.week) || b.week.downloads - a.week.downloads || a.name.localeCompare(b.name))

  // ── What changed ──
  const notes: (SummaryNote & { weight: number })[] = []
  const TONE: Record<NoteTone, number> = { warn: 0, bad: 1, good: 2 }
  const note = (tone: NoteTone, id: string, text: string, weight: number, app?: string) =>
    notes.push({ id, tone, text, weight, ...(app ? { app } : {}) })

  const status = adsStatus()

  // A source that went quiet. These lead: every other figure is wrong while one is missing.
  if (stats.lastRun && !stats.lastRun.ok) {
    note('warn', 'apple-failed', `The last read from Apple failed: ${stats.lastRun.detail.slice(0, 160)}`, 100)
  } else if (appStoreConfigured() && r.coverage.sales && daysBetween(r.coverage.sales, asOf) >= 3
    && stats.salesDays[asOf] === undefined && stats.salesDays[addDays(asOf, -1)] === undefined) {
    note('warn', 'apple-quiet', `Apple has published no sales figures since ${dayWords(r.coverage.sales)}.`, 90)
  }
  for (const n of ['admob', 'unity'] as const) {
    if (!status[n].connected) continue
    const run = status[n].lastRun
    const latest = r.coverage[n]
    if (run && !run.ok) note('warn', `${n}-failed`, `The last read from ${NETWORK_NAME[n]} failed: ${run.detail.slice(0, 160)}`, 95)
    else if (latest && daysBetween(latest, asOf) >= 3) note('warn', `${n}-quiet`, `${NETWORK_NAME[n]} has sent no figures since ${dayWords(latest)}.`, 85)
  }
  // The two networks the apps are advertised on.
  for (const [n, st] of [['appleads', appleAdsStatus()], ['meta', metaAdsStatus()]] as const) {
    if (!st.connected) continue
    if (st.lastRun && !st.lastRun.ok) note('warn', `${n}-failed`, `The last read from ${NETWORK_NAME[n]} failed: ${st.lastRun.detail.slice(0, 160)}`, 94)
  }
  // Ad spend against what it brought: one note for the week, comparing the
  // cost of an install each network credits itself with what a download
  // earned over 30 days. Above that, every paid install loses money. One note
  // rather than one per network, so spending never crowds out the rest.
  if (week.spend > 0) {
    const month30 = sum(all, t - 29, t)
    const perDl = month30.downloads >= 20 ? revenueOf(month30) / month30.downloads : null
    const nets = weekReport.promo.byNetwork.filter(s => s.spend >= 1)
    const each = nets.map(s => s.installs ? `${s.label} ${cash(s.spend / s.installs, currency)} each` : `${s.label} ${cash(s.spend, currency)} for no installs`).join(', ')
    const installs = nets.reduce((n, s) => n + s.installs, 0)
    if (nets.length && !installs) {
      note('bad', 'spend', `Ads cost ${cash(week.spend, currency)} this week and credit themselves with no installs.`, 60)
    } else if (nets.length && perDl !== null) {
      const cpi = week.spend / installs
      const ratio = cpi / Math.max(perDl, 0.0001)
      const head = `Ads cost ${cash(week.spend, currency)} this week for ${count(installs)} installs (${each})`
      if (ratio >= 1.2) note('bad', 'spend', `${head}; a download earns about ${cash(perDl, currency)}, so each paid install loses about ${cash(cpi - perDl, currency)}.`, Math.min(55, 25 + ratio * 5))
      else if (ratio <= 0.8) note('good', 'spend', `${head}, under the ${cash(perDl, currency)} a download earns.`, 40)
    }
  }
  const adsStopped = new Set<string>()
  // An app whose ads stopped while the networks kept reporting: an SDK or an ad unit, not a slow day.
  if (have >= 10 && all[t]!.adImpressions + all[t - 1]!.adImpressions > 0) {
    for (const a of r.byApp) {
      const s = a.series
      const before = s.slice(t - 8, t - 1)
      const shownDays = before.filter(m => m.adImpressions > 0).length
      if (shownDays >= 6 && s[t]!.adImpressions === 0 && s[t - 1]!.adImpressions === 0) {
        const typical = before.reduce((n, m) => n + m.adImpressions, 0) / before.length
        adsStopped.add(a.id)
        note('warn', `ads-stopped:${a.id}`, `${a.name} has shown no ads for two days. It normally shows about ${count(typical)} a day.`, 80, a.id)
      }
    }
  }

  if (twoWeeks) {
    // Each app, this week against the last. One note per app: whichever of earnings and downloads moved more.
    const weekRevenue = revenueOf(week)
    for (const a of apps) {
      const rev = moved(revenueOf(a.week), revenueOf(a.weekPrev))
      const dl = moved(a.week.downloads, a.weekPrev.downloads)
      const revBig = rev && Math.abs(rev.pct) >= 25 && Math.abs(revenueOf(a.week) - revenueOf(a.weekPrev)) >= Math.max(1, weekRevenue * 0.03)
      const dlBig = dl && Math.abs(dl.pct) >= 25 && Math.abs(a.week.downloads - a.weekPrev.downloads) >= 10
      if (dlBig && (!revBig || Math.abs(dl!.pct) >= Math.abs(rev!.pct))) {
        const delta = a.week.downloads - a.weekPrev.downloads
        const where = countryBehind(
          buildReport({ from: weekFrom, to: asOf, apps: [a.id] }),
          buildReport({ from: addDays(asOf, -13), to: addDays(asOf, -7), apps: [a.id] }), delta)
        note(delta < 0 ? 'bad' : 'good', `downloads:${a.id}`,
          `${a.name} downloads are ${dl!.words} this week (${count(a.week.downloads)}, from ${count(a.weekPrev.downloads)})${where ? `, mostly ${where}` : ''}.`,
          Math.abs(dl!.pct), a.id)
      } else if (revBig && !adsStopped.has(a.id)) {
        note(rev!.pct < 0 ? 'bad' : 'good', `revenue:${a.id}`,
          `${a.name} earned ${cash(revenueOf(a.week), currency)} this week, ${rev!.words} from ${cash(revenueOf(a.weekPrev), currency)}.`,
          Math.abs(rev!.pct), a.id)
      }
    }
    // Each network: the share of requests that got an ad, and what a thousand ads paid.
    for (const now of weekReport.ads.byNetwork) {
      const was = prevReport.ads.byNetwork.find(x => x.key === now.key)
      if (!was) continue
      if (now.requests >= 500 && was.requests >= 500) {
        const fill = (now.matched / now.requests) * 100, fillWas = (was.matched / was.requests) * 100
        if (fillWas - fill >= 10) {
          note('bad', `fill:${now.key}`, `${now.label} filled ${Math.round(fill)}% of ad requests this week, down from ${Math.round(fillWas)}%.`, fillWas - fill + 20)
        }
      }
      if (now.impressions >= 1000 && was.impressions >= 1000) {
        const e = (now.revenue / now.impressions) * 1000, eWas = (was.revenue / was.impressions) * 1000
        const m = moved(e, eWas)
        if (m && Math.abs(m.pct) >= 25) {
          note(m.pct < 0 ? 'bad' : 'good', `ecpm:${now.key}`, `${now.label} paid ${cash(e, currency)} per 1,000 ads this week, ${m.words} from ${cash(eWas, currency)}.`, Math.abs(m.pct))
        }
      }
    }
    if ((week.crashes ?? 0) >= 10 && (week.crashes ?? 0) >= 2 * Math.max(1, weekPrev.crashes ?? 0)) {
      note('bad', 'crashes', `Crashes doubled this week: ${count(week.crashes ?? 0)}, from ${count(weekPrev.crashes ?? 0)}.`, 60)
    }
  }
  // The newest day against a usual one, when it is far enough off to be worth a sentence.
  if (usual && dayComplete && usual.revenue >= 1) {
    const m = moved(revenueOf(dayTotals), usual.revenue)
    if (m && Math.abs(m.pct) >= 30) {
      note(m.pct < 0 ? 'bad' : 'good', 'day',
        `${dayWords(asOf)} earned ${cash(revenueOf(dayTotals), currency)}, ${Math.abs(m.pct)}% ${m.pct < 0 ? 'under' : 'over'} a usual ${weekdayOf(asOf)} (${cash(usual.revenue, currency)}).`,
        Math.abs(m.pct) - 5)
    }
  }
  if (bestDay && bestDay.date === asOf && have >= 30 && dayComplete) {
    note('good', 'record', `${dayWords(asOf)} was the best day on record: ${cash(bestDay.revenue, currency)}.`, 70)
  }
  // The store pages: a rejection, a release, a low review nobody has answered.
  const storeApps = apps.filter(a => a.listing).map(a => a.id)
  for (const n of listingNotes(storeApps, Object.fromEntries(apps.map(a => [a.id, a.name])))) note(n.tone, n.id, n.text, n.weight, n.app)

  notes.sort((a, b) => TONE[a.tone] - TONE[b.tone] || b.weight - a.weight)

  const value: AppSummary = {
    asOf, currency, approx: r.approx, dayComplete, weekday: weekdayOf(asOf),
    day: { totals: dayTotals, usual, verdict },
    week: { from: weekFrom, to: asOf, totals: week, prev: weekPrev },
    month: {
      from: monthFrom, daysIn, daysTotal,
      soFar: round2(revenueOf(monthSoFar)), downloads: monthSoFar.downloads,
      projected: round2(revenueOf(monthSoFar) + recent * (daysTotal - daysIn)),
      last: lastMonth, goal: prefs.goal,
    },
    notes: notes.slice(0, 6).map(({ weight: _weight, ...n }) => n),
    apps,
    records: { bestDay, bestMonth, since },
  }
  memo = { key, value }
  return value
}

/** What the corner's pill needs from the summary: how the day compares, and the one thing that wants attention. */
export function summaryGlance(): { verdict: AppSummary['day']['verdict']; weekday: string; attention: string | null; monthSoFar: number } {
  const s = appSummary()
  const first = s.notes.find(n => n.tone !== 'good')
  return { verdict: s.day.verdict, weekday: s.weekday, attention: first?.text ?? null, monthSoFar: s.month.soFar }
}
