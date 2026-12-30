// Proves couch mode — the kiosk as a second screen for a Plex TV — with no
// Plex, no Seerr and no language model.
//
//   npm run test:couch            (from server/)
//   npm run test:couch -- --serve   …and keep it running on :3001 to look at
//                                   (build the client first: it is served from client/dist)
//
// The REAL server is booted against one small HTTP server in this process that
// plays Plex (sessions with their players, an episode and its show with casts,
// the show's episodes, search, the Companion relay) and Seerr (trending, a
// request), plus an Ollama that calls the two voice tools. Posters and
// headshots are drawn as SVG so a screenshot of --serve looks like something.

import http from 'http'
import net from 'net'
import os from 'os'
import fs from 'fs'
import path from 'path'
import { spawn, type ChildProcess } from 'child_process'

const SERVER_DIR = path.resolve(__dirname, '..')
const SERVE = process.argv.includes('--serve')

let passed = 0
let failed = 0
function check(name: string, ok: boolean, detail: unknown = ''): void {
  if (ok) { passed++; console.log(`  ✓ ${name}`) }
  else    { failed++; console.log(`  ✗ ${name}${detail ? `\n      ${typeof detail === 'string' ? detail : JSON.stringify(detail).slice(0, 800)}` : ''}`) }
}

function body(req: http.IncomingMessage): Promise<string> {
  return new Promise(resolve => {
    const parts: Buffer[] = []
    req.on('data', (c: Buffer) => parts.push(c))
    req.on('end', () => resolve(Buffer.concat(parts).toString('utf8')))
  })
}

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

// ── The fake library ─────────────────────────────────────────────────────────

const TV_ID = 'living-room-tv-0001'
const SHOW = {
  ratingKey: '100', type: 'show', title: 'Harbour Lights', year: 2024, thumb: '/library/metadata/100/thumb/1',
  art: '/library/metadata/100/art/1', summary: 'A coastal town keeps its secrets.', Genre: [{ tag: 'Drama' }, { tag: 'Mystery' }],
  contentRating: 'TV-14', audienceRating: 8.4, leafCount: 3, viewedLeafCount: 1,
  Role: [
    { tag: 'Mara Ellison', role: 'Dr. Ines Calder', thumb: '/library/people/1/thumb' },
    { tag: 'Tom Achebe', role: 'Sheriff Rook', thumb: '/library/people/2/thumb' },
    { tag: 'Lena Voss', role: 'Juno Calder', thumb: '/library/people/3/thumb' },
    { tag: 'Ravi Mendez', role: 'Father Aldous', thumb: '/library/people/4/thumb' },
  ],
}
const EP = (n: number, title: string, extra: Record<string, unknown> = {}) => ({
  ratingKey: String(100 + n), type: 'episode', title, index: n, parentIndex: 1,
  grandparentTitle: 'Harbour Lights', grandparentRatingKey: '100', grandparentThumb: SHOW.thumb, grandparentArt: SHOW.art,
  parentRatingKey: '150', thumb: `/library/metadata/${100 + n}/thumb/1`, duration: 2_820_000,
  summary: `Episode ${n} of the first season.`, ...extra,
})
const EPISODES = [EP(1, 'The Lamp', { viewCount: 1 }), EP(2, 'Low Tide'), EP(3, 'The Keeper')]
const EP2_FULL = {
  ...EPISODES[1],
  Role: [
    { tag: 'Mara Ellison', role: 'Dr. Ines Calder' },
    { tag: 'Odile Brand', role: 'The Diver', thumb: '/library/people/9/thumb' },
  ],
  Director: [{ tag: 'Sam Okafor' }],
}
const FILM = { ratingKey: '300', type: 'movie', title: 'Paper Moon Rising', year: 2023, thumb: '/library/metadata/300/thumb/1', summary: 'Two friends, one road trip.' }
const TRENDING_IN = { ratingKey: '400', type: 'movie', title: 'Glass Orchard', year: 2025, thumb: '/library/metadata/400/thumb/1', summary: 'An orchard that grows memories.' }

interface State {
  sessions: Array<'tv' | 'kiosk' | 'tv-paused'>
  commands: { path: string; target: string; key?: string }[]
  requests: unknown[]
}

