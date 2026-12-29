// The Apps corner's numbers, as one question with one answer: "from this day
// to that one, for these apps, in these countries — what happened?"
//
// The corner used to be handed three fixed stretches (yesterday, 7 days, 30
// days) pre-summed per app, which is a scoreboard: it says how much and never
// lets you ask where, when or through what. This builds the answer for any
// range from the days app-store.ts and ads.ts keep, sliced by the filters the
// screen sets, with the same stretch immediately before it for comparison:
//
//   totals / prev   every measure over the range and over the range before it
//   series          the same per day, week or month, for the chart and the table
//   byApp           per app, both stretches — the comparison table. It ignores
//                   the app filter on purpose: it IS the app picker
//   byCountry       per country; ignores the country filter for the same reason
//   bySource        where on the App Store the app was seen (search, browse…)
//   ads             by network, ad unit, format and platform
//
// ONE LIST OF APPS. An app is the same app whether Apple, AdMob or Unity is
// describing it, so the three catalogues are joined: an AdMob app linked to
// its store listing joins on the store id, anything else on its name, and an
// ad app with no App Store twin (an Android build) stands as its own entry.
// A hidden app is left out of everything, totals included.
//
// ONE CURRENCY. Every amount is converted to the display currency at today's
// rate (fx.ts), so store proceeds and ad revenue can be added. `approx` says
// a conversion happened; the screen marks those figures "≈".

import {
  addDays, configSource, latestDay, readConfig, readPrefs, readStats, syncState,
  type DayStats, type Stats,
} from './app-store'
import { adsStatus, readAds, type AdRow, type AdStore, type AdsStatus, type Network } from './ads'
import { appleAdsStatus, readAppleAds, type AppleAdsStatus } from './apple-ads'
import { metaAdsStatus, readMetaAds, type MetaAdsStatus } from './meta-ads'
import { analyticsStatus, type AnalyticsStatus } from './retention'
import { convert, fxAsOf } from './fx'
import { releasesOf } from './app-listing'

// ── The spend side: Apple Ads and Meta Ads ───────────────────────────────────
//
// AdMob and Unity are money IN; these two are money OUT on ads FOR the apps.
// Both stores keep one row per campaign, country and day in the same shape,
// so the report reads them as one list of sources. `tp` is a tap on Apple and
// a click on Meta; `in` is the installs the network credits to itself.

export type PromoNetwork = 'appleads' | 'meta'
export const PROMO_NAME: Record<PromoNetwork, string> = { appleads: 'Apple Ads', meta: 'Meta Ads' }

interface PromoRow { c: string; app: string; cc: string; sp: number; im: number; tp: number; in: number; nd?: number; rd?: number }
interface PromoCampaign { id: string; name: string; app: string; appName: string; status: string }
interface PromoSource {
  network:   PromoNetwork
  currency:  string
  campaigns: Record<string, PromoCampaign>
  days:      Record<string, PromoRow[]>
  keywords?: Record<string, { id: string; text: string; matchType: string; campaign: string }>
  kwDays?:   Record<string, { c: string; k: string; sp: number; im: number; tp: number; in: number }[]>
}

function promoSources(): PromoSource[] {
  const a = readAppleAds(), m = readMetaAds()
  return [
    { network: 'appleads', currency: a.currency, campaigns: a.campaigns, days: a.days, keywords: a.keywords, kwDays: a.kwDays },
    { network: 'meta', currency: m.currency, campaigns: m.campaigns, days: m.days },
  ]
}

// ── The joined app list ──────────────────────────────────────────────────────

export interface UnifiedApp {
  /** The Apple id for an App Store app; `ad:<network>:<id>` for one known only to an ad network. */
  id:        string
  name:      string
  bundleId:  string
  store:     boolean
  networks:  Network[]
  /** The ad networks that promote it (spend). */
  promoted:  PromoNetwork[]
  platforms: string[]
  hidden:    boolean
  /** Ad apps the user combined into this one by hand (Settings → App Store), so each can be split off again. */
  combined:  { id: string; name: string; network: Network | PromoNetwork }[]
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '')

/**
 * The names an ad network's app may be found under. Unity names a game after
 * its project and adds the project id in brackets ("Spring Jump (212fd4f35)"),
 * so the name is also tried without a trailing bracket.
 */
