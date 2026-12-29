// What the Meta (Facebook and Instagram) campaigns cost and what they bought:
// spend, impressions, clicks and app installs, per campaign and per country,
// beside the App Store's numbers and what the apps earn. The twin of
// apple-ads.ts: money going OUT on ads for the apps, where ads.ts is money
// coming IN from ads shown inside them. Its rows have the same shape as Apple
// Ads' (one campaign, one country, one day) so the report folds both into one
// "spend" side without caring which network a row came from.
//
// THE API is the Marketing API's Insights edge, read-only
// (`GET /v26.0/act_<id>/insights`, level=campaign, breakdowns=country,
// time_increment=1). Auth is a long-lived token with `ads_read` — normally a
// Business Manager SYSTEM USER's, because a person's token expires within two
// months and a kiosk has nobody to sign in again. The token is proven against
// the ad account before it is saved, and kept in `meta-ads.json` (0600); the
// browser sees the account id and the token's last four characters only.
//
// INSTALLS. Meta reports app installs as one of several action types, and the
// same install can appear under more than one (`omni_app_install` is the
// de-duplicated total of the others). Counting more than one double-counts, so
// a row's installs are the FIRST of INSTALL_ACTIONS it carries. On iOS these
// arrive through SKAdNetwork / Aggregated Event Measurement and need the Meta
// SDK in the app; they land a day or three late and Meta keeps moving them
// between days, which is why every read restates the last RESTATE_DAYS.
//
// THE JOIN to an app is the ad set's promoted object: its `object_store_url`
// is the App Store link, and the number after `id` in it is the Apple id
// app-store.ts keys apps by. A campaign with no store link (a web campaign, or
// one promoting a Facebook app id only) stands as its own entry the user can
// combine with an app in Settings, like an AdMob app with no store twin.

import fs from 'fs'
import path from 'path'
import axios from 'axios'
import { broadcast } from './routes/system'
import { refreshFx } from './fx'

const GRAPH   = (process.env['META_GRAPH_API'] ?? '').trim().replace(/\/$/, '') || 'https://graph.facebook.com'
const VERSION = (process.env['META_API_VERSION'] ?? '').trim() || 'v26.0'

const CONFIG_FILE = 'meta-ads.json'
const STATS_FILE  = 'meta-ads-stats.json'
const BACKFILL_DAYS = 180
/** Meta's default attribution is 7 days after a click, and SKAdNetwork posts arrive up to three days late. */
const RESTATE_DAYS  = 28
const STEP_DAYS = 30
const SYNC_EVERY_MS = 60 * 60_000
const FIRST_SYNC_DELAY_MS = 55_000
const KEEP_DAYS = 800
/** In order of preference; only the first a row carries is counted. */
export const INSTALL_ACTIONS = ['omni_app_install', 'mobile_app_install', 'app_install'] as const

function cacheDir(): string {
  const dir = process.env['CACHE_DIR'] ?? '/tmp/touchsphere-cache'
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
  return dir
}

// ── Configuration ────────────────────────────────────────────────────────────

interface MetaAdsConfig {
  token?:         string
  /** Without the `act_` prefix. */
  adAccountId?:   string
  adAccountName?: string
  currency?:      string
  timezone?:      string
  /** Every account the token can see, for the picker. */
  accounts?:      { id: string; name: string }[]
  addedAt?:       string
}

function readConfig(): MetaAdsConfig {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(cacheDir(), CONFIG_FILE), 'utf8')) as MetaAdsConfig
    return raw && typeof raw === 'object' ? raw : {}
  } catch {
    return {}
  }
}

function writeConfig(next: MetaAdsConfig): void {
  const p = path.join(cacheDir(), CONFIG_FILE)
  const tmp = `${p}.tmp-${process.pid}`
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { encoding: 'utf8', mode: 0o600 })
  fs.renameSync(tmp, p)
  fs.chmodSync(p, 0o600)
}

const connected = (c: MetaAdsConfig) => !!(c.token && c.adAccountId)

