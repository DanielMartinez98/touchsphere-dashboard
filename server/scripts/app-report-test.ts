// Proves the Apps corner's numbers — with no Apple, Google or Unity account.
//
//   npm run test:apps                  (from server/)
//   npm run test:apps -- --serve       …and keep it all running on :3001 to look at
//
// The REAL server is booted (src/index.ts, as `npm run dev` runs it) against
// one small HTTP server in this process that plays App Store Connect, Google's
// token endpoint, the AdMob API, Unity's Monetization Stats API and the
// exchange-rate feed. Its figures are made from the date by arithmetic, so the
// test knows what every total must come to.
//
// What it asks, in the order a person would: paste the App Store key, connect
// Unity Ads, sign in to AdMob, read; then ask the report for a range, narrow it
// to an app, a country, a network and an ad unit, group it by week, and hide an
// app — the totals must follow every time. One app (not released yet) refuses
// its analytics, which must cost the others nothing.

import http from 'http'
import net from 'net'
import os from 'os'
import fs from 'fs'
import path from 'path'
import zlib from 'zlib'
import crypto from 'crypto'
import { spawn, type ChildProcess } from 'child_process'

const SERVER_DIR = path.resolve(__dirname, '..')
const SERVE = process.argv.includes('--serve')

let passed = 0
let failed = 0
function check(name: string, ok: boolean, detail = ''): void {
  if (ok) { passed++; console.log(`  ✓ ${name}`) }
  else    { failed++; console.log(`  ✗ ${name}${detail ? `\n      ${detail}` : ''}`) }
}
const near = (a: number, b: number, eps = 0.02) => Math.abs(a - b) <= eps

// ── The made-up business ─────────────────────────────────────────────────────

const APPS = [
  { id: '1000000001', name: 'Sudoku Zen',   sku: 'SUDOKU', bundleId: 'com.example.sudoku', scale: 9 },
  { id: '1000000002', name: 'Word Garden',  sku: 'WORDS',  bundleId: 'com.example.words',  scale: 4 },
  { id: '1000000003', name: 'Pixel Runner', sku: 'RUNNER', bundleId: 'com.example.runner', scale: 2 },
  // Not released: no sales, and Apple refuses to start analytics for it.
  { id: '1000000004', name: 'Focus Flow',   sku: 'FOCUS',  bundleId: 'com.example.focus',  scale: 0 },
]
const COUNTRIES = [
  { cc: 'US', cur: 'USD', price: 1.4,  share: 5 },
  { cc: 'MX', cur: 'MXN', price: 24,   share: 3 },
  { cc: 'DE', cur: 'EUR', price: 1.3,  share: 2 },
  { cc: 'JP', cur: 'JPY', price: 210,  share: 1 },
]
/** Units of each currency per US dollar, as the fake feed states them. */
const RATES: Record<string, number> = { USD: 1, MXN: 20, EUR: 0.8, JPY: 150 }
const HISTORY_DAYS = 100