function adNames(name: string): string[] {
  const bare = name.replace(/\s*[([][^)\]]*[)\]]\s*$/, '')
  return [...new Set([norm(name), norm(bare)])].filter(Boolean)
}

/**
 * One list of apps out of three catalogues. An ad app joins an App Store app
 * by its store id, else by name, else by the last part of the bundle id
 * ("Spring Jump" is com.loklogames.springjump, whatever the store calls it) —
 * and, over all of those, wherever the user said it belongs (`links`).
 */
function unify(stats: Stats, ads: AdStore, hidden: Set<string>, links: Record<string, string> = {}, promo: PromoSource[] = promoSources()): { apps: UnifiedApp[]; adKeyToApp: Map<string, string>; promoToApp: Map<string, string> } {
  const apps = new Map<string, UnifiedApp>()
  const byName = new Map<string, string>()
  const byBundle = new Map<string, string>()
  for (const a of Object.values(stats.apps)) {
    apps.set(a.id, { id: a.id, name: a.name, bundleId: a.bundleId, store: true, networks: [], promoted: [], platforms: ['ios'], hidden: hidden.has(a.id), combined: [] })
    if (a.name) byName.set(norm(a.name), a.id)
    const tail = norm(a.bundleId.split('.').pop() ?? '')
    // A short tail ("app", "game") is not a name; and two apps sharing one is no match at all.
    if (tail.length >= 5) byBundle.set(tail, byBundle.has(tail) ? '' : a.id)
  }
  const adKeyToApp = new Map<string, string>()
  // Store-linked apps first, so a name match never beats a real link.
  const adApps = Object.entries(ads.apps).sort((a, b) => Number(!!b[1].storeId) - Number(!!a[1].storeId))
  for (const [key, a] of adApps) {
    const names = adNames(a.name)
    let id = a.storeId && apps.has(a.storeId) ? a.storeId
      : names.map(n => byName.get(n)).find(Boolean) ?? names.map(n => byBundle.get(n)).find(Boolean)
    if (!id) {
      id = `ad:${key}`
      apps.set(id, { id, name: a.name, bundleId: '', store: false, networks: [], promoted: [], platforms: [], hidden: hidden.has(id), combined: [] })
      if (a.name) byName.set(norm(a.name), id)
    }
    adKeyToApp.set(key, id)
  }
  // A campaign promotes an App Store app by its Apple id, the key the store
  // apps already have, so that join is exact. One whose app the sales ledger
  // does not know (or a Meta campaign with no store link) stands on its own,
  // keyed `<network>:<app>`, for the user to combine by hand.
  const promoToApp = new Map<string, string>()
  for (const src of promo) {
    for (const c of Object.values(src.campaigns)) {
      const key = `${src.network}:${c.app || `campaign-${c.id}`}`
      if (promoToApp.has(key)) continue
      let id = c.app && apps.has(c.app) ? c.app : (c.appName ? byName.get(norm(c.appName)) : undefined)
      if (!id) {
        id = `ad:${key}`
        if (!apps.has(id)) apps.set(id, { id, name: c.appName || (c.app ? `${PROMO_NAME[src.network]} app ${c.app.replace(/^fb:/, '')}` : c.name), bundleId: '', store: false, networks: [], promoted: [], platforms: [], hidden: hidden.has(id), combined: [] })
      }
      promoToApp.set(key, id)
    }
  }
  // The user's own word comes last and wins. A link is followed to its end
  // (bounded: it is user-made data and may loop), and one pointing at an app
  // that is no longer there is ignored rather than losing the figures.
  const resolve = (id: string): string => {
    let at = id
    for (let i = 0; i < 8; i++) {
      const next = links[at]
      if (!next || next === id || !apps.has(next)) break
      at = next
    }
    return at
  }
  for (const [key, a] of adApps) {
    const from = adKeyToApp.get(key)!
    const to = from.startsWith('ad:') ? resolve(from) : from
    if (to !== from) {
      adKeyToApp.set(key, to)
      apps.get(to)!.combined.push({ id: from, name: a.name, network: a.network })
    }
    const app = apps.get(to)!
    if (!app.networks.includes(a.network)) app.networks.push(a.network)
    if (a.platform && !app.platforms.includes(a.platform)) app.platforms.push(a.platform)
  }
  for (const [key, from] of promoToApp) {
    const to = from.startsWith('ad:') ? resolve(from) : from
    const network = key.slice(0, key.indexOf(':')) as PromoNetwork
    if (to !== from) {
      promoToApp.set(key, to)
      const app = apps.get(to)!
      if (!app.combined.some(x => x.id === from)) app.combined.push({ id: from, name: apps.get(from)?.name ?? key, network })
    }
    const app = apps.get(to)!
    if (!app.promoted.includes(network)) app.promoted.push(network)
  }
  const used = new Set([...adKeyToApp.values(), ...promoToApp.values()])
  for (const id of [...apps.keys()]) if (id.startsWith('ad:') && !used.has(id)) apps.delete(id)
  return { apps: [...apps.values()], adKeyToApp, promoToApp }
}

