// The assistant's window onto App Store Connect: one read-only tool that
// answers "how are my apps doing" from the numbers app-store.ts has gathered.
//
// Offered whether or not a key is configured — unlike the Plex or drawing
// tools there is nothing here that can fail loudly after promising: with no
// key the answer is a sentence saying where to set it up, which is the
// honest reply to the question.

import { addDays, appStoreConfigured, latestDay } from '../app-store'
import { adsConfigured } from '../ads'
import { appleAdsConfigured } from '../apple-ads'
import { metaAdsConfigured } from '../meta-ads'
import { buildReport, type Measures, type Report } from '../app-report'
import { appForecast } from '../app-forecast'
import { appSummary } from '../app-summary'
import { appDetail } from '../app-listing'
import { retentionFor } from '../retention'

export const APP_STORE_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'app_store_stats',
      description:
        "How the user's own apps are doing: App Store downloads, money earned from sales, what the " +
        'ads in them earned (AdMob, Unity Ads), impressions and product page views, for any stretch of days, ' +
        'one app or all, one country or all. Use for "how is Sudoku doing", "how many downloads did my apps get this week", ' +
        '"what did my apps earn last month", "how are the ads doing", "which countries download it most", ' +
        '"how did it do in Mexico", and with about="changes" for "what changed", "why did it drop", "anything I should know about my apps", ' +
        '"am I on track this month", with about="spend" for "are my ads paying off", "what did I spend on Apple Ads or Meta", "what is my ROI", "what does an install cost", and with about="reviews" for "what are people saying about Sudoku", "what is its rating", "any new reviews", "is the update approved yet", "how many people uninstall it", and with about="retention" for "do people keep playing Sudoku", "what is its day 1 retention", "how many come back after a week", and with about="forecast" for "how much will I make next month", "what will this year bring", "is it growing", "what is a player worth", "how much can I pay for an install", "when does an ad install pay back", "what should I improve". The numbers run a day behind (Apple publishes each day the next morning), so "today" means yesterday.',
      parameters: {
        type: 'object',
        properties: {
          app:    { type: 'string', description: 'An app name if they asked about one; empty for every app.' },
          period: {
            type: 'string', enum: ['yesterday', 'week', 'month', 'this_month', 'last_month', 'year'],
            description: 'Which stretch: yesterday, the last 7 days (the default), the last 30 days, this calendar month so far, last calendar month, or the last 12 months.',
          },
          from:    { type: 'string', description: 'First day as YYYY-MM-DD, for a stretch the periods do not cover. Use with "to".' },
          to:      { type: 'string', description: 'Last day as YYYY-MM-DD.' },
          country: { type: 'string', description: 'A country name or two-letter code if they asked about one country; empty for all.' },
          about:   {
            type: 'string', enum: ['overview', 'changes', 'ads', 'spend', 'countries', 'reviews', 'retention', 'forecast'],
            description: 'overview (the default): the figures. changes: what moved this week and why, anything that stopped reporting, and the month\'s pace. ads: what the ads inside the apps earned, by network. spend: what Apple Ads and Meta campaigns cost against what the apps earned (profit, ROI, cost per install, by campaign). countries: the top countries. reviews: the star rating, the newest reviews, which version is live and where the next one stands with App Review, and installs against uninstalls. retention: how many players came back 1, 7 and 30 days after installing, from Firebase or the App Store.',
          },
        },
      },
    },
  },
]

function n(v: number | null): string {
  return v === null ? 'no figure yet' : v.toLocaleString('en-US')
}

type Period = 'yesterday' | 'week' | 'month' | 'this_month' | 'last_month' | 'year'
const PERIODS: Period[] = ['yesterday', 'week', 'month', 'this_month', 'last_month', 'year']
const ISO = /^\d{4}-\d{2}-\d{2}$/