function svg(label: string, hue: number, w = 300, h = 450, round = false): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(${hue},60%,45%)"/><stop offset="1" stop-color="hsl(${(hue + 50) % 360},55%,18%)"/></linearGradient></defs>
<rect width="100%" height="100%" ${round ? `rx="${w / 2}"` : ''} fill="url(#g)"/>
<text x="50%" y="55%" font-family="sans-serif" font-size="${Math.round(w / 9)}" fill="white" text-anchor="middle">${label}</text></svg>`
}

function sessionRaw(kind: State['sessions'][number]) {
  if (kind === 'kiosk') {
    return { ...FILM, viewOffset: 600_000, duration: 6_000_000, Player: { machineIdentifier: 'touchsphere-kiosk', title: 'TouchSphere', product: 'TouchSphere', state: 'playing' } }
  }
  return {
    ...EPISODES[1], viewOffset: 1_260_000,
    Player: { machineIdentifier: TV_ID, title: 'Living Room TV', product: 'Plex for LG', state: kind === 'tv-paused' ? 'paused' : 'playing' },
    User: { title: 'Daniel' },
  }
}

function fakeStack(state: State) {
  return listen(async (req, res) => {
    const u = new URL(req.url ?? '/', 'http://x')
    const p = u.pathname
    const json = (data: unknown) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(data)) }
    const mc = (extra: Record<string, unknown>) => json({ MediaContainer: extra })
    await body(req)

    // Plex
    if (p === '/photo/:/transcode') {
      const url = u.searchParams.get('url') ?? ''
      const person = url.includes('/people/')
      const n = Number((url.match(/(\d+)/) ?? ['0', '0'])[1])
      const label = person ? ['', 'ME', 'TA', 'LV', 'RM', '', '', '', '', 'OB'][n] ?? '?' :
        n === 100 ? 'HARBOUR' : n === 300 ? 'PAPER' : n === 400 ? 'GLASS' : n > 100 && n < 110 ? `EP ${n - 100}` : 'POSTER'
      const art = url.includes('/art/')
      res.setHeader('content-type', 'image/svg+xml')
      res.end(art ? svg('', 200, 1280, 720) : svg(label, (n * 47) % 360, person ? 200 : 300, person ? 200 : 450, person))
      return
    }
    if (p === '/status/sessions') return mc({ Metadata: state.sessions.map(sessionRaw) })
    if (p === '/library/metadata/100') return mc({ Metadata: [SHOW] })
    if (p === '/library/metadata/102') return mc({ Metadata: [EP2_FULL] })
    if (/^\/library\/metadata\/10[13]$/.test(p)) return mc({ Metadata: [EPISODES.find(e => `/library/metadata/${e.ratingKey}` === p)] })
    if (p === '/library/metadata/100/allLeaves') return mc({ Metadata: EPISODES })
    if (p === '/library/metadata/300') return mc({ Metadata: [FILM] })
    if (p === '/library/metadata/400') return mc({ Metadata: [TRENDING_IN] })
    if (p === '/hubs/search' || p === '/search') {
      const q = (u.searchParams.get('query') ?? '').toLowerCase()
      const all = [SHOW, FILM, TRENDING_IN]
      const hit = all.filter(x => x.title.toLowerCase().includes(q))
      return mc({ Hub: [{ type: 'movie', Metadata: hit.filter(x => x.type === 'movie') }, { type: 'show', Metadata: hit.filter(x => x.type === 'show') }] })
    }
    if (p === '/servers') return mc({ Server: [{ address: '192.168.1.2', port: 32400, machineIdentifier: 'srv' }] })
    if (p === '/clients') return mc({ Server: [{ machineIdentifier: TV_ID, name: 'Living Room TV', product: 'Plex for LG', protocolCapabilities: 'timeline,playback' }] })
    if (p.startsWith('/player/playback/')) {
      state.commands.push({ path: p, target: String(req.headers['x-plex-target-client-identifier'] ?? ''), key: u.searchParams.get('key') ?? undefined })
      return json({})
    }
    if (p === '/identity' || p === '/') return mc({ friendlyName: 'Fake Plex', version: '1.0', machineIdentifier: 'srv' })

    // Seerr
    if (p === '/api/v1/discover/trending') {
      return json({ results: [
        { id: 9001, mediaType: 'movie', title: 'Glass Orchard', releaseDate: '2025-04-01', overview: 'An orchard that grows memories.', posterPath: '/glass.jpg', mediaInfo: { status: 5 } },
        { id: 9002, mediaType: 'tv', name: 'Northern Static', firstAirDate: '2026-02-01', overview: 'Radio waves from nowhere.', posterPath: '/static.jpg', mediaInfo: { status: 1 } },
        { id: 9003, mediaType: 'movie', title: 'Paper Moon Rising', releaseDate: '2023-01-01', posterPath: '/paper.jpg', mediaInfo: { status: 5 } },
      ] })
    }
    if (p === '/api/v1/request') { state.requests.push(true); return json({ id: 1, status: 1, media: { mediaType: 'tv', tmdbId: 9002, status: 2 } }) }
    if (p.startsWith('/api/v1/')) return json({})
    res.statusCode = 404; res.end('{}')
  })
}

// An Ollama that calls one tool, then answers in words.
function fakeOllama(tool: { name: string; args: Record<string, unknown> }, toolResults: string[]) {
  return listen(async (req, res) => {
    const text = await body(req)
    res.setHeader('content-type', 'application/json')
    if (req.url === '/api/chat') {
      const j = JSON.parse(text) as { messages: { role: string }[]; stream?: boolean }
      const last = j.messages[j.messages.length - 1] as { role: string; content?: string }
      if (last?.role === 'tool') toolResults.push(String(last.content ?? ''))
      const msg = last?.role === 'tool'
        ? { role: 'assistant', content: 'Here you go.' }
        : { role: 'assistant', content: '', tool_calls: [{ function: { name: tool.name, arguments: tool.args } }] }
      res.end(JSON.stringify({ model: 'fake', message: msg, done: true }))
      return
    }
    if (req.url === '/api/tags') { res.end(JSON.stringify({ models: [{ name: 'fake' }] })); return }
    res.end('{}')
  })
}

// ── The real server ──────────────────────────────────────────────────────────

async function boot(env: Record<string, string>, cache: string) {
  const port = SERVE ? 3001 : await freePort()
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-couch-'))
  let out = ''
  const child: ChildProcess = spawn(process.execPath, [
    '-r', path.join(SERVER_DIR, 'node_modules/ts-node/register/transpile-only'),
    path.join(SERVER_DIR, 'src/index.ts'),
  ], {
    cwd: tmp,
    env: {
      PATH: process.env['PATH'] ?? '', HOME: tmp,
      TS_NODE_PROJECT: path.join(SERVER_DIR, 'tsconfig.json'),
      NODE_ENV: SERVE ? 'production' : 'development', PORT: String(port), CACHE_DIR: cache,
      AUDIO_DIR: path.join(tmp, 'audio'), AVATAR_DIR: path.join(tmp, 'avatar'),
      OPENWEATHER_API_KEY: 'test-key-not-real', DEFAULT_LAT: '0', DEFAULT_LON: '0',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout?.on('data', (d: Buffer) => { out += d.toString() })
  child.stderr?.on('data', (d: Buffer) => { out += d.toString() })
  const deadline = Date.now() + 90_000
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`server exited early (${child.exitCode}):\n${out.slice(-2000)}`)
    try { if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) break } catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, 250))
  }
  return {
    base: `http://127.0.0.1:${port}`,
    log: () => out,
    stop: () => new Promise<void>(resolve => {
      child.once('exit', () => { fs.rmSync(tmp, { recursive: true, force: true }); resolve() })
      child.kill('SIGTERM')
      setTimeout(() => child.kill('SIGKILL'), 5000).unref()
    }),
  }
}

