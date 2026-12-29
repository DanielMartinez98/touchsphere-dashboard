// Do people come back? Retention for the user's own apps, from two places.
//
// FIREBASE (Google Analytics 4). An app with the Firebase SDK reports every
// player's first open and every day they open it again to a GA4 property, and
// the GA4 Data API answers a COHORT report over that: for the players whose
// first session was on day D, how many were active N days later. That is the
// number every games dashboard calls "day 1 / day 7 retention", counted on
// every player, so it is the source to believe when there is one. Read here
// with `analytics.readonly`, in either of two ways, because both are real:
//   * a SERVICE ACCOUNT's JSON key, pasted in Settings, whose email has been
//     given Viewer on the property in Google Analytics (nothing expires, and
//     it can see that one property and nothing else);
//   * a Google sign-in, the AdMob tab's OAuth dance with the same Google app
//     and the same redirect address, for a dashboard that would rather not
//     make a service account.
// The secrets stay on the volume (`analytics.json`, 0600). A property's app
// streams (an iOS bundle id, an Android package) are listed through the Admin
// API and joined to the App Store apps by bundle id, so a property with an
// iPhone and an Android build is read once per stream.
//
// APPLE. The "App Sessions" analytics file carries an App Download Date column
// (filled for downloads in the 30 days before), and app-store.ts keeps the
// devices per day by that date (`DayStats.cohort`). That is the same cohort
// table, built from what Apple already sends, with no setup. Its catch is the
// sample: only devices whose owner shares analytics with developers (often a
// third or less), and Apple drops a row under five devices, so a small app's
// later days come out patchy. It is shown when there is no Firebase, and named
// for what it is.
//
// The two are never mixed: an app's retention says which one it came from.

import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { broadcast } from './routes/system'
import { googleApp } from './ads'
import { readStats, readPrefs, latestDay, addDays } from './app-store'

const DATA_API  = (process.env['GA_DATA_API'] ?? '').trim().replace(/\/$/, '') || 'https://analyticsdata.googleapis.com'
const ADMIN_API = (process.env['GA_ADMIN_API'] ?? '').trim().replace(/\/$/, '') || 'https://analyticsadmin.googleapis.com'
const AUTH_URL  = 'https://accounts.google.com/o/oauth2/v2/auth'
const TOKEN_URL = (process.env['GOOGLE_TOKEN_URL'] ?? '').trim() || 'https://oauth2.googleapis.com/token'
export const ANALYTICS_SCOPE = 'https://www.googleapis.com/auth/analytics.readonly'

const CONFIG_FILE = 'analytics.json'
const STATS_FILE  = 'analytics-stats.json'
/** Install days read: the last 90, and every later run re-reads the ones still filling in. */
const BACKFILL_DAYS = 90
/** The furthest day after install that is measured. */
export const MAX_DAY = 30
/** Cohorts per Data API request: one row per cohort and day, well under a page. */
const COHORTS_PER_CALL = 10
const SYNC_EVERY_MS = 3 * 60 * 60_000
const FIRST_SYNC_DELAY_MS = 65_000
/** The days after install worth a column. */
export const MILESTONES = [1, 3, 7, 14, 30] as const

function cacheDir(): string {
  const dir = process.env['CACHE_DIR'] ?? '/tmp/touchsphere-cache'
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
  return dir
}

// ── Configuration ────────────────────────────────────────────────────────────

interface ServiceAccount { email: string; privateKey: string; keyId: string }
export interface GaStream { property: string; propertyName: string; id: string; name: string; platform: 'ios' | 'android' | 'web'; bundleId: string }

interface AnalyticsConfig {
  serviceAccount?: ServiceAccount
  oauth?:          { refreshToken: string; addedAt: string }
  /** Every app stream the account can see, from the Admin API. */
  streams?:        GaStream[]
  /** `<property>:<stream>` → the dashboard app it belongs to; '' leaves it out. Overrides the bundle-id join. */
  links?:          Record<string, string>
  addedAt?:        string
}

function readConfig(): AnalyticsConfig {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(cacheDir(), CONFIG_FILE), 'utf8')) as AnalyticsConfig
    return raw && typeof raw === 'object' ? raw : {}
  } catch {
    return {}
  }
}

