// Proves Kandinsky 6 and "a video from words" reach ComfyUI as the graphs the
// T8 node pack and ComfyUI's H3 template run — with no GPU.
//
//   npm run test:text-video      (from server/)
//
// A fake ComfyUI in this process records the prompts it is sent and fails them.

import http from 'http'
import fs from 'fs'
import os from 'os'
import path from 'path'
import zlib from 'zlib'

const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-text-video-'))
process.env['CACHE_DIR'] = cache

let passed = 0
let failed = 0
function check(name: string, ok: boolean, detail = ''): void {
  if (ok) { passed++; console.log(`  ✓ ${name}`) }
  else    { failed++; console.log(`  ✗ ${name}${detail ? `\n      ${detail}` : ''}`) }
}

type Graph = Record<string, { class_type: string; inputs: Record<string, unknown> }>
let waiting: ((g: Graph) => void) | null = null

const FILES = [
  'k6_pro_distill_int8_convrot.safetensors', 'k6_lite_distill_int8_convrot.safetensors',
  'qwen_2.5_vl_7b_fp8_scaled.safetensors', 'clip_l.safetensors', 'hunyuan_video_vae_bf16.safetensors', 'v1-44.pth',
  'minimax_h3_int8_convrot.safetensors', 'minimax_h3_turbo_int8_convrot.safetensors',
  'qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors', 'minimax_h3_video_vae_int8_convrot.safetensors',
  'minimax_h3_audio_vae_fp32.safetensors',
]

function fake(req: http.IncomingMessage, res: http.ServerResponse): void {
  let body = ''
  req.on('data', c => { body += c })
  req.on('end', () => {
    const url = req.url ?? ''
    const json = (o: unknown) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(o)) }
    if (url.startsWith('/object_info/')) {
      const cls = decodeURIComponent(url.slice('/object_info/'.length))
      return json({ [cls]: { input: { required: {
        unet_name: [FILES], clip_name: [FILES], clip_name1: [FILES], clip_name2: [FILES], vae_name: [FILES],
        tod_vae: [FILES], lora_name: [FILES],
        sampler_name: [['euler', 'uni_pc']], scheduler: [['simple', 'normal']],
      } } } })
    }
    if (url.startsWith('/upload/image')) return json({ name: 'src.png', subfolder: '', type: 'input' })
    if (url === '/prompt') {
      const g = (JSON.parse(body) as { prompt: Graph }).prompt
      waiting?.(g)
      res.statusCode = 400
      return json({ error: { message: 'fake ComfyUI draws nothing' } })
    }
    if (url === '/queue') return json({ queue_running: [], queue_pending: [] })
    if (url === '/system_stats') return json({ devices: [{ vram_free: 24e9, vram_total: 24e9 }] })
    return json({})
  })
}

function png(w: number, h: number): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    return c >>> 0
  })
  const crc = (b: Buffer) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 0xff]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length)
    const td = Buffer.concat([Buffer.from(type), data])
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(td))
    return Buffer.concat([len, td, c])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 0
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(Buffer.alloc((w + 1) * h))), chunk('IEND', Buffer.alloc(0)),
  ])
}

/** Every node id a graph's links point at must exist. */
function dangling(g: Graph): string[] {
  const out: string[] = []
  for (const [id, n] of Object.entries(g)) {
    for (const [k, v] of Object.entries(n.inputs)) {
      if (Array.isArray(v) && typeof v[0] === 'string' && typeof v[1] === 'number' && !(v[0] in g)) out.push(`${id}.${k} → ${v[0]}`)
    }
  }
  return out
}

