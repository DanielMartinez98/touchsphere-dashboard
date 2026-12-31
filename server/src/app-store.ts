// App Store Connect: how the user's own apps are doing — downloads, what they
// earned, how often they were seen — for Settings → App Store and the assistant.
//
// TWO FEEDS, because Apple keeps them apart. SALES AND TRENDS is the ledger:
// one gzipped TSV per day with a row per (app, product type, country, device),
// carrying units and the proceeds per unit in the payout currency — the numbers
// Apple pays on. ANALYTICS REPORTS is the newer App Analytics export: a
// standing request per app makes Apple write a file a day, and the "App Store
// Discovery and Engagement" report carries impressions and product page views,
// which the ledger cannot know. Both come through the official API with a key
// the user generates once (Users and Access → Integrations → App Store Connect
// API), so nothing here ever signs in with an Apple ID or a password.
//
// THE KEY STAYS ON THE VOLUME. `app-store.json` holds the .p8 with the issuer,
// key and vendor ids at mode 0600 — the mail.ts rule for the Gmail secret — and
// the browser only ever sees the key id. Tokens are ES256 JWTs minted here with
// Node's own crypto (no library) and reused for their 20-minute life.
//
// THE DASHBOARD KEEPS ITS OWN HISTORY. Apple deletes a daily sales report a year
// after it appears, so every day fetched is folded into `app-store-stats.json`
// and never asked for again: the first run backfills BACKFILL_DAYS, later runs
// fill only the gap since the last one. Analytics instances are processed once
// each (`seen`), oldest first, and a later instance restating a date OVERWRITES
// that date's analytics fields — Apple completes a day's counts over about
// three days, and adding would count a day twice.
//
// Nothing is live: a sales day is published the next morning Pacific time and
// impressions run up to three days behind, so this is a daily scoreboard, not
// a ticker. The sync runs hourly, enough to catch each day's file the hour it
// lands, and one run at a time.

import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import zlib from 'zlib'
import axios from 'axios'
import { broadcast } from './routes/system'
import { refreshFx } from './fx'

/** ASC_API exists for tests only. */
const API = (process.env['ASC_API'] ?? '').trim() || 'https://api.appstoreconnect.apple.com'
const TEST_FAST = !!process.env['ASC_API']
const CONFIG_FILE = 'app-store.json'
const STATS_FILE  = 'app-store-stats.json'
/** How far back the first run reads daily sales reports. Apple keeps a year; a card needs a season. */
const BACKFILL_DAYS = 364
/**
 * The shape of the stored days. 2 added the per-country ledger and the
 * analytics sources and territories; a store written before it has its "read"
 * marks cleared once so every day Apple still has is read again into the finer
 * shape. What is already stored stays until the re-read replaces it.
 */
const STATS_VERSION = 2
const SYNC_EVERY_MS = 60 * 60_000
const FIRST_SYNC_DELAY_MS = 20_000
/** Analytics files processed per run — a standing request left for months has one waiting per day. */
const MAX_INSTANCES_PER_RUN = 400
const SEEN_CAP = 20000
/** Apple's reporting day is Pacific time: "yesterday" is yesterday in Cupertino. */
const PT = 'America/Los_Angeles'

function cacheDir(): string {
  const dir = process.env['CACHE_DIR'] ?? '/tmp/touchsphere-cache'
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
  return dir
}

// ── Configuration ────────────────────────────────────────────────────────────

export interface AppStoreConfig {
  issuerId:     string
  keyId:        string
  vendorNumber: string
  /** The .p8 file's contents, PEM. */
  privateKey:   string
}

function str(v: unknown): string { return typeof v === 'string' ? v : '' }

function readStoredConfig(): AppStoreConfig {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(cacheDir(), CONFIG_FILE), 'utf8')) as Partial<AppStoreConfig>
    return { issuerId: str(raw.issuerId), keyId: str(raw.keyId), vendorNumber: str(raw.vendorNumber), privateKey: str(raw.privateKey) }
  } catch {
    return { issuerId: '', keyId: '', vendorNumber: '', privateKey: '' }
  }
}

/**
 * What is saved in Settings, each field falling back to the environment
 * (ASC_ISSUER_ID, ASC_KEY_ID, ASC_VENDOR_NUMBER, ASC_PRIVATE_KEY_FILE or
 * ASC_PRIVATE_KEY) for a box set up without a screen.
 */
export function readConfig(): AppStoreConfig {
  const stored = readStoredConfig()
  const env = (k: string) => (process.env[k] ?? '').trim()
  let key = stored.privateKey
  if (!key) {
    const file = env('ASC_PRIVATE_KEY_FILE')
    if (file) { try { key = fs.readFileSync(file, 'utf8') } catch { key = '' } }
    if (!key) key = normalisePrivateKey(env('ASC_PRIVATE_KEY').replace(/\\n/g, '\n'))
  }
  return {
    issuerId:     stored.issuerId     || env('ASC_ISSUER_ID'),
    keyId:        stored.keyId        || env('ASC_KEY_ID'),
    vendorNumber: stored.vendorNumber || env('ASC_VENDOR_NUMBER'),
    privateKey:   key,
  }
}

function complete(c: AppStoreConfig): boolean {
  return !!(c.issuerId && c.keyId && c.vendorNumber && c.privateKey)
}

export function appStoreConfigured(): boolean { return complete(readConfig()) }

/** Where the configuration in effect comes from, for the tab to say. */
export function configSource(): 'settings' | 'env' | 'none' {
  if (complete(readStoredConfig())) return 'settings'
  return complete(readConfig()) ? 'env' : 'none'
}

function writeConfig(next: AppStoreConfig): void {
  const p = path.join(cacheDir(), CONFIG_FILE)
  const tmp = `${p}.tmp-${process.pid}`
  try {
    // 0600 before anything is in it: the key signs for the whole account.
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { encoding: 'utf8', mode: 0o600 })
    fs.renameSync(tmp, p)
    fs.chmodSync(p, 0o600)
  } catch (err) {
    try { fs.unlinkSync(tmp) } catch { /* nothing */ }
    throw err
  }
}

/**
 * A pasted .p8 as PEM, whichever way it arrived: the file as is, the base64
 * body alone, or the PEM with its line breaks flattened by a text field.
 */