// ── Measures ─────────────────────────────────────────────────────────────────

export interface Measures {
  downloads:     number
  redownloads:   number
  updates:       number
  iap:           number
  refunds:       number
  /** What the App Store sales earned, in the display currency. */
  proceeds:      number
  /** null while no day in the stretch has that report (or it cannot be narrowed to the filter). */
  impressions:   number | null
  pageViews:     number | null
  taps:          number | null
  sessions:      number | null
  crashes:       number | null
  adRevenue:     number
  adImpressions: number
  adClicks:      number
  adRequests:    number
  adMatched:     number
  /** Ad spend on Apple Ads and Meta, in the display currency. */
  spend:          number
  /** What the spend bought, as the networks count it: impressions, taps (Apple) or clicks (Meta), installs credited. */
  paidImpressions: number
  paidTaps:        number
  paidInstalls:    number
}

export function zero(): Measures {
  return {
    downloads: 0, redownloads: 0, updates: 0, iap: 0, refunds: 0, proceeds: 0,
    impressions: null, pageViews: null, taps: null, sessions: null, crashes: null,
    adRevenue: 0, adImpressions: 0, adClicks: 0, adRequests: 0, adMatched: 0,
    spend: 0, paidImpressions: 0, paidTaps: 0, paidInstalls: 0,
  }
}

const NULLABLE = ['impressions', 'pageViews', 'taps', 'sessions', 'crashes'] as const
const PLAIN = ['downloads', 'redownloads', 'updates', 'iap', 'refunds', 'proceeds', 'adRevenue', 'adImpressions', 'adClicks', 'adRequests', 'adMatched', 'spend', 'paidImpressions', 'paidTaps', 'paidInstalls'] as const

export function add(into: Measures, m: Partial<Measures>): void {
  for (const k of PLAIN) if (m[k]) into[k] += m[k]!
  for (const k of NULLABLE) { const v = m[k]; if (typeof v === 'number') into[k] = (into[k] ?? 0) + v }
}

export function tidy(m: Measures): Measures {
  m.proceeds = Math.round(m.proceeds * 100) / 100
  m.adRevenue = Math.round(m.adRevenue * 100) / 100
  m.spend = Math.round(m.spend * 100) / 100
  return m
}

// ── The question ─────────────────────────────────────────────────────────────

export type Group = 'day' | 'week' | 'month'

export interface ReportQuery {
  from:       string
  to:         string
  group?:     Group
  apps?:      string[]
  countries?: string[]
  networks?:  string[]
  /** `<network>:<unit id>`, as `ads.byUnit[].key` gives them. */
  units?:     string[]
  /** `<network>:<campaign id>`, as `promo.byCampaign[].key` gives them. */
  campaigns?: string[]
}

/**
 * A slice of the spend side over the range. `income` and `downloads` are the
 * promoted app's own over the same range (and country, for a country slice),
 * so the screen can put the cost of an install beside what a download earned.
 */
export interface PromoSlice {
  key: string; label: string; sub?: string
  network?: PromoNetwork
  spend: number; impressions: number; taps: number; installs: number; newDownloads: number; redownloads: number
}

export interface AdSlice {
  key: string; label: string; sub?: string
  revenue: number; impressions: number; clicks: number; requests: number; matched: number
}

