// The Apps corner's data: the user's own apps on the App Store and what their
// ads earned, through the server (server/src/app-store.ts, ads.ts,
// app-report.ts), which owns the keys and the history.
//
// Two hooks, because there are two questions. `useAppStore` is the light one —
// are the keys in, which apps exist (hidden ones too), what did yesterday come
// to — for the pill, Settings and the "Choose apps" sheet. `useAppReport` asks
// the report for one range under one set of filters, and asks again whenever
// either changes or a read finishes.

import { useCallback, useEffect, useRef, useState } from 'react'
import { onServerEvent } from './useServerEvents'

export type Network = 'admob' | 'unity'
/** The networks the apps are advertised on: money going out, not coming in. */
export type PromoNetwork = 'appleads' | 'meta'

export interface UnifiedApp {
  id:        string
  name:      string
  bundleId:  string
  store:     boolean
  networks:  Network[]
  platforms: string[]
  hidden:    boolean
  /** Where it is advertised, so a row can say so. */
  promoted:  PromoNetwork[]
  /** Ad apps combined into this one by hand, so each can be split off again. */
  combined:  { id: string; name: string; network: Network | PromoNetwork }[]
}

interface RunNote { at: string; ok: boolean; detail: string }

export interface AppStoreView {
  configured:    boolean
  source:        'settings' | 'env' | 'none'
  keyId:         string
  issuerId:      string
  vendorNumber:  string
  lastRun:       (RunNote & { ms: number }) | null
  nextRunAt:     string | null
  syncing:       boolean
  currency:      string
  asOf:          string
  salesDaysRead: number
  apps:          UnifiedApp[]
  yesterday:     { downloads: number; proceeds: number; adRevenue: number; impressions: number | null; spend: number; paidInstalls: number; approx: boolean; apps: number }
  ads: {
    syncing:   boolean
    googleApp: 'ads' | 'mail' | null
    admob: { connected: boolean; publisherId: string; currency: string; lastRun: RunNote | null }
    unity: { connected: boolean; orgId: string; keyTail: string; lastRun: RunNote | null }
  }
  appleAds: {
    connected: boolean; syncing: boolean
    /** The public half of the key made here, to paste into Apple Ads. Empty until one is made. */
    publicKey: string; keyMadeHere: boolean
    clientId: string; teamId: string; keyId: string
    adAccountId: string; adAccountName: string
    accounts: { id: string; name: string }[]
    currency: string
    lastRun: RunNote | null
  }
  metaAds: {
    connected: boolean; syncing: boolean
    tokenTail: string
    adAccountId: string; adAccountName: string
    accounts: { id: string; name: string }[]
    currency: string; timezone: string
    /** Which of Meta's install counts was used: they overlap, so only one is. */
    installTypes: string[]
    /** Campaigns whose ad sets name no App Store app: each stands as an app of its own until combined. */
    unlinked: { id: string; name: string }[]
    lastRun: RunNote | null
  }
  /** Firebase through Google Analytics, for retention. See server/src/retention.ts. */
  analytics?: {
    connected: boolean; how: 'service' | 'signin' | null; account: string; syncing: boolean
    lastRun: RunNote | null
    streams: { key: string; property: string; propertyName: string; id: string; name: string; platform: 'ios' | 'android' | 'web'; bundleId: string; app: string | null; chosen: boolean }[]
  }
  /** How the newest day compares with a usual one, and the first thing that needs attention: the pill's second half. */
  glance?: { verdict: 'above' | 'below' | 'usual' | null; weekday: string; attention: string | null; monthSoFar: number }
  /** Where Google must be told to send the browser back, ready to paste into the Cloud console. */
  admobRedirectUri: string
}

export interface SummaryNote { id: string; tone: 'warn' | 'bad' | 'good'; text: string; app?: string }

export interface SummaryApp {
  id: string; name: string
  day: Measures; week: Measures; weekPrev: Measures
  perDownload: number | null
  adsPerSession: number | null
  trend: number[]
  best: { date: string; revenue: number } | null
  lifetime: { since: string; downloads: number; revenue: number } | null
  /** Its store page in brief; null for an app only an ad network knows. */
  listing: ListingBrief | null
  /** Day 1 and day 7 over the last 30 days of installs. */
  retention?: { d1: number | null; d7: number | null; d1Of: number; d7Of: number; source: RetentionSource } | null
}