export function normalisePrivateKey(text: string): string {
  const t = text.trim()
  if (!t) return ''
  const body = t.replace(/-----(BEGIN|END) PRIVATE KEY-----/g, '').replace(/\s+/g, '')
  if (!/^[A-Za-z0-9+/=]+$/.test(body)) return t
  const lines = body.match(/.{1,64}/g) ?? []
  return `-----BEGIN PRIVATE KEY-----\n${lines.join('\n')}\n-----END PRIVATE KEY-----\n`
}

/** Throws a sentence when the text is not the kind of key App Store Connect issues (EC P-256, PKCS#8). */
export function checkPrivateKey(pem: string): void {
  let key: crypto.KeyObject
  try {
    key = crypto.createPrivateKey(pem)
  } catch {
    throw new Error('That is not a valid private key. Paste the whole AuthKey_XXXXXXXXXX.p8 file, BEGIN line to END line.')
  }
  const curve = (key.asymmetricKeyDetails as { namedCurve?: string } | undefined)?.namedCurve
  if (key.asymmetricKeyType !== 'ec' || (curve && curve !== 'prime256v1')) {
    throw new Error('That key is not the kind App Store Connect issues (an EC P-256 key). Download the .p8 from Users and Access → Integrations.')
  }
}

// ── Tokens ───────────────────────────────────────────────────────────────────

let cachedToken: { token: string; exp: number; fingerprint: string } | null = null

function b64url(data: Buffer | string): string {
  return Buffer.from(data).toString('base64url')
}

/**
 * A bearer token for the key: an ES256 JWT with the issuer id, minted here and
 * reused until a minute before it expires. Apple caps a token at 20 minutes.
 */
export function bearerToken(cfg: AppStoreConfig): string {
  const now = Math.floor(Date.now() / 1000)
  const fingerprint = `${cfg.issuerId}|${cfg.keyId}|${crypto.createHash('sha256').update(cfg.privateKey).digest('hex')}`
  if (cachedToken && cachedToken.fingerprint === fingerprint && cachedToken.exp - now > 60) return cachedToken.token
  const header  = b64url(JSON.stringify({ alg: 'ES256', kid: cfg.keyId, typ: 'JWT' }))
  const exp     = now + 19 * 60
  const payload = b64url(JSON.stringify({ iss: cfg.issuerId, iat: now, exp, aud: 'appstoreconnect-v1' }))
  // JWT wants the raw r‖s pair, not the DER envelope sign() writes by default.
  const signature = crypto.sign('sha256', Buffer.from(`${header}.${payload}`), { key: cfg.privateKey, dsaEncoding: 'ieee-p1363' })
  const token = `${header}.${payload}.${b64url(signature)}`
  cachedToken = { token, exp, fingerprint }
  return token
}

// ── The API ──────────────────────────────────────────────────────────────────

export interface AscResponse { status: number; type: string; body: Buffer }

export interface Resource { type: string; id: string; attributes?: Record<string, unknown> }
export interface Listing { data?: Resource | Resource[]; links?: { next?: string }; errors?: { status?: string; code?: string; title?: string; detail?: string }[] }

export async function asc(
  cfg: AppStoreConfig, method: 'GET' | 'POST', route: string,
  opts: { params?: Record<string, string>; json?: unknown } = {},
): Promise<AscResponse> {
  const res = await axios.request<ArrayBuffer>({
    method,
    url: route.startsWith('http') ? route : `${API}${route}`,
    params: opts.params,
    data: opts.json,
    headers: {
      Authorization: `Bearer ${bearerToken(cfg)}`,
      ...(opts.json !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    responseType: 'arraybuffer',
    validateStatus: () => true,
    timeout: 60_000,
    maxContentLength: 256 * 1024 * 1024,
  })
  return { status: res.status, type: String(res.headers['content-type'] ?? ''), body: Buffer.from(res.data) }
}

export function jsonOf(r: AscResponse): Listing {
  try { return JSON.parse(r.body.toString('utf8')) as Listing } catch { return {} }
}

/** Apple's error as a sentence: its `detail` when it has one, else the title, else the status. */
export function errorOf(r: AscResponse): string {
  const e = jsonOf(r).errors?.[0]
  const why = e?.detail || e?.title || e?.code
  if (r.status === 401) return `Apple refused the key (401${why ? `: ${why}` : ''}). Check the issuer id, the key id and that the key was not revoked.`
  if (r.status === 403) return `Apple says this key may not read that (403${why ? `: ${why}` : ''}). The key needs the Admin role for reports.`
  return why ? `${why} (HTTP ${r.status})` : `HTTP ${r.status} from App Store Connect`
}

/** Every page of a listing, following `links.next` (an absolute URL) up to a sane number of pages. */
export async function listAll(cfg: AppStoreConfig, route: string, params?: Record<string, string>): Promise<Resource[]> {
  const out: Resource[] = []
  let next: string | undefined = route
  let query = params
  for (let page = 0; next && page < 25; page++) {
    const r = await asc(cfg, 'GET', next, { params: query })
    if (r.status !== 200) throw new Error(`${route}: ${errorOf(r)}`)
    const j = jsonOf(r)
    if (Array.isArray(j.data)) out.push(...j.data)
    next = j.links?.next
    query = undefined
  }
  return out
}

const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, TEST_FAST ? 0 : ms))

// ── Apps ─────────────────────────────────────────────────────────────────────

export interface AppInfo { id: string; name: string; sku: string; bundleId: string }

export async function listApps(cfg: AppStoreConfig): Promise<AppInfo[]> {
  const rows = await listAll(cfg, '/v1/apps', { 'fields[apps]': 'name,bundleId,sku', limit: '200' })
  return rows.map(r => ({
    id: r.id, name: str(r.attributes?.['name']), sku: str(r.attributes?.['sku']), bundleId: str(r.attributes?.['bundleId']),
  }))
}

// ── Report files ─────────────────────────────────────────────────────────────

/** Sales reports arrive gzipped; analytics segments usually do too. Either way, text. */
function inflate(buf: Buffer): string {
  if (buf.length > 2 && buf[0] === 0x1f && buf[1] === 0x8b) return zlib.gunzipSync(buf).toString('utf8')
  return buf.toString('utf8')
}

