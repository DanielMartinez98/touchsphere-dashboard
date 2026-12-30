// Proves the year in review (src/wrapped.ts) against the REAL server, with a
// fake Plex, a fake weather archive, a fake calendar and seeded stores.
//
//   npm run test:wrapped              (from server/)
//   npm run test:wrapped -- --serve   (keeps it up on :3001 to look at, with
//                                      `npm run dev` in client/ and the dock's
//                                      "2026" button or /?wrapped=1)
//
// What it checks: each section reads its own store and only this year's part of
// it; the owner's plays are kept and a family member's left out; watch time
// comes from Plex's lengths; a broken source costs its section and nothing else;
// the voice tool's text matches.

import http from 'http'
import net from 'net'
import os from 'os'
import fs from 'fs'
import path from 'path'
import zlib from 'zlib'
import { spawn, type ChildProcess } from 'child_process'

const SERVER_DIR = path.resolve(__dirname, '..')
const SERVE = process.argv.includes('--serve')
const YEAR = new Date().getMonth() === 0 ? new Date().getFullYear() - 1 : new Date().getFullYear()

let passed = 0, failed = 0
function check(name: string, ok: boolean, detail: unknown = ''): void {
  if (ok) { passed++; console.log(`  ✓ ${name}`) }
  else { failed++; console.log(`  ✗ ${name}${detail !== '' ? `\n      ${typeof detail === 'string' ? detail : JSON.stringify(detail).slice(0, 600)}` : ''}`) }
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

async function listen(handler: http.RequestListener): Promise<{ url: string; close(): Promise<void> }> {
  const server = http.createServer(handler)
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as net.AddressInfo).port
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise<void>(r => server.close(() => r())) }
}
async function freePort(): Promise<number> {
  const s = net.createServer()
  await new Promise<void>(r => s.listen(0, '127.0.0.1', r))
  const port = (s.address() as net.AddressInfo).port
  await new Promise<void>(r => s.close(() => r()))
  return port
}

// ── Pictures ─────────────────────────────────────────────────────────────────

function crc32(buf: Buffer): number {
  let c = ~0
  for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)) }
  return ~c >>> 0
}
function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length)
  const td = Buffer.concat([Buffer.from(type), data])
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td))
  return Buffer.concat([len, td, crc])
}
/** A small gradient PNG, so posters and pictures have something to show. */
function png(w: number, h: number, a: [number, number, number], b: [number, number, number]): Buffer {
  const rows: Buffer[] = []
  for (let y = 0; y < h; y++) {
    const row = Buffer.alloc(1 + w * 3)
    for (let x = 0; x < w; x++) {
      const t = (x / w + y / h) / 2
      for (let k = 0; k < 3; k++) row[1 + x * 3 + k] = Math.round(a[k]! * (1 - t) + b[k]! * t)
    }
    rows.push(row)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))])
}
const PALETTE: [number, number, number][] = [[236, 72, 153], [124, 58, 237], [14, 165, 233], [34, 197, 94], [245, 158, 11], [239, 68, 68]]

// ── The fakes ────────────────────────────────────────────────────────────────

const at = (date: string, hour = 21) => Math.floor(Date.parse(`${date}T${String(hour).padStart(2, '0')}:00:00Z`) / 1000)

/** A year of evenings. Frieren is the show of the year, with a binge in March. */
function history(): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []
  let key = 1000
  const ep = (show: string, showKey: string, date: string, hour = 21, account = 1) =>
    out.push({ type: 'episode', ratingKey: String(++key), title: `Episode ${key}`, grandparentTitle: show, grandparentKey: `/library/metadata/${showKey}`, grandparentThumb: `/library/metadata/${showKey}/thumb`, viewedAt: at(date, hour), accountID: account })
  for (let i = 0; i < 9; i++) ep('Frieren: Beyond Journey\'s End', '11', `${YEAR}-03-14`, 14 + i)
  for (let m = 1; m <= 12; m++) for (let d = 3; d <= 24; d += 7) ep('Frieren: Beyond Journey\'s End', '11', `${YEAR}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`)
  for (let d = 1; d <= 20; d++) ep('Dandadan', '12', `${YEAR}-10-${String(d).padStart(2, '0')}`)
  for (let d = 1; d <= 12; d++) ep('Panty & Stocking with Garterbelt', '13', `${YEAR}-12-${String(d).padStart(2, '0')}`, 1)
  for (let d = 1; d <= 6; d++) ep('One Pace', '14', `${YEAR}-07-${String(d).padStart(2, '0')}`)
  ep('Bluey', '15', `${YEAR}-05-05`, 18, 7)                   // someone else on the server
  ep('Frieren: Beyond Journey\'s End', '11', `${YEAR - 1}-12-30`) // last year
  const films = ['Perfect Blue', 'Your Name', 'Spirited Away', 'Dune: Part Two', 'The Wild Robot']
  films.forEach((f, i) => out.push({ type: 'movie', ratingKey: String(500 + i), title: f, thumb: `/library/metadata/${500 + i}/thumb`, viewedAt: at(`${YEAR}-0${i + 2}-11`), accountID: 1 }))
  out.push({ type: 'track', ratingKey: '9', title: 'A song', viewedAt: at(`${YEAR}-06-01`), accountID: 1 })
  return out.sort((a, b) => (a['viewedAt'] as number) - (b['viewedAt'] as number))
}

