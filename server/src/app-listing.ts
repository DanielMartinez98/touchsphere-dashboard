// What an app's page on the App Store says, beside what it earned: its star
// rating, the reviews people wrote, which version is live and where the next
// one stands with App Review.
//
// The report (app-report.ts) is counts per day. None of this is a count per
// day: a review is a sentence, a version is a state. So it is kept apart, in
// its own file on the volume, read with the same team key in the same hourly
// run (app-store.ts calls `syncListing` through `afterSync`).
//
// Three sources, because Apple keeps them apart:
//   reviews   GET /v1/apps/{id}/customerReviews, newest first, with the
//             developer's reply when there is one. Only written reviews: a
//             star tapped with no words is not in the API at all.
//   versions  GET /v1/apps/{id}/appStoreVersions. The state is polled; Apple's
//             webhooks would need a public address this dashboard does not have.
//   stars     The API has no rating average. The number on the product page
//             comes from Apple's public lookup, per storefront, with no key.
//             One point a day is kept, so "4.6, 12 new ratings this week" can
//             be said.
// Apple's own summary of the reviews (customerReviewSummarizations) is read
// once a day when the app has one; most small apps do not.

import fs from 'fs'
import path from 'path'
import axios from 'axios'
import {
  asc, jsonOf, errorOf, readStats, readPrefs, latestDay, addDays, afterSync,
  type AppStoreConfig, type AppInfo, type Resource,
} from './app-store'
import { retentionFor, retentionSources, type Retention, type RetentionSource } from './retention'

/** ITUNES_API exists for tests only. */
const LOOKUP = (process.env['ITUNES_API'] ?? '').trim() || 'https://itunes.apple.com'
const FILE = 'app-store-listing.json'
const MAX_REVIEWS = 300
const MAX_RATING_DAYS = 400
const MAX_STATE_LOG = 30
const SUMMARY_EVERY_MS = 24 * 3600_000

export interface Review {
  id:        string
  rating:    number
  title:     string
  body:      string
  name:      string
  /** ISO time it was written. */
  at:        string
  /** Apple's three-letter territory code. */
  territory: string
  /** The developer's published reply, when there is one. */
  reply?:    string
}

export interface VersionInfo {
  id:       string
  version:  string
  platform: string
  /** Apple's own state word, e.g. WAITING_FOR_REVIEW. */
  state:    string
  created:  string
}

export interface StateChange { at: string; version: string; from: string; to: string }

export interface AppListing {
  icon:      string
  /** The stars on the product page, per storefront (two-letter code), as last read. */
  ratings:   Record<string, { avg: number; count: number }>
  /** date → [average, count] for the main storefront, one point a day. */
  ratingLog: Record<string, [number, number]>
  ratingCc:  string
  reviews:   Review[]
  summary:   { text: string; at: string } | null
  summaryAt: string | null
  versions:  VersionInfo[]
  stateLog:  StateChange[]
  checkedAt: string | null
  /** What could not be read last time, in Apple's words. */
  problems:  string[]
}

interface Store { apps: Record<string, AppListing> }

function cacheDir(): string {
  const dir = process.env['CACHE_DIR'] ?? '/tmp/touchsphere-cache'
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
  return dir
}

function blank(): AppListing {
  return { icon: '', ratings: {}, ratingLog: {}, ratingCc: 'US', reviews: [], summary: null, summaryAt: null, versions: [], stateLog: [], checkedAt: null, problems: [] }
}

let cache: { dir: string; store: Store } | null = null

export function readListings(): Store {
  if (cache && cache.dir === cacheDir()) return cache.store
  let store: Store = { apps: {} }
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(cacheDir(), FILE), 'utf8')) as Partial<Store>
    if (raw.apps && typeof raw.apps === 'object') {
      for (const [id, l] of Object.entries(raw.apps)) store.apps[id] = { ...blank(), ...l }
    }
  } catch { store = { apps: {} } }
  cache = { dir: cacheDir(), store }
  return store
}

function write(store: Store): void {
  cache = { dir: cacheDir(), store }
  const p = path.join(cacheDir(), FILE)
  const tmp = `${p}.${process.pid}.tmp`
  try {
    fs.writeFileSync(tmp, JSON.stringify(store), 'utf8')
    fs.renameSync(tmp, p)
  } catch (err) {
    console.warn(`[app-listing] could not save: ${err instanceof Error ? err.message : err}`)
  }
}

const str = (v: unknown): string => typeof v === 'string' ? v : ''

