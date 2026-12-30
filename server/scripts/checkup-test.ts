// Proves the morning server check-up (src/checkup.ts) against the REAL server,
// with a fake Sonarr, Radarr, qBittorrent and two fake AI PCs.
//
//   npm run test:checkup                 (from server/)
//   npm run test:checkup -- --serve      keeps it up on :3001 with the built client
//
// The fakes are the situations that bit: the library drive at 99%, a queue
// of torrents whose seeders cannot be reached, an import that failed, a show
// with a whole season missing, and two PCs where one lacks a model the other
// has and the other has its AI switched off.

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
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

async function freePort(): Promise<number> {
  const s = net.createServer()
  await new Promise<void>(r => s.listen(0, '127.0.0.1', r))
  const port = (s.address() as net.AddressInfo).port
  await new Promise<void>(r => s.close(() => r()))
  return port
}
async function listen(handler: http.RequestListener, host = '127.0.0.1', port = 0): Promise<{ url: string; port: number; close(): Promise<void> }> {
  const server = http.createServer(handler)
  await new Promise<void>(r => server.listen(port, host, r))
  const p = (server.address() as net.AddressInfo).port
  return { url: `http://${host}:${p}`, port: p, close: () => new Promise<void>(r => server.close(() => r())) }
}
function json(res: http.ServerResponse, body: unknown, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body))
}
async function body(req: http.IncomingMessage): Promise<string> {
  let b = ''; for await (const c of req) b += c; return b
}

const H = (n: number) => n.toString(16).padStart(40, '0')
const now = Math.floor(Date.now() / 1000)
const TB = 1e12, GB = 1e9

// ── Fakes ────────────────────────────────────────────────────────────────────

const commands: unknown[] = []
const qbitCalls: string[] = []

function sonarr(): http.RequestListener {
  return async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    if (url.pathname === '/api/v3/diskspace') return json(res, [
      { path: '/', label: '', freeSpace: 8 * GB, totalSpace: 98 * GB },
      { path: '/tv', label: 'Library', freeSpace: 30 * GB, totalSpace: 4 * TB },
      { path: '/downloads', label: 'Downloads', freeSpace: 400 * GB, totalSpace: 1 * TB },
    ])
    if (url.pathname === '/api/v3/series') return json(res, [
      { id: 7, title: 'Tenchi Universe', year: 1995, monitored: true, status: 'ended', statistics: { episodeCount: 26, episodeFileCount: 14, sizeOnDisk: 1 },
        seasons: [{ seasonNumber: 1, monitored: true, statistics: { episodeCount: 13, episodeFileCount: 13 } }, { seasonNumber: 2, monitored: true, statistics: { episodeCount: 13, episodeFileCount: 1 } }] },
      { id: 8, title: 'South Park', year: 1997, monitored: true, status: 'continuing', statistics: { episodeCount: 330, episodeFileCount: 327, sizeOnDisk: 1 },
        seasons: [{ seasonNumber: 29, monitored: true, statistics: { episodeCount: 4, episodeFileCount: 1 } }] },
      { id: 9, title: 'Complete Show', year: 2001, monitored: true, status: 'ended', statistics: { episodeCount: 10, episodeFileCount: 10 }, seasons: [] },
    ])
    if (url.pathname === '/api/v3/queue') return json(res, { records: [
      { id: 101, downloadId: H(4).toUpperCase(), title: 'x', trackedDownloadState: 'importFailed', status: 'completed',
        series: { title: 'Golden Boy' }, episode: { id: 55, seasonNumber: 1, episodeNumber: 3, title: 'Lesson 3' },
        statusMessages: [{ title: 'x', messages: ['Not enough free space'] }] },
    ] })
    if (url.pathname === '/api/v3/command' && req.method === 'POST') { commands.push(JSON.parse(await body(req))); return json(res, { id: 1 }) }
    json(res, { error: 'no' }, 404)
  }
}
function radarr(): http.RequestListener {
  return (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    if (url.pathname === '/api/v3/movie') return json(res, [
      { id: 3, title: 'Perfect Blue', year: 1997, hasFile: false, monitored: true, status: 'released' },
      { id: 4, title: 'Future Film', year: 2027, hasFile: false, monitored: true, status: 'announced' },
    ])
    if (url.pathname === '/api/v3/queue') return json(res, { records: [] })
    json(res, { error: 'no' }, 404)
  }
}
function qbit(): http.RequestListener {
  const torrent = (n: number, name: string, extra: Record<string, unknown>) => ({
    hash: H(n), name, state: 'stalledDL', progress: 0.4, size: 2 * GB, downloaded: 0.8 * GB, dlspeed: 0, upspeed: 0, eta: 8640000,
    num_seeds: 0, num_leechs: 0, num_complete: 12, num_incomplete: 3, ratio: 0, added_on: now - 3 * 3600, category: 'tv-sonarr', ...extra,
  })
  return async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    if (url.pathname === '/api/v2/auth/login') { res.writeHead(200, { 'set-cookie': 'SID=abc; path=/' }); return res.end('Ok.') }
    if (url.pathname === '/api/v2/torrents/info') return json(res, [
      torrent(1, 'Show.A.S01E01.1080p', {}),
      torrent(2, 'Show.B.S02E05.1080p', {}),
      torrent(3, 'Show.C.S03E09.720p', {}),
      torrent(4, 'Golden.Boy.S01E03', { state: 'stalledUP', progress: 1, downloaded: 2 * GB, num_complete: 0 }),
      torrent(5, 'Moving.Along.S01E02', { state: 'downloading', dlspeed: 3e6, num_seeds: 9 }),
    ])
    if (url.pathname === '/api/v2/transfer/info') return json(res, { connection_status: 'connected', dht_nodes: 300 })
    if (url.pathname === '/api/v2/transfer/speedLimitsMode') return res.end('0')
    if (url.pathname === '/api/v2/app/preferences') return json(res, { max_active_downloads: 25, queueing_enabled: true, save_path: '/downloads', alt_dl_limit: 0, alt_up_limit: 0, max_connec: 1500 })
    if (req.method === 'POST') { qbitCalls.push(`${url.pathname} ${await body(req)}`); res.writeHead(200); return res.end('Ok.') }
    json(res, [], 200)
  }
}

