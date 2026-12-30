// Proves the picture of the day against the real server and a fake ComfyUI.
//
//   npm run test:daily-picture               (from server/)
//   npm run test:daily-picture -- --serve    …and keep it running on :3001 to look at
//
// The REAL server is booted (src/index.ts) against a ComfyUI played by this
// process (the same fake as test:compare). Checked: "Paint one now" queues one
// ordinary render whose request carries the season and a title from the
// Watch/Play list, the finished picture becomes the rest-mode backdrop, Keep
// and Skip count toward the model, Skip deletes the picture and the backdrop
// falls back to the last one kept, the scheduler starts a picture by itself
// inside its window, and the weighting favours a kept model.

import http from 'http'
import net from 'net'
import fs from 'fs'
import os from 'os'
import path from 'path'
import zlib from 'zlib'
import { spawn, type ChildProcess } from 'child_process'

const SERVE = process.argv.includes('--serve')
const SERVER_DIR = path.resolve(__dirname, '..')

let passed = 0
let failed = 0
function check(name: string, ok: boolean, detail = ''): void {
  if (ok) { passed++; console.log(`  ✓ ${name}`) }
  else    { failed++; console.log(`  ✗ ${name}${detail ? `\n      ${detail}` : ''}`) }
}

type Graph = Record<string, { class_type: string; inputs: Record<string, unknown> }>

// ── A picture, drawn without a GPU ──────────────────────────────────────────

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})
function crc(b: Buffer): number { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 0xff]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }
function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length)
  const td = Buffer.concat([Buffer.from(type), data])
  const c = Buffer.alloc(4); c.writeUInt32BE(crc(td))
  return Buffer.concat([len, td, c])
}
function hash(s: string): number { let h = 2166136261; for (const ch of s) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619) } return h >>> 0 }
function hsl(h: number, s: number, l: number): [number, number, number] {
  const a = s * Math.min(l, 1 - l)
  const f = (n: number) => { const k = (n + h / 30) % 12; return l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)) }
  return [f(0) * 255, f(8) * 255, f(4) * 255]
}

/** A small landscape: sky in the model's colour, a sun placed by the seed, two hills. */
function picture(w: number, h: number, model: string, seed: number): Buffer {
  const hue = hash(model) % 360
  const sx = 0.2 + (seed % 97) / 97 * 0.6
  const sy = 0.18 + (seed % 31) / 31 * 0.2
  const raw = Buffer.alloc((w * 3 + 1) * h)
  const [sr, sg, sb] = hsl((hue + 40) % 360, 0.9, 0.7)
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0
    const t = y / h
    const [r0, g0, b0] = hsl(hue, 0.55, 0.25 + t * 0.35)
    const hill1 = 0.68 + 0.06 * Math.sin((y * 0) + 0)
    for (let x = 0; x < w; x++) {
      const u = x / w
      let r = r0, g = g0, b = b0
      const d = Math.hypot(u - sx, (t - sy) * (h / w))
      if (d < 0.09) { r = sr; g = sg; b = sb }
      const ridge1 = hill1 + 0.05 * Math.sin(u * 6 + (seed % 7))
      const ridge2 = 0.8 + 0.04 * Math.sin(u * 9 + (seed % 5))
      if (t > ridge1) { const c = hsl((hue + 180) % 360, 0.35, 0.3); r = c[0]; g = c[1]; b = c[2] }
      if (t > ridge2) { const c = hsl((hue + 160) % 360, 0.4, 0.18); r = c[0]; g = c[1]; b = c[2] }
      const o = y * (w * 3 + 1) + 1 + x * 3
      raw[o] = r; raw[o + 1] = g; raw[o + 2] = b
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 1 })), chunk('IEND', Buffer.alloc(0)),
  ])
}

// ── The fake ComfyUI ────────────────────────────────────────────────────────

interface Sent { id: string; graph: Graph; model: string; seed: number; readyAt: number; w: number; h: number }
const sent: Sent[] = []
let renderMs = 300
/** Node classes answered with {} — a style that needs one shows as not installed. */
const absentNodes = new Set(['Anima38BV2Loader'])

function modelOf(g: Graph): string {
  for (const n of Object.values(g)) {
    for (const k of ['ckpt_name', 'unet_name']) if (typeof n.inputs[k] === 'string') return n.inputs[k] as string
  }
  return 'unknown'
}
function seedOf(g: Graph): number {
  for (const n of Object.values(g)) {
    for (const k of ['seed', 'noise_seed']) if (typeof n.inputs[k] === 'number') return n.inputs[k] as number
  }
  return 0
}
function sizeOf(g: Graph): [number, number] {
  for (const n of Object.values(g)) {
    if (typeof n.inputs['width'] === 'number' && typeof n.inputs['height'] === 'number') return [n.inputs['width'] as number, n.inputs['height'] as number]
  }
  return [832, 1216]
}