function rangeOf(period: Period, asOf: string): { from: string; to: string; words: string; before: string } {
  const monthStart = `${asOf.slice(0, 7)}-01`
  switch (period) {
    case 'yesterday':  return { from: asOf, to: asOf, words: 'yesterday', before: 'the day before' }
    case 'month':      return { from: addDays(asOf, -29), to: asOf, words: 'over the last 30 days', before: 'the 30 days before' }
    case 'this_month': return { from: monthStart, to: asOf, words: 'this month so far', before: 'the same number of days before' }
    case 'last_month': {
      const end = addDays(monthStart, -1)
      return { from: `${end.slice(0, 7)}-01`, to: end, words: 'last month', before: 'the stretch before' }
    }
    case 'year':       return { from: addDays(asOf, -364), to: asOf, words: 'over the last 12 months', before: 'the 12 months before' }
    default:           return { from: addDays(asOf, -6), to: asOf, words: 'over the last 7 days', before: 'the 7 days before' }
  }
}

function countryName(code: string): string {
  try { return new Intl.DisplayNames(['en'], { type: 'region' }).of(code) ?? code } catch { return code }
}

/** A spoken country as the code the report filters on, looked for among the countries that have figures. */
function countryCode(wanted: string, r: Report): string | null {
  const w = wanted.trim().toLowerCase()
  if (!w) return null
  const codes = r.byCountry.map(c => c.code)
  const exact = codes.find(c => c.toLowerCase() === w) ?? (w === 'uk' ? codes.find(c => c === 'GB') : undefined)
    ?? (w === 'usa' || w === 'america' || w === 'the us' ? codes.find(c => c === 'US') : undefined)
  if (exact) return exact
  return codes.find(c => countryName(c).toLowerCase() === w)
    ?? codes.find(c => countryName(c).toLowerCase().includes(w) || w.includes(countryName(c).toLowerCase())) ?? null
}

function describe(name: string, t: Measures, prev: Measures | null, before: string, currency: string): string {
  const cash = (v: number) => `${v.toFixed(2)} ${currency}`
  const parts: string[] = []
  parts.push(`${n(t.downloads)} download${t.downloads === 1 ? '' : 's'}${prev ? ` (${n(prev.downloads)} ${before})` : ''}`)
  if (t.updates) parts.push(`${n(t.updates)} updates`)
  if (t.iap) parts.push(`${n(t.iap)} in-app purchases`)
  parts.push(`earned ${cash(t.proceeds + t.adRevenue)} in all${prev ? ` (${cash(prev.proceeds + prev.adRevenue)} ${before})` : ''}: ${cash(t.proceeds)} from sales`)
  if (t.adRevenue || t.adImpressions) parts.push(`${cash(t.adRevenue)} from ads (${n(t.adImpressions)} ad impressions)`)
  if (t.spend || t.paidTaps) {
    const income = t.proceeds + t.adRevenue
    parts.push(`spent ${cash(t.spend)} on ads for the app (Apple Ads and Meta), so ${income - t.spend >= 0 ? 'a profit' : 'a loss'} of ${cash(Math.abs(income - t.spend))} after ad spend`
      + (t.paidInstalls ? `, ${n(t.paidInstalls)} installs credited to the ads at ${cash(t.spend / t.paidInstalls)} each` : ''))
  }
  if (t.impressions !== null) parts.push(`${n(t.impressions)} App Store impressions`)
  if (t.pageViews !== null) parts.push(`${n(t.pageViews)} product page views`)
  if (t.sessions !== null) parts.push(`${n(t.sessions)} sessions`)
  if (t.crashes) parts.push(`${n(t.crashes)} crashes`)
  return `${name}: ${parts.join(', ')}.`
}

