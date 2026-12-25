// Proves the 2026-12-11 Draw styles (Krea 2 Turbo, AniMos v2a, Ideogram 4.6
// edit) reach ComfyUI as the graphs measured on the GPU box — with no GPU.
//
//   npm run test:draw-styles      (from server/)
//
// A fake ComfyUI in this process records the prompts it is sent; each case
// queues one picture (startImage) and reads the graph back: the prompt in the
// right node, the negative left alone where there is none, the size, steps and
// seed where each graph keeps them. The fake then fails the render.

import http from 'http'
import fs from 'fs'
import os from 'os'
import path from 'path'
import zlib from 'zlib'

const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-draw-styles-'))
process.env['CACHE_DIR'] = cache

let passed = 0
let failed = 0
function check(name: string, ok: boolean, detail = ''): void {
  if (ok) { passed++; console.log(`  ✓ ${name}`) }
  else    { failed++; console.log(`  ✗ ${name}${detail ? `\n      ${detail}` : ''}`) }
}

type Graph = Record<string, { class_type: string; inputs: Record<string, unknown> }>
const prompts: Graph[] = []
let waiting: ((g: Graph) => void) | null = null
/** Node classes the fake ComfyUI answers {} for, as an older ComfyUI does. */
const absentNodes = new Set<string>()

const FILES = [
  'krea2_turbo_fp8_scaled.safetensors', 'qwen3vl_4b_fp8_scaled.safetensors', 'qwen_image_vae.safetensors',
  'krea2_raw_fp8_scaled.safetensors',
  'animos_v2a_int8_convrot_bf16attn.safetensors', 'qwen3.5_9b_w4a8_gptq.safetensors', 'flux2-vae_small.safetensors',
  'ideogram_4.6_int8_convrot.safetensors', 'qwen3vl_8b_int8_convrot.safetensors', 'flux2-vae.safetensors',
  'Anima-Gem-3.8B-v1.safetensors', 'Anima-3.8B-v1.1.safetensors', 'qwen35_4b.safetensors', 'qwen_3_06b_base.safetensors',
  'NoobAI-XL-Vpred-v1.0.safetensors',
]

function fake(req: http.IncomingMessage, res: http.ServerResponse): void {
  let body = ''
  req.on('data', c => { body += c })
  req.on('end', () => {
    const url = req.url ?? ''
    const json = (o: unknown) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(o)) }
    if (url.startsWith('/object_info/')) {
      const cls = decodeURIComponent(url.slice('/object_info/'.length))
      if (absentNodes.has(cls)) return json({})
      return json({ [cls]: { input: { required: {
        unet_name: [FILES], clip_name: [FILES], vae_name: [FILES],
        sampler_name: [['euler', 'uni_pc', 'dpmpp_2m', 'res_multistep']], scheduler: [['simple', 'normal', 'beta']],
        ckpt_name: [FILES],
      } } } })
    }
    if (url.startsWith('/upload/image')) return json({ name: 'src.png', subfolder: '', type: 'input' })
    if (url === '/prompt') {
      const g = (JSON.parse(body) as { prompt: Graph }).prompt
      prompts.push(g)
      waiting?.(g)
      res.statusCode = 400
      return json({ error: { message: 'fake ComfyUI draws nothing' } })
    }
    if (url === '/queue') return json({ queue_running: [], queue_pending: [] })
    if (url === '/system_stats') return json({ devices: [{ vram_free: 24e9, vram_total: 24e9 }] })
    return json({})
  })
}

/** A 2:3 PNG, which is all the gallery needs. */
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
  const raw = Buffer.alloc((w + 1) * h)
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ])
}