function calendar(): string {
  const ev = (uid: string, start: string, summary: string, extra: string[] = []) =>
    ['BEGIN:VEVENT', `UID:${uid}`, 'DTSTAMP:20260101T000000Z', `DTSTART:${start}`, `DTEND:${start.slice(0, 9)}${String(Number(start.slice(9, 11)) + 1).padStart(2, '0')}0000Z`, `SUMMARY:${summary}`, ...extra, 'END:VEVENT']
  return [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//test//EN',
    // Every Tuesday all year: 52 or 53 of them.
    ...ev('weekly', `${YEAR}0106T150000Z`, 'Weekly sync', [`RRULE:FREQ=WEEKLY;BYDAY=TU;UNTIL=${YEAR}1231T235959Z`]),
    ...ev('a', `${YEAR}0412T100000Z`, 'Dentist'), ...ev('b', `${YEAR}0412T140000Z`, 'Haircut'), ...ev('c', `${YEAR}0412T180000Z`, 'Dinner'),
    ...ev('old', `${YEAR - 1}0605T100000Z`, 'Last year'),
    'END:VCALENDAR', '',
  ].join('\r\n')
}

function weather(): unknown {
  const time: string[] = [], hi: number[] = [], lo: number[] = [], rain: number[] = []
  for (let d = new Date(Date.UTC(YEAR, 0, 1)); d.getUTCFullYear() === YEAR && d.getTime() < Date.now() - 86400_000; d = new Date(d.getTime() + 86400_000)) {
    const doy = Math.floor((d.getTime() - Date.UTC(YEAR, 0, 1)) / 86400_000)
    time.push(d.toISOString().slice(0, 10))
    hi.push(Math.round((22 + 8 * Math.sin((doy - 80) / 58)) * 10) / 10)
    lo.push(Math.round((9 + 6 * Math.sin((doy - 80) / 58)) * 10) / 10)
    rain.push(doy % 5 === 0 ? 4 + (doy % 17) : 0)
  }
  hi[150] = 34.6; lo[20] = -1.2; rain[180] = 61.3
  return { daily: { time, temperature_2m_max: hi, temperature_2m_min: lo, precipitation_sum: rain } }
}

// ── Seeded stores ────────────────────────────────────────────────────────────