function splitLine(line: string, sep: string): string[] {
  if (sep === '\t' || !line.includes('"')) return line.split(sep)
  // A quoted CSV field can hold the separator and doubled quotes.
  const out: string[] = []
  let cur = ''
  let quoted = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++ } else quoted = false
      } else cur += ch
    } else if (ch === '"') quoted = true
    else if (ch === sep) { out.push(cur); cur = '' }
    else cur += ch
  }
  out.push(cur)
  return out
}

/**
 * A report file as rows keyed by their lower-cased column name. Tab-separated
 * (the sales ledger) or comma-separated (some analytics files) by the header.
 */
export function parseTable(text: string): Record<string, string>[] {
  const lines = text.split(/\r?\n/).filter(l => l.length > 0)
  if (lines.length < 2) return []
  const sep = lines[0]!.includes('\t') ? '\t' : ','
  const header = splitLine(lines[0]!, sep).map(h => h.trim().toLowerCase())
  const rows: Record<string, string>[] = []
  for (const line of lines.slice(1)) {
    const cells = splitLine(line, sep)
    // Apple's older ledgers ended with a "Total_Rows" line; anything short of the header is not a row.
    if (cells.length < header.length - 1) continue
    const row: Record<string, string> = {}
    header.forEach((h, i) => { row[h] = (cells[i] ?? '').trim() })
    rows.push(row)
  }
  return rows
}

function num(s: string | undefined): number {
  const n = parseFloat((s ?? '').replace(/,/g, ''))
  return Number.isFinite(n) ? n : 0
}

const round2 = (n: number) => Math.round(n * 100) / 100

/** A ledger row's date, as YYYY-MM-DD, whichever way the file wrote it. */
function isoDate(s: string): string | null {
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(s)          // MM/DD/YYYY, the ledger's Begin Date
  if (m) return `${m[3]}-${m[1]}-${m[2]}`
  const d = new Date(s)
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10)
}

// ── Sales and Trends ─────────────────────────────────────────────────────────

/**
 * What a product type identifier means. The digit is the transaction (1 a
 * first download or purchase, 3 a redownload, 7 an update), the suffix the
 * platform (F universal, T iPad, none iPhone, a leading F the Mac), and IA…
 * is an in-app purchase or subscription. Anything else is left uncounted
 * rather than guessed.
 */
export function transactionKind(productType: string): 'download' | 'redownload' | 'update' | 'iap' | 'other' {
  const t = productType.trim().toUpperCase()
  if (t.startsWith('IA')) return 'iap'
  const core = t.replace(/^F/, '')
  const m = /^([137])(F|T|E|EP|EU|-B)?$/.exec(core)
  if (!m) return 'other'
  return m[1] === '1' ? 'download' : m[1] === '3' ? 'redownload' : 'update'
}

type SalesDay = { kind: 'rows'; rows: Record<string, string>[] } | { kind: 'none' } | { kind: 'not-yet' }

async function fetchSalesDay(cfg: AppStoreConfig, date: string): Promise<SalesDay> {
  const r = await asc(cfg, 'GET', '/v1/salesReports', { params: {
    'filter[frequency]':     'DAILY',
    'filter[reportType]':    'SALES',
    'filter[reportSubType]': 'SUMMARY',
    'filter[vendorNumber]':  cfg.vendorNumber,
    'filter[reportDate]':    date,
  } })
  if (r.status === 200) return { kind: 'rows', rows: parseTable(inflate(r.body)) }
  const why = errorOf(r)
  // A day with nothing sold is a 404 with a sentence, not an empty file.
  if (/no sales/i.test(why)) return { kind: 'none' }
  if (/not available|not yet|not ready/i.test(why)) return { kind: 'not-yet' }
  throw new Error(`Sales report for ${date}: ${why}`)
}

// ── The store ────────────────────────────────────────────────────────────────

export interface DayStats {
  /** First-time downloads and purchases of the app itself (product type 1…). */
  downloads:   number
  redownloads: number
  updates:     number
  /** In-app purchase and subscription units. */
  iap:         number
  /** Units refunded (positive number). */
  refunds:     number
  /** What the day earned, by payout currency: units × proceeds per unit, refunds subtracted. */
  proceeds:    Record<string, number>
  /** First-time downloads by App Store country. */
  countries:   Record<string, number>
  /** The whole ledger by App Store country, so a report can be narrowed to one. Absent on a day read before version 2. */
  byCountry?:  Record<string, CountryDay>
  // From App Analytics, absent until the first report file lands.
  impressions?: number
  pageViews?:   number
  taps?:        number
  sessions?:    number
  activeDevices?: number
  crashes?:     number
  /** Impressions, product page views and taps by where the app was seen (search, browse, a web referrer…). */
  sources?:     Record<string, SeenCounts>
  /** The same by territory, as Apple's file names it (a country code). */
  territories?: Record<string, SeenCounts>
  /** Crashes by app version ("App Crashes"). */
  crashVersions?: Record<string, number>
  /**
   * Installs and deletions on devices whose owner shares analytics with
   * developers ("App Store Installations and Deletions"). A sample of the
   * devices, so the two are only comparable with each other, never with the
   * ledger's downloads.
   */
  installs?:   number
  deletions?:  number
  /** Installs by app version from the same file: the first day a version shows up is the day it went out. */
  installVersions?: Record<string, number>
  /** First-time downloads by where they came from ("App Store Downloads"): search, browse, another app, the web. */
  dlSources?:  Record<string, number>
  /**
   * The devices that opened the app this day, by the day it was downloaded
   * onto them ("App Sessions", its App Download Date column, which Apple fills
   * for downloads in the 30 days before). This day's entry under its own date
   * is that day's new players; the same date's entry N days later is how many
   * of them came back. retention.ts reads the curve out of it.
   */
  cohort?:     Record<string, number>
}

/** One country's share of a day's ledger. Short keys: there is one of these per app, day and country. */
export interface CountryDay { d: number; r: number; u: number; i: number; f: number; p: Record<string, number> }
export interface SeenCounts { im: number; pv: number; tp: number }