function writeConfig(next: AnalyticsConfig): void {
  const p = path.join(cacheDir(), CONFIG_FILE)
  const tmp = `${p}.tmp-${process.pid}`
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { encoding: 'utf8', mode: 0o600 })
  fs.renameSync(tmp, p)
  fs.chmodSync(p, 0o600)
}

// ── The store ────────────────────────────────────────────────────────────────

/** One install day: how many players, and how many were active on each day after (index 0 = the install day). */
export interface Cohort { users: number; active: number[] }

interface RunNote { at: string; ok: boolean; detail: string }

interface AnalyticsStats {
  /** `<property>:<stream>` → install date → that day's players. */
  cohorts: Record<string, Record<string, Cohort>>
  /** The newest day GA4 had finished when last read, per stream. */
  through: Record<string, string>
  lastRun: RunNote | null
}

let statsCache: { dir: string; s: AnalyticsStats } | null = null

function readGa(): AnalyticsStats {
  if (statsCache && statsCache.dir === cacheDir()) return statsCache.s
  let s: AnalyticsStats = { cohorts: {}, through: {}, lastRun: null }
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(cacheDir(), STATS_FILE), 'utf8')) as Partial<AnalyticsStats>
    s = { cohorts: raw.cohorts ?? {}, through: raw.through ?? {}, lastRun: raw.lastRun ?? null }
  } catch { /* first run */ }
  statsCache = { dir: cacheDir(), s }
  return s
}

function writeGa(s: AnalyticsStats): void {
  statsCache = { dir: cacheDir(), s }
  const p = path.join(cacheDir(), STATS_FILE)
  const tmp = `${p}.tmp-${process.pid}`
  try {
    fs.writeFileSync(tmp, JSON.stringify(s), 'utf8')
    fs.renameSync(tmp, p)
  } catch (err) {
    try { fs.unlinkSync(tmp) } catch { /* nothing */ }
    console.error('[retention] failed to save:', err)
  }
}

// ── Tokens ───────────────────────────────────────────────────────────────────

let token: { value: string; until: number } | null = null

async function tokenRequest(body: Record<string, string>): Promise<{ access_token?: string; refresh_token?: string; expires_in?: number; error?: string; error_description?: string }> {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body),
    signal: AbortSignal.timeout(20_000),
  })
  return await res.json() as { access_token?: string }
}

const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url')

/** A service account's signed request for a token (RFC 7523), made with Node's own crypto. */
function serviceAssertion(sa: ServiceAccount): string {
  const now = Math.floor(Date.now() / 1000)
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', ...(sa.keyId ? { kid: sa.keyId } : {}) }))
  const claims = b64url(JSON.stringify({ iss: sa.email, scope: ANALYTICS_SCOPE, aud: TOKEN_URL, iat: now, exp: now + 3600 }))
  const sig = crypto.sign('RSA-SHA256', Buffer.from(`${head}.${claims}`), sa.privateKey)
  return `${head}.${claims}.${b64url(sig)}`
}

async function accessToken(cfg = readConfig()): Promise<string> {
  if (token && token.until > Date.now()) return token.value
  let j: Awaited<ReturnType<typeof tokenRequest>>
  if (cfg.serviceAccount) {
    j = await tokenRequest({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: serviceAssertion(cfg.serviceAccount) })
    if (!j.access_token) throw new Error(`Google refused the service account key (${j.error_description ?? j.error ?? 'no reason given'})`)
  } else if (cfg.oauth) {
    const app = googleApp()
    if (!app) throw new Error('The Google app the sign-in went through is gone. Add it again under AdMob.')
    j = await tokenRequest({ client_id: app.clientId, client_secret: app.clientSecret, refresh_token: cfg.oauth.refreshToken, grant_type: 'refresh_token' })
    if (!j.access_token) throw new Error(`Google Analytics needs signing in again (${j.error_description ?? j.error ?? 'Google refused the saved sign-in'})`)
  } else {
    throw new Error('Google Analytics is not connected')
  }
  token = { value: j.access_token!, until: Date.now() + Math.max(60, (j.expires_in ?? 3600) - 300) * 1000 }
  return j.access_token!
}