// ── Reading ──────────────────────────────────────────────────────────────────

interface Included extends Resource { relationships?: Record<string, { data?: { id?: string } | null }> }

async function fetchReviews(cfg: AppStoreConfig, appId: string): Promise<Review[]> {
  const base = {
    sort: '-createdDate', limit: '200',
    'fields[customerReviews]': 'rating,title,body,reviewerNickname,createdDate,territory,response',
  }
  // With the replies when Apple allows the include; without them rather than not at all.
  let r = await asc(cfg, 'GET', `/v1/apps/${appId}/customerReviews`, { params: { ...base, include: 'response', 'fields[customerReviewResponses]': 'responseBody,state' } })
  if (r.status === 400) r = await asc(cfg, 'GET', `/v1/apps/${appId}/customerReviews`, { params: { sort: '-createdDate', limit: '200' } })
  if (r.status !== 200) throw new Error(`reviews: ${errorOf(r)}`)
  const j = jsonOf(r) as { data?: Included[]; included?: Resource[] }
  const replies = new Map<string, string>()
  for (const inc of j.included ?? []) {
    if (inc.type === 'customerReviewResponses') replies.set(inc.id, str(inc.attributes?.['responseBody']))
  }
  const out: Review[] = []
  for (const d of Array.isArray(j.data) ? j.data : []) {
    const a = d.attributes ?? {}
    const rating = Number(a['rating'])
    if (!(rating >= 1 && rating <= 5)) continue
    const replyId = d.relationships?.['response']?.data?.id
    const reply = replyId ? replies.get(replyId) : undefined
    out.push({
      id: d.id, rating: Math.round(rating),
      title: str(a['title']).slice(0, 300), body: str(a['body']).slice(0, 4000),
      name: str(a['reviewerNickname']).slice(0, 80), at: str(a['createdDate']),
      territory: str(a['territory']).toUpperCase(),
      ...(reply ? { reply: reply.slice(0, 4000) } : {}),
    })
  }
  return out
}

async function fetchVersions(cfg: AppStoreConfig, appId: string): Promise<VersionInfo[]> {
  const r = await asc(cfg, 'GET', `/v1/apps/${appId}/appStoreVersions`, { params: {
    limit: '10', 'fields[appStoreVersions]': 'versionString,platform,appVersionState,appStoreState,createdDate',
  } })
  if (r.status !== 200) throw new Error(`versions: ${errorOf(r)}`)
  const data = jsonOf(r).data
  return (Array.isArray(data) ? data : []).map(d => ({
    id: d.id,
    version: str(d.attributes?.['versionString']),
    platform: str(d.attributes?.['platform']) || 'IOS',
    state: str(d.attributes?.['appVersionState']) || str(d.attributes?.['appStoreState']),
    created: str(d.attributes?.['createdDate']),
  })).sort((a, b) => b.created.localeCompare(a.created))
}

async function fetchSummary(cfg: AppStoreConfig, appId: string): Promise<string | null> {
  const r = await asc(cfg, 'GET', `/v1/apps/${appId}/customerReviewSummarizations`, { params: {
    'filter[platform]': 'IOS', limit: '5', 'fields[customerReviewSummarizations]': 'createdDate,locale,platform,text',
  } })
  // No summary is the usual answer for a small app, whatever status Apple gives it.
  if (r.status !== 200) return null
  const data = jsonOf(r).data
  const rows = (Array.isArray(data) ? data : [])
    .map(d => ({ text: str(d.attributes?.['text']), locale: str(d.attributes?.['locale']), at: str(d.attributes?.['createdDate']) }))
    .filter(x => x.text)
  if (!rows.length) return null
  const pick = rows.find(x => /^en/i.test(x.locale)) ?? rows[0]!
  return pick.text.slice(0, 2000)
}

interface Lookup { trackId?: number; averageUserRating?: number; userRatingCount?: number; artworkUrl100?: string; artworkUrl512?: string }

/** The public product-page facts for several apps in one storefront. Apps not sold there are simply absent. */
async function lookup(ids: string[], cc: string): Promise<Map<string, Lookup>> {
  const out = new Map<string, Lookup>()
  const res = await axios.get<{ results?: Lookup[] }>(`${LOOKUP}/lookup`, {
    params: { id: ids.join(','), country: cc.toLowerCase(), entity: 'software' }, timeout: 15_000, validateStatus: () => true,
  })
  if (res.status !== 200) throw new Error(`the App Store lookup answered HTTP ${res.status}`)
  for (const row of res.data?.results ?? []) if (row.trackId) out.set(String(row.trackId), row)
  return out
}