/** Where the business is heading and what a player is worth, as sentences the model can read out. */
function forecast(wanted: string): string {
  const all = appForecast()
  const pick = wanted ? all.apps.find(a => a.name.toLowerCase().includes(wanted)) : undefined
  const f = pick ? appForecast({ apps: [pick.id] }) : all
  const cash = (v: number) => `${v.toFixed(v >= 100 ? 0 : 2)} ${f.currency}`
  const range = (b: { value: number; lo: number; hi: number }) => `about ${cash(b.value)} (likely ${cash(b.lo)} to ${cash(b.hi)})`
  const st = f.stretches
  const lines = [
    `${pick ? `${pick.name}, forecast` : 'Forecast for all the apps'}, from data up to ${f.asOf}. These are projections, not promises.`,
    `${st.restOfMonth.label} should end at ${range(st.restOfMonth.revenue)}. ${st.nextMonth.label}: ${range(st.nextMonth.revenue)}, after ad spend and costs ${cash(st.nextMonth.net.value)}.`,
    `Next 90 days ${range(st.next90.revenue)}; next 12 months ${range(st.next365.revenue)}, ${cash(st.next365.net.value)} left after ads and costs.`,
    `Trend: ${f.trend.revenuePerMonth === null ? 'not enough history' : `${f.trend.revenuePerMonth >= 0 ? 'up' : 'down'} about ${Math.abs(f.trend.revenuePerMonth)}% a month`}. ${f.accuracy.detail}`,
  ]
  for (const e of f.economics.filter(x => x.ltv).slice(0, 3)) {
    lines.push(`${e.name}: about ${Math.round(e.installsPerDay)} new players and ${e.playersPerDay ?? '?'} players a day; a player is worth ${cash(e.ltv!.d30)} by day 30 and ${cash(e.ltv!.d365)} in a year.`
      + (e.ads?.cpi ? ` An ad install costs ${cash(e.ads.cpi)}, ${e.ads.paybackDay !== null ? `paying back in about ${e.ads.paybackDay} days` : 'and does not pay back within a year'}; to pay back in 90 days it must cost under ${cash(e.maxCpi!.d90)}.` : ''))
  }
  if (f.advice.length) lines.push(`Suggestions:\n${f.advice.slice(0, 4).map(a => `- ${a.text}`).join('\n')}`)
  const missing = f.gaps.filter(g => g.tone !== 'info')
  if (missing.length) lines.push(`Missing information: ${missing.map(g => g.title).join('; ')}.`)
  return lines.join('\n')
}

/** What moved and where the month is heading, as sentences the model can read out. */
function changes(): string {
  const s = appSummary()
  const cash = (v: number) => `${v.toFixed(2)} ${s.currency}`
  const lines: string[] = []
  lines.push(s.notes.length
    ? `What changed, most important first:\n${s.notes.map(x => `- ${x.text}`).join('\n')}`
    : 'Nothing unusual: every app is within a quarter of last week, and every source is reporting.')
  const m = s.month
  lines.push(`This month so far: ${cash(m.soFar)} in ${m.daysIn} of ${m.daysTotal} days, on pace for about ${cash(m.projected)}.`
    + (m.last ? ` Last month ended at ${cash(m.last.total)} (${cash(m.last.sameDays)} by the same day).` : '')
    + (m.goal ? ` The goal is ${cash(m.goal)}.` : ''))
  if (s.day.usual && s.day.verdict) {
    lines.push(`The newest day (${s.asOf}) earned ${cash(s.day.totals.proceeds + s.day.totals.adRevenue)}; a usual ${s.weekday} is about ${cash(s.day.usual.revenue)}.`)
  }
  return lines.join('\n')
}

/** The store page of each app in words: stars, the version, the newest reviews, uninstalls. */
function retention(list: { id: string; name: string }[]): string {
  const lines: string[] = []
  const pct = (r: number | null) => (r === null ? null : `${Math.round(r * 100)}%`)
  for (const { id, name } of list.slice(0, 6)) {
    const r = retentionFor([id])
    if (!r) { lines.push(`${name}: no retention figures yet (connect Firebase in Settings → App Store, or wait for Apple's session files).`); continue }
    const parts = r.points.filter(p => p.rate !== null && [1, 7, 30].includes(p.day))
      .map(p => `day ${p.day} ${pct(p.rate)} (${p.kept.toLocaleString('en-US')} of ${p.of.toLocaleString('en-US')})`)
    const prev1 = r.prev.find(p => p.day === 1)
    const now1 = r.points.find(p => p.day === 1)
    const trend = prev1?.rate != null && now1?.rate != null && Math.abs(now1.rate - prev1.rate) >= 0.03
      ? ` Day 1 was ${pct(prev1.rate)} for the installs the 30 days before.` : ''
    lines.push(`${name}, players who installed ${r.from} to ${r.to}, from ${r.label}: ${parts.join(', ') || 'too new to say yet'}.${trend}${r.thin ? ' Few players, so these can swing by luck.' : ''}`)
  }
  return lines.join('\n') || 'No app to report on.'
}