export interface Stats {
  version:   number
  apps:      Record<string, AppInfo>
  /** appId → date → that day. A date absent under a fetched day is a day with nothing to report. */
  days:      Record<string, Record<string, DayStats>>
  /** date → 'ok' (a file was read) | 'none' (Apple said there were no sales). Never asked again. */
  salesDays: Record<string, 'ok' | 'none'>
  /** Per app: the analytics report requests this dashboard is reading, and when it asked for the history snapshot. */
  requests:  Record<string, { ongoing?: string; snapshot?: string; snapshotAt?: string }>
  /** Analytics instance ids already folded in. */
  seen:      string[]
  /** The header row last seen per report, so a column Apple renamed can be found in the log. */
  headers:   Record<string, string[]>
  lastRun:   { at: string; ok: boolean; detail: string; ms: number } | null
}

function blankStats(): Stats {
  return { version: STATS_VERSION, apps: {}, days: {}, salesDays: {}, requests: {}, seen: [], headers: {}, lastRun: null }
}

function blankDay(): DayStats {
  return { downloads: 0, redownloads: 0, updates: 0, iap: 0, refunds: 0, proceeds: {}, countries: {} }
}

function statsPath(): string { return path.join(cacheDir(), STATS_FILE) }

// The file is parsed once and kept: this process is its only writer, and a
// year of days by country is too much to re-parse on every report request.
let statsCache: { dir: string; stats: Stats } | null = null

export function readStats(): Stats {
  if (statsCache && statsCache.dir === cacheDir()) return statsCache.stats
  const stats = loadStats()
  statsCache = { dir: cacheDir(), stats }
  return stats
}

function loadStats(): Stats {
  try {
    const raw = JSON.parse(fs.readFileSync(statsPath(), 'utf8')) as Partial<Stats>
    const s = blankStats()
    if (raw.apps && typeof raw.apps === 'object') s.apps = raw.apps
    if (raw.days && typeof raw.days === 'object') s.days = raw.days
    if (raw.salesDays && typeof raw.salesDays === 'object') s.salesDays = raw.salesDays
    if (raw.requests && typeof raw.requests === 'object') s.requests = raw.requests
    if (Array.isArray(raw.seen)) s.seen = raw.seen.filter((x): x is string => typeof x === 'string')
    if (raw.headers && typeof raw.headers === 'object') s.headers = raw.headers
    if (raw.lastRun && typeof raw.lastRun === 'object') s.lastRun = raw.lastRun
    if ((raw.version ?? 1) < STATS_VERSION) {
      // Read every day again into the finer shape; the totals already here stay until then.
      s.salesDays = {}
      s.seen = []
      console.log('[app-store] stored days predate the per-country shape; they will be read again')
    }
    return s
  } catch {
    return blankStats()
  }
}

function writeStats(s: Stats): void {
  statsCache = { dir: cacheDir(), stats: s }
  const p = statsPath()
  const tmp = `${p}.tmp-${process.pid}`
  try {
    fs.writeFileSync(tmp, JSON.stringify(s), 'utf8')
    fs.renameSync(tmp, p)
  } catch (err) {
    try { fs.unlinkSync(tmp) } catch { /* nothing */ }
    console.error('[app-store] failed to save stats:', err)
  }
}

function dayOf(s: Stats, appId: string, date: string): DayStats {
  const byApp = s.days[appId] ?? (s.days[appId] = {})
  return byApp[date] ?? (byApp[date] = blankDay())
}

/**
 * Fold one day's ledger in. In-app purchase rows name the app by its SKU in
 * `Parent Identifier`, not by Apple id, so the apps list is the join. The sales
 * fields are REPLACED for every app the file names, never added to — a day is
 * read once, but a re-read must not double it.
 */
export function applySales(s: Stats, date: string, rows: Record<string, string>[], skuToApp: Record<string, string>): void {
  const touched = new Map<string, DayStats>()
  for (const row of rows) {
    const own = row['apple identifier'] ?? ''
    const parentSku = row['parent identifier'] ?? ''
    const appId = (parentSku && skuToApp[parentSku]) || skuToApp[row['sku'] ?? ''] || own
    if (!appId) continue
    let d = touched.get(appId)
    if (!d) { d = blankDay(); touched.set(appId, d) }
    const units = num(row['units'])
    const perUnit = num(row['developer proceeds'])
    const currency = (row['currency of proceeds'] || 'USD').toUpperCase()
    const kind = transactionKind(row['product type identifier'] ?? '')
    const cc = (row['country code'] ?? '').toUpperCase() || '??'
    const by = d.byCountry ?? (d.byCountry = {})
    const c = by[cc] ?? (by[cc] = { d: 0, r: 0, u: 0, i: 0, f: 0, p: {} })
    if (units < 0) { d.refunds += -units; c.f += -units }
    else if (kind === 'download') {
      d.downloads += units; c.d += units
      if (cc !== '??') d.countries[cc] = (d.countries[cc] ?? 0) + units
    } else if (kind === 'redownload') { d.redownloads += units; c.r += units }
    else if (kind === 'update') { d.updates += units; c.u += units }
    else if (kind === 'iap') { d.iap += units; c.i += units }
    const money = units * perUnit
    if (money) {
      d.proceeds[currency] = round2((d.proceeds[currency] ?? 0) + money)
      c.p[currency] = round2((c.p[currency] ?? 0) + money)
    }
    // An app the apps list does not have (removed, or sold under another team) still gets a name.
    if (!s.apps[appId] && !parentSku) s.apps[appId] = { id: appId, name: row['title'] || appId, sku: row['sku'] ?? '', bundleId: '' }
  }
  for (const [appId, d] of touched) {
    const stored = dayOf(s, appId, date)
    stored.downloads = d.downloads; stored.redownloads = d.redownloads; stored.updates = d.updates
    stored.iap = d.iap; stored.refunds = d.refunds; stored.proceeds = d.proceeds; stored.countries = d.countries
    stored.byCountry = d.byCountry ?? {}
  }
}

// ── App Analytics ────────────────────────────────────────────────────────────