/** The storefronts worth asking about: the United States, and the two countries that download the most. */
function storefronts(): string[] {
  const stats = readStats()
  const from = addDays(latestDay(), -89)
  const by: Record<string, number> = {}
  for (const days of Object.values(stats.days)) {
    for (const [date, d] of Object.entries(days)) {
      if (date < from) continue
      for (const [cc, n] of Object.entries(d.countries ?? {})) by[cc] = (by[cc] ?? 0) + n
    }
  }
  const top = Object.entries(by).sort((a, b) => b[1] - a[1]).map(([cc]) => cc.toUpperCase()).filter(cc => /^[A-Z]{2}$/.test(cc))
  return [...new Set(['US', ...top])].slice(0, 3)
}

/** Each app's biggest storefront over the last 90 days, the one its headline rating is read from. */
function mainStorefront(appId: string): string {
  const stats = readStats()
  const from = addDays(latestDay(), -89)
  const by: Record<string, number> = {}
  for (const [date, d] of Object.entries(stats.days[appId] ?? {})) {
    if (date < from) continue
    for (const [cc, n] of Object.entries(d.countries ?? {})) by[cc] = (by[cc] ?? 0) + n
  }
  const top = Object.entries(by).sort((a, b) => b[1] - a[1])[0]?.[0]?.toUpperCase()
  return top && /^[A-Z]{2}$/.test(top) ? top : 'US'
}

let running = false