async function google<T>(tok: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${tok}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(60_000),
  })
  const j = await res.json().catch(() => ({})) as { error?: { message?: string; status?: string } }
  if (!res.ok) {
    const why = j.error?.message ?? `HTTP ${res.status}`
    if (res.status === 403 && /has not been used|disabled|SERVICE_DISABLED/i.test(why)) {
      const api = url.includes('analyticsadmin') ? 'Google Analytics Admin API' : 'Google Analytics Data API'
      throw new Error(`The ${api} is not switched on for the Google Cloud project behind this key. Enable it under APIs & Services → Library, wait a minute, and try again.`)
    }
    if (res.status === 403) throw new Error(`Google Analytics: ${why} (give the account Viewer on the property in Google Analytics → Admin → Property access management)`)
    throw new Error(`Google Analytics: ${why}`)
  }
  return j as T
}

// ── Which properties and apps ────────────────────────────────────────────────

interface Summaries { accountSummaries?: { propertySummaries?: { property?: string; displayName?: string }[] }[]; nextPageToken?: string }
interface Streams {
  dataStreams?: {
    name?: string; displayName?: string; type?: string
    iosAppStreamData?: { bundleId?: string }
    androidAppStreamData?: { packageName?: string }
  }[]
  nextPageToken?: string
}

/** Every app stream of every property the account can see. Web streams are left out: retention here is for apps. */
async function listStreams(tok: string): Promise<GaStream[]> {
  const props: { id: string; name: string }[] = []
  let page = ''
  for (let i = 0; i < 20; i++) {
    const r = await google<Summaries>(tok, `${ADMIN_API}/v1beta/accountSummaries?pageSize=200${page ? `&pageToken=${encodeURIComponent(page)}` : ''}`)
    for (const a of r.accountSummaries ?? []) for (const p of a.propertySummaries ?? []) {
      const id = (p.property ?? '').replace(/^properties\//, '')
      if (id) props.push({ id, name: p.displayName || id })
    }
    if (!r.nextPageToken) break
    page = r.nextPageToken
  }
  const out: GaStream[] = []
  for (const p of props) {
    const r = await google<Streams>(tok, `${ADMIN_API}/v1beta/properties/${p.id}/dataStreams?pageSize=200`)
    for (const d of r.dataStreams ?? []) {
      const id = (d.name ?? '').split('/').pop() ?? ''
      const ios = d.iosAppStreamData?.bundleId, android = d.androidAppStreamData?.packageName
      if (!id || (!ios && !android)) continue
      out.push({ property: p.id, propertyName: p.name, id, name: d.displayName || ios || android || id, platform: ios ? 'ios' : 'android', bundleId: ios || android || '' })
    }
  }
  return out
}

const streamKey = (s: { property: string; id: string }) => `${s.property}:${s.id}`
const norm = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, '')

/**
 * Which dashboard app a stream is: the user's own choice, else the App Store
 * app with the same bundle id, else one whose bundle id ends the same way
 * ("loklo.com.sudoku" and "com.loklo.sudoku" are one game on two stores).
 */
export function streamApps(cfg = readConfig()): Map<string, string> {
  const stats = readStats()
  const apps = Object.values(stats.apps)
  const out = new Map<string, string>()
  for (const st of cfg.streams ?? []) {
    const key = streamKey(st)
    const chosen = cfg.links?.[key]
    if (chosen !== undefined) { if (chosen) out.set(key, chosen); continue }
    const exact = apps.find(a => a.bundleId && a.bundleId.toLowerCase() === st.bundleId.toLowerCase())
    if (exact) { out.set(key, exact.id); continue }
    const tail = norm(st.bundleId.split('.').pop() ?? '')
    const same = tail.length >= 5 ? apps.filter(a => norm(a.bundleId.split('.').pop() ?? '') === tail) : []
    if (same.length === 1) out.set(key, same[0]!.id)
  }
  return out
}

// ── Reading GA4 ──────────────────────────────────────────────────────────────

interface RunReport {
  rows?: { dimensionValues?: { value?: string }[]; metricValues?: { value?: string }[] }[]
  dimensionHeaders?: { name?: string }[]
}