export type RetentionSource = 'firebase' | 'apple'
export interface RetentionPoint { day: number; rate: number | null; kept: number; of: number; cohorts: number }
/** Do people come back. See server/src/retention.ts. */
export interface Retention {
  source: RetentionSource; label: string; from: string; to: string; users: number
  curve: RetentionPoint[]; points: RetentionPoint[]; prev: RetentionPoint[]
  /** Newest install day first; each cell is the share active on day 1, 3, 7, 14, 30. */
  rows: { date: string; users: number; days: (number | null)[] }[]
  thin: boolean; note: string
}

export type VersionTone = 'live' | 'waiting' | 'bad' | 'draft' | 'old'

export interface ListingBrief {
  icon: string
  rating: { avg: number; count: number; cc: string } | null
  live: string | null
  next: { version: string; text: string; tone: VersionTone } | null
  reviews7: number
  low7: number
}

export interface AppReview { id: string; rating: number; title: string; body: string; name: string; at: string; territory: string; reply?: string }

/** One app's own page. See server/src/app-listing.ts. */
export interface AppDetail {
  id: string; name: string; from: string; to: string
  listing: ListingBrief
  ratings: { cc: string; avg: number; count: number }[]
  ratingTrend: { date: string; avg: number; count: number }[]
  newRatings: number | null
  reviews: AppReview[]
  reviewsKept: number
  /** Written reviews by star, five first. */
  stars: number[]
  summary: string | null
  versions: { version: string; platform: string; state: string; text: string; tone: VersionTone; created: string }[]
  stateLog: { at: string; version: string; from: string; to: string; text: string }[]
  releases: { version: string; date: string }[]
  installs: { installs: number; deletions: number; prevInstalls: number; prevDeletions: number; days: { date: string; installs: number; deletions: number }[] } | null
  sources: { source: string; downloads: number }[] | null
  crashes: { version: string; crashes: number; installs: number }[] | null
  problems: string[]
  checkedAt: string | null
  retention?: Retention | null
  retentionOthers?: RetentionSource[]
}

/** The corner's first screen. See server/src/app-summary.ts. */
export interface AppSummary {
  asOf: string; currency: string; approx: boolean; dayComplete: boolean; weekday: string
  day:   { totals: Measures; usual: { revenue: number; downloads: number } | null; verdict: 'above' | 'below' | 'usual' | null }
  week:  { from: string; to: string; totals: Measures; prev: Measures }
  month: {
    from: string; daysIn: number; daysTotal: number
    soFar: number; downloads: number; projected: number
    last: { total: number; sameDays: number } | null
    goal: number | null
  }
  notes: SummaryNote[]
  apps:  SummaryApp[]
  records: { bestDay: { date: string; revenue: number } | null; bestMonth: { month: string; revenue: number } | null; since: string | null }
}

export interface Measures {
  downloads:     number
  redownloads:   number
  updates:       number
  iap:           number
  refunds:       number
  proceeds:      number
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
  /** What the ads for the apps cost (Apple Ads and Meta), in the display currency. */
  spend:           number
  paidImpressions: number
  /** Apple Ads taps, Meta link clicks. */
  paidTaps:        number
  /** The installs each network credits itself with. */
  paidInstalls:    number
}

export interface PromoSlice {
  key: string; label: string; sub?: string
  network?: PromoNetwork
  spend: number; impressions: number; taps: number; installs: number; newDownloads: number; redownloads: number
}

export interface AdSlice {
  key: string; label: string; sub?: string
  revenue: number; impressions: number; clicks: number; requests: number; matched: number
}

export type Group = 'day' | 'week' | 'month'