function dayIndex(date: string): number { return Math.round(Date.parse(`${date}T00:00:00Z`) / 86_400_000) }
/** A small whole number that depends on the day and a salt, the same every run. */
function wobble(date: string, salt: number, mod: number): number {
  const x = (dayIndex(date) * 2654435761 + salt * 40503) >>> 0
  return (x >>> 7) % mod
}
function addDaysIso(date: string, n: number): string { return new Date(Date.parse(`${date}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10) }
function isoDaysAgo(n: number): string { return new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10) }
function ptDaysAgo(n: number): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(new Date(Date.now() - n * 86_400_000))
}
const inHistory = (date: string) => dayIndex(date) > dayIndex(isoDaysAgo(HISTORY_DAYS))

/** First downloads and paid in-app units for an app in a country on a day. */
function sales(app: typeof APPS[number], c: typeof COUNTRIES[number], date: string) {
  if (!app.scale || !inHistory(date)) return { downloads: 0, iap: 0 }
  let downloads = app.scale * c.share + wobble(date, Number(app.id) + c.share, 6)
  // A story for the summary to find: Pixel Runner stopped being downloaded in
  // Mexico a week ago, and slowed in Germany.
  if (app.sku === 'RUNNER' && date >= ptDaysAgo(7)) downloads = c.cc === 'MX' ? 0 : c.cc === 'DE' ? Math.floor(downloads / 2) : downloads
  const iap = wobble(date, Number(app.id) * 3 + c.share, 3)
  return { downloads, iap }
}
function seen(app: typeof APPS[number], c: typeof COUNTRIES[number], date: string) {
  const { downloads } = sales(app, c, date)
  return { impressions: downloads * 40, pageViews: downloads * 6 }
}

/** Sudoku Zen shipped 2.4 six days ago; the others have only ever had one version. */
function versionOn(app: typeof APPS[number], date: string): string {
  return app.sku === 'SUDOKU' ? (date >= isoDaysAgo(6) ? '2.4' : '2.3') : '1.0'
}
/** Installs and deletions on the devices that share analytics: a part of the downloads. Word Garden is deleted far more. */
function installed(app: typeof APPS[number], c: typeof COUNTRIES[number], date: string) {
  const installs = Math.floor(sales(app, c, date).downloads * 0.4)
  return { installs, deletions: Math.floor(installs * (app.sku === 'WORDS' ? 0.6 : 0.2)) }
}
/** Players who opened it the day they installed, and how many came back n days later (App Sessions' download date). */
const KEEP: Record<string, number> = { SUDOKU: 0.3, WORDS: 0.15, RUNNER: 0.4 }
function cohortDevices(app: typeof APPS[number], dl: string, n: number): number {
  if (!app.scale) return 0
  const users = app.scale * 5 + (dayIndex(dl) % 7)
  return n === 0 ? users : Math.floor(users * KEEP[app.sku]! / Math.sqrt(n))
}
/** Firebase's own counts for Sudoku Zen: every player, on two app streams. */
function gaUsers(stream: string, date: string): number { return stream === '901' ? 100 + (dayIndex(date) % 5) : 20 }
function gaActive(stream: string, date: string, n: number): number {
  const u = gaUsers(stream, date)
  return n === 0 ? u : Math.floor(u * (stream === '901' ? 0.28 : 0.2) / Math.sqrt(n))
}

const REVIEWS = [
  { app: '1000000001', id: 'rv-1', rating: 5, title: 'Calm and clean', body: 'The best sudoku I have tried. No clutter.', name: 'mapleleaf', territory: 'USA', hoursAgo: 30, reply: '' },
  { app: '1000000001', id: 'rv-2', rating: 2, title: 'Too many ads', body: 'An ad after every single board now.', name: 'paco_77', territory: 'MEX', hoursAgo: 20, reply: 'Thank you. We reduced how often they show in 2.4.' },
  { app: '1000000001', id: 'rv-3', rating: 4, title: 'Nice', body: 'Would like a dark theme.', name: 'kenji', territory: 'JPN', hoursAgo: 24 * 12, reply: '' },
  { app: '1000000002', id: 'rv-4', rating: 1, title: 'Crashes when I open the daily word', body: 'Since the last update it closes by itself every time.', name: 'anna.b', territory: 'DEU', hoursAgo: 10, reply: '' },
  { app: '1000000002', id: 'rv-5', rating: 5, title: 'Lovely', body: 'My morning habit.', name: 'tess', territory: 'USA', hoursAgo: 24 * 30, reply: '' },
]
const VERSIONS: Record<string, { version: string; state: string }[]> = {
  '1000000001': [{ version: '2.5', state: 'WAITING_FOR_REVIEW' }, { version: '2.4', state: 'READY_FOR_DISTRIBUTION' }, { version: '2.3', state: 'REPLACED_WITH_NEW_VERSION' }],
  '1000000002': [{ version: '1.0', state: 'READY_FOR_DISTRIBUTION' }],
  '1000000003': [{ version: '1.1', state: 'REJECTED' }, { version: '1.0', state: 'READY_FOR_DISTRIBUTION' }],
  '1000000004': [{ version: '1.0', state: 'PREPARE_FOR_SUBMISSION' }],
}
/** The test moves Sudoku Zen 2.5 into review part-way through, to see the change noticed. */
let sudokuInReview = false
function reviewState(appId: string, v: { version: string; state: string }): string {
  return appId === '1000000001' && v.version === '2.5' && sudokuInReview ? 'IN_REVIEW' : v.state
}
const STARS: Record<string, { avg: number; count: number }> = {
  '1000000001': { avg: 4.62, count: 1840 }, '1000000002': { avg: 3.9, count: 212 }, '1000000003': { avg: 4.1, count: 36 },
}

const AD_APPS = [
  { network: 'admob', id: 'ca-app-pub-1~11', name: 'Sudoku Zen', platform: 'IOS', storeId: '1000000001', units: [
    { id: 'ca-app-pub-1/111', name: 'Sudoku banner', format: 'BANNER', ecpm: 0.6 },
    { id: 'ca-app-pub-1/112', name: 'Sudoku rewarded hint', format: 'REWARDED', ecpm: 9 },
  ] },
  { network: 'admob', id: 'ca-app-pub-1~22', name: 'Word Garden', platform: 'IOS', storeId: '1000000002', units: [
    { id: 'ca-app-pub-1/221', name: 'Words interstitial', format: 'INTERSTITIAL', ecpm: 4 },
  ] },
  // An Android build AdMob knows and the App Store does not: it must stand as its own app.
  { network: 'admob', id: 'ca-app-pub-1~33', name: 'Sudoku Zen Android', platform: 'ANDROID', storeId: '', units: [
    { id: 'ca-app-pub-1/331', name: 'Android banner', format: 'BANNER', ecpm: 0.4 },
  ] },
] as const
const UNITY_GAMES = [
  { id: '5550001', name: 'Sudoku Zen', platform: 'ios', placements: [{ id: 'Rewarded_iOS', ecpm: 11 }, { id: 'Interstitial_iOS', ecpm: 5 }] },
  // Unity names a game after its project, with the project id in brackets: only the bundle id ties this one to its App Store app.
  { id: '5550003', name: 'Runner (5550003ab)', platform: 'ios', placements: [{ id: 'Rewarded_iOS', ecpm: 8 }] },
]
function adDay(salt: number, share: number, ecpm: number, date: string) {
  if (!inHistory(date)) return null
  const impressions = 200 * share + wobble(date, salt, 90)
  // Two more stories: Word Garden's one ad unit (salt 22) stopped showing ads
  // two days ago, and Unity (salts 51-53) has filled fewer requests for a week.
  if (salt === 22 && date >= ptDaysAgo(2)) return { impressions: 0, requests: 0, matched: 0, clicks: 0, revenue: 0 }
  const fill = salt >= 51 && salt <= 53 && date >= ptDaysAgo(7) ? 0.9 : 1.2
  return { impressions, requests: Math.round(impressions * 1.4), matched: Math.round(impressions * fill), clicks: Math.round(impressions / 50), revenue: Math.round(impressions * ecpm) / 1000 }
}

// Apple Ads: two campaigns, each promoting an App Store app, in two countries.
// The account's currency is EUR, so spend has to be converted like AdMob's.
const PROMO = [
  { id: 901, name: 'Sudoku – US search', app: '1000000001', appName: 'Sudoku Zen', ccs: ['US', 'MX'], cpt: 0.5,
    keywords: [{ id: 9011, text: 'sudoku', matchType: 'EXACT' }, { id: 9012, text: 'puzzle game', matchType: 'BROAD' }] },
  { id: 902, name: 'Words – discovery', app: '1000000002', appName: 'Word Garden', ccs: ['US'], cpt: 0.8,
    keywords: [{ id: 9021, text: 'word game', matchType: 'BROAD' }] },
]
function promoDay(campaign: number, cc: string, date: string) {
  if (!inHistory(date)) return null
  const impressions = 300 + wobble(date, campaign + cc.charCodeAt(0), 200)
  const taps = Math.round(impressions / 20)
  const installs = Math.round(taps / 3)
  const c = PROMO.find(x => x.id === campaign)!
  return { impressions, taps, installs, newDownloads: installs - 1, redownloads: 1, spend: Math.round(taps * c.cpt * 100) / 100 }
}
let applePublicKey = ''

// Meta: an app-install campaign for Sudoku Zen in Mexico and the US, and one
// whose ad set names only a Facebook app id (no store link), in MXN. Each row
// reports its installs twice (mobile_app_install and omni_app_install): they
// must be counted once.
const META = [
  { id: '1200001', name: 'Sudoku – LatAm installs', store: 'https://apps.apple.com/mx/app/sudoku-zen/id1000000001', fbApp: '1673', ccs: ['MX', 'US'], cpc: 4 },
  { id: '1200002', name: 'Brand awareness', store: '', fbApp: '9999', ccs: ['MX'], cpc: 2 },
]
function metaDay(campaign: string, cc: string, date: string) {
  if (!inHistory(date)) return null
  const impressions = 900 + wobble(date, Number(campaign.slice(-2)) * 7 + cc.charCodeAt(1), 400)
  const clicks = Math.round(impressions / 30)
  const installs = campaign === '1200002' ? 0 : Math.round(clicks / 4)
  const c = META.find(x => x.id === campaign)!
  return { impressions, clicks, installs, spend: clicks * c.cpc }   // MXN
}

// ── The fake: Apple, Google, AdMob, Unity and the rate feed on one port ──────

async function listen(handler: http.RequestListener): Promise<{ url: string; close(): Promise<void> }> {
  const server = http.createServer(handler)
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as net.AddressInfo).port
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise<void>(r => server.close(() => r())) }
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise(resolve => {
    const parts: Buffer[] = []
    req.on('data', (c: Buffer) => parts.push(c))
    req.on('end', () => resolve(Buffer.concat(parts).toString('utf8')))
  })
}

const SALES_HEADER = ['Provider', 'Provider Country', 'SKU', 'Developer', 'Title', 'Version', 'Product Type Identifier', 'Units', 'Developer Proceeds', 'Begin Date', 'End Date', 'Customer Currency', 'Country Code', 'Currency of Proceeds', 'Apple Identifier', 'Customer Price', 'Promo Code', 'Parent Identifier', 'Subscription', 'Period', 'Category', 'CMB', 'Device', 'Supported Platforms', 'Proceeds Reason', 'Preserved Pricing', 'Client', 'Order Type']

function salesFile(date: string): Buffer | null {
  const [y, m, d] = date.split('-')
  const us = `${m}/${d}/${y}`
  const lines: string[] = []
  const row = (o: Record<string, string | number>) => lines.push(SALES_HEADER.map(h => String(o[h] ?? '')).join('\t'))
  for (const app of APPS) for (const c of COUNTRIES) {
    const s = sales(app, c, date)
    if (s.downloads) row({ SKU: app.sku, Title: app.name, 'Product Type Identifier': '1F', Units: s.downloads, 'Developer Proceeds': 0, 'Begin Date': us, 'End Date': us, 'Country Code': c.cc, 'Currency of Proceeds': c.cur, 'Apple Identifier': app.id })
    if (s.iap) row({ SKU: `${app.sku}.coins`, Title: 'Coins', 'Product Type Identifier': 'IA1', Units: s.iap, 'Developer Proceeds': c.price, 'Begin Date': us, 'End Date': us, 'Country Code': c.cc, 'Currency of Proceeds': c.cur, 'Apple Identifier': `9${app.id}`, 'Parent Identifier': app.sku })
  }
  if (lines.length === 0) return null
  return zlib.gzipSync([SALES_HEADER.join('\t'), ...lines].join('\n'))
}

/** The days an app's standing analytics request has files for. */
let gaCalls = 0
let saPublicKey: crypto.KeyObject | null = null
const ANALYTICS_DAYS = 40
/** The newer reports (installs, downloads by source, crashes) keep fewer days, so one run reads them all. */
const EXTRA_DAYS = 14

async function fake(self: () => string) {
  return listen(async (req, res) => {
    const u = new URL(req.url ?? '/', 'http://x')
    const p = u.pathname
    const json = (status: number, data: unknown) => { res.statusCode = status; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(data)) }
    const text = await readBody(req)

    // ── exchange rates ──
    if (p === '/fx') { json(200, { result: 'success', rates: RATES }); return }

    // ── App Store Connect ──
    if (p === '/v1/apps') {
      json(200, { data: APPS.map(a => ({ type: 'apps', id: a.id, attributes: { name: a.name, sku: a.sku, bundleId: a.bundleId } })) })
      return
    }
    if (p === '/v1/salesReports') {
      const file = salesFile(u.searchParams.get('filter[reportDate]') ?? '')
      if (!file) { json(404, { errors: [{ status: '404', detail: 'There were no sales for the date specified.' }] }); return }
      res.setHeader('content-type', 'application/a-gzip'); res.end(file); return
    }
    let m = /^\/v1\/apps\/(\d+)\/analyticsReportRequests$/.exec(p)
    if (m) { json(200, { data: [] }); return }
    if (p === '/v1/analyticsReportRequests' && req.method === 'POST') {
      const b = JSON.parse(text) as { data: { attributes: { accessType: string }; relationships: { app: { data: { id: string } } } } }
      const appId = b.data.relationships.app.data.id
      if (appId === '1000000004') { json(409, { errors: [{ status: '409', detail: 'This app has no released version to report on.' }] }); return }
      json(201, { data: { type: 'analyticsReportRequests', id: `${b.data.attributes.accessType === 'ONGOING' ? 'on' : 'snap'}-${appId}`, attributes: { accessType: b.data.attributes.accessType } } })
      return
    }
    m = /^\/v1\/analyticsReportRequests\/(on|snap)-(\d+)\/reports$/.exec(p)
    if (m) {
      json(200, { data: m[1] === 'on' ? [
        { type: 'analyticsReports', id: `rep-${m[2]}`, attributes: { name: 'App Store Discovery and Engagement Standard' } },
        { type: 'analyticsReports', id: `ins-${m[2]}`, attributes: { name: 'App Store Installations and Deletions Standard' } },
        // The Detailed twin must be passed over, not read as well.
        { type: 'analyticsReports', id: `insd-${m[2]}`, attributes: { name: 'App Store Installations and Deletions Detailed' } },
        { type: 'analyticsReports', id: `dl-${m[2]}`, attributes: { name: 'App Store Downloads Standard' } },
        { type: 'analyticsReports', id: `cr-${m[2]}`, attributes: { name: 'App Crashes' } },
        { type: 'analyticsReports', id: `ses-${m[2]}`, attributes: { name: 'App Sessions Standard' } },
      ] : [] })
      return
    }
    m = /^\/v1\/analyticsReports\/(rep|ins|insd|dl|cr|ses)-(\d+)\/instances$/.exec(p)
    if (m) {
      const data = []
      const days = m[1] === 'rep' || m[1] === 'ses' ? ANALYTICS_DAYS : EXTRA_DAYS
      for (let n = 2; n < 2 + days; n++) data.push({ type: 'analyticsReportInstances', id: `inst-${m[1]}-${m[2]}-${isoDaysAgo(n)}`, attributes: { granularity: 'DAILY', processingDate: isoDaysAgo(n) } })
      json(200, { data }); return
    }
    m = /^\/v1\/analyticsReportInstances\/inst-(rep|ins|insd|dl|cr|ses)-(\d+)-(\d{4}-\d{2}-\d{2})\/segments$/.exec(p)
    if (m) { json(200, { data: [{ type: 'analyticsReportSegments', id: 's', attributes: { url: `${self()}/segment/${m[1]}/${m[2]}/${m[3]}` } }] }); return }
    m = /^\/segment\/(ins|insd|dl|cr|ses)\/(\d+)\/(\d{4}-\d{2}-\d{2})$/.exec(p)
    if (m) {
      const app = APPS.find(a => a.id === m![2])!
      const date = m[3]!
      const version = versionOn(app, date)
      const head = `${date}\t${app.name}\t${app.id}`
      const lines: string[] = []
      if (m[1] === 'ins' || m[1] === 'insd') {
        lines.push('Date\tApp Name\tApp Apple Identifier\tEvent\tDownload Type\tApp Version\tDevice\tPlatform Version\tSource Type\tPage Type\tApp Download Date\tTerritory\tCounts\tUnique Devices')
        for (const c of COUNTRIES) {
          const x = installed(app, c, date)
          lines.push(`${head}\tInstall\tFirst-time download\t${version}\tiPhone\tiOS 19\tApp Store search\tProduct page\t\t${c.cc}\t${x.installs}\t${x.installs}`)
          lines.push(`${head}\tDelete\t\t${version}\tiPhone\tiOS 19\t\t\t\t${c.cc}\t${x.deletions}\t${x.deletions}`)
        }
      } else if (m[1] === 'ses') {
        lines.push('Date\tApp Name\tApp Apple Identifier\tApp Version\tDevice\tPlatform Version\tSource Type\tPage Type\tApp Download Date\tTerritory\tSessions\tTotal Session Duration\tUnique Devices')
        // Older players: no download date, so not part of any cohort.
        lines.push(`${head}\t${version}\tiPhone\tiOS 19\tApp Store search\tProduct page\t\tUS\t400\t90000\t150`)
        for (let n = 0; n <= 30; n++) {
          const dl = new Date(Date.parse(`${date}T00:00:00Z`) - n * 86_400_000).toISOString().slice(0, 10)
          const dev = cohortDevices(app, dl, n)
          // Split over two territories, as Apple's file is: the two rows must add up.
          const us = Math.ceil(dev / 2)
          if (us) lines.push(`${head}\t${version}\tiPhone\tiOS 19\tApp Store search\tProduct page\t${dl}\tUS\t${us * 2}\t${us * 300}\t${us}`)
          if (dev - us) lines.push(`${head}\t${version}\tiPhone\tiOS 19\tApp Store browse\tProduct page\t${dl}\tMX\t${(dev - us) * 2}\t${(dev - us) * 300}\t${dev - us}`)
        }
      } else if (m[1] === 'dl') {
        lines.push('Date\tApp Name\tApp Apple Identifier\tDownload Type\tApp Version\tDevice\tPlatform Version\tSource Type\tPage Type\tPre-Order\tTerritory\tCounts')
        for (const c of COUNTRIES) {
          const { downloads } = sales(app, c, date)
          const search = Math.floor(downloads * 0.6), browse = Math.floor(downloads * 0.25)
          lines.push(`${head}\tFirst-time Download\t${version}\tiPhone\tiOS 19\tApp Store search\tProduct page\t\t${c.cc}\t${search}`)
          lines.push(`${head}\tFirst-time Download\t${version}\tiPhone\tiOS 19\tApp Store browse\tProduct page\t\t${c.cc}\t${browse}`)
          lines.push(`${head}\tFirst-time Download\t${version}\tiPhone\tiOS 19\tWeb referrer\tProduct page\t\t${c.cc}\t${downloads - search - browse}`)
          // Not a first download: must not be counted as one.
          lines.push(`${head}\tRedownload\t${version}\tiPhone\tiOS 19\tApp Store search\tProduct page\t\t${c.cc}\t500`)
        }
      } else {
        lines.push('Date\tApp Name\tApp Apple Identifier\tApp Version\tDevice\tPlatform Version\tCrashes\tUnique Devices')
        lines.push(`${head}\t${version}\tiPhone\tiOS 19\t${app.sku === 'SUDOKU' ? 3 : 1}\t1`)
        lines.push(`${head}\t0.9\tiPhone\tiOS 18\t1\t1`)
      }
      res.end(zlib.gzipSync(lines.join('\n'))); return
    }

    // ── The store pages: reviews, versions, Apple's summary, the public stars ──
    m = /^\/v1\/apps\/(\d+)\/customerReviews$/.exec(p)
    if (m) {
      const mine = REVIEWS.filter(r => r.app === m![1])
      json(200, {
        data: mine.map(r => ({
          type: 'customerReviews', id: r.id,
          attributes: { rating: r.rating, title: r.title, body: r.body, reviewerNickname: r.name, createdDate: new Date(Date.now() - r.hoursAgo * 3600_000).toISOString(), territory: r.territory },
          relationships: { response: { data: r.reply ? { type: 'customerReviewResponses', id: `resp-${r.id}` } : null } },
        })),
        included: u.searchParams.get('include') === 'response'
          ? mine.filter(r => r.reply).map(r => ({ type: 'customerReviewResponses', id: `resp-${r.id}`, attributes: { responseBody: r.reply, state: 'PUBLISHED' } }))
          : [],
      })
      return
    }
    m = /^\/v1\/apps\/(\d+)\/appStoreVersions$/.exec(p)
    if (m) {
      json(200, { data: (VERSIONS[m[1]!] ?? []).map((v, i) => ({ type: 'appStoreVersions', id: `ver-${m![1]}-${v.version}`, attributes: { versionString: v.version, platform: 'IOS', appVersionState: reviewState(m![1]!, v), createdDate: new Date(Date.now() - (i + 1) * 9 * 86_400_000).toISOString() } })) })
      return
    }
    m = /^\/v1\/apps\/(\d+)\/customerReviewSummarizations$/.exec(p)
    if (m) {
      // Apple requires the platform filter; forgetting it is a 400.
      if (!u.searchParams.get('filter[platform]')) { json(400, { errors: [{ status: '400', detail: 'filter[platform] is required' }] }); return }
      json(200, { data: m[1] === '1000000001' ? [{ type: 'customerReviewSummarizations', id: 'sum-1', attributes: { text: 'Players like the clean boards and the daily puzzle. Several ask for fewer ads between games.', locale: 'en-US', platform: 'IOS', createdDate: new Date().toISOString() } }] : [] })
      return
    }
    if (p === '/lookup') {
      const cc = (u.searchParams.get('country') ?? '').toUpperCase()
      const ids = (u.searchParams.get('id') ?? '').split(',')
      json(200, { results: ids.filter(id => STARS[id]).map(id => ({
        trackId: Number(id), artworkUrl100: `https://example.com/icon-${id}.png`,
        // Fewer ratings outside the United States, and none for Pixel Runner in Japan.
        ...(cc === 'JP' && id === '1000000003' ? {} : { averageUserRating: STARS[id]!.avg, userRatingCount: cc === 'US' ? STARS[id]!.count : Math.round(STARS[id]!.count / 4) }),
      })) })
      return
    }
    m = /^\/segment\/rep\/(\d+)\/(\d{4}-\d{2}-\d{2})$/.exec(p)
    if (m) {
      const app = APPS.find(a => a.id === m![1])!
      const lines = ['Date\tApp Name\tApp Apple Identifier\tEvent\tPage Type\tSource Type\tEngagement Type\tDevice\tPlatform Version\tTerritory\tCounts\tUnique Counts']
      for (const c of COUNTRIES) {
        const s = seen(app, c, m[2]!)
        const half = Math.floor(s.impressions / 2)
        lines.push(`${m[2]}\t${app.name}\t${app.id}\tImpression\tNo page\tApp Store search\t\tiPhone\tiOS 19\t${c.cc}\t${half}\t${half}`)
        lines.push(`${m[2]}\t${app.name}\t${app.id}\tImpression\tNo page\tApp Store browse\t\tiPhone\tiOS 19\t${c.cc}\t${s.impressions - half}\t1`)
        lines.push(`${m[2]}\t${app.name}\t${app.id}\tPage view\tProduct page\tApp Store search\t\tiPhone\tiOS 19\t${c.cc}\t${s.pageViews}\t1`)
        lines.push(`${m[2]}\t${app.name}\t${app.id}\tPage view\tStore sheet\tApp referrer\t\tiPhone\tiOS 19\t${c.cc}\t999\t1`)
      }
      res.end(zlib.gzipSync(lines.join('\n'))); return
    }

    // ── Google sign-in ──
    if (p === '/token') {
      const form = new URLSearchParams(text)
      if (form.get('grant_type') === 'authorization_code' && form.get('code') !== 'good-code') { json(400, { error: 'invalid_grant', error_description: 'Bad code' }); return }
      if (form.get('grant_type') === 'urn:ietf:params:oauth:grant-type:jwt-bearer') {
        // A service account: the assertion must be signed by the key Google has for it, and ask for Analytics.
        const [h, c, sig] = (form.get('assertion') ?? '').split('.')
        const claims = JSON.parse(Buffer.from(c ?? '', 'base64url').toString('utf8') || '{}') as { iss?: string; scope?: string }
        const ok = !!saPublicKey && !!sig && crypto.verify('RSA-SHA256', Buffer.from(`${h}.${c}`), saPublicKey, Buffer.from(sig, 'base64url'))
        if (!ok || claims.iss !== 'dashboard@the-basic-sudoku.iam.gserviceaccount.com' || claims.scope !== 'https://www.googleapis.com/auth/analytics.readonly') {
          json(400, { error: 'invalid_grant', error_description: 'Invalid JWT Signature.' }); return
        }
        json(200, { access_token: 'access-1', expires_in: 3600 }); return
      }
      json(200, { access_token: 'access-1', expires_in: 3600, ...(form.get('grant_type') === 'authorization_code' ? { refresh_token: 'refresh-1' } : {}) })
      return
    }

    // ── Google Analytics (Firebase) ──
    if (p.startsWith('/v1beta/')) {
      if (req.headers.authorization !== 'Bearer access-1') { json(401, { error: { message: 'Request had invalid authentication credentials.' } }); return }
      if (p === '/v1beta/accountSummaries') { json(200, { accountSummaries: [{ propertySummaries: [{ property: 'properties/555', displayName: 'the-basic-sudoku' }] }] }); return }
      if (p === '/v1beta/properties/555/dataStreams') {
        json(200, { dataStreams: [
          { name: 'properties/555/dataStreams/901', displayName: 'Sudoku iOS', type: 'IOS_APP_DATA_STREAM', iosAppStreamData: { bundleId: 'com.example.sudoku' } },
          { name: 'properties/555/dataStreams/902', displayName: 'Sudoku Android', type: 'ANDROID_APP_DATA_STREAM', androidAppStreamData: { packageName: 'org.other.sudoku' } },
          { name: 'properties/555/dataStreams/903', displayName: 'Website', type: 'WEB_DATA_STREAM', webStreamData: { defaultUri: 'https://x' } },
        ] })
        return
      }
      if (p === '/v1beta/properties/555:runReport') {
        gaCalls++
        const b = JSON.parse(text) as { cohortSpec: { cohorts: { name: string; dateRange: { startDate: string } }[]; cohortsRange: { endOffset: number } }; dimensionFilter?: { filter: { fieldName: string; stringFilter: { value: string } } }; dateRanges?: unknown }
        if (b.dateRanges) { json(400, { error: { message: 'dateRanges must be unspecified in a cohort request' } }); return }
        const stream = b.dimensionFilter?.filter.fieldName === 'streamId' ? b.dimensionFilter.filter.stringFilter.value : 'all'
        const yesterday = isoDaysAgo(1)
        const rows: unknown[] = []
        for (const c of b.cohortSpec.cohorts) {
          for (let n = 0; n <= b.cohortSpec.cohortsRange.endOffset; n++) {
            const on = new Date(Date.parse(`${c.dateRange.startDate}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10)
            if (on > yesterday) break
            const streams = stream === 'all' ? ['901', '902'] : [stream]
            const active = streams.reduce((t, st) => t + gaActive(st, c.dateRange.startDate, n), 0)
            const total = streams.reduce((t, st) => t + gaUsers(st, c.dateRange.startDate), 0)
            rows.push({ dimensionValues: [{ value: c.name }, { value: String(n).padStart(4, '0') }], metricValues: [{ value: String(active) }, { value: String(total) }] })
          }
        }
        json(200, { dimensionHeaders: [{ name: 'cohort' }, { name: 'cohortNthDay' }], rows })
        return
      }
    }

    // ── AdMob ──
    if (p.startsWith('/v1/accounts')) {
      if (req.headers.authorization !== 'Bearer access-1') { json(401, { error: { message: 'Request had invalid authentication credentials.' } }); return }
      if (p === '/v1/accounts') { json(200, { account: [{ name: 'accounts/pub-1', publisherId: 'pub-1', currencyCode: 'EUR', reportingTimeZone: 'Europe/Madrid' }] }); return }
      if (p === '/v1/accounts/pub-1/apps') {
        json(200, { apps: AD_APPS.map(a => ({ appId: a.id, platform: a.platform, manualAppInfo: { displayName: a.name }, ...(a.storeId ? { linkedAppInfo: { appStoreId: a.storeId, displayName: a.name } } : {}) })) })
        return
      }
      if (p === '/v1/accounts/pub-1/adUnits') {
        json(200, { adUnits: AD_APPS.flatMap(a => a.units.map(un => ({ adUnitId: un.id, appId: a.id, displayName: un.name, adFormat: un.format }))) })
        return
      }
      if (p === '/v1/accounts/pub-1/networkReport:generate') {
        const spec = (JSON.parse(text) as { reportSpec: { dateRange: { startDate: { year: number; month: number; day: number }; endDate: { year: number; month: number; day: number } } } }).reportSpec
        const iso = (d: { year: number; month: number; day: number }) => `${d.year}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}`
        const out: unknown[] = [{ header: {} }]
        for (let d = iso(spec.dateRange.startDate); d <= iso(spec.dateRange.endDate); d = new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10)) {
          for (const a of AD_APPS) for (const [ui, un] of a.units.entries()) for (const c of COUNTRIES) {
            const x = adDay(Number(a.id.slice(-2)) + ui, c.share, un.ecpm, d)
            if (!x || !x.impressions) continue
            out.push({ row: {
              dimensionValues: { DATE: { value: d.replace(/-/g, '') }, APP: { value: a.id, displayLabel: a.name }, AD_UNIT: { value: un.id, displayLabel: un.name }, COUNTRY: { value: c.cc }, FORMAT: { value: un.format }, PLATFORM: { value: a.platform } },
              // The account's currency is EUR: AdMob states earnings in it.
              metricValues: { ESTIMATED_EARNINGS: { microsValue: String(Math.round(x.revenue * RATES['EUR']! * 1e6)) }, IMPRESSIONS: { integerValue: String(x.impressions) }, CLICKS: { integerValue: String(x.clicks) }, AD_REQUESTS: { integerValue: String(x.requests) }, MATCHED_REQUESTS: { integerValue: String(x.matched) } },
            } })
          }
        }
        out.push({ footer: { matchingRowCount: String(out.length - 1) } })
        json(200, out); return
      }
    }

    // ── Apple Ads ──
    if (p === '/apple-token') {
      const form = new URLSearchParams(text)
      const jwt = (form.get('client_secret') ?? '').split('.')
      let good = false
      try {
        const claims = JSON.parse(Buffer.from(jwt[1] ?? '', 'base64url').toString()) as { sub?: string; iss?: string; aud?: string }
        const header = JSON.parse(Buffer.from(jwt[0] ?? '', 'base64url').toString()) as { alg?: string; kid?: string }
        good = header.alg === 'ES256' && header.kid === 'KEY-1' && claims.sub === 'SEARCHADS.client-1' && claims.iss === 'SEARCHADS.team-1' && claims.aud === 'https://appleid.apple.com'
          && form.get('grant_type') === 'client_credentials' && form.get('scope') === 'searchadsorg' && form.get('client_id') === 'SEARCHADS.client-1'
          && crypto.verify('sha256', Buffer.from(`${jwt[0]}.${jwt[1]}`), { key: applePublicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(jwt[2] ?? '', 'base64url'))
      } catch { good = false }
      if (!good) { json(400, { error: 'invalid_client' }); return }
      json(200, { access_token: 'apple-access', token_type: 'Bearer', expires_in: 3600 }); return
    }
    if (p === '/v1/acls' || p.startsWith('/v1/ad-accounts') || p.startsWith('/v1/reports/apps/')) {
      if (req.headers.authorization !== 'Bearer apple-access') { json(401, { error: { errors: [{ message: 'unauthorized' }] } }); return }
      if (p === '/v1/acls') { json(200, { result: { acls: [{ adAccount: { id: 777, name: 'Loklo Games', orgId: 1 }, roles: ['API Account Read Only'] }] } }); return }
      if (req.headers['x-ap-context'] !== 'adAccountId=777') { json(400, { error: { errors: [{ message: 'missing X-AP-Context' }] } }); return }
      if (p === '/v1/ad-accounts/777') { json(200, { result: { id: 777, name: 'Loklo Games', currency: 'EUR', timezone: 'America/Chicago' } }); return }
      const b = JSON.parse(text) as { timeRange: { start: string; end: string; granularity: string }; groupBy?: string[]; filters?: { field: string; value: string }[]; pagination: { offset: number; pageSize: number } }
      const days: string[] = []
      for (let d = b.timeRange.start; d <= b.timeRange.end; d = new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10)) days.push(d)
      const money = (v: number) => ({ amount: v.toFixed(2), currency: 'EUR' })
      if (p === '/v1/reports/apps/campaigns/query') {
        const rows = PROMO.map(c => ({
          metadata: { id: c.id, name: c.name, promotedObjectType: 'APPSTORE_APP', promotedObjectId: c.app, promotedObject: { name: c.appName }, displayStatus: 'RUNNING' },
          granularMetrics: days.flatMap(d => c.ccs.map(cc => {
            const x = promoDay(c.id, cc, d)
            return x ? { date: d, countryOrRegion: cc, localSpend: money(x.spend * RATES['EUR']!), impressions: x.impressions, taps: x.taps, totalInstalls: x.installs, totalNewDownloads: x.newDownloads, totalRedownloads: x.redownloads } : null
          }).filter(Boolean)),
        }))
        // One campaign a page, so the paging is exercised.
        const page = rows.slice(b.pagination.offset, b.pagination.offset + 1)
        json(200, { result: { rows: page }, pagination: { totalCount: rows.length, offset: b.pagination.offset, pageSize: 1 } }); return
      }
      if (p === '/v1/reports/apps/keywords/query') {
        const c = PROMO.find(x => String(x.id) === b.filters?.find(f => f.field === 'campaignId')?.value)
        if (!c) { json(400, { error: { errors: [{ message: 'campaignId filter is required' }] } }); return }
        const rows = c.keywords.map((k, ki) => ({
          metadata: { id: k.id, text: k.text, matchType: k.matchType, campaignId: c.id, adGroupId: 1 },
          granularMetrics: days.map(d => {
            const x = promoDay(c.id, 'US', d)
            return x ? { date: d, localSpend: money(x.spend * RATES['EUR']! / (ki + 2)), impressions: x.impressions, taps: x.taps, totalInstalls: x.installs } : null
          }).filter(Boolean),
        }))
        json(200, { result: { rows }, pagination: { totalCount: rows.length, offset: 0, pageSize: 1000 } }); return
      }
    }

    // ── Meta Marketing API ──
    if (p.startsWith('/v26.0/')) {
      if (req.headers.authorization !== 'Bearer meta-system-user-token-abcd') { json(400, { error: { message: 'Invalid OAuth access token - Cannot parse access token', type: 'OAuthException', code: 190 } }); return }
      const route = p.slice('/v26.0'.length)
      if (route === '/me/adaccounts') { json(200, { data: [{ account_id: '1049', id: 'act_1049', name: 'Dangood Games' }] }); return }
      if (route === '/act_55555') { json(400, { error: { message: '(#200) Ad account owner has NOT grant ads_management or ads_read permission', type: 'OAuthException', code: 200, error_subcode: 1815694 } }); return }
      if (route === '/act_1049') { json(200, { name: 'Dangood Games', currency: 'MXN', timezone_name: 'America/Mexico_City', account_status: 1, id: 'act_1049' }); return }
      if (route === '/act_1049/campaigns') { json(200, { data: META.map(c => ({ id: c.id, name: c.name, effective_status: 'ACTIVE', objective: 'OUTCOME_APP_PROMOTION' })) }); return }
      if (route === '/act_1049/adsets') { json(200, { data: META.map(c => ({ campaign_id: c.id, promoted_object: { application_id: c.fbApp, ...(c.store ? { object_store_url: c.store } : {}) } })) }); return }
      if (route === '/act_1049/insights') {
        const tr = JSON.parse(u.searchParams.get('time_range') ?? '{}') as { since: string; until: string }
        if (u.searchParams.get('breakdowns') !== 'country' || u.searchParams.get('time_increment') !== '1') { json(400, { error: { message: 'expected daily rows by country', code: 100 } }); return }
        const rows: unknown[] = []
        for (let d = tr.since; d <= tr.until; d = new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10)) {
          for (const c of META) for (const cc of c.ccs) {
            const x = metaDay(c.id, cc, d)
            if (!x) continue
            rows.push({
              campaign_id: c.id, campaign_name: c.name, date_start: d, date_stop: d, country: cc,
              spend: x.spend.toFixed(2), impressions: String(x.impressions), clicks: String(x.clicks),
              actions: [
                { action_type: 'link_click', value: String(x.clicks) },
                ...(x.installs ? [{ action_type: 'mobile_app_install', value: String(x.installs) }, { action_type: 'omni_app_install', value: String(x.installs) }] : []),
              ],
            })
          }
        }
        // Twenty rows a page, so the paging link is followed.
        const after = Number(u.searchParams.get('after') ?? 0)
        const page = rows.slice(after, after + 20)
        const next = new URL(`${self()}${p}`)
        u.searchParams.forEach((v, k) => next.searchParams.set(k, v))
        next.searchParams.set('after', String(after + 20))
        json(200, { data: page, ...(after + 20 < rows.length ? { paging: { next: next.toString() } } : {}) }); return
      }
      json(400, { error: { message: `Unsupported get request: ${route}`, code: 100 } }); return
    }

    // ── Unity Ads ──
    m = /^\/stats\/v1\/operate\/organizations\/(.+)$/.exec(p)
    if (m) {
      if (m[1] !== 'org-core-1') { json(404, { errors: [{ msg: 'organization not found' }] }); return }
      // The real service answers a key sent both ways with a bare, empty 400.
      if (req.headers['authorization'] && u.searchParams.get('apikey')) { res.writeHead(400); res.end(); return }
      if (u.searchParams.get('apikey') !== 'unity-key-1234') { json(400, { errors: [{ msg: 'access token required' }] }); return }
      const start = (u.searchParams.get('start') ?? '').slice(0, 10), end = (u.searchParams.get('end') ?? '').slice(0, 10)
      const lines = ['timestamp,source_game_id,source_name,country,platform,placement,adrequest_count,available_sum,start_count,view_count,revenue_sum']
      for (let d = start; d < end; d = new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10)) {
        for (const g of UNITY_GAMES) for (const [pi, pl] of g.placements.entries()) for (const c of COUNTRIES) {
          const x = adDay(Number(g.id.slice(-2)) + pi + 50, c.share, pl.ecpm, d)
          if (!x) continue
          lines.push(`${d}T00:00:00.000Z,${g.id},"${g.name}",${c.cc},${g.platform},${pl.id},${x.requests},${x.matched},${x.impressions},${x.impressions - 3},${x.revenue}`)
        }
      }
      res.setHeader('content-type', 'text/csv'); res.end(lines.join('\n')); return
    }

    json(404, { errors: [{ detail: `the fake has no ${req.method} ${p}` }] })
  })
}

// ── The real server ──────────────────────────────────────────────────────────

async function freePort(): Promise<number> {
  const s = net.createServer()
  await new Promise<void>(r => s.listen(0, '127.0.0.1', r))
  const port = (s.address() as net.AddressInfo).port
  await new Promise<void>(r => s.close(() => r()))
  return port
}

async function boot(env: Record<string, string>, port: number): Promise<ChildProcess> {
  const child = spawn(process.execPath, [require.resolve('ts-node/dist/bin.js'), '--transpile-only', 'src/index.ts'], {
    cwd: SERVER_DIR, env: { ...process.env, ...env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  const lines: string[] = []
  child.stdout!.on('data', (c: Buffer) => { lines.push(c.toString()); if (process.env['VERBOSE']) process.stdout.write(c) })
  child.stderr!.on('data', (c: Buffer) => { lines.push(c.toString()); if (process.env['VERBOSE']) process.stderr.write(c) })
  for (let i = 0; i < 120; i++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/api/app-store`)).ok) return child } catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, 500))
  }
  child.kill()
  throw new Error(`the server did not come up:\n${lines.join('').slice(-2000)}`)
}