/** Two "PCs" on two loopback addresses: same port, different answers. */
let bOff = false
function pc(): http.RequestListener {
  const COMMON = {
    UNETLoader: ['anima-aesthetic-v1.1.safetensors', 'anima-turbo-v1.1.safetensors', 'krea2_turbo_fp8_scaled.safetensors', 'moss_image_sft_int8_convrot.safetensors',
      'qwen_image_2.1_int8_convrot.safetensors', 'ideogram_4.6_int8_convrot.safetensors', 'animos_v2a_int8_convrot_bf16attn.safetensors',
      'Wan2_2-I2V_AniSoraV3_2_HIGH_14B_fp8_e4m3fn_scaled_KJ.safetensors', 'Wan2_2-I2V_AniSoraV3_2_LOW_14B_fp8_e4m3fn_scaled_KJ.safetensors'],
    CLIPLoader: ['qwen_3_06b_base.safetensors', 'qwen3vl_4b_fp8_scaled.safetensors', 'qwen3.5_9b_w4a8_gptq.safetensors', 'qwen3vl_8b_int8_convrot.safetensors', 'umt5_xxl_fp8_e4m3fn_scaled.safetensors'],
    VAELoader: ['qwen_image_vae.safetensors', 'flux2-vae_small.safetensors', 'flux2-vae.safetensors', 'qwen_image_2.1_vae_bf16.safetensors', 'wan_2.1_vae.safetensors'],
    CheckpointLoaderSimple: ['waiIllustriousSDXL_v160.safetensors'],
    UpscaleModelLoader: ['4x-UltraSharpV2.safetensors'],
    LoraLoaderModelOnly: [] as string[],
    ModelPatchLoader: [] as string[],
  }
  // loklo_pc also has MiniMax H3; lokloComputer does not.
  const H3 = { UNETLoader: ['minimax_h3_fl2va_pruned_int8_convrot.safetensors'], CLIPLoader: ['qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors'], VAELoader: ['minimax_h3_video_vae_int8_convrot.safetensors', 'minimax_h3_audio_vae_fp32.safetensors'] }
  const INPUT: Record<string, string> = { UNETLoader: 'unet_name', CLIPLoader: 'clip_name', VAELoader: 'vae_name', CheckpointLoaderSimple: 'ckpt_name', LoraLoaderModelOnly: 'lora_name', UpscaleModelLoader: 'model_name', ModelPatchLoader: 'name' }
  const NODES = new Set(['Ideogram4Scheduler', 'ReferenceMultiLatent', 'Ideogram46Snapback'])
  return async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    const a = req.socket.localAddress?.endsWith('.2')
    const off = !a && bOff
    if (url.pathname === '/status') return json(res, {
      desired: off ? 'off' : 'on', phase: off ? 'off' : 'on', since: new Date().toISOString(), detail: '', services: {},
      gpu: off ? null : { name: 'RTX 4090', usedMb: a ? 9000 : 15800, totalMb: 24564 }, ollamaLoaded: [], models: { total: 12, done: 12, current: null, failed: [] },
    })
    if (url.pathname === '/power' && req.method === 'POST') { qbitCalls.push(`power ${a ? 'A' : 'B'} ${await body(req)}`); return json(res, { desired: 'on', phase: 'starting', since: '', detail: '', services: {}, gpu: null, ollamaLoaded: [], models: { total: 0, done: 0, current: null, failed: [] } }) }
    if (off) { res.writeHead(503); return res.end() }
    const m = url.pathname.match(/^\/object_info\/(.+)$/)
    if (m) {
      const node = decodeURIComponent(m[1]!)
      if (NODES.has(node)) return json(res, { [node]: { input: {} } })
      if (!INPUT[node]) return json(res, {})
      const have = [...((COMMON as Record<string, string[]>)[node] ?? []), ...(!a ? ((H3 as Record<string, string[]>)[node] ?? []) : [])]
      return json(res, { [node]: { input: { required: { [INPUT[node]!]: [have, {}] } } } })
    }
    if (url.pathname === '/api/tags') return json(res, { models: a ? [{ name: 'qwen3.5:9b' }, { name: 'gemma4:26b' }] : [{ name: 'qwen3.5:9b' }, { name: 'gemma4:26b' }, { name: 'qwen3:8b' }] })
    json(res, { error: 'no' }, 404)
  }
}

