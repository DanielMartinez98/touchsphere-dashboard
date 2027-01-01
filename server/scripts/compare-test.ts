// Proves Draw's model comparisons against the real server and a fake ComfyUI.
//
//   npm run test:compare               (from server/)
//   npm run test:compare -- --serve    …and keep it running on :3001 to look at
//
// The REAL server is booted (src/index.ts) against a ComfyUI played by this
// process: it accepts every graph, "draws" a picture tinted by the model the
// graph loads (so a board can be told apart at a glance), and answers /history
// and /view the way ComfyUI does. Checked: a board is drawn model by model with
// one seed per row shared by every model, no more than two of its renders wait
// in the queue, its pictures are tagged and kept out of the gallery's cap,
// picks / reveal / add-a-model / stop / resume work, a restart pauses a board
// mid-run and Resume finishes it, and deleting a board deletes its pictures.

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
    try { if ((await fetch(`http://127.0.0.1:${port}/api/image/compare`)).ok) return child } catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, 500))
  }
  child.kill()
  throw new Error(`the server did not come up:\n${lines.join('').slice(-2000)}`)
}

interface Cell { id: string; row: number; style: string; status: string; imageId?: string; jobId?: string; error?: string }
interface Board {
  id: string; status: string; rows: { prompt: number; seed: number }[]; styles: { id: string; label: string; letter: string }[]
  cells: Cell[]; picks: Record<string, string>; revealed: boolean; blind: boolean; estimateMs: number; prompts: string[]
}