/** The newest day GA4 can have finished: yesterday, in UTC (GA4 reports in the property's zone, a few hours either way). */
function gaLatest(): string { return new Date(Date.now() - 86_400_000).toISOString().slice(0, 10) }

async function readStream(tok: string, st: GaStream, onlyStream: boolean, s: AnalyticsStats, log: string[]): Promise<void> {
  const key = streamKey(st)
  const have = s.cohorts[key] ?? (s.cohorts[key] = {})
  const through = gaLatest()
  // Every install day in the window that is not final yet (less than MAX_DAY days old when last read).
  const dates: string[] = []
  for (let n = BACKFILL_DAYS; n >= 1; n--) {
    const d = addDays(through, -(n - 1))
    const final = have[d] && s.through[key] && addDays(d, MAX_DAY) <= s.through[key]!
    if (!final) dates.push(d)
  }
  let read = 0
  for (let i = 0; i < dates.length; i += COHORTS_PER_CALL) {
    const batch = dates.slice(i, i + COHORTS_PER_CALL)
    const body = {
      dimensions: [{ name: 'cohort' }, { name: 'cohortNthDay' }],
      metrics: [{ name: 'cohortActiveUsers' }, { name: 'cohortTotalUsers' }],
      cohortSpec: {
        cohorts: batch.map(d => ({ name: d, dimension: 'firstSessionDate', dateRange: { startDate: d, endDate: d } })),
        cohortsRange: { granularity: 'DAILY', endOffset: MAX_DAY },
      },
      // A property with an iPhone and an Android build: one stream at a time.
      ...(onlyStream ? {} : { dimensionFilter: { filter: { fieldName: 'streamId', stringFilter: { matchType: 'EXACT', value: st.id } } } }),
      limit: 10000,
      keepEmptyRows: true,
    }
    const r = await google<RunReport>(tok, `${DATA_API}/v1beta/properties/${st.property}:runReport`, body)
    const got = new Map<string, Cohort>()
    for (const row of r.rows ?? []) {
      const date = row.dimensionValues?.[0]?.value ?? ''
      const nth = Number(row.dimensionValues?.[1]?.value ?? 'x')
      if (!batch.includes(date) || !Number.isInteger(nth) || nth < 0 || nth > MAX_DAY) continue
      const c = got.get(date) ?? { users: 0, active: [] }
      c.users = Math.max(c.users, Number(row.metricValues?.[1]?.value) || 0)
      c.active[nth] = Number(row.metricValues?.[0]?.value) || 0
      got.set(date, c)
    }
    for (const d of batch) {
      const c = got.get(d)
      // A day still within reach keeps only the days that have happened; the rest stay unknown.
      const lastNth = Math.min(MAX_DAY, Math.round((Date.parse(through) - Date.parse(d)) / 86_400_000))
      const active = Array.from({ length: lastNth + 1 }, (_, n) => c?.active[n] ?? 0)
      have[d] = { users: c?.users ?? 0, active }
      read++
    }
  }
  s.through[key] = through
  log.push(`${st.name}: ${read} install days`)
}

// ── The sync ─────────────────────────────────────────────────────────────────

let inFlight: Promise<void> | null = null
let timer: ReturnType<typeof setInterval> | null = null

export function analyticsConnected(cfg = readConfig()): boolean { return !!(cfg.serviceAccount || cfg.oauth) }

export function syncRetentionNow(): Promise<void> {
  if (!inFlight) inFlight = run().finally(() => { inFlight = null })
  return inFlight
}