async function fakeComfy(files: string[], ckpts: string[]): Promise<{ url: string }> {
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', c => { body += c })
    req.on('end', () => {
      const url = req.url ?? ''
      const json = (o: unknown) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(o)) }
      if (url.startsWith('/object_info/')) {
        const cls = decodeURIComponent(url.slice('/object_info/'.length))
        if (absentNodes.has(cls)) return json({})
        const list = [files]
        return json({ [cls]: { input: { required: {
          unet_name: list, clip_name: list, clip_name1: list, clip_name2: list, vae_name: list, ckpt_name: [ckpts],
          lora_name: list, model_name: list, name: list, control_net_name: [['controlnet-union-sdxl-promax.safetensors']],
          sampler_name: [['euler', 'euler_ancestral', 'er_sde', 'res_multistep', 'dpmpp_2m']],
          scheduler: [['simple', 'normal', 'beta', 'sgm_uniform', 'karras']],
        } } } })
      }
      if (url === '/object_info') return json({})
      if (url === '/prompt') {
        const g = (JSON.parse(body) as { prompt: Graph }).prompt
        const id = `p${sent.length + 1}-${Date.now().toString(36)}`
        // One at a time, like a real card: each render starts when the last ends.
        const last = sent.length ? sent[sent.length - 1]!.readyAt : 0
        const [w, h] = sizeOf(g)
        sent.push({ id, graph: g, model: modelOf(g), seed: seedOf(g), readyAt: Math.max(Date.now(), last) + renderMs, w, h })
        return json({ prompt_id: id, number: sent.length })
      }
      if (url.startsWith('/history/')) {
        const id = decodeURIComponent(url.slice('/history/'.length))
        const s = sent.find(x => x.id === id)
        if (!s || Date.now() < s.readyAt) return json({})
        // An animator's graph saves a clip and its poster, the way SaveVideo reports one.
        const clip = Object.values(s.graph).some(n => n.class_type === 'SaveVideo')
        return json({ [id]: { outputs: {
          '9': { images: [{ filename: `${id}.png`, subfolder: '', type: 'output' }] },
          ...(clip ? { '15': { images: [{ filename: `${id}.mp4`, subfolder: '', type: 'output' }], animated: [true] } } : {}),
        }, status: { completed: true, status_str: 'success' } } })
      }
      if (url.startsWith('/view')) {
        const q = new URL(url, 'http://x').searchParams
        const clip = sent.find(x => `${x.id}.mp4` === q.get('filename'))
        if (clip) { res.setHeader('Content-Type', 'video/mp4'); return res.end(Buffer.from(`fake clip ${clip.model} ${clip.seed}`)) }
        const s = sent.find(x => `${x.id}.png` === q.get('filename'))
        if (!s) { res.statusCode = 404; return res.end() }
        // Drawn at a quarter of the asked size: a board is about telling models apart.
        res.setHeader('Content-Type', 'image/png')
        return res.end(picture(Math.max(64, Math.round(s.w / 4)), Math.max(64, Math.round(s.h / 4)), s.model, s.seed))
      }
      if (url === '/queue') {
        const now = Date.now()
        const live = sent.filter(x => x.readyAt > now)
        return json({ queue_running: live.slice(0, 1).map(x => [0, x.id]), queue_pending: live.slice(1).map(x => [0, x.id]) })
      }
      if (url === '/system_stats') return json({ devices: [{ name: 'Fake 4090', vram_free: 20e9, vram_total: 24e9 }] })
      if (url.startsWith('/upload/image')) return json({ name: 'src.png', subfolder: '', type: 'input' })
      if (url === '/free' || url === '/interrupt') return json({})
      return json({})
    })
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  return { url: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}` }
}

// ── The real server ─────────────────────────────────────────────────────────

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
    try { if ((await fetch(`http://127.0.0.1:${port}/api/daily-picture`)).ok) return child } catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, 500))
  }
  child.kill()
  throw new Error(`the server did not come up:\n${lines.join('').slice(-2000)}`)
}