function seed(cache: string): void {
  fs.mkdirSync(path.join(cache, 'images'), { recursive: true })
  const write = (f: string, v: unknown) => fs.writeFileSync(path.join(cache, f), JSON.stringify(v, null, 2))
  const iso = (date: string, h = 20) => `${date}T${String(h).padStart(2, '0')}:00:00.000Z`

  write('media.json', [
    { id: 'g1', title: 'The Legend of Zelda: Majora\'s Mask', type: 'game', status: 'done', done: true },
    { id: 'g2', title: 'Hollow Knight', type: 'game', status: 'in_progress', done: false, starred: true },
    { id: 'm1', title: 'Perfect Blue', type: 'movie', status: 'done', done: true },
    { id: 's1', title: 'Frieren', type: 'show', status: 'done', done: true },
    { id: 's2', title: 'Monster', type: 'show', status: 'not_started', done: false },
  ])

  const steps = (n: number, prefix: string, date: (i: number) => string | null) =>
    Array.from({ length: n }, (_, i) => { const d = date(i); return { id: `${prefix}${i}`, text: `${prefix} step ${i + 1}`, done: !!d, ...(d ? { doneAt: d } : {}) } })
  const guide = (itemId: string, title: string, sections: unknown[]) => ({ itemId, title, organization: 'By dungeon', status: 'ready', createdAt: iso(`${YEAR}-01-02`), updatedAt: iso(`${YEAR}-11-02`), sections })
  write('guides.json', {
    g1: guide('g1', 'The Legend of Zelda: Majora\'s Mask', [
      { id: 'w', title: 'Woodfall Temple', kind: 'progression', counts: true, state: 'ready', steps: steps(20, 'w', i => iso(`${YEAR}-02-${String(10 + (i % 3)).padStart(2, '0')}`)) },
      { id: 's', title: 'Snowhead Temple', kind: 'progression', counts: true, state: 'ready', steps: steps(24, 's', () => iso(`${YEAR}-02-21`)) },
    ]),
    g2: guide('g2', 'Hollow Knight', [
      { id: 'c', title: 'Forgotten Crossroads', kind: 'progression', counts: true, state: 'ready', steps: steps(30, 'c', i => i < 18 ? iso(`${YEAR}-08-0${1 + (i % 5)}`) : null) },
      { id: 'o', title: 'Old ticks', kind: 'progression', counts: true, state: 'ready', steps: steps(5, 'o', () => iso(`${YEAR - 1}-11-02`)) },
    ]),
  })

  // Pictures: Anima Turbo most, one picture reworked four times, one clip.
  const imgs: Record<string, unknown>[] = []
  const id = (n: number) => n.toString(16).padStart(32, '0')
  const add = (n: number, date: string, model: string, extra: Record<string, unknown> = {}) => {
    fs.writeFileSync(path.join(cache, 'images', `${id(n)}.png`), png(256, 384, PALETTE[n % 6]!, PALETTE[(n + 2) % 6]!))
    imgs.push({ id: id(n), prompt: `picture ${n}: a fox in a lantern-lit forest`, file: `${id(n)}.png`, width: 256, height: 384, seed: n, model, at: iso(date), ...extra })
  }
  for (let n = 1; n <= 14; n++) add(n, `${YEAR}-${String(1 + (n % 12)).padStart(2, '0')}-08`, 'wf:anima-turbo-v1-1')
  for (let n = 15; n <= 19; n++) add(n, `${YEAR}-06-1${n - 15}`, 'wf:krea-2-turbo')
  add(20, `${YEAR}-09-01`, 'wf:krea-2-turbo', { settings: { source: id(19) } })
  add(21, `${YEAR}-09-01`, 'wf:krea-2-turbo', { settings: { source: id(20) } })
  add(22, `${YEAR}-09-02`, 'wf:krea-2-turbo', { settings: { source: id(21) } })
  add(23, `${YEAR}-09-03`, 'wf:anisora-v3.2', { video: `${id(23)}.mp4`, settings: { source: id(22) } })
  add(24, `${YEAR - 1}-12-02`, 'wf:anima-turbo-v1-1')
  add(25, `${YEAR}-05-02`, 'wf:krea-2-turbo', { compare: 'board1' })
  write('images/index.json', imgs.sort((a, b) => String(b['at']).localeCompare(String(a['at']))))
  write('image-timing.json', Array.from({ length: 30 }, (_, i) => ({ style: 'wf:anima-turbo-v1-1', steps: 8, pixels: 1_000_000, warm: true, ms: 12_000 + i * 500, at: Date.parse(iso(`${YEAR}-04-0${1 + (i % 9)}`)) })))
  write('image-compare.json', [{
    id: 'board1', kind: 'picture', name: 'Anime test', createdAt: Date.parse(iso(`${YEAR}-12-24`)), updatedAt: Date.parse(iso(`${YEAR}-12-24`)),
    prompts: ['a', 'b', 'c'], rows: [], cells: [], orientation: 'portrait', width: 832, height: 1216, improve: false, blind: true, revealed: true, status: 'done',
    styles: [{ id: 'wf:animos-v2a', label: 'AniMos v2a', letter: 'A' }, { id: 'wf:anima-turbo-v1-2', label: 'Anima Turbo v1.2', letter: 'B' }],
    picks: { '0': 'wf:animos-v2a', '1': 'wf:animos-v2a', '2': 'wf:anima-turbo-v1-2' },
  }])

  write('memory.json', {
    longTerm: [
      { id: 'm1', content: 'Their favourite anime is Frieren', createdAt: iso(`${YEAR}-03-15`), kind: 'fact', topic: 'media' },
      { id: 'm2', content: 'They play Hollow Knight on Switch', createdAt: iso(`${YEAR}-08-01`), kind: 'fact', topic: 'games' },
      { id: 'm3', content: 'Likes tacos al pastor', createdAt: iso(`${YEAR}-05-01`), kind: 'fact', topic: 'food', pinned: true },
      { id: 'm4', content: 'When stuck in a game they want a video', createdAt: iso(`${YEAR}-08-02`), kind: 'preference' },
      { id: 'm5', content: 'Old fact', createdAt: iso(`${YEAR - 1}-03-15`), kind: 'fact' },
    ],
    shortTerm: [],
  })

  const job = (n: number, date: string, machine: string, state = 'done') => ({ id: `j${n}`, chat: `j${n}`, title: `Chat ${n}`, request: 'fix it', prompt: 'fix it', machine, source: 'tap', state, createdAt: Date.parse(iso(date)), endedAt: Date.parse(iso(date)) + 60_000 })
  write('claude-jobs.json', [job(1, `${YEAR}-12-10`, 'lokloComputer'), job(2, `${YEAR}-12-11`, 'lokloComputer'), job(3, `${YEAR}-12-12`, 'LOKLO_PC', 'failed'), job(4, `${YEAR - 1}-12-12`, 'LOKLO_PC')])

  // Two apps, a year of sales. Sudoku's best day is in July.
  const days: Record<string, Record<string, unknown>> = { a1: {}, a2: {} }
  for (let d = new Date(Date.UTC(YEAR, 0, 1)); d.getUTCFullYear() === YEAR && d.getTime() < Date.now() - 2 * 86400_000; d = new Date(d.getTime() + 86400_000)) {
    const date = d.toISOString().slice(0, 10), doy = d.getUTCDate() + d.getUTCMonth() * 31
    const s = 20 + (doy % 13) + (date === `${YEAR}-07-04` ? 400 : 0), j = 6 + (doy % 5)
    days['a1']![date] = { downloads: s, redownloads: 1, updates: 3, iap: 0, refunds: 0, proceeds: { USD: s * 0.12 }, countries: { US: s - 5, MX: 5 }, byCountry: { US: { d: s - 5, r: 1, u: 3, i: 0, f: 0, p: { USD: (s - 5) * 0.12 } }, MX: { d: 5, r: 0, u: 0, i: 0, f: 0, p: { USD: 0.6 } } } }
    days['a2']![date] = { downloads: j, redownloads: 0, updates: 1, iap: 0, refunds: 0, proceeds: {}, countries: { GB: j }, byCountry: { GB: { d: j, r: 0, u: 1, i: 0, f: 0, p: {} } } }
  }
  write('app-store-stats.json', {
    version: 2, apps: { a1: { id: 'a1', name: 'Sudoku Zen', sku: 'SUDOKU', bundleId: 'com.loklogames.sudoku' }, a2: { id: 'a2', name: 'Spring Jump', sku: 'JUMP', bundleId: 'com.loklogames.springjump' } },
    days, salesDays: {}, requests: {}, seen: [], headers: {}, lastRun: null,
  })
}