export interface Report {
  from: string; to: string; prevFrom: string; prevTo: string; days: number
  group:    Group
  currency: string
  /** True when any amount was converted from another currency (at today's rate). */
  approx:   boolean
  /** Currencies seen with no rate, added at face value. Normally empty. */
  unconverted: string[]
  fxAsOf:   string | null
  /** The newest day each source has: sales, analytics, and each ad network. */
  coverage: { sales: string | null; analytics: string | null; admob: string | null; unity: string | null; appleads: string | null; meta: string | null }
  apps:     UnifiedApp[]
  totals:   Measures
  prev:     Measures
  series:   ({ key: string; from: string; to: string } & Measures)[]
  /** `series` is that app's own figures per bucket, in the order of `series` above: the lines of the chart. */
  byApp:    { id: string; name: string; totals: Measures; prev: Measures; trend: number[]; series: Measures[] }[]
  byCountry: { code: string; downloads: number; proceeds: number; impressions: number | null; pageViews: number | null; adRevenue: number; adImpressions: number; spend: number; paidInstalls: number }[]
  /** null when a country filter is set: Apple's file does not cross source with territory here. */
  bySource: { source: string; impressions: number; pageViews: number; taps: number }[] | null
  ads: { byNetwork: AdSlice[]; byUnit: AdSlice[]; byFormat: AdSlice[]; byPlatform: AdSlice[] }
  /**
   * The spend side. `byKeyword` is Apple Ads only and null under a country
   * filter (Apple's keyword figures are read for every country together).
   * Network and campaign breakdowns ignore their own filter, so they stay pickers.
   */
  promo: { byNetwork: PromoSlice[]; byCampaign: PromoSlice[]; byKeyword: PromoSlice[] | null }
  /** The versions that went out inside the range, oldest first: the marks on the chart. `key` is the bucket it falls in. */
  releases: { app: string; name: string; version: string; date: string; key: string }[]
}

const ISO = /^\d{4}-\d{2}-\d{2}$/
const MAX_DAYS = 800

function bucketOf(date: string, group: Group): string {
  if (group === 'day') return date
  if (group === 'month') return `${date.slice(0, 7)}-01`
  const d = new Date(`${date}T00:00:00Z`)
  const back = (d.getUTCDay() + 6) % 7          // weeks start on Monday
  return addDays(date, -back)
}

export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000)
}

export const NETWORK_NAME: Record<string, string> = { admob: 'AdMob', unity: 'Unity Ads', appleads: 'Apple Ads', meta: 'Meta Ads' }