async function run(): Promise<void> {
  const cfg = readConfig()
  if (!analyticsConnected(cfg)) return
  const s = readGa()
  const log: string[] = []
  try {
    const tok = await accessToken(cfg)
    const streams = await listStreams(tok)
    writeConfig({ ...readConfig(), streams })
    const joined = streamApps({ ...cfg, streams })
    const perProperty = new Map<string, number>()
    for (const st of streams) perProperty.set(st.property, (perProperty.get(st.property) ?? 0) + 1)
    let failed = 0
    for (const st of streams) {
      if (!joined.has(streamKey(st))) continue
      try {
        await readStream(tok, st, perProperty.get(st.property) === 1, s, log)
      } catch (err) {
        failed++
        log.push(`${st.name} failed: ${err instanceof Error ? err.message : err}`)
      }
    }
    if (streams.length === 0) log.push('the account can see no app streams — give it Viewer on the Firebase property in Google Analytics')
    else if (joined.size === 0) log.push(`${streams.length} app streams, none matched to an App Store app — pick one in Settings`)
    s.lastRun = { at: new Date().toISOString(), ok: failed === 0, detail: log.join(' · ') }
  } catch (err) {
    s.lastRun = { at: new Date().toISOString(), ok: false, detail: err instanceof Error ? err.message : String(err) }
  }
  console.log(`[retention] ${s.lastRun.ok ? '' : 'failed: '}${s.lastRun.detail}`)
  writeGa(s)
  broadcast('app-store', { retention: true })
}

export function startRetentionSync(): void {
  if (timer) return
  setTimeout(() => { void syncRetentionNow() }, FIRST_SYNC_DELAY_MS)
  timer = setInterval(() => { void syncRetentionNow() }, SYNC_EVERY_MS)
}

// ── Connecting ───────────────────────────────────────────────────────────────

/** Save a service account's JSON key, proven by listing what it can see first. */
export async function setServiceAccount(json: string): Promise<number> {
  let k: { client_email?: string; private_key?: string; private_key_id?: string; type?: string }
  try { k = JSON.parse(json) } catch { throw new Error('That is not the JSON key file. Paste the whole file Google downloaded, braces included.') }
  if (!k.client_email || !k.private_key) throw new Error('That JSON has no client_email or private_key. Download a key for the service account (Keys → Add key → JSON).')
  try { crypto.createPrivateKey(k.private_key) } catch { throw new Error('The private key in that JSON could not be read.') }
  const sa: ServiceAccount = { email: k.client_email, privateKey: k.private_key, keyId: k.private_key_id ?? '' }
  token = null
  const tok = await accessToken({ serviceAccount: sa })
  const streams = await listStreams(tok)
  writeConfig({ ...readConfig(), serviceAccount: sa, oauth: undefined, streams, addedAt: new Date().toISOString() })
  void syncRetentionNow()
  return streams.length
}

export function analyticsAuthUrl(redirectUri: string, state: string): string {
  const app = googleApp()
  if (!app) throw new Error('No Google app is registered yet. Add the client ID and secret under AdMob first.')
  const qs = new URLSearchParams({
    client_id: app.clientId, redirect_uri: redirectUri, response_type: 'code',
    scope: ANALYTICS_SCOPE, access_type: 'offline', prompt: 'consent', state,
  })
  return `${AUTH_URL}?${qs}`
}

export async function completeAnalyticsSignIn(code: string, redirectUri: string): Promise<number> {
  const app = googleApp()
  if (!app) throw new Error('No Google app is registered.')
  const j = await tokenRequest({ code, client_id: app.clientId, client_secret: app.clientSecret, redirect_uri: redirectUri, grant_type: 'authorization_code' })
  if (!j.access_token) throw new Error(j.error_description ?? j.error ?? 'Google refused the sign-in')
  if (!j.refresh_token) throw new Error('Google returned no refresh token. Remove this app from your Google account\'s third-party access list and sign in again.')
  const streams = await listStreams(j.access_token)
  writeConfig({ ...readConfig(), oauth: { refreshToken: j.refresh_token, addedAt: new Date().toISOString() }, serviceAccount: undefined, streams, addedAt: new Date().toISOString() })
  token = { value: j.access_token, until: Date.now() + 50 * 60_000 }
  void syncRetentionNow()
  return streams.length
}

export function forgetAnalytics(): void {
  const cfg = readConfig()
  writeConfig({ links: cfg.links })
  token = null
  broadcast('app-store', { retention: true })
}

/** Tie a stream to an app by hand ('' leaves it out, null goes back to the bundle-id match). */
export function setStreamLink(key: string, appId: string | null): void {
  const cfg = readConfig()
  if (!(cfg.streams ?? []).some(st => streamKey(st) === key)) throw new Error('No such app stream.')
  const links = { ...(cfg.links ?? {}) }
  if (appId === null) delete links[key]
  else links[key] = appId
  writeConfig({ ...cfg, links })
  broadcast('app-store', { retention: true })
}