interface M { downloads: number; iap: number; proceeds: number; impressions: number | null; pageViews: number | null; adRevenue: number; adImpressions: number; adRequests: number; spend: number; paidImpressions: number; paidTaps: number; paidInstalls: number }
interface Slice { key: string; label: string; sub?: string; network?: string; spend: number; installs: number; taps: number }
interface Report {
  from: string; to: string; prevFrom: string; prevTo: string; days: number; currency: string; approx: boolean
  apps: { id: string; name: string; store: boolean; networks: string[]; promoted: string[] }[]
  totals: M; prev: M; series: (M & { key: string })[]
  byApp: { id: string; name: string; totals: M; series: M[] }[]
  byCountry: { code: string; downloads: number; proceeds: number; impressions: number | null; adRevenue: number; spend: number; paidInstalls: number }[]
  promo: { byNetwork: Slice[]; byCampaign: Slice[]; byKeyword: Slice[] | null }
  bySource: { source: string; impressions: number; pageViews: number }[] | null
  ads: { byNetwork: { key: string; revenue: number; impressions: number }[]; byUnit: { key: string; label: string; revenue: number }[]; byFormat: { key: string }[]; byPlatform: { key: string }[] }
}

async function main(): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-apps-'))
  let url = ''
  const f = await fake(() => url)
  url = f.url
  const port = SERVE ? 3001 : await freePort()
  const base = `http://127.0.0.1:${port}`
  const server = await boot({
    CACHE_DIR: dir, ASC_API: f.url, ITUNES_API: f.url, ADMOB_API: f.url, UNITY_ADS_API: f.url, GOOGLE_TOKEN_URL: `${f.url}/token`, FX_API: `${f.url}/fx`,
    APPLE_ADS_API: f.url, APPLE_ADS_TOKEN_URL: `${f.url}/apple-token`, META_GRAPH_API: f.url,
    GA_DATA_API: f.url, GA_ADMIN_API: f.url,
    OPENWEATHER_API_KEY: 'x', OLLAMA_URL: 'http://127.0.0.1:9',
  }, port)

  const api = async <T,>(method: string, route: string, body?: unknown): Promise<{ status: number; data: T }> => {
    const res = await fetch(`${base}${route}`, { method, redirect: 'manual', headers: body ? { 'content-type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined })
    const textBody = await res.text()
    let data: unknown = textBody
    try { data = JSON.parse(textBody) } catch { /* a page */ }
    return { status: res.status, data: data as T }
  }
  const report = async (qs: string) => (await api<Report>('GET', `/api/app-store/report?${qs}`)).data
  const waitFor = async (what: string, ok: () => Promise<boolean>) => {
    for (let i = 0; i < 120; i++) { if (await ok()) return; await new Promise(r => setTimeout(r, 2500)) }
    throw new Error(`timed out waiting for ${what}`)
  }

  try {
    console.log('\nConnecting')
    const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string
    const saved = await api<{ configured: boolean; error?: string }>('POST', '/api/app-store/config', { issuerId: 'issuer-1', keyId: 'ABCDEF1234', vendorNumber: '87654321', privateKey: pem })
    check('the App Store key is accepted', saved.status === 200 && saved.data.configured, JSON.stringify(saved.data).slice(0, 200))

    const badUnity = await api<{ error?: string }>('POST', '/api/app-store/unity', { orgId: 'org-core-1', apiKey: 'wrong' })
    check('a wrong Unity key is refused with a sentence', badUnity.status === 400 && /key/i.test(badUnity.data.error ?? ''), JSON.stringify(badUnity.data))
    const unity = await api<{ ads: { unity: { connected: boolean; keyTail: string } } }>('POST', '/api/app-store/unity', { orgId: 'org-core-1', apiKey: 'unity-key-1234' })
    check('the right Unity key is saved, and only its tail is sent back', unity.status === 200 && unity.data.ads.unity.connected && unity.data.ads.unity.keyTail === '1234' && !JSON.stringify(unity.data).includes('unity-key-1234'))

    const noApp = await api<string>('GET', '/api/app-store/admob/oauth/start')
    check('AdMob sign-in without a Google app says so', noApp.status === 400 && /Google app/i.test(String(noApp.data)))
    await api('POST', '/api/app-store/admob/app', { clientId: 'abc.apps.googleusercontent.com', clientSecret: 'shh' })
    const start = await fetch(`${base}/api/app-store/admob/oauth/start`, { redirect: 'manual' })
    const loc = new URL(start.headers.get('location') ?? 'http://x')
    check('the sign-in goes to Google asking for AdMob, read-only, offline', loc.hostname === 'accounts.google.com' && loc.searchParams.get('scope') === 'https://www.googleapis.com/auth/admob.readonly' && loc.searchParams.get('access_type') === 'offline')
    const stray = await api<string>('GET', '/api/app-store/admob/oauth/callback?code=good-code&state=not-ours')
    check('a callback this dashboard did not start connects nothing', stray.status === 400)
    const back = await api<string>('GET', `/api/app-store/admob/oauth/callback?code=good-code&state=${loc.searchParams.get('state')}`)
    check('the real callback connects the AdMob account', back.status === 200 && /pub-1/.test(String(back.data)), String(back.data).slice(0, 200))

    const key = await api<{ appleAds: { publicKey: string; connected: boolean } }>('POST', '/api/app-store/apple-ads/key')
    applePublicKey = key.data.appleAds.publicKey
    check('a key pair for Apple Ads is made here, and only the public half is shown', /BEGIN PUBLIC KEY/.test(applePublicKey) && !JSON.stringify(key.data).includes('PRIVATE') && !key.data.appleAds.connected)
    const badApple = await api<{ error?: string }>('POST', '/api/app-store/apple-ads', { clientId: 'SEARCHADS.client-1', teamId: 'SEARCHADS.team-1', keyId: 'WRONG' })
    check('wrong Apple Ads ids are refused with a sentence', badApple.status === 400 && /did not accept/i.test(badApple.data.error ?? ''), JSON.stringify(badApple.data))
    const apple = await api<{ appleAds: { connected: boolean; adAccountName: string; currency: string } }>('POST', '/api/app-store/apple-ads', { clientId: 'SEARCHADS.client-1', teamId: 'SEARCHADS.team-1', keyId: 'KEY-1' })
    check('the right ids connect Apple Ads, to the account the key can see', apple.status === 200 && apple.data.appleAds.connected && apple.data.appleAds.adAccountName === 'Loklo Games' && apple.data.appleAds.currency === 'EUR', JSON.stringify(apple.data).slice(0, 300))

    const badMeta = await api<{ error?: string }>('POST', '/api/app-store/meta-ads', { token: 'meta-wrong-token-0000000000' })
    check('a wrong Meta token is refused with a sentence', badMeta.status === 400 && /did not accept the token/i.test(badMeta.data.error ?? ''), JSON.stringify(badMeta.data))
    const metaRefused = await api<{ error?: string }>('POST', '/api/app-store/meta-ads', { token: 'meta-system-user-token-abcd', adAccountId: 'act_55555' })
    check('an ad account the token may not read is refused with Meta\'s own words and the accounts it can see',
      metaRefused.status === 400 && /may not read that ad account/.test(metaRefused.data.error ?? '') && /NOT grant/.test(metaRefused.data.error ?? '') && /code 200\/1815694/.test(metaRefused.data.error ?? '') && /act_1049/.test(metaRefused.data.error ?? ''), JSON.stringify(metaRefused.data))
    const meta = await api<{ metaAds: { connected: boolean; adAccountId: string; adAccountName: string; currency: string; tokenTail: string } }>('POST', '/api/app-store/meta-ads', { token: 'meta-system-user-token-abcd', adAccountId: 'act_1049' })
    check('the right Meta token connects the ad account, and only its tail is sent back',
      meta.status === 200 && meta.data.metaAds.connected && meta.data.metaAds.adAccountId === '1049' && meta.data.metaAds.currency === 'MXN' && meta.data.metaAds.tokenTail === 'abcd' && !JSON.stringify(meta.data).includes('system-user-token'), JSON.stringify(meta.data).slice(0, 300))

    console.log('\nReading')
    await api('POST', '/api/app-store/sync')
    interface View { syncing: boolean; lastRun: { ok: boolean; detail: string } | null; salesDaysRead: number; apps: { id: string; name: string; hidden: boolean }[]; yesterday: { downloads: number; apps: number }; ads: { syncing: boolean; admob: { lastRun: { ok: boolean; detail: string } | null }; unity: { lastRun: { ok: boolean; detail: string } | null } }; appleAds: { syncing: boolean; lastRun: { ok: boolean; detail: string } | null }; metaAds: { syncing: boolean; lastRun: { ok: boolean; detail: string } | null; installTypes: string[]; unlinked: { id: string }[] } }
    let view!: View
    await waitFor('the first read', async () => {
      view = (await api<View>('GET', '/api/app-store')).data
      if (!view?.ads) return false                                  // the rate limiter answered
      return !view.syncing && !view.ads.syncing && !!view.lastRun && view.salesDaysRead > 300 && !!view.ads.admob.lastRun && !!view.ads.unity.lastRun
        && !view.appleAds.syncing && !!view.appleAds.lastRun && !view.metaAds.syncing && !!view.metaAds.lastRun
    })
    check('the App Store read succeeds', view.lastRun?.ok === true, view.lastRun?.detail)
    check('an app that refuses analytics is named, and costs the others nothing', /analytics for Focus Flow failed/.test(view.lastRun?.detail ?? ''), view.lastRun?.detail)
    check('AdMob read succeeds', view.ads.admob.lastRun?.ok === true, view.ads.admob.lastRun?.detail)
    check('Unity Ads read succeeds', view.ads.unity.lastRun?.ok === true, view.ads.unity.lastRun?.detail)
    check('Apple Ads read succeeds, keywords included', view.appleAds.lastRun?.ok === true && /keyword rows/.test(view.appleAds.lastRun.detail) && !/failed/.test(view.appleAds.lastRun.detail), view.appleAds.lastRun?.detail)
    check('Meta read succeeds and says which install type it counted, and which campaign has no store link',
      view.metaAds.lastRun?.ok === true && view.metaAds.installTypes.includes('omni_app_install') && view.metaAds.unlinked.length === 1 && view.metaAds.unlinked[0]!.id === '1200002', JSON.stringify(view.metaAds))

    console.log('\nThe report')
    const to = ptDaysAgo(3), from = ptDaysAgo(9)                       // seven days, all with every source
    const dates: string[] = []
    for (let d = from; d <= to; d = new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10)) dates.push(d)
    const live = APPS.filter(a => a.scale)
    const sum = <T,>(items: T[], f: (t: T) => number) => items.reduce((n, t) => n + f(t), 0)
    const expDownloads = (apps = live, ccs = COUNTRIES, ds = dates) => sum(ds, d => sum(apps, a => sum(ccs, c => sales(a, c, d).downloads)))
    const expProceeds = (apps = live, ccs = COUNTRIES, ds = dates) => sum(ds, d => sum(apps, a => sum(ccs, c => sales(a, c, d).iap * c.price / RATES[c.cur]!)))
    const expAdmob = (apps: readonly typeof AD_APPS[number][] = AD_APPS, ccs = COUNTRIES, unit?: string) => sum(dates, d => sum([...apps], a => sum([...a.units.entries()].filter(([, un]) => !unit || un.id === unit), ([ui, un]) => sum(ccs, c => adDay(Number(a.id.slice(-2)) + ui, c.share, un.ecpm, d)!.revenue))))
    const expUnity = (games = UNITY_GAMES, ccs = COUNTRIES) => sum(dates, d => sum(games, g => sum([...g.placements.entries()], ([pi, pl]) => sum(ccs, c => adDay(Number(g.id.slice(-2)) + pi + 50, c.share, pl.ecpm, d)!.revenue))))

    const all = await report(`from=${from}&to=${to}`)
    check('seven days, compared with the seven before', all.days === 7 && all.prevTo < all.from && all.series.length === 7, `${all.prevFrom}..${all.prevTo}`)
    check('downloads add up', all.totals.downloads === expDownloads(), `${all.totals.downloads} vs ${expDownloads()}`)
    check('sales in four currencies come to one figure in dollars, marked approximate', near(all.totals.proceeds, expProceeds(), 0.05) && all.approx && all.currency === 'USD', `${all.totals.proceeds} vs ${expProceeds().toFixed(2)}`)
    check('impressions and product page views add up (other page types left out)', all.totals.impressions === expDownloads() * 40 && all.totals.pageViews === expDownloads() * 6, `${all.totals.impressions} / ${all.totals.pageViews}`)
    check('ad revenue is AdMob (from euros) plus Unity', near(all.totals.adRevenue, expAdmob() + expUnity(), 0.1), `${all.totals.adRevenue} vs ${(expAdmob() + expUnity()).toFixed(2)}`)
    check('the days of the series add up to the total', sum(all.series, s => s.downloads) === all.totals.downloads && near(sum(all.series, s => s.adRevenue), all.totals.adRevenue, 0.1))
    check('each app carries its own line, and the lines add up to the chart', all.byApp.every(a => a.series.length === all.series.length) && all.series.every((s, i) => sum(all.byApp, a => a.series[i]!.downloads) === s.downloads && near(sum(all.byApp, a => a.series[i]!.adRevenue + a.series[i]!.proceeds), s.adRevenue + s.proceeds, 0.1)))
    check('the stretch before has its own figures', all.prev.downloads > 0 && all.prev.downloads !== all.totals.downloads)
    const sudoku = all.byApp.find(a => a.name === 'Sudoku Zen')
    check('AdMob (by store id) and Unity (by name) both join the App Store app', !!sudoku && near(sudoku.totals.adRevenue, expAdmob([AD_APPS[0]]) + expUnity([UNITY_GAMES[0]!]), 0.1) && sudoku.totals.downloads === expDownloads([APPS[0]!]), JSON.stringify(sudoku?.totals))
    const android = all.apps.find(a => a.name === 'Sudoku Zen Android')
    check('an ad app with no App Store twin stands as its own app', !!android && !android.store && android.id.startsWith('ad:'))
    check('where it was seen is split by source', all.bySource?.length === 2 && all.bySource[0]!.source === 'App Store search' && sum(all.bySource, s => s.impressions) === all.totals.impressions, JSON.stringify(all.bySource))
    check('countries are listed with downloads, sales and ads', all.byCountry[0]?.code === 'US' && all.byCountry.length === 4 && sum(all.byCountry, c => c.downloads) === all.totals.downloads && near(sum(all.byCountry, c => c.adRevenue), all.totals.adRevenue, 0.1))
    check('ads are split by network, unit, format and platform', all.ads.byNetwork.length === 2 && all.ads.byUnit.length === 7 && all.ads.byFormat.length >= 3 && all.ads.byPlatform.length === 2, `${all.ads.byNetwork.length}/${all.ads.byUnit.length}/${all.ads.byFormat.length}/${all.ads.byPlatform.length}`)

    console.log('\nAd spend')
    const expApple = (camps = PROMO, ccs?: string[]) => sum(dates, d => sum(camps, c => sum(c.ccs.filter(cc => !ccs || ccs.includes(cc)), cc => promoDay(c.id, cc, d)!.spend)))
    const expApplePart = (f: 'taps' | 'installs' | 'impressions', camps = PROMO, ccs?: string[]) => sum(dates, d => sum(camps, c => sum(c.ccs.filter(cc => !ccs || ccs.includes(cc)), cc => promoDay(c.id, cc, d)![f])))
    const expMeta = (camps = META, ccs?: string[]) => sum(dates, d => sum(camps, c => sum(c.ccs.filter(cc => !ccs || ccs.includes(cc)), cc => metaDay(c.id, cc, d)!.spend))) / RATES['MXN']!
    const expMetaPart = (f: 'clicks' | 'installs' | 'impressions', camps = META, ccs?: string[]) => sum(dates, d => sum(camps, c => sum(c.ccs.filter(cc => !ccs || ccs.includes(cc)), cc => metaDay(c.id, cc, d)![f])))
    check('spend is Apple Ads (from euros) plus Meta (from pesos)', near(all.totals.spend, expApple() + expMeta(), 0.1), `${all.totals.spend} vs ${(expApple() + expMeta()).toFixed(2)}`)
    check('…and so are taps/clicks, impressions and installs, Meta\'s installs counted once',
      all.totals.paidTaps === expApplePart('taps') + expMetaPart('clicks') && all.totals.paidImpressions === expApplePart('impressions') + expMetaPart('impressions')
      && all.totals.paidInstalls === expApplePart('installs') + expMetaPart('installs'), `${all.totals.paidInstalls} vs ${expApplePart('installs') + expMetaPart('installs')}`)
    const byNet = Object.fromEntries(all.promo.byNetwork.map(s => [s.key, s]))
    check('spend is split by network', all.promo.byNetwork.length === 2 && near(byNet['appleads']!.spend, expApple(), 0.1) && near(byNet['meta']!.spend, expMeta(), 0.1), JSON.stringify(all.promo.byNetwork))
    check('…by campaign, each joined to its app (Meta by the App Store link in its ad set)',
      all.promo.byCampaign.length === 4 && near(all.promo.byCampaign.find(c => c.key === 'appleads:901')!.spend, expApple([PROMO[0]!]), 0.1)
      && near(all.byApp.find(a => a.name === 'Sudoku Zen')!.totals.spend, expApple([PROMO[0]!]) + expMeta([META[0]!]), 0.1)
      && near(all.byApp.find(a => a.name === 'Word Garden')!.totals.spend, expApple([PROMO[1]!]), 0.1)
      && all.apps.find(a => a.name === 'Sudoku Zen')?.promoted.length === 2, JSON.stringify(all.promo.byCampaign.map(c => [c.key, c.spend])))
    const loose = all.apps.find(a => a.id === 'ad:meta:fb:9999')
    check('a Meta campaign with no store link stands as its own app, to be combined by hand', !!loose && !loose.store && near(all.byApp.find(a => a.id === 'ad:meta:fb:9999')!.totals.spend, expMeta([META[1]!]), 0.1))
    check('…by keyword (Apple Ads only)', all.promo.byKeyword?.length === 3 && all.promo.byKeyword.every(k => k.network === 'appleads') && all.promo.byKeyword.some(k => k.label === 'sudoku' && /Exact match/.test(k.sub ?? '')), JSON.stringify(all.promo.byKeyword?.slice(0, 2)))
    check('…by country, and the days add up', near(sum(all.byCountry, c => c.spend), all.totals.spend, 0.1) && near(sum(all.series, s => s.spend), all.totals.spend, 0.1) && sum(all.byCountry, c => c.paidInstalls) === all.totals.paidInstalls)
    const oneCamp = await report(`from=${from}&to=${to}&campaigns=meta:1200001`)
    check('one campaign narrows spend, while the campaign table still lists them all', near(oneCamp.totals.spend, expMeta([META[0]!]), 0.05) && oneCamp.promo.byCampaign.length === 4 && oneCamp.totals.downloads === all.totals.downloads && oneCamp.promo.byKeyword?.length === 0)
    const onlyMeta = await report(`from=${from}&to=${to}&networks=meta`)
    check('one network narrows spend to it', near(onlyMeta.totals.spend, expMeta(), 0.05) && onlyMeta.promo.byNetwork.length === 2)
    const mxSpend = await report(`from=${from}&to=${to}&countries=MX`)
    check('one country narrows spend, and keywords step aside', near(mxSpend.totals.spend, expApple(PROMO, ['MX']) + expMeta(META, ['MX']), 0.05) && mxSpend.promo.byKeyword === null)
    const metaLinked = await api<unknown>('POST', '/api/app-store/apps/ad:meta:fb:9999/link', { target: '1000000001' })
    const afterLink = await report(`from=${from}&to=${to}`)
    check('combining that Meta app with Sudoku Zen moves its spend there', metaLinked.status === 200 && !afterLink.apps.some(a => a.id === 'ad:meta:fb:9999')
      && near(afterLink.byApp.find(a => a.name === 'Sudoku Zen')!.totals.spend, expApple([PROMO[0]!]) + expMeta(), 0.1))
    await api('POST', '/api/app-store/apps/ad:meta:fb:9999/link', { target: null })

    console.log('\nNarrowing it')
    const one = await report(`from=${from}&to=${to}&apps=1000000002`)
    check('one app', one.totals.downloads === expDownloads([APPS[1]!]) && near(one.totals.adRevenue, expAdmob([AD_APPS[1]]), 0.05), `${one.totals.downloads} ${one.totals.adRevenue}`)
    check('…while the app table still lists them all', one.byApp.length === all.byApp.length)
    const mx = await report(`from=${from}&to=${to}&countries=MX`)
    const MX = [COUNTRIES[1]!]
    check('one country: downloads, sales, impressions and ads', mx.totals.downloads === expDownloads(live, MX) && near(mx.totals.proceeds, expProceeds(live, MX), 0.05) && mx.totals.impressions === expDownloads(live, MX) * 40 && near(mx.totals.adRevenue, expAdmob(AD_APPS, MX) + expUnity(UNITY_GAMES, MX), 0.05), JSON.stringify(mx.totals))
    check('…while the country table still lists them all, and sources step aside', mx.byCountry.length === 4 && mx.bySource === null)
    const net = await report(`from=${from}&to=${to}&networks=unity`)
    check('one network', near(net.totals.adRevenue, expUnity(), 0.05) && net.totals.downloads === all.totals.downloads && net.ads.byNetwork.length === 2)
    const unitKey = 'admob:ca-app-pub-1/112'
    const unit = await report(`from=${from}&to=${to}&units=${encodeURIComponent(unitKey)}`)
    check('one ad unit', near(unit.totals.adRevenue, expAdmob(AD_APPS, COUNTRIES, 'ca-app-pub-1/112'), 0.05) && unit.ads.byUnit.length === 7, `${unit.totals.adRevenue}`)
    const both = await report(`from=${from}&to=${to}&apps=1000000001&countries=US,DE`)
    check('an app and two countries together', both.totals.downloads === expDownloads([APPS[0]!], [COUNTRIES[0]!, COUNTRIES[2]!]))
    const weeks = await report(`from=${ptDaysAgo(30)}&to=${to}&group=week`)
    check('grouped by week, Monday to Sunday', weeks.series.length >= 4 && weeks.series.length <= 6 && weeks.series.every((s, i) => i === 0 || new Date(`${s.key}T00:00:00Z`).getUTCDay() === 1) && sum(weeks.series, s => s.downloads) === weeks.totals.downloads)
    const months = await report(`from=${ptDaysAgo(70)}&to=${to}&group=month`)
    check('grouped by month', months.series.length >= 3 && months.series.every((s, i) => i === 0 || s.key.endsWith('-01')))
    const backwards = await report(`from=${to}&to=${from}`)
    check('a range given backwards is read forwards', backwards.from === from && backwards.to === to)

    console.log('\nLeaving an app out')
    await api('POST', '/api/app-store/apps/1000000004/hidden', { hidden: true })
    const hid = await api<View>('POST', '/api/app-store/apps/1000000003/hidden', { hidden: true })
    check('hidden apps stay in the list Settings edits, marked', hid.data.apps.filter(a => a.hidden).length === 2 && hid.data.apps.length === 6, `${hid.data.apps.length}`)
    const without = await report(`from=${from}&to=${to}`)
    check('…and leave the report, its totals and its ad revenue', !without.byApp.some(a => a.name === 'Pixel Runner' || a.name === 'Focus Flow') && without.totals.downloads === expDownloads([APPS[0]!, APPS[1]!]) && near(without.totals.adRevenue, expAdmob() + expUnity([UNITY_GAMES[0]!]), 0.1), `${without.totals.downloads}`)
    check('…and the corner pill', hid.data.yesterday.apps === 4, `${hid.data.yesterday.apps}`)
    if (!SERVE) {
      const shown = await api<View>('POST', '/api/app-store/apps/1000000003/hidden', { hidden: false })
      check('showing it again puts it back', shown.data.apps.filter(a => a.hidden).length === 1 && (await report(`from=${from}&to=${to}`)).totals.downloads === expDownloads())
    } else {
      await api('POST', '/api/app-store/apps/1000000003/hidden', { hidden: false })
    }

    console.log('\nCombining apps')
    const runner = all.byApp.find(a => a.name === 'Pixel Runner')
    check('a Unity game named after its project joins its App Store app by bundle id', !!runner && near(runner.totals.adRevenue, expUnity([UNITY_GAMES[1]!]), 0.1) && !all.apps.some(a => a.name.startsWith('Runner (')), JSON.stringify(runner?.totals))
    const linked = await api<{ apps: { id: string; name: string; combined: { id: string; name: string }[] }[]; error?: string }>('POST', `/api/app-store/apps/${encodeURIComponent(android!.id)}/link`, { target: '1000000001' })
    const joined = await report(`from=${from}&to=${to}`)
    const sudoku2 = joined.byApp.find(a => a.name === 'Sudoku Zen')
    check('an ad app combined by hand leaves the list and its figures move to the app it belongs to',
      linked.status === 200 && !joined.apps.some(a => a.id === android!.id) && linked.data.apps.find(a => a.id === '1000000001')?.combined[0]?.id === android!.id
      && !!sudoku2 && near(sudoku2.totals.adRevenue, expAdmob([AD_APPS[0], AD_APPS[2]]) + expUnity([UNITY_GAMES[0]!]), 0.1) && near(joined.totals.adRevenue, all.totals.adRevenue, 0.1), JSON.stringify(sudoku2?.totals))
    const refused = await api<{ error?: string }>('POST', '/api/app-store/apps/1000000001/link', { target: android!.id })
    check('an App Store app cannot be combined into something else', refused.status === 400 && !!refused.data.error)
    await api('POST', `/api/app-store/apps/${encodeURIComponent(android!.id)}/link`, { target: null })
    const split = await report(`from=${from}&to=${to}`)
    check('splitting it off puts it back', split.apps.some(a => a.id === android!.id) && near(split.byApp.find(a => a.name === 'Sudoku Zen')!.totals.adRevenue, sudoku!.totals.adRevenue, 0.1))

    console.log('\nThe summary')
    type Sum = {
      asOf: string; weekday: string
      day: { usual: { revenue: number } | null }
      week: { totals: { downloads: number; proceeds: number; adRevenue: number } }
      month: { from: string; soFar: number; projected: number; daysIn: number; daysTotal: number; goal: number | null }
      notes: { id: string; tone: string; text: string; app?: string }[]
      apps: { id: string; name: string; perDownload: number | null; trend: number[]; lifetime: { downloads: number } | null }[]
      records: { bestDay: { date: string } | null }
    }
    const sm = (await api<Sum>('GET', '/api/app-store/summary')).data
    const wk = await report(`from=${ptDaysAgo(7)}&to=${ptDaysAgo(1)}`)
    check('the week is the report\'s last seven days', sm.asOf === ptDaysAgo(1) && sm.week.totals.downloads === wk.totals.downloads && near(sm.week.totals.adRevenue, wk.totals.adRevenue, 0.05), JSON.stringify(sm.week.totals))
    const mo = await report(`from=${sm.month.from}&to=${sm.asOf}`)
    check('the month so far is the report\'s, and the pace carries it to the end of the month',
      near(sm.month.soFar, mo.totals.proceeds + mo.totals.adRevenue, 0.05) && sm.month.projected >= sm.month.soFar && sm.month.daysIn <= sm.month.daysTotal, JSON.stringify(sm.month))
    check('the newest day has a usual day of the same weekday to stand against', !!sm.day.usual && sm.day.usual.revenue > 0 && sm.weekday.length > 3)
    const stopped = sm.notes.find(n => n.id === 'ads-stopped:1000000002')
    check('an app whose ads stopped is said first', sm.notes[0]?.id === 'ads-stopped:1000000002' && stopped?.tone === 'warn' && /Word Garden has shown no ads/.test(stopped?.text ?? ''), JSON.stringify(sm.notes))
    const spendNote = sm.notes.find(n => n.id === 'spend')
    check('ad spend is one note, naming each network\'s cost per install against what a download earns',
      spendNote?.tone === 'bad' && /Ads cost \$[\d,.]+ this week for [\d,]+ installs \(Apple Ads \$[\d.]+ each, Meta Ads \$[\d.]+ each\); a download earns about/.test(spendNote.text), JSON.stringify(sm.notes))
    const drop = sm.notes.find(n => n.id === 'downloads:1000000003')
    check('a drop in downloads names the app, the size and the country behind it', drop?.tone === 'bad' && /Pixel Runner downloads are down \d+% this week/.test(drop?.text ?? '') && /mostly Mexico/.test(drop?.text ?? '') && drop?.app === '1000000003', JSON.stringify(sm.notes))
    const fill = sm.notes.find(n => n.id === 'fill:unity')
    check('a network filling fewer requests is said with both shares', /Unity Ads filled 64% of ad requests this week, down from 86%/.test(fill?.text ?? ''), JSON.stringify(sm.notes))
    check('an app that only lost its ads gets one note, not two', !sm.notes.some(n => n.id === 'revenue:1000000002'))
    const row = sm.apps.find(a => a.name === 'Sudoku Zen')
    check('each app has a row: what a download is worth, two weeks of days, and its totals since the history starts',
      sm.apps.length === wk.apps.length && !!row && (row.perDownload ?? 0) > 0 && row.trend.length === 14 && (row.lifetime?.downloads ?? 0) > 0 && !!sm.records.bestDay, JSON.stringify(row))
    const goal = await api<{ glance: { attention: string | null } }>('POST', '/api/app-store/goal', { amount: 500 })
    const withGoal = (await api<Sum>('GET', '/api/app-store/summary')).data
    check('a monthly goal is kept and the pill carries the first thing that needs attention', withGoal.month.goal === 500 && goal.data.glance.attention === sm.notes[0]?.text, JSON.stringify(goal.data.glance))
    await api('POST', '/api/app-store/goal', { amount: null })
    check('…and can be taken away', (await api<Sum>('GET', '/api/app-store/summary')).data.month.goal === null)

    console.log('\nThe store pages')
    {
    interface Detail {
      name: string
      listing: { icon: string; rating: { avg: number; count: number; cc: string } | null; live: string | null; next: { version: string; text: string; tone: string } | null; reviews7: number; low7: number }
      ratings: { cc: string; count: number }[]
      reviews: { id: string; rating: number; title: string; reply?: string; territory: string }[]
      stars: number[]; summary: string | null
      versions: { version: string; text: string; tone: string }[]
      stateLog: { version: string; to: string; text: string }[]
      releases: { version: string; date: string }[]
      installs: { installs: number; deletions: number } | null
      sources: { source: string; downloads: number }[] | null
      crashes: { version: string; crashes: number }[] | null
    }
    const detail = async (id: string, days = 30) => (await api<Detail>('GET', `/api/app-store/apps/${id}/detail?days=${days}`)).data
    const zen = await detail('1000000001')
    check('an app has its stars from its biggest storefront, its icon, and the other storefronts beside it',
      zen.listing.rating?.avg === 4.62 && zen.listing.rating.count === 1840 && zen.listing.rating.cc === 'US' && /^https:/.test(zen.listing.icon) && zen.ratings.length === 3, JSON.stringify([zen.listing, zen.ratings]))
    check('its reviews come newest first, with the reply where one was published',
      zen.reviews.length === 3 && zen.reviews[0]?.id === 'rv-2' && /reduced/.test(zen.reviews[0]?.reply ?? '') && !zen.reviews[1]?.reply && zen.stars.join() === '1,1,0,1,0', JSON.stringify(zen.reviews))
    check('Apple\'s own summary of the reviews is kept when the app has one', /fewer ads/.test(zen.summary ?? '') && (await detail('1000000002')).summary === null)
    check('the version on sale and the one waiting are told apart, in words',
      zen.listing.live === '2.4' && zen.listing.next?.version === '2.5' && zen.listing.next.text === 'Waiting for review' && !zen.versions.some(v => v.version === '2.3'), JSON.stringify(zen.versions))
    check('a version that went out inside the history is dated from the installs file',
      zen.releases.length === 1 && zen.releases[0]?.version === '2.4' && zen.releases[0].date === isoDaysAgo(6), JSON.stringify(zen.releases))
    const twoWeeks = await report(`from=${isoDaysAgo(13)}&to=${ptDaysAgo(1)}`)
    check('the report carries that release as a mark for its chart, and only for the apps shown',
      (twoWeeks as unknown as { releases: { app: string; version: string }[] }).releases.some(x => x.app === '1000000001' && x.version === '2.4')
      && (await report(`from=${isoDaysAgo(13)}&to=${ptDaysAgo(1)}&apps=1000000002`) as unknown as { releases: unknown[] }).releases.length === 0)
    const words = await detail('1000000002', 14)
    const runner = await detail('1000000003', 14)
    check('installs and deletions are read from the Standard file once, and Word Garden is deleted far more',
      !!words.installs && !!runner.installs && words.installs.installs > 0 && words.installs.deletions / words.installs.installs > 0.5 && runner.installs.deletions / runner.installs.installs < 0.3, JSON.stringify([words.installs, runner.installs]))
    const srcTotal = (zen.sources ?? []).reduce((n, x) => n + x.downloads, 0)
    const dl14 = await report(`from=${isoDaysAgo(15)}&to=${isoDaysAgo(2)}&apps=1000000001`)
    check('first downloads are split by where they came from, redownloads left out',
      zen.sources?.[0]?.source === 'App Store search' && zen.sources.length === 3 && srcTotal === dl14.totals.downloads, `${srcTotal} vs ${dl14.totals.downloads} ${JSON.stringify(zen.sources)}`)
    check('crashes are counted per version', zen.crashes?.some(c => c.version === '2.4' && c.crashes === 3 * 5) === true && zen.crashes.some(c => c.version === '0.9'), JSON.stringify(zen.crashes))
    const sm2 = (await api<Sum>('GET', '/api/app-store/summary')).data
    const rejected = sm2.notes.find(n => n.id === 'version:1000000003')
    const lowReview = sm2.notes.find(n => n.id === 'review:1000000002')
    check('a rejected version is a warning on the summary, after the ads that stopped',
      rejected?.tone === 'warn' && /Pixel Runner 1\.1: rejected by App Review/.test(rejected.text) && sm2.notes[0]?.id === 'ads-stopped:1000000002', JSON.stringify(sm2.notes))
    check('a one-star review nobody answered is quoted; an answered one is not a note',
      lowReview?.tone === 'bad' && /Word Garden got a 1-star review: “Crashes when I open the daily word”/.test(lowReview.text) && !sm2.notes.some(n => n.id === 'review:1000000001'), JSON.stringify(sm2.notes))
    check('each app\'s row on the summary carries its stars and version; an ad-only app has none',
      (sm2.apps as unknown as { id: string; listing: { rating: { avg: number } | null; live: string | null } | null }[]).every(a => a.id.startsWith('ad:') ? a.listing === null : !!a.listing)
      && (sm2.apps as unknown as { id: string; listing: { live: string | null } | null }[]).find(a => a.id === '1000000003')?.listing?.live === '1.0')
    check('an app that is not an App Store app has no page', (await api('GET', '/api/app-store/apps/ad:admob:ca-app-pub-1~33/detail')).status === 404)
    // Apple moves 2.5 into review; the next read notices and says so.
    sudokuInReview = true
    const before = (await api<View>('GET', '/api/app-store')).data.lastRun
    await api('POST', '/api/app-store/sync')
    await waitFor('the second read', async () => {
      const v = (await api<View & { lastRun: { at?: string } | null }>('GET', '/api/app-store')).data
      return !v.syncing && !v.ads.syncing && JSON.stringify(v.lastRun) !== JSON.stringify(before)
    })
    const after = await detail('1000000001')
    check('a version changing state is noticed on the next read and kept in its history',
      after.listing.next?.text === 'In review' && after.stateLog[0]?.version === '2.5' && after.stateLog[0].to === 'IN_REVIEW' && after.reviews.length === 3, JSON.stringify(after.stateLog))

    }

    console.log('\nRetention')
    {
    interface Pt { day: number; rate: number | null; kept: number; of: number }
    interface Ret { source: string; from: string; to: string; users: number; points: Pt[]; prev: Pt[]; curve: Pt[]; rows: { date: string; users: number; days: (number | null)[] }[]; thin: boolean }
    interface RDetail { retention: Ret | null; retentionOthers: string[] }
    const dayAfter = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10)
    const window = (to: string) => Array.from({ length: 30 }, (_, i) => dayAfter(to, -i))
    const expect = (to: string, day: number, users: (d: string) => number, kept: (d: string, n: number) => number) => {
      let k = 0, of = 0
      for (const d of window(to)) { if (dayAfter(d, day) > to) continue; k += kept(d, day); of += users(d) }
      return of ? k / of : null
    }
    const point = (r: Ret | null | undefined, day: number) => r?.points.find(x => x.day === day)?.rate ?? null

    // Before Firebase: Apple's App Sessions files alone.
    const zen0 = (await api<RDetail>('GET', '/api/app-store/apps/1000000001/detail')).data
    const appleTo = isoDaysAgo(2)
    const zen = APPS[0]!
    const appleD1 = expect(appleTo, 1, d => cohortDevices(zen, d, 0), (d, n) => cohortDevices(zen, d, n))
    const appleD7 = expect(appleTo, 7, d => cohortDevices(zen, d, 0), (d, n) => cohortDevices(zen, d, n))
    check('without Firebase, retention comes from Apple\'s session files, the two territory rows added up',
      zen0.retention?.source === 'apple' && zen0.retention.to === appleTo && near(point(zen0.retention, 1)!, appleD1!, 0.0005) && near(point(zen0.retention, 7)!, appleD7!, 0.0005),
      `${JSON.stringify(zen0.retention?.points)} vs d1 ${appleD1} d7 ${appleD7}`)
    check('a day too recent to measure is a blank, never a zero; the older players with no download date are left out',
      zen0.retention?.rows[0]?.date === appleTo && zen0.retention.rows[0].days[0] === null && zen0.retention.rows[0].users === cohortDevices(zen, appleTo, 0)
      && zen0.retention.rows[5]?.days[0] !== null && point(zen0.retention, 30) === null, JSON.stringify(zen0.retention?.rows.slice(0, 6)))
    const garden = (await api<RDetail>('GET', '/api/app-store/apps/1000000002/detail')).data
    check('each app gets its own curve, and an app that keeps fewer players shows it', !!garden.retention && point(garden.retention, 1)! < point(zen0.retention, 1)!, `${point(garden.retention, 1)} vs ${point(zen0.retention, 1)}`)

    const bad = await api<{ error?: string }>('POST', '/api/app-store/analytics', { serviceAccount: '{ not json' })
    check('a paste that is not the key file is refused with a sentence', bad.status === 400 && /JSON key file/.test(bad.data.error ?? ''), JSON.stringify(bad.data))
    const pair = () => crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
    const real = pair(), other = pair()
    saPublicKey = real.publicKey
    const keyFile = (k: crypto.KeyObject) => JSON.stringify({ type: 'service_account', project_id: 'the-basic-sudoku', private_key_id: 'kid-1', client_email: 'dashboard@the-basic-sudoku.iam.gserviceaccount.com', private_key: k.export({ type: 'pkcs8', format: 'pem' }) })
    const wrong = await api<{ error?: string }>('POST', '/api/app-store/analytics', { serviceAccount: keyFile(other.privateKey) })
    check('a key Google does not know is refused before it is saved', wrong.status === 400 && /refused the service account/i.test(wrong.data.error ?? '') && !fs.existsSync(path.join(dir, 'analytics.json')), JSON.stringify(wrong.data))
    interface AView { analytics: { connected: boolean; how: string; account: string; lastRun: { ok: boolean; detail: string } | null; syncing: boolean; streams: { key: string; platform: string; app: string | null }[] }; streamsFound?: number }
    const ok = await api<AView>('POST', '/api/app-store/analytics', { serviceAccount: keyFile(real.privateKey) })
    check('the service account connects, its app streams are listed (not the website), and both match Sudoku Zen by bundle id',
      ok.status === 200 && ok.data.analytics.connected && ok.data.analytics.how === 'service' && ok.data.streamsFound === 2
      && ok.data.analytics.streams.length === 2 && ok.data.analytics.streams.every(st => st.app === '1000000001'), JSON.stringify(ok.data.analytics ?? ok.data))
    check('the key stays on the volume, readable by the server only, and never reaches the browser',
      (fs.statSync(path.join(dir, 'analytics.json')).mode & 0o777) === 0o600 && !JSON.stringify((await api('GET', '/api/app-store')).data).includes('PRIVATE KEY'))
    let av!: AView
    await waitFor('the Firebase read', async () => { av = (await api<AView>('GET', '/api/app-store')).data; return !!av.analytics?.lastRun && !av.analytics.syncing })
    check('the Firebase read succeeds, one stream at a time', av.analytics.lastRun?.ok === true && /Sudoku iOS: 90 install days/.test(av.analytics.lastRun.detail) && /Sudoku Android/.test(av.analytics.lastRun.detail), av.analytics.lastRun?.detail)

    const gaTo = isoDaysAgo(1)
    const both = (d: string) => gaUsers('901', d) + gaUsers('902', d)
    const bothKept = (d: string, n: number) => gaActive('901', d, n) + gaActive('902', d, n)
    const zen1 = (await api<RDetail>('GET', '/api/app-store/apps/1000000001/detail')).data
    const gaD1 = expect(gaTo, 1, both, bothKept), gaD7 = expect(gaTo, 7, both, bothKept)
    check('with Firebase, its numbers win: every player on both stores, day 1 and day 7 as Firebase counted them',
      zen1.retention?.source === 'firebase' && zen1.retention.to === gaTo && near(point(zen1.retention, 1)!, gaD1!, 0.0005) && near(point(zen1.retention, 7)!, gaD7!, 0.0005),
      `${JSON.stringify(zen1.retention?.points)} vs ${gaD1} ${gaD7}`)
    check('…and Apple\'s figure is still offered beside it', zen1.retentionOthers.join() === 'apple')
    check('the stretch before is there to compare with, and the curve runs to day 30', (zen1.retention?.prev.find(x => x.day === 1)?.rate ?? null) !== null && zen1.retention?.curve.length === 31)
    const apple = (await api<{ retention: Ret }>('GET', '/api/app-store/retention?apps=1000000001&source=apple')).data.retention
    check('asking for Apple\'s gives Apple\'s', apple.source === 'apple' && near(point(apple, 1)!, appleD1!, 0.0005))
    type SumRow = { id: string; retention: { d1: number | null; d7: number | null; source: string } | null }
    const rows = (await api<{ apps: SumRow[] }>('GET', '/api/app-store/summary')).data.apps
    check('the summary row carries day 1 and day 7 from the best source', near(rows.find(r => r.id === '1000000001')?.retention?.d1 ?? -1, gaD1!, 0.0005) && rows.find(r => r.id === '1000000002')?.retention?.source === 'apple',
      JSON.stringify(rows.map(r => [r.id, r.retention])))

    const android = ok.data.analytics.streams.find(st => st.platform === 'android')!
    await api('POST', '/api/app-store/analytics/link', { stream: android.key, app: '' })
    const iosOnly = (await api<RDetail>('GET', '/api/app-store/apps/1000000001/detail')).data
    check('a stream can be left out by hand, and the numbers follow', near(point(iosOnly.retention, 1)!, expect(gaTo, 1, d => gaUsers('901', d), (d, n) => gaActive('901', d, n))!, 0.0005),
      JSON.stringify(iosOnly.retention?.points))
    await api('POST', '/api/app-store/analytics/link', { stream: android.key, app: null })
    const calls = gaCalls
    await api('POST', '/api/app-store/sync')
    await waitFor('the second Firebase read', async () => { const v = (await api<AView>('GET', '/api/app-store')).data; return gaCalls > calls && !v.analytics.syncing })
    check('a later read asks only for the install days still filling in, not all ninety again', gaCalls - calls <= 2 * Math.ceil(31 / 10) + 2, `${gaCalls - calls} calls`)
    const gone = await api<AView>('DELETE', '/api/app-store/analytics')
    check('Firebase can be disconnected; Apple\'s figure takes over again', !gone.data.analytics.connected
      && (await api<RDetail>('GET', '/api/app-store/apps/1000000001/detail')).data.retention?.source === 'apple')
    const gs = await fetch(`${base}/api/app-store/analytics/oauth/start`, { redirect: 'manual' })
    const gloc = new URL(gs.headers.get('location') ?? 'http://x')
    check('the other way in is a Google sign-in for Analytics, read-only, back through the AdMob address',
      gloc.searchParams.get('scope') === 'https://www.googleapis.com/auth/analytics.readonly' && /\/api\/app-store\/admob\/oauth\/callback$/.test(gloc.searchParams.get('redirect_uri') ?? ''))
    const gback = await api<string>('GET', `/api/app-store/admob/oauth/callback?code=good-code&state=${gloc.searchParams.get('state')}`)
    const gv = (await api<AView>('GET', '/api/app-store')).data
    check('…and that callback connects Google Analytics, not AdMob', gback.status === 200 && /Google Analytics connected/.test(String(gback.data)) && gv.analytics.connected && gv.analytics.how === 'signin', String(gback.data).slice(0, 300))
    }

    console.log('\nThe forecast')
    {
      type B = { value: number; lo: number; hi: number }
      type St = { label: string; from: string; to: string; days: number; revenue: B; net: B; spend: number; costs: number; actual?: number }
      type Eco = { id: string; name: string; installsPerDay: number; playersPerDay: number | null; ltv: Record<string, number> | null; ads: { spend: number; installs: number; cpi: number | null; paybackDay: number | null } | null; maxCpi: { d90: number } | null; curve: number[] }
      type F = {
        asOf: string; horizon: number; ahead: { revenue: number; lo: number; hi: number }[]; runRate: { daily: number; monthly: number }
        stretches: Record<'restOfMonth' | 'nextMonth' | 'next30' | 'next90' | 'next365', St>; months: St[]
        accuracy: { checks: number; revenueError: number | null }; economics: Eco[]
        advice: { id: string; tone: string; text: string; app?: string }[]; gaps: { id: string }[]; costs: number | null
      }
      const fc = (await api<F>('GET', '/api/app-store/forecast')).data
      const st = fc.stretches
      check('the forecast runs a year ahead, day by day, each day inside its own range',
        fc.horizon === 365 && fc.ahead.length === 365 && fc.ahead.every(d => d.lo <= d.revenue && d.revenue <= d.hi), `${fc.ahead.length}`)
      check('every stretch has a range around its figure, wider the further out it is',
        (['nextMonth', 'next30', 'next90', 'next365'] as const).every(k => st[k].revenue.lo <= st[k].revenue.value && st[k].revenue.value <= st[k].revenue.hi)
        && (st.next365.revenue.hi / st.next365.revenue.value) > (st.next30.revenue.hi / st.next30.revenue.value),
        JSON.stringify([st.next30.revenue, st.next365.revenue]))
      check('on a steady business the next 30 days land near today\'s pace', Math.abs(st.next30.revenue.value - fc.runRate.daily * 30) / (fc.runRate.daily * 30) < 0.15,
        `${st.next30.revenue.value} vs ${fc.runRate.daily * 30}`)
      check('the method is tested on weeks already gone, and was close', fc.accuracy.checks >= 1 && (fc.accuracy.revenueError ?? 99) < 15, JSON.stringify(fc.accuracy))
      const monthFrom = `${fc.asOf.slice(0, 7)}-01`
      const mtd = await report(`from=${monthFrom}&to=${fc.asOf}`)
      check('this month counts what already happened and adds the rest',
        st.restOfMonth.actual !== undefined && near(st.restOfMonth.actual, mtd.totals.proceeds + mtd.totals.adRevenue, 0.5) && st.restOfMonth.revenue.value >= st.restOfMonth.actual,
        `${st.restOfMonth.actual} vs ${(mtd.totals.proceeds + mtd.totals.adRevenue).toFixed(2)}`)
      check('twelve months follow, and what is left is earned minus ads minus costs',
        fc.months.length === 12 && fc.months.every(m => near(m.net.value, m.revenue.value - m.spend - m.costs, 0.05)), `${fc.months.length}`)
      check('the gaps say Google Play is not read and running costs are not entered',
        fc.gaps.some(g => g.id === 'play') && fc.gaps.some(g => g.id === 'costs'), fc.gaps.map(g => g.id).join())

      await api('POST', '/api/app-store/costs', { amount: 36.5 })
      const withCosts = (await api<F>('GET', '/api/app-store/forecast')).data
      check('running costs come off what is left (36.50 a month is 1.20 a day)',
        withCosts.costs === 36.5 && near(withCosts.stretches.next30.costs, 36, 0.05) && near(st.next30.net.value - withCosts.stretches.next30.net.value, 36, 0.05)
        && !withCosts.gaps.some(g => g.id === 'costs'), `${withCosts.stretches.next30.costs}`)
      await api('POST', '/api/app-store/costs', { amount: null })

      const zen = fc.economics.find(e => e.id === '1000000001')
      check('a player\'s value grows with the days they play, from the retention curve',
        !!zen?.ltv && zen.ltv['d7']! < zen.ltv['d30']! && zen.ltv['d30']! < zen.ltv['d365']! && zen.curve.length === 366, JSON.stringify(zen?.ltv))
      check('players a day are more than new players a day (yesterday\'s players come back)',
        !!zen && (zen.playersPerDay ?? 0) > zen.installsPerDay, `${zen?.playersPerDay} vs ${zen?.installsPerDay}`)
      const r90 = await report(`from=${addDaysIso(fc.asOf, -89)}&to=${fc.asOf}&apps=1000000001`)
      check('an ad install\'s cost is the last 90 days\' spend over the installs credited',
        !!zen?.ads?.cpi && near(zen.ads.cpi, r90.totals.spend / r90.totals.paidInstalls, 0.01) && near(zen.maxCpi!.d90, zen.ltv!['d90']!, 0.0001),
        `${zen?.ads?.cpi} vs ${(r90.totals.spend / r90.totals.paidInstalls).toFixed(2)}`)
      const losing = fc.economics.filter(e => e.ads?.cpi && e.ltv && e.ads.cpi > e.ltv['d365']!)
      check('an app whose installs cost more than a player earns in a year is told so',
        losing.length > 0 && losing.every(e => fc.advice.some(a => a.app === e.id && a.tone === 'bad')), losing.map(e => e.name).join())
      const one = (await api<F>('GET', '/api/app-store/forecast?apps=1000000002')).data
      const r28 = await report(`from=${addDaysIso(fc.asOf, -27)}&to=${fc.asOf}&apps=1000000002`)
      check('narrowed to one app, the forecast is that app\'s alone',
        near(one.runRate.daily * 28, r28.totals.proceeds + r28.totals.adRevenue, 0.5) && one.economics.every(e => e.id === '1000000002'),
        `${one.runRate.daily * 28} vs ${r28.totals.proceeds + r28.totals.adRevenue}`)

      type Own = { stretches: Record<string, St>; months: St[]; ahead: { revenue: number; spend: number }[]; trend: { revenuePerMonth: number | null }; economics: Eco[] }
      type F2 = F & { scope: string; overrides: Record<string, number> | null; own: Own | null; measured: Record<string, number | null>; past: { label: string; revenue: number; apps: Record<string, number> }[]; apps: { id: string; months: number[] }[] }
      const f2 = fc as F2
      check('the form starts from the measured values, and nothing is overridden yet',
        f2.own === null && f2.overrides === null && f2.measured['earnDay'] !== null && near(f2.measured['spendDay']!, (fc as unknown as { ahead: { spend: number }[] }).ahead[0]!.spend, 0.01),
        JSON.stringify(f2.measured))
      check('months already gone are there for the bars, each with its apps',
        f2.past.length >= 3 && f2.past.every(p => p.revenue > 0 && near(Object.values(p.apps).reduce((a, b) => a + b, 0), p.revenue, 0.5)), JSON.stringify(f2.past.map(p => [p.revenue, Object.values(p.apps).reduce((a, b) => a + b, 0)])))
      check('each app has its twelve months, and together they make the whole',
        f2.apps.every(a => a.months.length === 12) && fc.months.every((m, k) => near(f2.apps.reduce((t, a) => t + a.months[k]!, 0), m.revenue.value, 0.1)), '')
      const set = (await api<F2>('POST', '/api/app-store/forecast/overrides', { scope: '', values: { earnDay: 200, growth: 10, spendDay: 5, costs: 30 } })).data
      const ownSt = set.own?.stretches
      check('own values make a second forecast and leave the measured one alone',
        !!set.own && set.overrides?.['earnDay'] === 200 && near(set.stretches.next30.revenue.value, st.next30.revenue.value, 0.01)
        && set.own.ahead.every(d => d.spend === 5) && set.own.trend.revenuePerMonth === 10, JSON.stringify(set.overrides))
      check('200 a day growing 10% a month comes to about 6,300 in the next 30 days',
        !!ownSt && ownSt['next30']!.revenue.value > 6000 && ownSt['next30']!.revenue.value < 6600, `${ownSt?.['next30']?.revenue.value}`)
      check('…and the twelfth month is about 10% a month above the first',
        !!set.own && near(set.own.months[11]!.revenue.value / set.own.months[0]!.revenue.value / (set.own.months[11]!.days / set.own.months[0]!.days), Math.pow(1.1, 11), 0.12),
        `${set.own?.months[11]?.revenue.value} / ${set.own?.months[0]?.revenue.value}`)
      check('own running costs come off what is left (30 a month)', !!ownSt && near(ownSt['next30']!.costs, 30 * 12 / 365 * 30, 0.05), `${ownSt?.['next30']?.costs}`)
      const eco = (await api<F2>('POST', '/api/app-store/forecast/overrides', { scope: '1000000001', values: { d1: 50, d7: 30, d30: 15, cpi: 0.5 } })).data
      const ownZen = eco.own?.economics.find(e => e.id === '1000000001')
      const realZen = eco.economics.find(e => e.id === '1000000001')
      check('better retention and a cheaper install make a player worth more and pay back sooner',
        eco.scope === '1000000001' && !!ownZen?.ltv && !!realZen?.ltv && ownZen.ltv['d365']! > realZen.ltv['d365']! && ownZen.ads?.cpi === 0.5
        && (ownZen.ads?.paybackDay ?? 999) <= (realZen.ads?.paybackDay ?? 999), JSON.stringify([ownZen?.ltv, ownZen?.ads]))
      const allStill = (await api<F2>('GET', '/api/app-store/forecast')).data
      check('one app\'s values do not touch all apps\' (each scope is its own)', allStill.overrides?.['earnDay'] === 200 && !('d1' in (allStill.overrides ?? {})), JSON.stringify(allStill.overrides))
      const bad = (await api<F2>('POST', '/api/app-store/forecast/overrides', { scope: '', values: { growth: 9999, d1: 140, earnDay: -3, spendDay: 'x' } })).data
      check('nonsense is refused field by field, and an empty set puts the measured values back', bad.overrides === null && bad.own === null, JSON.stringify(bad.overrides))
      await api('POST', '/api/app-store/forecast/overrides', { scope: '1000000001', values: null })
    }

    console.log('\nWhat is kept')
    const modes = ['ads.json', 'apple-ads.json', 'meta-ads.json'].map(f => fs.statSync(path.join(dir, f)).mode & 0o777)
    check('the ad keys are on the volume, readable by the server only', modes.every(m => m === 0o600), modes.map(m => m.toString(8)).join(' '))
    const viewText = JSON.stringify((await api('GET', '/api/app-store')).data)
    check('neither the Apple Ads private key nor the Meta token reaches the browser', !viewText.includes('PRIVATE KEY') && !viewText.includes('system-user-token'))
    const cur = await api<{ currency: string }>('POST', '/api/app-store/currency', { currency: 'eur' })
    const eur = await report(`from=${from}&to=${to}`)
    check('the display currency can be changed', cur.data.currency === 'EUR' && eur.currency === 'EUR' && near(eur.totals.proceeds, expProceeds() * RATES['EUR']!, 0.05), `${eur.totals.proceeds}`)
    await api('POST', '/api/app-store/currency', { currency: 'USD' })

    console.log(`\n${passed} passed, ${failed} failed`)
    if (SERVE) {
      console.log(`\nServing on ${base} with made-up data. Ctrl-C to stop.`)
      await new Promise(() => { /* until killed */ })
    }
  } finally {
    server.kill()
    await f.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
  process.exit(failed ? 1 : 0)
}

main().catch(err => { console.error(err); process.exit(1) })