interface ReportSpec {
  name:   string
  /**
   * Raised when `apply` learns to keep more from the same file, so the files
   * already folded in are read once more. Absent = the first reading.
   */
  rev?:   number
  /** The DayStats fields this report owns; a new file for a date replaces exactly these. */
  fields: (keyof DayStats)[]
  apply:  (d: DayStats, row: Record<string, string>) => void
}

const REPORTS: ReportSpec[] = [
  {
    // Impressions are the app seen in a list (search, charts, a tab); a page
    // view is its product page opened; a tap is either acted on.
    name: 'App Store Discovery and Engagement',
    fields: ['impressions', 'pageViews', 'taps', 'sources', 'territories'],
    apply: (d, row) => {
      const event = (row['event'] ?? '').toLowerCase()
      const n = num(row['counts'])
      const which: keyof SeenCounts | null =
        event === 'impression' ? 'im'
        : event === 'page view' ? (/product/i.test(row['page type'] ?? '') ? 'pv' : null)
        : event === 'tap' ? 'tp' : null
      if (!which) return
      if (which === 'im') d.impressions = (d.impressions ?? 0) + n
      else if (which === 'pv') d.pageViews = (d.pageViews ?? 0) + n
      else d.taps = (d.taps ?? 0) + n
      const bump = (into: Record<string, SeenCounts>, key: string) => {
        const c = into[key] ?? (into[key] = { im: 0, pv: 0, tp: 0 })
        c[which] += n
      }
      bump(d.sources ?? (d.sources = {}), row['source type'] || 'Unknown')
      const territory = (row['territory'] ?? '').toUpperCase()
      if (territory) bump(d.territories ?? (d.territories = {}), territory)
    },
  },
  {
    name: 'App Sessions',
    // 3: the App Download Date column is kept as well, for retention.
    rev: 3,
    fields: ['sessions', 'activeDevices', 'cohort'],
    apply: (d, row) => {
      if ('sessions' in row) d.sessions = (d.sessions ?? 0) + num(row['sessions'])
      if (!('unique devices' in row)) return
      const n = num(row['unique devices'])
      d.activeDevices = (d.activeDevices ?? 0) + n
      const dl = isoDate(row['app download date'] ?? '')
      const date = isoDate(row['date'] ?? '')
      // A device on the same day under two rows (it updated mid-day) is counted twice; rare enough to accept.
      if (n && dl && (!date || dl <= date)) {
        const by = d.cohort ?? (d.cohort = {})
        by[dl] = (by[dl] ?? 0) + n
      }
    },
  },
  {
    name: 'App Crashes',
    rev: 2,
    fields: ['crashes', 'crashVersions'],
    apply: (d, row) => {
      if (!('crashes' in row)) return
      const n = num(row['crashes'])
      d.crashes = (d.crashes ?? 0) + n
      const v = (row['app version'] ?? '').trim()
      if (v && n) { const by = d.crashVersions ?? (d.crashVersions = {}); by[v] = (by[v] ?? 0) + n }
    },
  },
  {
    // Counted on devices that share analytics only (Apple withholds a row under five users).
    name: 'App Store Installations and Deletions',
    fields: ['installs', 'deletions', 'installVersions'],
    apply: (d, row) => {
      const event = (row['event'] ?? '').toLowerCase()
      const n = num(row['counts'])
      if (event === 'delete') { d.deletions = (d.deletions ?? 0) + n; return }
      if (event !== 'install') return
      d.installs = (d.installs ?? 0) + n
      const v = (row['app version'] ?? '').trim()
      if (v && n) { const by = d.installVersions ?? (d.installVersions = {}); by[v] = (by[v] ?? 0) + n }
    },
  },
  {
    name: 'App Store Downloads',
    fields: ['dlSources'],
    apply: (d, row) => {
      if (!/^first/i.test(row['download type'] ?? '')) return
      const n = num(row['counts'])
      if (!n) return
      const by = d.dlSources ?? (d.dlSources = {})
      const key = row['source type'] || 'Unavailable'
      by[key] = (by[key] ?? 0) + n
    },
  },
]

/** The mark kept for a file once it is folded in: its id, and the reading it was folded in with. */
function seenKey(spec: ReportSpec, id: string): string { return spec.rev ? `${id}#${spec.rev}` : id }

/** The Standard variant of a report — the Detailed one carries the same counts split finer. */
function wantedName(name: string, base: string): boolean {
  return name === base || name === `${base} Standard`
}

async function createRequest(cfg: AppStoreConfig, appId: string, accessType: 'ONGOING' | 'ONE_TIME_SNAPSHOT'): Promise<Resource> {
  const r = await asc(cfg, 'POST', '/v1/analyticsReportRequests', { json: {
    data: {
      type: 'analyticsReportRequests',
      attributes: { accessType },
      relationships: { app: { data: { type: 'apps', id: appId } } },
    },
  } })
  if (r.status !== 201 && r.status !== 200) throw new Error(`Could not ask Apple for ${accessType} analytics: ${errorOf(r)}`)
  const data = jsonOf(r).data
  if (!data || Array.isArray(data)) throw new Error('Apple answered the analytics request without a resource')
  return data
}

async function download(url: string): Promise<Buffer> {
  // A segment URL is pre-signed: no bearer token, and sending ours elsewhere would be wrong.
  const res = await axios.get<ArrayBuffer>(url, { responseType: 'arraybuffer', timeout: 120_000, maxContentLength: 512 * 1024 * 1024 })
  return Buffer.from(res.data)
}

function markSeen(s: Stats, id: string): void {
  s.seen.push(id)
  if (s.seen.length > SEEN_CAP) s.seen.splice(0, s.seen.length - SEEN_CAP)
}

/**
 * One app's analytics: make sure Apple is writing daily files for it (an
 * ONGOING request, re-made if Apple stopped it for inactivity, plus one
 * ONE_TIME_SNAPSHOT for the history), then fold in every daily instance of
 * the reports this dashboard reads that it has not folded in yet.
 */