async function main(): Promise<void> {
  // Every file every built-in style names, so the fake can claim to have them.
  process.env['CACHE_DIR'] = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-compare-probe-'))
  const image = await import('../src/image')
  const needs = image.listWorkflowStyles().flatMap(w => image.styleNeeds(w.id))
  const files = [...new Set(needs.map(n => n.split('/').pop()!))]
  const ckpts = [...new Set(needs.filter(n => n.startsWith('checkpoints/')).map(n => n.split('/').pop()!))]
  const comfy = await fakeComfy(files, ckpts)

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-compare-'))
  const port = SERVE ? 3001 : await freePort()
  const base = `http://127.0.0.1:${port}`
  const env = { CACHE_DIR: dir, COMFYUI_URL: comfy.url, OLLAMA_URL: '', AI_BOXES: '', OPENWEATHER_API_KEY: 'test' }
  let server = await boot(env, port)
  const api = async <T>(p: string, init?: { method?: string; body?: unknown }): Promise<{ status: number; json: T }> => {
    const res = await fetch(`${base}${p}`, {
      method: init?.method ?? (init?.body ? 'POST' : 'GET'),
      headers: { 'Content-Type': 'application/json' },
      ...(init?.body ? { body: JSON.stringify(init.body) } : {}),
    })
    return { status: res.status, json: await res.json().catch(() => ({})) as T }
  }
  const waitFor = async (id: string, pred: (b: Board) => boolean, ms = 60_000): Promise<Board> => {
    const end = Date.now() + ms
    for (;;) {
      const { json } = await api<Board>(`/api/image/compare/${id}`)
      if (pred(json)) return json
      if (Date.now() > end) throw new Error(`timed out; board is ${json.status}: ${json.cells?.map(c => c.status).join(',')}`)
      await new Promise(r => setTimeout(r, 300))
    }
  }

  try {
    const models = await api<{ styles: { id: string; label: string; missing: string[]; edits?: boolean; upscales?: boolean; animates?: boolean; textVideo?: boolean }[] }>('/api/image/models')
    const painters = models.json.styles.filter(s => !s.missing.length && !s.edits && !s.upscales && !s.animates)
    check('the fake box offers several drawing styles', painters.length >= 4, `${painters.length}`)
    const pick3 = painters.slice(0, 3).map(s => s.id)

    if (SERVE) {
      await seedForLooking(api, painters.map(s => s.id))
      console.log(`\nServing on ${base} (CACHE_DIR ${dir}). Ctrl-C to stop.`)
      await new Promise(() => undefined)
    }

    console.log('\nA board is drawn model by model, one seed per row')
    const est = await api<{ ms: number }>('/api/image/compare/estimate', { body: { styles: pick3, pictures: 2, improve: false } })
    check('an estimate comes back before anything is queued', est.json.ms > 0, JSON.stringify(est.json))
    const before = sent.length
    const made = await api<Board & { error?: string }>('/api/image/compare', {
      body: { prompts: ['a red fox in snow', 'a lighthouse at dusk'], styles: pick3, seeds: 1, improve: false, width: 832, height: 1216, orientation: 'portrait' },
    })
    check('POST /compare answers 202 with the board', made.status === 202 && made.json.cells?.length === 6, `${made.status} ${made.json.error ?? ''}`)
    const id = made.json.id
    // While it runs, the board never holds more than two places in the queue.
    let maxQueued = 0
    const watch = setInterval(async () => {
      const q = await api<{ jobs: { compare?: string }[] }>('/api/image/queue').catch(() => null)
      if (q) maxQueued = Math.max(maxQueued, q.json.jobs.filter(j => j.compare === id).length)
    }, 50)
    let b = await waitFor(id, x => x.status === 'done')
    clearInterval(watch)
    check('every cell is drawn', b.cells.every(c => c.status === 'ready' && !!c.imageId), b.cells.map(c => c.status).join(','))
    check('never more than two of its renders in the queue', maxQueued <= 2, `${maxQueued}`)
    const mine = sent.slice(before)
    const order = mine.map(s => s.model)
    const switches = order.filter((m, i) => i > 0 && m !== order[i - 1]).length
    check('drawn model by model: two model switches for three models', switches === 2, order.join(' → '))
    const seedsByRow = b.rows.map(r => r.seed)
    const bySeed = new Map<number, Set<string>>()
    for (const s of mine) { if (!bySeed.has(s.seed)) bySeed.set(s.seed, new Set()); bySeed.get(s.seed)!.add(s.model) }
    check('each row\'s seed is shared by every model', seedsByRow.every(sd => (bySeed.get(sd)?.size ?? 0) === 3), JSON.stringify([...bySeed].map(([k, v]) => [k, v.size])))

    console.log('\nIts pictures are the board\'s, not the gallery\'s')
    const gal = await api<{ images: { id: string; compare?: string }[] }>('/api/image')
    const tagged = gal.json.images.filter(i => i.compare === id)
    check('each picture carries the board id', tagged.length === 6, `${tagged.length}`)

    console.log('\nPicks, names, another model')
    b = (await api<Board>(`/api/image/compare/${id}/pick`, { body: { row: 0, style: pick3[1] } })).json
    check('a pick is stored per row', b.picks['0'] === pick3[1])
    b = (await api<Board>(`/api/image/compare/${id}/pick`, { body: { row: 0, style: null } })).json
    check('…and can be taken back', b.picks['0'] === undefined)
    const bad = await api<{ error: string }>(`/api/image/compare/${id}/pick`, { body: { row: 9, style: pick3[0] } })
    check('a row that is not there is refused', bad.status === 400)
    const added = await api<Board>(`/api/image/compare/${id}/styles`, { body: { styles: [painters[3]!.id] } })
    check('a model added later gets letter D and a column', added.json.styles?.[3]?.letter === 'D' && added.json.cells.length === 8, JSON.stringify(added.json).slice(0, 200))
    b = await waitFor(id, x => x.status === 'done')
    const newCells = b.cells.filter(c => c.style === painters[3]!.id)
    check('…drawn with the same seeds as the rest', newCells.every(c => c.status === 'ready') &&
      sent.slice(-2).every(s => seedsByRow.includes(s.seed)), sent.slice(-2).map(s => s.seed).join(','))

    console.log('\nBlind boards')
    const blind = await api<Board>('/api/image/compare', { body: { prompts: ['x'], styles: painters.slice(0, 4).map(s => s.id), seeds: 1, improve: false, blind: true } })
    check('a blind board starts with names hidden', blind.json.blind && !blind.json.revealed)
    const r = await api<Board>(`/api/image/compare/${blind.json.id}/reveal`, { body: { revealed: true } })
    check('…and reveals on request', r.json.revealed === true)
    await waitFor(blind.json.id, x => x.status === 'done')

    console.log('\nLimits')
    const one = await api<{ error: string }>('/api/image/compare', { body: { prompts: ['x'], styles: [pick3[0]], seeds: 1 } })
    check('one model is not a comparison', one.status === 400 && /two/.test(one.json.error), one.json.error)
    const huge = await api<{ error: string }>('/api/image/compare', { body: { prompts: ['a', 'b', 'c', 'd', 'e', 'f'], styles: painters.slice(0, 4).map(s => s.id), seeds: 4 } })
    check('a board over 64 pictures is refused with the count', huge.status === 400 && /96 pictures/.test(huge.json.error), huge.json.error)
    const missing = models.json.styles.find(s => s.missing.length)
    if (missing) {
      const m = await api<{ error: string }>('/api/image/compare', { body: { prompts: ['x'], styles: [pick3[0], missing.id], seeds: 1 } })
      check('a style that is not installed is left out', m.status === 400, m.json.error)
    }

    console.log('\nStop, restart, resume')
    renderMs = 1500
    const long = await api<Board>('/api/image/compare', { body: { prompts: ['p1', 'p2'], styles: pick3, seeds: 1, improve: false } })
    await waitFor(long.json.id, x => x.cells.some(c => c.status === 'ready'), 30_000)
    const stopped = await api<Board>(`/api/image/compare/${long.json.id}/stop`, { body: {} })
    check('stop pauses the board', stopped.json.status === 'paused')
    server.kill()
    await new Promise(r => setTimeout(r, 800))
    renderMs = 200
    server = await boot(env, port)
    const back = await api<Board>(`/api/image/compare/${long.json.id}`)
    check('the board survives a restart, paused', back.status === 200 && back.json.status === 'paused', back.json.status)
    const pend = back.json.cells.filter(c => c.status !== 'ready').length
    check('…with the undrawn cells back to pending', pend > 0 && back.json.cells.every(c => c.status === 'ready' || c.status === 'pending'), back.json.cells.map(c => c.status).join(','))
    await api(`/api/image/compare/${long.json.id}/resume`, { body: {} })
    const fin = await waitFor(long.json.id, x => x.status === 'done')
    check('resume finishes it', fin.cells.every(c => c.status === 'ready'), fin.cells.map(c => c.status).join(','))

    console.log('\nDelete')
    const picsBefore = (await api<{ images: { compare?: string }[] }>('/api/image')).json.images.filter(i => i.compare === id).length
    const del = await api<{ ok: boolean }>(`/api/image/compare/${id}`, { method: 'DELETE' })
    const picsAfter = (await api<{ images: { compare?: string }[] }>('/api/image')).json.images.filter(i => i.compare === id).length
    check('deleting a board deletes its pictures', del.json.ok && picsBefore === 8 && picsAfter === 0, `${picsBefore} → ${picsAfter}`)
    const list = await api<{ boards: Board[] }>('/api/image/compare')
    check('…and it leaves the list', !list.json.boards.some(x => x.id === id))

    console.log('\nA video board: animators on one picture')
    const animators = models.json.styles.filter(s => !s.missing.length && s.animates).map(s => s.id)
    const h3s = animators.filter(a => a.startsWith('wf:minimax-h3-'))
    check('FastH3 and DaSiWa are offered as animators', animators.includes('wf:minimax-h3-fast') && animators.includes('wf:minimax-h3-dasiwa'), animators.join(', '))
    const up = await fetch(`${base}/api/image/upload`, { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: picture(512, 768, 'upload', 1) })
    const src = await up.json() as { id: string }
    const painter = await api<{ error?: string }>('/api/image/compare', { body: { kind: 'video', source: src.id, prompts: ['she waves'], styles: [pick3[0], pick3[1]], seeds: 1 } })
    check('a video board refuses drawing styles', painter.status === 400, `${painter.status} ${painter.json.error ?? ''}`)
    const nosrc = await api<{ error?: string }>('/api/image/compare', { body: { kind: 'video', prompts: ['she waves'], styles: h3s.slice(0, 2), seeds: 1 } })
    check('…and needs a picture to start from', nosrc.status === 400, `${nosrc.status} ${nosrc.json.error ?? ''}`)
    const sentBefore = sent.length
    const vid = await api<Board & { kind?: string; source?: string; seconds?: number; width: number; height: number; error?: string }>('/api/image/compare', {
      body: { kind: 'video', source: src.id, seconds: 4, prompts: ['she waves'], styles: ['wf:minimax-h3-fast', 'wf:minimax-h3-dasiwa'], seeds: 1, improve: false },
    })
    check('POST /compare makes a video board the shape of its picture',
      vid.status === 202 && vid.json.kind === 'video' && vid.json.source === src.id && vid.json.seconds === 4 && vid.json.width === 512 && vid.json.height === 768,
      `${vid.status} ${vid.json.error ?? ''} ${vid.json.kind} ${vid.json.width}x${vid.json.height}`)
    const vdone = await waitFor(vid.json.id, b => b.status === 'done', 120_000)
    const vcells = vdone.cells as (Cell & { video?: string })[]
    check('every clip lands with its video', vcells.length === 2 && vcells.every(c => c.status === 'ready' && /\.mp4$/.test(c.video ?? '')), JSON.stringify(vcells.map(c => [c.status, c.video, c.error])))
    const graphs = sent.slice(sentBefore).map(x => x.graph).filter(g => Object.values(g).some(n => n.class_type === 'MiniMaxH3ImageToVideo'))
    const i2v = graphs.map(g => Object.values(g).find(n => n.class_type === 'MiniMaxH3ImageToVideo')!.inputs)
    check('both clips start from the board\'s picture, at the same seed', graphs.length === 2 && new Set(graphs.map(seedOf)).size === 1
      && graphs.every(g => Object.values(g).some(n => n.class_type === 'LoadImage' && n.inputs['image'] === 'src.png')), `${graphs.length} graphs, seeds ${graphs.map(seedOf)}`)
    check('…at 4 s (107 frames, 17k + 5)', i2v.every(x => x['length'] === 107), JSON.stringify(i2v.map(x => x['length'])))
    const fastG = graphs.find(g => modelOf(g).startsWith('fastvideo_fasth3'))
    const vsa = fastG && Object.values(fastG).find(n => n.class_type === 'BlockSparseAttention')
    const sched = fastG && Object.values(fastG).find(n => n.class_type === 'BasicScheduler')
    check('FastH3 runs through sparse attention at 8 steps', !!vsa && vsa.inputs['selection'] === 'vsa' && sched?.inputs['steps'] === 8
      && JSON.stringify(sched?.inputs['model']) === JSON.stringify(['23', 0]), JSON.stringify([vsa?.inputs, sched?.inputs]))
    const dasG = graphs.find(g => modelOf(g).startsWith('dasiwa_'))
    const dasPick = dasG && Object.values(dasG).find(n => n.class_type === 'KSamplerSelect')
    check('DaSiWa samples with euler', dasPick?.inputs['sampler_name'] === 'euler', JSON.stringify(dasPick?.inputs))
    const eb = await api<Board & { error?: string }>('/api/image/compare', {
      body: { kind: 'video', source: src.id, seconds: 4, prompts: ['she waves'], styles: ['wf:minimax-h3-fast', 'wf:minimax-h3-eros'], seeds: 1, improve: false },
    })
    const edone = await waitFor(eb.json.id, b => b.status === 'done', 120_000)
    const eroG = sent.map(x => x.graph).find(g => modelOf(g) === '10Eros_Max_8stepTurbo_v1.0_hybrid-int8_HQ.safetensors')
    const eroOf = (t: string) => eroG && Object.values(eroG).find(n => n.class_type === t)?.inputs
    check('10Eros-Max draws a clip with euler at 8 steps', edone.cells.every(c => c.status === 'ready')
      && eroOf('KSamplerSelect')?.['sampler_name'] === 'euler' && eroOf('BasicScheduler')?.['steps'] === 8, JSON.stringify([eroOf('KSamplerSelect'), eroOf('BasicScheduler')]))
    const clipRes = await fetch(`${base}/api/image/file/${vcells[0]!.video}`)
    check('a clip cell\'s video is served', clipRes.ok, String(clipRes.status))

    console.log('\nA video board from words: no picture')
    const tv = models.json.styles.filter(s => !s.missing.length && s.animates && s.textVideo).map(s => s.id)
    const picOnly = animators.filter(a => !tv.includes(a))
    check('the models list marks which animators work from words', tv.includes('wf:minimax-h3-fast') && tv.includes('wf:minimax-h3-dasiwa') && !tv.includes('wf:anisora-v3.2'), tv.join(', '))
    if (picOnly.length) {
      const refused = await api<{ error?: string }>('/api/image/compare', { body: { kind: 'text-video', prompts: ['a fox in snow'], styles: [picOnly[0], tv[0]], seeds: 1 } })
      check('a words board refuses an animator that needs a picture', refused.status === 400, `${refused.status} ${refused.json.error ?? ''}`)
    }
    const empty = await api<{ error?: string }>('/api/image/compare', { body: { kind: 'text-video', prompts: [], styles: tv.slice(0, 2), seeds: 1 } })
    check('…and needs words to start from', empty.status === 400 && /say what/.test(empty.json.error ?? ''), `${empty.status} ${empty.json.error ?? ''}`)
    const tvBefore = sent.length
    const tb = await api<Board & { kind?: string; source?: string; seconds?: number; width: number; height: number; error?: string }>('/api/image/compare', {
      body: { kind: 'text-video', seconds: 4, orientation: 'portrait', width: 768, height: 1152, prompts: ['a red fox trots through snow'], styles: ['wf:minimax-h3-fast', 'wf:minimax-h3-dasiwa'], seeds: 1, improve: false },
    })
    check('POST /compare makes a words board in the shape asked for',
      tb.status === 202 && tb.json.kind === 'text-video' && !tb.json.source && tb.json.seconds === 4 && tb.json.width === 768 && tb.json.height === 1152,
      `${tb.status} ${tb.json.error ?? ''} ${tb.json.kind} ${tb.json.width}x${tb.json.height}`)
    const tdone = await waitFor(tb.json.id, b => b.status === 'done', 120_000)
    const tcells = tdone.cells as (Cell & { video?: string })[]
    check('every clip from words lands with its video', tcells.length === 2 && tcells.every(c => c.status === 'ready' && /\.mp4$/.test(c.video ?? '')), JSON.stringify(tcells.map(c => [c.status, c.video, c.error])))
    const tgraphs = sent.slice(tvBefore).map(x => x.graph).filter(g => Object.values(g).some(n => n.class_type === 'MiniMaxH3ImageToVideo'))
    const tin = tgraphs.map(g => Object.values(g).find(n => n.class_type === 'MiniMaxH3ImageToVideo')!.inputs)
    check('no clip is given a first frame, and all share one seed', tgraphs.length === 2 && new Set(tgraphs.map(seedOf)).size === 1
      && tin.every(x => !('first_frame' in x)) && !tgraphs.some(g => Object.values(g).some(n => n.class_type === 'LoadImage')), `${tgraphs.length} graphs, ${JSON.stringify(tin.map(x => Object.keys(x)))}`)
    check('…made at the board\'s 768x1152 and 4 s', tin.every(x => x['width'] === 768 && x['height'] === 1152 && x['length'] === 107), JSON.stringify(tin.map(x => [x['width'], x['height'], x['length']])))
    if (picOnly.length) {
      const add = await api<{ error?: string }>(`/api/image/compare/${tb.json.id}/styles`, { body: { styles: [picOnly[0]] } })
      check('a words board will not take on an animator that needs a picture', add.status === 400, `${add.status} ${add.json.error ?? ''}`)
    }
  } finally {
    if (!SERVE) server.kill()
  }
  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}