export function buildReport(q: ReportQuery): Report {
  const stats = readStats()
  const ads = readAds()
  const prefs = readPrefs()
  const currency = prefs.currency
  const hidden = new Set(prefs.hidden)
  const promo = promoSources()
  const { apps: allApps, adKeyToApp, promoToApp } = unify(stats, ads, hidden, prefs.links, promo)
  const apps = allApps.filter(a => !a.hidden)
  const shown = new Set(apps.map(a => a.id))

  let to = ISO.test(q.to) ? q.to : latestDay()
  let from = ISO.test(q.from) ? q.from : addDays(to, -6)
  if (from > to) [from, to] = [to, from]
  if (daysBetween(from, to) >= MAX_DAYS) from = addDays(to, -(MAX_DAYS - 1))
  const days = daysBetween(from, to) + 1
  const prevTo = addDays(from, -1)
  const prevFrom = addDays(prevTo, -(days - 1))
  const group: Group = q.group === 'week' || q.group === 'month' ? q.group : 'day'

  const set = (v: string[] | undefined) => (v && v.length ? new Set(v) : null)
  const appFilter = set(q.apps?.filter(id => shown.has(id)))
  const ccFilter = set(q.countries?.map(c => c.toUpperCase()))
  const netFilter = set(q.networks)
  const unitFilter = set(q.units)
  const campaignFilter = set(q.campaigns)

  let approx = false
  const unconverted = new Set<string>()
  const money = (amount: number, cur: string): number => {
    if (!amount) return 0
    if (cur === currency) return amount
    const v = convert(amount, cur, currency)
    if (v === null) { unconverted.add(cur); return amount }
    approx = true
    return v
  }
  const moneyOf = (p: Record<string, number>): number => {
    let n = 0
    for (const [cur, amount] of Object.entries(p)) n += money(amount, cur)
    return n
  }

  const totals = zero(), prev = zero()
  const series = new Map<string, { key: string; from: string; to: string } & Measures>()
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const key = bucketOf(d, group)
    const b = series.get(key)
    if (b) b.to = d
    else series.set(key, { key, from: d, to: d, ...zero() })
  }
  const byApp = new Map<string, { totals: Measures; prev: Measures; trend: Map<string, number>; series: Map<string, Measures> }>()
  for (const a of apps) byApp.set(a.id, { totals: zero(), prev: zero(), trend: new Map(), series: new Map() })
  const appBucket = (slot: { series: Map<string, Measures> }, key: string): Measures => {
    let m = slot.series.get(key)
    if (!m) { m = zero(); slot.series.set(key, m) }
    return m
  }
  const byCountry = new Map<string, Report['byCountry'][number]>()
  const country = (code: string) => {
    let c = byCountry.get(code)
    if (!c) { c = { code, downloads: 0, proceeds: 0, impressions: null, pageViews: null, adRevenue: 0, adImpressions: 0, spend: 0, paidInstalls: 0 }; byCountry.set(code, c) }
    return c
  }
  const bySource = new Map<string, { source: string; impressions: number; pageViews: number; taps: number }>()
  let latestAnalytics: string | null = null

  /** One app's day under the country filter. */
  const storeDay = (day: DayStats): Partial<Measures> => {
    if (!ccFilter) {
      return {
        downloads: day.downloads, redownloads: day.redownloads, updates: day.updates, iap: day.iap, refunds: day.refunds,
        proceeds: moneyOf(day.proceeds),
        impressions: day.impressions ?? null, pageViews: day.pageViews ?? null, taps: day.taps ?? null,
        sessions: day.sessions ?? null, crashes: day.crashes ?? null,
      }
    }
    const m: Partial<Measures> = { downloads: 0, redownloads: 0, updates: 0, iap: 0, refunds: 0, proceeds: 0 }
    for (const cc of ccFilter) {
      const c = day.byCountry?.[cc]
      if (c) {
        m.downloads! += c.d; m.redownloads! += c.r; m.updates! += c.u; m.iap! += c.i; m.refunds! += c.f
        m.proceeds! += moneyOf(c.p)
      }
      const t = day.territories?.[cc]
      if (day.territories) {
        m.impressions = (m.impressions ?? 0) + (t?.im ?? 0)
        m.pageViews = (m.pageViews ?? 0) + (t?.pv ?? 0)
        m.taps = (m.taps ?? 0) + (t?.tp ?? 0)
      }
    }
    return m
  }

  for (const app of apps) {
    if (!app.store) continue
    const appDays = stats.days[app.id] ?? {}
    const slot = byApp.get(app.id)!
    const picked = !appFilter || appFilter.has(app.id)
    for (let d = prevFrom; d <= to; d = addDays(d, 1)) {
      const day = appDays[d]
      if (!day) continue
      const now = d >= from
      const m = storeDay(day)
      add(now ? slot.totals : slot.prev, m)
      if (now) {
        slot.trend.set(bucketOf(d, group), (slot.trend.get(bucketOf(d, group)) ?? 0) + (m.downloads ?? 0))
        add(appBucket(slot, bucketOf(d, group)), m)
      }
      if (!picked) continue
      add(now ? totals : prev, m)
      if (!now) continue
      add(series.get(bucketOf(d, group))!, m)
      if (typeof day.impressions === 'number' && (!latestAnalytics || d > latestAnalytics)) latestAnalytics = d
      for (const [cc, c] of Object.entries(day.byCountry ?? {})) {
        const row = country(cc)
        row.downloads += c.d
        row.proceeds += moneyOf(c.p)
      }
      for (const [cc, t] of Object.entries(day.territories ?? {})) {
        const row = country(cc)
        row.impressions = (row.impressions ?? 0) + t.im
        row.pageViews = (row.pageViews ?? 0) + t.pv
      }
      if (!ccFilter) {
        for (const [source, t] of Object.entries(day.sources ?? {})) {
          const row = bySource.get(source) ?? { source, impressions: 0, pageViews: 0, taps: 0 }
          row.impressions += t.im; row.pageViews += t.pv; row.taps += t.tp
          bySource.set(source, row)
        }
      }
    }
  }

  const slices = { byNetwork: new Map<string, AdSlice>(), byUnit: new Map<string, AdSlice>(), byFormat: new Map<string, AdSlice>(), byPlatform: new Map<string, AdSlice>() }
  const slice = (into: Map<string, AdSlice>, key: string, label: string, sub: string | undefined, r: AdRow, rev: number) => {
    let s = into.get(key)
    if (!s) { s = { key, label, ...(sub ? { sub } : {}), revenue: 0, impressions: 0, clicks: 0, requests: 0, matched: 0 }; into.set(key, s) }
    s.revenue += rev; s.impressions += r.imp; s.clicks += r.clk; s.requests += r.req; s.matched += r.mat
  }
  const adLatest: Record<string, string> = {}
  const appName = new Map(apps.map(a => [a.id, a.name]))

  for (let d = prevFrom; d <= to; d = addDays(d, 1)) {
    const rows = ads.days[d]
    if (!rows) continue
    const now = d >= from
    for (const r of rows) {
      const appId = adKeyToApp.get(`${r.n}:${r.app}`)
      if (!appId || !shown.has(appId)) continue
      if (!adLatest[r.n] || d > adLatest[r.n]!) adLatest[r.n] = d
      const unitKey = `${r.n}:${r.unit}`
      const okNet = !netFilter || netFilter.has(r.n)
      const okUnit = !unitFilter || unitFilter.has(unitKey)
      const okCc = !ccFilter || ccFilter.has(r.cc)
      const okApp = !appFilter || appFilter.has(appId)
      const rev = money(r.rev, ads.currency[r.n] ?? 'USD')
      const m: Partial<Measures> = { adRevenue: rev, adImpressions: r.imp, adClicks: r.clk, adRequests: r.req, adMatched: r.mat }
      if (okNet && okUnit && okCc) {
        add(now ? byApp.get(appId)!.totals : byApp.get(appId)!.prev, m)
        if (now) add(appBucket(byApp.get(appId)!, bucketOf(d, group)), m)
        if (okApp) {
          add(now ? totals : prev, m)
          if (now) add(series.get(bucketOf(d, group))!, m)
        }
      }
      if (!now || !okApp) continue
      // Each breakdown ignores its own filter, so it stays a picker.
      if (okNet && okUnit) {
        const c = country(r.cc)
        c.adRevenue += rev; c.adImpressions += r.imp
      }
      if (!okCc) continue
      if (okUnit) slice(slices.byNetwork, r.n, NETWORK_NAME[r.n] ?? r.n, undefined, r, rev)
      if (okNet) {
        const unit = ads.units[unitKey]
        const label = unit?.name || (r.unit ? r.unit : 'No ad unit named')
        const sub = [appName.get(appId), NETWORK_NAME[r.n], unit?.format || r.fmt, r.plat === 'ios' ? 'iOS' : r.plat === 'android' ? 'Android' : r.plat].filter(Boolean).join(' · ')
        slice(slices.byUnit, `${unitKey}`, label, sub, r, rev)
      }
      if (okNet && okUnit) {
        slice(slices.byFormat, r.fmt || 'Not stated', r.fmt || 'Not stated', undefined, r, rev)
        slice(slices.byPlatform, r.plat || 'Not stated', r.plat === 'ios' ? 'iOS' : r.plat === 'android' ? 'Android' : (r.plat || 'Not stated'), undefined, r, rev)
      }
    }
  }

  // ── The spend side: what the campaigns cost and what they bought ──
  const pSlices = { byNetwork: new Map<string, PromoSlice>(), byCampaign: new Map<string, PromoSlice>(), byKeyword: new Map<string, PromoSlice>() }
  const pSlice = (into: Map<string, PromoSlice>, key: string, label: string, sub: string | undefined, network: PromoNetwork, sp: number, r: { im: number; tp: number; in: number; nd?: number; rd?: number }) => {
    let s = into.get(key)
    if (!s) { s = { key, label, ...(sub ? { sub } : {}), network, spend: 0, impressions: 0, taps: 0, installs: 0, newDownloads: 0, redownloads: 0 }; into.set(key, s) }
    s.spend += sp; s.impressions += r.im; s.taps += r.tp; s.installs += r.in; s.newDownloads += r.nd ?? 0; s.redownloads += r.rd ?? 0
  }
  const promoLatest: Record<string, string> = {}
  const statusWord = (s: string) => s ? s.toLowerCase().replace(/_/g, ' ') : ''
  for (const src of promo) {
    const okNet = !netFilter || netFilter.has(src.network)
    for (let d = prevFrom; d <= to; d = addDays(d, 1)) {
      const rows = src.days[d]
      if (!rows) continue
      const now = d >= from
      for (const r of rows) {
        const appId = promoToApp.get(`${src.network}:${r.app || `campaign-${r.c}`}`)
        if (!appId || !shown.has(appId)) continue
        if (!promoLatest[src.network] || d > promoLatest[src.network]!) promoLatest[src.network] = d
        const campKey = `${src.network}:${r.c}`
        const okApp = !appFilter || appFilter.has(appId)
        const okCc = !ccFilter || ccFilter.has(r.cc)
        const okCamp = !campaignFilter || campaignFilter.has(campKey)
        const sp = money(r.sp, src.currency)
        const m: Partial<Measures> = { spend: sp, paidImpressions: r.im, paidTaps: r.tp, paidInstalls: r.in }
        if (okNet && okCc && okCamp) {
          const slot = byApp.get(appId)!
          add(now ? slot.totals : slot.prev, m)
          if (now) add(appBucket(slot, bucketOf(d, group)), m)
          if (okApp) {
            add(now ? totals : prev, m)
            if (now) add(series.get(bucketOf(d, group))!, m)
          }
        }
        if (!now || !okApp) continue
        if (okNet && okCamp) { const c = country(r.cc); c.spend += sp; c.paidInstalls += r.in }
        if (!okCc) continue
        if (okCamp) pSlice(pSlices.byNetwork, src.network, PROMO_NAME[src.network], undefined, src.network, sp, r)
        if (okNet) {
          const camp = src.campaigns[r.c]
          pSlice(pSlices.byCampaign, campKey, camp?.name ?? r.c, [PROMO_NAME[src.network], appName.get(appId), statusWord(camp?.status ?? '')].filter(Boolean).join(' · '), src.network, sp, r)
        }
      }
    }
    if (ccFilter || !okNet || !src.kwDays) continue
    for (let d = from; d <= to; d = addDays(d, 1)) {
      for (const r of src.kwDays[d] ?? []) {
        const camp = src.campaigns[r.c]
        const appId = camp ? promoToApp.get(`${src.network}:${camp.app || `campaign-${camp.id}`}`) : undefined
        if (!appId || !shown.has(appId)) continue
        if (appFilter && !appFilter.has(appId)) continue
        if (campaignFilter && !campaignFilter.has(`${src.network}:${r.c}`)) continue
        const kw = src.keywords?.[r.k]
        const match = kw?.matchType ? kw.matchType.charAt(0) + kw.matchType.slice(1).toLowerCase() : ''
        pSlice(pSlices.byKeyword, `${src.network}:${r.k}`, kw?.text ?? r.k, [camp?.name, match ? `${match} match` : ''].filter(Boolean).join(' · '), src.network, money(r.sp, src.currency), r)
      }
    }
  }
  const sortPromo = (m: Map<string, PromoSlice>) =>
    [...m.values()].map(s => ({ ...s, spend: Math.round(s.spend * 100) / 100 })).sort((a, b) => b.spend - a.spend || b.installs - a.installs || b.taps - a.taps)

  const salesDays = Object.keys(stats.salesDays).filter(d => stats.salesDays[d] === 'ok').sort()
  const sortSlices = (m: Map<string, AdSlice>) =>
    [...m.values()].map(s => ({ ...s, revenue: Math.round(s.revenue * 100) / 100 })).sort((a, b) => b.revenue - a.revenue || b.impressions - a.impressions)
  const seriesKeys = [...series.keys()]

  return {
    from, to, prevFrom, prevTo, days, group, currency,
    approx, unconverted: [...unconverted], fxAsOf: fxAsOf(),
    coverage: {
      sales: salesDays[salesDays.length - 1] ?? null,
      analytics: latestAnalytics,
      admob: adLatest['admob'] ?? null,
      unity: adLatest['unity'] ?? null,
      appleads: promoLatest['appleads'] ?? null,
      meta: promoLatest['meta'] ?? null,
    },
    apps,
    totals: tidy(totals),
    prev: tidy(prev),
    series: [...series.values()].map(tidy) as Report['series'],
    byApp: apps.map(a => {
      const s = byApp.get(a.id)!
      return { id: a.id, name: a.name, totals: tidy(s.totals), prev: tidy(s.prev), trend: seriesKeys.map(k => s.trend.get(k) ?? 0), series: seriesKeys.map(k => tidy(s.series.get(k) ?? zero())) }
    }).sort((a, b) =>
      (b.totals.proceeds + b.totals.adRevenue) - (a.totals.proceeds + a.totals.adRevenue)
      || b.totals.downloads - a.totals.downloads || a.name.localeCompare(b.name)),
    byCountry: [...byCountry.values()]
      .map(c => ({ ...c, proceeds: Math.round(c.proceeds * 100) / 100, adRevenue: Math.round(c.adRevenue * 100) / 100, spend: Math.round(c.spend * 100) / 100 }))
      .filter(c => c.downloads || c.proceeds || c.impressions || c.adRevenue || c.adImpressions || c.spend || c.paidInstalls)
      .sort((a, b) => b.downloads - a.downloads || (b.proceeds + b.adRevenue) - (a.proceeds + a.adRevenue) || (b.impressions ?? 0) - (a.impressions ?? 0)),
    bySource: ccFilter ? null : [...bySource.values()].sort((a, b) => b.impressions - a.impressions),
    releases: apps
      .filter(a => a.store && (!appFilter || appFilter.has(a.id)))
      .flatMap(a => releasesOf(a.id).filter(x => x.date >= from && x.date <= to).map(x => ({ app: a.id, name: a.name, version: x.version, date: x.date, key: bucketOf(x.date, group) })))
      .sort((a, b) => a.date.localeCompare(b.date)),
    ads: {
      byNetwork: sortSlices(slices.byNetwork), byUnit: sortSlices(slices.byUnit),
      byFormat: sortSlices(slices.byFormat), byPlatform: sortSlices(slices.byPlatform),
    },
    promo: { byNetwork: sortPromo(pSlices.byNetwork), byCampaign: sortPromo(pSlices.byCampaign), byKeyword: ccFilter ? null : sortPromo(pSlices.byKeyword) },
  }
}