async function syncAnalytics(cfg: AppStoreConfig, s: Stats, app: AppInfo, budget: { left: number }, log: string[]): Promise<void> {
  const attr = (r: Resource, k: string) => r.attributes?.[k]
  const requests = await listAll(cfg, `/v1/apps/${app.id}/analyticsReportRequests`, { limit: '200' })
  const mine = s.requests[app.id] ?? (s.requests[app.id] = {})

  let ongoing = requests.find(r => attr(r, 'accessType') === 'ONGOING' && attr(r, 'stoppedDueToInactivity') !== true)
  if (!ongoing) {
    ongoing = await createRequest(cfg, app.id, 'ONGOING')
    log.push(`asked Apple to start daily analytics for ${app.name}`)
  }
  mine.ongoing = ongoing.id

  let snapshot = requests.find(r => attr(r, 'accessType') === 'ONE_TIME_SNAPSHOT')
  if (!snapshot && !mine.snapshotAt) {
    mine.snapshotAt = new Date().toISOString()
    try {
      snapshot = await createRequest(cfg, app.id, 'ONE_TIME_SNAPSHOT')
      log.push(`asked Apple for the analytics history of ${app.name}`)
    } catch (err) {
      // The history is a nicety; the daily files are the feature. Asked once, not every hour.
      console.warn(`[app-store] history snapshot for ${app.name}: ${err instanceof Error ? err.message : err}`)
    }
  }
  if (snapshot) mine.snapshot = snapshot.id

  const seen = new Set(s.seen)
  for (const req of [snapshot, ongoing]) {
    if (!req) continue
    const reports = await listAll(cfg, `/v1/analyticsReportRequests/${req.id}/reports`, { limit: '200' })
    for (const spec of REPORTS) {
      const report = reports.find(r => wantedName(str(attr(r, 'name')), spec.name))
      if (!report) continue
      const instances = await listAll(cfg, `/v1/analyticsReports/${report.id}/instances`, { 'filter[granularity]': 'DAILY', limit: '200' })
      const fresh = instances
        .filter(i => !seen.has(seenKey(spec, i.id)))
        .sort((a, b) => str(attr(a, 'processingDate')).localeCompare(str(attr(b, 'processingDate'))))
      for (const inst of fresh) {
        if (budget.left <= 0) return
        budget.left--
        const segments = await listAll(cfg, `/v1/analyticsReportInstances/${inst.id}/segments`, { limit: '200' })
        const partial = new Map<string, DayStats>()
        for (const seg of segments) {
          const url = str(attr(seg, 'url'))
          if (!url) continue
          const rows = parseTable(inflate(await download(url)))
          if (rows[0]) s.headers[spec.name] = Object.keys(rows[0])
          for (const row of rows) {
            const date = isoDate(row['date'] ?? '')
            if (!date) continue
            const appId = row['app apple identifier'] || app.id
            const key = `${appId}|${date}`
            let d = partial.get(key)
            if (!d) { d = blankDay(); partial.set(key, d) }
            spec.apply(d, row)
          }
        }
        for (const [key, d] of partial) {
          const [appId, date] = key.split('|') as [string, string]
          const stored = dayOf(s, appId, date)
          for (const f of spec.fields) {
            const v = d[f]
            if (v !== undefined) (stored as unknown as Record<string, unknown>)[f] = v
          }
        }
        markSeen(s, seenKey(spec, inst.id))
        seen.add(seenKey(spec, inst.id))
        await pause(100)
      }
    }
  }
}

// ── The sync ─────────────────────────────────────────────────────────────────