export function metaAdsConfigured(): boolean { return connected(readConfig()) }

/** "act_1049…", "1049…" or a pasted Ads Manager link, as the bare number. */
export function accountIdOf(text: string): string {
  const t = text.trim()
  const fromLink = /[?&]act=(\d+)/.exec(t)
  if (fromLink) return fromLink[1]!
  const m = /^(?:act_)?(\d{5,})$/.exec(t)
  return m ? m[1]! : ''
}

// ── Calls ────────────────────────────────────────────────────────────────────

interface GraphError { error?: { message?: string; code?: number; error_subcode?: number; type?: string } }

/** Meta's own sentence and codes, so a refusal can be told apart from the others like it. */
function metaSays(e: GraphError['error'] | undefined): string {
  if (!e?.message && e?.code == null) return ''
  const codes = [e?.code, e?.error_subcode].filter(c => c != null).join('/')
  return ` Meta said: "${(e?.message ?? '').slice(0, 300)}"${codes ? ` (code ${codes})` : ''}.`
}

function explain(status: number, e: GraphError['error'] | undefined): string {
  const code = e?.code
  if (code === 190) return 'Meta did not accept the token (it may have expired or been revoked). Make a system user token with ads_read in Business Settings and paste it again.'
  if (code === 200 || code === 10 || code === 270) return `This token may not read that ad account. In Business Settings, give the system user the ad account (Ad accounts → the account → Assign people, View performance is enough), check the account is owned by that business, and that the app is connected to it.${metaSays(e)}`
  if (code === 4 || code === 17 || code === 32 || code === 613 || code === 80000 || code === 80004) return 'Meta says too many requests for now; the next read will try again.'
  if (code === 100 && /act_/.test(e?.message ?? '')) return 'Meta has no ad account with that id, or this token cannot see it. The id is the number after act= in Ads Manager\'s address.'
  return `Meta: ${e?.message || `HTTP ${status}`}`
}

/** One Graph GET. `next` is a paging link Meta handed back, followed only on Meta's own host. */
async function graph<T>(token: string, route: string, params: Record<string, string> = {}, next?: string): Promise<T> {
  let url: string
  if (next) {
    if (!next.startsWith(`${GRAPH}/`)) throw new Error('Meta handed back a paging link to another host; stopped there.')
    url = next
  } else {
    url = `${GRAPH}/${VERSION}${route}?${new URLSearchParams(params).toString()}`
  }
  const res = await axios.get<T & GraphError>(url, {
    headers: { Authorization: `Bearer ${token}` },
    validateStatus: () => true, timeout: 90_000, maxContentLength: 64 * 1024 * 1024,
  })
  if (res.status < 200 || res.status >= 300 || res.data?.error) throw new Error(explain(res.status, res.data?.error))
  return res.data
}

interface Paged<T> { data?: T[]; paging?: { next?: string } }

async function all<T>(token: string, route: string, params: Record<string, string>): Promise<T[]> {
  const out: T[] = []
  let page = await graph<Paged<T>>(token, route, params)
  for (let i = 0; i < 200; i++) {
    out.push(...(page.data ?? []))
    const next = page.paging?.next
    if (!next || (page.data ?? []).length === 0) break
    page = await graph<Paged<T>>(token, '', {}, next)
  }
  return out
}

/**
 * Save the token and the ad account after proving them: the token signs in,
 * the account answers with its currency and time zone. Without an account id
 * the first account the token can see is taken.
 */