async function main(): Promise<void> {
  const server = http.createServer(fake)
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as { port: number }).port
  process.env['COMFYUI_URL'] = `http://127.0.0.1:${port}`

  const image = await import('../src/image')
  const prompter = await import('../src/image-prompt')
  const src = image.addUploadedImage(png(640, 960), 'test picture')
  // The checks below were written against the fixed sizes and the preset's
  // step counts; the Best preset (the default) has a section of its own.
  check('Best is the default quality', image.selectedQuality() === 'best')
  image.setSelectedQuality('standard')

  const render = async (opts: Record<string, unknown>): Promise<Graph> => {
    const got = new Promise<Graph>((resolve, reject) => {
      waiting = resolve
      setTimeout(() => reject(new Error('no prompt reached ComfyUI in 30 s')), 30_000)
    })
    image.startImage({ improve: false, ...opts } as Parameters<typeof image.startImage>[0])
    const g = await got
    waiting = null
    return g
  }
  const of = (g: Graph, cls: string) => Object.values(g).filter(n => n.class_type === cls)
  const one = (g: Graph, cls: string) => of(g, cls)[0]?.inputs ?? {}

  console.log('Krea 2 Turbo')
  let g = await render({ prompt: 'a red fox in the snow', model: 'wf:krea-2-turbo', width: 896, height: 1152 })
  const texts = of(g, 'CLIPTextEncode')
  check('one text node, holding the prompt', texts.length === 1 && String(texts[0]!.inputs['text']).includes('a red fox in the snow'),
    JSON.stringify(texts.map(t => t.inputs['text'])))
  check('negative is a ZeroOut of the prompt', of(g, 'ConditioningZeroOut').length === 1)
  check('8 steps, cfg 1, euler/simple', one(g, 'KSampler')['steps'] === 8 && one(g, 'KSampler')['cfg'] === 1
    && one(g, 'KSampler')['sampler_name'] === 'euler')
  check('portrait latent', Number(one(g, 'EmptyLatentImage')['height']) > Number(one(g, 'EmptyLatentImage')['width']))
  check('krea2 encoder', one(g, 'CLIPLoader')['type'] === 'krea2')
  {
    const l = one(g, 'EmptyLatentImage')
    check('896x1152 lifted into 1024-2048 (1024x1312)', l['width'] === 1024 && l['height'] === 1312, JSON.stringify(l))
    g = await render({ prompt: 'x', model: 'wf:krea-2-turbo', width: 896, height: 896 })
    const sq = one(g, 'EmptyLatentImage')
    check('square 896 lifted to 1024', sq['width'] === 1024 && sq['height'] === 1024, JSON.stringify(sq))
    const wide = image.fitSideRange({ width: 4000, height: 1000 }, 'wf:krea-2-turbo')
    check('long side capped at 2048', wide.width === 2048 && wide.height === 512, JSON.stringify(wide))
    g = await render({ prompt: 'x', model: 'wf:animos-v2a', width: 768, height: 1152 })
    const other = one(g, 'EmptyFlux2LatentImage')
    check('a style without a range keeps 768x1152', other['width'] === 768 && other['height'] === 1152, JSON.stringify(other))
  }

  console.log('Krea 2 prompt rebalance')
  {
    const params = await import('../src/image-params')
    g = await render({ prompt: 'x', model: 'wf:krea-2-turbo' })
    check('off by default: no rebalance node', of(g, 'ConditioningKrea2Rebalance').length === 0)
    params.setParamsFor('wf:krea-2-turbo', { rebalance: 'balanced', rebalanceMultiplier: 2 })
    g = await render({ prompt: 'a red fox', model: 'wf:krea-2-turbo' })
    const rb = of(g, 'ConditioningKrea2Rebalance')
    const k = one(g, 'KSampler')
    check('balanced ×2 spliced on the positive link',
      rb.length === 1 && (k['positive'] as [string])[0] === 'touchsphere_rebalance'
        && rb[0]!.inputs['per_layer_weights'] === '1, 1, 1, 1, 1, 1, 1, 2.5, 5, 1.1, 4, 1'
        && rb[0]!.inputs['multiplier'] === 2 && rb[0]!.inputs['renormalize'] === false
        && rb[0]!.inputs['preset'] === 'custom', JSON.stringify(rb[0]?.inputs))
    const zero = of(g, 'ConditioningZeroOut')[0]!
    check('negative still zeroes the raw encode', g[(zero.inputs['conditioning'] as [string])[0]]!.class_type === 'CLIPTextEncode')
    params.setParamsFor('wf:krea-2-turbo', { rebalance: '1,2,3' })
    check('a list that is not 12 numbers turns it off', params.paramsFor('wf:krea-2-turbo').rebalance === '')
    params.setParamsFor('wf:krea-2-turbo', { rebalance: '0.5 1 1 1 1 1 1 2 4 1 3 1', rebalanceRenormalize: true })
    g = await render({ prompt: 'x', model: 'wf:krea-2-turbo' })
    check('custom gains and the magnitude hold reach the node',
      one(g, 'ConditioningKrea2Rebalance')['per_layer_weights'] === '0.5, 1, 1, 1, 1, 1, 1, 2, 4, 1, 3, 1'
        && one(g, 'ConditioningKrea2Rebalance')['renormalize'] === true)
    g = await render({ prompt: 'x', model: 'wf:animos-v2a' })
    check('other styles never get it', of(g, 'ConditioningKrea2Rebalance').length === 0)
    params.clearParamsFor('wf:krea-2-turbo')

    // Settings → AI devices moves the image service to a box without the node:
    // the old box's cached yes must not outlive the move.
    const bare = http.createServer((_req, res) => { res.setHeader('Content-Type', 'application/json'); res.end('{}') })
    await new Promise<void>(r => bare.listen(0, '127.0.0.1', r))
    const devices = await import('../src/ai-devices')
    check('the first box has the rebalance node', await image.rebalanceAvailable())
    const d = devices.upsertDevice({ name: 'bare box', host: `127.0.0.1:${(bare.address() as { port: number }).port}` })
    devices.assignService('image', d.id)
    check('a box without the node answers no at once, not after a minute', !(await image.rebalanceAvailable()))
    devices.assignService('image', '')
    check('and moving back answers yes again', await image.rebalanceAvailable())
    devices.removeDevice(d.id)
    bare.close()
  }

  console.log('Krea 2 Raw')
  g = await render({ prompt: 'a red fox in the snow', model: 'wf:krea-2-raw', width: 768, height: 1152 })
  {
    const k = one(g, 'KSampler')
    check('52 steps, cfg 3.5', k['steps'] === 52 && k['cfg'] === 3.5, JSON.stringify(k))
    const neg = g[(k['negative'] as [string])[0]]!
    check('negative is its own text encode', neg.class_type === 'CLIPTextEncode' && String(neg.inputs['text']).includes('blurry'),
      JSON.stringify(neg))
    const l = one(g, 'EmptyLatentImage')
    check('768x1152 held to a 1024 long side (688x1024)', l['height'] === 1024 && l['width'] === 688, JSON.stringify(l))
    const ms = Object.entries(g).find(([, n]) => n.class_type === 'ModelSamplingFlux')
    check('sampler reads the model through a size-aware shift', !!ms && (k['model'] as [string])[0] === ms[0]
      && g[(ms[1].inputs['model'] as [string])[0]]!.class_type === 'UNETLoader', JSON.stringify(ms))
    check('shift told the render size', ms?.[1].inputs['width'] === 688 && ms?.[1].inputs['height'] === 1024,
      JSON.stringify(ms?.[1].inputs))
    // Krea's line: mu = 0.5 at 256 px, 1.15 at 1280 px, linear in 16 px tokens.
    // ComfyUI's ModelSamplingFlux works the same line through 256 and 4096 tokens.
    const krea = (w: number, h: number) => { const t = (w / 16) * (h / 16); return 0.5 + (1.15 - 0.5) * (t - 256) / (6400 - 256) }
    const comfy = (w: number, h: number, i: Record<string, unknown>) => {
      const mx = Number(i['max_shift']), b = Number(i['base_shift']), m = (mx - b) / (4096 - 256)
      return (w * h / 256) * m + (b - m * 256)
    }
    const near = [[1024, 1024], [512, 512], [688, 1024], [1280, 1280]].every(([w, h]) =>
      Math.abs(comfy(w!, h!, ms?.[1].inputs ?? {}) - krea(w!, h!)) < 1e-9)
    check("ComfyUI's shift matches Krea's own at 512, 688x1024, 1024 and 1280", near)
    check('turbo keeps ComfyUI\'s fixed shift (no patch)', of(await render({ prompt: 'x', model: 'wf:krea-2-turbo' }), 'ModelSamplingFlux').length === 0)
    g = await render({ prompt: 'x', model: 'wf:krea-2-raw-full' })
    check('raw full twin uses int8', one(g, 'UNETLoader')['unet_name'] === 'krea2_raw_int8_convrot.safetensors')
    check('raw full twin keeps the shift', of(g, 'ModelSamplingFlux').length === 1)
  }

  console.log('AniMos v2a')
  g = await render({ prompt: 'Sakura Haruno from Naruto at the beach', model: 'wf:animos-v2a', seed: 42 })
  const sampler = one(g, 'KSampler')
  const pos = g[(sampler['positive'] as [string])[0]]!.inputs['text']
  const neg = g[(sampler['negative'] as [string])[0]]!.inputs['text']
  check('prompt in the positive', String(pos).includes('Sakura Haruno'), String(pos))
  check('negative is nsfw', String(neg).includes('nsfw'), String(neg))
  check('50 steps at cfg 3', sampler['steps'] === 50 && sampler['cfg'] === 3)
  check('seed 42', sampler['seed'] === 42)
  check('shift 5 and skip-layer 22 on the model', one(g, 'ModelSamplingAuraFlow')['shift'] === 5
    && one(g, 'SkipLayerGuidanceDiTSimple')['single_layers'] === '22')
  check('w4a8 encoder by default', one(g, 'CLIPLoader')['clip_name'] === 'qwen3.5_9b_w4a8_gptq.safetensors')
  g = await render({ prompt: 'x', model: 'wf:animos-v2a-full' })
  check('full twin uses the bf16 encoder', one(g, 'CLIPLoader')['clip_name'] === 'qwen3.5_9b_bf16.safetensors')

  console.log('Krea 2 Turbo (full quality)')
  g = await render({ prompt: 'x', model: 'wf:krea-2-turbo-full' })
  check('int8 weights', one(g, 'UNETLoader')['unet_name'] === 'krea2_turbo_int8_convrot.safetensors')
  check('bf16 encoder, krea2 type', one(g, 'CLIPLoader')['clip_name'] === 'qwen3vl_4b_bf16.safetensors'
    && one(g, 'CLIPLoader')['type'] === 'krea2')
  check('still 8 steps at cfg 1', one(g, 'KSampler')['steps'] === 8 && one(g, 'KSampler')['cfg'] === 1)

  console.log('Ideogram 4.6 edit')
  g = await render({ prompt: 'Change her jacket to red leather.', model: 'wf:ideogram-4.6-edit', source: src.id, seed: 7 })
  const load = Object.entries(g).find(([, n]) => n.class_type === 'LoadImage')!
  check('source in the LoadImage', String(load[1].inputs['image']).length > 0)
  const scale = one(g, 'ImageScale')
  const sched = one(g, 'Ideogram4Scheduler')
  check('scaled to ~1 MP in 64s, portrait', Number(scale['width']) % 64 === 0 && Number(scale['height']) % 64 === 0
    && Number(scale['height']) > Number(scale['width'])
    && Math.abs(Number(scale['width']) * Number(scale['height']) - 1024 * 1024) < 1024 * 1024 * 0.1,
    `${scale['width']}×${scale['height']}`)
  check('scheduler told the same size', sched['width'] === scale['width'] && sched['height'] === scale['height'])
  check('12 steps', sched['steps'] === 12)
  const sc = one(g, 'SamplerCustom')
  check('seed 7, cfg 1', sc['noise_seed'] === 7 && sc['cfg'] === 1)
  check('instruction verbatim in the text node', one(g, 'CLIPTextEncode')['text'] === 'Change her jacket to red leather.',
    String(one(g, 'CLIPTextEncode')['text']))
  check('snapback against the scaled source', (one(g, 'Ideogram46Snapback')['reference'] as [string])[0]
    === Object.entries(g).find(([, n]) => n.class_type === 'ImageScale')![0])
  check('no img2img splice on an editor', !g['touchsphere_source_latent'])
  {
    const needs = image.styleNeeds('wf:ideogram-4.6-edit')
    check('ready when ComfyUI has its nodes', (await image.missingFiles(needs)).length === 0)
    absentNodes.add('Ideogram4Scheduler'); absentNodes.add('Ideogram46Snapback')
    const gone = await image.missingFiles(needs)
    check('greyed on a ComfyUI without its 0.48 nodes, files present',
      gone.length === 2 && gone.includes('nodes/Ideogram4Scheduler') && gone.includes('nodes/Ideogram46Snapback'), JSON.stringify(gone))
    check('other styles are not touched', (await image.missingFiles(image.styleNeeds('wf:krea-2-turbo'))).length === 0)
    absentNodes.clear()
  }
  check('snapback kept for a local edit', one(g, 'SaveImage')['images']?.toString().startsWith(
    Object.entries(g).find(([, n]) => n.class_type === 'Ideogram46Snapback')![0]))
  g = await render({ prompt: 'Make it night with rain.', model: 'wf:ideogram-4.6-edit', source: src.id, seed: 7 })
  {
    const dec = Object.entries(g).find(([, n]) => n.class_type === 'VAEDecode')![0]
    check('snapback bypassed for a whole-picture edit', (one(g, 'SaveImage')['images'] as [string])[0] === dec,
      JSON.stringify(one(g, 'SaveImage')['images']))
  }

  console.log('Settings that fit each model (2026-12-21)')
  {
    const d = image.styleDefaults('wf:krea-2-turbo')
    check('Krea 2 Turbo: cfg marked fixed', d.cfgFixed === true)
    check('Krea 2 Turbo: steps come from the style', d.steps === 8 && d.qualityApplies === false)
    check('Krea 2 Turbo: no turbo LoRA offered', d.turboKnown === false)
    check('Ideogram: cfg marked fixed', image.styleDefaults('wf:ideogram-4.6-edit').cfgFixed === true)
    check('Krea 2 Raw and AniMos: cfg is theirs to tune', !image.styleDefaults('wf:krea-2-raw').cfgFixed
      && !image.styleDefaults('wf:animos-v2a').cfgFixed)
    fs.writeFileSync(path.join(cache, 'image-safety.json'), JSON.stringify({ safeTags: false }))
    check('AniMos with safety tags off: empty negative, not the house one', image.styleNegativeFor('wf:animos-v2a') === '',
      image.styleNegativeFor('wf:animos-v2a'))
    g = await render({ prompt: 'x', model: 'wf:animos-v2a' })
    const s2 = one(g, 'KSampler')
    check('…and the graph gets it empty', g[(s2['negative'] as [string])[0]]!.inputs['text'] === '',
      String(g[(s2['negative'] as [string])[0]]!.inputs['text']))
    fs.rmSync(path.join(cache, 'image-safety.json'))
    check('Krea 2 Raw guide does not claim there is no negative', !image.styleImproverGuideDefault('wf:krea-2-raw').includes('no negative prompt'))
    check('AniMos has its own guide', image.styleImproverGuideDefault('wf:animos-v2a').includes('AniMos'))
  }

  console.log('Anima 3.8B family')
  {
    g = await render({ prompt: 'rebecca \\(one piece\\), one piece, 1girl', model: 'wf:anima-gem-3.8b', seed: 7, width: 768, height: 1152 })
    const ks = one(g, 'KSampler')
    const posN = g[(ks['positive'] as [string])[0]]!
    const negN = g[(ks['negative'] as [string])[0]]!
    check('Gem: prompt in an Anima38BV2Prompt', posN.class_type === 'Anima38BV2Prompt' && String(posN.inputs['prompt']).includes('rebecca'),
      JSON.stringify(posN))
    check('Gem: its own negative in the other prompt node', negN !== posN && String(negN.inputs['prompt']).includes('worst quality'),
      JSON.stringify(negN.inputs))
    check('Gem: cfg 5, res_multistep/beta (steps follow the quality preset)', ks['cfg'] === 5
      && ks['sampler_name'] === 'res_multistep' && ks['scheduler'] === 'beta', JSON.stringify(ks))
    check('Gem: model and 4B encoder', one(g, 'Anima38BV2Loader')['model_name'] === 'Anima-Gem-3.8B-v1.safetensors'
      && one(g, 'AnimaQwen35Loader')['qwen35_model'] === 'qwen35_4b.safetensors')
    check('Gem: portrait latent', Number(one(g, 'EmptySD3LatentImage')['height']) > Number(one(g, 'EmptySD3LatentImage')['width']))
    g = await render({ prompt: 'x', model: 'wf:anima-3.8b-v1-1' })
    const k2 = one(g, 'KSampler')
    const p2 = String(g[(k2['positive'] as [string])[0]]!.inputs['prompt'])
    check('3.8B v1.1: cfg 6, its year tags', k2['cfg'] === 6 && p2.includes('year 2025'), p2)
    g = await render({ prompt: 'x', model: 'wf:anima-gem-3.8b', source: src.id, denoise: 0.65 })
    check('Gem redraw encodes the source with the Qwen-Image VAE', of(g, 'VAEEncode').length === 1
      && one(g, 'KSampler')['latent_image'] !== undefined)
    const miss = await image.missingFiles(['nodes/Anima38BV2Loader'])
    check('the node pack counts as installed when ComfyUI knows it', miss.length === 0, JSON.stringify(miss))
    absentNodes.add('Anima38BV2Loader')
    const miss2 = await image.missingFiles(['nodes/Anima38BV2Loader'])
    check('and as missing when it does not', miss2.length === 1, JSON.stringify(miss2))
    absentNodes.delete('Anima38BV2Loader')
  }

  console.log('NoobAI XL v-pred')
  g = await render({ prompt: 'x', model: 'wf:noobai-xl-vpred-v1' })
  check('v_prediction with zsnr in front of the sampler', one(g, 'ModelSamplingDiscrete')['sampling'] === 'v_prediction'
    && one(g, 'ModelSamplingDiscrete')['zsnr'] === true)
  check('cfg 4.5, euler', one(g, 'KSampler')['cfg'] === 4.5
    && one(g, 'KSampler')['sampler_name'] === 'euler')

  console.log('Improver keeps the opening of a prose prompt')
  {
    const rewrite = 'An anime illustration in the official style of Naruto: Sakura Haruno from Naruto. Sakura Haruno has ' +
      'pink hair styled in a high ponytail and green eyes. She wears her standard ninja attire, consisting of a pink ' +
      'outfit. She stands ready, her pink hair blowing, in a ruined section of Konoha.'
    const out = prompter.stripInvented('sakura haruno', rewrite, true)
    check('opening sentence kept', out.startsWith('An anime illustration in the official style of Naruto: Sakura Haruno'), out)
    check('the guessed-colour sentence dropped', !out.includes('green eyes'), out)
    check('the action sentence kept, colour taken off the hair', out.includes('her hair blowing') && out.includes('Konoha'), out)
    check('tags still filtered by tag', prompter.stripInvented('sakura', '1girl, haruno sakura, pink hair, smile') === '1girl, haruno sakura, smile')
  }

  console.log('Two or more people')
  {
    check('peopleIn counts 2girls', prompter.peopleIn('2girls, haruno sakura, nami (one piece)') === 2)
    check('peopleIn counts 1boy, 1girl', prompter.peopleIn('1boy, 1girl, son goku') === 2)
    check('peopleIn counts "Two people:"', prompter.peopleIn('Two people: Goku and Naruto arm wrestle.') === 2)
    check('peopleIn: solo is one', prompter.peopleIn('1girl, solo, makima') === 1)
    g = await render({ prompt: '1boy, 1girl, son goku, haruno sakura', model: 'wf:anima-3.8b-v1-1', width: 768, height: 768 })
    const l = one(g, 'EmptySD3LatentImage')
    check('a square two-person picture is drawn wide at a megapixel', l['width'] === 1216 && l['height'] === 832, JSON.stringify(l))
    g = await render({ prompt: '1girl, solo, makima', model: 'wf:anima-3.8b-v1-1', width: 768, height: 768 })
    check('a solo one keeps its size', one(g, 'EmptySD3LatentImage')['width'] === 768)
    g = await render({ prompt: '2girls, x', model: 'wf:anima-3.8b-v1-1', source: src.id, denoise: 0.65 })
    check('no regions without the switch', of(g, 'ConditioningSetMask').length === 0)
    image.setFidelity({ groupWide: false })
    g = await render({ prompt: '2girls, x', model: 'wf:anima-3.8b-v1-1', width: 768, height: 768 })
    check('the switch off keeps the size', one(g, 'EmptySD3LatentImage')['width'] === 768)
    image.setFidelity({ groupWide: true })
  }

  console.log('Best quality')
  {
    const params = await import('../src/image-params')
    const lat = (g: Graph) => Object.values(g).find(n => /^Empty.*Latent/.test(n.class_type))?.inputs ?? {}
    image.setSelectedQuality('best')
    g = await render({ prompt: '1girl, solo, makima', model: 'wf:wai-illustrious-v16', width: 768, height: 1152 })
    const ks = of(g, 'KSampler')
    check('WAI: 30 steps on the first pass', ks.some(k => k.inputs['steps'] === 30), JSON.stringify(ks.map(k => k.inputs['steps'])))
    check('WAI: drawn at a megapixel, then a second pass (hires fix)', ks.length === 2 && of(g, 'LatentUpscale').length === 1)
    const up = one(g, 'LatentUpscale')
    check('WAI: enlarged to about 2.25 MP, portrait', Number(up['width']) * Number(up['height']) > 2.1e6 && Number(up['height']) > Number(up['width']), JSON.stringify(up))
    g = await render({ prompt: 'a red fox in the snow', model: 'wf:qwen-image-2.1', width: 768, height: 1152 })
    const ql = Object.values(g).find(n => /Latent/.test(n.class_type) && 'width' in n.inputs)!.inputs
    check('Qwen-Image 2.1: 40 steps', of(g, 'KSampler').some(k => k.inputs['steps'] === 40))
    check('Qwen-Image 2.1: about 2 MP in multiples of 64', Number(ql['width']) * Number(ql['height']) > 1.9e6 && Number(ql['width']) % 64 === 0, JSON.stringify(ql))
    g = await render({ prompt: 'a red fox in the snow', model: 'wf:krea-2-turbo', width: 768, height: 1152 })
    const kl = one(g, 'EmptyLatentImage')
    check('Krea 2 Turbo: still 8 steps, about 2 MP', one(g, 'KSampler')['steps'] === 8 && Number(kl['width']) * Number(kl['height']) > 1.9e6, JSON.stringify(kl))
    g = await render({ prompt: 'x', model: 'wf:anima-turbo-v1-2', width: 896, height: 896 })
    check('Anima Turbo v1.2: its own 8 steps, 1024 square', lat(g)['width'] === 1024 && of(g, 'KSampler').some(k => k.inputs['steps'] === 8))
    params.setParamsFor('wf:anima-turbo-v1-2', { megapixels: 0.5 })
    g = await render({ prompt: 'x', model: 'wf:anima-turbo-v1-2', width: 896, height: 896 })
    check('a megapixel set in Advanced still wins', Number(lat(g)['width']) < 800)
    params.setParamsFor('wf:anima-turbo-v1-2', { megapixels: 0 })
    check('defaults say what Best means', image.styleDefaults('wf:wai-illustrious-v16').bestSteps === 30 && image.styleDefaults('wf:wai-illustrious-v16').bestPixels === 2.25)
    image.setSelectedQuality('standard')
    g = await render({ prompt: 'x', model: 'wf:anima-turbo-v1-2', width: 896, height: 896 })
    check('Standard keeps the fixed size', lat(g)['width'] === 896)
  }

  console.log(`\n${passed} passed, ${failed} failed`)
  fs.rmSync(cache, { recursive: true, force: true })
  process.exit(failed ? 1 : 0)
}

main().catch(err => { console.error(err); process.exit(1) })