export interface Report {
  from: string; to: string; prevFrom: string; prevTo: string; days: number
  group:    Group
  currency: string
  approx:   boolean
  unconverted: string[]
  fxAsOf:   string | null
  coverage: { sales: string | null; analytics: string | null; admob: string | null; unity: string | null; appleads?: string | null; meta?: string | null }
  apps:     UnifiedApp[]
  totals:   Measures
  prev:     Measures
  series:   ({ key: string; from: string; to: string } & Measures)[]
  byApp:    { id: string; name: string; totals: Measures; prev: Measures; trend: number[]; series: Measures[] }[]
  byCountry: { code: string; downloads: number; proceeds: number; impressions: number | null; pageViews: number | null; adRevenue: number; adImpressions: number; spend: number; paidInstalls: number }[]
  bySource: { source: string; impressions: number; pageViews: number; taps: number }[] | null
  ads: { byNetwork: AdSlice[]; byUnit: AdSlice[]; byFormat: AdSlice[]; byPlatform: AdSlice[] }
  /** What was spent advertising the apps. Keywords are Apple Ads only, and null when a country is picked (Apple does not split them by country). */
  promo: { byNetwork: PromoSlice[]; byCampaign: PromoSlice[]; byKeyword: PromoSlice[] | null }
  /** Versions that went out inside the range: the marks on the chart. */
  releases?: { app: string; name: string; version: string; date: string; key: string }[]
}

export interface ReportQuery {
  from:      string
  to:        string
  group:     Group
  apps:      string[]
  countries: string[]
  networks:  string[]
  units:     string[]
  /** `<network>:<campaign id>` */
  campaigns: string[]
}

async function fetchView(): Promise<AppStoreView> {
  const res = await fetch('/api/app-store', { cache: 'no-store' })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return await res.json() as AppStoreView
}

type Busy = 'save' | 'forget' | 'sync' | 'hide' | 'ads' | null

/**
 * `active` is whether anything on screen wants the numbers — the work-mode
 * corner, the Settings tab. Off, nothing is fetched: a rest-mode kiosk makes
 * no App Store calls at all, the Mail and Tasks corners' rule.
 */