export async function setMetaAdsConfig(input: { token?: string; adAccountId?: string }): Promise<void> {
  const cur = readConfig()
  const token = input.token?.trim() || cur.token
  if (!token) throw new Error('Paste a Meta access token with ads_read (a system user token from Business Settings lasts until revoked).')
  if (/\s/.test(token) || token.length < 20) throw new Error('That does not look like a Meta access token: it is one long line with no spaces.')
  let accounts: { id: string; name: string }[] = []
  try {
    const mine = await all<{ account_id?: string; id?: string; name?: string }>(token, '/me/adaccounts', { fields: 'account_id,name', limit: '100' })
    accounts = mine.map(a => ({ id: String(a.account_id ?? a.id ?? '').replace(/^act_/, ''), name: a.name ?? '' })).filter(a => a.id)
  } catch (err) {
    // A token that cannot list accounts may still read the one it was given.
    if (!input.adAccountId && !cur.adAccountId) throw err
  }
  const wanted = accountIdOf(input.adAccountId ?? '') || cur.adAccountId || accounts[0]?.id || ''
  if (!wanted) throw new Error('Signed in, but this token sees no ad account. Give the system user the ad account as an asset, or paste the account id (the number after act= in Ads Manager).')
  let acct: { name?: string; currency?: string; timezone_name?: string; account_status?: number }
  try {
    acct = await graph<typeof acct>(token, `/act_${wanted}`, { fields: 'name,currency,timezone_name,account_status' })
  } catch (err) {
    // Say which accounts the token CAN see: that is most of the diagnosis.
    const seen = accounts.filter(a => a.id !== wanted)
    const also = seen.length
      ? ` This token can see: ${seen.slice(0, 5).map(a => `${a.name || 'unnamed'} (act_${a.id})`).join(', ')}.`
      : accounts.length ? '' : ' This token sees no ad account at all, so the system user has none assigned yet.'
    throw new Error(`${(err as Error).message}${also}`)
  }
  const next: MetaAdsConfig = {
    token, adAccountId: wanted, adAccountName: acct.name || wanted,
    currency: acct.currency || 'USD', timezone: acct.timezone_name || '',
    accounts: accounts.length ? accounts : [{ id: wanted, name: acct.name || wanted }],
    addedAt: new Date().toISOString(),
  }
  if (!next.accounts!.some(a => a.id === wanted)) next.accounts!.push({ id: wanted, name: next.adAccountName! })
  const accountChanged = cur.adAccountId !== wanted
  writeConfig(next)
  if (accountChanged) { const s = readMetaAds(); s.days = {}; s.campaigns = {}; delete s.filled; writeMetaAds(s) }
  console.log(`[meta-ads] connected to ${next.adAccountName} (act_${wanted})`)
  void syncMetaAdsNow()
}

export function forgetMetaAds(): void {
  writeConfig({})
  broadcast('app-store', { ads: true })
}

// ── The store ────────────────────────────────────────────────────────────────

/** One campaign in one country on one day. Spend in the account currency; `tp` is clicks. */
export interface MetaRow { c: string; app: string; cc: string; sp: number; im: number; tp: number; in: number }

export interface MetaCampaign { id: string; name: string; app: string; appName: string; status: string; objective: string }
interface RunNote { at: string; ok: boolean; detail: string }

export interface MetaAdsStore {
  campaigns: Record<string, MetaCampaign>
  days:      Record<string, MetaRow[]>
  currency:  string
  /** The install action types seen in the last read, for Settings to say what is being counted. */
  installTypes?: string[]
  filled?:   boolean
  lastRun?:  RunNote
}

function blank(): MetaAdsStore {
  return { campaigns: {}, days: {}, currency: 'USD' }
}

let cache: { dir: string; store: MetaAdsStore } | null = null

export function readMetaAds(): MetaAdsStore {
  if (cache && cache.dir === cacheDir()) return cache.store
  let store = blank()
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(cacheDir(), STATS_FILE), 'utf8')) as Partial<MetaAdsStore>
    store = { ...blank(), ...raw }
  } catch { /* nothing read yet */ }
  cache = { dir: cacheDir(), store }
  return store
}