function reviews(ids: string[]): string {
  const lines: string[] = []
  const one = ids.length === 1
  for (const id of ids.slice(0, 6)) {
    const d = appDetail(id, 30)
    if (!d) continue
    const parts: string[] = []
    const r = d.listing.rating
    parts.push(r ? `${r.avg.toFixed(1)} stars from ${r.count.toLocaleString('en-US')} ratings` : 'no star rating yet')
    if (d.newRatings !== null && d.newRatings > 0) parts.push(`${d.newRatings} new ratings in 30 days`)
    if (d.listing.live) parts.push(`version ${d.listing.live} is live`)
    if (d.listing.next) parts.push(`version ${d.listing.next.version}: ${d.listing.next.text}`)
    if (d.installs && d.installs.installs > 0) parts.push(`${Math.round((d.installs.deletions / d.installs.installs) * 100)} uninstalls for every 100 installs over 30 days (devices that share analytics)`)
    lines.push(`${d.name}: ${parts.join('; ')}.`)
    if (d.summary && one) lines.push(`Apple's summary of its reviews: ${d.summary}`)
    const shown = d.reviews.slice(0, one ? 5 : 2)
    for (const v of shown) {
      const words = [v.title, v.body].filter(Boolean).join('. ').replace(/\s+/g, ' ').slice(0, 220)
      lines.push(`  ${v.rating} stars, ${v.at.slice(0, 10)}, ${v.territory}: ${words}${v.reply ? ' (answered)' : ''}`)
    }
    if (!d.reviews.length) lines.push('  No written reviews yet.')
  }
  if (!lines.length) return 'Reviews and ratings come from the App Store, and none of these apps is on it.'
  return lines.join('\n')
}

/** Spend against income in words: the whole, each network and the biggest campaigns. */
function spendLines(r: Report, cash: (v: number) => string): string[] {
  const t = r.totals
  if (!t.spend && !t.paidTaps) return ['No ad spend in that stretch, or neither Apple Ads nor Meta is connected (Settings → App Store).']
  const income = t.proceeds + t.adRevenue
  const perDownload = t.downloads ? income / t.downloads : 0
  const lines = [
    `Spent ${cash(t.spend)} on ads; the apps earned ${cash(income)}, so ${income >= t.spend ? 'a profit' : 'a loss'} of ${cash(Math.abs(income - t.spend))}`
      + ` (ROI ${Math.round(((income - t.spend) / t.spend) * 100)}%).`,
    `${n(t.paidInstalls)} installs were credited to the ads out of ${n(t.downloads)} first downloads`
      + (t.paidInstalls ? `, ${cash(t.spend / t.paidInstalls)} an install` : '')
      + (t.downloads ? `; a download earned about ${cash(perDownload)} in the same stretch.` : '.'),
  ]
  for (const s of r.promo.byNetwork) {
    lines.push(`${s.label}: ${cash(s.spend)}, ${n(s.taps)} ${s.network === 'meta' ? 'clicks' : 'taps'}, ${n(s.installs)} installs`
      + (s.installs ? `, ${cash(s.spend / s.installs)} an install` : '') + '.')
  }
  for (const s of r.promo.byCampaign.slice(0, 5)) {
    const est = s.installs * perDownload
    lines.push(`Campaign "${s.label}"${s.sub ? ` (${s.sub})` : ''}: ${cash(s.spend)} for ${n(s.installs)} installs`
      + (s.spend ? `, brought back an estimated ${cash(est)} (${Math.round((est / s.spend) * 100)}% of its cost)` : '') + '.')
  }
  lines.push('Per-campaign returns are estimates: installs credited by the network times what an average download earned.')
  return lines
}