export function useAppStore(active = true) {
  const [view, setView] = useState<AppStoreView | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<Busy>(null)

  useEffect(() => {
    if (!active) return
    let cancelled = false
    const load = () => {
      fetchView()
        .then(v => { if (!cancelled) { setView(v); setError(null) } })
        .catch(err => { if (!cancelled) setError(err instanceof Error ? err.message : String(err)) })
    }
    load()
    const off = onServerEvent('app-store', load)
    const t = setInterval(load, 5 * 60_000)
    return () => { cancelled = true; off(); clearInterval(t) }
  }, [active])

  const send = useCallback(async (method: 'POST' | 'DELETE', path: string, body: unknown, kind: Exclude<Busy, null>): Promise<boolean> => {
    setBusy(kind)
    try {
      const res = await fetch(path, {
        method,
        headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      const j = await res.json().catch(() => ({})) as AppStoreView & { error?: string }
      if (!res.ok) throw new Error(j.error ?? `HTTP ${res.status}`)
      setView(j)
      setError(null)
      return true
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      return false
    } finally {
      setBusy(null)
    }
  }, [])

  const save = useCallback((c: { issuerId: string; keyId: string; vendorNumber: string; privateKey: string }) =>
    send('POST', '/api/app-store/config', c, 'save'), [send])
  const forget = useCallback(() => send('DELETE', '/api/app-store/config', undefined, 'forget'), [send])
  const sync = useCallback(() => send('POST', '/api/app-store/sync', {}, 'sync'), [send])
  /** Leave an app out of the list and every total, or put it back. Shown at once; the server's answer settles it. */
  const setHidden = useCallback((id: string, hidden: boolean) => {
    setView(v => v && { ...v, apps: v.apps.map(a => (a.id === id ? { ...a, hidden } : a)) })
    return send('POST', `/api/app-store/apps/${encodeURIComponent(id)}/hidden`, { hidden }, 'hide')
  }, [send])
  /** Count an ad network's app as part of another app; null stands it on its own again. */
  const setLink = useCallback((id: string, target: string | null) =>
    send('POST', `/api/app-store/apps/${encodeURIComponent(id)}/link`, { target }, 'hide'), [send])
  const setCurrency = useCallback((currency: string) => send('POST', '/api/app-store/currency', { currency }, 'save'), [send])
  /** What the apps should earn in a month, in the display currency; null takes the goal away. */
  const setGoal = useCallback((amount: number | null) => send('POST', '/api/app-store/goal', { amount }, 'save'), [send])
  /** Running costs a month besides ads, for the forecast's "left over"; null takes them away. */
  const setCosts = useCallback((amount: number | null) => send('POST', '/api/app-store/costs', { amount }, 'save'), [send])
  const saveUnity = useCallback((orgId: string, apiKey: string) => send('POST', '/api/app-store/unity', { orgId, apiKey }, 'ads'), [send])
  const forgetUnity = useCallback(() => send('DELETE', '/api/app-store/unity', undefined, 'ads'), [send])
  const saveGoogleApp = useCallback((clientId: string, clientSecret: string) => send('POST', '/api/app-store/admob/app', { clientId, clientSecret }, 'ads'), [send])
  const forgetAdmob = useCallback(() => send('DELETE', '/api/app-store/admob', undefined, 'ads'), [send])
  /** Make a fresh Apple Ads key pair on the server; the answer carries its public half. */
  const makeAppleKey = useCallback(() => send('POST', '/api/app-store/apple-ads/key', {}, 'ads'), [send])
  const saveAppleAds = useCallback((c: { clientId: string; teamId: string; keyId: string; adAccountId?: string }) => send('POST', '/api/app-store/apple-ads', c, 'ads'), [send])
  const forgetAppleAds = useCallback(() => send('DELETE', '/api/app-store/apple-ads', undefined, 'ads'), [send])
  /** An empty token keeps the saved one, so the account can be switched without pasting it again. */
  const saveMeta = useCallback((token: string, adAccountId: string) => send('POST', '/api/app-store/meta-ads', { token, adAccountId }, 'ads'), [send])
  const forgetMeta = useCallback(() => send('DELETE', '/api/app-store/meta-ads', undefined, 'ads'), [send])
  /** A service account's JSON key file, pasted whole. */
  const saveAnalytics = useCallback((serviceAccount: string) => send('POST', '/api/app-store/analytics', { serviceAccount }, 'ads'), [send])
  const forgetAnalytics = useCallback(() => send('DELETE', '/api/app-store/analytics', undefined, 'ads'), [send])
  /** Which app a Firebase stream belongs to; '' leaves it out, null goes back to the bundle-id match. */
  const linkStream = useCallback((stream: string, app: string | null) => send('POST', '/api/app-store/analytics/link', { stream, app }, 'ads'), [send])

  return {
    view, error, busy, save, forget, sync, setHidden, setLink, setCurrency, setGoal, setCosts, saveUnity, forgetUnity, saveGoogleApp, forgetAdmob,
    makeAppleKey, saveAppleAds, forgetAppleAds, saveMeta, forgetMeta, saveAnalytics, forgetAnalytics, linkStream,
  }
}

export type AppStoreActions = ReturnType<typeof useAppStore>

/**
 * The report for one query. A newer question cancels the older one's answer
 * (tapping through three filters fires three requests, and the slowest must
 * not win), and the last good report stays on screen while the next loads, so
 * a filter tap dims the page rather than blanking it.
 */
export function useAppReport(query: ReportQuery | null) {
  // `answered` is the question the report on screen answers; while it is not
  // the current one, the page is loading — derived, never set from the effect.
  const [state, setState] = useState<{ report: Report | null; answered: string; error: string | null }>({ report: null, answered: '', error: null })
  const [tick, setTick] = useState(0)
  const seq = useRef(0)
  const key = query ? JSON.stringify(query) : ''
  const asked = `${key}|${tick}`

  useEffect(() => onServerEvent('app-store', () => setTick(t => t + 1)), [])

  useEffect(() => {
    if (!key) return
    const q = JSON.parse(key) as ReportQuery
    const mine = ++seq.current
    const question = `${key}|${tick}`
    const qs = new URLSearchParams({ from: q.from, to: q.to, group: q.group })
    if (q.apps.length) qs.set('apps', q.apps.join(','))
    if (q.countries.length) qs.set('countries', q.countries.join(','))
    if (q.networks.length) qs.set('networks', q.networks.join(','))
    if (q.units.length) qs.set('units', q.units.join(','))
    if (q.campaigns?.length) qs.set('campaigns', q.campaigns.join(','))
    fetch(`/api/app-store/report?${qs}`, { cache: 'no-store' })
      .then(async res => {
        if (!res.ok) throw new Error(res.status === 429 ? 'Too many requests at once — wait a moment.' : `HTTP ${res.status}`)
        return await res.json() as Report
      })
      .then(r => { if (mine === seq.current) setState({ report: r, answered: question, error: null }) })
      .catch(err => { if (mine === seq.current) setState(s => ({ ...s, answered: question, error: err instanceof Error ? err.message : String(err) })) })
  }, [key, tick])

  return { report: state.report, loading: !!key && state.answered !== asked, error: state.error }
}

/**
 * The summary the panel opens on. Asked while the panel wants it, and again
 * whenever a read finishes or a preference (a hidden app, the goal) changes.
 */
export function useAppSummary(active: boolean) {
  const [state, setState] = useState<{ summary: AppSummary | null; error: string | null }>({ summary: null, error: null })
  useEffect(() => {
    if (!active) return
    let cancelled = false
    const load = () => {
      fetch('/api/app-store/summary', { cache: 'no-store' })
        .then(async res => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`)
          return await res.json() as AppSummary
        })
        .then(summary => { if (!cancelled) setState({ summary, error: null }) })
        .catch(err => { if (!cancelled) setState(s => ({ ...s, error: err instanceof Error ? err.message : String(err) })) })
    }
    load()
    const off = onServerEvent('app-store', load)
    return () => { cancelled = true; off() }
  }, [active])
  return state
}

/** Where the business is heading. See server/src/app-forecast.ts. */
export interface ForecastBand { value: number; lo: number; hi: number }
export interface ForecastStretch {
  label: string; from: string; to: string; days: number
  revenue: ForecastBand; proceeds: number; adRevenue: number; downloads: ForecastBand
  spend: number; costs: number; net: ForecastBand; actual?: number
}
export interface ForecastEconomics {
  id: string; name: string
  installsPerDay: number; installsFrom: 'firebase' | 'apple'
  playersPerDay: number | null
  perPlayerDay: { total: number; ads: number; sales: number } | null
  perInstall: number | null
  retention: { source: 'firebase' | 'apple'; d1: number | null; d7: number | null; d30: number | null; fitted: boolean; players: number } | null
  ltv: { d7: number; d30: number; d90: number; d180: number; d365: number } | null
  playDays: number | null
  ads: { spend: number; installs: number; cpi: number | null; paybackDay: number | null; roas30: number | null; roas365: number | null } | null
  maxCpi: { d90: number; d180: number; d365: number } | null
  adLoad: { perPlayerDay: number | null; ecpm: number | null } | null
  confidence: 'good' | 'rough' | 'none'
  curve: number[]
}
/** The user's own forecast values. Percentages are plain numbers (12 = 12%); null or absent = measured. */
export interface ForecastOverrides {
  earnDay?: number | null; growth?: number | null; dlDay?: number | null; dlGrowth?: number | null
  spendDay?: number | null; costs?: number | null
  d1?: number | null; d7?: number | null; d30?: number | null; perPlayerDay?: number | null; cpi?: number | null
}
export type ForecastDayRow = { date: string; revenue: number; lo: number; hi: number; downloads: number; dlLo: number; dlHi: number; spend: number }
export interface OwnForecast {
  ahead: ForecastDayRow[]
  stretches: AppForecast['stretches']
  months: ForecastStretch[]
  trend: { revenuePerMonth: number | null; downloadsPerMonth: number | null }
  economics: ForecastEconomics[]
  measured: ForecastOverrides
}
export interface ForecastPastMonth {
  label: string; from: string; to: string
  revenue: number; proceeds: number; adRevenue: number; downloads: number; spend: number; costs: number
  apps: Record<string, number>
}
export interface AppForecast {
  asOf: string; currency: string; approx: boolean; horizon: number
  costs: number | null
  goal: { amount: number; projected: number; chance: number } | null
  history: { date: string; revenue: number; proceeds: number; adRevenue: number; downloads: number; spend: number }[]
  ahead: ForecastDayRow[]
  stretches: { restOfMonth: ForecastStretch; nextMonth: ForecastStretch; next30: ForecastStretch; next90: ForecastStretch; next365: ForecastStretch }
  months: ForecastStretch[]
  runRate: { daily: number; monthly: number; yearly: number }
  trend: { revenuePerMonth: number | null; downloadsPerMonth: number | null; last28vsPrev: number | null }
  weekday: number[]
  accuracy: { checks: number; revenueError: number | null; downloadsError: number | null; detail: string }
  method: string
  apps: { id: string; name: string; last28: number; next30: ForecastBand; trendPerMonth: number | null; share: number; months: number[] }[]
  economics: ForecastEconomics[]
  advice: { id: string; tone: 'good' | 'warn' | 'bad'; text: string; app?: string }[]
  gaps: { id: string; tone: 'bad' | 'warn' | 'info'; title: string; why: string; fix: string }[]
  past: ForecastPastMonth[]
  scope: string
  overrides: ForecastOverrides | null
  own: OwnForecast | null
  measured: ForecastOverrides
}

/** Save the user's own values for one scope ('' = all apps); null puts the measured ones back. The forecast reloads on the broadcast. */
export async function saveForecastOverrides(scope: string, values: ForecastOverrides | null): Promise<string | null> {
  try {
    const res = await fetch('/api/app-store/forecast/overrides', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ scope, values }),
    })
    if (!res.ok) return `Not saved (HTTP ${res.status}).`
    return null
  } catch (err) {
    return err instanceof Error ? err.message : String(err)
  }
}

/** The forecast, asked while its screen is open and again whenever a read finishes. */
export function useAppForecast(active: boolean, apps: string[]) {
  const [state, setState] = useState<{ key: string; forecast: AppForecast | null; error: string | null }>({ key: '', forecast: null, error: null })
  const key = apps.join(',')
  useEffect(() => {
    if (!active) return
    let cancelled = false
    const load = () => {
      fetch(`/api/app-store/forecast${key ? `?apps=${encodeURIComponent(key)}` : ''}`, { cache: 'no-store' })
        .then(async res => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`)
          return await res.json() as AppForecast
        })
        .then(forecast => { if (!cancelled) setState({ key, forecast, error: null }) })
        .catch(err => { if (!cancelled) setState(s => ({ ...s, error: err instanceof Error ? err.message : String(err) })) })
    }
    load()
    const off = onServerEvent('app-store', load)
    return () => { cancelled = true; off() }
  }, [active, key])
  return { forecast: state.forecast, stale: state.key !== key, error: state.error }
}

/** One app's page, asked while it is open and again whenever a read finishes. */
export function useAppDetail(id: string | null, days: number) {
  const [state, setState] = useState<{ id: string | null; detail: AppDetail | null; error: string | null }>({ id: null, detail: null, error: null })
  useEffect(() => {
    if (!id) return
    let cancelled = false
    const load = () => {
      fetch(`/api/app-store/apps/${encodeURIComponent(id)}/detail?days=${days}`, { cache: 'no-store' })
        .then(async res => {
          if (!res.ok) throw new Error(res.status === 404 ? 'This app is not on the App Store, so it has no page of its own.' : `HTTP ${res.status}`)
          return await res.json() as AppDetail
        })
        .then(detail => { if (!cancelled) setState({ id, detail, error: null }) })
        .catch(err => { if (!cancelled) setState(s => ({ id, detail: s.id === id ? s.detail : null, error: err instanceof Error ? err.message : String(err) })) })
    }
    load()
    const off = onServerEvent('app-store', load)
    return () => { cancelled = true; off() }
  }, [id, days])
  return state.id === id ? state : { id, detail: null, error: null }
}