/** Read every shown app's reviews, versions and stars. One app failing costs only that app. */
export async function syncListing(cfg: AppStoreConfig, apps: AppInfo[]): Promise<string> {
  if (running) return ''
  running = true
  try {
    const store = readListings()
    const hidden = new Set(readPrefs().hidden)
    const shown = apps.filter(a => !hidden.has(a.id))
    const now = new Date().toISOString()
    let newReviews = 0, failed = 0

    for (const app of shown) {
      const l = store.apps[app.id] ?? (store.apps[app.id] = blank())
      l.problems = []
      try {
        const fresh = await fetchReviews(cfg, app.id)
        const known = new Map(l.reviews.map(r => [r.id, r]))
        for (const r of fresh) { if (!known.has(r.id)) newReviews++; known.set(r.id, r) }
        l.reviews = [...known.values()].sort((a, b) => b.at.localeCompare(a.at)).slice(0, MAX_REVIEWS)
      } catch (err) { l.problems.push(err instanceof Error ? err.message : String(err)) }

      try {
        const versions = await fetchVersions(cfg, app.id)
        const before = new Map(l.versions.map(v => [v.id, v.state]))
        // The first read is not a change: nothing was known before it.
        if (l.versions.length) {
          for (const v of versions) {
            const was = before.get(v.id) ?? ''
            if (was !== v.state) l.stateLog.push({ at: now, version: v.version, from: was, to: v.state })
          }
          if (l.stateLog.length > MAX_STATE_LOG) l.stateLog.splice(0, l.stateLog.length - MAX_STATE_LOG)
        }
        l.versions = versions
      } catch (err) { l.problems.push(err instanceof Error ? err.message : String(err)) }

      if (!l.summaryAt || Date.now() - Date.parse(l.summaryAt) > SUMMARY_EVERY_MS) {
        try {
          const text = await fetchSummary(cfg, app.id)
          l.summary = text ? { text, at: now } : null
          l.summaryAt = now
        } catch { /* a nicety */ }
      }
      if (l.problems.length) failed++
      l.checkedAt = now
    }

    // The stars: one public call per storefront for every app at once.
    if (shown.length) {
      const ids = shown.map(a => a.id)
      const today = now.slice(0, 10)
      for (const cc of storefronts()) {
        try {
          const found = await lookup(ids, cc)
          for (const app of shown) {
            const l = store.apps[app.id]!
            const row = found.get(app.id)
            if (!row) continue
            const icon = row.artworkUrl512 || row.artworkUrl100 || ''
            if (icon && /^https:\/\//.test(icon)) l.icon = icon
            if (typeof row.userRatingCount === 'number' && row.userRatingCount > 0 && typeof row.averageUserRating === 'number') {
              l.ratings[cc] = { avg: Math.round(row.averageUserRating * 100) / 100, count: row.userRatingCount }
            } else delete l.ratings[cc]
          }
        } catch (err) {
          console.warn(`[app-listing] stars for ${cc}: ${err instanceof Error ? err.message : err}`)
        }
      }
      for (const app of shown) {
        const l = store.apps[app.id]!
        const main = mainStorefront(app.id)
        // The storefront the log follows only changes when the old one has no rating at all.
        if (!l.ratings[l.ratingCc] || !Object.keys(l.ratingLog).length) {
          const cc = l.ratings[main] ? main : Object.entries(l.ratings).sort((a, b) => b[1].count - a[1].count)[0]?.[0]
          if (cc && cc !== l.ratingCc) { l.ratingCc = cc; l.ratingLog = {} }
        }
        const r = l.ratings[l.ratingCc]
        if (r) {
          l.ratingLog[today] = [r.avg, r.count]
          const dates = Object.keys(l.ratingLog).sort()
          for (const d of dates.slice(0, Math.max(0, dates.length - MAX_RATING_DAYS))) delete l.ratingLog[d]
        }
      }
    }
    write(store)
    return [`${newReviews} new review${newReviews === 1 ? '' : 's'}`, ...(failed ? [`${failed} app${failed === 1 ? '' : 's'} with a part unread`] : [])].join(' · ')
  } finally {
    running = false
  }
}

afterSync(syncListing)

// ── Words ────────────────────────────────────────────────────────────────────

export type VersionTone = 'live' | 'waiting' | 'bad' | 'draft' | 'old'

/** Apple's state as a person would say it. */
export function stateWords(state: string): { text: string; tone: VersionTone } {
  switch (state) {
    case 'READY_FOR_DISTRIBUTION': case 'READY_FOR_SALE':
      return { text: 'Live', tone: 'live' }
    case 'WAITING_FOR_REVIEW': return { text: 'Waiting for review', tone: 'waiting' }
    case 'IN_REVIEW': return { text: 'In review', tone: 'waiting' }
    case 'ACCEPTED': return { text: 'Accepted', tone: 'waiting' }
    case 'PENDING_DEVELOPER_RELEASE': return { text: 'Approved, waiting for you to release it', tone: 'waiting' }
    case 'PENDING_APPLE_RELEASE': return { text: 'Approved, waiting for its release date', tone: 'waiting' }
    case 'PROCESSING_FOR_DISTRIBUTION': case 'PROCESSING_FOR_APP_STORE':
      return { text: 'Approved, going live', tone: 'waiting' }
    case 'WAITING_FOR_EXPORT_COMPLIANCE': return { text: 'Waiting for export compliance', tone: 'waiting' }
    case 'REJECTED': return { text: 'Rejected by App Review', tone: 'bad' }
    case 'METADATA_REJECTED': return { text: 'Rejected: the store page needs changes', tone: 'bad' }
    case 'INVALID_BINARY': return { text: 'Rejected: the build is invalid', tone: 'bad' }
    case 'DEVELOPER_REJECTED': return { text: 'Pulled back from review by you', tone: 'draft' }
    case 'PREPARE_FOR_SUBMISSION': return { text: 'Being prepared', tone: 'draft' }
    case 'READY_FOR_REVIEW': return { text: 'Ready to submit', tone: 'draft' }
    case 'REPLACED_WITH_NEW_VERSION': return { text: 'Replaced', tone: 'old' }
    case 'DEVELOPER_REMOVED_FROM_SALE': case 'REMOVED_FROM_SALE': case 'NOT_APPLICABLE_FOR_REVIEW':
      return { text: 'Not on sale', tone: 'bad' }
    default: {
      const t = state.toLowerCase().replace(/_/g, ' ')
      return { text: t ? t[0]!.toUpperCase() + t.slice(1) : 'Unknown', tone: 'draft' }
    }
  }
}

// ── What a screen is handed ──────────────────────────────────────────────────

export interface ListingBrief {
  icon:    string
  rating:  { avg: number; count: number; cc: string } | null
  /** The version on sale, and the one on its way when there is one. */
  live:    string | null
  next:    { version: string; text: string; tone: VersionTone } | null
  /** Reviews written in the last seven days, and how many of those gave one or two stars. */
  reviews7: number
  low7:     number
}

function brief(l: AppListing | undefined): ListingBrief {
  if (!l) return { icon: '', rating: null, live: null, next: null, reviews7: 0, low7: 0 }
  const r = l.ratings[l.ratingCc]
  const live = l.versions.find(v => stateWords(v.state).tone === 'live')
  const pending = l.versions.find(v => { const t = stateWords(v.state).tone; return t === 'waiting' || t === 'bad' || t === 'draft' })
  const since = new Date(Date.now() - 7 * 86_400_000).toISOString()
  const recent = l.reviews.filter(x => x.at >= since)
  return {
    icon: l.icon,
    rating: r ? { ...r, cc: l.ratingCc } : null,
    live: live?.version ?? null,
    next: pending && (!live || pending.created >= live.created) ? { version: pending.version, ...stateWords(pending.state) } : null,
    reviews7: recent.length,
    low7: recent.filter(x => x.rating <= 2).length,
  }
}

export function listingBrief(appId: string): ListingBrief { return brief(readListings().apps[appId]) }

export interface Release { version: string; date: string }

/**
 * The day each version went out, read from the installs file: the first day a
 * version has installs. A version already there on the first day of the
 * history is not a release anyone can date, so it is left out.
 */
export function releasesOf(appId: string): Release[] {
  const days = readStats().days[appId] ?? {}
  const dates = Object.keys(days).filter(d => days[d]!.installVersions).sort()
  if (!dates.length) return []
  const first: Record<string, string> = {}
  for (const d of dates) for (const v of Object.keys(days[d]!.installVersions ?? {})) if (!first[v]) first[v] = d
  return Object.entries(first)
    .filter(([, d]) => d !== dates[0])
    .map(([version, date]) => ({ version, date }))
    .sort((a, b) => a.date.localeCompare(b.date))
}

export interface AppDetail {
  id:      string
  name:    string
  from:    string
  to:      string
  listing: ListingBrief
  ratings: { cc: string; avg: number; count: number }[]
  /** The main storefront's stars a day at a time, oldest first. */
  ratingTrend: { date: string; avg: number; count: number }[]
  /** How many ratings arrived over the stretch (the count now, less the count at its start), when both ends are known. */
  newRatings:  number | null
  reviews:     Review[]
  reviewsKept: number
  /** Written reviews by star, 5 first, over everything kept. */
  stars:       number[]
  summary:     string | null
  versions:    { version: string; platform: string; state: string; text: string; tone: VersionTone; created: string }[]
  stateLog:    (StateChange & { text: string })[]
  releases:    Release[]
  /** Devices that share analytics only. Null until Apple's first file lands. */
  installs:    { installs: number; deletions: number; prevInstalls: number; prevDeletions: number; days: { date: string; installs: number; deletions: number }[] } | null
  sources:     { source: string; downloads: number }[] | null
  crashes:     { version: string; crashes: number; installs: number }[] | null
  problems:    string[]
  checkedAt:   string | null
  /** Do people come back: the best source's numbers, plus which other source has some. */
  retention:   Retention | null
  retentionOthers: RetentionSource[]
}

export function appDetail(appId: string, days = 30): AppDetail | null {
  const stats = readStats()
  const info = stats.apps[appId]
  if (!info) return null
  const l = readListings().apps[appId] ?? blank()
  const to = latestDay()
  const span = Math.max(7, Math.min(365, Math.round(days)))
  const from = addDays(to, -(span - 1))
  const prevFrom = addDays(from, -span)
  const mine = stats.days[appId] ?? {}

  let installs = 0, deletions = 0, prevInstalls = 0, prevDeletions = 0, haveInstalls = false
  const perDay: { date: string; installs: number; deletions: number }[] = []
  const sources: Record<string, number> = {}
  const crashes: Record<string, number> = {}
  const installsBy: Record<string, number> = {}
  let haveSources = false, haveCrashes = false
  for (let date = prevFrom; date <= to; date = addDays(date, 1)) {
    const d = mine[date]
    const inRange = date >= from
    if (d && (d.installs !== undefined || d.deletions !== undefined)) {
      haveInstalls = true
      if (inRange) { installs += d.installs ?? 0; deletions += d.deletions ?? 0 }
      else { prevInstalls += d.installs ?? 0; prevDeletions += d.deletions ?? 0 }
    }
    if (!inRange) continue
    // Only the days Apple has sent: the days before its first file are not days with no installs.
    if (d && (d.installs !== undefined || d.deletions !== undefined)) perDay.push({ date, installs: d.installs ?? 0, deletions: d.deletions ?? 0 })
    if (d?.dlSources) { haveSources = true; for (const [k, n] of Object.entries(d.dlSources)) sources[k] = (sources[k] ?? 0) + n }
    if (d?.crashVersions) { haveCrashes = true; for (const [k, n] of Object.entries(d.crashVersions)) crashes[k] = (crashes[k] ?? 0) + n }
    for (const [k, n] of Object.entries(d?.installVersions ?? {})) installsBy[k] = (installsBy[k] ?? 0) + n
    if (d?.crashes !== undefined) haveCrashes = true
  }

  const trend = Object.entries(l.ratingLog).sort((a, b) => a[0].localeCompare(b[0])).map(([date, [avg, count]]) => ({ date, avg, count }))
  const inSpan = trend.filter(t => t.date >= from)
  const newRatings = inSpan.length >= 2 ? inSpan[inSpan.length - 1]!.count - inSpan[0]!.count : null

  const stars = [5, 4, 3, 2, 1].map(n => l.reviews.filter(r => r.rating === n).length)
  return {
    id: appId, name: info.name, from, to,
    listing: brief(l),
    ratings: Object.entries(l.ratings).map(([cc, r]) => ({ cc, ...r })).sort((a, b) => b.count - a.count),
    ratingTrend: trend.slice(-90),
    newRatings,
    reviews: l.reviews.slice(0, 60),
    reviewsKept: l.reviews.length,
    stars,
    summary: l.summary?.text ?? null,
    versions: l.versions.filter(v => stateWords(v.state).tone !== 'old').slice(0, 4).map(v => ({ version: v.version, platform: v.platform, state: v.state, ...stateWords(v.state), created: v.created })),
    stateLog: l.stateLog.slice(-8).reverse().map(c => ({ ...c, text: stateWords(c.to).text })),
    releases: releasesOf(appId).filter(r => r.date >= addDays(to, -364)),
    installs: haveInstalls ? { installs, deletions, prevInstalls, prevDeletions, days: perDay } : null,
    sources: haveSources ? Object.entries(sources).map(([source, downloads]) => ({ source, downloads })).sort((a, b) => b.downloads - a.downloads) : null,
    crashes: haveCrashes ? Object.entries(crashes).map(([version, n]) => ({ version, crashes: n, installs: installsBy[version] ?? 0 })).sort((a, b) => b.crashes - a.crashes).slice(0, 8) : null,
    problems: l.problems,
    checkedAt: l.checkedAt,
    retention: retentionFor([appId], { days: Math.min(span, 90) }),
    retentionOthers: retentionSources([appId]).slice(1),
  }
}

const lowerFirst = (t: string): string => (t ? t[0]!.toLowerCase() + t.slice(1) : t)

// ── What changed ─────────────────────────────────────────────────────────────

export interface ListingNote { tone: 'warn' | 'bad' | 'good'; id: string; text: string; weight: number; app: string }

/** The store-page news worth a line on the summary: a rejection, a release, a bad review nobody answered. */
export function listingNotes(appIds: string[], names: Record<string, string>): ListingNote[] {
  const store = readListings()
  const out: ListingNote[] = []
  const twoDays = new Date(Date.now() - 2 * 86_400_000).toISOString()
  const threeDays = new Date(Date.now() - 3 * 86_400_000).toISOString()
  for (const id of appIds) {
    const l = store.apps[id]
    if (!l) continue
    const name = names[id] ?? 'An app'
    const b = brief(l)
    if (b.next?.tone === 'bad') {
      out.push({ tone: 'warn', id: `version:${id}`, app: id, weight: 75, text: `${name} ${b.next.version}: ${lowerFirst(b.next.text)}.` })
    } else if (b.next?.tone === 'waiting') {
      out.push({ tone: 'good', id: `version:${id}`, app: id, weight: 30, text: `${name} ${b.next.version}: ${lowerFirst(b.next.text)}.` })
    }
    const wentLive = [...l.stateLog].reverse().find(c => c.at >= twoDays && stateWords(c.to).tone === 'live')
    if (wentLive) out.push({ tone: 'good', id: `live:${id}`, app: id, weight: 40, text: `${name} ${wentLive.version} went live.` })

    const low = l.reviews.filter(r => r.at >= threeDays && r.rating <= 2 && !r.reply)
    if (low.length) {
      const first = low[0]!
      const words = (first.title || first.body).replace(/\s+/g, ' ').trim()
      const quote = words.length > 70 ? `${words.slice(0, 67).trimEnd()}…` : words
      out.push({
        tone: 'bad', id: `review:${id}`, app: id, weight: 60 + low.length,
        text: low.length === 1
          ? `${name} got a ${first.rating}-star review${quote ? `: “${quote}”` : '.'}`
          : `${name} got ${low.length} reviews of one or two stars in three days.`,
      })
    }
  }
  return out
}