/** Listen to the server's events as a kiosk, collecting `plex-couch` frames. */
function kioskEvents(base: string): { frames: unknown[]; close(): void } {
  const frames: unknown[] = []
  const ac = new AbortController()
  void (async () => {
    try {
      const res = await fetch(`${base}/api/system/events?role=kiosk`, { signal: ac.signal })
      const reader = res.body!.getReader()
      let buf = ''
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        buf += Buffer.from(value).toString('utf8')
        let i
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, i); buf = buf.slice(i + 2)
          if (/^event: plex-couch$/m.test(chunk)) {
            const data = chunk.split('\n').find(l => l.startsWith('data: '))?.slice(6)
            if (data) frames.push(JSON.parse(data))
          }
        }
      }
    } catch { /* closed */ }
  })()
  return { frames, close: () => ac.abort() }
}

const wait = (ms: number) => new Promise(r => setTimeout(r, ms))
async function until(fn: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms
  while (Date.now() < end) { if (fn()) return true; await wait(100) }
  return fn()
}

async function main() {
  const state: State = { sessions: ['tv', 'kiosk'], commands: [], requests: [] }
  const stack = await fakeStack(state)
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-couch-cache-'))
  // The Watch/Play list: the show on now, a film on the list, one finished, one dropped, a game.
  fs.writeFileSync(path.join(cache, 'media.json'), JSON.stringify([
    { id: 'a', title: 'Harbour Lights', type: 'show', done: false, status: 'in_progress', plexKey: '100' },
    { id: 'b', title: 'Paper Moon Rising', type: 'movie', done: false, status: 'not_started' },
    { id: 'c', title: 'Old Finished Film', type: 'movie', done: true, status: 'done' },
    { id: 'd', title: 'Gave Up Show', type: 'show', done: false, status: 'dropped' },
    { id: 'e', title: 'Some Game', type: 'game', done: false, status: 'in_progress' },
    { id: 'f', title: 'Never Downloaded', type: 'movie', done: false, status: 'not_started' },
  ]))
  const toolResults: string[] = []
  const tool: { name: string; args: Record<string, unknown> } = { name: 'whats_on_tv', args: { character: 'the diver' } }
  const ollama = await fakeOllama(tool, toolResults)
  const server = await boot({
    MEDIA_PLEX_URL: stack.url, MEDIA_PLEX_TOKEN: 'fake-token',
    MEDIA_SEERR_URL: stack.url, MEDIA_SEERR_KEY: 'fake-key',
    OLLAMA_URL: ollama.url, OLLAMA_MODEL: 'fake', COUCH_POLL_MS: '1000',
  }, cache)
  const get = async <T>(p: string) => { const r = await fetch(server.base + p); return { status: r.status, body: await r.json() as T } }
  const post = async <T>(p: string, b: unknown) => {
    const r = await fetch(server.base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })
    return { status: r.status, body: await r.json() as T }
  }

  try {
    console.log('\nWhat is on the TV')
    type Now = { session: null | { key: string; heading: string; label?: string; title: string; player: { id: string; title: string; state: string }; offsetMs: number; durationMs: number; user?: string; cast: { name: string; role?: string; guest?: boolean }[]; directors: string[]; genres?: string[] }; upNext: null | { key: string; label?: string; title: string }; list: { id: string; title: string }[]; others: unknown[]; here: boolean }
    const now = await get<Now>('/api/plex/couch')
    const s = now.body.session
    check('the TV session is picked, not the kiosk\'s own player', s?.player.id === TV_ID && now.body.here === true, now.body)
    check('it is about the show and the episode', s?.heading === 'Harbour Lights' && s.label === 'S1 · E2' && s.title === 'Low Tide', s)
    check('with where it is and who is watching', s?.offsetMs === 1_260_000 && s.durationMs === 2_820_000 && s.user === 'Daniel', s)
    check('the cast is the regulars, then the episode\'s guest marked as a guest',
      !!s && s.cast.map(p => p.name).join(',') === 'Mara Ellison,Tom Achebe,Lena Voss,Ravi Mendez,Odile Brand'
        && s.cast.find(p => p.name === 'Odile Brand')?.guest === true && !s.cast.find(p => p.name === 'Mara Ellison')?.guest, s?.cast)
    check('the episode\'s director and the show\'s genres', s?.directors[0] === 'Sam Okafor' && s.genres?.[0] === 'Drama', s)
    check('up next is the following episode', now.body.upNext?.key === '103' && now.body.upNext.label === 'S1 · E3', now.body.upNext)
    check('the list leaves out the show on now, finished, dropped and games',
      now.body.list.map(i => i.title).join(',') === 'Paper Moon Rising,Never Downloaded', now.body.list)

    console.log('\nPick for us')
    type Pick = { id: string; title: string; source: string; plexKey?: string; tmdbId?: number }
    const pool = await get<{ pool: Pick[]; trending: boolean }>('/api/plex/couch/pick?from=both')
    const t = (n: string) => pool.body.pool.find(p => p.title === n)
    check('a list film Plex has is playable (found by searching the library)', t('Paper Moon Rising')?.source === 'list' && t('Paper Moon Rising')?.plexKey === '300', pool.body)
    check('a list film Plex does not have is still offered, without a key', !!t('Never Downloaded') && !t('Never Downloaded')?.plexKey, pool.body)
    check('trending in the library is playable', t('Glass Orchard')?.source === 'trending' && t('Glass Orchard')?.plexKey === '400', pool.body)
    check('trending not in the library is requestable', t('Northern Static')?.tmdbId === 9002 && !t('Northern Static')?.plexKey, pool.body)
    check('a title on the list and trending comes up once, as the list\'s', pool.body.pool.filter(p => p.title === 'Paper Moon Rising').length === 1)
    const list = await get<{ pool: Pick[] }>('/api/plex/couch/pick?from=list')
    check('"our list" is the list alone', list.body.pool.every(p => p.source === 'list') && list.body.pool.length === 3, list.body)
    const trend = await get<{ pool: Pick[] }>('/api/plex/couch/pick?from=trending')
    check('"trending" is trending alone', trend.body.pool.every(p => p.source === 'trending'), trend.body)

    console.log('\nThe TV from the couch')
    const pause = await post<{ ok?: boolean }>('/api/plex/couch/tv', { player: TV_ID, action: 'pause' })
    check('pause goes to the TV through the Companion relay', pause.status === 200 && state.commands.at(-1)?.path === '/player/playback/pause' && state.commands.at(-1)?.target === TV_ID, state.commands)
    const bad = await post('/api/plex/couch/tv', { player: 'x;rm', action: 'pause' })
    check('a bad player id is refused', bad.status === 400)
    const playShow = await post<{ key: string; title: string }>('/api/plex/couch/play', { key: '100', player: TV_ID })
    check('playing a show on the TV starts its next episode', playShow.status === 200 && playShow.body.key === '102' && state.commands.at(-1)?.key === '/library/metadata/102', { body: playShow.body, cmd: state.commands.at(-1) })
    const playHere = await post<{ key: string }>('/api/plex/couch/play', { key: '300' })
    const before = state.commands.length
    check('"play here" sends nothing to the TV and answers with the key', playHere.body.key === '300' && state.commands.length === before)

    console.log('\nThe kiosk hears when the TV starts and stops')
    const ev = kioskEvents(server.base)
    await wait(300)
    state.sessions = ['kiosk']
    const stopped = await until(() => ev.frames.some(f => (f as Now).session === null), 6000)
    check('a frame says the TV stopped', stopped, ev.frames.length)
    const n0 = ev.frames.length
    state.sessions = ['tv-paused']
    const started = await until(() => ev.frames.slice(n0).some(f => (f as Now).session?.player.state === 'paused'), 6000)
    check('a frame says it is on again, paused', started, ev.frames.slice(n0))
    const n1 = ev.frames.length
    await wait(2500)
    check('nothing is said while nothing changes', ev.frames.length === n1, ev.frames.slice(n1))
    ev.close()

    console.log('\nBy voice')
    state.sessions = ['tv']
    const chat = await post<{ reply: string; display?: { kind: string; action: string }; tools?: string[] }>('/api/chat', { messages: [{ role: 'user', content: 'who plays the diver?' }] })
    check('whats_on_tv runs and puts the couch screen up', chat.body.display?.kind === 'plex' && chat.body.display.action === 'couch', chat.body)
    check('it answers who plays the character from the credits, and how long is left',
      toolResults.some(r => /The Diver is played by Odile Brand \(a guest star/.test(r) && /26 min left/.test(r)), toolResults)

    tool.name = 'pick_for_us'; tool.args = { from: 'trending' }
    const pick = await post<{ display?: { action: string; spin?: { from: string; land: { title: string; source: string } } } }>('/api/chat', { messages: [{ role: 'user', content: 'pick something new for us' }] })
    check('pick_for_us spins the roulette on a trending title, and says what it landed on',
      pick.body.display?.action === 'couch' && pick.body.display.spin?.from === 'trending' && pick.body.display.spin.land.source === 'trending'
        && toolResults.some(r => r.includes(`Landed on ${pick.body.display!.spin!.land.title}`)), { display: pick.body.display, toolResults })

    if (SERVE) {
      console.log(`\nServing on ${server.base} — Ctrl-C to stop.`)
      await new Promise(() => { /* forever */ })
    }
  } finally {
    if (!SERVE) {
      await server.stop()
      await stack.close()
      await ollama.close()
      fs.rmSync(cache, { recursive: true, force: true })
    }
  }
  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}

main().catch(err => { console.error(err); process.exit(1) })