function writeMetaAds(s: MetaAdsStore): void {
  cache = { dir: cacheDir(), store: s }
  const dates = Object.keys(s.days).sort()
  for (const d of dates.slice(0, Math.max(0, dates.length - KEEP_DAYS))) delete s.days[d]
  const p = path.join(cacheDir(), STATS_FILE)
  const tmp = `${p}.tmp-${process.pid}`
  try {
    fs.writeFileSync(tmp, JSON.stringify(s), 'utf8')
    fs.renameSync(tmp, p)
  } catch (err) {
    try { fs.unlinkSync(tmp) } catch { /* nothing */ }
    console.error('[meta-ads] failed to save:', err)
  }
}

function nextDay(date: string): string {
  const d = new Date(`${date}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + 1)
  return d.toISOString().slice(0, 10)
}

function daysAgo(n: number): string {
  return new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10)
}

const num = (v: unknown): number => {
  const n = typeof v === 'number' ? v : parseFloat(String(v ?? ''))
  return Number.isFinite(n) ? n : 0
}

/** The Apple id in an App Store link ("https://apps.apple.com/mx/app/sudoku/id6754261052"). */
export function appleIdOf(storeUrl: string): string {
  if (!/apple\.com|itunes/i.test(storeUrl)) return ''
  const m = /\/id(\d{6,})/.exec(storeUrl) ?? /[?&]id=(\d{6,})/.exec(storeUrl)
  return m ? m[1]! : ''
}

interface Action { action_type?: string; value?: string | number }

/** The installs on one row: the first of INSTALL_ACTIONS it carries, never their sum. */
export function installsOf(actions: Action[] | undefined, seen?: Set<string>): number {
  for (const type of INSTALL_ACTIONS) {
    const a = actions?.find(x => x.action_type === type)
    if (a) { seen?.add(type); return num(a.value) }
  }
  return 0
}

// ── Reading ──────────────────────────────────────────────────────────────────

interface InsightRow {
  campaign_id?: string; campaign_name?: string; date_start?: string; country?: string
  spend?: string; impressions?: string; clicks?: string; actions?: Action[]
}

async function syncMetaAds(s: MetaAdsStore, log: string[]): Promise<void> {
  const cfg = readConfig()
  const token = cfg.token!
  const act = `/act_${cfg.adAccountId}`

  // Which app each campaign promotes: the ad sets' promoted objects.
  const campaigns = await all<{ id?: string; name?: string; effective_status?: string; objective?: string }>(
    token, `${act}/campaigns`, { fields: 'id,name,effective_status,objective', limit: '200' })
  const adsets = await all<{ campaign_id?: string; promoted_object?: { object_store_url?: string; application_id?: string } }>(
    token, `${act}/adsets`, { fields: 'campaign_id,promoted_object', limit: '200' })
  const appOf = new Map<string, string>()
  for (const a of adsets) {
    if (!a.campaign_id || appOf.get(a.campaign_id)) continue
    const po = a.promoted_object ?? {}
    const apple = appleIdOf(po.object_store_url ?? '')
    appOf.set(a.campaign_id, apple || (po.application_id ? `fb:${po.application_id}` : ''))
  }
  for (const c of campaigns) {
    if (!c.id) continue
    const app = appOf.get(c.id) ?? s.campaigns[c.id]?.app ?? ''
    s.campaigns[c.id] = {
      id: c.id, name: c.name ?? c.id, app, appName: s.campaigns[c.id]?.appName ?? '',
      status: c.effective_status ?? '', objective: c.objective ?? '',
    }
  }

  const to = daysAgo(0)
  const from = daysAgo(s.filled ? RESTATE_DAYS : BACKFILL_DAYS)
  const seen = new Set<string>()
  let rowsRead = 0
  for (let start = from; start <= to;) {
    let end = start
    for (let i = 1; i < STEP_DAYS && end < to; i++) end = nextDay(end)
    const rows = await all<InsightRow>(token, `${act}/insights`, {
      level: 'campaign', breakdowns: 'country', time_increment: '1',
      fields: 'campaign_id,campaign_name,spend,impressions,clicks,actions',
      time_range: JSON.stringify({ since: start, until: end }), limit: '500',
    })
    const byDate = new Map<string, MetaRow[]>()
    for (const r of rows) {
      const date = String(r.date_start ?? '').slice(0, 10)
      const id = String(r.campaign_id ?? '')
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !id) continue
      if (!s.campaigns[id]) s.campaigns[id] = { id, name: r.campaign_name ?? id, app: appOf.get(id) ?? '', appName: '', status: '', objective: '' }
      const row: MetaRow = {
        c: id, app: s.campaigns[id]!.app,
        cc: String(r.country ?? '').toUpperCase() || '??',
        sp: num(r.spend), im: num(r.impressions), tp: num(r.clicks), in: installsOf(r.actions, seen),
      }
      if (!row.sp && !row.im && !row.tp && !row.in) continue
      const list = byDate.get(date) ?? []
      list.push(row)
      byDate.set(date, list)
      rowsRead++
    }
    for (let d = start; d <= end; d = nextDay(d)) {
      const list = byDate.get(d)
      if (list?.length) s.days[d] = list; else delete s.days[d]
    }
    if (end >= to) break
    start = nextDay(end)
  }
  s.currency = cfg.currency || 'USD'
  if (seen.size) s.installTypes = [...seen]
  s.filled = true
  log.unshift(`Meta ${from} to ${to}: ${rowsRead} rows, ${Object.keys(s.campaigns).length} campaigns`)
}

// ── The sync ─────────────────────────────────────────────────────────────────

let inFlight: Promise<void> | null = null
let timer: ReturnType<typeof setInterval> | null = null

export function metaAdsSyncing(): boolean { return inFlight !== null }

export function syncMetaAdsNow(): Promise<void> {
  if (!inFlight) inFlight = run().finally(() => { inFlight = null })
  return inFlight
}

async function run(): Promise<void> {
  if (!metaAdsConfigured()) return
  await refreshFx()
  const s = readMetaAds()
  const log: string[] = []
  try {
    await syncMetaAds(s, log)
    s.lastRun = { at: new Date().toISOString(), ok: true, detail: log.join(' · ') }
    console.log(`[meta-ads] ${log.join(' · ')}`)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    s.lastRun = { at: new Date().toISOString(), ok: false, detail: msg }
    console.warn(`[meta-ads] read failed: ${msg}`)
  }
  writeMetaAds(s)
  broadcast('app-store', { ads: true })
}

export function startMetaAdsSync(): void {
  if (timer) return
  setTimeout(() => { void syncMetaAdsNow() }, FIRST_SYNC_DELAY_MS)
  timer = setInterval(() => { void syncMetaAdsNow() }, SYNC_EVERY_MS)
}

// ── For Settings ─────────────────────────────────────────────────────────────

export interface MetaAdsStatus {
  connected:     boolean
  syncing:       boolean
  /** The last four characters of the token, so it can be recognised; never the token. */
  tokenTail:     string
  adAccountId:   string
  adAccountName: string
  accounts:      { id: string; name: string }[]
  currency:      string
  timezone:      string
  /** Which install action types the last read counted from. */
  installTypes:  string[]
  /** Campaigns whose promoted app has no App Store link: their spend has no app to land on until combined. */
  unlinked:      { id: string; name: string }[]
  lastRun:       RunNote | null
}

export function metaAdsStatus(): MetaAdsStatus {
  const c = readConfig()
  const s = readMetaAds()
  return {
    connected: connected(c),
    syncing: metaAdsSyncing(),
    tokenTail: c.token ? c.token.slice(-4) : '',
    adAccountId: c.adAccountId ?? '', adAccountName: c.adAccountName ?? '',
    accounts: c.accounts ?? [],
    currency: c.currency ?? 'USD', timezone: c.timezone ?? '',
    installTypes: s.installTypes ?? [],
    unlinked: Object.values(s.campaigns).filter(x => !/^\d+$/.test(x.app)).map(x => ({ id: x.id, name: x.name })),
    lastRun: s.lastRun ?? null,
  }
}