export interface AnalyticsStatus {
  connected: boolean
  how:       'service' | 'signin' | null
  account:   string
  syncing:   boolean
  lastRun:   RunNote | null
  streams:   (GaStream & { key: string; app: string | null; chosen: boolean })[]
}

export function analyticsStatus(): AnalyticsStatus {
  const cfg = readConfig()
  const joined = streamApps(cfg)
  return {
    connected: analyticsConnected(cfg),
    how: cfg.serviceAccount ? 'service' : cfg.oauth ? 'signin' : null,
    account: cfg.serviceAccount?.email ?? '',
    syncing: inFlight !== null,
    lastRun: readGa().lastRun,
    streams: (cfg.streams ?? []).map(st => ({ ...st, key: streamKey(st), app: joined.get(streamKey(st)) ?? null, chosen: cfg.links?.[streamKey(st)] !== undefined })),
  }
}

// ── Retention, as the screen wants it ────────────────────────────────────────

export type RetentionSource = 'firebase' | 'apple'

export interface RetentionPoint {
  day:  number
  /** Share of the players who came back that day, 0–1; null when no install day is old enough yet. */
  rate: number | null
  kept: number
  of:   number
  /** How many install days went into it. */
  cohorts: number
}

export interface RetentionRow { date: string; users: number; days: (number | null)[] }

export interface Retention {
  source:  RetentionSource
  /** "Firebase (Google Analytics)" or "App Store (devices that share analytics)". */
  label:   string
  from:    string
  to:      string
  /** Players (or devices) who started in the stretch. */
  users:   number
  /** Day 0..MAX_DAY: who was still there, over every install day old enough. */
  curve:   RetentionPoint[]
  /** The same at the milestone days, and over the stretch before, for "up from". */
  points:  RetentionPoint[]
  prev:    RetentionPoint[]
  /** One row per install day, newest first, each cell the share active that many days later (MILESTONES). */
  rows:    RetentionRow[]
  /** The sample is small enough that a percentage can swing by luck. */
  thin:    boolean
  note:    string
}

/** Install day → players and who came back, from one source, for a set of apps. */
function cohortsOf(appIds: string[], source: RetentionSource): { byDate: Map<string, Cohort>; through: string } {
  const byDate = new Map<string, Cohort>()
  const add = (date: string, c: Cohort) => {
    const t = byDate.get(date) ?? { users: 0, active: [] }
    t.users += c.users
    c.active.forEach((v, n) => { t.active[n] = (t.active[n] ?? 0) + v })
    byDate.set(date, t)
  }
  if (source === 'firebase') {
    const joined = streamApps()
    const s = readGa()
    let through = ''
    for (const [key, app] of joined) {
      if (!appIds.includes(app)) continue
      for (const [date, c] of Object.entries(s.cohorts[key] ?? {})) add(date, c)
      if (s.through[key] && s.through[key]! > through) through = s.through[key]!
    }
    return { byDate, through }
  }
  // Apple: a day's devices by download date, turned round into install day → day after.
  const stats = readStats()
  let through = ''
  for (const id of appIds) {
    for (const [date, d] of Object.entries(stats.days[id] ?? {})) {
      if (!d.cohort) continue
      if (date > through) through = date
      for (const [dl, n] of Object.entries(d.cohort)) {
        const nth = Math.round((Date.parse(date) - Date.parse(dl)) / 86_400_000)
        if (nth < 0 || nth > MAX_DAY) continue
        const c = byDate.get(dl) ?? { users: 0, active: [] }
        c.active[nth] = (c.active[nth] ?? 0) + n
        byDate.set(dl, c)
      }
    }
  }
  // The players of an install day are the devices that opened it that day; a
  // device that installed and opened it the next day is not counted — Apple's
  // own Retention chart has the same blind spot the other way.
  for (const [date, c] of byDate) {
    c.users = c.active[0] ?? 0
    // Days after `through` have not happened; days before it with no row are a zero (or under Apple's five).
    const last = Math.min(MAX_DAY, Math.round((Date.parse(through) - Date.parse(date)) / 86_400_000))
    c.active = Array.from({ length: Math.max(0, last) + 1 }, (_, n) => c.active[n] ?? 0)
    if (!c.users) byDate.delete(date)
  }
  return { byDate, through }
}