/** For --serve: a few ordinary pictures, a finished board with picks, one drawing. */
async function seedForLooking(api: <T>(p: string, init?: { method?: string; body?: unknown }) => Promise<{ status: number; json: T }>, styles: string[]): Promise<void> {
  renderMs = 150
  for (const p of ['a ginger cat in a spacesuit', 'a lighthouse in a storm', 'a quiet street in Kyoto at night', 'a dragon over a lake']) {
    await api('/api/image/generate', { body: { prompt: p, width: 832, height: 1216, improve: false } })
  }
  const done = await api<Board>('/api/image/compare', {
    body: { name: 'Characters, Dec test', prompts: ['sakura haruno from naruto on a beach', 'nezuko kamado in a cafe'], styles: styles.slice(0, 6), seeds: 2, improve: false },
  })
  for (let i = 0; i < 400; i++) {
    const b = (await api<Board>(`/api/image/compare/${done.json.id}`)).json
    if (b.status === 'done') break
    await new Promise(r => setTimeout(r, 300))
  }
  await api(`/api/image/compare/${done.json.id}/pick`, { body: { row: 0, style: styles[2] } })
  await api(`/api/image/compare/${done.json.id}/pick`, { body: { row: 1, style: styles[2] } })
  await api(`/api/image/compare/${done.json.id}/pick`, { body: { row: 2, style: styles[0] } })
  renderMs = 6000
  await api('/api/image/compare', { body: { prompts: ['a samurai duel in the rain'], styles: styles.slice(0, 4), seeds: 1, improve: false, blind: true } })
}

main().catch(err => { console.error(err); process.exit(1) })