/** YYYY-MM-DD in Pacific time, `daysAgo` days back. */
function ptDate(daysAgo: number): string {
  const d = new Date(Date.now() - daysAgo * 86_400_000)
  return new Intl.DateTimeFormat('en-CA', { timeZone: PT, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d)
}

function ptHour(): number {
  return Number(new Intl.DateTimeFormat('en-US', { timeZone: PT, hour: 'numeric', hour12: false }).format(new Date()))
}

/**
 * Work that rides the same hourly run with the same key (the store-page side:
 * reviews, versions, stars). Registered rather than imported, because that
 * module reads this one.
 */
type After = (cfg: AppStoreConfig, apps: AppInfo[]) => Promise<string>
const afterHooks: After[] = []
export function afterSync(fn: After): void { afterHooks.push(fn) }

let inFlight: Promise<void> | null = null
let nextRunAt: string | null = null
let timer: ReturnType<typeof setInterval> | null = null

/** Run a sync now, or join the one already running. */
export function syncNow(): Promise<void> {
  if (!inFlight) inFlight = run().finally(() => { inFlight = null })
  return inFlight
}

export function syncing(): boolean { return inFlight !== null }

async function run(): Promise<void> {
  const cfg = readConfig()
  if (!complete(cfg)) return
  const s = readStats()
  const started = Date.now()
  const log: string[] = []
  await refreshFx()
  try {
    const apps = await listApps(cfg)
    for (const a of apps) s.apps[a.id] = a
    const skuToApp: Record<string, string> = {}
    for (const a of Object.values(s.apps)) if (a.sku) skuToApp[a.sku] = a.id

    // The ledger: every day in the window this dashboard has not read yet, newest first.
    let read = 0, empty = 0, failedInARow = 0
    for (let n = 1; n <= BACKFILL_DAYS; n++) {
      const date = ptDate(n)
      if (s.salesDays[date]) continue
      let day: SalesDay
      try {
        day = await fetchSalesDay(cfg, date)
        failedInARow = 0
      } catch (err) {
        // The recent days are the feature: a failure there fails the run. Deeper
        // in the history it is skipped until the next run, and three in a row
        // (a rate limit, an outage) ends the backfill for this hour.
        if (n <= 30) throw err
        if (++failedInARow >= 3) { log.push(`history paused at ${date}: ${err instanceof Error ? err.message : err}`); break }
        continue
      }
      if (day.kind === 'not-yet') continue
      if (day.kind === 'none') {
        // Yesterday's file lands by about 8 am Pacific; "no sales" before then may just mean "no file yet".
        if (n === 1 && ptHour() < 9) continue
        s.salesDays[date] = 'none'
        empty++
        continue
      }
      applySales(s, date, day.rows, skuToApp)
      s.salesDays[date] = 'ok'
      read++
      await pause(150)
    }

    // One app's analytics failing (an app not released yet has none to give)
    // must not cost the others theirs; a hidden app is not asked about at all.
    const hidden = new Set(readPrefs().hidden)
    const budget = { left: MAX_INSTANCES_PER_RUN }
    for (const a of apps) {
      if (hidden.has(a.id)) continue
      try {
        await syncAnalytics(cfg, s, a, budget, log)
      } catch (err) {
        log.push(`analytics for ${a.name} failed: ${err instanceof Error ? err.message : err}`)
      }
      if (budget.left <= 0) { log.push('more analytics files wait for the next run'); break }
    }
    for (const hook of afterHooks) {
      try { const said = await hook(cfg, apps); if (said) log.push(said) }
      catch (err) { log.push(`store pages failed: ${err instanceof Error ? err.message : err}`) }
    }
    const files = MAX_INSTANCES_PER_RUN - budget.left
    const detail = [`${apps.length} app${apps.length === 1 ? '' : 's'}`, `${read} sales day${read === 1 ? '' : 's'} read`, `${empty} with nothing sold`, `${files} analytics file${files === 1 ? '' : 's'}`, ...log].join(' · ')
    s.lastRun = { at: new Date().toISOString(), ok: true, detail, ms: Date.now() - started }
    console.log(`[app-store] synced: ${detail}`)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    s.lastRun = { at: new Date().toISOString(), ok: false, detail: msg, ms: Date.now() - started }
    console.warn(`[app-store] sync failed: ${msg}`)
  }
  writeStats(s)
  broadcast('app-store', { at: s.lastRun?.at ?? null, ok: s.lastRun?.ok ?? false })
}

/** Hourly, starting shortly after boot. A no-op each time until the key is configured. */
export function startAppStoreSync(): void {
  if (timer) return
  const arm = () => { nextRunAt = new Date(Date.now() + SYNC_EVERY_MS).toISOString() }
  setTimeout(() => { void syncNow(); arm() }, FIRST_SYNC_DELAY_MS)
  nextRunAt = new Date(Date.now() + FIRST_SYNC_DELAY_MS).toISOString()
  timer = setInterval(() => { void syncNow(); arm() }, SYNC_EVERY_MS)
}

// ── Settings ─────────────────────────────────────────────────────────────────

/**
 * Save the key after proving it: the PEM must parse as the right kind of key
 * and Apple must accept a token from it, so a typo in the issuer id is caught
 * at the paste and not at three in the morning. `privateKey` may be omitted to
 * keep the one already saved.
 */
export async function setAppStoreConfig(input: { issuerId: string; keyId: string; vendorNumber: string; privateKey?: string }): Promise<void> {
  const stored = readStoredConfig()
  const next: AppStoreConfig = {
    issuerId:     input.issuerId.trim(),
    keyId:        input.keyId.trim().toUpperCase(),
    vendorNumber: input.vendorNumber.trim(),
    privateKey:   input.privateKey?.trim() ? normalisePrivateKey(input.privateKey) : stored.privateKey,
  }
  if (!next.issuerId) throw new Error('The issuer id is missing — it is at the top of the API keys page.')
  if (!/^[A-Z0-9]{6,20}$/.test(next.keyId)) throw new Error('The key id is the 10-character code beside the key on the API keys page.')
  if (!/^\d{5,12}$/.test(next.vendorNumber)) throw new Error('The vendor number is the number at the top of Payments and Financial Reports.')
  if (!next.privateKey) throw new Error('The .p8 key file is missing.')
  checkPrivateKey(next.privateKey)
  cachedToken = null
  try {
    await listApps(next)
    // The apps list proves the key; only a sales report proves the vendor
    // number, and a wrong one would otherwise fail every sync from now on.
    await fetchSalesDay(next, ptDate(2))
  } catch (err) {
    cachedToken = null
    throw new Error(err instanceof Error ? err.message.replace(/^\/v1\/apps: /, '') : String(err))
  }
  writeConfig(next)
  console.log(`[app-store] key ${next.keyId} saved`)
  void syncNow()
}

export function clearAppStoreConfig(): void {
  try { fs.unlinkSync(path.join(cacheDir(), CONFIG_FILE)) } catch { /* nothing */ }
  cachedToken = null
  console.log('[app-store] key forgotten')
}

// ── Preferences ──────────────────────────────────────────────────────────────

/**
 * What the user decided about the list: which apps are left out of it (an app
 * not released yet, a test build) and which currency the money is shown in.
 * Its own file, so forgetting the key or re-reading the history never loses it.
 */
export interface AppPrefs {
  hidden: string[]
  currency: string
  /** Ad apps the user combined into another app: `ad:<network>:<id>` → the app it belongs to. */
  links: Record<string, string>
  /** What the user hopes the apps earn in a month, in the display currency. null = no goal set. */
  goal: number | null
  /**
   * What running the apps costs in a month besides advertising (the developer
   * programme, servers, tools), in the display currency. The forecast takes it
   * off what is left. null = not entered.
   */
  costs: number | null
  /**
   * The user's own assumptions for the forecast, beside the ones read from the
   * figures: '' for all apps together, else an app id. A field left out (or
   * null) keeps the measured value.
   */
  forecast: Record<string, ForecastOverrides>
}

/** What the user expects instead of what the figures say. Percentages are plain numbers (12 = 12%). */
export interface ForecastOverrides {
  /** Earnings a day to start from (display currency). */
  earnDay?:      number | null
  /** Earnings growth a month, in %, held for the whole year (not damped). */
  growth?:       number | null
  dlDay?:        number | null
  dlGrowth?:     number | null
  /** Ad spend a day from now on. */
  spendDay?:     number | null
  /** Running costs a month, in place of the saved ones. */
  costs?:        number | null
  /** Share of players back on day 1, 7 and 30, in %. */
  d1?:           number | null
  d7?:           number | null
  d30?:          number | null
  /** What a player earns for each day they play. */
  perPlayerDay?: number | null
  /** What an install costs on ads. */
  cpi?:          number | null
}

export const OVERRIDE_KEYS = ['earnDay', 'growth', 'dlDay', 'dlGrowth', 'spendDay', 'costs', 'd1', 'd7', 'd30', 'perPlayerDay', 'cpi'] as const

/** Keep only finite numbers inside sane bounds; an empty set is no override. */
export function cleanOverrides(raw: unknown): ForecastOverrides | null {
  if (!raw || typeof raw !== 'object') return null
  const out: ForecastOverrides = {}
  for (const k of OVERRIDE_KEYS) {
    const v = (raw as Record<string, unknown>)[k]
    if (typeof v !== 'number' || !Number.isFinite(v)) continue
    const growthLike = k === 'growth' || k === 'dlGrowth'
    const pctLike = k === 'd1' || k === 'd7' || k === 'd30'
    if (growthLike ? v < -95 || v > 500 : pctLike ? v < 0 || v > 100 : v < 0 || v > 1e9) continue
    out[k] = Math.round(v * 10000) / 10000
  }
  return Object.keys(out).length ? out : null
}

const PREFS_FILE = 'app-store-prefs.json'

export function readPrefs(): AppPrefs {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(cacheDir(), PREFS_FILE), 'utf8')) as Partial<AppPrefs>
    return {
      hidden: Array.isArray(raw.hidden) ? raw.hidden.filter((x): x is string => typeof x === 'string').slice(0, 500) : [],
      currency: typeof raw.currency === 'string' && /^[A-Z]{3}$/.test(raw.currency) ? raw.currency : 'USD',
      links: raw.links && typeof raw.links === 'object'
        ? Object.fromEntries(Object.entries(raw.links).filter(([k, v]) => k.startsWith('ad:') && typeof v === 'string' && v && v !== k).slice(0, 500))
        : {},
      goal: typeof raw.goal === 'number' && Number.isFinite(raw.goal) && raw.goal > 0 ? Math.min(raw.goal, 1e9) : null,
      costs: typeof raw.costs === 'number' && Number.isFinite(raw.costs) && raw.costs >= 0 ? Math.min(raw.costs, 1e9) : null,
      forecast: raw.forecast && typeof raw.forecast === 'object'
        ? Object.fromEntries(Object.entries(raw.forecast).slice(0, 200)
          .map(([k, v]) => [k, cleanOverrides(v)] as const).filter((e): e is [string, ForecastOverrides] => e[1] !== null))
        : {},
    }
  } catch {
    return { hidden: [], currency: 'USD', links: {}, goal: null, costs: null, forecast: {} }
  }
}