function pointsFor(byDate: Map<string, Cohort>, from: string, to: string, days: readonly number[]): RetentionPoint[] {
  return days.map(day => {
    let kept = 0, of = 0, cohorts = 0
    for (const [date, c] of byDate) {
      if (date < from || date > to || c.active.length <= day || !c.users) continue
      kept += c.active[day] ?? 0
      of += c.users
      cohorts++
    }
    return { day, rate: of > 0 ? Math.min(1, kept / of) : null, kept, of, cohorts }
  })
}

const SOURCE_LABEL: Record<RetentionSource, string> = {
  firebase: 'Firebase (Google Analytics)',
  apple:    'App Store (devices that share analytics)',
}

/** Which sources have anything for these apps, best first. */
export function retentionSources(appIds: string[]): RetentionSource[] {
  const out: RetentionSource[] = []
  for (const src of ['firebase', 'apple'] as const) if (cohortsOf(appIds, src).byDate.size > 0) out.push(src)
  return out
}

/**
 * Retention for one or more apps over the players who started between `from`
 * and `to` (default: the 30 days to the newest finished one), from Firebase
 * when it has them, else from Apple, or from the source asked for. Null when
 * neither has a single install day.
 */
export function retentionFor(appIds: string[], opts: { from?: string; to?: string; days?: number; source?: RetentionSource } = {}): Retention | null {
  const sources = opts.source ? [opts.source] : retentionSources(appIds)
  const source = sources[0]
  if (!source) return null
  const { byDate, through } = cohortsOf(appIds, source)
  if (byDate.size === 0) return null
  const to = opts.to && opts.to <= through ? opts.to : (through || latestDay())
  const span = Math.max(1, Math.min(365, Math.round(opts.days ?? 30)))
  const from = opts.from && opts.from <= to ? opts.from : addDays(to, -(span - 1))
  const len = Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000) + 1
  const prevTo = addDays(from, -1), prevFrom = addDays(prevTo, -(len - 1))
  const all = Array.from({ length: MAX_DAY + 1 }, (_, n) => n)
  const curve = pointsFor(byDate, from, to, all)
  const points = pointsFor(byDate, from, to, MILESTONES)
  const prev = pointsFor(byDate, prevFrom, prevTo, MILESTONES)
  const rows: RetentionRow[] = [...byDate.entries()]
    .filter(([d]) => d >= from && d <= to)
    .sort((a, b) => b[0].localeCompare(a[0]))
    .map(([date, c]) => ({ date, users: c.users, days: MILESTONES.map(n => (c.active.length > n && c.users ? Math.min(1, (c.active[n] ?? 0) / c.users) : null)) }))
  const users = rows.reduce((n, r) => n + r.users, 0)
  const d1 = points[0]!
  const thin = d1.of > 0 && d1.of < 100
  const note = source === 'firebase'
    ? 'Every player, counted by Firebase from their first open. A day after install counts when they opened the game that day.'
    : 'Only devices whose owner shares analytics with developers — often a third or fewer — and Apple leaves out any group under five. Connect Firebase in Settings → App Store for every player.'
  return { source, label: SOURCE_LABEL[source], from, to, users, curve, points, prev, rows, thin, note }
}

/** Day 1 and day 7 for one app's row on the summary, from its best source. */
export function retentionBrief(appId: string): { d1: number | null; d7: number | null; d1Of: number; d7Of: number; source: RetentionSource } | null {
  const r = retentionFor([appId])
  if (!r) return null
  const d1 = r.points.find(p => p.day === 1)!, d7 = r.points.find(p => p.day === 7)!
  return { d1: d1.rate, d7: d7.rate, d1Of: d1.of, d7Of: d7.of, source: r.source }
}

/** The visible App Store apps, for the voice tool's "all my apps". */
export function visibleAppIds(): string[] {
  const hidden = new Set(readPrefs().hidden)
  return Object.keys(readStats().apps).filter(id => !hidden.has(id))
}