/** Text for the model, or null when the tool is not ours. */
export function runAppStoreTool(name: string, args: Record<string, unknown>): string | null {
  if (name !== 'app_store_stats') return null
  if (!appStoreConfigured() && !adsConfigured() && !appleAdsConfigured() && !metaAdsConfigured()) {
    return 'App Store Connect is not set up yet. The key goes in Settings → App Store on the dashboard; until then there are no figures.'
  }
  const str = (k: string) => (typeof args[k] === 'string' ? (args[k] as string).trim() : '')
  const about = str('about')
  if (about === 'changes') return changes()
  if (about === 'forecast') return forecast(str('app').toLowerCase())

  const wanted = str('app').toLowerCase()
  const period: Period = PERIODS.includes(str('period') as Period) ? (str('period') as Period) : 'week'
  const asOf = latestDay()
  let range = rangeOf(period, asOf)
  if (ISO.test(str('from')) && ISO.test(str('to'))) {
    const [a, b] = [str('from'), str('to')].sort() as [string, string]
    range = { from: a, to: b > asOf ? asOf : b, words: `from ${a} to ${b > asOf ? asOf : b}`, before: 'the stretch before' }
  }
  const open = buildReport({ from: range.from, to: range.to })
  let appIds: string[] | undefined
  if (wanted) {
    const match = open.byApp.filter(a => a.name.toLowerCase().includes(wanted) || wanted.includes(a.name.toLowerCase()))
    if (match.length === 0) return `No app called "${args['app']}". The apps are ${open.byApp.map(a => a.name).join(', ') || 'none yet'}.`
    appIds = match.map(a => a.id)
  }
  let cc: string | null = null
  if (str('country')) {
    cc = countryCode(str('country'), open)
    if (!cc) return `Nothing from "${str('country')}" ${range.words}. The countries with figures are ${open.byCountry.slice(0, 8).map(c => countryName(c.code)).join(', ') || 'none yet'}.`
  }
  const report = cc || appIds ? buildReport({ from: range.from, to: range.to, ...(appIds ? { apps: appIds } : {}), ...(cc ? { countries: [cc] } : {}) }) : open
  const apps = appIds ? report.byApp.filter(a => appIds!.includes(a.id)) : report.byApp
  if (apps.length === 0) return 'There are no apps to report on yet. The first read may still be running, or every app is hidden from the list.'

  const cash = (v: number) => `${v.toFixed(2)} ${report.currency}`
  const lines: string[] = []
  if (about === 'reviews') return reviews(apps.map(a => a.id))
  if (about === 'retention') return retention(apps.map(a => ({ id: a.id, name: a.name })))
  if (about === 'ads') {
    if (report.ads.byNetwork.length === 0) lines.push('No ads were shown in that stretch, or no ad network is connected.')
    for (const s of report.ads.byNetwork) {
      lines.push(`${s.label}: ${cash(s.revenue)} from ${n(s.impressions)} ads shown`
        + (s.impressions ? `, ${cash((s.revenue / s.impressions) * 1000)} per 1,000` : '')
        + (s.requests ? `, ${Math.round((s.matched / s.requests) * 100)}% of requests filled` : '') + '.')
    }
    for (const s of report.ads.byUnit.slice(0, 5)) lines.push(`Ad unit "${s.label}"${s.sub ? ` (${s.sub})` : ''}: ${cash(s.revenue)}, ${n(s.impressions)} shown.`)
  } else if (about === 'spend') {
    lines.push(...spendLines(report, cash))
  } else if (about === 'countries') {
    for (const c of report.byCountry.slice(0, 8)) {
      lines.push(`${countryName(c.code)}: ${n(c.downloads)} downloads, ${cash(c.proceeds + c.adRevenue)} earned.`)
    }
    if (lines.length === 0) lines.push('No country has figures in that stretch.')
  } else {
    for (const a of apps) lines.push(describe(a.name, a.totals, period === 'yesterday' ? null : a.prev, range.before, report.currency))
    if (apps.length > 1) lines.push(describe('All together', report.totals, period === 'yesterday' ? null : report.prev, range.before, report.currency))
  }
  const where = `${appIds ? ` for ${apps.map(a => a.name).join(' and ')}` : ''}${cc ? ` in ${countryName(cc)}` : ''}`
  const lag = report.coverage.analytics === null && appStoreConfigured()
    ? ' Impressions and page views start arriving a day or two after the key is set up.'
    : ''
  const approx = report.approx ? ` Money is converted to ${report.currency} at today's rate, so it is approximate.` : ''
  return `App figures ${range.words}${where}, up to ${report.to} (Apple publishes a day late):\n${lines.join('\n')}${lag}${approx}`
}