// ── The server ───────────────────────────────────────────────────────────────

async function boot(env: Record<string, string>, port: number) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-checkup-'))
  let out = ''
  const child: ChildProcess = spawn(process.execPath, [
    '-r', path.join(SERVER_DIR, 'node_modules/ts-node/register/transpile-only'),
    path.join(SERVER_DIR, 'src/index.ts'),
  ], {
    cwd: tmp,
    env: {
      PATH: process.env['PATH'] ?? '', HOME: tmp, TS_NODE_PROJECT: path.join(SERVER_DIR, 'tsconfig.json'),
      NODE_ENV: SERVE ? 'production' : 'development', PORT: String(port), CACHE_DIR: path.join(tmp, 'cache'),
      AUDIO_DIR: path.join(tmp, 'audio'), AVATAR_DIR: path.join(tmp, 'avatar'), OPENWEATHER_API_KEY: 'test-key-not-real',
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
    await sleep(250)
  }
  return {
    base: `http://127.0.0.1:${port}`, log: () => out,
    stop: () => new Promise<void>(resolve => {
      child.once('exit', () => { fs.rmSync(tmp, { recursive: true, force: true }); resolve() })
      child.kill('SIGTERM'); setTimeout(() => child.kill('SIGKILL'), 5000).unref()
    }),
  }
}

interface Fix { id: string; label: string; confirm?: string; open?: string; done?: string }
interface Item { id: string; level: string; title: string; detail: string; lines?: string[]; fixes: Fix[] }
interface Section { id: string; level: string; summary: string; items: Item[] }
interface Report { id: string; kind: string; level: string; headline: string; sections: Section[] }

async function main() {
  const fakes = [await listen(sonarr()), await listen(radarr()), await listen(qbit())]
  const pcPort = await freePort()
  const pcs = [await listen(pc(), '127.0.0.2', pcPort), await listen(pc(), '127.0.0.3', pcPort)]
  const server = await boot({
    MEDIA_PLEX_URL: 'http://127.0.0.1:1', MEDIA_PLEX_TOKEN: 'x',
    MEDIA_SONARR_URL: fakes[0]!.url, MEDIA_SONARR_KEY: 'k',
    MEDIA_RADARR_URL: fakes[1]!.url, MEDIA_RADARR_KEY: 'k',
    MEDIA_QBIT_URL: fakes[2]!.url, MEDIA_QBIT_USER: 'u', MEDIA_QBIT_PASS: 'p',
    AI_BOXES: 'lokloComputer=127.0.0.2, loklo_pc=127.0.0.3',
    AI_BOX_AGENTS: `lokloComputer=http://127.0.0.2:${pcPort}, loklo_pc=http://127.0.0.3:${pcPort}`,
    AI_BOX_AGENT_TOKEN: 't',
    COMFYUI_URL: `http://127.0.0.2:${pcPort}`, OLLAMA_URL: `http://127.0.0.2:${pcPort}`,
  }, SERVE ? 3001 : await freePort())
  const call = async (method: string, p: string, b?: unknown) => {
    const r = await fetch(`${server.base}${p}`, { method, headers: { 'content-type': 'application/json' }, ...(b ? { body: JSON.stringify(b) } : {}) })
    return { status: r.status, body: await r.json() as Record<string, unknown> }
  }
  try {
    console.log('Check-up')
    const first = await call('GET', '/api/checkup')
    check('no report before the first run', first.body['report'] === null, first.body)
    check('the morning run is on at 08:00 by default', (first.body['settings'] as { time?: string })?.time === '08:00', first.body)

    const run = await call('POST', '/api/checkup/run')
    const r = run.body['report'] as Report
    check('Check now writes a report', run.status === 200 && !!r?.id, run.body)
    const sec = (id: string) => r.sections.find(s => s.id === id)!
    const items = (id: string) => sec(id)?.items ?? []
    const all = r.sections.flatMap(s => s.items)

    // Disks
    const lib = items('disks').find(i => i.id === 'disk:/tv')
    check('the library drive at 99% is an error', lib?.level === 'error', items('disks'))
    const sys = items('disks').find(i => i.id === 'disk:/')
    check('the system disk at 8 GB free is an error', sys?.level === 'error', sys)
    check('a roomy download drive is fine', items('disks').find(i => i.id === 'disk:/downloads')?.level === 'ok')
    check('the disks section says how many are getting full', /2 of 3 drives getting full/.test(sec('disks').summary), sec('disks').summary)

    // Downloads
    const reach = items('downloads').find(i => /Cannot reach the seeders/.test(i.title))
    check('three unreachable torrents are one grouped item', reach?.title === 'Cannot reach the seeders (3)', items('downloads').map(i => i.title))
    check('…with a reannounce fix for all three', reach?.fixes.some(f => /Ask the trackers again \(3\)/.test(f.label)) ?? false, reach?.fixes)
    check('…and the names listed', (reach?.lines ?? []).length === 3, reach?.lines)
    check('the stack-wide cause comes first', /cannot reach their seeders/.test(items('downloads')[0]?.title ?? ''), items('downloads').map(i => i.title))
    check('a torrent moving fine is not listed', !all.some(i => (i.lines ?? []).some(l => /Moving/.test(l))))

    // Imports
    const imp = items('imports').find(i => /import failed/i.test(i.title))
    check('the failed import is in Imports, not Downloads', !!imp && !items('downloads').some(i => /import/i.test(i.title)), items('imports'))
    check('…named by its show', (imp?.lines ?? []).some(l => /Golden Boy/.test(l)), imp?.lines)
    const replace = imp?.fixes.find(f => /Replace/.test(f.label))
    check('…replacing it asks a second tap', !!replace?.confirm, imp?.fixes)

    // Missing
    const tenchi = items('missing').find(i => /Tenchi Universe/.test(i.title))
    check('a show with gaps is listed with its count', /12 episodes missing/.test(tenchi?.title ?? ''), items('missing').map(i => i.title))
    check('…with a search for its worst season', tenchi?.fixes.some(f => f.label === 'Search season 2') ?? false, tenchi?.fixes)
    check('a show with nothing missing is not', !items('missing').some(i => /Complete Show/.test(i.title)))
    check('a released film not in the library is listed', items('missing').some(i => /Perfect Blue/.test(i.title)))
    check('an unreleased film is not', !items('missing').some(i => /Future Film/.test(i.title)))

    // PCs
    const a = items('pcs').find(i => i.id === 'pc:lokloComputer'.toLowerCase())
    check('the PC that is on counts its picture and language models', /picture model/.test(a?.detail ?? '') && /2 language models/.test(a?.detail ?? ''), a)
    check('…and names what the other PC has that it lacks', (a?.lines ?? []).some(l => /MiniMax H3/.test(l)) && (a?.lines ?? []).some(l => /qwen3:8b/.test(l)), a?.lines)
    check('…which makes it a warning', a?.level === 'warn', a)

    // The headline
    check('the headline counts what needs doing', /things need you/.test(r.headline), r.headline)

    // Fixes
    const search = tenchi!.fixes.find(f => f.label === 'Search season 2')!
    const done = await call('POST', '/api/checkup/fix', { id: search.id })
    check('Search season 2 runs Sonarr\'s SeasonSearch', done.status === 200 && commands.some(c => JSON.stringify(c).includes('"SeasonSearch"') && JSON.stringify(c).includes('"seasonNumber":2')), { done: done.body, commands })
    const after = (await call('GET', '/api/checkup')).body['report'] as Report
    const tenchiAfter = after.sections.flatMap(s => s.items).find(i => /Tenchi/.test(i.title))
    check('…and the report marks it done for every screen', !!tenchiAfter?.fixes.find(f => f.id === search.id)?.done, tenchiAfter?.fixes)

    const reann = reach!.fixes.find(f => /Ask the trackers again/.test(f.label))!
    const rr = await call('POST', '/api/checkup/fix', { id: reann.id })
    await sleep(1500)
    check('Ask the trackers again runs on the three hashes the card showed', rr.status === 200 && qbitCalls.some(c => c.includes('/reannounce') && c.includes(H(1))), { rr: rr.body, qbitCalls })

    bOff = true
    const r2 = (await call('POST', '/api/checkup/run')).body['report'] as Report
    const b = r2.sections.find(x => x.id === 'pcs')!.items.find(i => i.id === 'pc:loklo-pc')
    check('a PC with its AI switched off says so and offers to turn it on', /switched off/.test(b?.title ?? '') && (b?.fixes.some(f => /Turn loklo_pc's AI on/.test(f.label)) ?? false), b)
    const power = b!.fixes.find(f => /Turn/.test(f.label))!
    const pw = await call('POST', '/api/checkup/fix', { id: power.id })
    check('Turn the AI on goes to that PC\'s agent', pw.status === 200 && qbitCalls.some(c => c.startsWith('power B') && c.includes('"on":true')), { pw: pw.body, qbitCalls })
    bOff = false

    const stale = await call('POST', '/api/checkup/fix', { id: 'f999999' })
    check('an unknown fix id is refused, not guessed at', stale.status === 409, stale.body)
    const bad = await call('POST', '/api/checkup/fix', { id: '../x' })
    check('a malformed fix id is a 400', bad.status === 400)

    const st = await call('POST', '/api/checkup/settings', { time: '07:00', enabled: true })
    check('the morning time can be changed', (st.body['settings'] as { time?: string }).time === '07:00', st.body)
    const badSt = await call('POST', '/api/checkup/settings', { time: '7am' })
    check('a bad time keeps the old one', (badSt.body['settings'] as { time?: string }).time === '07:00', badSt.body)

    if (SERVE) {
      console.log(`\nServing on ${server.base} — Ctrl-C to stop`)
      await new Promise(() => undefined)
    }
  } finally {
    if (!SERVE) {
      await server.stop()
      for (const f of [...fakes, ...pcs]) await f.close()
    }
  }
  console.log(`\n${passed} passed, ${failed} failed`)
  if (failed) { console.log(server.log().slice(-3000)); process.exit(1) }
}

main().catch(err => { console.error(err); process.exit(1) })