// ── The light view: status, the list of apps, and yesterday for the pill ─────

export interface AppStoreView {
  configured:   boolean
  source:       'settings' | 'env' | 'none'
  keyId:        string
  issuerId:     string
  vendorNumber: string
  lastRun:      Stats['lastRun']
  nextRunAt:    string | null
  syncing:      boolean
  /** The currency every amount is shown in. */
  currency:     string
  /** The day the sales window ends on (yesterday, Pacific time). */
  asOf:         string
  salesDaysRead: number
  /** Every app known, hidden ones included — the list Settings and "Choose apps" edit. */
  apps:         UnifiedApp[]
  /** The newest published day across the apps that are shown. */
  yesterday:    { downloads: number; proceeds: number; adRevenue: number; impressions: number | null; spend: number; paidInstalls: number; approx: boolean; apps: number }
  ads:          AdsStatus
  appleAds:     AppleAdsStatus
  metaAds:      MetaAdsStatus
  analytics:    AnalyticsStatus
}

export function appStoreView(): AppStoreView {
  const cfg = readConfig()
  const stats = readStats()
  const prefs = readPrefs()
  const asOf = latestDay()
  const r = buildReport({ from: asOf, to: asOf })
  const { apps } = unify(stats, readAds(), new Set(prefs.hidden), prefs.links)
  apps.sort((a, b) => Number(a.hidden) - Number(b.hidden) || a.name.localeCompare(b.name))
  return {
    configured: !!(cfg.issuerId && cfg.keyId && cfg.vendorNumber && cfg.privateKey),
    source: configSource(),
    keyId: cfg.keyId,
    issuerId: cfg.issuerId,
    vendorNumber: cfg.vendorNumber,
    lastRun: stats.lastRun,
    ...syncState(),
    currency: prefs.currency,
    asOf,
    salesDaysRead: Object.keys(stats.salesDays).length,
    apps,
    yesterday: {
      downloads: r.totals.downloads, proceeds: r.totals.proceeds, adRevenue: r.totals.adRevenue,
      impressions: r.totals.impressions, spend: r.totals.spend, paidInstalls: r.totals.paidInstalls, approx: r.approx, apps: r.apps.length,
    },
    ads: adsStatus(),
    appleAds: appleAdsStatus(),
    metaAds: metaAdsStatus(),
    analytics: analyticsStatus(),
  }
}