// ── The run ──────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  let plexBroken = false
  const plex = await listen((req, res) => {
    const u = new URL(req.url ?? '/', 'http://x')
    if (plexBroken) { res.writeHead(500); res.end(); return }
    if (u.pathname === '/status/sessions/history/all') {
      const since = Number(u.searchParams.get('viewedAt>') ?? 0)
      const start = Number(u.searchParams.get('X-Plex-Container-Start') ?? 0)
      const size = Number(u.searchParams.get('X-Plex-Container-Size') ?? 100)
      const all = history().filter(h => (h['viewedAt'] as number) >= since)
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ MediaContainer: { size: all.length, Metadata: all.slice(start, start + size) } }))
      return
    }
    const meta = u.pathname.match(/^\/library\/metadata\/([\d,]+)$/)
    if (meta) {
      // Everything still in the library is 24 minutes, a film 2 hours; key 1005 was deleted.
      const items = meta[1]!.split(',').filter(k => k !== '1005').map(k => ({ ratingKey: k, type: Number(k) >= 500 && Number(k) < 600 ? 'movie' : 'episode', title: `#${k}`, duration: Number(k) >= 500 && Number(k) < 600 ? 7_200_000 : 1_440_000 }))
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ MediaContainer: { Metadata: items } }))
      return
    }
    if (u.pathname.includes('/thumb') || u.pathname.startsWith('/photo')) {
      const k = Number((u.searchParams.get('url') ?? u.pathname).match(/\d+/)?.[0] ?? 0)
      res.setHeader('content-type', 'image/png')
      res.end(png(160, 240, PALETTE[k % 6]!, PALETTE[(k + 3) % 6]!))
      return
    }
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ MediaContainer: { size: 0 } }))
  })
  let weatherBroken = false
  const fakes = await listen((req, res) => {
    if (req.url?.startsWith('/archive')) {
      if (weatherBroken) { res.writeHead(503); res.end('down'); return }
      res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(weather())); return
    }
    if (req.url?.startsWith('/cal.ics')) { res.setHeader('content-type', 'text/calendar'); res.end(calendar()); return }
    res.writeHead(404); res.end()
  })

  const port = SERVE ? 3001 : await freePort()
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-wrapped-'))
  const cache = path.join(tmp, 'cache')
  seed(cache)
  let out = ''
  const child: ChildProcess = spawn(process.execPath, [
    '-r', path.join(SERVER_DIR, 'node_modules/ts-node/register/transpile-only'),
    path.join(SERVER_DIR, 'src/index.ts'),
  ], {
    cwd: tmp,
    env: {
      PATH: process.env['PATH'] ?? '', HOME: tmp, TZ: 'UTC',
      TS_NODE_PROJECT: path.join(SERVER_DIR, 'tsconfig.json'),
      NODE_ENV: 'development', PORT: String(port), CACHE_DIR: cache,
      AUDIO_DIR: path.join(tmp, 'audio'), AVATAR_DIR: path.join(tmp, 'avatar'),
      OPENWEATHER_API_KEY: 'test-key-not-real',
      MEDIA_PLEX_URL: plex.url, MEDIA_PLEX_TOKEN: 'fake',
      WRAPPED_WEATHER_API: `${fakes.url}/archive`, DEFAULT_LAT: '19.43', DEFAULT_LON: '-99.13',
      CALENDAR_ICAL_URL: `${fakes.url}/cal.ics`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout?.on('data', (d: Buffer) => { out += d.toString() })
  child.stderr?.on('data', (d: Buffer) => { out += d.toString() })
  const base = `http://127.0.0.1:${port}`
  const deadline = Date.now() + 90_000
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`server exited early (${child.exitCode}):\n${out.slice(-2000)}`)
    try { if ((await fetch(`${base}/api/health`)).ok) break } catch { /* not up yet */ }
    await sleep(250)
  }

  try {
    const res = await fetch(`${base}/api/wrapped?year=${YEAR}`)
    const w = await res.json() as Record<string, any>
    check('the year comes back', res.ok && w['year'] === YEAR, w)

    console.log('\nWatching')
    const wt = w['watch']
    check('only the owner\'s plays, only this year, no music', wt?.plays === 9 + 48 + 20 + 12 + 6 + 5, wt?.plays)
    check('episodes and films counted apart', wt?.episodes === 95 && wt?.movies === 5, { e: wt?.episodes, m: wt?.movies })
    check('the show of the year is Frieren', wt?.topShows?.[0]?.name.startsWith('Frieren') && wt?.topShows[0].episodes === 57, wt?.topShows?.[0])
    check('the binge day is March 14, 9 episodes of Frieren', wt?.binge?.date === `${YEAR}-03-14` && wt?.binge.count === 9 && wt?.binge.show?.startsWith('Frieren'), wt?.binge)
    check('hours come from Plex\'s own lengths (95 × 24 min + 5 × 2 h = 48)', wt?.hours === Math.round((95 * 24 + 5 * 120) / 60), wt?.hours)
    check('a deleted episode is counted at a typical length and said so', (w['notes'] as string[]).some(n => n.includes('typical length')))
    check('the other person on the server is left out and said so', (w['notes'] as string[]).some(n => n.includes('other people')))
    check('late-night plays counted (12 at 1 AM)', wt?.lateNight === 12, wt?.lateNight)
    check('busiest month is October (Dandadan)', wt?.busiestMonth === 9, wt?.months)

    console.log('\nGuides, pictures, apps')
    const g = w['guides']
    check('guide steps ticked this year only', g?.steps === 20 + 24 + 18, g?.steps)
    check('Majora\'s Mask finished to 100%', g?.finished?.includes('The Legend of Zelda: Majora\'s Mask') && !g?.finished?.includes('Hollow Knight'), g?.finished)
    check('chapters cleared this year: two', g?.chapters === 2, g?.chapters)
    const d = w['draw']
    check('pictures this year, clip apart, board picture not counted', d?.pictures === 22 && d?.clips === 1, { p: d?.pictures, c: d?.clips })
    check('favourite model is Anima Turbo', /anima/i.test(d?.topStyles?.[0]?.name ?? '') && d?.topStyles[0].count === 14, d?.topStyles)
    check('the most reworked picture has five versions', d?.reworked?.versions === 5, d?.reworked)
    check('render minutes from the timings', d?.renders === 30 && d?.gpuMinutes > 0, { r: d?.renders, m: d?.gpuMinutes })
    check('the judge\'s winner is AniMos v2a with 2 rounds', d?.picksByStyle?.[0]?.name === 'AniMos v2a' && d?.picksByStyle[0].count === 2, d?.picksByStyle)
    const a = w['apps']
    check('app downloads for the year', a?.downloads > 5000, a?.downloads)
    check('best day is the Fourth of July', a?.bestDay?.date === `${YEAR}-07-04`, a?.bestDay)
    check('Sudoku Zen leads, the US first', a?.topApps?.[0]?.name === 'Sudoku Zen' && a?.topCountries?.[0]?.code === 'US', { apps: a?.topApps, c: a?.topCountries })

    console.log('\nThe rest')
    check('three Claude chats, mostly lokloComputer', w['claude']?.chats === 3 && w['claude'].machines[0].name === 'lokloComputer', w['claude'])
    check('three facts and a preference learned (not the facts themselves)', w['assistant']?.learned === 3 && w['assistant'].preferences === 1 && !JSON.stringify(w['assistant']).includes('tacos'), w['assistant'])
    check('weather: hottest 34.6, coldest -1.2, wettest 61.3 mm', w['weather']?.hottest.c === 34.6 && w['weather'].coldest.c === -1.2 && w['weather'].wettest.mm === 61.3, w['weather'])
    const weeklies = (() => { let n = 0; for (let t = Date.UTC(YEAR, 0, 6); new Date(t).getUTCFullYear() === YEAR; t += 7 * 86400_000) n++; return n })()
    check(`calendar: ${weeklies} weekly repeats + 3, busiest on Tuesdays, April 12 the busiest day`, w['calendar']?.events === weeklies + 3 && w['calendar'].busiestWeekday === 'Tuesday' && w['calendar'].busiestDay?.date === `${YEAR}-04-12`, w['calendar'])
    check('the Watch/Play list totals', w['list']?.done === 3 && w['list'].total === 5, w['list'])

    console.log('\nWhen a source breaks')
    plexBroken = true; weatherBroken = true
    const b = await (await fetch(`${base}/api/wrapped?year=${YEAR}&fresh=1`)).json() as Record<string, any>
    check('Plex down: no watching section, the error named', b['watch'] === null && !!b['errors']?.watch, b['errors'])
    check('weather down: no weather section', b['weather'] === null && !!b['errors']?.weather)
    check('everything else still there', !!b['guides'] && !!b['draw'] && !!b['apps'] && !!b['calendar'])
    plexBroken = false; weatherBroken = false
    await fetch(`${base}/api/wrapped?year=${YEAR}&fresh=1`)

    check('a picture in it is served', (await fetch(`${base}/api/image/file/${d?.reworked?.id}.png`)).ok)
    check('a year out of range falls back to the current one', ((await (await fetch(`${base}/api/wrapped?year=1999`)).json()) as { year: number }).year === YEAR)
  } catch (err) {
    check('no exception', false, err instanceof Error ? err.stack : String(err))
  }

  console.log(`\n${passed} passed, ${failed} failed`)
  if (SERVE) {
    console.log(`\nServing on ${base} — run \`npm run dev\` in client/ and open http://localhost:5173/?mode=kiosk, then tap 2026 in the dock. Ctrl-C to stop.`)
    await new Promise(() => {})
  }
  child.kill('SIGTERM')
  await plex.close(); await fakes.close()
  fs.rmSync(tmp, { recursive: true, force: true })
  if (failed) { console.log(out.slice(-3000)); process.exit(1) }
  process.exit(0)
}

void main()