function writePrefs(p: AppPrefs): void {
  const file = path.join(cacheDir(), PREFS_FILE)
  const tmp = `${file}.tmp-${process.pid}`
  fs.writeFileSync(tmp, JSON.stringify(p, null, 2), 'utf8')
  fs.renameSync(tmp, file)
}

/** Leave an app out of the list, the totals and the assistant's answers — or put it back. */
export function setAppHidden(id: string, hidden: boolean): void {
  const p = readPrefs()
  const set = new Set(p.hidden)
  if (hidden) set.add(id); else set.delete(id)
  writePrefs({ ...p, hidden: [...set] })
  broadcast('app-store', { prefs: true })
}

/**
 * Count an ad network's app as part of another app (its App Store twin under a
 * different name), or stand it on its own again with `null`. Only an ad app can
 * be moved: an App Store app is the thing the others are joined to.
 */
export function setAppLink(id: string, target: string | null): void {
  if (!id.startsWith('ad:')) throw new Error('Only an app that comes from an ad network can be combined into another.')
  const p = readPrefs()
  const links = { ...p.links }
  if (target && target !== id) {
    // Never a loop: following the target must not lead back here.
    for (let at: string | undefined = target, i = 0; at && i < 8; at = links[at], i++) {
      if (at === id) throw new Error('Those two are already combined the other way round.')
    }
    links[id] = target
  } else {
    delete links[id]
  }
  writePrefs({ ...p, links })
  broadcast('app-store', { prefs: true })
}

export function setDisplayCurrency(currency: string): void {
  const c = currency.trim().toUpperCase()
  if (!/^[A-Z]{3}$/.test(c)) throw new Error('A currency is three letters, like USD or EUR.')
  writePrefs({ ...readPrefs(), currency: c })
  broadcast('app-store', { prefs: true })
}

/** The monthly goal the summary's pace line is measured against; null (or 0) takes it away. */
export function setMonthlyGoal(amount: number | null): void {
  if (amount !== null && (!Number.isFinite(amount) || amount < 0)) throw new Error('A goal is an amount of money, like 500.')
  writePrefs({ ...readPrefs(), goal: amount && amount > 0 ? Math.min(Math.round(amount * 100) / 100, 1e9) : null })
  broadcast('app-store', { prefs: true })
}

/** The monthly running costs the forecast takes off; null takes them away (0 is a real answer: "none"). */
export function setMonthlyCosts(amount: number | null): void {
  if (amount !== null && (!Number.isFinite(amount) || amount < 0)) throw new Error('Costs are an amount of money a month, like 20.')
  writePrefs({ ...readPrefs(), costs: amount === null ? null : Math.min(Math.round(amount * 100) / 100, 1e9) })
  broadcast('app-store', { prefs: true })
}

/** Save the user's own forecast assumptions for one scope ('' = all apps); null or {} puts the measured ones back. */
export function setForecastOverrides(scope: string, values: unknown): ForecastOverrides | null {
  const key = String(scope ?? '').slice(0, 200)
  const clean = cleanOverrides(values)
  const p = readPrefs()
  const forecast = { ...p.forecast }
  if (clean) forecast[key] = clean; else delete forecast[key]
  writePrefs({ ...p, forecast })
  broadcast('app-store', { prefs: true })
  return clean
}

// ── For the report ───────────────────────────────────────────────────────────

export function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}

/** The newest day Apple can have published: yesterday, Pacific time. */
export function latestDay(): string { return ptDate(1) }

export function syncState(): { nextRunAt: string | null; syncing: boolean } {
  return { nextRunAt, syncing: syncing() }
}

/** The money in a totals block as words: the main currency first, any other after it. */
export function proceedsText(p: Record<string, number>, mainCurrency: string | null): string {
  const entries = Object.entries(p).filter(([, v]) => v !== 0)
  if (entries.length === 0) return 'nothing'
  entries.sort((a, b) => (a[0] === mainCurrency ? -1 : b[0] === mainCurrency ? 1 : Math.abs(b[1]) - Math.abs(a[1])))
  return entries.map(([cur, v]) => `${v.toFixed(2)} ${cur}`).join(' and ')
}