async function main(): Promise<void> {
  const server = http.createServer(fake)
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  process.env['COMFYUI_URL'] = `http://127.0.0.1:${(server.address() as { port: number }).port}`

  const image = await import('../src/image')
  const tools = await import('../src/routes/image-tools')
  const src = image.addUploadedImage(png(640, 960), 'test picture')

  const render = async (opts: Record<string, unknown>): Promise<{ g: Graph; job: ReturnType<typeof image.startImage> }> => {
    const got = new Promise<Graph>((resolve, reject) => {
      waiting = resolve
      setTimeout(() => reject(new Error('no prompt reached ComfyUI in 30 s')), 30_000)
    })
    const job = image.startImage({ improve: false, ...opts } as Parameters<typeof image.startImage>[0])
    const g = await got
    waiting = null
    return { g, job }
  }
  const of = (g: Graph, cls: string) => Object.values(g).filter(n => n.class_type === cls)
  const one = (g: Graph, cls: string) => of(g, cls)[0]?.inputs ?? {}

  console.log('Which models make a video from words')
  check('H3 does', image.styleTextVideo('wf:minimax-h3'))
  check('Kandinsky Pro and Lite do', image.styleTextVideo('wf:kandinsky6-pro') && image.styleTextVideo('wf:kandinsky6-lite'))
  check('AniSora does not', !image.styleTextVideo('wf:anisora-v3.2'))
  check('Kandinsky animates', image.styleAnimates('wf:kandinsky6-pro') && image.styleIsKandinsky('wf:kandinsky6-lite'))
  check('every file Kandinsky needs is found', (await image.missingFiles(image.styleNeeds('wf:kandinsky6-pro'))).length === 0,
    JSON.stringify(await image.missingFiles(image.styleNeeds('wf:kandinsky6-pro'))))

  console.log('Splitting a prompt into what is seen and what is heard')
  let sp = image.splitKandinskyPrompt('A cat plays piano on a stage. Audio: piano music, the crowd claps.')
  check('audio after "Audio:"', sp.audio === 'piano music, the crowd claps.' && sp.video === 'A cat plays piano on a stage.', JSON.stringify(sp))
  sp = image.splitKandinskyPrompt('Scene: a girl turns and says "good morning!" to the camera.')
  check('speech wrapped in <S>…<E>, label dropped', sp.video === 'a girl turns and says <S>good morning!<E> to the camera.' && sp.audio === '', JSON.stringify(sp))
  sp = image.splitKandinskyPrompt('Rain on a street')
  check('no audio part', sp.video === 'Rain on a street' && sp.audio === '')

  console.log('Kandinsky 6 Pro from words')
  let { g, job } = await render({ prompt: 'A fox runs through snow. Audio: crunching snow, wind.', model: 'wf:kandinsky6-pro', width: 1152, height: 768, seconds: 5 })
  check('no picture nodes', of(g, 'LoadImage').length === 0 && of(g, 'Kandinsky6ImageToVideoAudio').length === 0
    && of(g, 'VAEEncode').length === 0 && of(g, 'Kandinsky6RemoveReferenceLatent').length === 0)
  check('no dangling links', dangling(g).length === 0, dangling(g).join(', '))
  const smp = one(g, 'Kandinsky6Sampler')
  const lat = one(g, 'Kandinsky6EmptyLatent')
  const latId = Object.keys(g).find(id => g[id]!.class_type === 'Kandinsky6EmptyLatent')
  check('sampler starts from the empty latent', Array.isArray(smp['latent']) ? (smp['latent'] as unknown[])[0] === latId
    : Object.values(smp).some(v => Array.isArray(v) && v[0] === latId), JSON.stringify(smp))
  check('landscape, 121 frames for 5 s', Number(lat['width']) > Number(lat['height']) && lat['length'] === 121, JSON.stringify(lat))
  check('area near its trained 864×480', Math.abs(Number(lat['width']) * Number(lat['height']) / (864 * 480) - 1) < 0.1, JSON.stringify(lat))
  check('10 steps, cfg 1', smp['steps'] === 10 && smp['cfg'] === 1, JSON.stringify(smp))
  const enc = of(g, 'Kandinsky6TextEncode').map(n => n.inputs)
  check('captions split', enc.some(e => e['video_caption'] === 'A fox runs through snow.' && e['audio_caption'] === 'crunching snow, wind.'),
    JSON.stringify(enc))
  check('saves an mp4 and a poster', of(g, 'SaveVideo').length === 1 && of(g, 'SaveImage').length === 1)
  check('job has no source and 5 s', !job.source && job.seconds === 5)

  console.log('Kandinsky 6 Lite from a picture')
  ;({ g } = await render({ prompt: 'she waves', model: 'wf:kandinsky6-lite', source: src.id, seconds: 3 }))
  check('picture nodes kept', of(g, 'LoadImage').length === 1 && of(g, 'Kandinsky6ImageToVideoAudio').length === 1)
  check('lite file', one(g, 'UNETLoader')['unet_name'] === 'k6_lite_distill_int8_convrot.safetensors')
  check('73 frames for 3 s', one(g, 'Kandinsky6EmptyLatent')['length'] === 73, JSON.stringify(one(g, 'Kandinsky6EmptyLatent')))
  check('portrait, the picture\'s shape', Number(one(g, 'Kandinsky6EmptyLatent')['height']) > Number(one(g, 'Kandinsky6EmptyLatent')['width']))
  check('no dangling links', dangling(g).length === 0, dangling(g).join(', '))

  console.log('Kandinsky clamps the length to 2-5 s')
  ;({ job } = await render({ prompt: 'x', model: 'wf:kandinsky6-lite', width: 1152, height: 768, seconds: 10 }))
  check('10 s asked → 5 s', job.seconds === 5, String(job.seconds))

  console.log('MiniMax H3 from words')
  ;({ g, job } = await render({ prompt: 'A cat plays piano. Audio: piano.', model: 'wf:minimax-h3', width: 1152, height: 768, seconds: 5 }))
  const h3 = one(g, 'MiniMaxH3ImageToVideo')
  check('no first frame and no picture', !('first_frame' in h3) && of(g, 'LoadImage').length === 0, JSON.stringify(h3))
  check('no dangling links', dangling(g).length === 0, dangling(g).join(', '))
  check('landscape', Number(h3['width']) > Number(h3['height']), JSON.stringify(h3))

  console.log('AniSora still needs a picture')
  job = image.startImage({ prompt: 'x', model: 'wf:anisora-v3.2', width: 1152, height: 768, improve: false })
  check('refused', job.status === 'failed', job.status)

  console.log('Voice: make_video')
  const r = await tools.runImageTool('make_video', { prompt: 'waves on a beach. Audio: seagulls.', orientation: 'landscape', seconds: 4 })
  const d = r.display as { kind?: string; jobId?: string } | undefined
  check('queues a job and opens its frame', d?.kind === 'image' && !!d.jobId, JSON.stringify(r))

  server.close()
  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}

main().catch(err => { console.error(err); process.exit(1) })