interface Entry { day: string; status: string; style: string; styleLabel: string; request: string; theme: string[]; imageId?: string; verdict?: string; error?: string }
interface View {
  settings: { on: boolean; hour: number; models: string[] }
  day: string; today: Entry | null; waiting: string
  backdrop: { day: string; imageId: string; url: string; style: string; verdict: string | null } | null
  likes: { style: string; kept: number; skipped: number }[]; history: Entry[]
  ok?: boolean; why?: string
}

async function main(): Promise<void> {
  // Every file every built-in style names, so the fake can claim to have them.
  process.env['CACHE_DIR'] = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-daily-probe-'))
  const image = await import('../src/image')
  const needs = image.listWorkflowStyles().flatMap(w => image.styleNeeds(w.id))
  const files = [...new Set(needs.map(n => n.split('/').pop()!))]
  const ckpts = [...new Set(needs.filter(n => n.startsWith('checkpoints/')).map(n => n.split('/').pop()!))]
  const comfy = await fakeComfy(files, ckpts)

  console.log('\nThe weighting favours what was kept')
  const dp = await import('../src/daily-picture')
  check('an unseen model scores a half', dp.likeScore(undefined) === 0.5)
  const tally = { a: { label: 'A', kept: 6, skipped: 0 }, b: { label: 'B', kept: 0, skipped: 6 } }
  let picksA = 0
  for (let i = 0; i < 1000; i++) if (dp.chooseStyle(['a', 'b'], tally, '', i / 1000) === 'a') picksA++
  check('a model kept six times comes up far more than one skipped six times', picksA > 900, `${picksA}/1000`)
  check('yesterday\'s model is less likely tomorrow', dp.chooseStyle(['a', 'b'], {}, 'a', 0.5) === 'b')

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-daily-'))
  // Something in progress on the Watch/Play list, for the picture to be about.
  fs.writeFileSync(path.join(dir, 'media.json'), JSON.stringify([
    { id: 'm1', title: 'Frieren', type: 'show', done: false, status: 'in_progress', starred: true },
    { id: 'm2', title: 'Old Film', type: 'movie', done: true, status: 'done' },
  ]))
  const port = SERVE ? 3001 : await freePort()
  const base = `http://127.0.0.1:${port}`
  const env: Record<string, string> = { CACHE_DIR: dir, COMFYUI_URL: comfy.url, OLLAMA_URL: '', AI_BOXES: '', OPENWEATHER_API_KEY: 'test', TZ: 'UTC', DEFAULT_LAT: '', DEFAULT_LON: '' }
  let server = await boot(env, port)
  const api = async <T>(p: string, body?: unknown): Promise<{ status: number; json: T }> => {
    const res = await fetch(`${base}${p}`, {
      method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
    return { status: res.status, json: await res.json().catch(() => ({})) as T }
  }
  const waitFor = async (pred: (v: View) => boolean, ms = 30_000): Promise<View> => {
    const end = Date.now() + ms
    for (;;) {
      const { json } = await api<View>('/api/daily-picture')
      if (pred(json)) return json
      if (Date.now() > end) throw new Error(`timed out: ${JSON.stringify({ today: json.today, waiting: json.waiting })}`)
      await new Promise(r => setTimeout(r, 300))
    }
  }
  const gallery = async () => (await api<{ images: { id: string }[] }>('/api/image')).json.images ?? []
  const stateFile = path.join(dir, 'daily-picture-state.json')

  try {
    if (SERVE) {
      await api('/api/daily-picture/now', {})
      await waitFor(v => v.today?.status === 'ready')
      console.log(`\nServing on ${base} (CACHE_DIR ${dir}). Ctrl-C to stop.`)
      await new Promise(() => undefined)
    }

    console.log('\nOut of the box')
    const v0 = (await api<View>('/api/daily-picture')).json
    check('on by default, at 4 AM', v0.settings.on === true && v0.settings.hour === 4, JSON.stringify(v0.settings))
    check('nothing painted and no backdrop yet', !v0.today && !v0.backdrop)

    console.log('\nPaint one now')
    const before = sent.length
    const now = await api<View>('/api/daily-picture/now', {})
    check('it starts', now.status === 200 && now.json.today?.status === 'drawing', JSON.stringify(now.json.today ?? now.json.why))
    const req = now.json.today?.request ?? ''
    check('the request is about the show in progress', /world of Frieren/.test(req), req)
    check('and the season', /winter|New Year|Christmas|spring|summer|autumn/i.test(req), req)
    check('the theme names both in words', (now.json.today?.theme ?? []).includes('Frieren'), JSON.stringify(now.json.today?.theme))
    const a = await waitFor(v => v.today?.status === 'ready' || v.today?.status === 'failed')
    check('it is drawn', a.today?.status === 'ready', a.today?.error ?? '')
    check('as one ordinary render', sent.length === before + 1, `${sent.length - before}`)
    const g = sent[sent.length - 1]!
    check('upright, for the wall', g.h > g.w, `${g.w}x${g.h}`)
    check('it is the backdrop, waiting for an answer', a.backdrop?.imageId === a.today?.imageId && a.backdrop?.verdict === null)
    check('it is in the gallery', (await gallery()).some(x => x.id === a.today?.imageId))
    const file = await fetch(`${base}${a.backdrop!.url}`)
    check('the backdrop picture is served', file.ok && (file.headers.get('content-type') ?? '').includes('png'))
    const styleA = a.today!.style

    console.log('\nKeep')
    const kept = (await api<View>(`/api/daily-picture/${a.day}/verdict`, { verdict: 'kept' })).json
    check('the answer sticks', kept.backdrop?.verdict === 'kept')
    check('the model is counted as kept', kept.likes.some(l => l.style === styleA && l.kept === 1))
    check('a bad verdict is refused', (await api(`/api/daily-picture/${a.day}/verdict`, { verdict: 'meh' })).status === 400)

    console.log('\nThe next night, and Skip')
    server.kill(); await new Promise(r => setTimeout(r, 500))
    const st = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as { entries: Entry[] }
    st.entries[0]!.day = '2000-01-01' // make the kept one "an earlier night"
    fs.writeFileSync(stateFile, JSON.stringify(st))
    server = await boot(env, port)
    const v1 = (await api<View>('/api/daily-picture')).json
    check('after a restart the kept picture is still the backdrop', v1.backdrop?.imageId === a.today!.imageId && !v1.today)
    const n2 = await api<View>('/api/daily-picture/now', {})
    check('a new one starts', n2.json.today?.status === 'drawing', JSON.stringify(n2.json.why))
    check('while it draws, the kept one stays up', n2.json.backdrop?.imageId === a.today!.imageId)
    const b = await waitFor(v => v.today?.status === 'ready')
    check('the new one takes over', b.backdrop?.imageId === b.today?.imageId && b.today?.imageId !== a.today!.imageId)
    const skipped = (await api<View>(`/api/daily-picture/${b.day}/verdict`, { verdict: 'skipped' })).json
    check('Skip puts the last kept one back', skipped.backdrop?.imageId === a.today!.imageId, JSON.stringify(skipped.backdrop))
    check('and deletes the skipped picture', !(await gallery()).some(x => x.id === b.today!.imageId))
    check('the skip is counted', skipped.likes.some(l => l.style === b.today!.style && l.skipped >= 1))
    check('a day with no picture cannot be answered', (await api('/api/daily-picture/1999-01-01/verdict', { verdict: 'kept' })).status === 404)

    console.log('\nSettings')
    const off = (await api<View>('/api/daily-picture/settings', { on: false })).json
    check('off hides the backdrop', off.settings.on === false && off.backdrop === null)
    const bad = (await api<View>('/api/daily-picture/settings', { on: true, hour: 99, models: [styleA] })).json
    check('a bad hour is ignored, a model list is kept', bad.settings.hour === 4 && bad.settings.models[0] === styleA)

    console.log('\nThe scheduler, by itself')
    server.kill(); await new Promise(r => setTimeout(r, 500))
    const st2 = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as { entries: Entry[] }
    st2.entries = st2.entries.filter(e => e.day === '2000-01-01')
    fs.writeFileSync(stateFile, JSON.stringify(st2))
    const hourNow = new Date().getUTCHours()
    fs.writeFileSync(path.join(dir, 'daily-picture.json'), JSON.stringify({ on: true, hour: (hourNow + 5) % 24, models: [styleA] }))
    server = await boot({ ...env, DAILY_PICTURE_TICK_MS: '400' }, port)
    const before2 = sent.length
    await new Promise(r => setTimeout(r, 2500))
    check('outside its window it does nothing', sent.length === before2 && !(await api<View>('/api/daily-picture')).json.today)
    await api('/api/daily-picture/settings', { hour: hourNow })
    const auto = await waitFor(v => v.today?.status === 'ready', 20_000)
    check('inside its window it paints one', !!auto.today && sent.length === before2 + 1)
    check('with only the models it may use', auto.today!.style === styleA, auto.today!.style)
    await new Promise(r => setTimeout(r, 2000))
    check('and only one a day', sent.length === before2 + 1, `${sent.length - before2}`)
  } finally {
    if (!SERVE) server.kill()
  }
  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}

main().catch(err => { console.error(err); process.exit(1) })
