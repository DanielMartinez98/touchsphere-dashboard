// Image generation through ComfyUI, in the background.
//
// Same deal as the voice pipeline: the app only ever talks HTTP, so WHERE
// ComfyUI runs is a `.env` decision (COMFYUI_URL). In practice it runs on the
// box with the GPU — see docker-compose.voice.yml, which is already the file
// that means "the heavy stuff runs here".
//
// The one structural difference from TTS: there is NO fallback. tts.ts can fall
// through kokoro → elevenlabs → espeak and always produce *something*, because
// espeak is local and cannot fail. Image generation has no espeak. If the GPU
// box is off, the honest answer is "the image machine is offline", not a
// degraded picture — so nothing here silently substitutes anything, and the
// tool layer is written to say so out loud.
//
// Generation is a background JOB, not a request, for the same reason guides are:
// a cold ComfyUI pays 20-40 s to load a checkpoint into VRAM before it draws a
// single step, and the assistant cannot hold the conversation open that long.
// startImage() registers the job and returns; the overlay fills in over SSE.
//
// Jobs run ONE AT A TIME. Two SDXL renders on one card don't go twice as fast,
// they thrash VRAM and both get slower — and on a kiosk there is only ever one
// person asking.

import crypto from 'crypto'
import fs from 'fs'
import zlib from 'zlib'
import jpeg from 'jpeg-js'
import { readStructure, CANNY, type HoldMode } from './image-structure'
import path from 'path'
import { broadcast } from './routes/system'
import { advanceSeed, paramsFor, rebalanceWeights, type ImageParams } from './image-params'
import { estimateRender, humanMs, recordRender } from './image-timing'
import { serviceUrl, serviceUrlSettled, onAiServiceChange } from './ai-devices'
import { freeLlama, setVramHooks } from './llm-backend'
import type { AiExchange, PromptLength } from './image-prompt'
import { animateModel, composeAnimatePrompt, composeKontextInstruction, composeRedrawPrompt, visionModel, improvePrompt, preparePrompt, peopleIn, splitPeople, REGION_MAX_PEOPLE, prompterModel, readPrompter, locateBox, resolvePromptOption, ORIGINAL_OPTION, ORIGINAL_NAME } from './image-prompt'

// ── Config ───────────────────────────────────────────────────────────────────

// No sibling-container default, unlike KOKORO_URL. There is no CPU variant of
// this worth running: SDXL on the dashboard box is minutes per image, which
// isn't a fallback, it's a hang. Unset means the feature is off.
//
// Where it is, per call (ai-devices.ts): a machine picked for pictures under
// Settings → AI devices, else COMFYUI_URL as the AI box re-points it. Nothing
// here caches the answer, so a machine picked hours after boot draws the next
// picture.

/** Whether image generation is configured at all. */
export function imagesEnabled(): boolean {
  return comfyUrl() !== ''
}

/** Where ComfyUI is right now: the picked device, else COMFYUI_URL through the AI box. */
export function comfyUrl(): string {
  return serviceUrl('image')
}

// A whole render, not a single HTTP call: queue wait + checkpoint load + steps.
// How long ONE render may take once the GPU is actually working on it. Raised
// from 180s because that no longer had to cover queue wait — and because a cold
// FLUX is 23.8 GB of weights to page in before a single step is drawn, which on
// its own can pass three minutes.
const TIMEOUT_MS = Number(process.env['COMFYUI_TIMEOUT_MS'] ?? 600_000)

// The outer bound, covering queue wait as well. Generous on purpose: the whole
// point is that being tenth in line is not an error, and a kiosk asking for four
// pictures of an evening should still get the fourth. It exists only so a box
// that has wedged entirely is eventually given up on rather than holding this
// server's render chain forever.
const QUEUE_WAIT_MS = Number(process.env['COMFYUI_QUEUE_WAIT_MS'] ?? 60 * 60_000)
// How often we ask /history whether it's done. ComfyUI's real per-step progress
// only comes over its WebSocket, which would mean a new dependency for a
// prettier bar; polling gets us the finished image just as fast.
const POLL_MS = 700
// Plain HTTP calls (queueing, downloading the result) — these are fast or broken.
const HTTP_MS = 20_000

// Checkpoint. Env default ONLY — the live choice is whatever the user picked in
// the Draw panel (see selectedModel() below). Unset and unchosen means the
// workflow's own checkpoint, which is right when someone supplies their graph.
const MODEL = (process.env['COMFYUI_MODEL'] ?? '').trim()

const STEPS = Number(process.env['COMFYUI_STEPS'] ?? 0) || 0
const DEFAULT_W = Number(process.env['COMFYUI_WIDTH'] ?? 768)
const DEFAULT_H = Number(process.env['COMFYUI_HEIGHT'] ?? 768)
// The kiosk screen is 720×1280 portrait, so a tall default frames better than a
// square — but the model decides per request and this is only the fallback.
const DEFAULT_NEGATIVE = process.env['COMFYUI_NEGATIVE']
  ?? 'text, watermark, signature, blurry, lowres, deformed, extra limbs'

// Unlike cover art — bounded by the length of the Watch/Play list — generated
// images grow without limit, and this is a Docker volume on a Pi. Oldest out.
// 200 rather than the original 60 because the gallery is where a picture is
// kept, and losing one to a run of renders nobody wanted is the cost people
// actually notice; a megapixel PNG is a couple of MB, so a full gallery is a
// few hundred MB of the volume. IMAGE_MAX_STORED lowers it on a tight disk.
const MAX_STORED = Number(process.env['IMAGE_MAX_STORED'] ?? 200)
// Pictures drawn for model comparisons, kept apart from the gallery's 200.
const MAX_COMPARE_STORED = Number(process.env['IMAGE_MAX_COMPARE_STORED'] ?? 400)

// Guard rails on what the model is allowed to ask for. A model that emits
// width: 8192 would OOM the card and take the container down with it.
const MIN_DIM = 256
const MAX_DIM = 1536
const MAX_PROMPT = 900

// How much of the source picture a REDRAW is allowed to throw away.
//
// denoise is the img2img dial: 1.0 ignores the source entirely (which is just
// txt2img with extra steps), and 0 returns it untouched. The model authors'
// own guidance is 0.5-0.6 for a small edit and 0.75-0.85 for a creative
// reinterpretation, which is the range the three strength chips sit in.
//
// The floor is not 0: below about 0.05 the sampler has nothing to do and the
// answer is a copy of the input, which reads as the feature being broken rather
// than as a very light touch.
const MIN_DENOISE = 0.05
const MAX_DENOISE = 1
// The megapixel budget in the Advanced panel is OPERATOR config, not something
// the LLM can reach, so it gets a higher ceiling than MAX_DIM — the same
// distinction COMFYUI_URL makes against isPublicHttpUrl(). 3 MP in portrait is
// already 1408×2112, which a 2B model like Anima renders happily on a 4090.
//
// Raised from 2048 when the panel's megapixel field became typeable. The
// number is chosen so this clamp is a GUARD rather than a second, hidden cap:
// the longest side any of the three orientations needs at the panel's 16 MP
// ceiling is 4899 (2:3 portrait), so nothing reachable from the panel ever
// meets it. At 2048 someone could set 12 MP and quietly be rendered 8, with
// nothing on screen saying the setting had been overruled — which is the one
// failure this whole file is trying not to have. Whether the card can hold a
// render this size is the operator's business, and a visible one: the panel's
// resolution readout is live, so what is about to be asked of the GPU is on
// screen before the button is tapped.
const MAX_USER_DIM = 6144

// ── Checkpoint selection ─────────────────────────────────────────────────────

/**
 * The checkpoint the user selected, if any.
 *
 * Read from disk per request rather than cached, the same as the voice-pitch
 * slider in routes/tts.ts and for the same reason: picking a model has to take
 * effect on the NEXT picture, not after a container restart.
 *
 * This is deliberately shared with the assistant. Someone who switches to an
 * anime checkpoint means "draw in this style" — having `generate_image` keep
 * using the realistic one because it came in by voice would be absurd. The user
 * picks the style; the assistant picks the subject.
 */
function savedModel(): string {
  try {
    const dir = process.env['CACHE_DIR'] ?? '/tmp/touchsphere-cache'
    const raw = fs.readFileSync(path.join(dir, 'image-model.json'), 'utf8')
    const v = (JSON.parse(raw) as { model?: string }).model
    return typeof v === 'string' ? v.trim() : ''
  } catch {
    return ''            // never chosen, or unreadable — fall back to the env
  }
}

// ── Quality ──────────────────────────────────────────────────────────────────
//
// Sampling steps, which is the one honest quality/time lever here. cfg and
// sampler are left to whatever the graph specifies, because those are per-model
// TUNING, not quality — Anima wants cfg 4 where SDXL wants 8, and overriding
// that from a "quality" button would quietly wreck one of them.
export const QUALITY_STEPS: Record<string, number> = {
  draft:    12,   // rough idea, fastest
  standard: 26,
  high:     44,   // diminishing returns past here on most models
  // Each model's own best: the top of its published step range, and the canvas
  // it draws its finest at (see `best` on BUILTIN_WORKFLOWS). 0 because the
  // number differs per model; startImage() reads it from the style. The
  // default since 2026-12-25, when Daniel asked for every model's defaults to
  // be its best quality rather than one middling count for all of them.
  best:     0,
}
export const DEFAULT_QUALITY = 'best'

function qualityFile(): string {
  return path.join(process.env['CACHE_DIR'] ?? '/tmp/touchsphere-cache', 'image-quality.json')
}

/** The quality preset in effect. Own file, like voice-pitch.json — one concern each. */
export function selectedQuality(): string {
  try {
    const v = (JSON.parse(fs.readFileSync(qualityFile(), 'utf8')) as { quality?: string }).quality
    return typeof v === 'string' && v in QUALITY_STEPS ? v : DEFAULT_QUALITY
  } catch {
    return DEFAULT_QUALITY
  }
}

export function setSelectedQuality(quality: string): void {
  if (!(quality in QUALITY_STEPS)) throw new Error(`unknown quality: ${quality}`)
  const dir = process.env['CACHE_DIR'] ?? '/tmp/touchsphere-cache'
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
  const p = qualityFile()
  const tmp = `${p}.tmp-${process.pid}`
  try {
    fs.writeFileSync(tmp, JSON.stringify({ quality }, null, 2), 'utf8')
    fs.renameSync(tmp, p)
    console.log(`[image] quality set to ${quality} (${QUALITY_STEPS[quality]} steps)`)
  } catch (err) {
    try { fs.unlinkSync(tmp) } catch { /* nothing to clean up */ }
    console.error('[image] failed to save quality:', err)
  }
}

/** The checkpoint currently in effect, by precedence. '' = whatever the workflow says. */
export function selectedModel(): string {
  const saved = savedModel()
  // A built-in style that has since been retired (FLUX.1 dev, Kontext…) would
  // fail every render as an unknown workflow; fall back as if nothing were
  // picked rather than leave the panel stuck on a style it no longer lists.
  if (saved.startsWith(WORKFLOW_PREFIX) && !BUILTIN_WORKFLOWS[saved.slice(WORKFLOW_PREFIX.length)]
    && !fs.existsSync(path.join(process.env['CACHE_DIR'] ?? '/tmp/touchsphere-cache', 'workflows', `${saved.slice(WORKFLOW_PREFIX.length)}.json`))) {
    return MODEL
  }
  return saved || MODEL
}

/** Persist the user's checkpoint choice. Written atomically, like every other store. */
export function setSelectedModel(model: string): void {
  const dir = process.env['CACHE_DIR'] ?? '/tmp/touchsphere-cache'
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
  const p = path.join(dir, 'image-model.json')
  const tmp = `${p}.tmp-${process.pid}`
  try {
    fs.writeFileSync(tmp, JSON.stringify({ model }, null, 2), 'utf8')
    fs.renameSync(tmp, p)
    console.log(`[image] checkpoint set to ${model || '(workflow default)'}`)
  } catch (err) {
    try { fs.unlinkSync(tmp) } catch { /* nothing to clean up */ }
    console.error('[image] failed to save checkpoint choice:', err)
  }
}

/**
 * The values one loader node will accept for one of its inputs.
 *
 * Every "what is installed?" question this file asks is the same question:
 * ComfyUI is the one that knows where its models directory is, and the list it
 * reports for a node's input IS the list that node validates against — so a
 * name taken from here can never come back as "value not in list".
 */
async function loaderOptions(nodeClass: string, input: string): Promise<string[]> {
  const res = await comfyFetch(`/object_info/${nodeClass}`, undefined, 10_000)
  if (!res.ok) throw new Error(`HTTP ${res.status} listing ${input}`)
  const j = await res.json() as Record<string, {
    input?: { required?: Record<string, unknown[]> }
  }>
  const spec = j[nodeClass]?.input?.required?.[input]
  // Two shapes. The classic one is `[[...names], {}]`; nodes on ComfyUI's newer
  // schema answer `["COMBO", { options: [...names] }]` instead — which is how
  // an upscaler that ComfyUI plainly listed was reported as "not installed".
  const raw = Array.isArray(spec?.[0]) ? spec[0]
    : spec?.[0] === 'COMBO' && Array.isArray((spec[1] as { options?: unknown[] } | undefined)?.options)
      ? (spec[1] as { options: unknown[] }).options
      : []
  return raw.filter((n): n is string => typeof n === 'string')
}

/** Which checkpoints the server actually has installed. */
export async function listModels(): Promise<string[]> {
  return loaderOptions('CheckpointLoaderSimple', 'ckpt_name')
}

/**
 * Which LoRAs the server has installed.
 *
 * The turbo LoRA's filename is a thing that lives on the GPU box's disk, and
 * hardcoding a guess at it here would fail as a bare "value not in list" naming
 * a file nobody chose. The picker offers what is actually there — and when this
 * comes back empty, as it does on a box where no LoRA was ever downloaded, the
 * Turbo toggle has nothing to turn on and says so instead of pretending.
 */
export async function listLoras(): Promise<string[]> {
  return loaderOptions('LoraLoaderModelOnly', 'lora_name')
}

/** ControlNet files on the box. Empty when none, or when the box is down. */
export async function listControlNets(): Promise<string[]> {
  return loaderOptions('ControlNetLoader', 'control_net_name').catch(() => [])
}

/**
 * Model-patch files on the box (ComfyUI/models/model_patches) — where a
 * ControlNet-LLLite such as Anima's inpainting patch lives. Empty when none,
 * when the box is down, or on a ComfyUI old enough not to have the loader:
 * every one of those means "draw without it", never "fail".
 */
export async function listModelPatches(): Promise<string[]> {
  return loaderOptions('ModelPatchLoader', 'name').catch(() => [])
}

/**
 * The ControlNet to hold a redraw's lines: an SDXL "union" model if there is
 * one (it takes canny, lineart, depth and pose in one file), else anything
 * whose name says canny or lineart. Nothing at all rather than a guess — a
 * ControlNet for the wrong model family fails the render with a shape error.
 */
export function pickControlNet(installed: string[]): string {
  const lower = installed.map(n => n.toLowerCase())
  const idx = (pred: (n: string) => boolean) => lower.findIndex(pred)
  const i = [
    idx(n => n.includes('union') && (n.includes('promax') || n.includes('sdxl'))),
    idx(n => n.includes('union')),
    idx(n => (n.includes('canny') || n.includes('lineart')) && n.includes('xl')),
    idx(n => n.includes('canny') || n.includes('lineart')),
  ].find(x => x >= 0)
  return i === undefined ? '' : installed[i]!
}

/** The preprocessor node each hold mode needs. `lines` is core ComfyUI; the other two come with comfyui_controlnet_aux. */
export const HOLD_NODES: Record<HoldMode, string> = {
  lines: 'Canny',
  body:  'DepthAnythingV2Preprocessor',
  pose:  'DWPreprocessor',
}

let holdModesCache: { at: number; modes: Record<HoldMode, boolean> } | null = null
/** Which hold modes this box can run. Cached a minute. */
export async function holdModes(): Promise<Record<HoldMode, boolean>> {
  if (!comfyUrl()) return { lines: false, body: false, pose: false }
  if (holdModesCache && Date.now() - holdModesCache.at < 60_000) return holdModesCache.modes
  const has = async (n: string) => comfyFetch(`/object_info/${n}`, undefined, 8000)
    .then(async r => r.ok && Object.keys(await r.json() as object).length > 0).catch(() => false)
  const [lines, body, pose] = await Promise.all([has(HOLD_NODES.lines), has(HOLD_NODES.body), has(HOLD_NODES.pose)])
  const modes = { lines, body, pose }
  holdModesCache = { at: Date.now(), modes }
  return modes
}

let structureCache: { at: number; ok: boolean } | null = null
/** Whether "keep the pose" can be offered: the nodes exist and a usable ControlNet is installed. Cached a minute. */
export async function structureAvailable(): Promise<boolean> {
  if (!comfyUrl()) return false
  if (structureCache && Date.now() - structureCache.at < 60_000) return structureCache.ok
  let ok = false
  try {
    const [nodes, files] = await Promise.all([
      Promise.all(['Canny', 'ControlNetLoader', 'ControlNetApplyAdvanced', 'SetUnionControlNetType']
        .map(n => comfyFetch(`/object_info/${n}`, undefined, 8000).then(r => r.ok).catch(() => false))),
      listControlNets(),
    ])
    ok = nodes.every(Boolean) && pickControlNet(files) !== ''
  } catch { ok = false }
  structureCache = { at: Date.now(), ok }
  return ok
}

// Which loader input answers for each folder named in a style's `needs`.
// `needs` is written as `<folder>/<filename>` because that is where the user has
// to physically put the file; this maps that back to the node that reports it.
// `nodes/<ClassName>` is the one entry that is not a file: a ComfyUI node the
// graph uses that an older ComfyUI, or a box without its custom pack, lacks.
const NEEDS_NODE = 'nodes'
const NEEDS_LOADER: Record<string, [node: string, input: string]> = {
  diffusion_models: ['UNETLoader', 'unet_name'],
  text_encoders:    ['CLIPLoader', 'clip_name'],
  vae:              ['VAELoader', 'vae_name'],
  checkpoints:      ['CheckpointLoaderSimple', 'ckpt_name'],
  loras:            ['LoraLoaderModelOnly', 'lora_name'],
  upscale_models:   ['UpscaleModelLoader', 'model_name'],
  model_patches:    ['ModelPatchLoader', 'name'],
  // Kandinsky 6's sound decoder (the T8 node pack's own loader).
  audio_vae:        ['Kandinsky6AudioVAELoader', 'tod_vae'],
}

/**
 * Which of a style's required files are NOT on the image server.
 *
 * This is the half of `needs` that was missing. A workflow style names three
 * files it cannot run without, and offering it in the picker regardless meant
 * choosing it looked fine, queued fine, and then failed twenty seconds later
 * with ComfyUI's own "value not in list" naming a file the user had never heard
 * of. Checking up front turns that into a greyed row that says which file to go
 * and download.
 *
 * One request per distinct folder, and the caller is expected to do this once
 * for the whole list rather than per style.
 */
export async function missingFiles(needs: string[]): Promise<string[]> {
  const wanted = new Map<string, string[]>()      // folder → filenames
  const nodes = new Set<string>()                 // `nodes/` entries: class names
  for (const n of needs) {
    const slash = n.indexOf('/')
    if (slash < 0) continue
    const folder = n.slice(0, slash)
    if (folder === NEEDS_NODE) { nodes.add(n.slice(slash + 1)); continue }
    if (!(folder in NEEDS_LOADER)) continue
    wanted.set(folder, [...(wanted.get(folder) ?? []), n.slice(slash + 1)])
  }

  const missing: string[] = []
  // A node is asked for by name. An unknown class answers 200 with {}, so the
  // body is what says it exists. A box that can't be asked is left alone, the
  // same as for files below.
  const nodeAnswers = await Promise.all([...nodes].map(async cls => {
    try {
      const r = await comfyFetch(`/object_info/${encodeURIComponent(cls)}`, undefined, 8000)
      return { cls, have: !r.ok || Object.keys(await r.json() as object).length > 0 }
    } catch {
      return { cls, have: true }
    }
  }))
  for (const a of nodeAnswers) if (!a.have) missing.push(`${NEEDS_NODE}/${a.cls}`)
  for (const [folder, files] of wanted) {
    const [node, input] = NEEDS_LOADER[folder]!
    let installed: string[]
    try {
      installed = await loaderOptions(node, input)
    } catch {
      // A box we can't reach is a different problem, already reported by
      // /api/image/check. Don't paint every style as "missing files" over it.
      continue
    }
    // ComfyUI reports names relative to the folder, which may include a
    // subdirectory the user made — match on the tail so `anima/x.safetensors`
    // still satisfies a need for `x.safetensors`.
    const have = new Set(installed.map(f => f.split(/[\\/]/).pop()!))
    for (const f of files) if (!have.has(f)) missing.push(`${folder}/${f}`)
  }
  return missing
}

/** What a style needs on disk. Empty for a checkpoint or an unknown workflow. */
export function styleNeeds(style: string): string[] {
  if (!style.startsWith(WORKFLOW_PREFIX)) return []
  return BUILTIN_WORKFLOWS[style.slice(WORKFLOW_PREFIX.length)]?.needs ?? []
}

/**
 * The LoRA to insert when turbo is on and the user hasn't named one.
 *
 * Hints come from the style itself (Anima's are ['anima', 'turbo']), so the
 * guess is "the turbo LoRA that belongs to the model you picked" rather than
 * "whatever LoRA sorts first". Falls back to any turbo-ish name, then to
 * nothing at all — an unresolvable LoRA is skipped rather than guessed at,
 * because a wrong one silently changes the picture instead of failing.
 */
export function pickLora(installed: string[], hints: string[]): string {
  const low = installed.map(n => ({ n, l: n.toLowerCase() }))
  if (hints.length > 0) {
    const all = low.find(x => hints.every(h => x.l.includes(h)))
    if (all) return all.n
  }
  return low.find(x => x.l.includes('turbo'))?.n ?? ''
}

// ── Disk ─────────────────────────────────────────────────────────────────────

function imagesDir(): string {
  const dir = path.join(process.env['CACHE_DIR'] ?? '/tmp/touchsphere-cache', 'images')
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true })
    console.log(`[image] created images directory: ${dir}`)
  }
  return dir
}

/**
 * How a picture was actually drawn.
 *
 * Recorded rather than recomputed, and recorded from the graph that was SENT
 * rather than from the job's own fields, because most of the job's numbers are
 * zeros meaning "leave it alone": steps 0 falls through to the quality preset,
 * cfg 0 to whatever the style's graph specifies, and the sampler and scheduler
 * are never in the job at all. A gallery caption built from those would say
 * "cfg 0, sampler unknown" for every picture Anima ever drew.
 *
 * It is also a snapshot on purpose. The style's saved knobs are edited between
 * renders and a `wf:` style's graph can be replaced on the volume, so asking
 * the live config what drew a three-week-old picture answers for today's
 * settings — which is precisely the question this is meant to settle.
 */
export interface ImageSettings {
  /** Style id as it was chosen: a checkpoint filename, or `wf:<id>`. */
  style:      string
  /** Its label at the time — a `wf:` id is not a name anyone recognises. */
  styleLabel: string
  /** Sampling steps the sampler node actually received. */
  steps:      number
  /** Guidance. 0 for a sampler that has no cfg input at all (SamplerCustom). */
  cfg:        number
  sampler:    string
  scheduler:  string
  /** What it was told to avoid — a style's own, or the house default. */
  negative:   string
  /** Turbo LoRA spliced in ahead of the sampler, if any. */
  lora?:         string
  loraStrength?: number
  /** Redraw: the gallery id it started from, and how much of it was thrown away. */
  source?:  string
  denoise?: number
  /**
   * Only PART of the source was repainted. `region` is what the user named,
   * when the mask came from a description ("the hat") rather than a brush.
   */
  mask?:    boolean
  region?:  string
  /** The ControlNet that held the source's lines in place during a redraw, if one did. */
  controlnet?: string
  /** The model's own inpainting patch that shaped a masked edit, when one was installed (Anima's LLLite file). */
  inpaintPatch?: string
  /** Krea 2 prompt rebalance as applied ("1, 1, … ×2"), or why it was not. */
  rebalance?: string
  /** Ideogram's snapback, when it was bypassed because the edit was about the whole picture. */
  snapback?: string
  /**
   * Why a masked edit on a style that HAS a patch ran without it: switched
   * off in Advanced, or the file was not on the box. Absent when it was used,
   * or when the style has no patch to begin with.
   */
  inpaintPatchSkipped?: 'off' | 'missing'
  /**
   * HOW MUCH THE PICTURE ACTUALLY CHANGED, 0-1, against the source it was
   * redrawn from — the mean of the top 2% of grid cells, the same measure the
   * plan runner uses to catch an edit that did nothing (imageChange). Recorded
   * for every redraw rather than only inside plans, because "why did this come
   * back the same?" is asked of a single render at least as often, and without
   * the number the answer is a guess.
   */
  changed?:      number
  /** An edit that came back unchanged was drawn again with this rewritten instruction. */
  retriedWith?:  string
  /** Why the rewrite was not possible, when the retry could not happen. */
  retryFailed?:  string
  /** The mask id, so the lineage view can draw the region that was allowed to change. */
  maskFile?:     string
  /** What went in front of the prompt, when anything did. */
  prefix?:       string
  /** The prompt as SENT to the sampler, prefix and booster included. */
  fullPrompt?:   string
  /** Wall-clock render time, so "which settings" can be weighed against "how long". */
  tookMs:   number
  /**
   * What the user actually typed, when the prompt improver rewrote it.
   *
   * Absent when it was off or made no change, so its PRESENCE is the record
   * that a rewrite happened — the alternative, storing it always, would make
   * every picture's detail panel show two identical prompts. `prompt` on the
   * StoredImage is the rewritten one, because that is what the sampler saw and
   * what "use as prompt" should hand back.
   */
  promptOriginal?: string
  /** Which model did the rewriting. Two models give very different prompts. */
  improvedBy?:     string
  /**
   * Which of the improver's ways of asking rewrote it — "Original" or an
   * option's name. Kept because the point of having options is comparing
   * them, and a picture that cannot say which one made it compares nothing.
   */
  improvedWith?:   string
  /** The improver's notes: what it worked out (who does what, where) before writing the prompt. */
  improverNotes?:  string
  /**
   * Every language-model conversation behind this picture's prompt, verbatim:
   * the instructions, the request, and the whole answer. Recorded whenever a
   * call was made, rewrite or not, since a fallback is exactly when the answer
   * is worth reading.
   */
  conversation?:   AiExchange[]
  /**
   * Which model did each AI step behind this picture, in order, and whether a
   * backup stood in for the main model. A short copy of `conversation` that
   * rides in the gallery list, which leaves the conversations out.
   */
  ai?:             Array<{ purpose: string; model: string; backupFor?: string; backupWhy?: string }>
  /** Drawn in two passes: the composition at this size, then enlarged and re-detailed (SDXL above ~1.3 MP). */
  hiresFrom?:      string
  /** Two or more people: how many, the size before widening, and the per-person prompts if those were used. */
  group?:          { people: number; widenedFrom?: string; regions?: string[]; regionsWhy?: string }
  /** A clip: how many seconds of motion were asked for. */
  seconds?:        number
  /** A clip: the settings it was animated with (see AnimSettings). */
  anim?:           AnimSettings
  /** Booster text appended to the prompt for this style, when there was any. */
  optimizations?:  string
  /**
   * What the prompt improver did, when it was switched on for this picture:
   * rewrote it, skipped it on purpose, or failed — with the reason. Absent
   * when it was off.
   */
  improver?: { state: 'rewritten' | 'skipped' | 'failed'; why?: string }
}

export interface StoredImage {
  /** 32 hex chars. Also the filename stem, so `${id}.png` is the file. */
  id:      string
  prompt:  string
  file:    string
  width:   number
  height:  number
  seed:    number
  /** Checkpoint that drew it — the answer to "which model made that good one?". */
  model?:  string
  /** Everything else about how it was drawn. Absent on anything drawn before this existed. */
  settings?: ImageSettings
  /**
   * 'upload' for a picture the user added from their own device rather than one
   * this app drew.
   *
   * It joins the gallery as an ordinary entry ON PURPOSE. `source` on a render
   * is a gallery id and never a path or a URL — that is what keeps the set of
   * images this app will hand to the GPU box closed and enumerable — so making
   * "start from my own picture" work is exactly the job of getting the picture
   * INTO the gallery. Everything downstream (redraw, "Change this", the viewer's
   * arrows, pruning) then needs no cases of its own.
   *
   * Absent means drawn here, which is what every entry written before this was
   * added was.
   */
  /**
  * Where it came from when it wasn't drawn here: the user's device, or a
  * picture found on the web. Absent for a render.
  */
  origin?: 'upload' | 'web'
  /** For a web picture: where it was found, so the panel can credit it. */
  sourceUrl?: string
  credit?:    string
  /**
   * A clip made FROM a picture ("Animate this"): the mp4 beside the PNG, which
   * is then the clip's first frame. Kept as one gallery entry rather than a
   * second kind of thing so the grid, the viewer's arrows, pruning and delete
   * need nothing new — the PNG is the poster, the video is what plays.
   */
  video?:  string
  /**
   * The model comparison this picture was drawn for (image-compare.ts). Such a
   * picture lives on its board rather than in the gallery: the Draw panel's
   * grid leaves it out, and it is pruned against its own cap so a 40-picture
   * test cannot push the user's own pictures off the end of the gallery.
   */
  compare?: string
  /** ISO timestamp. */
  at:      string
}

const indexPath = () => path.join(imagesDir(), 'index.json')

/**
 * The gallery, newest first.
 *
 * Kept as its own small index rather than by listing the directory, because the
 * prompt is the only thing that makes an image identifiable later and a PNG
 * filename is a hash. Corrupt or missing reads as empty — losing the index
 * costs the captions, not the pictures.
 */
export function listImages(): StoredImage[] {
  try {
    const raw = fs.readFileSync(indexPath(), 'utf8')
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((e): e is StoredImage =>
        !!e && typeof e === 'object' &&
        typeof (e as StoredImage).id === 'string' &&
        typeof (e as StoredImage).file === 'string')
      .slice(0, MAX_STORED + MAX_COMPARE_STORED)
  } catch {
    return []
  }
}

/** Write-then-rename, the memory.ts pattern: a crash mid-write can't truncate it. */
function saveIndex(entries: StoredImage[]): void {
  const p = indexPath()
  const tmp = `${p}.tmp-${process.pid}`
  try {
    fs.writeFileSync(tmp, JSON.stringify(entries, null, 2), 'utf8')
    fs.renameSync(tmp, p)
  } catch (err) {
    try { fs.unlinkSync(tmp) } catch { /* nothing to clean up */ }
    console.error('[image] failed to write index:', err)
  }
}

/** Add to the gallery and drop the oldest over the cap, files and all. */
function remember(entry: StoredImage): void {
  const all = [entry, ...listImages().filter(e => e.id !== entry.id)]
  // Two caps, one per kind: the gallery's own pictures and the ones drawn for
  // a model comparison. Each is pruned oldest-first against its own number.
  const own = all.filter(e => !e.compare)
  const tests = all.filter(e => e.compare)
  const dropped = [...own.splice(MAX_STORED), ...tests.splice(MAX_COMPARE_STORED)]
  const gone = new Set(dropped.map(e => e.id))
  const kept = all.filter(e => !gone.has(e.id))
  saveIndex(kept)
  for (const old of dropped) {
    if (old.video) { try { fs.unlinkSync(path.join(imagesDir(), old.video)) } catch { /* already gone */ } }
    try {
      fs.unlinkSync(path.join(imagesDir(), old.file))
      console.log(`[image] pruned ${old.file} ("${old.prompt.slice(0, 40)}")`)
    } catch { /* already gone */ }
  }
}

/**
 * Files on disk that no gallery entry points at.
 *
 * A render writes its PNG and then records it; anything that throws in
 * between leaves the picture on the volume with nothing pointing at it — the
 * user never sees the render they waited for, and pruning (which walks the
 * index) can never reclaim it, so it sits there for the life of the volume.
 * Three appeared the day the instruction-retry landed. They are adopted back
 * into the gallery at boot rather than deleted: the GPU time was spent, the
 * picture is the thing that was asked for, and a filename is enough to show
 * it. What is lost is the settings, so they say so honestly.
 */
export function adoptOrphanImages(): number {
  let files: string[]
  try { files = fs.readdirSync(imagesDir()).filter(f => /^[a-f0-9]{32}\.png$/.test(f)) } catch { return 0 }
  const known = new Set(listImages().map(e => e.file))
  const orphans = files.filter(f => !known.has(f))
  if (orphans.length === 0) return 0
  const adopted: StoredImage[] = []
  for (const file of orphans) {
    try {
      const full = path.join(imagesDir(), file)
      const stat = fs.statSync(full)
      const size = pngSize(fs.readFileSync(full))
      adopted.push({
        id: file.replace(/\.png$/, ''),
        prompt: '(recovered — the dashboard restarted before this render was filed)',
        file,
        width: size?.width ?? 0,
        height: size?.height ?? 0,
        seed: 0,
        at: stat.mtime.toISOString(),
      })
    } catch { /* unreadable: leave it alone */ }
  }
  if (adopted.length === 0) return 0
  // Merged by time so a recovered picture sits where it was drawn, not at the top.
  const all = [...adopted, ...listImages()].sort((a, b) => (b.at ?? '').localeCompare(a.at ?? ''))
  saveIndex(all.slice(0, MAX_STORED + MAX_COMPARE_STORED))
  console.log(`[image] adopted ${adopted.length} orphaned picture(s) back into the gallery: ${adopted.map(a => a.file).join(', ')}`)
  return adopted.length
}

export function forgetImage(id: string): boolean {
  const all = listImages()
  const hit = all.find(e => e.id === id)
  if (!hit) return false
  saveIndex(all.filter(e => e.id !== id))
  try { fs.unlinkSync(path.join(imagesDir(), hit.file)) } catch { /* already gone */ }
  if (hit.video) { try { fs.unlinkSync(path.join(imagesDir(), hit.video)) } catch { /* already gone */ } }
  console.log(`[image] deleted ${hit.file}`)
  return true
}

/** Empty the gallery: every render and upload, and the files behind them. */
export function clearImages(): number {
  // The gallery's own pictures. A comparison's pictures belong to its board
  // and go when the board is deleted, not with "Clear all" in the grid.
  const everything = listImages()
  const all = everything.filter(e => !e.compare)
  saveIndex(everything.filter(e => e.compare))
  for (const e of all) {
    try { fs.unlinkSync(path.join(imagesDir(), e.file)) } catch { /* already gone */ }
    if (e.video) { try { fs.unlinkSync(path.join(imagesDir(), e.video)) } catch { /* already gone */ } }
  }
  console.log(`[image] cleared the gallery (${all.length} pictures)`)
  return all.length
}

/** Biggest upload accepted. A phone photo is ~5 MB; this is generous, not tight. */
export const MAX_UPLOAD_BYTES = 12 * 1024 * 1024

/**
 * Width and height straight out of a PNG's IHDR chunk.
 *
 * Parsed rather than trusted from the client, because these two numbers are
 * stored and later shown as fact. It is also the only validation that matters
 * here: a file whose first 8 bytes are the PNG signature and whose first chunk
 * is a well-formed IHDR is a PNG, and anything else is refused before it
 * reaches the disk.
 *
 * No image library for this on purpose. `sharp` would be a native dependency on
 * a multi-arch build that has to keep producing linux/arm64 for the Pi, and the
 * client hands us PNG already — it draws whatever the user picked onto a canvas
 * first — so the one thing left to do is read four big-endian integers.
 */
function pngSize(bytes: Buffer): { width: number; height: number } | null {
  const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  // 8 signature + 4 length + 4 type + 13 IHDR data = 29 bytes minimum.
  if (bytes.length < 29 || !bytes.subarray(0, 8).equals(SIG)) return null
  if (bytes.toString('ascii', 12, 16) !== 'IHDR') return null
  const width = bytes.readUInt32BE(16)
  const height = bytes.readUInt32BE(20)
  // PNG allows up to 2^31-1 per side; anything near that is a malformed header
  // rather than a picture, and these numbers go on to size a latent.
  if (width < 1 || height < 1 || width > 16384 || height > 16384) return null
  return { width, height }
}

/**
 * Add a picture the user supplied to the gallery, so it can be redrawn.
 *
 * The whole feature is this function, and that is the point. `source` on a
 * render is a gallery id and never a path or a URL — the operator-vs-model
 * distinction that keeps the set of images this app will hand to the GPU closed
 * — so "let me start from a picture of my own" is not a new pipeline, it is
 * getting one more picture into the set. Redraw, "Change this", the viewer's
 * arrows and the oldest-first pruning then all work with no cases of their own.
 *
 * `seed: 0` and no `settings` because there was no render: the details panel
 * reads `origin` and says where it came from instead of inventing a sampler.
 */
export function addUploadedImage(
  bytes: Buffer, caption: string,
  extra: { origin?: 'upload' | 'web'; sourceUrl?: string; credit?: string } = {},
): StoredImage {
  const size = pngSize(bytes)
  if (!size) throw new Error('that file could not be read as a PNG')

  const id = crypto.randomBytes(16).toString('hex')
  const file = `${id}.png`
  const dest = path.join(imagesDir(), file)
  const tmp = `${dest}.tmp-${process.pid}`
  // Write-then-rename, like every other write to this directory: a half-written
  // PNG that the gallery has already been told about is a broken thumbnail
  // forever, because the id never comes round again.
  fs.writeFileSync(tmp, bytes)
  fs.renameSync(tmp, dest)

  const entry: StoredImage = {
    id,
    prompt: caption.trim().slice(0, MAX_PROMPT),
    file,
    width:  size.width,
    height: size.height,
    seed:   0,
    origin: extra.origin ?? 'upload',
    ...(extra.sourceUrl ? { sourceUrl: extra.sourceUrl } : {}),
    ...(extra.credit ? { credit: extra.credit } : {}),
    at:     new Date().toISOString(),
  }
  remember(entry)
  console.log(`[image] added ${entry.origin} ${file} ${size.width}×${size.height} (${(bytes.length / 1024).toFixed(0)} KB)`)
  return entry
}

/** Absolute path of a stored image, or null. Filename is validated by the route. */
export function imagePath(file: string): string | null {
  const full = path.join(imagesDir(), file)
  return fs.existsSync(full) ? full : null
}

// ── Jobs ─────────────────────────────────────────────────────────────────────

export type JobStatus = 'queued' | 'running' | 'ready' | 'failed' | 'cancelled'

export interface ImageJob {
  id:       string
  /** The model comparison this render belongs to. Absent for an ordinary picture. */
  compare?: string
  prompt:   string
  negative: string
  width:    number
  height:   number
  seed:     number
  /** Style this picture was drawn with — a checkpoint filename, or `wf:<id>`. */
  model:    string
  /** Sampling steps. 0 = leave whatever the graph specifies. */
  steps:    number
  /** Guidance scale. 0 = leave whatever the graph specifies. */
  cfg:      number
  /**
   * The four pieces of text this app adds on the user's behalf, ALL resolved
   * here at queue time from the style's published default and the user's
   * per-style override.
   *
   * Resolved at queue time like the style and the steps, so editing them in
   * Settings cannot retroactively change a picture that is already waiting —
   * and resolved HERE rather than in buildGraph so that precedence lives in one
   * place with the rest of it, and buildGraph stays purely mechanical.
   */
  prefix:        string
  optimizations: string
  negativePrefix: string
  /** Turbo mode: splice a model-only LoRA in ahead of the sampler. */
  turbo:    boolean
  /** LoRA to splice in ahead of the sampler. '' = none (turbo off, or none found). */
  lora:     string
  /** Strength of that LoRA. Only meaningful when `lora` is set. */
  loraStrength: number
  /**
   * REDRAW: the id of the stored picture this one starts from. '' = from
   * scratch. An id out of the gallery rather than a path or a URL, because it
   * is reachable by the assistant and the gallery is the only closed set of
   * images this app is willing to hand to the GPU box.
   */
  source:   string
  /** The source's file on the volume, resolved at queue time. '' when none. */
  sourceFile: string
  /**
   * The source's own pixel size. `width`/`height` above are the size the
   * render is drawn at, and for a redraw the two differ on purpose: the source
   * is fitted to the style's megapixel budget before it is encoded, because a
   * 3 MP phone photo handed straight to a model trained at 1 MP comes back as
   * a smeared enlargement of itself. buildGraph inserts the resize when the
   * numbers differ. 0 when there is no source.
   */
  sourceWidth:  number
  sourceHeight: number
  /**
   * True when the source came from the user's device rather than a render. An
   * upload has no prompt — its "prompt" is a filename — so a redraw of one
   * cannot be seeded with a description of what it shows, and the picture has
   * to be LOOKED at to write one. See composeRedrawPrompt.
   */
  sourceUpload: boolean
  /** How much of the source to throw away, 0.05-1. Meaningless without a source. */
  denoise:  number
  /**
   * CHANGE ONLY PART OF IT. `mask` is the id of a stored mask (white where the
   * picture may change, black where it must not), painted on the touchscreen
   * or produced by findMask() from `region` — a description of the part, "the
   * hat", "the sky", which run() turns into a mask on the GPU box before the
   * render. Either is '' when the whole picture is being redrawn.
   */
  mask:     string
  maskFile: string
  region:   string
  /**
   * KEEP THE POSE. A redraw — whole or part — conditions the sampler on the
   * source's own edges through a ControlNet, so shoulders, arms and hands
   * stay where they are while what is painted over them changes. Wanted by
   * default for any redraw that isn't an instruction edit; `controlnet` is
   * the file run() resolved for it, '' when none is installed or the style's
   * graph is not the SDXL family the installed one fits.
   */
  structure:  boolean
  controlnet: string
  /**
   * THE MODEL'S OWN INPAINTING PATCH for a masked edit — Anima's ControlNet-
   * LLLite file (see ANIMA_INPAINT_PATCH), resolved in run() from what the
   * box lists, the way the LoRA and the ControlNet are. '' when the style has
   * none or the file is not installed. Optional by design: the masked edit
   * works without it, as it did before the patch existed; with it the part is
   * painted knowing what surrounds it.
   */
  inpaintPatch: string
  /** The upscaler that enlarges a render drawn at the style's native size ('' = plain resize). See `nativePixels`. */
  nativeUpscaler: string
  /**
   * Krea 2 prompt rebalance, resolved at queue time from Draw → Advanced: the
   * 12 gains, the global multiplier and whether the magnitude is held. Null
   * when off or the style has no stacked conditioning. run() clears it (and
   * sets `rebalanceMissing`) when the box lacks the node: a render is never
   * failed over an optional nudge.
   */
  rebalance: { weights: number[]; multiplier: number; renormalize: boolean } | null
  /** False when buildGraph bypassed Ideogram's snapback for a whole-picture edit. */
  snapback?: boolean
  rebalanceMissing?: boolean
  /**
   * The user switched the patch OFF — for this style (Draw → Advanced) or for
   * everything (Settings → Drawing) — so run() does not even look for the
   * file. Kept apart from `inpaintPatch === ''` so the picture's details can
   * say "off" rather than "not installed".
   */
  inpaintPatchOff: boolean
  /** How it is held, resolved from the settings (or the request) at queue time. */
  hold:         HoldMode
  holdStrength: number
  holdEnd:      number
  cannyLow:     number
  cannyHigh:    number
  /** Names the preprocessor nodes need, resolved in run() from what the box lists. */
  depthCkpt:    string
  poseDetector: string
  poseEstimator: string
  status:   JobStatus
  /** Short label for a chip or a narrow row — "drawing", "loading the model". */
  phase:    string
  /**
   * The same status in full sentences: what is happening, to what, with which
   * style and settings, and how long it should take.
   *
   * A second field rather than a longer `phase` because the two are read in
   * different places. `phase` goes in the queue strip's rows and the collapsed
   * corner, which are a hundred pixels wide; this goes in the full-screen frame,
   * which is otherwise an empty rectangle for half a minute and has room for the
   * whole story. Neither one can do both jobs.
   */
  detail:   string
  /**
   * How long this render should take, from the history of ones like it.
   *
   * Per JOB, resolved when the job is queued and again when it starts, rather
   * than one number for the whole box — see image-timing.ts for why the old
   * single `lastDurationMs` was wrong for every render that wasn't a repeat of
   * the previous one.
   */
  etaMs:     number
  /** Where that number came from, in words. '' when there is no history to use. */
  etaBasis:  string
  /**
   * Whether this style was already on the GPU when the render began.
   *
   * Best-effort: ComfyUI is a separate process and can evict a checkpoint under
   * VRAM pressure without telling us. Assumed false after a restart of this
   * server, which errs towards over-estimating — the safe direction.
   */
  warm:      boolean
  /**
   * Steps the sampler will actually run, including the graph's own number when
   * the job doesn't override it. `steps` above is the OVERRIDE and is usually 0.
   */
  plannedSteps: number
  /**
   * Run the prompt through the improver before drawing.
   *
   * Resolved at QUEUE time from the request or the saved default, like the style
   * and the quality preset, so flipping the toggle can't retroactively change
   * what is already waiting in the queue.
   */
  improve:  boolean
  /** What the user typed, once the improver has replaced `prompt`. '' otherwise. */
  promptOriginal: string
  /** Which model rewrote it. '' when nothing did. */
  improvedBy:     string
  /**
   * The improver option to rewrite with, resolved at QUEUE time like `improve`
   * itself, so choosing another one in the panel can't change a picture that
   * is already waiting. ORIGINAL_OPTION or an option's id.
   */
  promptOption:   string
  /** The name of the option that actually rewrote it. '' when nothing did. */
  improvedWith:   string
  /** What the improver worked out before writing the prompt. '' when nothing did. */
  improverNotes:  string
  /** Every model conversation behind the prompt, in order. See ImageSettings. */
  conversation:   AiExchange[]
  /** The rewritten instruction an unchanged edit was retried with, and why not if it wasn't. */
  retriedWith?:   string
  retryFailed?:   string
  /**
   * Time spent rewriting, so it can be subtracted from the render's timing
   * sample. Left in, it would teach image-timing.ts that this style is several
   * seconds slower than it is, and the estimate would drift with the toggle
   * rather than with the GPU.
   */
  improveMs:      number
  /**
   * What the improver did to THIS picture, when it was asked to: rewrote the
   * prompt, skipped it on purpose (a masked part, an editing style), or failed
   * and fell back to the words as typed. '' when it was off. Kept on the job
   * and the stored picture because the fallback used to be visible only in the
   * passing detail line, so a picture drawn from the typed words looked exactly
   * like one the improver had chosen to leave alone.
   */
  improveState:   '' | 'rewritten' | 'skipped' | 'failed'
  /** Why it was skipped or failed, in a sentence. '' when it rewrote the prompt. */
  improveWhy:     string
  /**
   * Two or more people in the prompt (see peopleIn()): how many, the size the
   * picture had before it was widened for them, and, with the "own part of the
   * picture" switch on, one prompt per person from left to right.
   */
  group?: { people: number; widenedFrom?: string; regions?: string[]; regionsWhy?: string }
  /** When it was asked for. Distinct from startedAt, which run() resets. */
  queuedAt: number
  /** Set once status is 'ready'. Serve via /api/image/file/<file>. */
  file?:    string
  /** ANIMATE: the clip's length in seconds, and its mp4 once it exists. */
  seconds?: number
  video?:   string
  /** ANIMATE: the sampling settings, resolved to real numbers at queue time. */
  anim?:    AnimSettings
  error?:   string
  startedAt: number
  endedAt?:  number
}

const jobs = new Map<string, ImageJob>()
// Serialized, not parallel — see the header. Same shape as guide-generator's.
let queue: Promise<void> = Promise.resolve()

// How many renders may be waiting at once.
//
// The queue exists because asking for four pictures is one thought, and making
// someone stand at the kiosk for ninety seconds between them isn't a design,
// it's a missing feature. The cap exists because the other failure is a queue
// nobody can see the end of: eight high-quality renders is already ten minutes
// of GPU, which is longer than anyone stands in a hallway.
const MAX_QUEUED = 8

// Finished jobs are kept so a reopened overlay can still find out how one ended,
// but not forever — this is a Map in a process that runs for months, and the
// queue makes entries arrive in bursts. Well past what any UI asks for.
const MAX_TRACKED_JOBS = 40

// The style the GPU last drew with, which is the only signal this process has
// for whether the next render pays the checkpoint load. In memory rather than on
// disk on purpose: ComfyUI is a separate process on another machine, so what it
// had loaded before this server restarted is genuinely unknown, and guessing
// 'cold' over-estimates rather than under-estimates. See image-timing.ts.
let lastStyleDrawn = ''

export function getJob(id: string): ImageJob | undefined {
  return jobs.get(id)
}

/**
 * Everything waiting or drawing, in the order it will be drawn.
 *
 * The Map's insertion order IS the queue order — the same order the promise
 * chain in startImage() was built in — so nothing here needs to sort.
 */
export function pendingJobs(): ImageJob[] {
  return [...jobs.values()].filter(j => j.status === 'queued' || j.status === 'running')
}

/** How many more renders may be queued right now. */
export function queueSpace(): number {
  return Math.max(0, MAX_QUEUED - pendingJobs().length)
}

export { MAX_QUEUED }

/** The job currently queued or drawing, if any. Drives the overlay on reconnect. */
export function activeJob(): ImageJob | undefined {
  return pendingJobs()[0]
}

/**
 * Drop a job that hasn't started yet.
 *
 * Only a QUEUED one. A running render is already on the GPU, and ComfyUI's
 * /interrupt would abandon a picture that is usually seconds from existing —
 * the thing worth being able to undo is the four you queued behind it, which is
 * exactly what a mis-tap on "Draw it" produces.
 *
 * The promise chain was built when the job was queued and can't be unlinked, so
 * this only marks it; run() checks the mark and returns without drawing.
 */
export function cancelJob(id: string): ImageJob | undefined {
  const job = jobs.get(id)
  if (!job || job.status !== 'queued') return undefined
  job.status = 'cancelled'
  job.endedAt = Date.now()
  console.log(`[image] cancelled ${job.id} "${job.prompt.slice(0, 60)}"`)
  push(job, 'cancelled',
    'Taken out of the queue before the GPU started it, so no time was spent on it. ' +
    'Asking again puts it back at the end of the line.')
  refreshQueue()
  return job
}

/**
 * Forget old finished jobs.
 *
 * Never touches anything queued or running, and walks oldest-first because the
 * Map is in insertion order — so what goes is what nobody is still looking at.
 */
function pruneJobs(): void {
  if (jobs.size <= MAX_TRACKED_JOBS) return
  for (const [id, j] of jobs) {
    if (jobs.size <= MAX_TRACKED_JOBS) break
    if (j.status === 'queued' || j.status === 'running') continue
    jobs.delete(id)
  }
}

// ── Saying what is going on ──────────────────────────────────────────────────
//
// The frame goes up ten to thirty seconds before the picture exists, and for
// most of that time it is an empty rectangle with one word in it. "Drawing" is
// true and tells nobody anything: it can't say which of four styles is being
// used, whether the 40s wait is the checkpoint loading or the render itself,
// whether this job is even at the front of the queue, or when it will be done.
// Every one of those is knowable here, and every one of them was being thrown
// away. So each transition below writes a short `phase` for the narrow places
// and a full `detail` for the frame.

/** 1 → "1st", 2 → "2nd", 11 → "11th". */
function ordinal(n: number): string {
  const rem100 = n % 100
  if (rem100 >= 11 && rem100 <= 13) return `${n}th`
  return `${n}${(['th', 'st', 'nd', 'rd'][n % 10] ?? 'th')}`
}

const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

/**
 * Steps the sampler really runs.
 *
 * A redraw starts partway through the schedule, so 30 steps at 0.65 denoise is
 * about 20 — which is both what the estimate has to be built on and what the
 * status line should say, since "30 steps" over a render that takes two thirds
 * of 30 steps' time is the same kind of quiet lie as the old global ETA.
 */
function effectiveSteps(job: ImageJob): number {
  const base = job.plannedSteps > 0 ? job.plannedSteps : 20
  return job.source ? Math.max(1, Math.round(base * job.denoise)) : base
}

/** "Anima Aesthetic v1.1, 30 steps at 1024×1536" — the job in one clause. */
function jobShape(job: ImageJob): string {
  const bits = [
    styleLabel(job.model) || 'the default style',
    `${effectiveSteps(job)} steps`,
    `${job.width}×${job.height}`,
  ]
  if (job.cfg > 0) bits.push(`cfg ${job.cfg}`)
  if (job.lora) bits.push(`the ${job.lora} LoRA at ${job.loraStrength}`)
  return bits.join(', ')
}

/** The estimate as a sentence, or an honest admission that there isn't one. */
function etaSentence(job: ImageJob): string {
  if (job.etaMs <= 0) {
    return 'Nothing like this has been drawn on this box yet, so there is no estimate — ' +
      'this render is the one that sets the baseline.'
  }
  return `Renders like this take about ${humanMs(job.etaMs)} — ${job.etaBasis}.`
}

/** Re-read the estimate for a job whose warmth or step count has just settled. */
function refreshEstimate(job: ImageJob): void {
  const est = estimateRender(
    job.model, effectiveSteps(job), job.width * job.height, job.warm,
  )
  job.etaMs = est.ms
  job.etaBasis = est.basis
}

/** How long before the GPU even reaches this job. 0 for the one already on it. */
function waitAheadMs(job: ImageJob): number {
  const pending = pendingJobs()
  const idx = pending.findIndex(j => j.id === job.id)
  if (idx <= 0) return 0
  return pending.slice(0, idx).reduce((total, ahead) => {
    // A job already drawing has burned some of its own estimate; count what is
    // left of it rather than the whole thing, or the number a queued picture
    // shows would stall instead of counting down.
    const spent = ahead.status === 'running' ? Date.now() - ahead.startedAt : 0
    return total + Math.max(0, ahead.etaMs - spent)
  }, 0)
}

/** The full status line for a job that is waiting its turn. */
function queuedDetail(job: ImageJob): { phase: string; detail: string } {
  const pending = pendingJobs()
  const idx = pending.findIndex(j => j.id === job.id)
  const ahead = Math.max(0, idx)
  if (ahead === 0) {
    return {
      phase: 'waiting for the GPU',
      detail: `Next in line. Drawing with ${jobShape(job)}. ${etaSentence(job)}`,
    }
  }
  const wait = waitAheadMs(job)
  return {
    phase: `${ordinal(idx + 1)} in the queue`,
    detail:
      `${count(ahead, 'picture')} to finish first${wait > 0 ? `, about ${humanMs(wait)} before this one starts` : ''}. ` +
      `Then ${jobShape(job)}. ${etaSentence(job)} ` +
      'Pictures are drawn one at a time — two at once on one card is slower, not faster.',
  }
}

/** What a job looks like on the wire — jobs and stored images share a shape. */
function wire(job: ImageJob) {
  return {
    id:       job.id,
    prompt:   job.prompt,
    status:   job.status,
    phase:    job.phase,
    detail:   job.detail,
    width:    job.width,
    height:   job.height,
    seed:     job.seed,
    model:    job.model,
    steps:    job.steps,
    cfg:      job.cfg,
    ...(job.lora ? { lora: job.lora, loraStrength: job.loraStrength } : {}),
    // Only on a redraw, so a client can tell the two kinds of job apart without
    // having to know that denoise 1 means "from scratch".
    ...(job.source ? {
      source:    job.source,
      sourceUrl: `/api/image/file/${job.sourceFile}`,
      denoise:   job.denoise,
    } : {}),
    ...(job.file  ? { file: job.file, url: `/api/image/file/${job.file}` } : {}),
    ...(job.video ? { video: job.video, videoUrl: `/api/image/file/${job.video}` } : {}),
    ...(job.seconds ? { seconds: job.seconds } : {}),
    ...(job.compare ? { compare: job.compare } : {}),
    ...(job.error ? { error: job.error } : {}),
    // Whether the improver was asked for, and what it did. Sent from the first
    // frame so the queue and the frame can say "will be improved" before it runs.
    improve:   job.improve,
    ...(job.improveState ? { improver: { state: job.improveState, ...(job.improveWhy ? { why: job.improveWhy } : {}) } } : {}),
    // The client orders its own copy of the queue by this. Position can't be
    // sent instead: a frame is pushed when ONE job changes, and every other
    // job's position moves when the one in front of it finishes.
    queuedAt: job.queuedAt,
    elapsedMs: (job.endedAt ?? Date.now()) - job.startedAt,
    // THIS job's estimate, from the history of renders that resemble it —
    // not the duration of whatever the box happened to draw last. Still 0 when
    // there is no usable history, and the client draws no bar for a 0.
    etaMs:     job.etaMs,
    etaBasis:  job.etaBasis,
    // How long before the GPU reaches this one. Recomputed per frame rather than
    // stored, because it changes when any job AHEAD of this one moves.
    waitMs:    waitAheadMs(job),
    /** Steps the sampler runs, redraw discount included. */
    plannedSteps: effectiveSteps(job),
    warm:      job.warm,
  }
}

/**
 * Broadcast a change, optionally moving the job to a new phase.
 *
 * Both strings move together on purpose: the short label and the sentence are
 * two renderings of one fact, and letting a caller update one without the other
 * is how a frame ends up saying "saving" over an explanation of the queue.
 */
function push(job: ImageJob, phase?: string, detail?: string): void {
  if (phase) job.phase = phase
  if (detail !== undefined) job.detail = detail
  broadcast('image', wire(job))
}

/** Move a queued job to whatever its position in the line now says. */
function pushQueued(job: ImageJob): void {
  const { phase, detail } = queuedDetail(job)
  push(job, phase, detail)
}

/**
 * Re-tell every waiting job where it now stands.
 *
 * A frame is normally pushed when ONE job changes — which was fine while the
 * status was the word "drawing", and isn't now that it says "3rd in the queue,
 * about 2m before this one starts". Both halves of that go stale the moment
 * anything AHEAD of it leaves the line, and the job it happened to is the one
 * job that gets no frame. So the jobs behind are re-announced whenever one
 * finishes, fails or is cancelled. At most MAX_QUEUED of them, and only at the
 * handful of moments the line actually moves.
 */
function refreshQueue(): void {
  for (const job of pendingJobs()) {
    if (job.status === 'queued') pushQueued(job)
  }
}

export interface ImageRequest {
  prompt:    string
  /** The model comparison this render belongs to (image-compare.ts), carried onto the stored picture. */
  compare?:  string
  negative?: string
  width?:    number
  height?:   number
  seed?:     number
  /** Checkpoint override for this one picture. Omit to use the user's choice. */
  model?:    string
  /** Sampling steps override. Omit to use the selected quality preset. */
  steps?:    number
  /** Guidance override. Omit to use the style's saved cfg, then the graph's. */
  cfg?:      number
  /**
   * Rewrite the prompt for the chosen style before drawing.
   *
   * `undefined` means "whatever the user's saved default says", which is what
   * the Draw panel relies on. The ASSISTANT passes false explicitly: a spoken
   * `generate_image` prompt was already written by a model that had this
   * style's prompting guidance in its system prompt, so improving it again is
   * one model paraphrasing another for no gain and several seconds of delay.
   */
  improve?:  boolean
  /**
   * Which of the improver's ways of asking to use: 'original' or an option's
   * id. Omitted means the one chosen in the Draw panel. The panel sends it
   * anyway, so a chip tapped a moment before Draw can't lose a race with its
   * own save.
   */
  promptOption?: string
  /**
   * REDRAW: the id of a picture in the gallery to start from. The size comes
   * from that picture and `width`/`height` are ignored — an img2img latent is
   * the source's own shape, and quietly rendering a different one would be the
   * silent-override failure this file keeps trying not to have.
   */
  source?:   string
  /** How much of the source to throw away, 0.05-1. Ignored without a source. */
  denoise?:  number
  /**
   * Repaint only the marked part of the source. `mask` is a stored mask id
   * (see saveMask); `region` is a description the GPU box turns into one
   * ("the cat's hat"). One or the other; both means the mask wins. Ignored
   * for an editing style, which decides what to keep from the words instead.
   */
  mask?:     string
  region?:   string
  /** Keep the source's pose and shapes through a ControlNet. Default: the setting (on). */
  structure?: boolean
  /** What to hold: lines (edges), body (depth) or pose (skeleton). Default: the setting. */
  hold?:      HoldMode
  /** How firmly, 0.1-1, and how much of the schedule, 0.2-1. Default: the setting. */
  holdStrength?: number
  holdEnd?:      number
  /** How fine the detected lines are, for the `lines` hold. Default: the setting. */
  holdDetail?:   'fine' | 'normal' | 'coarse'
  /** ANIMATE: how long the clip is, in seconds (1-20; past 5 it is drawn in chained segments). Ignored by every other style. */
  seconds?:      number
}

// The middle chip in the Draw panel, and what the assistant gets when it asks
// for a redraw without saying how much to change. 0.65 keeps the composition
// and the palette while genuinely repainting the subject, which is what "change
// this picture" almost always means.
const DEFAULT_DENOISE = 0.65

const clampDenoise = (n: number): number =>
  Number.isFinite(n) ? Math.max(MIN_DENOISE, Math.min(MAX_DENOISE, n)) : DEFAULT_DENOISE

const clampDim = (n: number, fallback: number): number => {
  if (!Number.isFinite(n) || n <= 0) return fallback
  // ComfyUI's latent space is 8px-aligned; a stray 777 errors inside the graph.
  return Math.max(MIN_DIM, Math.min(MAX_DIM, Math.round(n / 8) * 8))
}

/**
 * Re-size a requested shape to a megapixel budget.
 *
 * The orientation buttons (and the assistant's `orientation` argument) decide
 * the ASPECT; this decides how big that shape is. Keeping the two separate is
 * what makes one megapixel setting apply to all three orientations instead of
 * needing nine fixed sizes — and it's how ComfyUI's own Anima template works,
 * where a megapixel widget and a "multiple of" widget feed the empty latent.
 *
 * `multipleOf` matters because models are trained at particular grid sizes:
 * SDXL is happy at any multiple of 8, but several newer models produce seams
 * unless each side lands on 64.
 */
function sizeForMegapixels(
  width: number, height: number, megapixels: number, multipleOf: number,
): { width: number; height: number } {
  // Snapped, not just floored, so a stored value that predates the 8px rule (or
  // one hand-edited into the JSON) can't produce a side ComfyUI rejects.
  const mult = multipleOf >= 8 ? Math.round(multipleOf / 8) * 8 : 8
  const aspect = width / height
  const target = megapixels * 1_000_000
  // Solve w*h = target with w/h = aspect, then snap both sides to the grid.
  const raw = { w: Math.sqrt(target * aspect), h: Math.sqrt(target / aspect) }
  const snap = (n: number) =>
    Math.max(MIN_DIM, Math.min(MAX_USER_DIM, Math.max(mult, Math.round(n / mult) * mult)))
  return { width: snap(raw.w), height: snap(raw.h) }
}

/**
 * The seed for a render nobody passed one for.
 *
 * 'increment' advances the stored value as a side effect, which is why it goes
 * through image-params.ts rather than being computed here: the store is the
 * only thing that knows what the last one was, and it's the only thing that
 * writes it.
 */
function nextSeed(style: string, p: ImageParams): number {
  if (p.seedMode === 'fixed') return p.seed
  if (p.seedMode === 'increment') {
    advanceSeed(style, p.seed)
    return p.seed
  }
  return crypto.randomInt(0, 2 ** 31)
}

/**
 * Queue a render and return immediately.
 *
 * Never throws and never waits: the caller is usually a chat tool with a person
 * waiting to be spoken to. Everything after this point is reported over SSE and
 * readable from GET /api/image/job/:id.
 *
 * Several may be in flight at once from here — they are drawn one at a time
 * (two SDXL renders on one card thrash VRAM rather than going twice as fast),
 * but asking for four in a row is one thought and shouldn't need four visits to
 * the kiosk. A full queue comes back as a job that is already `failed` rather
 * than as a throw, so both callers — the REST route and the chat tool — get one
 * shape back and neither has to grow an error path of its own.
 */
export function startImage(req: ImageRequest): ImageJob {
  // Resolved at QUEUE time, not render time: the picture should be drawn with
  // the style that was selected when it was asked for, even if the user
  // switches while it sits in the queue. Everything below hangs off it, because
  // the knobs are stored PER STYLE — see image-params.ts.
  const style = (req.model ?? '').trim() || selectedModel()
  const p = paramsFor(style)
  const limit = promptLimit(style)

  // A redraw starts from a picture already in the gallery. Resolved here rather
  // than in run() so a bad id is refused while someone is still looking at the
  // button they pressed, and so the job carries the file it will need.
  const sourceId = (req.source ?? '').trim()
  const source = sourceId ? listImages().find(e => e.id === sourceId) : undefined
  // A mask only means anything over a source, and an editor takes none — it
  // decides what to keep from the instruction. A described region is kept as
  // words here and turned into a mask in run(), where the GPU is.
  const maskId = source && !styleEdits(style) && !styleUpscales(style) && !styleAnimates(style) ? (req.mask ?? '').trim() : ''
  const maskFile = maskId && /^[a-f0-9]{32}$/.test(maskId) && fs.existsSync(path.join(masksDir(), `${maskId}.png`))
    ? `${maskId}.png` : ''
  const region = source && !styleEdits(style) && !styleUpscales(style) && !styleAnimates(style) && !maskFile ? (req.region ?? '').trim().slice(0, 120) : ''
  // The pose-hold settings, read now so a change reaches the next picture and
  // a picture already waiting keeps the settings it was queued with.
  const hold = readStructure()

  const asked = {
    width:  clampDim(req.width  ?? DEFAULT_W, DEFAULT_W),
    height: clampDim(req.height ?? DEFAULT_H, DEFAULT_H),
  }
  // The orientation gives the shape; the megapixel budget, when set, gives the
  // size. Unset (0) leaves the fixed orientation sizes exactly as they were.
  //
  // A redraw overrides both. VAEEncode produces a latent the shape of the image
  // it was given, so the source's own size IS the output size — asking for
  // anything else here would put a number on screen that the render then
  // ignores. Orientation and the megapixel budget simply don't apply, and the
  // Draw panel says so rather than showing controls that do nothing.
  //
  // Not the source's OWN size any more, though. It used to be, on the grounds
  // that VAEEncode makes a latent the shape of what it is given — true, but a
  // 3 MP phone photo encoded as-is is handed to a model trained at 1 MP, which
  // repaints it as a smeared enlargement, and a 600px web image is repainted
  // with no room for detail. So the source keeps its SHAPE and is fitted to the
  // style's megapixel budget (1 MP when Advanced leaves it at Auto, the number
  // every model here was trained around) before it is encoded; buildGraph
  // inserts the resize. An edit style has its own idea of the size — Kontext
  // snaps the source to one of its published resolutions — and that is
  // mirrored here so the frame's size text is right before the render starts.
  // An upscaler is treated as an editor by every gate below: it needs a
  // source, takes no strength, no mask, no pose hold and no prompt rewrite.
  // Its size is its own — the source's, four times over.
  const upscales = styleUpscales(style)
  const animates = styleAnimates(style)
  const onBest = selectedQuality() === 'best'
  const bestPixels = onBest ? (styleBest(style).pixels ?? 0) : 0
  const edits = styleEdits(style) || upscales || animates
  // A clip's short side: the saved one, else Kandinsky's trained 480p area,
  // else the animators' 768.
  const clipRes = p.videoRes > 0 ? p.videoRes : styleIsKandinsky(style) ? K6_DEFAULT_RES : 0
  const size0 = animates && !source
    // Text to video: the orientation's shape at the clip's area.
    ? animateSize(asked.width, asked.height, clipRes, styleIsH3(style) ? 32 : 16)
    : source
    ? upscales
      ? { width: source.width * 4, height: source.height * 4 }
      : animates
      ? animateSize(source.width, source.height, clipRes, styleIsH3(style) ? 32 : 16)
      : edits
      ? editSize(style, source.width, source.height)
      : sizeForMegapixels(source.width, source.height, p.megapixels > 0 ? p.megapixels : 1, p.multipleOf)
    : p.megapixels > 0
      ? sizeForMegapixels(asked.width, asked.height, p.megapixels, p.multipleOf)
      // On Best, a model with a published best canvas draws there, in the
      // shape the orientation asked for; the fixed orientation sizes (under a
      // megapixel) are below what most of these models were trained at.
      : bestPixels > 0
      ? sizeForMegapixels(asked.width, asked.height, bestPixels, Math.max(64, p.multipleOf))
      : asked
  // A style with a published side range (Krea 2) is fitted into it, fresh
  // render or redraw alike. Editors, upscalers and clips keep their own size.
  const size = edits ? size0 : fitSideRange(size0, style, Math.max(16, p.multipleOf))
  // How much of the source is thrown away. An editor takes none of this: it
  // runs at denoise 1 over the encoded source and decides what to keep from the
  // instruction, so the three strength words simply do not apply to it.
  // A masked edit defaults to a FULL repaint of the marked part rather than the
  // redraw's 0.65: the unmarked pixels are pasted back over the result anyway,
  // so there is nothing outside the mask for a lower strength to protect, and
  // inside it "put a hat there" wants a hat, not a ghost of what was there.
  const denoise = source && !edits
    ? clampDenoise(Number.isFinite(req.denoise) ? Number(req.denoise) : (maskFile || region ? 1 : DEFAULT_DENOISE))
    : 1
  const baseSteps = Number.isFinite(req.steps) && Number(req.steps) > 0
    ? Math.max(1, Math.min(150, Math.round(Number(req.steps))))
    : p.steps > 0 ? p.steps
    : styleIgnoresQuality(style) ? 0
    : onBest ? (styleBest(style).steps ?? 0)
    : (QUALITY_STEPS[selectedQuality()] ?? 0)

  const job: ImageJob = {
    id:        crypto.randomBytes(16).toString('hex'),
    // Cut to MAX_PROMPT, except on Anima, which takes the whole thing — see promptLimit().
    prompt:    req.prompt.slice(0, limit),
    // Precedence, widest to narrowest: this request → the user's per-style
    // override from Settings → the style's own published text → the house
    // default. `??` and not `||` throughout, because an override of '' is a
    // real answer meaning "add nothing" and must not fall through to the
    // built-in it was set to switch off.
    negative:  (req.negative ?? p.negative ?? (styleNegative(style) ?? DEFAULT_NEGATIVE))
      .slice(0, limit),
    prefix:         (p.prefix ?? stylePrefixFor(style)).slice(0, limit),
    optimizations:  (p.optimizations ?? styleOptimizations(style)).slice(0, limit),
    negativePrefix: (p.negativePrefix ?? styleNegativePrefixFor(style)).slice(0, limit),
    width:     size.width,
    height:    size.height,
    // Random by default: a fixed seed makes every image of "a cat" identical,
    // which reads as the feature being broken when someone asks twice. 'fixed'
    // and 'increment' exist for the opposite job — iterating on one picture by
    // changing a word and holding everything else still.
    seed:      Number.isFinite(req.seed) ? Number(req.seed) : nextSeed(style, p),
    model:     style,
    // Same reasoning as the style: resolved when the picture is ASKED for, so
    // changing quality mid-queue doesn't retroactively change what's waiting.
    // Precedence: this request → the style's own steps → the quality preset.
    // Precedence: this request → the style's own saved steps → the quality
    // preset. A distilled style skips the last of those and keeps the number in
    // its graph: 44 steps at cfg 1 is not a better picture, it is the same
    // picture four times slower.
    //
    // A plain img2img redraw then gets its step count RAISED to compensate for
    // denoise: a KSampler at 30 steps and 0.65 denoise runs ~20 of them, and at
    // Draft × Light that was 12 × 0.45 ≈ 5 sampling steps — a picture nobody
    // would call finished, from a setting that said "draft", which reads as
    // "redrawing is bad". The sampler is asked for enough steps that the ones
    // it actually runs come to what a fresh render at these settings would get
    // (never fewer than 20 for a normal model; a distilled one keeps its own
    // number, since 20 is four times what it wants). effectiveSteps() takes
    // the same discount back off for the estimate and the status line.
    steps:     source && !edits && denoise < 1
      ? Math.min(150, Math.ceil(
          (styleIgnoresQuality(style)
            ? (baseSteps > 0 ? baseSteps : styleDefaults(style).steps)
            : Math.max(20, baseSteps > 0 ? baseSteps : styleDefaults(style).steps)) / denoise))
      : baseSteps,
    // cfg has no quality-preset layer on purpose — it is per-model tuning, not
    // a speed/quality dial. 0 all the way down means "whatever the graph says".
    cfg:       Number.isFinite(req.cfg) && Number(req.cfg) > 0 ? Number(req.cfg) : p.cfg,
    turbo:     p.turbo,
    // Off if EITHER switch says so: the global one in Settings → Drawing, or
    // this style's own in Draw → Advanced.
    inpaintPatchOff: !p.inpaintPatch || !inpaintPatchOn(),
    rebalance: (() => {
      if (!styleRebalances(style) || styleEdits(style)) return null
      const weights = rebalanceWeights(p.rebalance ?? '')
      return weights
        ? { weights, multiplier: p.rebalanceMultiplier > 0 ? p.rebalanceMultiplier : 1, renormalize: !!p.rebalanceRenormalize }
        : null
    })(),
    source:     source?.id ?? '',
    sourceFile: source?.file ?? '',
    sourceWidth:  source?.width ?? 0,
    sourceHeight: source?.height ?? 0,
    sourceUpload: source?.origin === 'upload',
    mask:     maskFile ? maskId : '',
    maskFile,
    region,
    structure: !!source && !edits && (req.structure ?? hold.enabled),
    controlnet: '',
    inpaintPatch: '',
    nativeUpscaler: '',
    // Per request first, then the saved setting. The Draw panel sends these
    // so one picture can be tried a different way without changing the
    // default everything else uses.
    hold:         req.hold === 'body' || req.hold === 'pose' || req.hold === 'lines' ? req.hold : hold.mode,
    holdStrength: typeof req.holdStrength === 'number' && Number.isFinite(req.holdStrength)
      ? Math.min(1, Math.max(0.1, req.holdStrength)) : hold.strength,
    holdEnd:      typeof req.holdEnd === 'number' && Number.isFinite(req.holdEnd)
      ? Math.min(1, Math.max(0.2, req.holdEnd)) : hold.end,
    cannyLow:     CANNY[req.holdDetail ?? hold.detail]?.low ?? CANNY[hold.detail].low,
    cannyHigh:    CANNY[req.holdDetail ?? hold.detail]?.high ?? CANNY[hold.detail].high,
    depthCkpt: '', poseDetector: '', poseEstimator: '',
    // Clamped above so the number the UI shows and the number the sampler gets
    // are the same one. Without a source it stays 1 — a full render — which is
    // also exactly what the sampler wants for txt2img.
    denoise,
    // May be '' here and filled in by run(), which can ask ComfyUI what LoRAs
    // exist; startImage must stay synchronous for the chat tool that calls it.
    lora:      p.turbo ? p.lora : '',
    loraStrength: p.loraStrength,
    status:    'queued',
    phase:     'waiting for the GPU',
    detail:    '',
    // Filled in immediately below, once the job exists to be measured. The
    // planned step count needs the STYLE'S OWN graph when the job doesn't
    // override steps, which is the usual case — `steps: 0` means "whatever the
    // graph says", and an estimate built on 0 steps is no estimate at all.
    etaMs:     0,
    etaBasis:  '',
    warm:      lastStyleDrawn === style,
    plannedSteps: 0,
    // Explicit false from the assistant, undefined from the Draw panel, which
    // is how the saved default reaches a tap without the panel having to send
    // it. Read here rather than in run() for the same reason as the style: the
    // picture is drawn the way it was asked for, not the way the toggle happens
    // to be set two minutes later when it reaches the front of the queue.
    improve:   typeof req.improve === 'boolean' ? req.improve : readPrompter().enabled,
    promptOriginal: '',
    improvedBy:     '',
    promptOption:   resolvePromptOption(req.promptOption).id,
    improvedWith:   '',
    improverNotes:  '',
    conversation:   [],
    improveMs:      0,
    improveState:   '',
    improveWhy:     '',
    queuedAt:  Date.now(),
    startedAt: Date.now(),
    ...(req.compare ? { compare: req.compare } : {}),
    // Animate's improver is its own (composeAnimatePrompt) and runs only when
    // asked for explicitly: the Animate sheet sends it, the voice tool does not.
    ...(animates ? { seconds: clampSeconds(req.seconds, style), improve: req.improve === true, anim: animSettings(style, p) } : {}),
  }
  job.plannedSteps = job.steps > 0 ? job.steps : styleDefaults(style).steps
  refreshEstimate(job)
  jobs.set(job.id, job)

  // Asked to redraw something that isn't there any more — pruned past the cap,
  // deleted, or a model that invented an id. Refused rather than quietly drawn
  // from scratch: "redraw this" and "draw this" produce very different pictures
  // and substituting one for the other silently is the failure this file's
  // header is about.
  if (sourceId && !source) {
    job.status = 'failed'
    job.error = 'the picture to redraw is no longer in the gallery'
    job.endedAt = Date.now()
    console.warn(`[image] refused ${job.id}: no stored image ${sourceId}`)
    push(job, 'failed',
      'The picture this was meant to redraw is no longer in the gallery — it was ' +
      'deleted, or pushed out by newer ones. Drawing it from scratch instead would ' +
      'produce a different kind of picture, so nothing was drawn.')
    return job
  }

  // An editor with nothing to edit. Drawing from an empty latent with Kontext
  // is not "a worse picture", it is a graph with a LoadImage that names no
  // file, which ComfyUI rejects with a bare validation error twenty seconds
  // from now — so it is refused here, in a sentence, while the button is
  // still under the finger.
  if (edits && !source && !(animates && styleTextVideo(style))) {
    job.status = 'failed'
    job.error = `${styleLabel(style)} ${upscales ? 'sharpens' : animates ? 'animates' : 'edits'} a picture rather than drawing one — pick one first`
    job.endedAt = Date.now()
    console.warn(`[image] refused ${job.id}: edit style with no source`)
    push(job, 'failed',
      `${styleLabel(style)} changes an existing picture and cannot draw one from nothing. ` +
      'Tap "Change this" on a picture in the gallery, or add one of your own, and say what ' +
      'to change — or pick a different style to draw from scratch.')
    return job
  }

  // Refused, not enqueued — but still a real job with a real id, so whoever
  // asked gets the reason on the same channel every other outcome arrives on.
  const waiting = pendingJobs().length - 1
  if (waiting >= MAX_QUEUED) {
    job.status = 'failed'
    job.error = `the render queue is full (${MAX_QUEUED} waiting) — let one finish first`
    job.endedAt = Date.now()
    console.warn(`[image] refused ${job.id}: queue full`)
    const booked = pendingJobs().reduce((t, j) => t + Math.max(0, j.etaMs), 0)
    push(job, 'failed',
      `The render queue already holds ${MAX_QUEUED} pictures` +
      (booked > 0 ? `, which is about ${humanMs(booked)} of GPU time` : '') +
      '. Let one finish, or drop one with its × in the queue strip, and ask again.')
    return job
  }

  if (animates && !source) lastTextVideo = style
  pruneJobs()
  console.log(
    `[image] queued ${job.id} "${job.prompt.slice(0, 60)}" ${job.width}×${job.height} ` +
    `seed=${job.seed} steps=${job.steps || 'graph'} cfg=${job.cfg || 'graph'}` +
    `${job.turbo ? ' turbo' : ''}` +
    `${job.source ? ` ${edits ? 'edit' : 'redraw'} of ${job.source} (${job.sourceWidth}×${job.sourceHeight}) denoise=${job.denoise}` : ''}` +
    `${waiting > 0 ? ` (${waiting} ahead of it)` : ''}`,
  )
  pushQueued(job)

  queue = queue.then(() => run(job)).catch(err => {
    // run() handles its own failures; this only catches a bug in run() itself,
    // and must not poison the queue for every later job.
    console.error('[image] job runner crashed:', err)
  })
  return job
}

async function run(job: ImageJob): Promise<void> {
  // Dropped while it waited. cancelJob() can only mark the job — its link in
  // the promise chain was forged when it was queued — so the chain still calls
  // us and this is where the mark is honoured.
  if (job.status === 'cancelled') return
  if (!comfyUrl()) {
    return fail(job, 'no image server is configured — pick a picture machine under Settings → AI devices, or set COMFYUI_URL')
  }
  job.status = 'running'
  job.startedAt = Date.now()   // reset: queue wait isn't render time
  // Warmth is only knowable HERE. It was guessed at queue time from whatever the
  // box had drawn last, and by the time a job reaches the front of the queue the
  // three renders ahead of it may have swapped the checkpoint twice — so the
  // estimate is taken again against the truth before the bar is drawn against it.
  job.warm = lastStyleDrawn === job.model
  refreshEstimate(job)

  // ── Rewrite the prompt for this style, if asked ──
  //
  // Ahead of the drawing phase rather than inside it, because it changes WHAT
  // is drawn: the line below names the job, and announcing a prompt that is
  // about to be replaced would be wrong in the one place the user is looking.
  //
  // improvePrompt() never throws and never returns nothing — every failure path
  // falls back to what the user typed. That is what makes the toggle safe to
  // leave on: a dead Ollama box costs a better prompt, not the picture. The
  // reason is carried into the detail line rather than swallowed, because
  // "it drew what I typed" and "it silently couldn't reach the model" look
  // identical from the outside otherwise.
  let improveNote = ''
  const edits = styleEdits(job.model) || styleUpscales(job.model) || styleAnimates(job.model)
  // ── A redraw needs a description of the whole picture, and usually hasn't one ──
  //
  // img2img repaints the source's layout from the PROMPT, and the prompt is
  // the only thing the sampler is told about what that layout depicts — so
  // "make it night" over a picture of a fox draws "make it night" in a
  // fox-shaped composition. The Draw panel seeds the field with the original's
  // own prompt to make the edit two words, but an uploaded picture has no
  // prompt (its "prompt" is the filename), and out loud nobody says the whole
  // description again. So when the improver is on, or the source is an upload,
  // the picture is SHOWN to a vision model along with what was typed and the
  // model writes the description-with-the-change in this style's register.
  // Never for an edit style: Kontext wants the instruction verbatim, and a
  // model that helpfully expands "make it night" into a paragraph describing
  // the scene turns an edit into a repaint — the exact thing it exists to avoid.
  const partial = !!(job.maskFile || job.region)
  if (partial) {
    // The prompt for a masked edit describes what goes IN the marked part, and
    // that is exactly the words the user typed. Neither rewriter applies: the
    // improver would embellish a whole scene, and the vision composer would
    // describe the whole picture — both are ways of telling the sampler to
    // repaint more than was asked for.
    if (job.improve) {
      improveNote = ' The prompt is used as written: it describes what goes in the marked part.'
      job.improveState = 'skipped'
      job.improveWhy = 'a change to one part of a picture uses your words as typed'
    }
  } else if (job.source && !edits && (job.improve || job.sourceUpload)) {
    push(job, 'looking at the picture',
      `Showing the original to ${visionModel()} so it can describe the whole picture with ` +
      'your change applied. The picture model repaints from words alone and never sees ' +
      'the original, so a prompt that only names the change would draw the change and ' +
      'nothing else.')
    let bytes: Buffer | null = null
    try { bytes = fs.readFileSync(path.join(imagesDir(), job.sourceFile)) } catch { bytes = null }
    const seen = bytes
      ? await composeRedrawPrompt(bytes, job.prompt, {
          label: styleLabel(job.model), guidance: stylePromptGuide(job.model), maxChars: promptLimit(job.model), length: stylePromptLength(job.model),
        })
      : null
    job.improveMs += seen?.ms ?? 0
    if (seen?.conversation) job.conversation.push(seen.conversation)
    if (seen?.changed) {
      job.promptOriginal = seen.original
      job.improvedBy = seen.model
      job.prompt = seen.prompt
      job.improveState = 'rewritten'
      improveNote = ' The prompt was written from the original picture plus your change.'
      console.log(`[image] ${job.id} redraw prompt composed by ${seen.model}: "${seen.prompt.slice(0, 80)}"`)
    } else {
      const why = seen?.why || (bytes ? `${seen?.model ?? visionModel()} handed back your words unchanged` : 'the original picture could not be read from the gallery')
      job.improveState = 'failed'
      job.improveWhy = why
      improveNote = ` The prompt was left exactly as you wrote it — ${why}.`
      console.warn(`[image] ${job.id} redraw prompt not composed — ${why}`)
    }
  } else if (styleAnimates(job.model) && job.improve) {
    // Animate: the first frame is SHOWN to the vision model with the motion
    // typed, and it writes the motion the way the animator follows best.
    const fromText = !job.source
    push(job, 'improving', fromText
      ? `Asking ${animateModel()} to write your idea out the way ${styleLabel(job.model)} follows best: ` +
        'who is in the shot, one clear action step by step, the camera and the sound.'
      : `Showing the first frame to ${animateModel()} so it can write your motion the way ` +
        `${styleLabel(job.model)} follows best: one clear action, step by step, that fits what is in the picture.`)
    let bytes: Buffer | null = null
    if (!fromText) {
      try { bytes = fs.readFileSync(path.join(imagesDir(), job.sourceFile)) } catch { bytes = null }
    }
    const better = bytes || fromText
      ? await composeAnimatePrompt(bytes, job.prompt, { label: styleLabel(job.model), guidance: stylePromptGuide(job.model) })
      : null
    job.improveMs += better?.ms ?? 0
    if (better?.conversation) job.conversation.push(better.conversation)
    if (better?.changed) {
      job.promptOriginal = better.original
      job.improvedBy = better.model
      job.improverNotes = better.notes ?? ''
      // The template asks for the anime-style opener itself; the style's own
      // prefix would say it twice.
      job.prompt = better.prompt.replace(/^\s*japanese anime style[.,]\s*/i, '')
      job.improveState = 'rewritten'
      improveNote = ' Your motion was rewritten from the first frame first.'
      console.log(`[image] ${job.id} motion improved by ${better.model}: "${job.prompt.slice(0, 100)}"`)
    } else {
      const why = better?.why || (bytes || fromText ? `${better?.model ?? visionModel()} handed back your words unchanged` : 'the picture could not be read from the gallery')
      job.improveState = 'failed'
      job.improveWhy = why
      improveNote = ` The motion was used exactly as you wrote it — ${why}.`
      console.warn(`[image] ${job.id} motion not improved — ${why}`)
    }
  } else if (edits) {
    // Nothing to improve: an instruction is the format, and the user's own
    // words are the instruction. Said in the detail so a switched-on improver
    // that appears to do nothing here reads as deliberate.
    if (job.improve) {
      improveNote = ' The prompt is used as written: this style takes instructions, not descriptions.'
      job.improveState = 'skipped'
      job.improveWhy = `${styleLabel(job.model)} takes your words as an instruction, so they are used as typed`
    }
  } else if (job.improve) {
    const option = resolvePromptOption(job.promptOption)
    const withOption = option.id === ORIGINAL_OPTION ? '' : ` with "${option.name}"`
    push(job, 'improving',
      `Rewriting the prompt for ${styleLabel(job.model)}${withOption} before drawing it. This is a ` +
      `separate model (${prompterModel()}) on a brand new conversation, so nothing else ` +
      'you have asked for today can colour it.')
    // The pre-improver first (Settings → Drawing → "Put my request in the
    // brief format first"): the request becomes the brief the model tests
    // are written in, and the chosen way of asking specialises THAT. Never
    // fails the render — a miss hands the improver the typed words as before.
    const typed = job.prompt
    let brief = typed
    if (readPrompter().preEnabled) {
      push(job, 'improving', 'Putting your request into the brief format first (who, what they look like and wear, ' +
        'the action, the place, the light, the style, the shot), then rewriting it for ' + `${styleLabel(job.model)}.`)
      const pre = await preparePrompt(typed)
      job.improveMs += pre.ms
      if (pre.conversation) job.conversation.push(pre.conversation)
      if (pre.changed) brief = pre.prompt
      else console.warn(`[image] ${job.id} pre-improver kept your words (${pre.ms}ms) — ${pre.why}`)
    }
    const better = await improvePrompt(brief, {
      label:    styleLabel(job.model),
      guidance: stylePromptGuide(job.model),
      bestPractices: styleImproverGuide(job.model),
      maxChars: promptLimit(job.model),
      length:   stylePromptLength(job.model),
      prose:    stylePromptStyle(job.model) === 'prose',
    }, job.promptOption, brief !== typed ? typed : undefined)
    job.improveMs += better.ms
    if (better.conversation) job.conversation.push(better.conversation)
    if (better.changed) {
      job.promptOriginal = typed
      job.improvedBy = better.model
      job.improvedWith = better.option ?? ''
      job.improverNotes = better.notes ?? ''
      job.prompt = better.prompt
      job.improveState = 'rewritten'
      improveNote = ` The prompt was rewritten for this style first${better.option && better.option !== ORIGINAL_NAME ? `, using "${better.option}"` : ''}.`
      console.log(`[image] ${job.id} prompt improved by ${better.model} (${better.option ?? ORIGINAL_NAME}): "${better.prompt.slice(0, 80)}"`)
    } else {
      // Every fallback is recorded, including a rewrite that came back
      // identical: "the improver ran and agreed with you" and "the improver
      // never answered" must not look the same on the finished picture.
      const why = better.why || `${better.model} handed back your words unchanged`
      job.improveState = 'failed'
      if (brief !== typed) {
        // The brief alone is still the format the tests drew from: better
        // than the bare request, so it is what gets drawn.
        job.promptOriginal = typed
        job.prompt = brief
        job.improveWhy = `${why}; the brief it was given was drawn instead`
        improveNote = ` The model-specific rewrite did not work (${why}), so the brief of your request was drawn.`
      } else {
        job.improveWhy = why
        improveNote = ` The prompt was left exactly as you wrote it — ${why}.`
      }
      console.warn(`[image] ${job.id} prompt not improved by ${better.model} (${better.ms}ms) — ${why}`)
    }
  }

  // Two or more people. Researched and tested on Anima 3.8B (2026-12-25):
  // a square picture under a megapixel has no room for two figures, and the
  // model squeezes them into one or drops one; the same prompt drawn wide at
  // a megapixel kept both, sharper. Only a fresh picture: a redraw keeps its
  // source's shape, and an editor, upscaler or clip its own.
  if (!job.source && !styleEdits(job.model) && !styleUpscales(job.model) && !styleAnimates(job.model)) {
    const people = peopleIn(job.prompt)
    if (people >= 2) {
      const fid = fidelitySettings()
      job.group = { people }
      if (fid.groupWide && job.width <= job.height * 1.2) {
        const from = `${job.width}×${job.height}`
        const mp = Math.max(1, (job.width * job.height) / 1_000_000)
        const size = fitSideRange(sizeForMegapixels(3, 2, mp, 64), job.model, 64)
        job.width = size.width
        job.height = size.height
        job.group.widenedFrom = from
        improveNote += ` It has ${people} people, so it is drawn wide at ${job.width}×${job.height} instead of ${from}, giving each of them room.`
      }
      if (fid.groupRegions) {
        if (people > REGION_MAX_PEOPLE) {
          job.group.regionsWhy = `more than ${REGION_MAX_PEOPLE} people`
        } else {
          push(job, 'improving', `Giving each of the ${people} people their own part of the picture…`)
          const split = await splitPeople(job.prompt, people)
          job.improveMs += split.ms
          if (split.conversation) job.conversation.push(split.conversation)
          if (split.regions) {
            job.group.regions = split.regions
            improveNote += ` Each person also gets their own prompt over their part of the picture, left to right.`
          } else {
            job.group.regionsWhy = split.why
            improveNote += ` Each person could not be given their own part of the picture (${split.why}), so it is drawn from the one prompt.`
          }
        }
      }
    }
  }

  push(job, 'drawing',
    `Drawing ${jobShape(job)}. ${etaSentence(job)}` +
    (job.warm ? '' : ' This style is not on the GPU yet, so loading it comes first.') +
    improveNote)

  // Claimed the moment the render starts rather than when it finishes: every
  // job queued behind this one is asking "will the checkpoint already be there",
  // and the answer is yes as soon as this one has asked for it.
  lastStyleDrawn = job.model

  try {
    // Turbo with no LoRA named: ask ComfyUI what it has and pick the one that
    // belongs to this style. Done here rather than in startImage() because it
    // needs the network and startImage() is called from a chat tool with a
    // person waiting to be spoken to.
    //
    // A miss FAILS the render. It used to proceed without the LoRA, on the
    // reasoning that a wrong LoRA silently changes the picture — but so does
    // dropping the one that was asked for, and that is the failure this whole
    // file is written against. On a box with no LoRAs installed at all, the old
    // behaviour meant the Turbo switch did nothing, said nothing, and produced
    // a normal picture; saying which file is missing is the only honest answer.
    // Keep-the-pose: name the ControlNet now, for the same reason the LoRA is
    // named here — it is a file on the GPU box's disk. A miss does NOT fail
    // the render: unlike the LoRA, this is a default nobody switched on, and
    // a box with no ControlNet should still redraw, just without the lines
    // held — said in the detail, so "why did the pose drift" has an answer.
    if (job.structure && job.source) {
      job.controlnet = pickControlNet(await listControlNets())
      if (!job.controlnet) {
        improveNote += ' No ControlNet is installed on the image server, so the pose is not held in place — put an SDXL union ControlNet in ComfyUI/models/controlnet to enable it.'
      } else {
        // The depth and pose preprocessors are a node pack, and their model
        // files are combo inputs whose valid names only the box knows. Ask,
        // take the first, and fall back to lines — with a sentence — when
        // the pack isn't there, rather than failing the render over a
        // setting that has a working alternative.
        const modes = await holdModes()
        if (job.hold === 'body') {
          job.depthCkpt = modes.body ? ((await loaderOptions(HOLD_NODES.body, 'ckpt_name').catch(() => []))[0] ?? '') : ''
          if (!job.depthCkpt) { job.hold = 'lines'; improveNote += ' The depth preprocessor is not installed on the image server, so the lines are held instead of the body.' }
        } else if (job.hold === 'pose') {
          const [det, est] = modes.pose
            ? await Promise.all([loaderOptions(HOLD_NODES.pose, 'bbox_detector').catch(() => []), loaderOptions(HOLD_NODES.pose, 'pose_estimator').catch(() => [])])
            : [[], []]
          job.poseDetector = det[0] ?? ''; job.poseEstimator = est[0] ?? ''
          if (!job.poseDetector || !job.poseEstimator) { job.hold = 'lines'; improveNote += ' The pose preprocessor is not installed on the image server, so the lines are held instead of the skeleton.' }
        }
        improveNote += ` Holding the ${job.hold === 'lines' ? 'lines' : job.hold === 'body' ? "body's depth" : 'skeleton'} with a ControlNet at ${Math.round(job.holdStrength * 100)}% for the first ${Math.round(job.holdEnd * 100)}% of the render.`
      }
    }

    // Change-only-a-part on a style that has its own inpainting patch: name
    // the file now, for the same reason the LoRA and the ControlNet are named
    // here — it lives on the GPU box's disk and only the box knows whether it
    // is there. A miss does NOT fail the render: the masked edit works without
    // the patch, exactly as it did before the patch existed, so this is a
    // default nobody switched on rather than a setting someone chose. The
    // miss is logged with the file to go and download, and the picture's
    // details record which way the part was painted (`inpaintPatch` on
    // ImageSettings; the lineage view says "Inpainting patch: no"), so "why
    // doesn't the part match its surroundings" has a durable answer.
    if (drawsSmallAndEnlarges(job)) {
      const have = await loaderOptions('UpscaleModelLoader', 'model_name').catch(() => [] as string[])
      job.nativeUpscaler = have.find(f => f.split(/[\\/]/).pop() === NATIVE_UPSCALER) ?? ''
    }
    if (job.rebalance && !(await rebalanceAvailable())) {
      console.log(
        `[image] ${job.id} prompt rebalance is on for ${styleLabel(job.model)} but the image server has no ${REBALANCE_NODE} node — ` +
        'drawing without it; clone github.com/huwhitememes/comfyui-krea2-conditioning into ComfyUI/custom_nodes and restart ComfyUI',
      )
      job.rebalance = null
      job.rebalanceMissing = true
    }
    if (job.source && (job.maskFile || job.region) && !edits) {
      const want = styleInpaintPatch(job.model)
      if (want && job.inpaintPatchOff) {
        // Switched off in Advanced for this style: the generic repaint, on
        // purpose. Not looked up, not a warning — a choice, recorded as one.
        console.log(`[image] ${job.id} ${styleLabel(job.model)}'s inpainting patch is switched off — the part is repainted the generic way`)
      } else if (want) {
        const have = await listModelPatches()
        job.inpaintPatch = have.find(f => f.split(/[\\/]/).pop() === want) ?? ''
        if (!job.inpaintPatch) {
          console.log(
            `[image] ${job.id} ${styleLabel(job.model)}'s inpainting patch (${want}) is not on the image server — ` +
            'the part is repainted without it; put the file in ComfyUI/models/model_patches to enable it',
          )
        }
      }
    }

    if (job.turbo && !job.lora) {
      const installed = await listLoras()      // a dead box throws, and should
      job.lora = pickLora(installed, turboHints(job.model))
      if (!job.lora) {
        throw new Error(
          installed.length === 0
            ? 'Turbo is on but the image server has no LoRAs installed — put the turbo ' +
              'LoRA in ComfyUI/models/loras, or switch Turbo off in Advanced'
            : `Turbo is on but none of the installed LoRAs look like this style's ` +
              `(${installed.join(', ')}) — pick one by hand in Advanced, or switch Turbo off`,
        )
      }
    }

    // A redraw needs its source on the GPU box before the graph can name it.
    // ComfyUI's LoadImage reads from its own input/ directory, and that machine
    // is on the other end of a tailnet with no shared filesystem — so the bytes
    // go up over /upload/image and come back as a filename to put in the node.
    let sourceName = ''
    if (job.source) {
      push(job, 'sending the picture over',
        `Uploading the picture this one is ${edits ? 'editing' : job.maskFile || job.region ? 'changing part of' : 'redrawing'} to the GPU box. There is no ` +
        'shared disk between the two machines, so the bytes have to travel before ' +
        'ComfyUI can load them.')
      sourceName = await uploadSource(job)
    }

    // A region named in words becomes a mask HERE, on the GPU box, where the
    // segmentation models are. Done inside the job rather than up front so the
    // frame on screen says what is happening, and so a description nothing in
    // the picture matches fails the job with a sentence instead of quietly
    // repainting everything.
    let maskName = ''
    if (job.source && job.region && !job.maskFile) {
      push(job, 'finding the part',
        `Looking for "${job.region}" in the picture. GroundingDINO finds it from the words and ` +
        'Segment Anything traces its outline; only that outline will be repainted.')
      const limit = maxCoverageFor(job.region)
      let found = await findRegion(sourceName, job.region, 0.3, job.sourceFile)
      if (found && found.coverage > limit) {
        // Too much of the picture for what was named: ask again, stricter.
        // The segmenter returns its best box even for a thing that is not
        // there, and a higher threshold is what makes it say "nothing".
        console.log(`[image] ${job.id} "${job.region}" matched ${(found.coverage * 100).toFixed(0)}% — retrying stricter`)
        push(job, 'finding the part', `"${job.region}" matched ${Math.round(found.coverage * 100)}% of the picture, which is too much for a part — looking again more strictly.`)
        found = await findRegion(sourceName, job.region, 0.5, job.sourceFile)
      }
      if (!found || found.coverage < 0.002) {
        throw new Error(`could not find "${job.region}" in the picture — it may not be there yet; try naming it differently, or paint the part by hand`)
      }
      if (found.coverage > limit) {
        throw new Error(`"${job.region}" matched ${Math.round(found.coverage * 100)}% of the picture, too much for a part — it is probably not in the picture; name something that is, or paint the part by hand`)
      }
      job.mask = found.id
      job.maskFile = found.file
      maskName = found.uploaded
      console.log(`[image] ${job.id} region "${job.region}" → mask ${found.id} covering ${(found.coverage * 100).toFixed(1)}%`)
    } else if (job.maskFile) {
      maskName = await uploadMask(job)
    }

    // Anima only: the creator tag the improver was asked for and may have
    // dropped. Applied to job.prompt so the gallery shows the prompt as drawn.
    if (styleIsAnima(job.model)) {
      const fixed = applyAnimaFidelity(job.prompt, job.promptOriginal ?? '')
      if (fixed.added) {
        console.log(`[image] ${job.id} added the series' creator for fidelity: ${fixed.added}`)
        job.prompt = fixed.prompt
      }
    }
    let graph!: ComfyGraph
    let bytes!: Buffer
    let file = ''
    let took = 0
    let changed: number | null = null
    // An EDIT that comes back unchanged is drawn again once, with the
    // instruction rewritten by a model that can see the picture. Kontext is
    // literal: it changes nothing when the subject is not named the way it
    // appears or the change is vague, and the user's own words were tried
    // first because that is what they asked for.
    for (let attempt = 1; attempt <= 2; attempt++) {
    graph = buildGraph(job, sourceName, maskName)
    await ensureSamplers(graph, job)
    // The graph is where the real step count finally lives — until now it was
    // the style's default, read out of the same graph but before the job's own
    // overrides were patched into it. Re-estimating against it costs nothing and
    // keeps the bar honest for a job that overrode steps or cfg.
    const sampled = findNode(graph, ['KSampler', 'KSamplerAdvanced', 'SamplerCustom'])
    const stepsAt = stepsNodeOf(graph, sampled)
    const realSteps = stepsAt ? graph[stepsAt]!.inputs['steps'] : undefined
    if (typeof realSteps === 'number' && realSteps > 0 && realSteps !== job.plannedSteps) {
      job.plannedSteps = realSteps
      refreshEstimate(job)
    }
    let outputs: OutputRef[]
    if (styleAnimates(job.model)) {
      outputs = await renderClip(job, graph)
    } else {
      const promptId = await queuePrompt(graph)
      console.log(`[image] ${job.id} → comfy prompt ${promptId}`)
      try {
        outputs = await awaitOutput(promptId, job)
      } catch (err) {
        // The Anima 3.8B node pack keeps only its last 64 prompt encodings
        // (RUN_WINDOW in semantic_v2_runtime.py), while ComfyUI keeps the
        // unchanged negative's encoding cached from many renders ago. Once 64
        // newer ones exist, every render fails with "no longer registered".
        // Clearing ComfyUI's cache (free_memory, models stay loaded) makes the
        // negative encode afresh; one retry.
        if (!(err instanceof Error) || !/no longer registered/.test(err.message)) throw err
        console.warn(`[image] ${job.id} the Anima 3.8B prompt cache expired; clearing ComfyUI's cache and drawing again`)
        await comfyFetch('/free', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ unload_models: false, free_memory: true }),
        }, 5000).catch(() => undefined)
        await new Promise(r => setTimeout(r, 2000))
        outputs = await awaitOutput(await queuePrompt(graph), job)
      }
    }
    const output = outputs.find(o => /\.png$/i.test(o.filename)) ?? outputs[0]!
    push(job, 'saving',
      'The GPU is done. Fetching the finished picture back and writing it to the ' +
      'dashboard, which is where the gallery reads it from.')

    bytes = await downloadOutput(output)
    // A clip: the mp4 beside the poster. Written first so a picture entry can
    // never point at a video that is not there.
    if (styleAnimates(job.model)) {
      const clip = outputs.find(o => /\.(mp4|webm)$/i.test(o.filename))
      if (!clip) throw new Error('ComfyUI finished but saved no video')
      const vbytes = await downloadOutput(clip)
      const vfile = `${job.id}.${clip.filename.toLowerCase().endsWith('.webm') ? 'webm' : 'mp4'}`
      const vdest = path.join(imagesDir(), vfile)
      const vtmp = `${vdest}.tmp-${process.pid}`
      fs.writeFileSync(vtmp, vbytes)
      fs.renameSync(vtmp, vdest)
      job.video = vfile
    }
    // The size the picture actually came back at wins over the one computed at
    // queue time. They agree for a fresh render; for an edit or a resized
    // redraw the graph's own scaling node had the final say, and the number
    // stored against the picture must be the number in its header.
    const real = pngSize(bytes)
    if (real && (real.width !== job.width || real.height !== job.height)) {
      console.log(`[image] ${job.id} came back ${real.width}×${real.height} (expected ${job.width}×${job.height})`)
      job.width = real.width
      job.height = real.height
    }
    file = `${job.id}.png`
    const dest = path.join(imagesDir(), file)
    const tmp = `${dest}.tmp-${process.pid}`
    fs.writeFileSync(tmp, bytes)
    fs.renameSync(tmp, dest)

    job.file = file
    // Not 'ready' yet: an edit that changed nothing may be drawn again below,
    // and a watcher that sees 'ready' stops watching.
    job.endedAt = Date.now()
    took = job.endedAt - job.startedAt
    // Filed against the style, the workload and the warmth, so the NEXT render
    // like this one can be estimated from it — see image-timing.ts. The step
    // count carries the redraw discount, or a style would look faster than it is
    // every time someone redrew a picture with it.
    recordRender({
      style:  job.model,
      steps:  effectiveSteps(job),
      pixels: job.width * job.height,
      warm:   job.warm,
      // The GPU's time, not the wall clock. A prompt rewrite is several seconds
      // of a DIFFERENT model on a different box, and folding it in here would
      // teach the estimator that this style is slower than it is — so the bar
      // would drift with a toggle rather than with the hardware, which is the
      // whole failure image-timing.ts was written to end.
      ms:     Math.max(1, took - job.improveMs),
      at:     job.endedAt,
    })
    // How much of the source survived, measured now that both files are on
    // disk. Cheap (a 64-cell grid over two decoded PNGs) and the only honest
    // answer to "why does this look identical" — see imageChange().
    //
    // EVERYTHING FROM HERE TO THE RETRY DECISION IS BEST-EFFORT. The picture
    // exists on disk and the GPU time is spent; a failure while measuring it
    // or while rewriting an instruction must never cost the user the render.
    // It did: three pictures were written, threw on the way to remember(),
    // and became files nothing pointed at — invisible in the gallery and
    // beyond the reach of pruning.
    changed = null
    try {
    if (job.source && job.sourceFile && !job.video) {
      try { changed = imageDifference(job.sourceFile, file) } catch { changed = null }
      if (changed !== null) {
        const edit = styleEdits(job.model)
        // No verdict in the log: the number is the peak-cell difference and a
        // real small edit can sit under any line drawn through it. A retry
        // happens only when the user has set a floor (Settings → Drawing).
        const floor = readPrompter().retryBelow
        console.log(
          `[image] ${job.id} changed ${(changed * 100).toFixed(1)}% of the source` +
          `${floor > 0 && changed < floor ? ` (under the ${Math.round(floor * 100)}% retry floor)` : ''} — ` +
          `${styleLabel(job.model)}, ${edit ? 'instruction' : 'prompt'}="${job.prompt.slice(0, 140)}"` +
          `${job.promptOriginal && job.promptOriginal !== job.prompt ? ` (typed: "${job.promptOriginal.slice(0, 80)}")` : ''}` +
          `, source ${job.sourceWidth ?? '?'}×${job.sourceHeight ?? '?'} → ${job.width}×${job.height}` +
          `${edit ? '' : `, strength ${Math.round((job.denoise ?? 1) * 100)}%`}${job.mask ? ', masked' : ''}` +
          `${job.controlnet ? `, pose held by ${job.controlnet}` : ''}${job.inpaintPatch ? `, part painted with ${job.inpaintPatch}` : ''}, attempt ${attempt}`,
        )
        if (edit && floor > 0 && changed < floor && attempt === 1 && !job.mask) {
          push(job, 'rewriting the instruction',
            `The editor changed only ${(changed * 100).toFixed(1)}% of the picture with "${job.prompt.slice(0, 80)}" — ` +
            'it found nothing to do with those words. Asking a model that can see the picture to write the ' +
            'same change the way the editor needs it, then drawing once more.')
          // The rewrite must never cost the picture that was just drawn: a
          // failure here keeps the unchanged result and says so.
          let better: Awaited<ReturnType<typeof composeKontextInstruction>>
          try {
            better = await composeKontextInstruction(
              fs.readFileSync(path.join(imagesDir(), job.sourceFile)),
              job.prompt,
              { label: styleLabel(job.model), guidance: stylePromptGuide(job.model) },
            )
          } catch (err) {
            better = { prompt: job.prompt, original: job.prompt, changed: false, model: '', ms: 0, why: err instanceof Error ? err.message : String(err) }
          }
          if (better.conversation) job.conversation.push(better.conversation)
          if (better.changed) {
            console.log(`[image] ${job.id} retrying with the rewritten instruction: "${better.prompt.slice(0, 160)}" (${better.model}, ${better.ms}ms)`)
            job.promptOriginal = job.promptOriginal || job.prompt
            job.retriedWith = better.prompt
            job.prompt = better.prompt
            job.improveMs += better.ms
            job.status = 'running'
            push(job, 'drawing again', `Drawing again with: "${better.prompt.slice(0, 160)}"`)
            continue
          }
          job.retryFailed = better.why
          console.warn(`[image] ${job.id} could not rewrite the instruction — ${better.why}; the unchanged picture stands`)
        }
      }
    }
    } catch (err) {
      console.warn(`[image] ${job.id} failed while measuring or rewriting, keeping the picture it drew:`, err instanceof Error ? err.message : err)
    }
    break
    }
    job.status = 'ready'

    remember({
      id: job.id, prompt: job.prompt, file,
      ...(job.video ? { video: job.video } : {}),
      width: job.width, height: job.height, seed: job.seed,
      ...(job.model ? { model: job.model } : {}),
      ...(job.compare ? { compare: job.compare } : {}),
      // Recorded from the graph that was sent, not from the job's overrides —
      // see renderedWith(). Written AFTER endedAt so the render time is real.
      settings: renderedWith(job, graph, changed),
      at: new Date().toISOString(),
    })
    console.log(
      `[image] ${job.id} ready in ${(took / 1000).toFixed(1)}s ` +
      `(${(bytes.length / 1024).toFixed(0)} KB, ` +
      `${job.warm ? 'warm' : 'cold'}, estimated ${job.etaMs ? humanMs(job.etaMs) : 'n/a'})`,
    )
    // How the estimate did, said out loud. It is the only feedback anyone gets
    // on whether the number above the bar is worth reading, and the answer
    // improves on its own as the history fills in.
    const miss = job.etaMs > 0 ? took - job.etaMs : 0
    push(job, 'ready',
      `Done in ${humanMs(took)} — ${jobShape(job)}.` +
      (job.etaMs > 0 && Math.abs(miss) >= 2000
        ? ` That is ${humanMs(Math.abs(miss))} ${miss > 0 ? 'longer' : 'quicker'} than the ${humanMs(job.etaMs)} estimated.`
        : job.etaMs > 0 ? ' About as long as estimated.' : ''))
    // This render has just become history — every job behind it moves up a place
    // AND gets a better estimate out of the sample just filed.
    refreshQueue()
  } catch (err) {
    fail(job, err instanceof Error ? err.message : String(err))
  }
}

function fail(job: ImageJob, message: string): void {
  job.status = 'failed'
  job.error = message
  job.endedAt = Date.now()
  console.error(`[image] ${job.id} failed — ${message}`)
  push(job, 'failed', `${message} Nothing was drawn, and the queue has moved on to the next one.`)
  refreshQueue()
}

// ── The ComfyUI graph ────────────────────────────────────────────────────────
//
// ComfyUI's /prompt takes the "API format" export, which is a flat map of
// node id → { class_type, inputs }, NOT the workflow JSON the Save button
// produces. Feeding it the latter is the single most common way this fails, and
// it fails with a bare 400.
//
// The built-in template below is ComfyUI's own default txt2img graph. Anyone
// who wants a different one (SDXL, a LoRA stack, a refiner pass) drops their own
// API-format export at $CACHE_DIR/workflows/txt2img.json — on the Docker volume,
// so it survives a container rebuild — and it is used instead.

type ComfyNode = { class_type: string; inputs: Record<string, unknown> }
type ComfyGraph = Record<string, ComfyNode>

const BUILTIN_GRAPH: ComfyGraph = {
  '3': {
    class_type: 'KSampler',
    inputs: {
      seed: 0, steps: 20, cfg: 8, sampler_name: 'euler', scheduler: 'normal', denoise: 1,
      model: ['4', 0], positive: ['6', 0], negative: ['7', 0], latent_image: ['5', 0],
    },
  },
  '4': {
    class_type: 'CheckpointLoaderSimple',
    inputs: { ckpt_name: 'v1-5-pruned-emaonly.safetensors' },
  },
  '5': {
    class_type: 'EmptyLatentImage',
    inputs: { width: 768, height: 768, batch_size: 1 },
  },
  '6': { class_type: 'CLIPTextEncode', inputs: { text: '', clip: ['4', 1] } },
  '7': { class_type: 'CLIPTextEncode', inputs: { text: '', clip: ['4', 1] } },
  '8': { class_type: 'VAEDecode', inputs: { samples: ['3', 0], vae: ['4', 2] } },
  '9': { class_type: 'SaveImage', inputs: { filename_prefix: 'touchsphere', images: ['8', 0] } },
}

/**
 * Anima — a family of WORKFLOW styles, not checkpoints.
 *
 * Anima doesn't ship as one .safetensors the way SDXL does; it's three files
 * (a 2B diffusion model, a Qwen-3 0.6B text encoder, a VAE) loaded by three
 * separate nodes. There is no ckpt_name to swap, so it cannot be offered in the
 * same list as the checkpoints without the "style" idea covering both.
 *
 * Transcribed from ComfyUI's own bundled template (image_anima_base_v1.json) —
 * the sampler settings are the model author's, not guesses. The template wraps
 * this in a frontend "subgraph"; the flattening below is only about that switch
 * nodes; both are flattened away here, because /prompt takes a flat API graph.
 *
 * The three published variants share this graph exactly and differ only in the
 * unet filename and the numbers their author recommends, so they are one
 * factory rather than three transcriptions. From the card (re-read 2026-09-07):
 *
 *   base      v1.0  the pretrained model — most diversity and style adherence;
 *                   30-50 steps at cfg 4-5
 *   aesthetic v1.1  fine-tuned for consistency and a better default style;
 *                   same numbers, and NO score_* tags (see ANIMA_AES_PREFIX)
 *   turbo     v1.1  distilled: "use at CFG 1 and 8-12 steps"
 *
 * The card ranks its samplers by what they do to the picture: `er_sde` is the
 * first pick ("neutral style, flat colors, sharp lines"), `euler_a` is softer
 * and thinner-lined and "can tend towards a 2.5D look", `dpmpp_2m_sde_gpu` is
 * er_sde with more variety, and plain `euler` is the basic one that "works
 * well with Turbo/Aesthetic". So base gets er_sde and the other two keep
 * euler — which is also why the sampler is a parameter here. `simple` is the
 * scheduler ComfyUI's own template ships; the card's `beta57` is for a
 * painterly look and is not a scheduler this ComfyUI has. A sampler the GPU
 * box turns out not to have is swapped for euler at queue time by
 * ensureSamplers(), so the card's pick can never fail a render as a bare
 * "value not in list" naming a sampler the user never chose.
 *
 * The scheduler is a parameter too, since the 2.9B expansion's card asks for
 * `sgm_uniform` where the originals ship `simple`; both are core ComfyUI.
 */
function animaGraph(unet: string, steps: number, cfg: number, sampler = 'euler', scheduler = 'simple'): ComfyGraph {
  return {
    '1': { class_type: 'UNETLoader', inputs: { unet_name: unet, weight_dtype: 'default' } },
    '2': { class_type: 'CLIPLoader', inputs: { clip_name: 'qwen_3_06b_base.safetensors', type: 'stable_diffusion', device: 'default' } },
    '3': { class_type: 'VAELoader', inputs: { vae_name: 'qwen_image_vae.safetensors' } },
    '4': { class_type: 'CLIPTextEncode', inputs: { text: '', clip: ['2', 0] } },
    '5': { class_type: 'CLIPTextEncode', inputs: { text: '', clip: ['2', 0] } },
    '6': { class_type: 'EmptyLatentImage', inputs: { width: 1024, height: 1024, batch_size: 1 } },
    '7': {
      class_type: 'KSampler',
      inputs: {
        seed: 0, steps, cfg, sampler_name: sampler, scheduler, denoise: 1,
        model: ['1', 0], positive: ['4', 0], negative: ['5', 0], latent_image: ['6', 0],
      },
    },
    '8': { class_type: 'VAEDecode', inputs: { samples: ['7', 0], vae: ['3', 0] } },
    '9': { class_type: 'SaveImage', inputs: { filename_prefix: 'touchsphere', images: ['8', 0] } },
  }
}

/**
 * Anima 3.8B (lylogummy) and the Anima-Gem 3.8B merge built on it (aivv73),
 * 2026-12-23. A 52-layer Anima that reads its prompt with TWO encoders, the
 * usual Qwen-3 0.6B beside a Qwen3.5 4B "semantic" one, through the
 * GumGum10/comfyui-anima-3-8B node pack (commit 381c13a; its requirements are
 * already in the image, and it patches ComfyUI's Anima detection at start, so
 * the pack must be in ComfyUI's custom_nodes and ComfyUI restarted once).
 * Transcribed from the graphs measured on lokloComputer: Anima38BV2Loader for
 * the model, AnimaQwen35Loader for the 4B encoder, and one Anima38BV2Prompt
 * per side whose output 0 ("expanded") feeds the sampler. The prompt input is
 * named `prompt`, which conditioningText() and the prompt writer already take.
 * Same Qwen-Image VAE as every Anima, so img2img and masks find it through the
 * VAEDecode's link as usual.
 */
function anima38Graph(model: string, steps: number, cfg: number, sampler: string, scheduler: string): ComfyGraph {
  const prompt = (text: string) => ({
    class_type: 'Anima38BV2Prompt',
    inputs: { model: ['1', 0], native_clip: ['2', 0], qwen35_clip: ['3', 0], prompt: text },
  })
  return {
    '1': { class_type: 'Anima38BV2Loader', inputs: { model_name: model } },
    '2': { class_type: 'CLIPLoader', inputs: { clip_name: 'qwen_3_06b_base.safetensors', type: 'stable_diffusion', device: 'default' } },
    '3': { class_type: 'AnimaQwen35Loader', inputs: { qwen35_model: 'qwen35_4b.safetensors' } },
    '4': prompt(''),
    '5': prompt(''),
    '6': { class_type: 'EmptySD3LatentImage', inputs: { width: 896, height: 1152, batch_size: 1 } },
    '7': {
      class_type: 'KSampler',
      inputs: {
        seed: 0, steps, cfg, sampler_name: sampler, scheduler, denoise: 1,
        model: ['1', 0], positive: ['4', 0], negative: ['5', 0], latent_image: ['6', 0],
      },
    },
    '8': { class_type: 'VAELoader', inputs: { vae_name: 'qwen_image_vae.safetensors' } },
    '9': { class_type: 'VAEDecode', inputs: { samples: ['7', 0], vae: ['8', 0] } },
    '10': { class_type: 'SaveImage', inputs: { filename_prefix: 'touchsphere', images: ['9', 0] } },
  }
}

/**
 * NetaYume Lumina v3.5 — an anime fine-tune of Lumina-Image-2.0 (Next-DiT).
 *
 * Transcribed from ComfyUI's own bundled `image_netayume_lumina_t2i` template,
 * with its frontend subgraphs flattened away exactly as Anima's were.
 *
 * Unlike Anima this ships as ONE all-in-one checkpoint, so it loads through
 * CheckpointLoaderSimple like an SDXL model — but it is not drop-in as a plain
 * checkpoint style, for three reasons the template makes plain:
 *
 *   • a `ModelSamplingAuraFlow` patch (shift 4) sits between the loader and the
 *     sampler. Without it the sampler runs on the wrong sigma schedule;
 *   • the sampler is `res_multistep`/`simple` at 30 steps, cfg 4 — not the
 *     euler/normal the default SDXL graph uses;
 *   • Lumina is instruction-tuned, so both prompts are prefixed with a system
 *     line ending in `<Prompt Start>`. See NETAYUME_PREFIXES — quality collapses
 *     without it, which is the kind of failure that looks like a bad model
 *     rather than a missing string.
 *
 * EmptySD3LatentImage rather than EmptyLatentImage, which findNode() already
 * knows about, so the megapixel sizing in image-params applies unchanged.
 */
function netaYumeGraph(ckpt: string): ComfyGraph {
  return {
    '1': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: ckpt } },
    '2': { class_type: 'ModelSamplingAuraFlow', inputs: { shift: 4, model: ['1', 0] } },
    '3': { class_type: 'CLIPTextEncode', inputs: { text: '', clip: ['1', 1] } },
    '4': { class_type: 'CLIPTextEncode', inputs: { text: '', clip: ['1', 1] } },
    '5': { class_type: 'EmptySD3LatentImage', inputs: { width: 1024, height: 1024, batch_size: 1 } },
    '6': {
      class_type: 'KSampler',
      inputs: {
        seed: 0, steps: 30, cfg: 4, sampler_name: 'res_multistep', scheduler: 'simple', denoise: 1,
        model: ['2', 0], positive: ['3', 0], negative: ['4', 0], latent_image: ['5', 0],
      },
    },
    '7': { class_type: 'VAEDecode', inputs: { samples: ['6', 0], vae: ['1', 2] } },
    '8': { class_type: 'SaveImage', inputs: { filename_prefix: 'touchsphere', images: ['7', 0] } },
  }
}

/**
 * Lumina's instruction prefixes, verbatim from the ComfyUI template.
 *
 * The model was trained to be told what job it is doing before it is told what
 * to draw, and `<Prompt Start>` is the separator it learned. buildGraph()
 * prepends these rather than baking them into the graph above, because it
 * overwrites the text of both CLIPTextEncode nodes with the job's own prompt —
 * so anything written into the graph would be thrown away on every render.
 */
const NETAYUME_PREFIXES = {
  positive: 'You are an assistant designed to generate high quality anime images based on textual prompts. <Prompt Start> ',
  negative: 'You are an assistant designed to generate low-quality images based on textual prompts <Prompt Start> ',
}

/**
 * NoobAI-XL — an SDXL fine-tune, so the same node shape as BUILTIN_GRAPH.
 *
 * It gets its own graph rather than riding the default one for a single
 * reason: the default is tuned for stock SDXL at cfg 8 / euler, and NoobAI's
 * model card asks for cfg 5-6 and euler_ancestral. Rendered at cfg 8 it comes
 * out scorched and over-contrasted, which reads as "this model is bad" rather
 * than "this model is being driven wrong" — see the prefixes below for the
 * other half of that story.
 */
function sdxlAnimeGraph(
  ckpt: string, steps: number, cfg: number, sampler: string, scheduler: string, vpred = false,
): ComfyGraph {
  const graph: ComfyGraph = {
    '1': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: ckpt } },
    '2': { class_type: 'CLIPTextEncode', inputs: { text: '', clip: ['1', 1] } },
    '3': { class_type: 'CLIPTextEncode', inputs: { text: '', clip: ['1', 1] } },
    // 832x1216 is a trained-resolution bucket BOTH of these models list; the job
    // overwrites it anyway, so this is only the shape of the default.
    '4': { class_type: 'EmptyLatentImage', inputs: { width: 832, height: 1216, batch_size: 1 } },
    '5': {
      class_type: 'KSampler',
      inputs: {
        seed: 0, steps, cfg, sampler_name: sampler, scheduler, denoise: 1,
        model: ['1', 0], positive: ['2', 0], negative: ['3', 0], latent_image: ['4', 0],
      },
    },
    '6': { class_type: 'VAEDecode', inputs: { samples: ['5', 0], vae: ['1', 2] } },
    '7': { class_type: 'SaveImage', inputs: { filename_prefix: 'touchsphere', images: ['6', 0] } },
  }
  // A v-prediction checkpoint (NoobAI v-pred) carries nothing in the file that
  // tells ComfyUI so; sampled as the usual epsilon model it comes out grey and
  // washed out, which reads as a broken model. ModelSamplingDiscrete says it,
  // with zero-terminal-SNR as the card asks, and sits between the loader and
  // the sampler so the turbo-LoRA and ControlNet splices wrap it like any model.
  // RescaleCFG 0.7 is the usual companion for a zsnr v-pred model: without it
  // the first test render on the GPU box came back dark and nearly monochrome.
  if (vpred) {
    graph['8'] = { class_type: 'ModelSamplingDiscrete', inputs: { model: ['1', 0], sampling: 'v_prediction', zsnr: true } }
    graph['9'] = { class_type: 'RescaleCFG', inputs: { model: ['8', 0], multiplier: 0.7 } }
    graph['5']!.inputs['model'] = ['9', 0]
  }
  return graph
}

/**
 * The size an editor will hand back, for the frame's size text before the
 * render starts (the PNG header has the final say once it lands). Every
 * editor here fits the source to one megapixel at its own shape, in multiples
 * of eight (32 for Qwen-Image 2.1).
 */
function editSize(style: string, w: number, h: number): { width: number; height: number } {
  // Qwen-Image 2.1's encoder snaps to multiples of 32 rather than 8.
  if (style === `${WORKFLOW_PREFIX}qwen-image-2.1-edit`) return sizeForMegapixels(w, h, 1, 32)
  // Ideogram 4.6: measured on the 4090 box, sizes in sixteens or thirty-twos
  // sometimes came back with the edit missing; multiples of 64 worked every time.
  if (style === `${WORKFLOW_PREFIX}ideogram-4.6-edit`) return sizeForMegapixels(w, h, 1, 64)
  return sizeForMegapixels(w, h, 1, 8)
}

/**
 * A picture in, a sharper picture four times the size out. Two core nodes —
 * no sampler, no encoder, no prompt — which is exactly why it cannot share
 * the txt2img graph's patching and is flagged `upscales` instead.
 */
function upscaleGraph(modelName: string): ComfyGraph {
  return {
    // Filled in by buildGraph with the uploaded source's name, as for Kontext.
    '1': { class_type: 'LoadImage', inputs: { image: '' } },
    '2': { class_type: 'UpscaleModelLoader', inputs: { model_name: modelName } },
    '3': { class_type: 'ImageUpscaleWithModel', inputs: { upscale_model: ['2', 0], image: ['1', 0] } },
    '4': { class_type: 'SaveImage', inputs: { filename_prefix: 'touchsphere', images: ['3', 0] } },
  }
}

// ── Animate: a picture in, a short clip out ──────────────────────────────────

/** Wan 2.2 is trained at 16 frames a second; a clip is `seconds × 16 + 1` frames. */
const VIDEO_FPS = 16
const DEFAULT_SECONDS = 3
// Per shot, and a stuck-shot watchdog as much as a budget. A healthy 5 s shot
// of AniSora at 768x1152 measured about 10 minutes with Windows apps sharing
// the card. A shot that has run out of memory never finishes its first step
// (it re-reads the model from swap forever), so a budget at about 3x the
// healthy time fails it in half an hour instead of hours.
const VIDEO_TIMEOUT_MS = Number(process.env['COMFYUI_VIDEO_TIMEOUT_MS'] ?? 30 * 60_000)

/**
 * A longer clip is a chain of shots of at most this length, each starting from
 * the last frame of the one before (`renderClip`). 5 s is what the model holds
 * together, and at cfg 1 a 5 s shot (81 frames) at 768x1152 fits with both
 * experts in one prompt: 23.5 GB of VRAM and 14.3 of the box's 15.5 GB of WSL
 * RAM at the peak, measured over nine clips. (Plain Wan 2.2 at cfg 3.5 runs a
 * second, negative batch and did not fit: a 5 s shot filled RAM and swap.)
 */
const SEGMENT_SECONDS = 5
const MAX_SECONDS = Number(process.env['ANIMATE_MAX_SECONDS'] ?? 20)

/**
 * 1 to MAX_SECONDS (20 by default); anything past 5 s is drawn in segments.
 * 20 because a 15 s chain peaked at 14.0 of the GPU box's 15.5 GB of WSL RAM
 * (each extra segment's frames add ~0.25 GB), and because the character drifts
 * a little more with every segment, since each one only sees the last frame.
 */
function clampSeconds(n: unknown, style = ''): number {
  const v = typeof n === 'number' && Number.isFinite(n) ? Math.round(n) : DEFAULT_SECONDS
  const graph = style.startsWith(WORKFLOW_PREFIX) ? workflowGraph(style.slice(WORKFLOW_PREFIX.length)) : null
  if (isKandinskyGraph(graph)) return Math.max(K6_MIN_SECONDS, Math.min(K6_MAX_SECONDS, v))
  const max = isH3Graph(graph) ? H3_MAX_SECONDS : MAX_SECONDS
  return Math.max(1, Math.min(max, v))
}

// ── MiniMax H3: one pass, picture in, clip WITH SOUND out ────────────────────

/** H3 is trained at 24 fps and draws a whole clip in one pass (no shot chain). */
const H3_FPS = 24
/**
 * H3's time on loklo_pc's 4090 (2026-12-26, 5 s at 768×1120, models loaded
 * fresh each clip): 615 s at 20 steps, 335 s at 8 with the turbo LoRA, so
 * about 2.5 minutes of loading and decoding plus 0.39 minutes a step.
 */
const H3_FIXED_MINUTES = 2.5
const H3_MINUTES_PER_STEP = 0.39
/** The model's floor is 4 s; its ceiling 15 s, held at 10 for the 4090's 24 GB. */
const H3_MIN_SECONDS = 4
const H3_MAX_SECONDS = Number(process.env['ANIMATE_H3_MAX_SECONDS'] ?? 10)

/** True for a MiniMax H3 graph (its own image-to-video node), as opposed to Wan's. */
function isH3Graph(graph: ComfyGraph | null): boolean {
  return !!graph && Object.values(graph).some(n => n.class_type === 'MiniMaxH3ImageToVideo')
}

/** True for an animating style drawn with MiniMax H3. */
export function styleIsH3(style: string): boolean {
  return styleAnimates(style) && isH3Graph(workflowGraph(style.slice(WORKFLOW_PREFIX.length)))
}

// ── Kandinsky 6.0 Video: one pass, clip WITH SOUND, from a picture or from text ─

/** Kandinsky 6 is trained at 24 fps on 5 s clips (its checkpoints are the "5s" ones). */
const K6_FPS = 24
const K6_MIN_SECONDS = 2
const K6_MAX_SECONDS = 5
/**
 * Kandinsky's published time for a 5 s clip at 864×480 (the T8 pack's
 * VALIDATION.md, RTX 5090 Laptop, 24 GB): Pro distill 745 s from text and
 * 945 s from a picture, Lite distill 163 s and 136 s.
 */
const K6_MINUTES: Record<'pro' | 'lite', number> = { pro: 14, lite: 3 }
/** Its trained size, 864×480, as the short side of the 2:3 frame of the same area. */
const K6_DEFAULT_RES = 528

/** True for a Kandinsky 6 graph (the T8 node pack's sampler). */
function isKandinskyGraph(graph: ComfyGraph | null): boolean {
  return !!graph && Object.values(graph).some(n => n.class_type === 'Kandinsky6Sampler')
}

/** True for an animating style drawn with Kandinsky 6. */
export function styleIsKandinsky(style: string): boolean {
  return styleAnimates(style) && isKandinskyGraph(workflowGraph(style.slice(WORKFLOW_PREFIX.length)))
}

/** A clip drawn in one prompt with its sound (H3 or Kandinsky), not Wan's chain of shots. */
function isOnePassGraph(graph: ComfyGraph | null): boolean {
  return isH3Graph(graph) || isKandinskyGraph(graph)
}

/** Kandinsky's frame count: 4k + 1 at 24 fps (5 s → 121). */
function k6Frames(sec: number): number {
  return Math.max(1, Math.round(Math.max(K6_MIN_SECONDS, Math.min(K6_MAX_SECONDS, sec)) * K6_FPS / 4)) * 4 + 1
}

/**
 * Kandinsky reads two captions, one for the picture and one for the sound,
 * and wants spoken words between <S> and <E>. The prompt arrives as one text
 * (typed, or written by the improver in H3's four-part shape), so the lines
 * that start "Audio:" or "Sound:" become the audio caption and the rest the
 * video caption, and a quoted line after "says" is wrapped the way it reads it.
 */
export function splitKandinskyPrompt(prompt: string): { video: string; audio: string } {
  // The improver hands its answer back on one line, so "Audio:" is found
  // wherever it starts, not only at the start of a line.
  const flat = prompt.replace(/\s+/g, ' ').trim()
  const at = flat.search(/(^|[\s.])(audio|sounds?)\s*:/i)
  let video = at < 0 ? flat : flat.slice(0, at + (/^[\s.]/.test(flat.slice(at)) ? 1 : 0))
  let audio = at < 0 ? '' : flat.slice(at).replace(/^[\s.]*(audio|sounds?)\s*:\s*/i, '')
  // Labels H3's four-part shape uses; Kandinsky reads plain sentences.
  video = video.replace(/\b(scene|video)\s*:\s*/gi, '').trim()
  audio = audio.trim()
  if (!/<S>/.test(video)) {
    video = video.replace(/\b(says?|said|shouts?|whispers?|asks?|replies|calls? out)([^"“<]{0,40})["“]([^"”]{1,200})["”]/gi,
      (_m, verb: string, mid: string, words: string) => `${verb}${mid}<S>${words}<E>`)
  }
  return { video, audio }
}

/**
 * H3's frame count for `sec` seconds: its latent holds 17 frames per step plus
 * 5, so the count snaps UP to 17k + 5 (the template's own math: 5 s → 124).
 */
function h3Frames(sec: number): number {
  const f = Math.max(5, Math.round(Math.max(H3_MIN_SECONDS, sec) * H3_FPS))
  return f + ((5 - (f % 17)) % 17 + 17) % 17
}

/** The short side of a 2:3 clip at the default size: 768×1152, measured to fit a 5 s shot. */
const DEFAULT_VIDEO_RES = 768

/**
 * How a clip is sampled, resolved to real numbers when it is queued (so a
 * clip waiting in the line keeps the settings it was asked with) and recorded
 * on the finished clip. Saved per style in image-params.json and edited in the
 * Animate sheet's Settings; every knob left on Auto takes the graph's number.
 */
export interface AnimSettings {
  /** Total sampling steps, shared by the two experts. */
  steps:       number
  /** Of those, how many the high-noise expert (the motion) takes. */
  highSteps:   number
  cfg:         number
  shift:       number
  sampler:     string
  scheduler:   string
  /** The short side of the frame (768 → 768×1152 at 2:3). */
  res:         number
  /** The longest piece the clip is drawn in. */
  shotSeconds: number
}

/** What an animating style's own graph says, for "Auto" to name a number. */
export function animDefaults(style: string): AnimSettings {
  const graph = style.startsWith(WORKFLOW_PREFIX) ? workflowGraph(style.slice(WORKFLOW_PREFIX.length)) : null
  const nodes = graph ? Object.values(graph) : []
  const samplers = nodes.filter(n => n.class_type === 'KSamplerAdvanced')
  const high = samplers.find(n => n.inputs['add_noise'] === 'enable') ?? samplers[0]
  const shiftNode = nodes.find(n => n.class_type === 'ModelSamplingSD3')
  const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) ? v : d)
  const sched = nodes.find(n => n.class_type === 'BasicScheduler')
  if (isH3Graph(graph) && sched) {
    const pick = nodes.find(n => n.class_type === 'KSamplerSelect')
    return {
      steps:       num(sched.inputs['steps'], 20),
      highSteps:   0,
      cfg:         1,
      shift:       0,
      sampler:     typeof pick?.inputs['sampler_name'] === 'string' ? String(pick.inputs['sampler_name']) : 'res_multistep',
      scheduler:   typeof sched.inputs['scheduler'] === 'string' ? String(sched.inputs['scheduler']) : 'simple',
      res:         DEFAULT_VIDEO_RES,
      shotSeconds: H3_MAX_SECONDS,
    }
  }
  const k6 = nodes.find(n => n.class_type === 'Kandinsky6Sampler')
  if (k6) {
    return {
      steps:       num(k6.inputs['steps'], 10),
      highSteps:   0,
      cfg:         num(k6.inputs['cfg'], 1),
      shift:       0,
      sampler:     typeof k6.inputs['sampler_name'] === 'string' ? String(k6.inputs['sampler_name']) : 'euler',
      scheduler:   typeof k6.inputs['scheduler'] === 'string' ? String(k6.inputs['scheduler']) : 'simple',
      res:         K6_DEFAULT_RES,
      shotSeconds: K6_MAX_SECONDS,
    }
  }
  const steps = num(high?.inputs['steps'], 8)
  return {
    steps,
    highSteps:   Math.min(steps - 1, num(high?.inputs['end_at_step'], Math.round(steps * 3 / 8))),
    cfg:         num(high?.inputs['cfg'], 1),
    shift:       num(shiftNode?.inputs['shift'], 5),
    sampler:     typeof high?.inputs['sampler_name'] === 'string' ? String(high.inputs['sampler_name']) : 'euler',
    scheduler:   typeof high?.inputs['scheduler'] === 'string' ? String(high.inputs['scheduler']) : 'simple',
    res:         DEFAULT_VIDEO_RES,
    shotSeconds: SEGMENT_SECONDS,
  }
}

/**
 * The saved knobs over the graph's defaults. The expert switch on Auto keeps
 * the graph's SHARE (3 of 8) at any step count, since what it marks is a point
 * in the noise schedule rather than a step number; a typed switch is kept
 * inside the run so both experts always take at least one step.
 */
function animSettings(style: string, p: ImageParams): AnimSettings {
  const d = animDefaults(style)
  const steps = p.steps > 0 ? Math.max(2, p.steps) : d.steps
  const autoHigh = Math.round(steps * d.highSteps / Math.max(1, d.steps))
  const highSteps = Math.max(1, Math.min(steps - 1, p.highSteps > 0 ? p.highSteps : autoHigh))
  return {
    steps,
    highSteps,
    cfg:         p.cfg > 0 ? p.cfg : d.cfg,
    shift:       p.shift > 0 ? p.shift : d.shift,
    sampler:     p.sampler || d.sampler,
    scheduler:   p.scheduler || d.scheduler,
    res:         p.videoRes > 0 ? p.videoRes : d.res,
    shotSeconds: p.shotSeconds > 0 ? Math.min(SEGMENT_SECONDS, p.shotSeconds) : d.shotSeconds,
  }
}

/** Write a clip's settings into the two-expert Wan graph. */
function applyAnimSettings(graph: ComfyGraph, a: AnimSettings): void {
  for (const node of Object.values(graph)) {
    // H3: one scheduler, one sampler pick, no cfg (BasicGuider) and no shift.
    if (node.class_type === 'BasicScheduler') { node.inputs['steps'] = a.steps; node.inputs['scheduler'] = a.scheduler }
    if (node.class_type === 'KSamplerSelect') node.inputs['sampler_name'] = a.sampler
    if (node.class_type === 'ModelSamplingSD3') node.inputs['shift'] = a.shift
    // Kandinsky: one sampler of its own. Its distilled checkpoints (PiFlow)
    // refuse any cfg but 1, which is what Auto leaves.
    if (node.class_type === 'Kandinsky6Sampler') {
      node.inputs['steps'] = a.steps
      node.inputs['cfg'] = a.cfg
      node.inputs['sampler_name'] = a.sampler
      node.inputs['scheduler'] = a.scheduler
      continue
    }
    if (node.class_type !== 'KSamplerAdvanced') continue
    node.inputs['steps'] = a.steps
    node.inputs['cfg'] = a.cfg
    node.inputs['sampler_name'] = a.sampler
    node.inputs['scheduler'] = a.scheduler
    // The high-noise expert adds the noise and stops at the switch; the
    // low-noise one picks up there and runs to the end.
    if (node.inputs['add_noise'] === 'enable') node.inputs['end_at_step'] = a.highSteps
    else node.inputs['start_at_step'] = a.highSteps
  }
}

/**
 * How much heavier a clip's settings are than the measured default (8 steps,
 * cfg 1, 768×1152): steps scale it linearly, pixels roughly linearly, and cfg
 * above 1 samples the negative too, which doubles each step.
 */
function animCost(job: ImageJob): number {
  const a = job.anim
  if (!a) return 1
  const pixels = (job.width * job.height) / (768 * 1152)
  return (a.steps / 8) * pixels * (a.cfg > 1 ? 2 : 1)
}

/** "about 10 minutes per 5 seconds", scaled by animCost and said for this shot. */
function animEtaText(job: ImageJob, seconds: number): string {
  const k6 = styleIsKandinsky(job.model)
    ? K6_MINUTES[job.model.includes('lite') ? 'lite' : 'pro'] * ((job.anim?.steps ?? 10) / 10) * (job.width * job.height) / (864 * 480) * seconds / 5
    : 0
  const min = k6 > 0 ? Math.max(1, Math.round(k6)) : styleIsH3(job.model)
    ? Math.max(1, Math.round(H3_FIXED_MINUTES + H3_MINUTES_PER_STEP * (job.anim?.steps ?? 20) * (job.width * job.height) / (768 * 1120) * Math.max(H3_MIN_SECONDS, seconds) / 5))
    : Math.max(1, Math.round(10 * animCost(job) * seconds / 5))
  return `about ${min} minute${min === 1 ? '' : 's'} for this ${Math.round(seconds * 10) / 10}-second shot`
}

/** Seconds per segment for a clip of `total` seconds: as even as possible, none over SEGMENT_SECONDS. */
function segmentPlan(total: number, shot = SEGMENT_SECONDS): number[] {
  const len = shot > 0 ? Math.min(SEGMENT_SECONDS, shot) : SEGMENT_SECONDS
  const n = Math.max(1, Math.ceil(total / len))
  const base = total / n
  return Array.from({ length: n }, () => base)
}

/** Wan's latent packs four frames per step after the first, so a length is 4k + 1. */
function clipFrames(sec: number): number {
  return Math.max(1, Math.round(sec * VIDEO_FPS / 4)) * 4 + 1
}

/** The nodes `roots` depend on, and nothing else: one pass's prompt out of the whole graph. */
function reachable(graph: ComfyGraph, roots: string[]): ComfyGraph {
  const out: ComfyGraph = {}
  const visit = (id: string, depth = 0) => {
    if (out[id] || !graph[id] || depth > 256) return
    out[id] = graph[id]!
    for (const v of Object.values(graph[id]!.inputs)) {
      if (Array.isArray(v) && typeof v[0] === 'string') visit(v[0], depth + 1)
    }
  }
  for (const r of roots) visit(r)
  return out
}

/**
 * Unload every model and give the memory back, before and after every shot.
 * Each 14B expert is ~14 GB against the GPU box's 15.5 GB of WSL RAM, and
 * ComfyUI keeps the last prompt's models cached: two AniSora clips queued back
 * to back with no /free between them got ComfyUI killed by the kernel's OOM
 * killer (12.8 GB resident) while the second loaded. Measured: 13.5 GB in use
 * before, 3.1 GB after.
 */
// llama-server (llm-backend.ts) wants most of the same card for the picture
// reader; it asks an idle ComfyUI to let go first, the way a clip does.
setVramHooks({
  busy: async () => {
    const res = await comfyFetch('/queue', undefined, 5000)
    if (!res.ok) return false
    const q = await res.json() as { queue_running?: unknown[] }
    return (q.queue_running ?? []).length > 0
  },
  free: async () => {
    await comfyFetch('/free', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ unload_models: true, free_memory: true }),
    }, 5000).catch(() => undefined)
  },
})

async function freeComfy(): Promise<void> {
  await comfyFetch('/free', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ unload_models: true, free_memory: true }),
  }).catch(() => undefined)
  await new Promise(r => setTimeout(r, 8000))
}

async function runPass(job: ImageJob, prompt: ComfyGraph, what: string): Promise<OutputRef[]> {
  const promptId = await queuePrompt(prompt)
  console.log(`[image] ${job.id} ${what} → comfy prompt ${promptId}`)
  return awaitOutput(promptId, job, false)
}

/** Download a file one pass saved and put it in ComfyUI's input directory for the next pass. */
async function carryOver(refs: OutputRef[], ext: RegExp, name: string): Promise<string> {
  const ref = refs.find(o => ext.test(o.filename))
  if (!ref) throw new Error(`a pass of the clip finished without saving its ${name.split('.').pop()} file`)
  return uploadInput(name, await downloadOutput(ref), 'clip pass file')
}

/**
 * Render a clip from the one-shot two-expert graph `base`. Every shot of up to
 * 5 s is its own prompt with BOTH experts (high-noise lays out the motion,
 * low-noise draws the detail), saved as a latent, with a /free before and
 * after it so no shot ever starts with the last one's models still in RAM.
 * Then one cheap prompt decodes every shot's latent, drops each later shot's
 * duplicated first frame, and saves the video and the poster. A shot after the
 * first starts from the last frame of the one before, carried as a PNG, with
 * its own seed so the noise does not repeat.
 *
 * One prompt per shot rather than one per expert: with plain Wan 2.2 at
 * cfg 3.5 both experts did not fit at 768×1152 and each half ran as its own
 * prompt, which made a 5 s clip hang for an hour and a half. AniSora runs at
 * cfg 1 (no negative batch), and the same 5 s clip took 579 s in one prompt
 * against 594 s split in two, with identical output.
 */
async function renderClip(job: ImageJob, base: ComfyGraph): Promise<OutputRef[]> {
  if (isOnePassGraph(base)) {
    // One prompt draws the whole clip with its sound; /free around it because
    // H3's 21 GB transformer and 16 GB encoder fill the box's RAM on their own
    // (Kandinsky Pro's 35 GB transformer more than does).
    const sec = job.seconds ?? DEFAULT_SECONDS
    await freeComfy()
    push(job, 'animating', `${job.source ? 'Animating' : 'Making the video'} with sound at ${job.width}×${job.height}${job.anim ? `, ${job.anim.steps} steps` : ''}: ${animEtaText(job, sec)}.`)
    const out = await runPass(job, base, 'clip')
    await freeComfy()
    return out
  }
  const byClass = (c: string) => Object.keys(base).filter(id => base[id]!.class_type === c)
  const loadId = byClass('LoadImage')[0]
  const i2v = byClass('WanImageToVideo')[0]
  const samplers = byClass('KSamplerAdvanced')
  const decodeId = byClass('VAEDecode')[0]
  const videoId = byClass('CreateVideo')[0]
  const saveVideo = byClass('SaveVideo')[0]
  const savePoster = byClass('SaveImage')[0]
  // The last sampler is the one the decoder reads.
  const last = decodeId ? (base[decodeId]!.inputs['samples'] as [string, number])[0] : undefined
  if (!loadId || !i2v || !samplers.length || !last || !decodeId || !videoId || !saveVideo || !savePoster) {
    throw new Error("this animating style's workflow is not a Wan image-to-video graph")
  }
  const vaeLink = base[decodeId]!.inputs['vae'] as [string, number]
  const plan = segmentPlan(job.seconds ?? DEFAULT_SECONDS, job.anim?.shotSeconds)
  const n = plan.length
  const tag = (k: number, what: string) => `touchsphere-clip-${job.id}-${k}-${what}`
  const latents: string[] = []
  let start = String(base[loadId]!.inputs['image'])

  await freeComfy()
  for (let k = 0; k < n; k++) {
    const g: ComfyGraph = JSON.parse(JSON.stringify(base))
    g[loadId]!.inputs['image'] = start
    g[i2v]!.inputs['length'] = clipFrames(plan[k]!)
    for (const id of samplers) g[id]!.inputs['noise_seed'] = job.seed + k
    const shot = n > 1 ? ` shot ${k + 1} of ${n}` : ''

    push(job, 'animating', `Animating${shot} at ${job.width}×${job.height}${job.anim ? `, ${job.anim.steps} steps at cfg ${job.anim.cfg}` : ''}: ${animEtaText(job, plan[k]!)}.`)
    g['t_save'] = { class_type: 'SaveLatent', inputs: { samples: [last, 0], filename_prefix: `latents/${tag(k, 'l')}` } }
    const roots = ['t_save']
    if (k < n - 1) {
      // ImageFromBatch clamps batch_index to the batch, so 4095 is "the last frame".
      g['t_last'] = { class_type: 'ImageFromBatch', inputs: { image: [decodeId, 0], batch_index: 4095, length: 1 } }
      g['t_png'] = { class_type: 'SaveImage', inputs: { images: ['t_last', 0], filename_prefix: `touchsphere/${tag(k, 'last')}` } }
      roots.push('t_png')
    }
    const out = await runPass(job, reachable(g, roots), `clip${shot || ' shot'}`)
    latents.push(await carryOver(out, /\.latent$/i, `${tag(k, 'l')}.latent`))
    if (k < n - 1) start = await carryOver(out, /\.png$/i, `${tag(k, 'last')}.png`)
    await freeComfy()
  }

  push(job, 'saving', 'Every shot is drawn. Decoding the frames and writing the video.')
  const f: ComfyGraph = reachable(base, [vaeLink[0]])
  let joined: [string, number] | null = null
  latents.forEach((name, k) => {
    f[`f_ll${k}`] = { class_type: 'LoadLatent', inputs: { latent: name } }
    f[`f_d${k}`] = { class_type: 'VAEDecode', inputs: { samples: [`f_ll${k}`, 0], vae: vaeLink } }
    let part: [string, number] = [`f_d${k}`, 0]
    if (k > 0) {
      f[`f_t${k}`] = { class_type: 'ImageFromBatch', inputs: { image: part, batch_index: 1, length: clipFrames(plan[k]!) - 1 } }
      part = [`f_t${k}`, 0]
    }
    if (!joined) { joined = part; return }
    f[`f_j${k}`] = { class_type: 'ImageBatch', inputs: { image1: joined, image2: part } }
    joined = [`f_j${k}`, 0]
  })
  if (!joined) throw new Error('the clip has no shots to decode')
  f['f_video'] = { class_type: 'CreateVideo', inputs: { ...base[videoId]!.inputs, images: joined } }
  f['f_save'] = { class_type: 'SaveVideo', inputs: { ...base[saveVideo]!.inputs, video: ['f_video', 0] } }
  f['f_first'] = { class_type: 'ImageFromBatch', inputs: { image: joined, batch_index: 0, length: 1 } }
  f['f_poster'] = { class_type: 'SaveImage', inputs: { ...base[savePoster]!.inputs, images: ['f_first', 0] } }
  return runPass(job, f, 'decode and save')
}

/**
 * The clip's size: the source's shape at the card's 832×480 area, snapped to
 * 16 (the Wan VAE's 8 × its 2×2 patch). 480p rather than 720p because 720p is
 * about twice the time on a 4090 and the model card's own example runs at 480.
 */
export function animateSize(w: number, h: number, res = 0, step = 16): { width: number; height: number } {
  const short = res > 0 ? res : DEFAULT_VIDEO_RES
  const area = short * short * 1.5
  const aspect = w > 0 && h > 0 ? w / h : 832 / 480
  // H3 wants multiples of 32 (its node's step); Wan, 16.
  const snap = (n: number) => Math.max(256, Math.round(n / step) * step)
  return { width: snap(Math.sqrt(area * aspect)), height: snap(Math.sqrt(area / aspect)) }
}

/**
 * Index-AniSora V3.2 (Bilibili, Apache 2.0): Wan 2.2 I2V A14B fine-tuned on
 * anime, the same two experts and the same graph as ComfyUI's
 * `video_wan2_2_14B_i2v` template, run the way its card says: 8 steps at cfg 1,
 * shift 5, euler/simple, the expert switch after step 3 (the 0.9 boundary at
 * shift 5). Kijai's fp8_scaled files load with the core UNETLoader. At cfg 1
 * the negative prompt is never sampled; it is kept only so the graph stays the
 * template's shape.
 *
 * Measured on the GPU box (2026-11-06, nine 5 s clips at 768x1152 / 736x1216):
 * about 10 minutes per 5 s, sharp and on-model in every clip, no melted faces
 * or extra limbs. Gestures and expressions (a wave, arms up, a smile) follow
 * the prompt; big full-body moves (a real jump, walking) and camera moves are
 * weak. 12 steps cost 42% more time with no visible gain. It replaced plain
 * Wan 2.2 at 20 steps / cfg 3.5, which at this size took 12-19 minutes per
 * 3 s and hung on a 5 s clip.
 */
const WAN22_NEGATIVE =
  '色调艳丽，过曝，静态，细节模糊不清，字幕，风格，作品，画作，画面，静止，整体发灰，最差质量，低质量，JPEG压缩残留，' +
  '丑陋的，残缺的，多余的手指，画得不好的手部，画得不好的脸部，畸形的，毁容的，形态畸形的肢体，手指融合，静止不动的画面，' +
  '杂乱的背景，三条腿，背景人很多，倒着走'

function aniSoraGraph(): ComfyGraph {
  return {
    '1':  { class_type: 'LoadImage', inputs: { image: '' } },
    '2':  { class_type: 'UNETLoader', inputs: { unet_name: 'Wan2_2-I2V_AniSoraV3_2_HIGH_14B_fp8_e4m3fn_scaled_KJ.safetensors', weight_dtype: 'default' } },
    '3':  { class_type: 'UNETLoader', inputs: { unet_name: 'Wan2_2-I2V_AniSoraV3_2_LOW_14B_fp8_e4m3fn_scaled_KJ.safetensors', weight_dtype: 'default' } },
    '6':  { class_type: 'ModelSamplingSD3', inputs: { model: ['2', 0], shift: 5 } },
    '7':  { class_type: 'ModelSamplingSD3', inputs: { model: ['3', 0], shift: 5 } },
    '8':  { class_type: 'CLIPLoader', inputs: { clip_name: 'umt5_xxl_fp8_e4m3fn_scaled.safetensors', type: 'wan', device: 'default' } },
    '9':  { class_type: 'VAELoader', inputs: { vae_name: 'wan_2.1_vae.safetensors' } },
    '10': { class_type: 'CLIPTextEncode', inputs: { clip: ['8', 0], text: '' } },
    '11': { class_type: 'CLIPTextEncode', inputs: { clip: ['8', 0], text: '' } },
    '12': { class_type: 'WanImageToVideo', inputs: {
      positive: ['10', 0], negative: ['11', 0], vae: ['9', 0], start_image: ['1', 0],
      width: 832, height: 480, length: DEFAULT_SECONDS * VIDEO_FPS + 1, batch_size: 1,
    } },
    '13': { class_type: 'KSamplerAdvanced', inputs: {
      model: ['6', 0], add_noise: 'enable', noise_seed: 0, steps: 8, cfg: 1,
      sampler_name: 'euler', scheduler: 'simple',
      positive: ['12', 0], negative: ['12', 1], latent_image: ['12', 2],
      start_at_step: 0, end_at_step: 3, return_with_leftover_noise: 'enable',
    } },
    '14': { class_type: 'KSamplerAdvanced', inputs: {
      model: ['7', 0], add_noise: 'disable', noise_seed: 0, steps: 8, cfg: 1,
      sampler_name: 'euler', scheduler: 'simple',
      positive: ['12', 0], negative: ['12', 1], latent_image: ['13', 0],
      start_at_step: 3, end_at_step: 10000, return_with_leftover_noise: 'disable',
    } },
    '15': { class_type: 'VAEDecode', inputs: { samples: ['14', 0], vae: ['9', 0] } },
    '16': { class_type: 'CreateVideo', inputs: { images: ['15', 0], fps: VIDEO_FPS } },
    '17': { class_type: 'SaveVideo', inputs: { video: ['16', 0], filename_prefix: 'touchsphere/clip', format: 'mp4', codec: 'h264' } },
    '18': { class_type: 'ImageFromBatch', inputs: { image: ['15', 0], batch_index: 0, length: 1 } },
    '19': { class_type: 'SaveImage', inputs: { images: ['18', 0], filename_prefix: 'touchsphere/clip-poster' } },
  }
}

const H3_GUIDE =
  'This animates a picture WITH SOUND: MiniMax H3 reads the first frame and a structured prompt in ' +
  'English. Write it in four short parts, each on its own line: a look line ("2D anime look, clean ' +
  'cel shading, keep the character and art style exactly as in the first frame"), then "Scene:" with ' +
  'the motion as concrete actions in order, then "Camera:" (static, slow push-in, pan), then ' +
  '"Audio:" naming the sounds. Name something clearly audible, a voice, music or a loud effect, and ' +
  'say it is close and present: ambience alone (wind, distant traffic) comes out nearly silent. ' +
  'Dialogue works and lip-syncs: give the exact line in double quotes and its language, e.g. she ' +
  'says softly in English: "Want to stay a little longer?". ' +
  'Bigger moves and camera moves work. Do not describe what the picture already shows. End with ' +
  '"No text, subtitles, logos or watermarks."'

type H3Variant = 'base' | 'turbo' | 'fast' | 'dasiwa' | 'eros'

const H3_UNET: Record<H3Variant, string> = {
  base:   'minimax_h3_fl2va_pruned_int8_convrot.safetensors',
  turbo:  'minimax_h3_fl2va_pruned_int8_convrot.safetensors',
  fast:   'fastvideo_fasth3_8step_v2_pruned_int8_convrot.safetensors',
  dasiwa: 'dasiwa_minimax_h3_ref2va_v5xs_pruned_graviton_turbo_int8_row-wise_convrot_runtime_mixed.safetensors',
  eros:   '10Eros_Max_8stepTurbo_v1.0_hybrid-int8_HQ.safetensors',
}
const H3_TURBO_LORA = 'minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors'

const H3_LABEL: Record<H3Variant, string> = {
  base:   'MiniMax H3 (sound)',
  turbo:  'MiniMax H3 Turbo (sound)',
  fast:   'FastH3 V2 (sound)',
  dasiwa: 'DaSiWa H3 v5 Turbo (sound)',
  eros:   '10Eros-Max v1.0 (sound)',
}

function h3Style(variant: H3Variant) {
  return {
    label: H3_LABEL[variant],
    graph: minimaxH3Graph(variant),
    animates: true,
    // H3's own text-to-video template is this graph with no first frame.
    textVideo: true,
    ignoresQuality: true,
    promptStyle: 'prose' as const,
    promptGuide: H3_GUIDE,
    negative: '',
    // Base and Turbo: Comfy-Org/MiniMax-H3 (the 24 GB build); the turbo LoRA is
    // lightx2v's, mirrored there. FastH3: FastVideo/FastVideo-FastH3-Comfy.
    // DaSiWa: the community merge (Civitai 2877206, the GXS v5 Turbo file, also
    // mirrored byte for byte at brurpo/DaSiWa-MiniMax-H3-Hybrid).
    // 10Eros-Max: TenStrip/10Eros-Max. All of them
    // share H3's encoder and VAEs, and all are under the MiniMax H3 Community
    // License: see minimaxH3Graph.
    needs: [
      `diffusion_models/${H3_UNET[variant]}`,
      'text_encoders/qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors',
      'vae/minimax_h3_video_vae_int8_convrot.safetensors',
      'vae/minimax_h3_audio_vae_fp32.safetensors',
      ...(variant === 'turbo' ? [`loras/${H3_TURBO_LORA}`] : []),
    ],
  }
}

const K6_GUIDE =
  'This makes a clip WITH SOUND with Kandinsky 6.0 Video. Write it in English as one short ' +
  'paragraph: who or what is in the shot, the action as concrete steps in order, the setting and ' +
  'light, the look (for anime: "2D anime, clean cel shading"), and the camera (static, slow push-in, ' +
  'pan). Spoken words go between <S> and <E>, e.g. she says <S>Want to stay a little longer?<E>. ' +
  'Then a last line starting "Audio:" that names what is heard: the voice (female, calm, English), ' +
  'loud close sounds, and the music if any. When it starts from a picture, do not describe what ' +
  'the picture already shows. Clips are at most 5 seconds: one action, not a story.'

type K6Variant = 'pro' | 'lite'

const K6_UNET: Record<K6Variant, string> = {
  pro:  'k6_pro_distill_int8_convrot.safetensors',
  lite: 'k6_lite_distill_int8_convrot.safetensors',
}
const K6_TEXT_ENCODER = 'qwen_2.5_vl_7b_fp8_scaled.safetensors'

function kandinskyStyle(variant: K6Variant) {
  return {
    label: variant === 'pro' ? 'Kandinsky 6 Pro (sound)' : 'Kandinsky 6 Lite (sound)',
    graph: kandinsky6Graph(variant),
    animates: true,
    textVideo: true,
    ignoresQuality: true,
    promptStyle: 'prose' as const,
    promptGuide: K6_GUIDE,
    // Sampled at cfg 1 (PiFlow), so it is encoded and never used; written for
    // anyone who raises cfg on a base checkpoint. Not the card's "cartoon":
    // half of what gets animated here is anime.
    negative: 'Static, worst quality, low quality, deformed, blurry, text, watermark',
    // t8star/Kandinsky-Comfy (the int8 ConvRot transformers, and mirrors of
    // the rest); Comfy-Org/Qwen-Image_ComfyUI (the fp8 Qwen2.5-VL 7B encoder);
    // Comfy-Org/HunyuanVideo_repackaged (CLIP-L, the VAE); MMAudio's v1-44
    // and NVIDIA's BigVGAN for the sound. Kandinsky's own weights are MIT, but
    // the sound decoder is CC BY-NC 4.0 (non-commercial) and the HunyuanVideo
    // VAE is under Tencent's community licence with its territory limits.
    // Needs the T8 node pack (T8mars/Comfyui-Kandinsky-T8) in custom_nodes.
    needs: [
      `diffusion_models/${K6_UNET[variant]}`,
      `text_encoders/${K6_TEXT_ENCODER}`,
      'text_encoders/clip_l.safetensors',
      'vae/hunyuan_video_vae_bf16.safetensors',
      'audio_vae/v1-44.pth',
      'nodes/Kandinsky6Sampler',
    ],
  }
}

/**
 * Kandinsky 6.0 Video (Kandinsky Lab, Pro 29B / Lite 3B, the distilled 5 s
 * checkpoints), picture or text to video WITH SOUND, transcribed from the T8
 * node pack's own "K6 INT8 PiFlow Image to Video+Audio" API workflow (v0.1.4).
 * The picture is scaled to the clip's size, encoded, and handed to the
 * sampler as a clean reference tail, which is removed again before decoding.
 * PiFlow: 10 steps at cfg 1, euler/simple, denoise 1; the audio decoder's
 * scaling factor 0.417 is the distilled models' (0.5302 is the base's).
 * Measured by the pack's author on a 24 GB card with 64 GB of RAM: Pro 745 s
 * from text and 945 s from a picture for 5 s at 864×480, its VRAM held at
 * 18-20 GB by ComfyUI's dynamic offload; Lite 136-163 s.
 *
 * With no picture, `textOnlyClip()` takes the reference branch out and the
 * graph is the pack's Text to Video+Audio workflow exactly.
 */
function kandinsky6Graph(variant: K6Variant): ComfyGraph {
  return {
    '1':  { class_type: 'UNETLoader', inputs: { unet_name: K6_UNET[variant], weight_dtype: 'default' } },
    '2':  { class_type: 'DualCLIPLoader', inputs: { clip_name1: K6_TEXT_ENCODER, clip_name2: 'clip_l.safetensors', type: 'kandinsky5', device: 'default' } },
    '3':  { class_type: 'VAELoader', inputs: { vae_name: 'hunyuan_video_vae_bf16.safetensors' } },
    '4':  { class_type: 'Kandinsky6AudioVAELoader', inputs: {
      tod_vae: 'v1-44.pth', bigvgan_dir: 'bigvgan_vocoder', mode: '44k', scaling_factor: 0.417, model_variant: 'pretrain / distill',
    } },
    '5':  { class_type: 'Kandinsky6TextEncode', inputs: { clip: ['2', 0], video_caption: '', audio_caption: '' } },
    '6':  { class_type: 'Kandinsky6TextEncode', inputs: { clip: ['2', 0], video_caption: '', audio_caption: '' } },
    '7':  { class_type: 'Kandinsky6EmptyLatent', inputs: { width: 528, height: 784, length: 121, fps: K6_FPS, batch_size: 1 } },
    '8':  { class_type: 'LoadImage', inputs: { image: '' } },
    '9':  { class_type: 'ImageScale', inputs: { image: ['8', 0], upscale_method: 'bilinear', width: 528, height: 784, crop: 'center' } },
    '10': { class_type: 'VAEEncode', inputs: { pixels: ['9', 0], vae: ['3', 0] } },
    '11': { class_type: 'Kandinsky6ImageToVideoAudio', inputs: {
      positive: ['5', 0], negative: ['6', 0], empty_latent: ['7', 0], reference_latent: ['10', 0],
    } },
    '12': { class_type: 'Kandinsky6Sampler', inputs: {
      model: ['1', 0], seed: 0, steps: 10, cfg: 1, sampler_name: 'euler', scheduler: 'simple',
      positive: ['11', 0], negative: ['11', 1], latent_image: ['11', 2], denoise: 1,
    } },
    '13': { class_type: 'Kandinsky6RemoveReferenceLatent', inputs: { joint_latent: ['12', 0] } },
    '14': { class_type: 'VAEDecode', inputs: { samples: ['13', 0], vae: ['3', 0] } },
    '15': { class_type: 'Kandinsky6AudioVAEDecode', inputs: { audio_vae: ['4', 0], joint_latent: ['13', 0] } },
    '16': { class_type: 'CreateVideo', inputs: { images: ['14', 0], fps: K6_FPS, audio: ['15', 0] } },
    '17': { class_type: 'SaveVideo', inputs: { video: ['16', 0], filename_prefix: 'touchsphere/clip', format: 'mp4', codec: 'h264' } },
    '18': { class_type: 'ImageFromBatch', inputs: { image: ['14', 0], batch_index: 0, length: 1 } },
    '19': { class_type: 'SaveImage', inputs: { images: ['18', 0], filename_prefix: 'touchsphere/clip-poster' } },
  }
}

/**
 * A one-pass clip graph with its first frame taken out: text to video. H3's
 * own text-to-video template is its image-to-video node with the frame input
 * left empty; Kandinsky's skips the reference branch and samples straight
 * from the two captions and the empty latent.
 */
export function textOnlyClip(graph: ComfyGraph): ComfyGraph {
  const g: ComfyGraph = structuredClone(graph)
  const ids = (c: string) => Object.keys(g).filter(id => g[id]!.class_type === c)
  for (const id of ids('MiniMaxH3ImageToVideo')) delete g[id]!.inputs['first_frame']
  const i2v = ids('Kandinsky6ImageToVideoAudio')[0]
  if (i2v) {
    const ref = g[i2v]!.inputs
    for (const id of ids('Kandinsky6Sampler')) {
      g[id]!.inputs['positive'] = ref['positive']!
      g[id]!.inputs['negative'] = ref['negative']!
      g[id]!.inputs['latent_image'] = ref['empty_latent']!
    }
    for (const rm of ids('Kandinsky6RemoveReferenceLatent')) {
      const from = g[rm]!.inputs['joint_latent']
      for (const node of Object.values(g)) {
        for (const [k, v] of Object.entries(node.inputs)) {
          if (Array.isArray(v) && v[0] === rm) node.inputs[k] = from!
        }
      }
      delete g[rm]
    }
    delete g[i2v]
    for (const c of ['VAEEncode', 'ImageScale']) for (const id of ids(c)) delete g[id]
  }
  for (const id of ids('LoadImage')) delete g[id]
  return g
}

/**
 * MiniMax H3 FL2VA (MiniMax, 33B, the MiniMax H3 Community License: not to be
 * used, or its clips shown, in the US, EU, UK or South Korea; see the repo's
 * LICENSE), first frame to video WITH SOUND, transcribed from ComfyUI's own
 * `video_minimax_h3_t2v` template with the first frame wired in and the
 * context-window and latent-upscale branches dropped (the template ships both
 * off). Comfy-Org's 24 GB build: the pruned int8 transformer (21 GB), the
 * nvfp4 Qwen3-VL 32B encoder (16 GB) and the int8 video VAE. 20 steps of
 * res_multistep through a BasicGuider (no cfg), as the template runs.
 *
 * The others are the same graph with another transformer and 8 steps:
 *  - `turbo` adds lightx2v's 8-step LoRA to the base transformer.
 *  - `fast` is FastVideo's FastH3 8-Step V2, a DMD2-distilled H3 trained with
 *    Video Sparse Attention. Wired as ComfyUI's own `video_fastvideo_fasth3_i2v`
 *    template: video shift 10 (not 12), the int8 "comfy kitchen" attention,
 *    and VSA keeping 10% of the tiles from 20% of the schedule on. Measured on
 *    loklo_pc (2026-12-27): ~4.7 min for 5 s at 768x1120, the line of a
 *    dialogue prompt exact.
 *  - `dasiwa` is DaSiWa GXS v5 Turbo, a community merge of H3 with a turbo
 *    built in (its card: euler, 4 or 8 steps, shifts 6-12 / 3-5, so the
 *    model's own 12 / 3 stand). Same timing; louder ambience than the rest.
 *  - `eros` is TenStrip's 10Eros-Max v1.0 8-step Turbo, a fine-tune aimed at
 *    ADULT motion and anatomy, so the voice tools never pick it. Its card:
 *    euler/simple, 8 steps, shifts 12 / 3 (the model's own). The `hybrid` file
 *    is the FL2VA-based one, which is the half that starts from a first frame;
 *    its `ref2va` siblings are for reference pictures.
 */
function minimaxH3Graph(variant: H3Variant): ComfyGraph {
  const turbo = variant === 'turbo'
  const fast = variant === 'fast'
  const model: [string, number] = turbo ? ['20', 0] : fast ? ['23', 0] : ['2', 0]
  return {
    '1':  { class_type: 'LoadImage', inputs: { image: '' } },
    '2':  { class_type: 'UNETLoader', inputs: { unet_name: H3_UNET[variant], weight_dtype: 'default' } },
    '3':  { class_type: 'CLIPLoader', inputs: { clip_name: 'qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors', type: 'minimax', device: 'default' } },
    '4':  { class_type: 'VAELoader', inputs: { vae_name: 'minimax_h3_video_vae_int8_convrot.safetensors' } },
    '5':  { class_type: 'VAELoader', inputs: { vae_name: 'minimax_h3_audio_vae_fp32.safetensors' } },
    '6':  { class_type: 'MiniMaxH3ImageToVideo', inputs: {
      clip: ['3', 0], vae: ['4', 0], prompt: '', width: 768, height: 1152, length: 124, first_frame: ['1', 0],
    } },
    '7':  { class_type: 'RandomNoise', inputs: { noise_seed: 0 } },
    '8':  { class_type: 'KSamplerSelect', inputs: { sampler_name: variant === 'dasiwa' || variant === 'eros' ? 'euler' : 'res_multistep' } },
    '9':  { class_type: 'BasicScheduler', inputs: { model, scheduler: 'simple', steps: variant === 'base' ? 20 : 8, denoise: 1 } },
    '10': { class_type: 'BasicGuider', inputs: { model, conditioning: ['6', 0] } },
    '11': { class_type: 'SamplerCustomAdvanced', inputs: { noise: ['7', 0], guider: ['10', 0], sampler: ['8', 0], sigmas: ['9', 0], latent_image: ['6', 1] } },
    '12': { class_type: 'VAEDecode', inputs: { samples: ['11', 0], vae: ['4', 0] } },
    '13': { class_type: 'VAEDecodeAudio', inputs: { samples: ['11', 0], vae: ['5', 0] } },
    '14': { class_type: 'CreateVideo', inputs: { images: ['12', 0], audio: ['13', 0], fps: 24 } },
    '15': { class_type: 'SaveVideo', inputs: { video: ['14', 0], filename_prefix: 'touchsphere/clip', format: 'mp4', codec: 'h264' } },
    '16': { class_type: 'ImageFromBatch', inputs: { image: ['12', 0], batch_index: 0, length: 1 } },
    '17': { class_type: 'SaveImage', inputs: { images: ['16', 0], filename_prefix: 'touchsphere/clip-poster' } },
    ...(turbo ? { '20': { class_type: 'LoraLoaderModelOnly', inputs: {
      model: ['2', 0], lora_name: H3_TURBO_LORA, strength_model: 1,
    } } } : {}),
    ...(fast ? {
      '21': { class_type: 'MiniMaxH3SigmaShift', inputs: { model: ['2', 0], shift_video: 10, shift_audio: 3 } },
      '22': { class_type: 'ModelAttentionBackend', inputs: { model: ['21', 0], attention: 'comfy kitchen attention' } },
      '23': { class_type: 'BlockSparseAttention', inputs: {
        model: ['22', 0], selection: 'vsa', 'selection.keep_percent': 10, start_percent: 0.2, end_percent: 1,
        dense_blocks: '', min_tokens: 12288, extra_tokens: 256, sink_conditioning: 'exact_kv_and_rows', verbose: false,
      } },
    } : {}),
  }
}

/**
 * MOSS-Image SFT (OpenMOSS, 5B, Apache 2.0), transcribed from ComfyUI's own
 * `image_moss_image_t2i` template with its prompt-upsampler branch and the
 * optional skip-layer guidance switch dropped (the template ships the switch
 * off). Comfy-Org's repackage: the int8 transformer, the w4a8 Qwen3.5 9B
 * encoder (the smallest, 7.3 GB, which is what lets it load beside the
 * transformer in the GPU box's 16 GB of RAM) and FLUX.2's small VAE. 25 steps
 * at cfg 2.5 with er_sde are the template's numbers (the card's are 50 / 3).
 */
function mossImageGraph(): ComfyGraph {
  return {
    '1': { class_type: 'UNETLoader', inputs: { unet_name: 'moss_image_sft_int8_convrot.safetensors', weight_dtype: 'default' } },
    '2': { class_type: 'CLIPLoader', inputs: { clip_name: 'qwen3.5_9b_w4a8_gptq.safetensors', type: 'moss_image', device: 'default' } },
    '3': { class_type: 'VAELoader', inputs: { vae_name: 'flux2-vae_small.safetensors' } },
    '4': { class_type: 'CLIPTextEncode', inputs: { text: '', clip: ['2', 0] } },
    '5': { class_type: 'CLIPTextEncode', inputs: { text: '', clip: ['2', 0] } },
    '6': { class_type: 'EmptyFlux2LatentImage', inputs: { width: 1024, height: 1024, batch_size: 1 } },
    '7': {
      class_type: 'KSampler',
      inputs: {
        seed: 0, steps: 25, cfg: 2.5, sampler_name: 'er_sde', scheduler: 'simple', denoise: 1,
        model: ['1', 0], positive: ['4', 0], negative: ['5', 0], latent_image: ['6', 0],
      },
    },
    '8': { class_type: 'VAEDecode', inputs: { samples: ['7', 0], vae: ['3', 0] } },
    '9': { class_type: 'SaveImage', inputs: { filename_prefix: 'touchsphere', images: ['8', 0] } },
  }
}

/**
 * Krea 2 Turbo (Krea, 12B, Krea 2 Community License: free under US$1M a year)
 * — the general painter. Transcribed from ComfyUI's own Krea 2 text-to-image
 * template: Comfy-Org's fp8 transformer, Qwen3-VL 4B as the encoder (CLIPLoader
 * type `krea2`) and the Qwen-Image VAE Anima already uses. Distilled: 8 steps
 * at cfg 1, euler/simple, and no negative at all — the sampler's negative is a
 * ConditioningZeroOut of the positive, the FLUX shape, so buildGraph leaves it
 * alone. Measured on lokloComputer (2026-12-11, nine prompts × two seeds against
 * Qwen-Image 2.1): it matched or beat Qwen on every test — a real sword-fight
 * pose, a two-line sign spelled right, a convincing photo — in about 7 s a
 * picture where Qwen took about 53.
 */
function krea2TurboGraph(): ComfyGraph {
  return {
    '1': { class_type: 'UNETLoader', inputs: { unet_name: 'krea2_turbo_fp8_scaled.safetensors', weight_dtype: 'default' } },
    '2': { class_type: 'CLIPLoader', inputs: { clip_name: 'qwen3vl_4b_fp8_scaled.safetensors', type: 'krea2', device: 'default' } },
    '3': { class_type: 'VAELoader', inputs: { vae_name: 'qwen_image_vae.safetensors' } },
    '4': { class_type: 'CLIPTextEncode', inputs: { text: '', clip: ['2', 0] } },
    '5': { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['4', 0] } },
    '6': { class_type: 'EmptyLatentImage', inputs: { width: 1024, height: 1024, batch_size: 1 } },
    '7': {
      class_type: 'KSampler',
      inputs: {
        seed: 0, steps: 8, cfg: 1, sampler_name: 'euler', scheduler: 'simple', denoise: 1,
        model: ['1', 0], positive: ['4', 0], negative: ['5', 0], latent_image: ['6', 0],
      },
    },
    '8': { class_type: 'VAEDecode', inputs: { samples: ['7', 0], vae: ['3', 0] } },
    '9': { class_type: 'SaveImage', inputs: { filename_prefix: 'touchsphere', images: ['8', 0] } },
  }
}

/**
 * Krea 2 Raw (Krea, 12B, Krea 2 Community License): the undistilled base the
 * Turbo was made from. Same encoder and VAE, but real classifier-free guidance,
 * so the negative is a text encode of its own rather than a ZeroOut. Krea's own
 * inference README runs it at 52 steps and cfg 3.5 and says it was trained up
 * to 1k, which is what `sideRange` holds it to. Slower than Turbo by about
 * 13x (52 steps with two passes each against 8 with one) and meant mainly as
 * the base LoRAs are trained on; offered so it can be compared by eye.
 *
 * Its timestep shift depends on the size. ComfyUI loads every Krea 2 at
 * Turbo's fixed mu of 1.15; Krea's own sampler (krea-2 sampling.py) gives Raw
 * a mu drawn linearly in image tokens from 0.5 at 256 px to 1.15 at 1280 px,
 * so a 1024 square wants about 0.91 and a 512 square about 0.58. The
 * ModelSamplingFlux patch below is that same line: ComfyUI's node runs it
 * through 256 and 4096 tokens (256 px and 1024 px at 16 px a token), and
 * Krea's line passes 0.5 and 0.90625 there. buildGraph gives it the job's size.
 */
export const KREA2_RAW_SHIFT = { base: 0.5, max: 0.90625 }
function krea2RawGraph(): ComfyGraph {
  return {
    '1': { class_type: 'UNETLoader', inputs: { unet_name: 'krea2_raw_fp8_scaled.safetensors', weight_dtype: 'default' } },
    '2': { class_type: 'CLIPLoader', inputs: { clip_name: 'qwen3vl_4b_fp8_scaled.safetensors', type: 'krea2', device: 'default' } },
    '3': { class_type: 'VAELoader', inputs: { vae_name: 'qwen_image_vae.safetensors' } },
    '4': { class_type: 'CLIPTextEncode', inputs: { text: '', clip: ['2', 0] } },
    '5': { class_type: 'CLIPTextEncode', inputs: { text: '', clip: ['2', 0] } },
    '6': { class_type: 'EmptyLatentImage', inputs: { width: 1024, height: 1024, batch_size: 1 } },
    '10': {
      class_type: 'ModelSamplingFlux',
      inputs: { model: ['1', 0], max_shift: KREA2_RAW_SHIFT.max, base_shift: KREA2_RAW_SHIFT.base, width: 1024, height: 1024 },
    },
    '7': {
      class_type: 'KSampler',
      inputs: {
        seed: 0, steps: 52, cfg: 3.5, sampler_name: 'euler', scheduler: 'simple', denoise: 1,
        model: ['10', 0], positive: ['4', 0], negative: ['5', 0], latent_image: ['6', 0],
      },
    },
    '8': { class_type: 'VAEDecode', inputs: { samples: ['7', 0], vae: ['3', 0] } },
    '9': { class_type: 'SaveImage', inputs: { filename_prefix: 'touchsphere', images: ['8', 0] } },
  }
}

/**
 * AniMos v2a (ZoeJoe, 2026-12-05, kefallrain/AniMos-v2): a full-parameter
 * anime fine-tune of MOSS-Image Base, int8 with its attention kept in bf16. The
 * MOSS encoder and VAE, so a box with MOSS installed needs one more file. Its
 * card's settings rather than the MOSS template's: AuraFlow shift 5, skip-layer
 * guidance on single layer 22 for the whole schedule, 50 steps at cfg 3 with
 * euler/simple, and "nsfw" as the negative. Measured on lokloComputer
 * (2026-12-11, against MOSS-Image, WAI v16 and Anima on the same seeds): the
 * closest likeness of any model on the named-character prompts, text spelled
 * perfectly, at about MOSS's speed (~75 s on the 4090).
 */
function animosV2aGraph(): ComfyGraph {
  return {
    '1': { class_type: 'UNETLoader', inputs: { unet_name: 'animos_v2a_int8_convrot_bf16attn.safetensors', weight_dtype: 'default' } },
    '2': { class_type: 'CLIPLoader', inputs: { clip_name: 'qwen3.5_9b_w4a8_gptq.safetensors', type: 'moss_image', device: 'default' } },
    '3': { class_type: 'VAELoader', inputs: { vae_name: 'flux2-vae_small.safetensors' } },
    '4': { class_type: 'ModelSamplingAuraFlow', inputs: { model: ['1', 0], shift: 5 } },
    '5': {
      class_type: 'SkipLayerGuidanceDiTSimple',
      inputs: { model: ['4', 0], double_layers: '', single_layers: '22', start_percent: 0, end_percent: 1 },
    },
    '6': { class_type: 'CLIPTextEncode', inputs: { text: '', clip: ['2', 0] } },
    '7': { class_type: 'CLIPTextEncode', inputs: { text: '', clip: ['2', 0] } },
    '8': { class_type: 'EmptyFlux2LatentImage', inputs: { width: 1024, height: 1024, batch_size: 1 } },
    '9': {
      class_type: 'KSampler',
      inputs: {
        seed: 0, steps: 50, cfg: 3, sampler_name: 'euler', scheduler: 'simple', denoise: 1,
        model: ['5', 0], positive: ['6', 0], negative: ['7', 0], latent_image: ['8', 0],
      },
    },
    '10': { class_type: 'VAEDecode', inputs: { samples: ['9', 0], vae: ['3', 0] } },
    '11': { class_type: 'SaveImage', inputs: { filename_prefix: 'touchsphere', images: ['10', 0] } },
  }
}

/**
 * Ideogram 4.6 Dev as an EDITOR (Ideogram, 9.3B, released 2026-12-09; weights
 * under ideogram-4-6-non-commercial, free below US$1M revenue; gated on Hugging
 * Face with automatic approval). Needs ComfyUI 0.48 or newer for
 * Ideogram4Scheduler, ReferenceMultiLatent's "keep resolution" and
 * Ideogram46Snapback.
 *
 * From ComfyUI's Ideogram 4.6 edit template, with two deliberate changes:
 *
 *   • SamplerCustom at cfg 1 with a ConditioningZeroOut negative in place of
 *     SamplerCustomAdvanced + BasicGuider + RandomNoise. The same sampling —
 *     cfg 1 never evaluates the negative — but in the one sampler shape every
 *     part of this file already reads (seed, steps through `sigmas`, the
 *     positive/negative links), so nothing else had to learn a guider.
 *   • An ImageScale between the source and everything that reads it, set by
 *     buildGraph to the size editSize() chose (~1 MP at the source's shape, in
 *     sixteens). ReferenceMultiLatent keeps the resolution it is given, and the
 *     snapback pass compares the result against the same scaled picture, so
 *     the two always line up.
 *
 * The scheduler takes the output size too (its shift depends on it), and the
 * "magic prompt" LoRA the template offers is left out: it rewrites short
 * instructions and was seen adding text nobody asked for. Snapback is on, as
 * shipped: it puts back every pixel the edit did not mean to touch, which is
 * what made it change less of the untouched picture than Qwen-Image 2.1 Edit
 * on 9 of 11 edits on lokloComputer (2026-12-11), at 18 s an edit against 61.
 */
function ideogram46EditGraph(): ComfyGraph {
  return {
    '1': { class_type: 'UNETLoader', inputs: { unet_name: 'ideogram_4.6_int8_convrot.safetensors', weight_dtype: 'default' } },
    '2': { class_type: 'CLIPLoader', inputs: { clip_name: 'qwen3vl_8b_int8_convrot.safetensors', type: 'ideogram4', device: 'default' } },
    '3': { class_type: 'VAELoader', inputs: { vae_name: 'flux2-vae.safetensors' } },
    '4': { class_type: 'CLIPTextEncode', inputs: { text: '', clip: ['2', 0] } },
    '5': { class_type: 'LoadImage', inputs: { image: '' } },
    '6': {
      class_type: 'ImageScale',
      inputs: { image: ['5', 0], upscale_method: 'lanczos', width: 1024, height: 1024, crop: 'center' },
    },
    '7': {
      class_type: 'ReferenceMultiLatent',
      inputs: { positive: ['4', 0], vae: ['3', 0], 'images.image0': ['6', 0], resolution: 'keep resolution' },
    },
    '8': { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['7', 0] } },
    '9': { class_type: 'KSamplerSelect', inputs: { sampler_name: 'euler' } },
    '10': {
      class_type: 'Ideogram4Scheduler',
      inputs: { steps: 12, width: 1024, height: 1024, mu: 1.25, std: 2.25, alpha: 0.25 },
    },
    '11': {
      class_type: 'SamplerCustom',
      inputs: {
        model: ['1', 0], add_noise: true, noise_seed: 0, cfg: 1,
        positive: ['7', 0], negative: ['8', 0], sampler: ['9', 0], sigmas: ['10', 0], latent_image: ['7', 2],
      },
    },
    '12': { class_type: 'VAEDecode', inputs: { samples: ['11', 0], vae: ['3', 0] } },
    '13': {
      class_type: 'Ideogram46Snapback',
      inputs: { image: ['12', 0], reference: ['6', 0], change_threshold: 15, blur: 8, feather: 60, shade_match: true },
    },
    '14': { class_type: 'SaveImage', inputs: { filename_prefix: 'touchsphere', images: ['13', 0] } },
  }
}

/**
 * Qwen-Image-Edit 2511 — the second EDITOR, and the one to reach for on anime.
 *
 * Transcribed from ComfyUI's own Qwen image-edit template with the second and
 * third reference images dropped. Same contract as Kontext (`edits: true`):
 * the source goes into this graph's own LoadImage, the prompt is an
 * INSTRUCTION, the sampler runs denoise 1 over the encoded source. Three
 * differences that matter:
 *
 *   • The text encoder is Qwen2.5-VL 7B — a vision-language model that is
 *     shown the picture (`TextEncodeQwenImageEditPlus` takes `image1`) and
 *     writes `prompt`, not `text`, which is why conditioningText() and the
 *     prompt writer accept either key.
 *   • The picture is fitted to one megapixel first (`ImageScaleToTotalPixels`),
 *     keeping its shape, rather than snapped to a fixed list of sizes.
 *   • The weights are the Lightning-fused fp8 file from lightx2v: the 4-step
 *     distillation is baked in, so it runs 4 steps at cfg 1 with
 *     ModelSamplingAuraFlow shift 3, and the quality row has no say.
 *
 * Why it is here at all: Kontext was trained overwhelmingly on photographs and
 * is weak on drawn characters — "add a jacket" over an anime still mangled
 * the pose — while Qwen-Image-Edit's card names anime among the styles it
 * handles and its encoder knows the characters by name. Placed BEFORE Kontext
 * in the table so the planner and the "Edit it with … instead" chip prefer
 * it when both are installed.
 */
function qwenEditGraph(): ComfyGraph {
  return {
    '1': { class_type: 'UNETLoader', inputs: { unet_name: 'qwen_image_edit_2511_fp8_e4m3fn_scaled_lightning_comfyui_4steps_v1.0.safetensors', weight_dtype: 'default' } },
    '2': { class_type: 'CLIPLoader', inputs: { clip_name: 'qwen_2.5_vl_7b_fp8_scaled.safetensors', type: 'qwen_image', device: 'default' } },
    '3': { class_type: 'VAELoader', inputs: { vae_name: 'qwen_image_vae.safetensors' } },
    '4': { class_type: 'LoadImage', inputs: { image: '' } },
    '5': { class_type: 'ImageScaleToTotalPixels', inputs: { image: ['4', 0], upscale_method: 'lanczos', megapixels: 1.0, resolution_steps: 8 } },
    '6': { class_type: 'ModelSamplingAuraFlow', inputs: { model: ['1', 0], shift: 3.0 } },
    '7': { class_type: 'TextEncodeQwenImageEditPlus', inputs: { clip: ['2', 0], prompt: '', vae: ['3', 0], image1: ['5', 0] } },
    '8': { class_type: 'TextEncodeQwenImageEditPlus', inputs: { clip: ['2', 0], prompt: '', vae: ['3', 0], image1: ['5', 0] } },
    '9': { class_type: 'VAEEncode', inputs: { pixels: ['5', 0], vae: ['3', 0] } },
    '10': {
      class_type: 'KSampler',
      inputs: {
        seed: 0, steps: 4, cfg: 1, sampler_name: 'euler', scheduler: 'simple', denoise: 1,
        model: ['6', 0], positive: ['7', 0], negative: ['8', 0], latent_image: ['9', 0],
      },
    },
    '11': { class_type: 'VAEDecode', inputs: { samples: ['10', 0], vae: ['3', 0] } },
    '12': { class_type: 'SaveImage', inputs: { filename_prefix: 'touchsphere', images: ['11', 0] } },
  }
}

/**
 * FLUX 3 Image Klein (Oct 2026, 5.6B, FLUX Kommunity License — free for
 * personal use) — the strongest open model on the arena when it landed, and
 * one model that both draws and edits.
 *
 * Transcribed from ComfyUI's `image_flux3_klein_distilled_t2i` and
 * `image_flux3_klein_distilled_image_edit` templates, subgraphs flattened and
 * the optional Qwen3.5 9B prompt-upsampler branch dropped (the template ships
 * it switched off, and this app's own improver does that job — it would also
 * cost a 9B model's worth of VRAM per render). The distilled, int8 files are
 * the templates' own pick for a 24 GB card; bf16 is for more than that.
 *
 * Both halves share the loaders: the diffusion model, Qwen3-VL 4B as the text
 * encoder (type `flux3`) and the FLUX.2 VAE. Distilled: 16 steps of euler at
 * cfg 1 are the model, so the quality row has no say, and the negative is a
 * zeroed positive as on every FLUX graph — the template's t2i half encodes an
 * empty second prompt instead, which at cfg 1 is the same picture for one more
 * encoder pass.
 */
function flux3KleinLoaders(): ComfyGraph {
  return {
    '1': { class_type: 'UNETLoader', inputs: { unet_name: 'flux3-image-klein-int8-convrot.safetensors', weight_dtype: 'default' } },
    '2': { class_type: 'CLIPLoader', inputs: { clip_name: 'qwen3vl_4b_int8_convrot.safetensors', type: 'flux3', device: 'default' } },
    '3': { class_type: 'VAELoader', inputs: { vae_name: 'flux2-vae.safetensors' } },
    '4': { class_type: 'CLIPTextEncode', inputs: { text: '', clip: ['2', 0] } },
    '5': { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['4', 0] } },
  }
}

/** FLUX 3 Image Klein drawing from nothing. */
function flux3KleinGraph(): ComfyGraph {
  return {
    ...flux3KleinLoaders(),
    '6': { class_type: 'EmptyFlux2LatentImage', inputs: { width: 1024, height: 1024, batch_size: 1 } },
    '7': {
      class_type: 'KSampler',
      inputs: {
        seed: 0, steps: 16, cfg: 1, sampler_name: 'euler', scheduler: 'simple', denoise: 1,
        model: ['1', 0], positive: ['4', 0], negative: ['5', 0], latent_image: ['6', 0],
      },
    },
    '8': { class_type: 'VAEDecode', inputs: { samples: ['7', 0], vae: ['3', 0] } },
    '9': { class_type: 'SaveImage', inputs: { filename_prefix: 'touchsphere', images: ['8', 0] } },
  }
}

/**
 * FLUX 3 Image Klein as an EDITOR. `ReferenceMultiLatent` takes the source
 * (fitted to ~1 MP, `resize`), adds it to BOTH conditionings as the template
 * says to, and hands back an empty latent the source's size for the sampler.
 * Its conditioning ports are `positive`/`negative` rather than `conditioning`,
 * which is why conditioningText() follows a pair by the output slot it came
 * from. The template's prompting note: write the result with the edit folded
 * in, not a bare command.
 */
function flux3KleinEditGraph(): ComfyGraph {
  return {
    ...flux3KleinLoaders(),
    '6': { class_type: 'LoadImage', inputs: { image: '' } },
    '7': {
      class_type: 'ReferenceMultiLatent',
      inputs: {
        positive: ['4', 0], negative: ['5', 0], vae: ['3', 0], 'images.image0': ['6', 0],
        // A DynamicCombo: the option, and its own input under a dotted key.
        resolution: 'resize', 'resolution.megapixels': 1,
      },
    },
    '8': {
      class_type: 'KSampler',
      inputs: {
        seed: 0, steps: 16, cfg: 1, sampler_name: 'euler', scheduler: 'simple', denoise: 1,
        model: ['1', 0], positive: ['7', 0], negative: ['7', 1], latent_image: ['7', 2],
      },
    },
    '9': { class_type: 'VAEDecode', inputs: { samples: ['8', 0], vae: ['3', 0] } },
    '10': { class_type: 'SaveImage', inputs: { filename_prefix: 'touchsphere', images: ['9', 0] } },
  }
}

/**
 * Z-Image Turbo (Tongyi-MAI, 6B, Apache 2.0) — the fast photographic painter.
 *
 * Transcribed from ComfyUI's own `image_z_image_turbo` template with its
 * subgraph flattened. Distilled: 8 steps at cfg 1 with `res_multistep` are the
 * model, not a preference, so the quality row has no say. Its text encoder is
 * Qwen-3 4B loaded as `lumina2` (the same S3-DiT family as Lumina), and like
 * FLUX it has no negative: the sampler's negative is a ConditioningZeroOut of
 * the positive. The VAE is the FLUX autoencoder, so a box with FLUX dev
 * installed already has `ae.safetensors`.
 */
function zImageTurboGraph(): ComfyGraph {
  return {
    '1': { class_type: 'UNETLoader', inputs: { unet_name: 'z_image_turbo_bf16.safetensors', weight_dtype: 'default' } },
    '2': { class_type: 'CLIPLoader', inputs: { clip_name: 'qwen_3_4b.safetensors', type: 'lumina2', device: 'default' } },
    '3': { class_type: 'VAELoader', inputs: { vae_name: 'ae.safetensors' } },
    '4': { class_type: 'ModelSamplingAuraFlow', inputs: { model: ['1', 0], shift: 3 } },
    '5': { class_type: 'CLIPTextEncode', inputs: { text: '', clip: ['2', 0] } },
    '6': { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['5', 0] } },
    '7': { class_type: 'EmptySD3LatentImage', inputs: { width: 1024, height: 1024, batch_size: 1 } },
    '8': {
      class_type: 'KSampler',
      inputs: {
        seed: 0, steps: 8, cfg: 1, sampler_name: 'res_multistep', scheduler: 'simple', denoise: 1,
        model: ['4', 0], positive: ['5', 0], negative: ['6', 0], latent_image: ['7', 0],
      },
    },
    '9': { class_type: 'VAEDecode', inputs: { samples: ['8', 0], vae: ['3', 0] } },
    '10': { class_type: 'SaveImage', inputs: { filename_prefix: 'touchsphere', images: ['9', 0] } },
  }
}

/**
 * Qwen-Image 2.1 (Sept 2026, 7B, Qwen Research License — non-commercial, which
 * is what this kiosk is) — one model that both draws and edits.
 *
 * Transcribed from ComfyUI's own `image_qwen_image_2_1_t2i` and
 * `image_qwen_image_2_1_image_edit` templates, subgraphs flattened and the
 * optional prompt-enhancer branch dropped (the template ships it switched off,
 * and this app's own improver does that job). Both halves share three loaders —
 * the int8 diffusion model, Qwen3-VL 8B as the text encoder and the 2.1 VAE —
 * and one encoder node, `TextEncodeQwenImage21`, which returns the positive,
 * the negative AND (when handed a picture) the source's latent. Positive and
 * negative coming out of the same node is why conditioningText() resolves both
 * to it and buildGraph leaves the negative alone: the card runs cfg 1, where
 * the negative is "unused".
 *
 * Needs a ComfyUI new enough to have `TextEncodeQwenImage21` and
 * `QwenImage21Cache`; an older box fails the render naming the missing node.
 */
function qwenImage21Loaders(): ComfyGraph {
  return {
    '1': { class_type: 'UNETLoader', inputs: { unet_name: 'qwen_image_2.1_int8_convrot.safetensors', weight_dtype: 'default' } },
    '2': { class_type: 'CLIPLoader', inputs: { clip_name: 'qwen3vl_8b_int8_convrot.safetensors', type: 'qwen_image', device: 'default' } },
    '3': { class_type: 'VAELoader', inputs: { vae_name: 'qwen_image_2.1_vae_bf16.safetensors' } },
    '4': { class_type: 'QwenImage21Cache', inputs: { model: ['1', 0], device: 'auto', dtype: 'default' } },
  }
}

/** Qwen-Image 2.1 drawing from nothing. 25 steps is the template's; the card's own pipeline uses 40–50. */
function qwenImage21Graph(): ComfyGraph {
  return {
    ...qwenImage21Loaders(),
    '5': { class_type: 'TextEncodeQwenImage21', inputs: { clip: ['2', 0], prompt: '', negative_prompt: '', resolution: 1024 } },
    '6': { class_type: 'EmptyLatentImage', inputs: { width: 1024, height: 1024, batch_size: 1 } },
    '7': {
      class_type: 'KSampler',
      inputs: {
        seed: 0, steps: 25, cfg: 1, sampler_name: 'euler', scheduler: 'simple', denoise: 1,
        model: ['4', 0], positive: ['5', 0], negative: ['5', 1], latent_image: ['6', 0],
      },
    },
    '8': { class_type: 'VAEDecode', inputs: { samples: ['7', 0], vae: ['3', 0] } },
    '9': { class_type: 'SaveImage', inputs: { filename_prefix: 'touchsphere', images: ['8', 0] } },
  }
}

/**
 * Qwen-Image 2.1 with the FUSAL anime LoRA (MicksHF/Qwen-Image-2.1-Anime-Fusal,
 * the original-Base "v2 Exact R80" file, which replaced R56 upstream). Card: load it on the Base
 * model through "Load LoRA (Model Only)" at 1.0 (0.6 here, see below), 30–40 steps, cfg 1, and prepend
 * "fusal style." to the prompt. The LoRA sits between the loader and the cache
 * node, so the cache holds the patched model. The card recommends its own
 * bf16 "Heretic" Qwen3-VL encoder (16.3 GB) over the stock one, but says the
 * stock one "can still generate images"; 16 GB of WSL RAM cannot hold a 16 GB
 * encoder beside everything else, so the stock int8 encoder is used.
 */
function qwenImage21FusalGraph(): ComfyGraph {
  const g = qwenImage21Graph()
  g['10'] = {
    class_type: 'LoraLoaderModelOnly',
    // 0.6, not the card's 1.0. Measured on the GPU box (same prompt and seed):
    // at 1.0 the picture came back crunchy and over-sharpened with garbled fake
    // text in the corners, on the int8 AND the bf16 base alike; at 0.6 the text
    // is gone and the edges are clean, with the FUSAL look kept.
    inputs: { model: ['1', 0], lora_name: 'fusal-qwen-image-2.1-v2-exact-r80.safetensors', strength_model: 0.6 },
  }
  g['4']!.inputs['model'] = ['10', 0]
  g['7']!.inputs['steps'] = 36
  return g
}

/**
 * Qwen-Image 2.1 as an EDITOR. The source is `image_1` on the encoder, which
 * fits it to `resolution`² pixels at its own shape (1024 is the card's
 * default) and hands back its latent on output 2; the sampler starts from that
 * at denoise 1, exactly as the 2511 editor does from its VAEEncode.
 */
function qwenImage21EditGraph(): ComfyGraph {
  return {
    ...qwenImage21Loaders(),
    '5': { class_type: 'LoadImage', inputs: { image: '' } },
    '6': {
      class_type: 'TextEncodeQwenImage21',
      inputs: { clip: ['2', 0], vae: ['3', 0], 'images.image_1': ['5', 0], prompt: '', negative_prompt: '', resolution: 1024 },
    },
    '7': {
      class_type: 'KSampler',
      inputs: {
        seed: 0, steps: 25, cfg: 1, sampler_name: 'euler', scheduler: 'simple', denoise: 1,
        model: ['4', 0], positive: ['6', 0], negative: ['6', 1], latent_image: ['6', 2],
      },
    },
    '8': { class_type: 'VAEDecode', inputs: { samples: ['7', 0], vae: ['3', 0] } },
    '9': { class_type: 'SaveImage', inputs: { filename_prefix: 'touchsphere', images: ['8', 0] } },
  }
}

/**
 * Anima's published positive prefix and negative, straight off its model card.
 *
 * These were simply absent, which meant every Anima render was being driven
 * with the house English negative ("text, watermark, signature, blurry…") — a
 * prose string aimed at a model trained on Danbooru tags and score tags, so the
 * slot was being spent on words the encoder had little use for.
 *
 * Base and Turbo take the score tags; AESTHETIC DOES NOT, and that is the card
 * being specific rather than us being clever: it is fine-tuned on high quality
 * images with the quality tags stripped from the captions, and its author says
 * to leave score_* out of BOTH the positive and the negative because they
 * "push it too hard into slop territory". Two constants rather than one for
 * exactly that reason.
 */
const ANIMA_PREFIX = { positive: 'masterpiece, best quality, score_7, safe, ', negative: '' }
// `nsfw` is the one addition to the card's verbatim recommended negative, and it
// comes from the same card: the Limitations section says the model "may generate
// undesired content, especially if the prompt is short" and to avoid it "by
// using the appropriate safety tags in the positive AND negative prompts". The
// positive prefix already carries `safe`; this is the other half. Same reasoning
// as `safe` in NoobAI's prefix — on a kiosk the assistant draws on unprompted,
// that tag is doing real work.
const ANIMA_NEGATIVE =
  'nsfw, worst quality, low quality, score_1, score_2, score_3, artist name, blurry, ' +
  'jpeg artifacts, chromatic aberration'

/** The aesthetic fine-tune's pair: same idea, no score tags on either side. */
const ANIMA_AES_PREFIX = { positive: 'masterpiece, best quality, safe, ', negative: '' }
/** Turbo v1.2's card: no quality tags ("unless they improve a specific prompt"); `safe` stays for the kiosk. */
const ANIMA_TURBO12_PREFIX = { positive: 'safe, ', negative: '' }
const ANIMA_AES_NEGATIVE =
  'nsfw, worst quality, low quality, artist name, blurry, jpeg artifacts, chromatic aberration'

/**
 * Anima's prompting guidance, shared by all three variants because all three
 * share the Qwen-3 encoder that decides it. Turbo differs in step count, not in
 * how you talk to it.
 */
const ANIMA_PROMPT_GUIDE =
  'GOAL: a named character must look exactly as in the official series — like a screenshot of it. ' +
  'Everything else in the prompt bends to that.\n' +
  'REGISTER: booru tags and plain English mix freely (the model was trained on both). Tags are ' +
  'lowercase with spaces, not underscores. A sentence, when you write one, is at least two sentences ' +
  'long and Capitalises character and series names.\n' +
  'ORDER, as comma-separated tags: the subject count (1girl, 1boy), then the character, the series, ' +
  'the artist, the meta tag, then appearance, clothes, pose, setting and lighting.\n' +
  'CHARACTER: the Danbooru character tag, which for Japanese names puts the FAMILY NAME FIRST (surname, ' +
  'then given name), immediately followed by the SERIES tag. A character with a single name carries the ' +
  'series in brackets after it, as Danbooru files it. Never the character alone, never a description in ' +
  'place of the tag, never an invented surname, and NEVER a second character the user did not name. IF ' +
  'YOU DO NOT KNOW THE CHARACTER, KEEP THE NAME EXACTLY AS THE USER TYPED IT and never replace it with ' +
  'another character from the same series. The words the user typed always survive.\n' +
  'ARTIST: the creator of the series as an @ tag (@ followed by the given name and the family name, ' +
  'lowercase) is one of the strongest levers the card names. The dashboard adds it for the series it ' +
  'knows, so write one yourself ONLY when you are certain who made the series; an invented artist is ' +
  'removed. No other artist, style of, medium (watercolor, chibi, sketch, pixel art) or era tag unless ' +
  'the user asked for that look.\n' +
  'META: "official style" (drawn the way the source draws it) by default; "anime screencap" when the ' +
  'user wants a frame of the show; "official art" for a key visual.\n' +
  'APPEARANCE: only what you are certain of — hair colour and style, eye colour, signature marks. A ' +
  'wrong colour overrides the character tag and produces a stranger, so when unsure write nothing ' +
  'and let the character and series tags carry the face. Never guess from the series or the name.\n' +
  'CLOTHES: keep the signature outfit unless the scene contradicts it; when it does, name the garment ' +
  'the scene calls for as its own plain tag and nothing more. Do not invent details of clothing.\n' +
  'STYLE CHANGES on a character ("as a cyberpunk"): character, series and creator tags first, the ' +
  'new style after them, so identity wins.\n' +
  'TWO OR MORE CHARACTERS (a crossover above all — the Anima 3.8B card and the community guidebook both ' +
  'say a bare list of names makes the model blend them into one person): FIRST the count tag that matches ' +
  'the people asked for — 2girls, 2boys, or 1boy, 1girl — never 1girl, 1boy or solo for two people. Then ' +
  'each character tag immediately followed by its own series tag. Then, after the tags, ONE SENTENCE PER ' +
  'CHARACTER, left to right, naming them in full with their series ("On the left, Son Goku from Dragon ' +
  'Ball grips the table with both hands."), with what that one wears and does. Never he, she or they when ' +
  'there is more than one person: repeat the name. Each character\'s appearance and clothes go ONLY in that ' +
  'character\'s own sentence, never in the shared tags, so nothing moves from one to the other. Then one ' +
  'sentence for what they do together. No weight on one character above another.\n' +
  'NEVER: quality tags (masterpiece, best quality, absurdres — they are added for you), realism or ' +
  'photo tags (this is an illustration model and its card says so), text longer than one word.\n' +
  'IF A PICTURE MISSED: raise the weight on the character tag with the (tag:1.4) syntax, on the ' +
  'character the USER named and no other — this model wants higher weights than SDXL. Never add a ' +
  'second character the user did not ask for.'

/**
 * The series a prompt names \u2192 the artist tag Anima should carry for it.
 *
 * Danbooru artist tags for the people who drew the source material, keyed by
 * the series tag the prompt already contains. The guide asks the improver to
 * write these itself, and the local 8B model does not do it reliably — a
 * measured run produced "1girl, hinata hyuga, naruto, ..." with the rule in
 * front of it — so applyAnimaFidelity() puts the creator in when the model
 * forgot, for the series it knows. Only the source's own creator ever goes in
 * (a studio for an anime-original), and never when the prompt already carries
 * any @ tag, because an artist the user chose beats one this table would add.
 */
const ANIMA_CREATORS: Array<[RegExp, string]> = [
  [/\bnaruto\b/i,                         '@masashi kishimoto'],
  [/\bboruto\b/i,                         '@masashi kishimoto'],
  [/\b(kimetsu no yaiba|demon slayer)\b/i, '@koyoharu gotouge'],
  [/\bchainsaw man\b/i,                   '@tatsuki fujimoto'],
  [/\bone piece\b/i,                      '@eiichiro oda'],
  [/\bdragon ?ball\b/i,                   '@akira toriyama'],
  [/\bbleach\b/i,                         '@kubo tite'],
  [/\b(neon genesis )?evangelion\b/i,     '@sadamoto yoshiyuki'],
  [/\bjujutsu kaisen\b/i,                 '@akutami gege'],
  [/\b(boku no hero academia|my hero academia)\b/i, '@horikoshi kouhei'],
  [/\b(shingeki no kyojin|attack on titan)\b/i, '@isayama hajime'],
  [/\bspy x family\b/i,                   '@endou tatsuya'],
  [/\bfullmetal alchemist\b/i,            '@arakawa hiromu'],
  [/\bhunter x hunter\b/i,                '@togashi yoshihiro'],
  [/\bsailor moon\b/i,                    '@takeuchi naoko'],
  [/\bfairy tail\b/i,                     '@mashima hiro'],
  [/\bsword art online\b/i,               '@abec'],
  [/\bre:?zero\b/i,                       '@ootsuka shinichirou'],
  [/\bkonosuba\b/i,                       '@mishima kurone'],
  [/\boshi no ko\b/i,                     '@yokoyari mengo'],
  [/\bfrieren\b/i,                        '@abe tsukasa'],
  [/\bsolo leveling\b/i,                  '@jang sung-rak'],
  [/\bvocaloid\b/i,                       '@kei (keigarou)'],
  [/\bgenshin impact\b/i,                 '@mihoyo'],
  [/\bhonkai\b/i,                         '@mihoyo'],
  [/\bblue archive\b/i,                   '@nexon'],
  [/\bviolet evergarden\b/i,              '@kyoto animation'],
  [/\bk-on!?\b/i,                         '@kyoto animation'],
  [/\bmadoka magica\b/i,                  '@aoki ume'],
  [/\bsteins;?gate\b/i,                   '@huke'],
]

/**
 * A named character must look as in its series: if the prompt names a series
 * this file knows and carries no artist tag, the source's creator goes in
 * right after the series tag, in the card's own tag order. Idempotent, and a
 * no-op for prompts with no known series or with an @ tag already in them.
 */
/**
 * Names people type that are not the Danbooru tag. Small and deliberately
 * so: only cases where the romanisation itself differs, because a table of
 * every character is a job for the model, not this file. "Launch" is the
 * English dub's spelling of a character Danbooru files as "lunch".
 */
const CHARACTER_ALIASES: Array<[RegExp, string]> = [
  [/\blaunch\b(?=[\s\S]*\bdragon ?ball\b)/i, 'lunch (dragon ball)'],
  [/\b(?:gogetsu )?power\b(?=[\s\S]*\bchainsaw man\b)/i, 'power (chainsaw man)'],
  [/\bnami\b(?=[\s\S]*\bone piece\b)/i, 'nami (one piece)'],
  [/\battack on titan\b/i, 'shingeki no kyojin'],
  [/\bkrillin\b/i, 'kuririn'],
  [/\bbulma\b/i, 'bulma'],
  [/\b(?:roronoa\s+)?zoro(?:\s+roronoa)?\b(?=[\s\S]*\bone piece\b)/i, 'roronoa zoro'],
  [/\b(?:monkey\s+d\.?\s+)?luffy(?:\s+monkey\s+d\.?)?\b(?=[\s\S]*\bone piece\b)/i, 'monkey d. luffy'],
  // Characters a small local model keeps getting wrong in fight prompts: the
  // Western name order, a dropped surname, or a garbled romanisation
  // ("roro nozoro"). Danbooru files Japanese names family-name first, with
  // long vowels written out (gojou, ryoumen, tanjirou).
  [/\b(?:roro ?nozoro|roro rojin|zoro rojin|roronoa(?:\s+zoro)?)\b/i, 'roronoa zoro'],
  [/\b(?:dracule\s+)?mihawk(?:\s+dracule)?\b(?=[\s\S]*\bone piece\b)/i, 'dracule mihawk'],
  [/\b(?:son\s+)?gok(?:u|ū|uu)(?:\s+son)?\b(?=[\s\S]*\bdragon ?ball\b)/i, 'son goku'],
  [/\b(?:satoru\s+)?goj(?:o|ou|ō)(?:\s+satoru)?\b(?=[\s\S]*\bjujutsu kaisen\b)/i, 'gojou satoru'],
  [/\b(?:ryou?men\s+)?sukuna(?:\s+ryou?men)?\b(?=[\s\S]*\bjujutsu kaisen\b)/i, 'ryoumen sukuna'],
  [/\b(?:yuu?ji\s+)?itadori(?:\s+yuu?ji)?\b(?=[\s\S]*\bjujutsu kaisen\b)/i, 'itadori yuuji'],
  [/\blevi(?: ackerman)?\b(?=[\s\S]*\b(?:attack on titan|shingeki no kyojin)\b)/i, 'levi (shingeki no kyojin)'],
  [/\b(?:ackerman\s+)?mikasa(?:\s+ackerman)?\b(?=[\s\S]*\b(?:attack on titan|shingeki no kyojin)\b)/i, 'mikasa ackerman'],
  [/\beren(?: jaeger| yeager)?\b(?=[\s\S]*\b(?:attack on titan|shingeki no kyojin)\b)/i, 'eren yeager'],
  [/\b(?:uzumaki\s+naruto|naruto\s+uzumaki)\b/i, 'uzumaki naruto'],
  [/\b(?:haruno\s+sakura|sakura\s+haruno)\b/i, 'haruno sakura'],
  [/\b(?:uchiha\s+)?sasuke(?:\s+uchiha)?\b/i, 'uchiha sasuke'],
  [/\b(?:uchiha\s+)?itachi(?:\s+uchiha)?\b/i, 'uchiha itachi'],
  [/\b(?:hatake\s+)?kakashi(?:\s+hatake)?\b/i, 'hatake kakashi'],
  [/\b(?:kamado\s+)?tanjirou?(?:\s+kamado)?\b/i, 'kamado tanjirou'],
  [/\b(?:kamado\s+)?nezuko(?:\s+kamado)?\b/i, 'kamado nezuko'],
]

export function applyAnimaFidelity(prompt: string, original = ''): { prompt: string; added: string } {
  const f = fidelitySettings()
  let out = prompt
  const added: string[] = []
  // An @ tag the user did not type is an invented one, whoever wrote it.
  if (original) {
    const artistTag = /@[a-z0-9_.'-]+(?: [a-z0-9_.'-]+){0,3}/gi
    const own = new Set((original.match(artistTag) ?? []).map(a => a.trim().toLowerCase()))
    out = out.replace(artistTag, a => (own.has(a.trim().toLowerCase()) ? a : ' '))
      .replace(/\s{2,}/g, ' ').replace(/\s+,/g, ',').replace(/,\s*,/g, ',').trim()
  }
  for (const [alias, tag] of CHARACTER_ALIASES) {
    // Every spelling becomes the tag, in either name order, so "satoru gojo"
    // cannot come out as "satoru gojou satoru" and "monkey d luffy" as
    // "monkey d monkey d. luffy". Counted as added only when it was not there.
    // A bracketed tag ("lunch (dragon ball)", "power (chainsaw man)") stands for
    // an ordinary word, so only its first use is swapped, and only when the
    // tag is not already there — "launch an attack" must stay a launch.
    const had = out.toLowerCase().includes(tag)
    if (tag.includes('(')) {
      if (!had && alias.test(out)) { out = out.replace(alias, tag); added.push(tag) }
      continue
    }
    // Once the series is named anywhere, every mention counts — the
    // lookahead only says "this is the one from that series", and a later
    // sentence about the same person comes after the series tag, not before.
    if (!alias.test(out)) continue
    const all = new RegExp(alias.source.replace(/\(\?=\[\\s\\S\]\*[^]*\)$/, ''), alias.flags.includes('g') ? alias.flags : alias.flags + 'g')
    out = out.replace(all, tag)
    if (!had) added.push(tag)
  }
  // "lunch (dragon ball) (dragon ball)": the model had already written the
  // bracketed series after the dub name the alias replaced.
  out = out.replace(/(\([^)]+\))\s*\1/g, '$1')
  // The model glues the series straight onto a character ("gojou satoru
  // jujutsu kaisen"), which the encoder reads as one unknown name.
  out = out.replace(
    /\b(gojou satoru|ryoumen sukuna|itadori yuuji|roronoa zoro|dracule mihawk|monkey d\. luffy|son goku|uzumaki naruto|haruno sakura)\s+(jujutsu kaisen|one piece|dragon ?ball|naruto)\b/gi,
    '$1, $2')
  if (f.creator && !/(^|[,\s])@/.test(out)) {
    for (const [series, creator] of ANIMA_CREATORS) {
      const m = series.exec(out)
      if (!m) continue
      // Insert after the tag the series name sits in — up to the next comma.
      const tagEnd = out.indexOf(',', m.index)
      const at = tagEnd === -1 ? out.length : tagEnd
      if (out.toLowerCase().includes(creator)) continue
      out = `${out.slice(0, at)}, ${creator}${out.slice(at)}`
      added.push(creator)
      // A crossover gets each series' own creator after that series' tag,
      // so neither character is drawn in the other one's hand.
    }
  }
  // The user's own extra tags for named characters, when the prompt names one
  // this file knows — and never twice.
  if (f.extra.trim() && ANIMA_CREATORS.some(([series]) => series.test(out))) {
    const have = new Set(out.toLowerCase().split(',').map(t => t.trim()))
    const fresh = f.extra.split(',').map(t => t.trim()).filter(t => t && !have.has(t.toLowerCase()))
    if (fresh.length > 0) { out = joinPrompt(out, fresh.join(', ')); added.push(...fresh) }
  }
  return { prompt: out, added: added.join(', ') }
}

/**
 * The user's say over what is added for a named character on an Anima style:
 * the creator's @ tag, the meta tag, and any tags of their own. Settings →
 * Drawing → "Characters look like the series". Read per call, like the
 * safety switch, so a change reaches the next picture.
 */
export interface FidelitySettings {
  /** Put the series' creator in as an @artist tag when the prompt names a known series. */
  creator: boolean
  /** The meta tag appended to every Anima prompt: 'official style' | 'anime screencap' | 'official art' | ''. */
  meta: string
  /** Tags of the user's own, added when a prompt names a known series. */
  extra: string
  /** Two or more people: draw a landscape picture of at least one megapixel. */
  groupWide: boolean
  /** Two or more people: each one also gets their own prompt over their part of the picture. */
  groupRegions: boolean
}
export const DEFAULT_FIDELITY: FidelitySettings = { creator: true, meta: 'official style', extra: '', groupWide: true, groupRegions: false }
const FIDELITY_META = new Set(['official style', 'anime screencap', 'official art', ''])

function fidelityFile(): string {
  return path.join(process.env['CACHE_DIR'] ?? '/tmp/touchsphere-cache', 'image-fidelity.json')
}

export function fidelitySettings(): FidelitySettings {
  try {
    const raw = JSON.parse(fs.readFileSync(fidelityFile(), 'utf8')) as Partial<FidelitySettings>
    return {
      creator: raw.creator !== false,
      meta: typeof raw.meta === 'string' && FIDELITY_META.has(raw.meta) ? raw.meta : DEFAULT_FIDELITY.meta,
      extra: typeof raw.extra === 'string' ? raw.extra.slice(0, 300) : '',
      groupWide: raw.groupWide !== false,
      groupRegions: raw.groupRegions === true,
    }
  } catch {
    return { ...DEFAULT_FIDELITY }
  }
}

export function setFidelity(patch: Partial<FidelitySettings>): FidelitySettings {
  const next: FidelitySettings = {
    ...fidelitySettings(),
    ...(typeof patch.creator === 'boolean' ? { creator: patch.creator } : {}),
    ...(typeof patch.meta === 'string' && FIDELITY_META.has(patch.meta) ? { meta: patch.meta } : {}),
    ...(typeof patch.extra === 'string' ? { extra: patch.extra.slice(0, 300) } : {}),
    ...(typeof patch.groupWide === 'boolean' ? { groupWide: patch.groupWide } : {}),
    ...(typeof patch.groupRegions === 'boolean' ? { groupRegions: patch.groupRegions } : {}),
  }
  const dir = path.dirname(fidelityFile())
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
  const p = fidelityFile()
  const tmp = `${p}.tmp-${process.pid}`
  try {
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8')
    fs.renameSync(tmp, p)
    console.log(`[image] character fidelity: creator=${next.creator} meta="${next.meta}" extra="${next.extra}" groupWide=${next.groupWide} groupRegions=${next.groupRegions}`)
  } catch (err) {
    try { fs.unlinkSync(tmp) } catch { /* nothing */ }
    console.error('[image] failed to save the fidelity settings:', err)
  }
  return next
}

/**
 * Appended after every Anima prompt (Settings → Drawing can override it per
 * style like any booster). `official style` is Danbooru's tag for artwork
 * drawn the way the original series draws its characters, and it is the one
 * tag that says "make her look like herself" to a model that reads booru tags:
 * the user's standing instruction is that a named character must look exactly
 * as in the official series, and a trailing tag survives an improver that is
 * off, a voice prompt, and a redraw alike. Harmless on a prompt with no
 * character in it.
 */
const ANIMA_OPTIMIZATIONS = 'official style'   // the default; styleOptimizations() reads the user's choice

/** The text encoder and VAE every Anima variant shares. */
const ANIMA_SHARED = [
  'text_encoders/qwen_3_06b_base.safetensors',
  'vae/qwen_image_vae.safetensors',
]
/** What both 3.8B Anima styles need beyond the model file: the 4B encoder and the node pack. */
const ANIMA38_SHARED = [
  ...ANIMA_SHARED,
  'text_encoders/qwen35_4b.safetensors',
  'nodes/Anima38BV2Loader',
]

/**
 * Anima's own inpainting patch — the nearest thing to an "Anima Edit" there is
 * (checked 2026-09-10: circlestone-labs publishes no editor, and no newer
 * diffusion model than the turbo v1.1 of 2026-08-24).
 *
 * A ControlNet-LLLite trained by kohya-ss against Anima-Base v1.0 on "the
 * source with the part blacked out + the mask" (4-channel conditioning) and
 * repackaged for ComfyUI by Comfy-Org, 66 MB, loaded by core ComfyUI's
 * ModelPatchLoader and applied by AnimaLLLiteApply — no node pack. Spliced
 * into a masked edit on every Anima style by buildGraph when run() finds the
 * file on the box; absent, the masked edit works the generic way. It lives in
 * `model_patches/`, NOT in a style's `needs`, because it is an improvement
 * rather than a requirement and a greyed-out Anima over an optional file
 * would be the wrong answer.
 *
 *   https://huggingface.co/Comfy-Org/Anima-LLLite/resolve/main/model_patches/anima-lllite-inpainting-v2.safetensors
 */
const ANIMA_INPAINT_PATCH = 'anima-lllite-inpainting-v2.safetensors'

// ── What the prompt improver is told about each model ────────────────────────
//
// Appended after whichever way of asking is chosen in the Draw panel — never
// written into it — so every way of asking ends on the same per-model page
// (bestPracticesBlock() in image-prompt.ts). Overridable per style in
// Settings → Prompts, like the negative.
//
// One priority runs through all of them, because it is the one the user set:
// a named character must come out looking like they do in their own series.
// Three lessons from this box shape every page, each learned the hard way:
//   • the character's TAG (or full name) plus the SERIES is what reaches the
//     character the model knows; a description instead draws a lookalike;
//   • a wrong colour beats the name — an 8B model "remembering" Sakura's pink
//     hair onto Ino drew a stranger — so appearance only when certain;
//   • no worked example names clothing, because a page with example outfits
//     had the improver dressing unrelated characters in them.
// Sources are each model's own card or prompt book, cited beside each one.

/**
 * The Illustrious family on SDXL (WAI-Illustrious, NoobAI eps and v-pred).
 * Order and escaping are NoobAI's card (`<1girl>, <character>, <series>,
 * <artists>, …`, `arlecchino \(genshin impact\)`); the token budget and the
 * check-the-tag rule are the Illustrious prompting guides'. ComfyUI reads an
 * unescaped `(…)` as a weight and throws the brackets away, which turns a
 * character tag into a different string from the one the model learned.
 */
const ILLUSTRIOUS_IMPROVER_GUIDE =
  'GOAL: a named character must look exactly as they do in their own series. Everything else bends to that.\n' +
  'REGISTER: lowercase Danbooru tags separated by commas, never sentences — this model does not read ' +
  'natural language. Spaces instead of underscores.\n' +
  'ORDER (earlier tags weigh more, and past roughly 60 tags the end is diluted): the count (1girl, 1boy, ' +
  '2girls, solo), then the CHARACTER tag, then its SERIES tag, then an artist tag if any, then appearance, ' +
  'clothing, expression, pose and action, framing and camera, background, lighting.\n' +
  'CHARACTER: the tag exactly as Danbooru files it — Japanese names family name first — followed at once ' +
  'by the series tag. Brackets inside a tag MUST be escaped with backslashes, or they are read as a weight ' +
  'and the tag stops matching: write <name> \\(<series>\\), never <name> (<series>). Never describe a ' +
  'character instead of naming them, never invent a surname, never add a character the user did not name. ' +
  'If you do not know the tag, keep the name exactly as the user typed it.\n' +
  'APPEARANCE: hair, eyes and signature marks only when you are certain; a wrong colour overrides the ' +
  'character tag and draws a stranger, so when unsure write none and let the character and series tags ' +
  'carry the face.\n' +
  'CLOTHES: the signature outfit comes with the character tag. When the scene needs something else, name ' +
  'that garment as one plain tag and invent no details of it.\n' +
  'LOOK OF THE SHOW: add "anime screencap" when the user wants it to look like a frame of the show, ' +
  '"official art" for a key visual. Add the series creator as an artist tag only when you are certain of ' +
  'their Danbooru artist name.\n' +
  'TWO OR MORE CHARACTERS: the count tag (2girls, 1boy 1girl), then each character tag with its series ' +
  'directly after it, then the shared action. Keep per-character appearance tags to a minimum — they bleed ' +
  'between characters.\n' +
  'ACTION AND FIGHTS: as tags — fighting, punching, kicking, sword fight, clash, dodging, dynamic pose, ' +
  'motion lines, motion blur, impact, speed lines, debris, from side, from below, dutch angle — plus who ' +
  'faces whom (facing another, looking at another).\n' +
  'IF A CHARACTER IS LITTLE-KNOWN: weight their tag up a little with (tag:1.2) — never above 1.3 on SDXL, ' +
  'which burns the picture.\n' +
  'NEVER: quality, score, rating or year tags (masterpiece, best quality, newest, safe — added for you), ' +
  'realistic, photorealistic, 3d, or text longer than one word.'

/**
 * NetaYume Lumina. From the Neta Lumina prompt book: tags OR natural language
 * for stable results (mixing is "out of distribution"), the nine-part tag
 * order, spaces for underscores, escaped brackets, Danbooru character names,
 * one or two artists at most.
 */
const NETAYUME_IMPROVER_GUIDE =
  'GOAL: a named character must look exactly as they do in their own series. Everything else bends to that.\n' +
  'REGISTER: lowercase Danbooru tags separated by commas. The model book says to use tags OR sentences, ' +
  'not a mix, for stable results, so stay with tags. Spaces instead of underscores.\n' +
  'ORDER: the count (1girl, 1boy, solo), the CHARACTER tag and its SERIES tag, an artist if any, then ' +
  'appearance, outfit, expression and action, camera view, effects, scene.\n' +
  'CHARACTER: the Danbooru name — Japanese names family name first — immediately followed by the series ' +
  'tag. Brackets inside a tag are escaped with backslashes: <name> \\(<series>\\). Name the character ' +
  'rather than describing them; never invent a surname, never add a character the user did not name, and ' +
  'if you do not know the tag keep the name exactly as typed.\n' +
  'APPEARANCE: only what you are certain of (hair, eyes, signature marks); a wrong colour beats the name ' +
  'and draws a stranger.\n' +
  'CLOTHES: the signature outfit by default; when the scene contradicts it, one plain tag for the garment ' +
  'the scene calls for.\n' +
  'STYLE: at most one or two @artist tags, only when asked for or certain of the series creator. Lumina ' +
  'reacts strongly to its negative, which is handled for you.\n' +
  'TWO OR MORE CHARACTERS: the count tag, then each character tag with its series after it, then what ' +
  'they do to each other.\n' +
  'ACTION AND FIGHTS: fighting, punching, kicking, clash, dynamic pose, motion lines, impact, debris, ' +
  'from side, from below, facing another.\n' +
  'NEVER: an instruction line or <Prompt Start> (added for you), quality tags (best quality is appended ' +
  'for you), realistic or photo tags.'

/**
 * The prose models — read by a Qwen language model rather than CLIP — share
 * the character rules; what differs is how much each knows about characters
 * and which way its look drifts, said in the per-model line in front.
 * Structure from BFL's Klein upsampler and the Qwen-Image cards: subject
 * first, one definite paragraph, positions in the frame, no negative.
 */
const PROSE_CHARACTER_RULES =
  'GOAL: a named character must look exactly as they do in their own series. Everything else bends to that.\n' +
  'FIRST SENTENCE: the medium and the series\' own look, then the character by their full name and their ' +
  'series — "An anime illustration in the official style of <series>: <character> from <series>…". The ' +
  'name together with the series is what reaches the character the model knows; never replace it with a ' +
  'description, never invent a surname, never add a character the user did not name, and if you do not ' +
  'know the character keep the name exactly as typed.\n' +
  'SECOND SENTENCE: the character\'s defining features (hair colour and style, eye colour, signature ' +
  'marks or accessories) — ONLY those you are certain of. A wrong colour overrides the name and draws a ' +
  'stranger; when unsure, write none.\n' +
  'CLOTHES: the signature outfit unless the scene calls for something else; then say plainly what they ' +
  'wear and invent no details of it.\n' +
  'THEN: what they are doing, the setting, the light, the camera and framing. Say where each figure is in ' +
  'the frame (on the left, in the foreground) and how they relate (faces, holds, strikes).\n' +
  'TWO OR MORE CHARACTERS: one sentence per character, each with their name, series and position, then a ' +
  'sentence on what passes between them.\n' +
  'ACTION AND FIGHTS: one frozen instant, said definitely — who strikes, with what, where it lands, how ' +
  'the other reacts — then the motion around it (speed lines, impact flash, debris, dust).\n' +
  'COUNTS AND OUTCOMES: say the exact number of every kind of person and animal; when the user says who is ' +
  'winning, losing or stronger, show it with something visible, not a word like "winning".\n' +
  'NEVER: tag lists, quality words (masterpiece, 8k, best quality), hedging, a closing sentence about ' +
  'mood, or anything about what you do NOT want (there is no negative prompt).'

const FLUX3_KLEIN_IMPROVER_GUIDE =
  'THIS MODEL: FLUX 3 Klein reads one paragraph of plain English with Qwen3-VL 4B; 100 to 300 words, the ' +
  'subject first, every detail definite. It is small, so it knows fewer characters by name than the anime ' +
  'models: the name and series still go first, and the certain defining features matter more here. Say ' +
  '"2D anime illustration, cel shading, clean line art" explicitly for anything from an anime, or it drifts ' +
  'towards a painterly, semi-real look.\n' + PROSE_CHARACTER_RULES

/**
 * Qwen-Image 2.1. Structure from Qwen's own prompt enhancer
 * (Qwen/Qwen-Image-2.1-PE-T2I, system_prompt.txt): an opening sentence naming
 * the medium and the subject, then the frame walked region by region with
 * positional phrases, lighting in its own sentence, exactly one closing
 * sentence, observed rather than instructed, enumerated rather than summed up,
 * no quality boosters. The never-write-"no" rule is the prompt book's (a
 * "no laptop" draws a laptop: at cfg 1 there is no negative to carry it). The
 * character rules are the ones every page here carries.
 */
const QWEN_IMAGE_IMPROVER_GUIDE =
  'THIS MODEL: Qwen-Image 2.1 reads English through Qwen3-VL 8B and was trained on long, observational ' +
  'descriptions of finished pictures; its own prompt enhancer writes one paragraph of about twenty ' +
  'sentences. It draws what the words literally say, in the order they say it, so what the user asked for ' +
  'must be unmistakable in the first two sentences and must never be crowded out by the detail after them.\n' +
  'GOAL: a named character must look exactly as they do in their own series. Everything else bends to that.\n' +
  'OPENING SENTENCE (about twenty words): "The image is a <vertical / wide / square> <style> <medium> of ' +
  '<subject doing the main action>, <setting and palette>." Never leave out the medium (illustration, ' +
  'photograph, painting, 3D render). For a named character the subject is their full name and their series, ' +
  'and the style is the series\' own look: "The image is a vertical anime illustration in the official style ' +
  'of <series> of <character> from <series>, <doing what>, <where>."\n' +
  'THEN WALK THE FRAME: the background, then each figure — placement and pose, head and face, body and ' +
  'clothes, what they hold — then the edges of the frame. Open about a third of the sentences with where the ' +
  'thing is ("On the left of the frame, …", "In the foreground, …"). The lighting gets a sentence of its own.\n' +
  'OBSERVE, DO NOT INSTRUCT: present tense, third person, describing what is in the picture. Never "create", ' +
  '"make sure", "you" or "should".\n' +
  'BE DEFINITE: enumerate rather than summarise ("three paper lanterns", not "some decorations"); give ' +
  'colours a modifier (deep crimson, pale mint); one decided version of every detail, no "or" and no "maybe".\n' +
  'NAMED CHARACTERS: the name together with the series is what reaches the character the model knows; never ' +
  'replace it with a description, never invent a surname, never add a character the user did not name, and ' +
  'if you do not know the character keep the name exactly as typed. Defining features (hair colour and ' +
  'style, eye colour, signature marks) ONLY when you are certain: a wrong colour overrides the name and draws ' +
  'a stranger, so when unsure write none.\n' +
  'CLOTHES: the signature outfit unless the scene calls for something else; then say plainly what they wear ' +
  'and invent no details of it.\n' +
  'TWO OR MORE CHARACTERS: one sentence per character, each with their name, series and place in the frame, ' +
  'then a sentence on what passes between them (faces, holds, strikes).\n' +
  'COUNTS AND OUTCOMES: say the exact number of every kind of person and animal early ("a single woman, ' +
  'alone in the frame", "two cats"), because the model adds figures to a scene that does not count them. When ' +
  'the user says who is winning, losing or stronger, show it with something visible in the first two ' +
  'sentences: the captured pieces piled beside the winner, the loser knocked to one knee.\n' +
  'ACTION AND FIGHTS: one frozen instant, said definitely — who strikes, with what, where it lands, how the ' +
  'other reacts — then the motion around it (speed lines, impact flash, debris, dust).\n' +
  'TEXT IN THE PICTURE: only when the user asked for it, the exact words in straight double quotes, with ' +
  'where they sit, their size, weight and colour; a second line is described as a second line.\n' +
  'CLOSING: exactly one sentence on the overall composition, palette, style and mood, and nothing after it.\n' +
  'NEVER: tag lists or (word:1.2) weights (ignored by this model), quality words (masterpiece, 8k, best ' +
  'quality, highly detailed), an aspect ratio, resolution or pixel count, or a negation — writing "no ' +
  'laptop" draws a laptop. Describe the state you want instead ("a clean, empty desk").'

/**
 * MOSS-Image. From its card and its own prompt-enhancer skill
 * (OpenMOSS/MOSS-Image, skills/moss-image-prompt-enhancer): cohesive prose
 * captions built from subject and action, appearance, setting, camera, medium,
 * lighting, materials, palette and mood; tags allowed in the card's order; no
 * redundant quality tags; visible text verbatim with real line breaks.
 */
const MOSS_IMAGE_IMPROVER_GUIDE =
  'THIS MODEL: MOSS-Image (OpenMOSS, 5B) reads its prompt with Qwen3.5 9B, a language model, and was ' +
  'trained mostly on English captions written short, medium and detailed. Its own prompt enhancer writes one ' +
  'cohesive prose caption, so write one detailed paragraph of plain English sentences that covers, in this ' +
  'order: the subject and what they are doing, their appearance, the setting, the camera and framing, the ' +
  'medium and style, the lighting, materials, palette and mood. It also understands booru tags: keep any tags ' +
  'the user typed, near the front, in the order count, character, series, artist, then the rest. It follows ' +
  'literal words, so say each thing once and definitely, with no "or" and no "maybe", and never write a ' +
  'negation ("no hat" draws a hat) — describe what is there instead. Text that should appear in the picture ' +
  'goes in double quotes exactly as it should read, with its role (title, sign, caption); put each line of it ' +
  'on its own line.\n' + PROSE_CHARACTER_RULES

const KREA2_IMPROVER_GUIDE =
  'THIS MODEL: Krea 2 Turbo (Krea, 12B) reads its prompt with Qwen3-VL 4B, a language model, and was built ' +
  'against the glossy "AI look": it rewards concrete description over quality words. Write one paragraph of ' +
  'plain English sentences, never tags, in this order: the medium and look first ("a 2D anime illustration ' +
  'with cel shading", "a 35mm film photograph"), then the subject and exactly what they are doing, their ' +
  'appearance, the setting, the camera (angle, distance, lens) and the light, naming textures and materials. ' +
  'It leans photographic, so a drawn picture must say it is drawn, and say so first. Leave out "masterpiece", ' +
  '"best quality", "8k" and the like. There is no negative prompt and "no X" draws X, so only describe what ' +
  'is there. Text that should appear in the picture goes in double quotes exactly as it should read, with ' +
  'its role (sign, title).\n' + PROSE_CHARACTER_RULES

/**
 * The prose rules for a model that DOES sample a negative (Krea 2 Raw at
 * cfg 3.5, AniMos and MOSS at cfg 3): the same rules, minus the claim that
 * there is none. Writing a negation in the positive is still wrong — "no hat"
 * draws a hat — but the reason is the encoder, and the negative is the
 * dashboard's to fill.
 */
const PROSE_CHARACTER_RULES_WITH_NEGATIVE = PROSE_CHARACTER_RULES.replace(
  'or anything about what you do NOT want (there is no negative prompt).',
  'or anything about what you do NOT want — "no hat" draws a hat; the negative prompt is filled in for you.',
)

/**
 * Krea 2 Raw: Turbo's page, with the two things that differ said plainly —
 * it samples a real negative at cfg 3.5, and it was trained up to 1k.
 */
const KREA2_RAW_IMPROVER_GUIDE =
  'THIS MODEL: Krea 2 Raw (Krea, 12B), the undistilled base Krea 2 Turbo was made from. It reads its prompt ' +
  'with Qwen3-VL 4B, a language model, and rewards concrete description over quality words; Krea\'s own docs ' +
  'say long, detailed prompts give the best results. Write one paragraph of plain English sentences, never ' +
  'tags, in this order: the medium and look first ("a 2D anime illustration with cel shading", "a 35mm film ' +
  'photograph"), then the subject and exactly what they are doing, their appearance, the setting, the camera ' +
  '(angle, distance, lens) and the light, naming textures and materials. It leans photographic, so a drawn ' +
  'picture must say it is drawn, and say so first. Leave out "masterpiece", "best quality", "8k" and the ' +
  'like, and never write "no X" in the prompt — it draws X; the negative prompt is filled in for you. Text ' +
  'that should appear in the picture goes in double quotes exactly as it should read, with its role.\n' +
  PROSE_CHARACTER_RULES_WITH_NEGATIVE

/**
 * AniMos v2a (kefallrain/AniMos-v2): a full anime fine-tune of MOSS-Image,
 * reading through MOSS's own Qwen3.5 9B encoder, so MOSS's prompt book still
 * says how it reads. What the card adds: it was trained on anime pictures
 * progressively at 512, 768 and 1024, it works from a bare prompt ("1girl")
 * as well as a long description, and its negative is empty or "nsfw". So the
 * page asks for a medium-length paragraph rather than MOSS's long caption, and
 * names Danbooru-style character names as understood.
 */
const ANIMOS_IMPROVER_GUIDE =
  'THIS MODEL: AniMos v2a, an anime fine-tune of MOSS-Image (5B). It reads its prompt with Qwen3.5 9B, a ' +
  'language model, and was trained on anime art, so it already draws in an anime style: do not spend words ' +
  'on "anime style", quality or resolution. It works from a short prompt as well as a long one; write one ' +
  'clear paragraph of plain English sentences of moderate length rather than a long caption, in this order: ' +
  'the character and what they are doing, their outfit, the setting, the camera and framing, the light. ' +
  'Booru tags are understood too: keep any tags the user typed, near the front, in the order count, ' +
  'character, series, then the rest. Say each thing once and definitely, with no "or" and no "maybe", and ' +
  'never write a negation ("no hat" draws a hat). It follows lighting and effect words strongly, so ask for ' +
  'glows, auras, rim light or deep shadows only when the user did; otherwise plain, even light. Text that ' +
  'should appear in the picture goes in double quotes exactly as it should read.\n' + PROSE_CHARACTER_RULES_WITH_NEGATIVE

const FUSAL_IMPROVER_GUIDE =
  'THIS MODEL: Qwen-Image 2.1 with the FUSAL anime style LoRA. It was trained on prompts written in labelled ' +
  'sections, and it follows them best. Write the prompt in exactly this shape: the first line ' +
  '"[TASK: TEXT_TO_IMAGE]", then a blank line, then one section per line with a blank line between them, each ' +
  'starting with its label in square brackets: [Subject], [Appearance], [Pose], [Expression], [Composition], ' +
  '[Environment], [Lighting], [Style]. Omit a section that has nothing to say. Each section is plain English ' +
  'sentences, never tags. Do not write "fusal style." yourself, it is added for you.\n' +
  'CHARACTERS: in [Subject] name each character by full name and series ("Sakura Haruno from Naruto, sitting on ' +
  'a bench"). In [Appearance] give only the features you are certain of: hair colour and style, eye colour, ' +
  'the outfit the scene calls for. A wrong colour draws a stranger, so leave out anything you are unsure of. In ' +
  '[Style] name the series\' own look ("anime illustration in the official style of Naruto, cel shading"). For ' +
  'two or more characters, say in [Subject] how many there are and give each their own sentence in ' +
  '[Appearance] and [Pose], so their features do not mix. Any words that should appear in the picture go in ' +
  'double quotes.'

const Z_IMAGE_IMPROVER_GUIDE =
  'THIS MODEL: Z-Image Turbo reads a short, concrete English paragraph through Qwen-3 4B and leans hard ' +
  'towards photographs. For any character from an anime or game, open with "2D anime illustration in the ' +
  'style of <series>, cel shading, flat colours" or it will draw a cosplayer; it knows fewer characters by ' +
  'name than the anime models, so the certain defining features carry more of the likeness. Keep it to ' +
  'about 80 to 150 words.\n' + PROSE_CHARACTER_RULES

/** For a style with no page of its own — a workflow dropped on the volume. */
const GENERIC_IMPROVER_GUIDES: Record<'tags' | 'prose' | 'mixed', string> = {
  tags:  ILLUSTRIOUS_IMPROVER_GUIDE,
  prose: PROSE_CHARACTER_RULES,
  mixed: ANIMA_PROMPT_GUIDE,
}

/**
 * Styles that are a whole graph rather than a checkpoint name.
 *
 * Keyed by the id used on the wire as `wf:<id>`. A user-supplied API-format
 * graph at $CACHE_DIR/workflows/<name>.json joins this list at runtime, so
 * "bring your own workflow" and "pick Anima" are the same mechanism.
 */
const BUILTIN_WORKFLOWS: Record<string, {
  label: string
  graph: ComfyGraph
  needs: string[]
  /** Substrings that identify this style's turbo LoRA among the installed ones. */
  turboHints?: string[]
  /**
   * Text glued in front of the job's prompt and negative before they reach the
   * text encoders. For an instruction-tuned model (Lumina) this is not
   * decoration — it is the format the model was trained to be addressed in;
   * for a booru model it carries the quality tags that model expects.
   */
  prefixes?: { positive: string; negative: string }
  /**
   * The negative this style wants when the caller didn't supply one, replacing
   * DEFAULT_NEGATIVE. A booru model wants booru terms ("worst quality, lowres")
   * — feeding it the house English prose wastes the slot.
   */
  negative?: string
  /**
   * A checkpoint filename this style REPLACES in the picker.
   *
   * An all-in-one checkpoint shows up twice otherwise: once as the raw file
   * ComfyUI reports, and once as this style. The raw entry renders through the
   * default SDXL graph with none of the settings below, so it is the same model
   * quietly set up to disappoint — hiding it is the point.
   */
  supersedes?: string
  /**
   * How the ASSISTANT should write prompts for this style. 'tags' means booru
   * tags with the character tag itself (`hatsune_miku, vocaloid`); 'prose'
   * means an English description. Getting this wrong is what makes a
   * tag-trained model refuse to draw a character it demonstrably knows.
   */
  /**
   * `mixed` is Anima: trained on Danbooru tags, natural-language captions AND
   * mixtures, read by a Qwen-3 language model — so a named character wants its
   * booru tag with the series beside it, and everything else may be a sentence.
   */
  promptStyle?: 'tags' | 'prose' | 'mixed'
  /**
   * How THIS model asks to be prompted, in the words its own card uses.
   *
   * `promptStyle` above is the one-bit version, and one bit is all the system
   * prompt needs to stop the assistant writing sentences at a booru model. This
   * is the long version, and it exists because the prompt improver is a model
   * being asked to write a good prompt for a model — a job it cannot do from
   * "tags" or "prose" alone. It wants to know that FLUX rewards a paragraph and
   * has no negative, that NoobAI wants the character tag AND its series, that
   * Anima reads Qwen-3 prose. Taken from each model's published guidance rather
   * than invented, exactly like the sampler settings beside it.
   *
   * Falls back to a generic line per promptStyle, so a style that says nothing
   * still improves sensibly and a workflow dropped on the volume needs no entry.
   */
  promptGuide?: string
  /**
   * The page of best practices the prompt improver is told for this model,
   * appended after the chosen way of asking. Longer and more insistent than
   * `promptGuide` because it is the one place every way of asking is
   * guaranteed to reach. Absent → the generic page for its promptStyle.
   */
  improverGuide?: string
  /**
   * Booster text APPENDED to the positive prompt, after whatever the user or
   * the improver wrote.
   *
   * The sibling of `prefixes`, and separate from it because position is not a
   * preference here — it is published. NoobAI's card calls its quality ladder a
   * "Prompt Prefix" and Anima's calls its own a "recommended positive prefix",
   * so for those models the ladder stays in `prefixes` where the card puts it
   * and this field is empty; SDXL-family attention weights the front of a
   * prompt most heavily, so quietly relocating a documented prefix to the end
   * would weaken it while looking like a tidy-up.
   *
   * What this field is for is everything a model wants at the END, and for
   * whatever the user decides they always want on every picture — it is
   * overridable per style in Settings → Drawing, which is the real point of it.
   */
  optimizations?: string
  /**
   * True for a style whose step count is a property of the MODEL rather than a
   * quality dial — a distilled one, trained to land in ~10 steps and gaining
   * nothing from 44. The draft/standard/high preset is skipped for these and
   * the graph's own number is used, which is what stops "High" reading as four
   * times the wait for an identical picture. The Draw panel greys the Quality
   * row and says so, the same way it already does when Advanced's Steps
   * overrides it — a preset that isn't in effect must never look like it is.
   */
  ignoresQuality?: boolean
  /**
   * What the Best quality preset (the default) draws this model with, from its
   * own card: `steps` is the top of its published range (only for a style the
   * preset steers; a distilled one keeps its graph's count), `pixels` the
   * megapixels of the canvas it draws its finest at, used when Advanced leaves
   * the size on Auto. Either absent = the graph's steps / the orientation's
   * fixed size. Researched 2026-12-25; the sources are beside each entry.
   */
  best?: { steps?: number; pixels?: number }
  /**
   * True for a style that EDITS a picture rather than drawing one: it has a
   * LoadImage of its own that the source goes into, wants the prompt as an
   * instruction ("make it night"), and has no strength to choose because it
   * decides what to keep from the words rather than from how much noise was
   * added. Such a style cannot draw from nothing — startImage() refuses a job
   * with no source, and the Draw panel says so instead of offering "Draw it".
   */
  edits?: boolean
  /**
   * True for a style that UPSCALES a picture — no prompt, no sampler, no
   * strength: the source goes in, a sharper picture four times the size comes
   * out. Everything the engine normally patches by node class (prompt, steps,
   * seed, size) has nowhere to go in such a graph, so buildGraph returns it
   * with only the source's filename filled in, the way it does for an editor.
   */
  upscales?: boolean
  /**
   * True for a style that ANIMATES a picture: the source goes in as the first
   * frame and a short silent clip comes out, with the prompt describing the
   * MOTION ("she blinks and smiles"). Treated as an editor by every gate — it
   * needs a source, and takes no strength, mask, pose hold or prompt rewrite —
   * and its result is an mp4 stored beside a PNG poster (the first frame).
   */
  animates?: boolean
  /**
   * An animating style that can also make a clip from TEXT alone, with no
   * first frame (`textOnlyClip()`): MiniMax H3 and Kandinsky 6. The Draw
   * panel's Video mode lists exactly these.
   */
  textVideo?: boolean
  /**
   * A ControlNet-LLLite inpainting patch trained for this model, by filename
   * under ComfyUI/models/model_patches. Spliced onto the model for a masked
   * edit when the file is on the box (run() checks ModelPatchLoader's list);
   * never required, so it is not in `needs`.
   */
  inpaintPatch?: string
  /**
   * The canvas this model draws cleanly at, in pixels. A fresh render asked
   * for more is drawn at this size in the requested shape and then enlarged
   * (UltraSharp when it is installed, else a plain resize): measured on FUSAL,
   * 1 MP was clean while 1.5 MP grained, 2 MP blotched and 3 MP was worst.
   */
  nativePixels?: number
  /**
   * The shortest and longest side, in pixels, this model was made for. A size
   * outside it is scaled (shape kept) until both sides fit: Krea 2 Turbo is
   * published for 1024-2048 px a side, and ComfyUI's guide says below that the
   * picture goes soft, which Draw's Auto sizes (768x1152, 896x896) were.
   */
  sideRange?: [number, number]
  /**
   * The positive conditioning is Krea 2's 12 stacked Qwen3-VL layers, so
   * Draw → Advanced may splice ConditioningKrea2Rebalance (the
   * comfyui-krea2-conditioning node pack) in front of the sampler. See
   * REBALANCE_NODE.
   */
  rebalance?: boolean
  /**
   * How long a prompt this model reads well, from its own card or prompt
   * book: the range to aim for and the most it may be handed. Told to the
   * prompt improver (and the redraw composer) as a hard rule after the
   * chosen way of asking, and enforced on the answer — one too long is sent
   * back once to be shortened, then cut at the last whole sentence (or tag)
   * that fits rather than thrown away. Absent: MAX_PROMPT characters.
   */
  promptLength?: PromptLength
}> = {
  'krea-2-turbo': {
    label: 'Krea 2 Turbo',
    // Krea: 1024-2048 px a side; drawn near the top of it (2 MP) at its fixed 8 steps.
    best: { pixels: 2 },
    graph: krea2TurboGraph(),
    // Distilled: 8 steps at cfg 1 are the model, so the quality row has no say.
    ignoresQuality: true,
    promptStyle: 'prose',
    improverGuide: KREA2_IMPROVER_GUIDE,
    promptLength: { unit: 'words', target: [50, 200], max: 300 },
    // Krea's published range: 1024-2048 px a side (soft below, no gain above).
    sideRange: [1024, 2048],
    rebalance: true,
    promptGuide:
      'Write one concrete paragraph of plain English, never a tag list or (word:1.2) weights. Say the medium ' +
      'first ("a 2D anime illustration", "a 35mm photograph"), then the subject and what it is doing, the ' +
      'setting, the camera (low angle, close-up, wide shot) and the light, naming textures and materials ' +
      'rather than quality words. Named characters go by full name and series. Words that should appear in ' +
      'the picture go in double quotes. There is no negative prompt, so only describe what you want.',
    negative: '',
    // Comfy-Org/Krea-2 (ungated). The VAE is the one Anima already uses.
    needs: [
      'diffusion_models/krea2_turbo_fp8_scaled.safetensors',
      'text_encoders/qwen3vl_4b_fp8_scaled.safetensors',
      'vae/qwen_image_vae.safetensors',
    ],
  },
  'krea-2-raw': {
    label: 'Krea 2 Raw',
    // Krea: 52 steps (the graph's), trained to 1k, so a full megapixel within 1024 a side.
    best: { pixels: 1 },
    graph: krea2RawGraph(),
    // 52 steps at cfg 3.5 are Krea's own numbers; the quality preset's 12/26/44
    // would cut them. Advanced → Steps still overrides.
    ignoresQuality: true,
    promptStyle: 'prose',
    improverGuide: KREA2_RAW_IMPROVER_GUIDE,
    promptLength: { unit: 'words', target: [50, 200], max: 300 },
    // "Trained to generate up to 1k resolution" (krea-ai/krea-2 README).
    sideRange: [512, 1024],
    rebalance: true,
    promptGuide:
      'Write one concrete paragraph of plain English, never a tag list or (word:1.2) weights. Say the medium ' +
      'first ("a 2D anime illustration", "a 35mm photograph"), then the subject and what it is doing, the ' +
      'setting, the camera and the light, naming textures and materials rather than quality words. Named ' +
      'characters go by full name and series. Words that should appear in the picture go in double quotes.',
    // Krea publishes no negative; this is a short, neutral default for a CFG
    // model, editable per style in Settings like every other.
    negative: 'blurry, out of focus, low detail, distorted anatomy, extra fingers, watermark',
    needs: [
      'diffusion_models/krea2_raw_fp8_scaled.safetensors',
      'text_encoders/qwen3vl_4b_fp8_scaled.safetensors',
      'vae/qwen_image_vae.safetensors',
    ],
  },
  'animos-v2a': {
    label: 'AniMos v2a',
    // Card: 50 steps (the graph's) at 1024×1024, trained at 512/768/1024.
    best: { pixels: 1 },
    graph: animosV2aGraph(),
    // The card's 50 steps are what was measured; the draft/standard/high preset
    // (12/26/44) would quietly draw it worse. Advanced → Steps still overrides.
    ignoresQuality: true,
    promptStyle: 'prose',
    // MOSS's encoder, so MOSS's prompt book on how it reads, plus what the
    // AniMos card says about what it draws: see ANIMOS_IMPROVER_GUIDE.
    improverGuide: ANIMOS_IMPROVER_GUIDE,
    promptLength: { unit: 'words', target: [50, 180], max: 300 },
    promptGuide:
      'Write plain English sentences describing the finished picture: medium and style first, then the ' +
      'subject and what it is doing, the setting, the light and the framing. Tags are understood too, so ' +
      'keep any the user typed. Named characters go by full name and series. Words that should appear in ' +
      'the picture go in double quotes.',
    negative: 'nsfw',
    needs: [
      'diffusion_models/animos_v2a_int8_convrot_bf16attn.safetensors',
      'text_encoders/qwen3.5_9b_w4a8_gptq.safetensors',
      'vae/flux2-vae_small.safetensors',
    ],
  },
  'ideogram-4.6-edit': {
    label: 'Ideogram 4.6 (edit)',
    graph: ideogram46EditGraph(),
    edits: true,
    // 12 steps through its own scheduler, no CFG: the model, not a preset.
    ignoresQuality: true,
    promptStyle: 'prose',
    promptGuide:
      'This model EDITS the picture it is shown from one plain-English sentence, so the prompt is an ' +
      'instruction, not a description of a scene. Name the subject as it appears ("the girl with pink ' +
      'hair", "the sign above the door") and say the change as a short, decided imperative: "Change her ' +
      'jacket to red leather.", "Make it night.", "Replace the sign text with \"OPEN\"." Name only what ' +
      'changes and never re-describe what stays: everything the instruction does not touch is put back ' +
      'pixel for pixel afterwards. One or two changes at a time. Only text to be drawn goes in double quotes.',
    negative: '',
    // ideogram-ai/Ideogram-4.6-dev-Comfy (gated, auto-approved: HF_TOKEN).
    // The encoder is Qwen-Image 2.1's; the VAE is FLUX.2's full one.
    // The `nodes/` entries are the ComfyUI 0.48 nodes the graph runs: with the
    // files on disk but an older ComfyUI, the style looked ready and every edit
    // came back "node not found", so it stays greyed until ComfyUI is updated.
    needs: [
      'diffusion_models/ideogram_4.6_int8_convrot.safetensors',
      'text_encoders/qwen3vl_8b_int8_convrot.safetensors',
      'vae/flux2-vae.safetensors',
      'nodes/Ideogram4Scheduler',
      'nodes/ReferenceMultiLatent',
      'nodes/Ideogram46Snapback',
    ],
  },
  'qwen-image-2.1': {
    label: 'Qwen-Image 2.1',
    // ComfyUI's guide: the published pipeline runs 40-50 steps (25 leaves fizzle in
    // detail) and the model draws natively at 2K; 2 MP keeps a picture near two minutes.
    best: { steps: 40, pixels: 2 },
    graph: qwenImage21Graph(),
    // Read by Qwen3-VL 8B, a language model: sentences, not tags.
    promptStyle: 'prose',
    improverGuide: QWEN_IMAGE_IMPROVER_GUIDE,
    // Qwen's own prompt enhancer (Qwen-Image-2.1-PE-T2I) writes "about twenty
    // sentences and four to five hundred words", the length the model was
    // trained on; the prompt book keeps 1–3 sentences for a single simple
    // subject. 900 characters (~150 words) was a CLIP cap: every rewrite that
    // followed this model's own advice came back too long and was thrown away.
    promptLength: { unit: 'words', target: [150, 400], max: 500 },
    promptGuide:
      'Write one specific paragraph of plain English, never a tag list or (word:1.2) weights. ' +
      'This model reads its prompt with the Qwen3-VL language model and was trained on long ' +
      'descriptions of the finished picture: open with "The image is a <style> <medium> of ' +
      '<subject doing what>, <where>", then describe it as if you were looking at it — where each ' +
      'thing is in the frame, the lighting, the camera angle — and end with one sentence on ' +
      'composition, palette and mood. Present tense, definite, no quality words. It renders ' +
      'legible text very well, so put any words that should appear in the picture in double ' +
      'quotes. Named characters go by full name and series. There is no negative prompt at its ' +
      'recommended settings and "no X" draws X, so only ever describe what you want.',
    // cfg 1 is the card's official path, where the negative is computed and unused.
    negative: '',
    needs: [
      'diffusion_models/qwen_image_2.1_int8_convrot.safetensors',
      'text_encoders/qwen3vl_8b_int8_convrot.safetensors',
      'vae/qwen_image_2.1_vae_bf16.safetensors',
    ],
  },
  'qwen-image-2.1-edit': {
    label: 'Qwen-Image 2.1 (edit)',
    // ComfyUI's guide: whole-picture edits want ~25 steps, hands and fine detail settle by 30.
    best: { steps: 30 },
    graph: qwenImage21EditGraph(),
    edits: true,
    promptStyle: 'prose',
    promptGuide:
      'This model EDITS the picture it is shown, so the prompt is an instruction, not a ' +
      'description of a scene. Its text encoder is Qwen3-VL, a vision-language model that ' +
      'looks at the picture while reading the instruction, so name the subject as it appears ' +
      '("the girl with pink hair", "the man on the left") and say the change as a short, ' +
      'decided imperative: "Change her jacket to red leather.", "Make it night with rain.", ' +
      '"Replace the sign text with \"OPEN\"." Name only what changes, never re-describe what ' +
      'stays, and end with one short affirmative clause such as "Keep everything else ' +
      'unchanged." — a keep clause locks the rest without weakening the edit. One paragraph, ' +
      'no "or" or "maybe", one or two changes at a time (several unrelated changes are better ' +
      'done as separate edits), and it keeps the picture\'s medium (an anime frame stays ' +
      'anime) unless told otherwise. Only text to be drawn goes in double quotes.',
    negative: '',
    // Shares all three files with the Qwen-Image 2.1 painter.
    needs: [
      'diffusion_models/qwen_image_2.1_int8_convrot.safetensors',
      'text_encoders/qwen3vl_8b_int8_convrot.safetensors',
      'vae/qwen_image_2.1_vae_bf16.safetensors',
    ],
  },
  'moss-image-sft': {
    label: 'MOSS-Image',
    // Card: 50 steps at 1024×1024 (the template's 25 is its quick setting).
    best: { steps: 50, pixels: 1 },
    graph: mossImageGraph(),
    promptStyle: 'prose',
    improverGuide: MOSS_IMAGE_IMPROVER_GUIDE,
    // The encoder takes 4096 tokens; training captions came short, medium and
    // detailed, and the card's cfg 3 is "generally sufficient for long
    // prompts". A detailed paragraph, not an essay.
    promptLength: { unit: 'words', target: [80, 250], max: 350 },
    promptGuide:
      'Write plain English sentences describing the finished picture: medium and style first, then the ' +
      'subject and what it is doing, the setting, the light and the framing. Tags are understood too, so ' +
      'keep any the user typed. Named characters go by full name and series. Words that should appear in ' +
      'the picture go in double quotes.',
    // The template's suggested negative; the card's own default is empty.
    negative: 'nsfw, worst quality, bad anatomy, watermark, jpeg artifact',
    // Comfy-Org/MOSS-Image, Apache 2.0.
    needs: [
      'diffusion_models/moss_image_sft_int8_convrot.safetensors',
      'text_encoders/qwen3.5_9b_w4a8_gptq.safetensors',
      'vae/flux2-vae_small.safetensors',
    ],
  },
  'anisora-v3.2': {
    label: 'AniSora V3.2',
    graph: aniSoraGraph(),
    animates: true,
    ignoresQuality: true,
    promptStyle: 'prose',
    promptGuide:
      'This animates a picture: the prompt describes the MOTION, in English, in one or two short ' +
      'sentences, as concrete actions in order ("she waves with her right hand, then smiles"). Gestures ' +
      'and expressions work best; big full-body moves and camera moves are weak. The picture already ' +
      'says what everything looks like, so do not describe it again.',
    prefixes: { positive: 'Japanese anime style,', negative: '' },
    negative: WAN22_NEGATIVE,
    // Kijai/WanVideo_comfy_fp8_scaled (the AniSora experts), Comfy-Org's
    // Wan repackages (encoder, VAE). Apache 2.0.
    needs: [
      'diffusion_models/Wan2_2-I2V_AniSoraV3_2_HIGH_14B_fp8_e4m3fn_scaled_KJ.safetensors',
      'diffusion_models/Wan2_2-I2V_AniSoraV3_2_LOW_14B_fp8_e4m3fn_scaled_KJ.safetensors',
      'text_encoders/umt5_xxl_fp8_e4m3fn_scaled.safetensors',
      'vae/wan_2.1_vae.safetensors',
    ],
  },
  'minimax-h3': h3Style('base'),
  'minimax-h3-turbo': h3Style('turbo'),
  'minimax-h3-fast': h3Style('fast'),
  'minimax-h3-dasiwa': h3Style('dasiwa'),
  'minimax-h3-eros': h3Style('eros'),
  'kandinsky6-pro': kandinskyStyle('pro'),
  'kandinsky6-lite': kandinskyStyle('lite'),
  'ultrasharp-v2': {
    label: 'UltraSharp V2 (sharpen ×4)',
    graph: upscaleGraph('4x-UltraSharpV2.safetensors'),
    upscales: true,
    // No steps to preset and no prompt to guide: the quality row and the
    // improvers have nothing to act on.
    ignoresQuality: true,
    promptStyle: 'prose',
    promptGuide: 'This is an upscaler, not a painter: it reads no prompt.',
    // Kim2091/UltraSharpV2 on Hugging Face, CC BY-NC-SA 4.0 — non-commercial,
    // which is what this kiosk is. DAT2 architecture, 4×, and the author's own
    // word is that it handles "realistic images, anime, cartoons" and
    // "illustrations and artwork" alike, cleaning JPEG artefacts and halos on
    // the way. Goes in ComfyUI's models/upscale_models/.
    needs: ['upscale_models/4x-UltraSharpV2.safetensors'],
  },
  'wai-illustrious-v16': {
    label: 'WAI-Illustrious v16',
    // Card: 25-40 steps at 1024² or more, then hires fix ×1.5 at denoise 0.35-0.5;
    // 2.25 MP is that ×1.5, which hiresFix() draws as 1 MP plus a second pass.
    best: { steps: 30, pixels: 2.25 },
    // The most-used anime checkpoint on Civitai: an Illustrious XL fine-tune,
    // and the one comparisons pick for keeping a named character and costume
    // consistent, which is where Anima is weakest. Card: Euler a, 15-30 steps,
    // CFG 5-7, VAE baked in.
    graph: sdxlAnimeGraph('waiIllustriousSDXL_v160.safetensors', 28, 6, 'euler_ancestral', 'normal'),
    // The card's own quality line, plus `safe` for the same reason as NoobAI's.
    prefixes: { positive: 'masterpiece, best quality, amazing quality, safe, ', negative: '' },
    // The card's own negative, then the tags for the split-body failure: a
    // second torso, a face on a face, a figure cut into panels. Those are
    // Danbooru tags the model learned (multiple views, comic, split screen),
    // so naming them in the negative steers away from the layouts that produce
    // them. The bigger cause is canvas size, which hiresFix() deals with.
    negative: 'nsfw, bad quality, worst quality, worst detail, sketch, censor, ' +
      'signature, watermark, username, bad hands, extra digits, ' +
      'bad anatomy, extra arms, extra legs, extra hands, extra faces, multiple heads, extra body, ' +
      'conjoined, fused bodies, deformed, mutated, disfigured, ' +
      'multiple views, comic, split screen, collage, 4koma, panels',
    promptStyle: 'tags',
    // CLIP reads 77 tokens at a time and the Illustrious guides find the
    // tail past roughly 60 tags diluted.
    promptLength: { unit: 'tags', target: [20, 45], max: 60 },
    improverGuide: ILLUSTRIOUS_IMPROVER_GUIDE,
    promptGuide:
      'Write lowercase Danbooru tags separated by commas, never sentences. Lead with the ' +
      'subject count and framing (1girl, solo, upper body), then — for a named character — ' +
      'its booru tag AND its series (haruno sakura, naruto), then appearance, clothing, pose, ' +
      'expression, background and lighting tags. Illustrious knows characters by tag, so ' +
      'name them rather than describing them. The quality tags are already prepended for ' +
      'you, so do not repeat masterpiece or best quality.',
    supersedes: 'waiIllustriousSDXL_v160.safetensors',
    needs: ['checkpoints/waiIllustriousSDXL_v160.safetensors'],
  },
  'noobai-xl-vpred-v1': {
    label: 'NoobAI XL v-pred 1.0',
    // Card: euler, 28-35 steps, about 1 MP; the same ×1.5 second pass as WAI for detail.
    best: { steps: 32, pixels: 2.25 },
    // Re-added 2026-12-23 so it can be tried beside the newer anime models.
    // The v-prediction release, which comparisons rank above the epsilon one
    // for colour, contrast and lighting. Card: Euler (other samplers "will not
    // work properly"), CFG 4-5, 28-35 steps.
    graph: sdxlAnimeGraph('NoobAI-XL-Vpred-v1.0.safetensors', 30, 4.5, 'euler', 'normal', true),
    prefixes: {
      positive: 'masterpiece, best quality, newest, absurdres, highres, safe, ',
      negative: '',
    },
    negative: 'nsfw, worst quality, old, early, low quality, lowres, signature, ' +
      'username, logo, bad hands, mutated hands, mammal, anthro, furry, ' +
      'ambiguous form, feral, semi-anthro',
    promptStyle: 'tags',
    improverGuide: ILLUSTRIOUS_IMPROVER_GUIDE,
    promptGuide:
      'Write lowercase Danbooru tags separated by commas, never sentences. Lead with the ' +
      'subject count and framing (1girl, solo, upper body), then — for a named character — ' +
      'its booru tag AND its series, with spaces and any brackets escaped (haruno sakura, ' +
      'naruto \\(series\\)), ' +
      'then appearance, clothing, pose, expression, background and lighting tags. An ' +
      'artist tag written as "by <artist>" steers the style hard. The quality ladder is ' +
      'already prepended for you, so do not repeat masterpiece or best quality.',
    supersedes: 'NoobAI-XL-Vpred-v1.0.safetensors',
    needs: ['checkpoints/NoobAI-XL-Vpred-v1.0.safetensors'],
  },
  'anima-aesthetic-v1-1': {
    label: 'Anima Aesthetic v1.1',
    // Card: 30-50 steps, cfg 4-5; drawn at a megapixel, the size it was trained around.
    best: { steps: 40, pixels: 1 },
    promptStyle: 'mixed',
    improverGuide: ANIMA_PROMPT_GUIDE,
    promptGuide: ANIMA_PROMPT_GUIDE,
    prefixes: ANIMA_AES_PREFIX,
    optimizations: ANIMA_OPTIMIZATIONS,
    negative: ANIMA_AES_NEGATIVE,
    graph: animaGraph('anima-aesthetic-v1.1.safetensors', 30, 4),
    turboHints: ['anima', 'turbo'],
    needs: ['diffusion_models/anima-aesthetic-v1.1.safetensors', ...ANIMA_SHARED],
    // Trained against Base v1.0; Aesthetic is a fine-tune of the same model
    // and Comfy-Org ships one patch for the family, so all three carry it.
    inpaintPatch: ANIMA_INPAINT_PATCH,
  },
  'anima-turbo-v1-1': {
    label: 'Anima Turbo v1.1',
    // Card: 8-12 steps at cfg 1 (the graph's 10); a megapixel.
    best: { pixels: 1 },
    promptStyle: 'mixed',
    improverGuide: ANIMA_PROMPT_GUIDE,
    promptGuide: ANIMA_PROMPT_GUIDE,
    prefixes: ANIMA_PREFIX,
    optimizations: ANIMA_OPTIMIZATIONS,
    // Kept even though this style samples at cfg 1, where classifier-free
    // guidance — and therefore the negative — does nothing at all. It costs one
    // encode and it is the right string the moment anyone raises cfg in
    // Advanced. Settings → Drawing says so on the row rather than leaving a
    // field that looks live and isn't.
    negative: ANIMA_NEGATIVE,
    // No turboHints: this IS the distilled model, and stacking a turbo LoRA on
    // top of a turbo checkpoint is how a picture comes out flat and over-baked.
    // Leaving them off is also what makes the Advanced panel hide the toggle.
    graph: animaGraph('anima-turbo-v1.1.safetensors', 10, 1),
    ignoresQuality: true,
    needs: ['diffusion_models/anima-turbo-v1.1.safetensors', ...ANIMA_SHARED],
    inpaintPatch: ANIMA_INPAINT_PATCH,
  },
  /**
   * Anima Turbo v1.2 (circlestone-labs, 2026-12-01), beside v1.1 rather than
   * replacing it so the two can be compared. Same graph, encoder and VAE; the
   * card's numbers are 8 steps at cfg 1 with euler (euler_ancestral for a
   * softer look), and it asks for NO quality tags because the model already
   * leans detailed and 2.5D — so the prefix keeps only the safety tag. The card
   * also says it "responds strongly to 'anime coloring'" for a flatter look.
   * The b variant (v1.2b, flatter, better with style LoRAs) is not added.
   */
  'anima-turbo-v1-2': {
    label: 'Anima Turbo v1.2',
    // Card: 8 steps at cfg 1 (the graph's); a megapixel.
    best: { pixels: 1 },
    promptStyle: 'mixed',
    improverGuide: ANIMA_PROMPT_GUIDE,
    promptGuide: ANIMA_PROMPT_GUIDE,
    prefixes: ANIMA_TURBO12_PREFIX,
    optimizations: ANIMA_OPTIMIZATIONS,
    negative: ANIMA_NEGATIVE,
    graph: animaGraph('anima-turbo-v1.2.safetensors', 8, 1),
    ignoresQuality: true,
    needs: ['diffusion_models/anima-turbo-v1.2.safetensors', ...ANIMA_SHARED],
    inpaintPatch: ANIMA_INPAINT_PATCH,
  },
  /**
   * Anima-Gem 3.8B v1 (aivv73, CircleStone non-commercial licence): a merge of
   * Anima-Gem 2.9B v3, DeltaMix 3.8 and Anima 3.8B v1.1. Card: res_multistep
   * with beta, 30 steps, cfg 5, bf16; tags first, then an optional
   * "Description:" block; a minimal negative (never "text", which stops it
   * drawing signs). Added 2026-12-23 to be tried beside the other Anima styles.
   */
  'anima-gem-3.8b': {
    label: 'Anima-Gem 3.8B',
    // Card: res_multistep/beta 30 steps at cfg 5; 40 for the finest detail, at about 1 MP.
    best: { steps: 40, pixels: 1 },
    promptStyle: 'mixed',
    improverGuide: ANIMA_PROMPT_GUIDE,
    promptGuide: ANIMA_PROMPT_GUIDE,
    prefixes: ANIMA_AES_PREFIX,
    optimizations: ANIMA_OPTIMIZATIONS,
    negative: 'nsfw, worst quality, low quality',
    graph: anima38Graph('Anima-Gem-3.8B-v1.safetensors', 30, 5, 'res_multistep', 'beta'),
    needs: ['diffusion_models/Anima-Gem-3.8B-v1.safetensors', ...ANIMA38_SHARED],
  },
  /**
   * Anima 3.8B v1.1 (lylogummy), the 52-layer base Anima-Gem was merged from.
   * Settings from its card's workflow_1.1.json: 40 steps at cfg 6, its own
   * quality and year tags in front, its own negative (with `nsfw` first, as
   * on every Anima here).
   */
  'anima-3.8b-v1-1': {
    label: 'Anima 3.8B v1.1',
    // Card: 40 steps at cfg 6 (the graph's), about 1 MP.
    best: { steps: 40, pixels: 1 },
    promptStyle: 'mixed',
    improverGuide: ANIMA_PROMPT_GUIDE,
    promptGuide: ANIMA_PROMPT_GUIDE,
    prefixes: { positive: 'highres, best quality, masterpiece, score_9, newest, year 2025, year 2024, safe, ', negative: '' },
    optimizations: ANIMA_OPTIMIZATIONS,
    negative: 'nsfw, score_1, score_2, score_3, worst quality, lowres, bad quality, very displeasing, ' +
      'displeasing, jpeg artifacts, blurry, artist name, signature, watermark',
    graph: anima38Graph('Anima-3.8B-v1.1.safetensors', 40, 6, 'res_multistep', 'beta'),
    needs: ['diffusion_models/Anima-3.8B-v1.1.safetensors', ...ANIMA38_SHARED],
  },
  /**
   * Anima 2.9B preview v1 — a COMMUNITY expansion of Anima, not a circlestone
   * release (Gazingstars123 on Hugging Face, 2026-08-28). Anima Base's 28
   * transformer layers with twelve more interleaved between them (~2.9B
   * parameters, functionally identical to base at initialisation), then only
   * the new layers trained on a further 1.7M anime/illustration samples with a
   * knowledge cutoff of July 2026 — which at the time of adding it makes it
   * the most current anime model here by a year. Same Qwen-3 0.6B encoder and
   * Qwen-Image VAE as the originals, loaded natively by ComfyUI ≥ 0.33.1 (the
   * card's custom node is only for older builds), so it is one 5.8 GB file
   * beside the other Anima checkpoints.
   *
   * From the card: no score tags in its captions ("you can still use them" —
   * but a prefix the model was not trained on is a prefix doing nothing, so
   * the aesthetic pair without them is the honest one); euler / res_multistep
   * / er_sde with sgm_uniform / beta / linear_quadratic; 28-50 steps at cfg
   * 3.5-5; 812×1216 and 1152×1536 are its named resolutions, which the
   * megapixel budget covers. Prompting is Anima's, so the guide, the creator
   * tags and the meta tag all carry over.
   */
}

// ── Full-quality twins ───────────────────────────────────────────────────────
// The same graphs with the bf16 weights and full encoders in place of the int8 /
// 4-bit ones. Only a box with the RAM to load a 17–19 GB encoder runs them
// (lokloComputer: 24 GB VRAM, 28 GB WSL RAM since 2026-11-09); every other box
// has none of these files, so `needs` greys the twins out there.
const FULL_QUALITY_SWAP: Record<string, string> = {
  'qwen_image_2.1_int8_convrot.safetensors': 'qwen_image_2.1_bf16.safetensors',
  'qwen3vl_8b_int8_convrot.safetensors': 'qwen3vl_8b_bf16.safetensors',
  'moss_image_sft_int8_convrot.safetensors': 'moss_image_sft_bf16.safetensors',
  'qwen3.5_9b_w4a8_gptq.safetensors': 'qwen3.5_9b_bf16.safetensors',
  // Krea 2 Turbo: Comfy-Org's int8 (12.6 GB) rather than bf16 (26.3 GB),
  // which does not fit a 4090 and measured ~102 s a picture against ~8 s with
  // no visible gain. int8 is the file Comfy's own Krea 2 templates use.
  'krea2_turbo_fp8_scaled.safetensors': 'krea2_turbo_int8_convrot.safetensors',
  'krea2_raw_fp8_scaled.safetensors': 'krea2_raw_int8_convrot.safetensors',
  'qwen3vl_4b_fp8_scaled.safetensors': 'qwen3vl_4b_bf16.safetensors',
}
for (const id of ['qwen-image-2.1', 'qwen-image-2.1-edit', 'moss-image-sft', 'animos-v2a', 'krea-2-turbo', 'krea-2-raw']) {
  const base = BUILTIN_WORKFLOWS[id]
  if (!base) continue
  const graph: ComfyGraph = structuredClone(base.graph)
  for (const node of Object.values(graph)) {
    for (const key of ['unet_name', 'clip_name']) {
      const file = node.inputs[key]
      if (typeof file === 'string' && FULL_QUALITY_SWAP[file]) node.inputs[key] = FULL_QUALITY_SWAP[file]
    }
  }
  const needs = base.needs.map(n => {
    const slash = n.indexOf('/')
    const swapped = FULL_QUALITY_SWAP[n.slice(slash + 1)]
    return swapped ? `${n.slice(0, slash + 1)}${swapped}` : n
  })
  BUILTIN_WORKFLOWS[`${id}-full`] = { ...base, label: `${base.label} (full quality)`, graph, needs, supersedes: undefined }
}

export const WORKFLOW_PREFIX = 'wf:'

/** A style's prompt prefixes, or empty strings for one that needs none. */
function stylePrefixes(style: string): { positive: string; negative: string } {
  const none = { positive: '', negative: '' }
  if (!style.startsWith(WORKFLOW_PREFIX)) return none
  return BUILTIN_WORKFLOWS[style.slice(WORKFLOW_PREFIX.length)]?.prefixes ?? none
}

/**
 * The negative a style wants by default, or null to fall back to
 * DEFAULT_NEGATIVE. A published negative that the safety switch empties
 * ("nsfw" alone, AniMos's) is '' — deliberately nothing — and NOT the house
 * negative: with `||` the safety switch used to swap AniMos's card-specified
 * one-word negative for "text, watermark, signature, blurry, lowres,
 * deformed, extra limbs", which that model was never tuned against.
 */
function styleNegative(style: string): string | null {
  if (!style.startsWith(WORKFLOW_PREFIX)) return null
  const own = BUILTIN_WORKFLOWS[style.slice(WORKFLOW_PREFIX.length)]?.negative ?? ''
  if (!own) return null
  return withSafety(own)
}

// ── Safety tags ──────────────────────────────────────────────────────────────
//
// Several built-in prefixes carry the booru rating tag `safe` and several
// built-in negatives lead with `nsfw`. They are there because the assistant
// draws on a kiosk unprompted (see the NoobAI and Anima entries). They are
// also why "swap the shirt for a bikini" fights the model: on the booru scale
// swimwear is `sensitive`, so `safe` in the prefix pushes against it. This is
// the user's call, so it is one switch — off strips those tags from every
// style's BUILT-IN text; a prefix or negative the user typed is theirs and is
// never touched. Read per call like the quality preset, so flipping it
// reaches the next picture.

const SAFETY_TAGS = new Set(['safe', 'nsfw', 'sfw', 'rating:safe', 'rating:general', 'rating:s', 'rating:g'])

function safetyFile(): string {
  return path.join(process.env['CACHE_DIR'] ?? '/tmp/touchsphere-cache', 'image-safety.json')
}

/** Whether the built-in safety tags are added. Default on. */
export function safeTagsOn(): boolean {
  try {
    const v = (JSON.parse(fs.readFileSync(safetyFile(), 'utf8')) as { safeTags?: unknown }).safeTags
    return v !== false
  } catch {
    return true
  }
}

export function setSafeTags(on: boolean): void {
  const dir = path.dirname(safetyFile())
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
  const p = safetyFile()
  const tmp = `${p}.tmp-${process.pid}`
  try {
    fs.writeFileSync(tmp, JSON.stringify({ safeTags: on }, null, 2), 'utf8')
    fs.renameSync(tmp, p)
    console.log(`[image] built-in safety tags ${on ? 'on' : 'OFF'}`)
  } catch (err) {
    try { fs.unlinkSync(tmp) } catch { /* nothing */ }
    console.error('[image] failed to save the safety-tag switch:', err)
  }
}

// ── The inpainting patch, for everything at once ─────────────────────────────
// The per-style switch in Draw → Advanced is the precise control, but it only
// shows with an Anima style selected and sits three taps deep — which is how
// "I can't find the setting" happened the day it shipped. This is the
// one-glance version in Settings → Drawing. OFF here wins over every style's
// own setting; ON here defers to it. Default on, read per render like the
// safety switch above, so flipping it reaches the next picture.

function inpaintPatchFile(): string {
  return path.join(process.env['CACHE_DIR'] ?? '/tmp/touchsphere-cache', 'image-inpaint-patch.json')
}

/** Whether a style's own inpainting patch may be used at all. Default on. */
export function inpaintPatchOn(): boolean {
  try {
    const v = (JSON.parse(fs.readFileSync(inpaintPatchFile(), 'utf8')) as { on?: unknown }).on
    return v !== false
  } catch {
    return true
  }
}

export function setInpaintPatchOn(on: boolean): void {
  const dir = path.dirname(inpaintPatchFile())
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
  const p = inpaintPatchFile()
  const tmp = `${p}.tmp-${process.pid}`
  try {
    fs.writeFileSync(tmp, JSON.stringify({ on }, null, 2), 'utf8')
    fs.renameSync(tmp, p)
    console.log(`[image] inpainting patch ${on ? 'on' : 'OFF'} for every style`)
  } catch (err) {
    try { fs.unlinkSync(tmp) } catch { /* nothing */ }
    console.error('[image] failed to save the inpainting-patch switch:', err)
  }
}

/**
 * Strip the safety tags out of a comma-separated built-in string, keeping
 * its shape: a prefix that ended in ", " still does, so joinPrefix() sees
 * what it always saw.
 */
export function stripSafetyTags(text: string): string {
  if (!text) return text
  const trailing = /,\s*$/.test(text) ? ', ' : ''
  const items = text.split(',').map(x => x.trim()).filter(x => x.length > 0 && !SAFETY_TAGS.has(x.toLowerCase()))
  return items.length ? items.join(', ') + trailing : ''
}

/** A built-in string as the switch says it should be. */
function withSafety(text: string): string {
  return safeTagsOn() ? text : stripSafetyTags(text)
}

/**
 * How the assistant should write prompts for a style.
 *
 * Defaults to 'prose', which is what every plain SDXL checkpoint and the whole
 * pre-existing app assumed — so a style that says nothing behaves exactly as
 * before.
 */
export function stylePromptStyle(style: string): 'tags' | 'prose' | 'mixed' {
  if (!style.startsWith(WORKFLOW_PREFIX)) return 'prose'
  return BUILTIN_WORKFLOWS[style.slice(WORKFLOW_PREFIX.length)]?.promptStyle ?? 'prose'
}

/**
 * Generic prompting guidance for a style that names none of its own.
 *
 * A plain checkpoint dropped in the models folder gets one of these, which is
 * the honest amount to say about a model this app knows nothing about beyond
 * whether it is tag-trained.
 */
const GENERIC_PROMPT_GUIDES: Record<'tags' | 'prose' | 'mixed', string> = {
  mixed:
    'This model reads booru tags and plain English, mixed freely: a named character as its ' +
    'booru tag with the series tag beside it, the rest as tags or as one or two sentences.',
  tags:
    'Write lowercase Danbooru-style tags separated by commas, not sentences. Lead with ' +
    'subject count and framing (1girl, solo), then the character tag and its series if ' +
    'there is one, then appearance, clothing, pose, background and lighting.',
  prose:
    'Write a comma-separated English description with the most important idea first: ' +
    'the subject, then the setting, the lighting, the art style and any quality words. ' +
    'Stable Diffusion weights the front of a prompt most heavily, so put what matters ' +
    'at the start and keep the whole thing to roughly 75 words.',
}

/**
 * How the chosen model asks to be prompted, in full sentences.
 *
 * This is what makes the prompt improver model-aware: the same user template
 * produces booru tags in front of NoobAI and a T5 paragraph in front of FLUX,
 * because the half of the system prompt that describes the target model is
 * substituted from here rather than typed by the user. See image-prompt.ts.
 */
export function stylePromptGuide(style: string): string {
  if (style.startsWith(WORKFLOW_PREFIX)) {
    const own = BUILTIN_WORKFLOWS[style.slice(WORKFLOW_PREFIX.length)]?.promptGuide
    if (own) return own
  }
  return GENERIC_PROMPT_GUIDES[stylePromptStyle(style)]
}

/**
 * What the prompt improver is told about this model, after the chosen way of
 * asking: the user's per-style override when there is one (null = none, '' =
 * deliberately nothing), else the style's own page, else the generic one for
 * its register. Empty for editors and the upscaler, where the improver never
 * runs.
 */
export function styleImproverGuide(style: string): string {
  const own = paramsFor(style).improverGuide
  if (own !== null) return own
  return styleImproverGuideDefault(style)
}

/** The built-in page, ignoring any override — the Settings placeholder. */
export function styleImproverGuideDefault(style: string): string {
  if (style.startsWith(WORKFLOW_PREFIX)) {
    const wf = BUILTIN_WORKFLOWS[style.slice(WORKFLOW_PREFIX.length)]
    if (wf?.edits || wf?.upscales) return ''
    if (wf?.improverGuide) return wf.improverGuide
  }
  return GENERIC_IMPROVER_GUIDES[stylePromptStyle(style)]
}

/**
 * Booster text a style wants appended, before any per-style override.
 *
 * Empty for most of them, and that is a statement rather than a gap: where a
 * model's card puts its quality tags in FRONT they live in `prefixes`, and
 * where a model's guidance is to describe what you want instead of appending
 * tags at all — FLUX, whose encoder is T5 and which has no negative to balance
 * them against — the honest default is nothing. Settings → Drawing shows the
 * user which of those two applies to the style they are looking at, and lets
 * them append their own either way.
 */
/**
 * The negative a style will actually use when nobody overrides it.
 *
 * Resolves the same chain the render does, so the Settings placeholder shows
 * the string that is really in effect rather than the style's own field, which
 * is empty for most of them and would read as "no negative at all".
 */
export function styleNegativeFor(style: string): string {
  return styleNegative(style) ?? DEFAULT_NEGATIVE
}

/**
 * Whether this style's negative prompt reaches a text node of its own.
 *
 * False for FLUX, whose sampler's negative is a ConditioningZeroOut of the
 * positive — there is no second encode and nothing a negative could be written
 * into. Black Forest Labs say so directly: describe what you want, not what you
 * don't. Settings uses this to say the field does not apply rather than showing
 * an editable box whose contents can never affect a picture, which is the same
 * silent-override failure the per-style params exist to avoid.
 *
 * Distinct from a style that merely samples at cfg 1 (Anima Turbo): there the
 * negative IS encoded and would take effect the moment guidance is raised, so
 * that one gets a warning rather than a disabled field.
 */
export function styleUsesNegative(style: string): boolean {
  const graph = style.startsWith(WORKFLOW_PREFIX)
    ? workflowGraph(style.slice(WORKFLOW_PREFIX.length))
    : baseGraph()
  if (!graph) return true
  const samplerId = findNode(graph, ['KSampler', 'KSamplerAdvanced', 'SamplerCustom'])
  if (!samplerId) return true
  const inputs = graph[samplerId]!.inputs
  const linked = (key: string): string | null => {
    const v = inputs[key]
    return Array.isArray(v) && typeof v[0] === 'string' ? v[0] : null
  }
  const posId = conditioningText(graph, inputs['positive'])
  const negId = conditioningText(graph, inputs['negative'])
  // The same identity test buildGraph uses before it writes: landing on the
  // positive's own text node means there is no separate negative.
  return !!negId && negId !== posId
}

/** The lead-in a style's card puts IN FRONT of every prompt. '' for most. */
export function stylePrefixFor(style: string): string {
  return withSafety(stylePrefixes(style).positive)
}

/** The lead-in in front of the NEGATIVE. Only instruction-tuned models ship one. */
export function styleNegativePrefixFor(style: string): string {
  return withSafety(stylePrefixes(style).negative)
}

export function styleOptimizations(style: string): string {
  if (!style.startsWith(WORKFLOW_PREFIX)) return ''
  const wf = BUILTIN_WORKFLOWS[style.slice(WORKFLOW_PREFIX.length)]
  // Anima's booster is the meta tag the user chose for character fidelity.
  if (wf?.promptStyle === 'mixed') return fidelitySettings().meta
  return wf?.optimizations ?? ''
}

/**
 * Glue a booster onto a prompt without producing ", , " or a trailing comma.
 *
 * Worth a function because both halves are user-editable text: a prompt that
 * already ends in a comma and an optimization that starts with one are both
 * things people type, and an empty tag in a booru prompt is not harmless — it
 * is one more token the encoder spends on nothing.
 */
export function joinPrompt(base: string, extra: string): string {
  // Commas AND the whitespace around them, from both ends of both halves. The
  // first version stripped a leading comma but left its space behind it, so
  // ", cinematic lighting" appended as "a red fox,  cinematic lighting" — a
  // double space that a tag parser reads as an empty tag.
  const strip = (t: string) => t.replace(/^[\s,]+/, '').replace(/[\s,]+$/, '')
  const a = strip(base)
  // A booster tag the prompt already carries is not added twice: the improver
  // is told to write "official style" and the booster is "official style".
  const have = new Set(a.toLowerCase().split(',').map(t => t.trim()))
  const b = strip(extra).split(',').map(t => t.trim()).filter(t => t && !have.has(t.toLowerCase())).join(', ')
  if (!b) return a
  if (!a) return b
  return `${a}, ${b}`
}

/**
 * Glue a lead-in onto the front of a prompt.
 *
 * Separate from joinPrompt because a prefix is not always a tag list. The two
 * shapes shipped here end differently on purpose:
 *
 *   NoobAI    "masterpiece, best quality, newest, absurdres, highres, safe,"
 *   NetaYume  "...generate high quality anime images based on textual prompts. <Prompt Start>"
 *
 * The first wants a comma before the prompt; the second must NOT get one, since
 * `<Prompt Start>` is a separator the model was trained on and a comma after it
 * is a token it never saw there. This used to work only because the built-in
 * strings carried their own trailing separator and nothing else could reach the
 * field — now that the user can type one, guessing has to be done here instead
 * of hoping they remember a trailing space that a text box does not show.
 */
export function joinPrefix(prefix: string, body: string): string {
  const lead = prefix.trim()
  if (!lead) return body
  if (!body) return lead
  // Ends in sentence or marker punctuation → a space is the right separator.
  // Anything else is treated as a tag list, where a comma is.
  if (/[>:.!?]$/.test(lead)) return `${lead} ${body}`
  return joinPrompt(dropDuplicateTags(lead, body), body)
}

/**
 * Drop tags from the PREFIX that the prompt already contains.
 *
 * The quality ladder is prepended for the user, and people type "masterpiece,
 * best quality" anyway — models' own cards tell them to, and the improver
 * sometimes adds them back. The result was a prompt beginning "masterpiece,
 * best quality, masterpiece, best quality, high resolution, ...", which spends
 * the most heavily weighted tokens a diffusion prompt has on saying the same
 * thing twice, and pushes the actual subject further down.
 *
 * Only exact whole-tag matches are dropped, case-insensitively, and only from
 * the prefix — the user's own words are never edited. If every tag turns out
 * to be a duplicate the prefix simply disappears, which is correct: it was
 * already all there.
 */
function dropDuplicateTags(prefix: string, body: string): string {
  const have = new Set(
    body.toLowerCase().split(',').map(t => t.trim()).filter(Boolean),
  )
  if (have.size === 0) return prefix
  const kept = prefix.split(',').map(t => t.trim())
    .filter(t => t.length > 0 && !have.has(t.toLowerCase()))
  return kept.join(', ')
}

/** Checkpoint filenames that a `wf:` style replaces and the picker should hide. */
export function supersededCheckpoints(): Set<string> {
  return new Set(
    Object.values(BUILTIN_WORKFLOWS)
      .map(w => w.supersedes)
      .filter((n): n is string => !!n),
  )
}

/** Hints for auto-picking a style's turbo LoRA. Empty for anything unknown. */
function turboHints(style: string): string[] {
  if (!style.startsWith(WORKFLOW_PREFIX)) return []
  return BUILTIN_WORKFLOWS[style.slice(WORKFLOW_PREFIX.length)]?.turboHints ?? []
}

/** Whether Draw → Advanced may rebalance this style's conditioning (Krea 2). */
export function styleRebalances(style: string): boolean {
  if (!style.startsWith(WORKFLOW_PREFIX)) return false
  return !!BUILTIN_WORKFLOWS[style.slice(WORKFLOW_PREFIX.length)]?.rebalance
}

/**
 * The node that rebalances Krea 2's conditioning: huwhitememes/
 * comfyui-krea2-conditioning (Apache-2.0, plain PyTorch, no pip installs),
 * cloned into ComfyUI/custom_nodes. Run with preset 'custom' and the gains
 * written out, so a change to the pack's own presets cannot change a picture.
 */
export const REBALANCE_NODE = 'ConditioningKrea2Rebalance'

let rebalanceCache: { at: number; ok: boolean } | null = null
/** Whether the box has the rebalance node. Cached a minute; false when it cannot be asked. */
export async function rebalanceAvailable(): Promise<boolean> {
  if (!comfyUrl()) return false
  if (rebalanceCache && Date.now() - rebalanceCache.at < 60_000) return rebalanceCache.ok
  // An unknown class answers 200 with {}, so the body is what says it exists.
  const ok = await comfyFetch(`/object_info/${REBALANCE_NODE}`, undefined, 8000)
    .then(async r => r.ok && Object.keys(await r.json() as object).length > 0).catch(() => false)
  rebalanceCache = { at: Date.now(), ok }
  return ok
}

/** The inpainting patch a style was trained with, by filename; '' for a style without one. */
export function styleInpaintPatch(style: string): string {
  if (!style.startsWith(WORKFLOW_PREFIX)) return ''
  return BUILTIN_WORKFLOWS[style.slice(WORKFLOW_PREFIX.length)]?.inpaintPatch ?? ''
}

/** What the Best preset draws a style with. See `best`. */
export function styleBest(style: string): { steps?: number; pixels?: number } {
  if (!style.startsWith(WORKFLOW_PREFIX)) return {}
  return BUILTIN_WORKFLOWS[style.slice(WORKFLOW_PREFIX.length)]?.best ?? {}
}

/** The canvas a style draws cleanly at, in pixels; 0 = no limit. See `nativePixels`. */
function styleNativePixels(style: string): number {
  if (!style.startsWith(WORKFLOW_PREFIX)) return 0
  return BUILTIN_WORKFLOWS[style.slice(WORKFLOW_PREFIX.length)]?.nativePixels ?? 0
}

/** The side range a style was made for, or null for none. See `sideRange`. */
export function styleSideRange(style: string): [number, number] | null {
  if (!style.startsWith(WORKFLOW_PREFIX)) return null
  return BUILTIN_WORKFLOWS[style.slice(WORKFLOW_PREFIX.length)]?.sideRange ?? null
}

/**
 * Scale a size, keeping its shape, until its short side is at least the
 * style's minimum and its long side at most its maximum (the maximum wins
 * for a shape too long to satisfy both). Snapped down to `multipleOf`.
 */
export function fitSideRange(
  size: { width: number; height: number }, style: string, multipleOf = 16,
): { width: number; height: number } {
  const range = styleSideRange(style)
  if (!range) return size
  const [lo, hi] = range
  const short = Math.min(size.width, size.height)
  const long = Math.max(size.width, size.height)
  let k = 1
  if (short < lo) k = lo / short
  if (long * k > hi) k = hi / long
  if (k === 1) return size
  const mult = Math.max(8, Math.round(multipleOf / 8) * 8)
  const snap = (n: number) => Math.max(mult, Math.round(n * k / mult) * mult)
  return { width: snap(size.width), height: snap(size.height) }
}

const NATIVE_UPSCALER = '4x-UltraSharpV2.safetensors'
/** A render bigger than this much over the native size is drawn small and enlarged. */
const NATIVE_SLACK = 1.15

function drawsSmallAndEnlarges(job: ImageJob): boolean {
  const native = styleNativePixels(job.model)
  return !!native && !job.source && job.width * job.height > native * NATIVE_SLACK
}

/** A model tuned for adult clips: only ever chosen by hand, never by the voice tools. */
export function styleIsAdult(style: string): boolean { return style === 'wf:minimax-h3-eros' }

/** The built-in animating style's id (whether or not its files are installed). */
export function animatorStyleId(): string {
  const id = Object.keys(BUILTIN_WORKFLOWS).find(k => BUILTIN_WORKFLOWS[k]?.animates)
  return id ? WORKFLOW_PREFIX + id : ''
}

/** The video model last asked for from text, so a spoken make_video uses the same one. In memory only. */
let lastTextVideo = ''
export function lastTextVideoStyle(): string { return lastTextVideo }

/** True for an animating style that can make a clip from text alone: see `textVideo`. */
export function styleTextVideo(style: string): boolean {
  if (!style.startsWith(WORKFLOW_PREFIX)) return false
  return BUILTIN_WORKFLOWS[style.slice(WORKFLOW_PREFIX.length)]?.textVideo === true
}

/** True for a style that turns a picture into a short clip: see `animates`. */
export function styleAnimates(style: string): boolean {
  if (!style.startsWith(WORKFLOW_PREFIX)) return false
  return BUILTIN_WORKFLOWS[style.slice(WORKFLOW_PREFIX.length)]?.animates === true
}

/** True for a style that upscales a picture: source in, no prompt, ×4 out. */
export function styleUpscales(style: string): boolean {
  if (!style.startsWith(WORKFLOW_PREFIX)) return false
  return BUILTIN_WORKFLOWS[style.slice(WORKFLOW_PREFIX.length)]?.upscales === true
}

/**
 * True for the Anima family (base, aesthetic, turbo, the 2.9B preview).
 *
 * `promptStyle: 'mixed'` is what marks one — the field exists for Anima and
 * nothing else carries it. Not a test on the id: `anima` is also the start of
 * other names (Animagine was an SDXL checkpoint with a CLIP encoder).
 */
export function styleIsAnima(style: string): boolean {
  return stylePromptStyle(style) === 'mixed'
}

/**
 * The longest prompt, negative or prefix a style is handed, in characters.
 *
 * MAX_PROMPT for every style except Anima, which has no limit. The cap was set
 * for CLIP, which reads a prompt 77 tokens at a time and weights the front of
 * it, so the tail of a long prompt is tokens spent on very little. Anima reads
 * its prompt with Qwen-3 0.6B, a language model with a context far longer than
 * any prompt, and its guide asks for tags plus sentences of at least two — on
 * Anima the cap only ever cut real words off the end, the part the user typed
 * last. The same limit is handed to the improver and the redraw composer, so a
 * long rewrite for Anima is kept rather than refused for its length.
 */
export function promptLimit(style: string): number {
  if (styleIsAnima(style)) return Infinity
  // A model with a word budget is cut by words in the improver; the character
  // cap only has to stay out of the way of a prompt that fits it (a long
  // English word is ~8 characters with its space).
  const len = stylePromptLength(style)
  if (len?.unit === 'words') return Math.max(MAX_PROMPT, len.max * 9)
  return MAX_PROMPT
}

/** How long a prompt a style reads well, or undefined for "MAX_PROMPT characters". */
export function stylePromptLength(style: string): PromptLength | undefined {
  if (!style.startsWith(WORKFLOW_PREFIX)) return undefined
  return BUILTIN_WORKFLOWS[style.slice(WORKFLOW_PREFIX.length)]?.promptLength
}

/** True for a style that edits an existing picture rather than drawing one. */
export function styleEdits(style: string): boolean {
  if (!style.startsWith(WORKFLOW_PREFIX)) return false
  return BUILTIN_WORKFLOWS[style.slice(WORKFLOW_PREFIX.length)]?.edits === true
}

/** True for a distilled style, whose step count is the model's, not a preference. */
export function styleIgnoresQuality(style: string): boolean {
  if (!style.startsWith(WORKFLOW_PREFIX)) return false
  return BUILTIN_WORKFLOWS[style.slice(WORKFLOW_PREFIX.length)]?.ignoresQuality === true
}

/** Workflow styles available: the built-ins plus any JSON on the cache volume. */
export function listWorkflowStyles(): { id: string; label: string }[] {
  const out = Object.entries(BUILTIN_WORKFLOWS).map(([id, w]) => ({ id: WORKFLOW_PREFIX + id, label: w.label }))
  try {
    const dir = path.join(process.env['CACHE_DIR'] ?? '/tmp/touchsphere-cache', 'workflows')
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.json')) continue
      const id = f.replace(/\.json$/, '')
      // txt2img.json is the OVERRIDE for the default checkpoint graph, not a
      // style of its own — listing it would offer the same thing twice.
      if (id === 'txt2img' || id in BUILTIN_WORKFLOWS) continue
      out.push({ id: WORKFLOW_PREFIX + id, label: id.replace(/[_-]+/g, ' ') })
    }
  } catch { /* no workflows directory */ }
  return out
}

/**
 * A style's human name — "Anima Turbo v1.1" rather than `wf:anima-turbo-v1.1`.
 *
 * Falls back to the id, which for a plain checkpoint IS the name anyone would
 * recognise (the .safetensors filename they installed), and for an unknown
 * `wf:` id is at least the truth rather than a blank.
 */
export function styleLabel(style: string): string {
  if (!style) return ''
  if (!style.startsWith(WORKFLOW_PREFIX)) return style
  const id = style.slice(WORKFLOW_PREFIX.length)
  return BUILTIN_WORKFLOWS[id]?.label ?? id.replace(/[_-]+/g, ' ')
}

/** The graph for a `wf:` style, or null if there isn't one by that name. */
function workflowGraph(id: string): ComfyGraph | null {
  const builtin = BUILTIN_WORKFLOWS[id]
  if (builtin) return structuredClone(builtin.graph)
  try {
    const p = path.join(process.env['CACHE_DIR'] ?? '/tmp/touchsphere-cache', 'workflows', `${id}.json`)
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8')) as ComfyGraph
    if ('nodes' in parsed || 'links' in parsed) {
      throw new Error('this looks like a UI workflow — re-export it with "Save (API Format)"')
    }
    return parsed
  } catch (err) {
    console.error(`[image] workflow "${id}" unusable: ${err instanceof Error ? err.message : err}`)
    return null
  }
}

function workflowPath(): string {
  return process.env['COMFYUI_WORKFLOW']
    ?? path.join(process.env['CACHE_DIR'] ?? '/tmp/touchsphere-cache', 'workflows', 'txt2img.json')
}

/** The user's workflow if they've supplied one, else the built-in default. */
function baseGraph(): ComfyGraph {
  const p = workflowPath()
  try {
    if (!fs.existsSync(p)) return structuredClone(BUILTIN_GRAPH)
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8')) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not an object')
    }
    const graph = parsed as ComfyGraph
    // The UI's "Save" export is nested under `nodes`/`links`; the API export is
    // flat. Catching it here turns a bare 400 from ComfyUI into a sentence that
    // says what to do.
    if ('nodes' in graph || 'links' in graph) {
      throw new Error('this looks like a UI workflow — re-export it with "Save (API Format)"')
    }
    console.log(`[image] using custom workflow ${p} (${Object.keys(graph).length} nodes)`)
    return graph
  } catch (err) {
    console.error(`[image] ignoring ${p}: ${err instanceof Error ? err.message : err}`)
    return structuredClone(BUILTIN_GRAPH)
  }
}

/** First node id whose class_type is in `classes`, or null. */
function findNode(graph: ComfyGraph, classes: string[]): string | null {
  for (const [id, node] of Object.entries(graph)) {
    if (node && typeof node === 'object' && classes.includes(node.class_type)) return id
  }
  return null
}

/**
 * Follow a sampler's conditioning link back to the text node it came from.
 *
 * A sampler's `positive` does not always land straight on a CLIPTextEncode.
 * Any model family that carries guidance IN the conditioning puts a node in
 * between - FLUX has `FluxGuidance`, and its negative is a
 * `ConditioningZeroOut` of the positive rather than a second prompt at all.
 * Stopping at the first hop, which is what this used to do, made every FLUX
 * graph fail with "positive prompt does not reach a text node", and meant no
 * FLUX workflow anyone exported themselves could be dropped on the volume.
 *
 * Depth-limited because a workflow is user-supplied data: a cycle in one must
 * come back as null rather than hang the render thread.
 */
/**
 * The node whose `steps` input is the step count: the sampler itself for a
 * KSampler, or — for a SamplerCustom, which takes its schedule as `sigmas` —
 * the scheduler node that link leads to (FLUX.2's Flux2Scheduler). Null when
 * neither declares one.
 */
function stepsNodeOf(graph: ComfyGraph, samplerId: string | null): string | null {
  if (!samplerId || !graph[samplerId]) return null
  const inputs = graph[samplerId]!.inputs
  if ('steps' in inputs) return samplerId
  const sig = inputs['sigmas']
  const id = Array.isArray(sig) && typeof sig[0] === 'string' ? sig[0] : null
  return id && graph[id] && 'steps' in graph[id]!.inputs ? id : null
}

function conditioningText(graph: ComfyGraph, start: unknown): string | null {
  // A link is [node id, output slot]. The slot matters only at a node that
  // passes a positive AND a negative through (FLUX 3's ReferenceMultiLatent):
  // its output 0 is the positive it was given and output 1 the negative.
  let link: unknown[] | null = Array.isArray(start) ? start : typeof start === 'string' ? [start, 0] : null
  for (let hop = 0; link && hop < 8; hop++) {
    const [id, slot] = link
    const node = typeof id === 'string' ? graph[id] : undefined
    if (!node) return null
    // CLIPTextEncode says `text`; Qwen's image-edit encoder says `prompt`.
    if ('text' in node.inputs || 'prompt' in node.inputs) return id as string
    // Every single conditioning passthrough names its upstream input
    // `conditioning`; a pair passthrough names them `positive`/`negative`.
    const up = node.inputs['conditioning']
      ?? (slot === 1 && 'negative' in node.inputs ? node.inputs['negative'] : node.inputs['positive'])
    link = Array.isArray(up) && typeof up[0] === 'string' ? up : null
  }
  return null
}

/**
 * Patch the prompt, size and seed into whatever graph we've got.
 *
 * Located by CLASS, not by hardcoded node id, so a workflow someone exported
 * themselves keeps working — their KSampler is rarely node "3". The two text
 * boxes are the interesting case: both are CLIPTextEncode and nothing in the
 * node says which is the negative one, so they're resolved through the
 * sampler's own `positive`/`negative` links, which is the only place that
 * distinction actually exists.
 */
/**
 * A sampler the GPU box does not have becomes `euler` rather than a failed
 * render. A style may ask for its author's recommended sampler (Anima base's
 * er_sde) and ComfyUI validates sampler_name against its own list — an older
 * build fails the whole job with a bare "value not in list" naming a sampler
 * the user never chose. The list is asked for once and kept, since it changes
 * only when ComfyUI is updated, and a box that cannot be asked keeps the
 * graph as it is (the render will then say what is missing, which is the
 * honest outcome when nothing can be checked).
 */
let knownSamplers: Set<string> | null = null
let knownSchedulers: Set<string> | null = null

/** The sampler and scheduler names this ComfyUI accepts, for the Animate settings' pickers. Empty when it cannot be asked. */
export async function samplerChoices(): Promise<{ samplers: string[]; schedulers: string[] }> {
  const ask = (k: string) => loaderOptions('KSampler', k).catch(() => [] as string[])
  const [samplers, schedulers] = await Promise.all([ask('sampler_name'), ask('scheduler')])
  return { samplers, schedulers }
}
async function ensureSamplers(graph: ComfyGraph, job: ImageJob): Promise<void> {
  if (!knownSamplers) {
    try {
      const list = await loaderOptions('KSampler', 'sampler_name')
      if (list.length > 0) knownSamplers = new Set(list)
    } catch { /* checked next time */ }
  }
  if (!knownSchedulers) {
    try {
      const list = await loaderOptions('KSampler', 'scheduler')
      if (list.length > 0) knownSchedulers = new Set(list)
    } catch { /* checked next time */ }
  }
  for (const node of Object.values(graph)) {
    if (node.class_type !== 'KSampler' && node.class_type !== 'KSamplerAdvanced') continue
    const sched = node.inputs['scheduler']
    if (knownSchedulers && typeof sched === 'string' && !knownSchedulers.has(sched)) {
      console.warn(`[image] scheduler "${sched}" is not on this ComfyUI — using simple for job ${job.id}`)
      node.inputs['scheduler'] = 'simple'
      job.detail = `${job.detail ? job.detail + ' ' : ''}(This ComfyUI has no "${sched}" scheduler, so simple was used.)`
    }
    if (!knownSamplers) continue
    const want = node.inputs['sampler_name']
    if (typeof want !== 'string' || knownSamplers.has(want)) continue
    console.warn(`[image] sampler "${want}" is not on this ComfyUI — using euler for job ${job.id}`)
    node.inputs['sampler_name'] = 'euler'
    job.detail = `${job.detail ? job.detail + ' ' : ''}(This ComfyUI has no "${want}" sampler, so euler was used.)`
  }
}

/**
 * Whether an edit instruction is about the WHOLE picture rather than a part of
 * it: time of day, light, weather, season, background, or the art style. Read
 * by buildGraph to bypass Ideogram's snapback, which only suits local edits.
 */
export function wholeSceneEdit(prompt: string): boolean {
  const p = prompt.toLowerCase()
  return /\b(night|night-?time|daytime|sunset|sunrise|dawn|dusk|twilight|golden hour|lighting|relight|light(?:er|en)|dark(?:er|en)|brighter|moonlight|sunlight|weather|rain(?:y|ing)?|snow(?:y|ing)?|fog(?:gy)?|mist|storm|season|winter|summer|autumn|spring|background|backdrop|sky|scenery|setting|style|watercolou?r|oil painting|pixel art|sketch|photo(?:graph|realistic)?|realistic|cartoon|anime|ghibli|manga|colou?r grad\w*|tone|mood|atmosphere|whole|entire|everything|overall)\b/.test(p)
}

function buildGraph(job: ImageJob, sourceName = '', maskName = ''): ComfyGraph {
  // A `wf:` style brings its own whole graph (Anima, or one the user dropped in);
  // anything else is a checkpoint name patched into the default txt2img graph.
  const isWorkflow = job.model.startsWith(WORKFLOW_PREFIX)
  let graph = isWorkflow
    ? workflowGraph(job.model.slice(WORKFLOW_PREFIX.length))
    : baseGraph()
  if (!graph) throw new Error(`the "${job.model}" style is not installed on this server`)

  // A clip: the picture is the first frame, the prompt is the motion, and the
  // size, length and seed go to the nodes that own them. Patched here and
  // returned, because nothing below (prefix/booster joins aside) applies.
  if (styleAnimates(job.model)) {
    // Text to video: the same graph with the first frame taken out.
    if (!sourceName) {
      if (!styleTextVideo(job.model)) throw new Error('animating needs a picture to start from')
      graph = textOnlyClip(graph)
    }
    const loadId = findNode(graph, ['LoadImage'])
    const k6 = findNode(graph, ['Kandinsky6Sampler'])
    if (k6) {
      // Kandinsky: two captions (picture and sound) on the positive encode,
      // the size and length on its empty latent and on the picture's scale.
      if (sourceName) {
        if (!loadId) throw new Error("this animating style's workflow has no LoadImage node")
        graph[loadId]!.inputs['image'] = sourceName
      }
      const text = splitKandinskyPrompt(joinPrefix(job.prefix, joinPrompt(job.prompt || 'gentle natural motion', job.optimizations)))
      const sampler = graph[k6]!.inputs
      // Through the reference node (output 0 its positive, 1 its negative) to
      // the encode: Kandinsky's encoder says video_caption, not text.
      const encodeOf = (start: unknown): string | null => {
        let link = start
        for (let hop = 0; hop < 6 && Array.isArray(link) && typeof link[0] === 'string'; hop++) {
          const node = graph![link[0]]
          if (!node) return null
          if (node.class_type === 'Kandinsky6TextEncode') return link[0]
          link = link[1] === 1 && 'negative' in node.inputs ? node.inputs['negative'] : node.inputs['positive']
        }
        return null
      }
      const posId = encodeOf(sampler['positive'])
      const negId = encodeOf(sampler['negative'])
      for (const node of Object.values(graph)) {
        if (node.class_type === 'Kandinsky6EmptyLatent' || node.class_type === 'ImageScale') {
          node.inputs['width'] = job.width
          node.inputs['height'] = job.height
        }
        if (node.class_type === 'Kandinsky6EmptyLatent') node.inputs['length'] = k6Frames(job.seconds ?? K6_MAX_SECONDS)
      }
      if (posId) {
        graph[posId]!.inputs['video_caption'] = text.video || 'gentle natural motion'
        graph[posId]!.inputs['audio_caption'] = text.audio
      }
      if (negId && negId !== posId) {
        graph[negId]!.inputs['video_caption'] = joinPrefix(job.negativePrefix, job.negative)
        graph[negId]!.inputs['audio_caption'] = ''
      }
      sampler['seed'] = job.seed
      if (job.anim) applyAnimSettings(graph, job.anim)
      return graph
    }
    const h3 = findNode(graph, ['MiniMaxH3ImageToVideo'])
    if (h3) {
      // H3: the prompt lives in its own node (it encodes the text with the
      // first frame), the seed in RandomNoise, the length in frames at 24 fps.
      if (sourceName) {
        if (!loadId) throw new Error("this animating style's workflow has no LoadImage node")
        graph[loadId]!.inputs['image'] = sourceName
      }
      const n = graph[h3]!.inputs
      n['width'] = job.width
      n['height'] = job.height
      n['prompt'] = joinPrefix(job.prefix, joinPrompt(job.prompt || 'gentle natural motion', job.optimizations))
      n['length'] = h3Frames(job.seconds ?? DEFAULT_SECONDS)
      for (const node of Object.values(graph)) {
        if (node.class_type === 'RandomNoise') node.inputs['noise_seed'] = job.seed
      }
      if (job.anim) applyAnimSettings(graph, job.anim)
      return graph
    }
    const i2v = findNode(graph, ['WanImageToVideo'])
    if (!loadId || !i2v) throw new Error("this animating style's workflow has no LoadImage or WanImageToVideo node")
    graph[loadId]!.inputs['image'] = sourceName
    const wan = graph[i2v]!.inputs
    wan['width'] = job.width
    wan['height'] = job.height
    const posId = conditioningText(graph, [i2v, 0])
    const negId = conditioningText(graph, [i2v, 1])
    if (posId) graph[posId]!.inputs['text'] = joinPrefix(job.prefix, joinPrompt(job.prompt || 'gentle natural motion', job.optimizations))
    if (negId && negId !== posId) graph[negId]!.inputs['text'] = joinPrefix(job.negativePrefix, job.negative)
    for (const node of Object.values(graph)) {
      if (!/KSampler|SamplerCustom/.test(node.class_type)) continue
      if ('noise_seed' in node.inputs) node.inputs['noise_seed'] = job.seed
      if ('seed' in node.inputs) node.inputs['seed'] = job.seed
    }
    if (job.anim) applyAnimSettings(graph, job.anim)
    // One segment's graph; renderClip() splits it into its passes and segments.
    wan['length'] = clipFrames(segmentPlan(job.seconds ?? DEFAULT_SECONDS, job.anim?.shotSeconds)[0]!)
    return graph
  }

  // An upscaler: two nodes and a save. No sampler to seed, no text to write,
  // no size to set — the only patch is the picture going in.
  if (styleUpscales(job.model)) {
    if (!sourceName) throw new Error('an upscaler needs a picture to work from')
    const loadId = findNode(graph, ['LoadImage'])
    if (!loadId) throw new Error("this upscaling style's workflow has no LoadImage node")
    graph[loadId]!.inputs['image'] = sourceName
    return graph
  }

  const samplerId = findNode(graph, ['KSampler', 'KSamplerAdvanced', 'SamplerCustom'])
  if (!samplerId) throw new Error('workflow has no KSampler node')
  const sampler = graph[samplerId]!

  // Krea 2 prompt rebalance: the node goes on the sampler's POSITIVE link
  // only. Turbo's negative is a ConditioningZeroOut of the positive and would
  // be zero either way; Raw's real negative is left as written.
  if (job.rebalance && Array.isArray(sampler.inputs['positive'])) {
    graph['touchsphere_rebalance'] = {
      class_type: REBALANCE_NODE,
      inputs: {
        conditioning: sampler.inputs['positive'],
        preset: 'custom',
        per_layer_weights: job.rebalance.weights.join(', '),
        multiplier: job.rebalance.multiplier,
        renormalize: job.rebalance.renormalize,
      },
    }
    sampler.inputs['positive'] = ['touchsphere_rebalance', 0]
  }

  // KSamplerAdvanced calls it noise_seed; SamplerCustom too. Set whichever
  // key the node actually declares rather than adding a bogus one.
  if ('seed' in sampler.inputs) sampler.inputs['seed'] = job.seed
  if ('noise_seed' in sampler.inputs) sampler.inputs['noise_seed'] = job.seed
  // Job steps win; COMFYUI_STEPS is the fallback for a server with no UI choice.
  const steps = job.steps > 0 ? job.steps : STEPS
  const stepsAt = stepsNodeOf(graph, samplerId)
  if (steps > 0 && stepsAt) graph[stepsAt]!.inputs['steps'] = steps
  // A scheduler that shifts by resolution (Ideogram4Scheduler, Flux2Scheduler)
  // is told the size it is scheduling for, or the shift is computed for its
  // template's default and the picture comes out under- or over-cooked.
  if (stepsAt && stepsAt !== samplerId) {
    const sched = graph[stepsAt]!.inputs
    if ('width' in sched && job.width > 0) sched['width'] = job.width
    if ('height' in sched && job.height > 0) sched['height'] = job.height
  }
  // cfg is only ever set when someone explicitly asked for one. Left alone the
  // graph keeps its own value, which for a style like Anima is the model
  // author's number and not something to overwrite with a house default.
  //
  // For a guidance-distilled style that number is NOT the sampler's cfg. FLUX
  // samples at cfg 1 and carries its guidance in the conditioning, so the knob
  // labelled Guidance has to land on the FluxGuidance node; writing it to the
  // sampler instead would switch on true classifier-free guidance against a
  // negative the model never had, which costs twice the time for a worse
  // picture. Same principle as `ignoresQuality`: a control must drive the thing
  // its label names, or say it doesn't apply.
  const guidanceId = findNode(graph, ['FluxGuidance'])
  if (job.cfg > 0) {
    if (guidanceId) graph[guidanceId]!.inputs['guidance'] = job.cfg
    else if ('cfg' in sampler.inputs) sampler.inputs['cfg'] = job.cfg
  }

  const link = (key: string): string | null => {
    const v = sampler.inputs[key]
    return Array.isArray(v) && typeof v[0] === 'string' ? v[0] : null
  }
  const posId = conditioningText(graph, sampler.inputs['positive'])
  const negId = conditioningText(graph, sampler.inputs['negative'])
  // An instruction-tuned style (Lumina) has to be addressed in the format it
  // was trained on, so its system line goes in front of what the user asked
  // for. Empty for every other style, which is why this is a plain concat
  // rather than a branch.
  // No style lookup here any more: startImage() resolved the four text fields
  // against the user's overrides when the job was queued, and re-deriving them
  // from the style at render time would quietly ignore every one of them.
  const textKey = (id: string): 'text' | 'prompt' | null =>
    graph[id] ? ('text' in graph[id]!.inputs ? 'text' : 'prompt' in graph[id]!.inputs ? 'prompt' : null) : null
  const posKey = posId ? textKey(posId) : null
  if (posId && posKey) {
    // prefix + what was asked for + booster, in that order. The booster goes
    // LAST rather than into the prefix because the prefix is where a model's
    // card puts its own documented lead-in — Lumina's instruction line has to
    // be first, and NoobAI's quality ladder is specified as a prefix — so the
    // user's "always add this" has to be a third position, not a fight with
    // either of them.
    graph[posId]!.inputs[posKey] = joinPrefix(job.prefix, joinPrompt(job.prompt, job.optimizations))
  } else {
    throw new Error("workflow's positive prompt does not reach a text node")
  }
  // `negId !== posId` is load-bearing, not defensive. A style whose negative is
  // a ConditioningZeroOut of the POSITIVE (FLUX) resolves both links to the one
  // text node, and writing the negative there would replace the prompt with the
  // negative and draw a picture of everything the user didn't want. A negative
  // that is inert in the graph stays inert.
  const negKey = negId ? textKey(negId) : null
  if (negId && negId !== posId && negKey) {
    graph[negId]!.inputs[negKey] = joinPrefix(job.negativePrefix, job.negative)
  }

  if (job.group?.regions && job.group.regions.length >= 2 && posId && posKey) addRegions(graph, samplerId, posId, posKey, job)

  const latentId = findNode(graph, ['EmptyLatentImage', 'EmptySD3LatentImage', 'EmptyFlux2LatentImage', 'EmptyLatentImageAdvanced'])
  if (latentId) {
    graph[latentId]!.inputs['width'] = job.width
    graph[latentId]!.inputs['height'] = job.height
    graph[latentId]!.inputs['batch_size'] = 1
  }
  // A model patch whose shift is worked out from the size (ModelSamplingFlux,
  // Krea 2 Raw's) is told the size the job renders at, redraws included,
  // the same as the schedulers above.
  for (const node of Object.values(graph)) {
    if (node.class_type !== 'ModelSamplingFlux') continue
    if (job.width > 0) node.inputs['width'] = job.width
    if (job.height > 0) node.inputs['height'] = job.height
  }

  // ── Redraw: start from a picture instead of from noise ──
  //
  // This is plain img2img, and it works on every model this app can select
  // rather than being an Anima feature: the source is encoded to a latent, the
  // sampler starts from that instead of from an empty one, and `denoise` says
  // how much of it to throw away. ComfyUI's own Anima template ships the same
  // thing behind a "Load Image" switch node — the same kind of switch the turbo
  // LoRA was behind, and flattened away for the same reason.
  //
  // Spliced by REWIRING, exactly like the turbo LoRA: whatever fed the sampler's
  // `latent_image` is replaced, and the empty latent above is left in place but
  // unreferenced, so ComfyUI never executes it. The VAE is found by following
  // the VAEDecode's own `vae` link rather than by hunting for a loader class,
  // because that link is the only place in a graph that says which VAE this
  // pipeline actually uses — the same reasoning as resolving the two
  // CLIPTextEncode boxes through the sampler's positive/negative links.
  if (sourceName && styleEdits(job.model)) {
    // An edit style brings its own LoadImage, wired through whatever the model
    // needs between it and the sampler (Kontext: a scale node, an encode and a
    // ReferenceLatent into the conditioning). Splicing the generic img2img
    // pair in here would hand the sampler the source twice and set a denoise
    // the model was not trained for — so the ONLY patch is the filename.
    const loadId = findNode(graph, ['LoadImage'])
    if (!loadId) throw new Error("this editing style's workflow has no LoadImage node to put the picture in")
    graph[loadId]!.inputs['image'] = sourceName
    // An editor that fits the source itself through an ImageScale (Ideogram)
    // is fitted to the size startImage() settled on, so the reference latent,
    // the scheduler and the snapback all work at one size.
    for (const node of Object.values(graph)) {
      const from = node.inputs['image']
      if (node.class_type !== 'ImageScale' || !Array.isArray(from) || from[0] !== loadId) continue
      if (job.width > 0) node.inputs['width'] = job.width
      if (job.height > 0) node.inputs['height'] = job.height
    }
    // Ideogram's snapback puts back every pixel the edit changed by less than
    // its threshold. Right for "make the jacket red", wrong for an edit of the
    // whole picture: a relight, night, weather, a new background or another
    // art style shifts most pixels only a little, so the snapback restores a
    // patchwork of them and the result comes back blotchy and half-edited.
    // ComfyUI's own Ideogram notes say to bypass it for large-area edits;
    // this does that when the instruction is about the whole scene.
    if (wholeSceneEdit(job.prompt)) {
      for (const node of Object.values(graph)) {
        if (node.class_type !== 'SaveImage') continue
        const from = node.inputs['images']
        const src = Array.isArray(from) && typeof from[0] === 'string' ? graph[from[0]] : undefined
        if (src?.class_type === 'Ideogram46Snapback' && Array.isArray(src.inputs['image'])) {
          node.inputs['images'] = src.inputs['image']
          job.snapback = false
        }
      }
    }
  } else if (sourceName) {
    const decodeId = findNode(graph, ['VAEDecode', 'VAEDecodeTiled'])
    const vae = decodeId ? graph[decodeId]!.inputs['vae'] : undefined
    if (!Array.isArray(vae)) {
      throw new Error("workflow's VAE could not be found, so it cannot redraw an existing picture")
    }
    // Names, not numbers: node ids are object keys and a numeric one could
    // collide with a node in someone's own workflow.
    const loadId = 'touchsphere_source_image'
    const encId  = 'touchsphere_source_latent'
    // `image` is LoadImage's only real input — the `upload` key ComfyUI's own
    // exports carry is a frontend widget hint, not something /prompt reads.
    graph[loadId] = { class_type: 'LoadImage', inputs: { image: sourceName } }
    // Fit the source to the size startImage() settled on — the style's
    // megapixel budget at the source's own shape — before it is encoded, so the
    // model works at the resolution it was trained at rather than at whatever
    // a phone camera produced. Skipped when the numbers already agree, which
    // is the case for redrawing one of this app's own renders at the same
    // budget. `center` crop rather than `disabled`: the budget size is snapped
    // to the grid, so the aspect is off by a few pixels, and a crop of those
    // beats a stretch of them.
    let pixels: [string, number] = [loadId, 0]
    if (job.sourceWidth > 0 && (job.width !== job.sourceWidth || job.height !== job.sourceHeight)) {
      const scaleId = 'touchsphere_source_scale'
      graph[scaleId] = {
        class_type: 'ImageScale',
        inputs: { image: pixels, upscale_method: 'lanczos', width: job.width, height: job.height, crop: 'center' },
      }
      pixels = [scaleId, 0]
    }
    graph[encId]  = { class_type: 'VAEEncode', inputs: { pixels, vae } }
    sampler.inputs['latent_image'] = [encId, 0]

    // ── Change only the marked part ──
    //
    // Inpainting, on any model this app can select, by three additions to the
    // img2img graph above rather than a separate one:
    //
    //   1. SetLatentNoiseMask tells the sampler which latent cells it may
    //      change; the rest are held to the source at every step. The mask is
    //      grown a few pixels with tapered corners so the seam is blended
    //      rather than cut.
    //   2. DifferentialDiffusion is patched onto the model so a soft mask edge
    //      means a soft handover, not a hard one. It is a model patch, so the
    //      turbo LoRA splice further down wraps it correctly.
    //   3. ImageCompositeMasked pastes the decoded result back over the ORIGINAL
    //      pixels through the same mask, so everything outside it is not
    //      "barely changed" but byte-identical. The VAE round-trip alone would
    //      shift every unmasked pixel slightly, which reads as the whole picture
    //      having been touched.
    //
    // The mask arrives as a PNG the size of the SOURCE (white = change), so it
    // is scaled to the render size with the same crop the source got, and read
    // through ImageToMask on the red channel.
    if (maskName) {
      const mLoadId = 'touchsphere_mask_image'
      graph[mLoadId] = { class_type: 'LoadImage', inputs: { image: maskName } }
      let maskImg: [string, number] = [mLoadId, 0]
      if (job.sourceWidth > 0 && (job.width !== job.sourceWidth || job.height !== job.sourceHeight)) {
        graph['touchsphere_mask_scale'] = {
          class_type: 'ImageScale',
          // Bilinear, not nearest: a segmenter's outline scaled nearest-exact
          // arrives as a staircase, and the staircase is what the seam shows.
          inputs: { image: maskImg, upscale_method: 'bilinear', width: job.width, height: job.height, crop: 'center' },
        }
        maskImg = ['touchsphere_mask_scale', 0]
      }
      graph['touchsphere_mask'] = { class_type: 'ImageToMask', inputs: { image: maskImg, channel: 'red' } }
      // Two masks from one outline. The GROWN one (a few pixels out, rounded)
      // is what the sampler may paint — a little past the found edge, so a
      // new garment can reach its own outline. The FEATHERED one (the grown
      // mask blurred) is what the paste-back uses, so the handover from new
      // pixels to original is a gradient rather than a cut; a hard edge here
      // read as a jagged seam around the neck on the first anime test.
      graph['touchsphere_mask_soft'] = {
        class_type: 'GrowMask',
        inputs: { mask: ['touchsphere_mask', 0], expand: 10, tapered_corners: true },
      }
      graph['touchsphere_mask_soft_img'] = { class_type: 'MaskToImage', inputs: { mask: ['touchsphere_mask_soft', 0] } }
      graph['touchsphere_mask_blur'] = {
        class_type: 'ImageBlur',
        inputs: { image: ['touchsphere_mask_soft_img', 0], blur_radius: 9, sigma: 4.5 },
      }
      graph['touchsphere_mask_feather'] = { class_type: 'ImageToMask', inputs: { image: ['touchsphere_mask_blur', 0], channel: 'red' } }
      const modelLink = sampler.inputs['model']
      if (Array.isArray(modelLink)) {
        graph['touchsphere_diff'] = { class_type: 'DifferentialDiffusion', inputs: { model: modelLink } }
        sampler.inputs['model'] = ['touchsphere_diff', 0]
      }
      //   4. The model's OWN inpainting patch, on a style that has one and a
      //      box that has the file (run() resolved `job.inpaintPatch`). The
      //      three additions above only tell the sampler WHERE it may paint;
      //      what it paints there is guessed from the prompt and whatever of
      //      the surroundings leaks through the latent. Anima's ControlNet-
      //      LLLite inpainting patch shows the model the source with the part
      //      blacked out plus the mask, so the new pixels are drawn to fit
      //      their neighbours. Wired as ComfyUI's own
      //      image_anima_lllite_image_inpainting template does — ModelPatchLoader
      //      → AnimaLLLiteApply on the model — and fed the render-size source
      //      and the GROWN mask, so the patch and the latent mask agree on where
      //      the edge is. The node blacks out the region itself (the file's
      //      `lllite.inpaint_masked_input` metadata) and scales both inputs to
      //      the latent's size, so nothing is pre-cropped here. Kept on the
      //      img2img latent rather than the template's empty one: the model
      //      card recommends img2img with a mask, "otherwise the colors may
      //      shift". Goes on AFTER DifferentialDiffusion and BEFORE the turbo
      //      LoRA splice further down, which wraps whatever is on the model
      //      link — the template's own order (UNET → LLLite → LoRA).
      if (job.inpaintPatch && Array.isArray(sampler.inputs['model'])) {
        graph['touchsphere_inpaint_patch'] = { class_type: 'ModelPatchLoader', inputs: { name: job.inpaintPatch } }
        graph['touchsphere_inpaint_apply'] = {
          class_type: 'AnimaLLLiteApply',
          inputs: {
            model: sampler.inputs['model'],
            model_patch: ['touchsphere_inpaint_patch', 0],
            image: pixels,
            mask: ['touchsphere_mask_soft', 0],
            strength: 1, start_percent: 0, end_percent: 1,
          },
        }
        sampler.inputs['model'] = ['touchsphere_inpaint_apply', 0]
      }
      graph['touchsphere_masked_latent'] = {
        class_type: 'SetLatentNoiseMask',
        inputs: { samples: [encId, 0], mask: ['touchsphere_mask_soft', 0] },
      }
      sampler.inputs['latent_image'] = ['touchsphere_masked_latent', 0]

      // Whatever the graph saves, save the composite instead.
      const saveId = findNode(graph, ['SaveImage', 'PreviewImage'])
      if (saveId && Array.isArray(graph[saveId]!.inputs['images'])) {
        graph['touchsphere_composite'] = {
          class_type: 'ImageCompositeMasked',
          inputs: {
            destination: pixels,
            source: graph[saveId]!.inputs['images'],
            x: 0, y: 0, resize_source: false,
            mask: ['touchsphere_mask_feather', 0],
          },
        }
        graph[saveId]!.inputs['images'] = ['touchsphere_composite', 0]
      }
    }

    // KSamplerAdvanced has no denoise input — it expresses the same idea as
    // start_at_step over a step count, which is a different conversation. Say so
    // rather than letting the render come back as an untouched copy.
    if ('denoise' in sampler.inputs) {
      sampler.inputs['denoise'] = job.denoise
    } else {
      throw new Error(
        `this workflow's ${sampler.class_type} has no denoise setting, so it cannot redraw a picture`,
      )
    }

    // ── Keep the pose: a ControlNet on the source's own edges ──
    //
    // The sampler is otherwise free to reinvent whatever is inside the mask,
    // and at any useful strength it does — a "pink jacket" over a lying
    // figure came back with the arm, the hand and the shoulder moved. Canny
    // edges of the source, fed through a ControlNet, hold every contour
    // where it is while the model decides what the surfaces are. Canny is a
    // core node, so no preprocessor pack is needed; on anime line art the
    // edge map IS the line art, which is the best case for it.
    //
    // Spliced by rewiring, like the LoRA: whatever fed the sampler's positive
    // and negative goes through ControlNetApplyAdvanced first. Only for a
    // graph with a CheckpointLoaderSimple — the SDXL family the installed
    // union model fits; Anima, Lumina and FLUX have their own architectures
    // and a mismatched ControlNet fails with a shape error, so they get the
    // redraw without it and the detail says so.
    if (job.controlnet && findNode(graph, ['CheckpointLoaderSimple', 'CheckpointLoader'])) {
      const pos = sampler.inputs['positive'], neg = sampler.inputs['negative']
      if (Array.isArray(pos) && Array.isArray(neg)) {
        // The control image: what the ControlNet is asked to hold.
        //   lines — the source's edges (core Canny). Holds everything,
        //           garments included; right for recolours and materials.
        //   body  — its depth map. Holds the volume and the pose while the
        //           surfaces are free; right for swapping or removing clothes.
        //   pose  — its skeleton. Holds only where the limbs are.
        if (job.hold === 'body' && job.depthCkpt) {
          graph['touchsphere_edges'] = {
            class_type: HOLD_NODES.body,
            inputs: { image: pixels, ckpt_name: job.depthCkpt, resolution: 1024 },
          }
        } else if (job.hold === 'pose' && job.poseDetector && job.poseEstimator) {
          graph['touchsphere_edges'] = {
            class_type: HOLD_NODES.pose,
            inputs: {
              image: pixels, detect_hand: 'enable', detect_body: 'enable', detect_face: 'enable',
              resolution: 1024, bbox_detector: job.poseDetector, pose_estimator: job.poseEstimator,
            },
          }
        } else {
          job.hold = 'lines'
          graph['touchsphere_edges'] = {
            class_type: 'Canny',
            inputs: { image: pixels, low_threshold: job.cannyLow, high_threshold: job.cannyHigh },
          }
        }
        graph['touchsphere_controlnet'] = {
          class_type: 'ControlNetLoader',
          inputs: { control_net_name: job.controlnet },
        }
        // A union model has to be told which of its heads to use.
        graph['touchsphere_controlnet_type'] = {
          class_type: 'SetUnionControlNetType',
          inputs: {
            control_net: ['touchsphere_controlnet', 0],
            type: job.hold === 'body' ? 'depth' : job.hold === 'pose' ? 'openpose' : 'canny/lineart/anime_lineart/mlsd',
          },
        }
        graph['touchsphere_controlnet_apply'] = {
          class_type: 'ControlNetApplyAdvanced',
          inputs: {
            positive: pos, negative: neg,
            control_net: ['touchsphere_controlnet_type', 0],
            image: ['touchsphere_edges', 0],
            // Firm early, released for the rest: the structure decides the
            // layout, the model decides the surfaces and the fine detail.
            // Both numbers are the user's (Settings → Drawing).
            strength: job.holdStrength, start_percent: 0, end_percent: job.holdEnd,
            vae,
          },
        }
        sampler.inputs['positive'] = ['touchsphere_controlnet_apply', 0]
        sampler.inputs['negative'] = ['touchsphere_controlnet_apply', 1]
      }
    } else if (job.controlnet) {
      job.controlnet = ''
    }
  }

  // Only a checkpoint style names a ckpt_name; a workflow style already has its
  // loaders wired and must not have a .safetensors filename forced into them.
  if (job.model && !isWorkflow) {
    const ckptId = findNode(graph, ['CheckpointLoaderSimple', 'CheckpointLoader'])
    if (ckptId) graph[ckptId]!.inputs['ckpt_name'] = job.model
  }

  // ── Turbo: splice a model-only LoRA in front of the sampler ──
  //
  // ComfyUI's Anima template ships this as a switch node the user flips in the
  // graph; flattening the graph for /prompt threw the switch away, so the
  // toggle rebuilds it. Inserted by REWIRING rather than by editing a loader:
  // whatever currently feeds the sampler's `model` input becomes the LoRA's
  // input, and the LoRA becomes the sampler's. That works the same whether the
  // model comes from a UNETLoader (Anima), a CheckpointLoaderSimple (SDXL) or
  // an existing LoRA stack in someone's own workflow.
  //
  // LoraLoaderModelOnly, not LoraLoader, because a text encoder that isn't CLIP
  // — Anima's is Qwen-3 — has no `clip` output to hand it, and the turbo LoRAs
  // these models ship are UNet-side anyway.
  if (job.lora) {
    const src = sampler.inputs['model']
    if (Array.isArray(src)) {
      // A name, not a number: node ids are object keys and a numeric one could
      // collide with a node the user's own workflow already has.
      const loraId = 'touchsphere_turbo_lora'
      graph[loraId] = {
        class_type: 'LoraLoaderModelOnly',
        inputs: { lora_name: job.lora, strength_model: job.loraStrength, model: src },
      }
      sampler.inputs['model'] = [loraId, 0]
    } else {
      console.warn(`[image] ${job.id}: sampler model input isn't a link, skipping the turbo LoRA`)
    }
  }

  hiresFix(graph, samplerId, latentId, job, sourceName)
  nativeSizeThenEnlarge(graph, latentId, job)

  // Without a SaveImage the render happens and produces nothing we can fetch —
  // a PreviewImage lands in `temp` and is not listed in history outputs.
  if (!findNode(graph, ['SaveImage'])) {
    throw new Error('workflow has no SaveImage node — a preview-only graph produces nothing to download')
  }
  return graph
}

const NATIVE_RESIZE = 'touchsphere_native_resize'

/**
 * For a style with `nativePixels`: draw the latent at that budget in the
 * requested shape, then enlarge the decoded picture to the requested size
 * (UltraSharp ×4, then a lanczos resize down to the exact size; a plain
 * lanczos resize when UltraSharp is not on the box). Unlike hiresFix there is
 * no second sampling pass, because the second pass at the big size is exactly
 * what grains these models.
 */
function nativeSizeThenEnlarge(graph: ComfyGraph, latentId: string | null, job: ImageJob): void {
  if (!latentId || !drawsSmallAndEnlarges(job)) return
  const latent = graph[latentId]!
  if (!('width' in latent.inputs) || !('height' in latent.inputs)) return
  const w = job.width, h = job.height
  const scale = Math.sqrt(styleNativePixels(job.model) / (w * h))
  const snap = (v: number) => Math.max(256, Math.round((v * scale) / 16) * 16)
  latent.inputs['width'] = snap(w)
  latent.inputs['height'] = snap(h)
  const decodeId = findNode(graph, ['VAEDecode'])
  if (!decodeId) return
  let image: [string, number] = [decodeId, 0]
  if (job.nativeUpscaler) {
    graph['touchsphere_native_upscaler'] = { class_type: 'UpscaleModelLoader', inputs: { model_name: job.nativeUpscaler } }
    graph['touchsphere_native_upscale'] = {
      class_type: 'ImageUpscaleWithModel',
      inputs: { upscale_model: ['touchsphere_native_upscaler', 0], image },
    }
    image = ['touchsphere_native_upscale', 0]
  }
  graph[NATIVE_RESIZE] = {
    class_type: 'ImageScale',
    inputs: { image, upscale_method: 'lanczos', width: w, height: h, crop: 'disabled' },
  }
  for (const [id, node] of Object.entries(graph)) {
    if (id.startsWith('touchsphere_native_')) continue
    if (node.class_type !== 'SaveImage') continue
    if (JSON.stringify(node.inputs['images']) === JSON.stringify([decodeId, 0])) node.inputs['images'] = [NATIVE_RESIZE, 0]
  }
}

function latentOf(graph: ComfyGraph) {
  const id = findNode(graph, ['EmptyLatentImage'])
  return id ? graph[id]! : null
}

/** An SDXL checkpoint's trained budget: about one megapixel (1024x1024 and its buckets). */
const SDXL_NATIVE_PIXELS = 1024 * 1024
/** Above this an SDXL model is drawing a canvas it never saw, and starts tiling the subject. */
const HIRES_ABOVE_PIXELS = 1.3 * SDXL_NATIVE_PIXELS
const HIRES_SAMPLER = 'touchsphere_hires_sampler'
const REGION_COMBINE = 'touchsphere_region_combine'
/** How strongly a person's own prompt holds over their part, and how much of their neighbour's part it reaches into. */
const REGION_STRENGTH = 0.6
const REGION_OVERLAP = 0.2
/** The share of the schedule left to the whole-scene prompt alone, so the layout is settled before the people are. */
const REGION_START = 0.2

/**
 * Regional prompting for a group picture: one copy of the positive text node
 * per person (job.group.regions, left to right), each masked to a vertical band
 * of the picture, combined with the whole-scene prompt the sampler already had.
 * Core nodes only (SolidMask, MaskComposite, ConditioningSetMask,
 * ConditioningSetTimestepRange, ConditioningCombine): the area-based node
 * crashes Anima 3.8B's sampler, the mask-based one works. Tuned on crossovers
 * (2026-12-25): at full strength from the first step each band drew its person
 * as a solo close-up, a giant face beside a small figure; so the bands overlap,
 * hold at REGION_STRENGTH, and start after the scene prompt has laid out the
 * picture. Skipped, silently, when the positive is not a plain text node the
 * sampler reads directly; renderedWith() then says so.
 */
function addRegions(graph: ComfyGraph, samplerId: string, posId: string, posKey: 'text' | 'prompt', job: ImageJob): void {
  const sampler = graph[samplerId]!
  const link = sampler.inputs['positive']
  if (!Array.isArray(link) || link[0] !== posId) return
  const regions = job.group!.regions!
  const W = job.width, H = job.height, band = W / regions.length, over = Math.round(band * REGION_OVERLAP)
  graph['touchsphere_region_blank'] = { class_type: 'SolidMask', inputs: { value: 0, width: W, height: H } }
  let acc: [string, number] | null = null
  regions.forEach((text, i) => {
    const x0 = Math.max(0, Math.round(i * band) - over)
    const x1 = Math.min(W, Math.round((i + 1) * band) + over)
    const id = `touchsphere_region_${i}`
    graph[`${id}_text`] = { class_type: graph[posId]!.class_type, inputs: { ...graph[posId]!.inputs, [posKey]: joinPrefix(job.prefix, joinPrompt(text, job.optimizations)) } }
    graph[`${id}_solid`] = { class_type: 'SolidMask', inputs: { value: 1, width: x1 - x0, height: H } }
    graph[`${id}_mask`] = { class_type: 'MaskComposite', inputs: { destination: ['touchsphere_region_blank', 0], source: [`${id}_solid`, 0], x: x0, y: 0, operation: 'add' } }
    graph[`${id}_time`] = { class_type: 'ConditioningSetTimestepRange', inputs: { conditioning: [`${id}_text`, 0], start: REGION_START, end: 1 } }
    graph[`${id}_cond`] = { class_type: 'ConditioningSetMask', inputs: { conditioning: [`${id}_time`, 0], mask: [`${id}_mask`, 0], strength: REGION_STRENGTH, set_cond_area: 'default' } }
    if (acc) {
      graph[`${id}_sum`] = { class_type: 'ConditioningCombine', inputs: { conditioning_1: acc, conditioning_2: [`${id}_cond`, 0] } }
      acc = [`${id}_sum`, 0]
    } else acc = [`${id}_cond`, 0]
  })
  graph[REGION_COMBINE] = { class_type: 'ConditioningCombine', inputs: { conditioning_1: [posId, 0], conditioning_2: acc! } }
  sampler.inputs['positive'] = [REGION_COMBINE, 0]
}

/**
 * Draw big SDXL pictures in two passes ("hires fix").
 *
 * An SDXL checkpoint (WAI-Illustrious, NoobAI) was trained at about one
 * megapixel. Asked for more from scratch it does not draw one bigger body, it
 * fills the extra canvas with more of the subject: a second torso, a face
 * stacked on a face, a character split across two panels. That is the
 * "divided in parts" picture, and no negative prompt fixes it, because the
 * cause is the canvas, not the words. So above ~1.3 MP the composition is
 * drawn at one megapixel in the requested shape, the latent is enlarged to the
 * requested size, and a second sampler re-details it at denoise 0.5, which is
 * the usual hires-fix recipe: the layout comes from a size the model knows,
 * the detail from the size that was asked for.
 *
 * Run last in buildGraph, so the second sampler copies the model, positive and
 * negative links AFTER the LoRA and pose-hold splices have rewired them.
 * Only for a fresh render on a CheckpointLoaderSimple graph: a redraw starts
 * from a real picture's layout already, and the other families (Anima, Qwen,
 * FLUX, Z-Image) were trained at larger sizes and have their own size rules.
 */
function hiresFix(graph: ComfyGraph, samplerId: string, latentId: string | null, job: ImageJob, sourceName: string): void {
  if (sourceName || !latentId) return
  if (!findNode(graph, ['CheckpointLoaderSimple'])) return
  const sampler = graph[samplerId]
  if (!sampler || sampler.class_type !== 'KSampler' || graph[latentId]!.class_type !== 'EmptyLatentImage') return
  if (JSON.stringify(sampler.inputs['latent_image']) !== JSON.stringify([latentId, 0])) return
  const w = job.width, h = job.height
  if (w * h <= HIRES_ABOVE_PIXELS) return
  const scale = Math.sqrt(SDXL_NATIVE_PIXELS / (w * h))
  const snap = (v: number) => Math.max(512, Math.round((v * scale) / 64) * 64)
  graph[latentId]!.inputs['width'] = snap(w)
  graph[latentId]!.inputs['height'] = snap(h)
  const up = 'touchsphere_hires_upscale'
  graph[up] = {
    class_type: 'LatentUpscale',
    inputs: { samples: [samplerId, 0], upscale_method: 'nearest-exact', width: w, height: h, crop: 'disabled' },
  }
  const steps = typeof sampler.inputs['steps'] === 'number' ? sampler.inputs['steps'] as number : 28
  graph[HIRES_SAMPLER] = {
    class_type: 'KSampler',
    inputs: {
      ...sampler.inputs,
      // A new seed for the second pass would fight the first one's details.
      steps: Math.max(12, Math.round(steps / 2)),
      denoise: 0.5,
      latent_image: [up, 0],
    },
  }
  // Everything that read the first sampler's latent (the decode) now reads the second's.
  for (const [id, node] of Object.entries(graph)) {
    if (id === up || id === HIRES_SAMPLER) continue
    for (const [k, v] of Object.entries(node.inputs)) {
      if (Array.isArray(v) && v[0] === samplerId && v[1] === 0) node.inputs[k] = [HIRES_SAMPLER, 0]
    }
  }
}

/**
 * What a finished render was actually made of, read back off the graph that was
 * sent to the GPU.
 *
 * The graph is the only place the whole answer exists at once. The job carries
 * the OVERRIDES — and most of them are zeros meaning "don't override" — while
 * the sampler node carries the resolved numbers, including the two (sampler and
 * scheduler) that the job never had an opinion about in the first place.
 */
function renderedWith(job: ImageJob, graph: ComfyGraph, changed?: number | null): ImageSettings {
  const samplerId = findNode(graph, ['KSampler', 'KSamplerAdvanced', 'SamplerCustom'])
  const inputs = samplerId ? graph[samplerId]!.inputs : {}
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
  const stepsAt = stepsNodeOf(graph, samplerId)
  const t = (v: unknown) => (typeof v === 'string' ? v : '')

  // Guidance and the negative are both read the way buildGraph wrote them,
  // which for a distilled style is not where a plain SDXL graph keeps them:
  // the number that steered the picture is on the FluxGuidance node, and the
  // sampler's cfg 1 beside it would be a true statement that answers the wrong
  // question. And a style whose negative never reaches a text node of its own
  // had no negative - recording the house default against a picture it took no
  // part in is the same silent lie the per-style params exist to avoid.
  const linked = (key: string): string | null => {
    const v = inputs[key]
    return Array.isArray(v) && typeof v[0] === 'string' ? v[0] : null
  }
  const posId = conditioningText(graph, inputs['positive'])
  const negId = conditioningText(graph, inputs['negative'])
  const guidanceId = findNode(graph, ['FluxGuidance'])
  const guidance = guidanceId ? n(graph[guidanceId]!.inputs['guidance']) : 0

  return {
    style:      job.model,
    styleLabel: styleLabel(job.model),
    steps:      n(stepsAt ? graph[stepsAt]!.inputs['steps'] : undefined),
    cfg:        guidance || n(inputs['cfg']),
    sampler:    t(inputs['sampler_name']),
    scheduler:  t(inputs['scheduler']),
    negative:   negId && negId !== posId ? job.negative : '',
    // Present only when a rewrite actually happened — see ImageSettings. The
    // stored `prompt` is the rewritten one, because that is what the sampler
    // read and what "use as prompt" should hand back.
    ...(job.promptOriginal
      ? { promptOriginal: job.promptOriginal, improvedBy: job.improvedBy, ...(job.improvedWith ? { improvedWith: job.improvedWith } : {}), ...(job.improverNotes ? { improverNotes: job.improverNotes } : {}) }
      : {}),
    // What the improver did, whenever it was asked to run — absent when it was
    // off, so a picture drawn with it off says nothing about it.
    ...(job.improveState ? { improver: { state: job.improveState, ...(job.improveWhy ? { why: job.improveWhy } : {}) } } : {}),
    // The whole conversation, not just its result: see ImageSettings.
    ...(job.conversation.length ? { conversation: job.conversation } : {}),
    ...(job.conversation.length ? {
      ai: job.conversation.map(c => ({
        purpose: c.purpose, model: c.model,
        ...(c.backupFor !== undefined ? { backupFor: c.backupFor, ...(c.backupWhy ? { backupWhy: c.backupWhy.slice(0, 200) } : {}) } : {}),
      })),
    } : {}),
    ...(job.group ? { group: { ...job.group, ...(job.group.regions && !graph[REGION_COMBINE] ? { regions: undefined, regionsWhy: job.group.regionsWhy || 'this style has no prompt node to copy' } : {}) } } : {}),
    // Drawn in two passes: the size the composition was laid out at.
    ...((graph[HIRES_SAMPLER] || graph[NATIVE_RESIZE]) && latentOf(graph)
      ? { hiresFrom: `${latentOf(graph)!.inputs['width']}×${latentOf(graph)!.inputs['height']}` } : {}),
    // Recorded only when there was one, so its presence is the record — the
    // same rule as promptOriginal. Without it the stored prompt and the picture
    // disagree for no visible reason.
    ...(job.optimizations ? { optimizations: job.optimizations } : {}),
    ...(job.lora ? { lora: job.lora, loraStrength: job.loraStrength } : {}),
    ...(job.source ? { source: job.source, denoise: job.denoise } : {}),
    ...(job.maskFile ? { mask: true, ...(job.region ? { region: job.region } : {}) } : {}),
    ...(job.controlnet ? { controlnet: `${job.controlnet} · ${job.hold} ${Math.round(job.holdStrength * 100)}% to ${Math.round(job.holdEnd * 100)}%` } : {}),
    ...(job.inpaintPatch
      ? { inpaintPatch: job.inpaintPatch }
      : job.maskFile && styleInpaintPatch(job.model)
        ? { inpaintPatchSkipped: job.inpaintPatchOff ? 'off' as const : 'missing' as const }
        : {}),
    ...(job.rebalance
      ? { rebalance: `${job.rebalance.weights.join(', ')} ×${job.rebalance.multiplier}${job.rebalance.renormalize ? ', magnitude held' : ''}` }
      : job.rebalanceMissing ? { rebalance: 'off: the node is not installed on the image server' } : {}),
    ...(job.snapback === false ? { snapback: 'skipped: the edit changes the whole picture, so nothing was put back' } : {}),
    ...(typeof changed === 'number' ? { changed } : {}),
    ...(job.seconds ? { seconds: job.seconds } : {}),
    ...(job.anim ? { anim: job.anim } : {}),
    ...(job.retriedWith ? { retriedWith: job.retriedWith } : {}),
    ...(job.retryFailed ? { retryFailed: job.retryFailed } : {}),
    ...(job.maskFile ? { maskFile: job.maskFile } : {}),
    ...(job.prefix ? { prefix: job.prefix } : {}),
    ...(job.source ? { fullPrompt: joinPrompt(joinPrefix(job.prefix, job.prompt), job.optimizations) } : {}),
    tookMs:     Math.max(0, (job.endedAt ?? Date.now()) - job.startedAt),
  }
}

export interface StyleDefaults {
  /** What the graph's own sampler says, so the UI's "Auto" can name a number. */
  steps:     number
  cfg:       number
  width:     number
  height:    number
  sampler:   string
  scheduler: string
  /** False for a graph whose sampler has no cfg input at all (SamplerCustom). */
  hasCfg:    boolean
  /** Whether a turbo LoRA is even a sensible offer for this style. */
  turboKnown: boolean
  /** False for a distilled style, whose steps come from the model, not the preset. */
  qualityApplies: boolean
  /** The model's published side range in px (Krea 2: 1024-2048); absent = none. */
  sideRange?: [number, number]
  /** The style's conditioning can be rebalanced (Krea 2); Draw → Advanced shows the control. */
  rebalance?: boolean
  /**
   * Distilled to cfg 1 with NO negative to guide against (Krea 2 Turbo,
   * Ideogram, Qwen-Image 2.1: a ConditioningZeroOut negative). Raising cfg
   * there pushes away from an empty prompt, which burns the picture and
   * doubles the time; the Advanced panel says so beside the control.
   */
  cfgFixed?: boolean
  /** Steps the Best preset uses for this style (its card's best, else the graph's). */
  bestSteps: number
  /** Megapixels the Best preset draws at when the size is on Auto; 0 = the orientation's fixed size. */
  bestPixels: number
}

/**
 * What a style's own graph specifies, before any of the user's knobs.
 *
 * This is what makes the Advanced panel honest: a control whose "off" position
 * says "Auto" is useless if you can't see what auto IS — and auto is cfg 8 for
 * SDXL and cfg 4 for Anima. Read straight from the graph rather than tabulated
 * here, so a workflow the user dropped on the volume describes itself too.
 */
export function styleDefaults(style: string): StyleDefaults {
  const fallback: StyleDefaults = {
    steps: 20, cfg: 8, width: DEFAULT_W, height: DEFAULT_H,
    sampler: 'euler', scheduler: 'normal', hasCfg: true,
    turboKnown: turboHints(style).length > 0,
    qualityApplies: !styleIgnoresQuality(style),
    bestSteps: styleBest(style).steps ?? 20,
    bestPixels: styleBest(style).pixels ?? 0,
  }
  const graph = style.startsWith(WORKFLOW_PREFIX)
    ? workflowGraph(style.slice(WORKFLOW_PREFIX.length))
    : baseGraph()
  if (!graph) return fallback

  const samplerId = findNode(graph, ['KSampler', 'KSamplerAdvanced', 'SamplerCustom'])
  const inputs = samplerId ? graph[samplerId]!.inputs : {}
  const stepsAt = stepsNodeOf(graph, samplerId)
  const latentId = findNode(graph, ['EmptyLatentImage', 'EmptySD3LatentImage', 'EmptyFlux2LatentImage', 'EmptyLatentImageAdvanced'])
  const latent = latentId ? graph[latentId]!.inputs : {}
  const n = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) ? v : d)
  const s = (v: unknown, d: string) => (typeof v === 'string' ? v : d)

  // Same substitution as renderedWith: for a style with a FluxGuidance node the
  // number behind "Auto" on the Guidance row is that node's, not the sampler's
  // cfg 1. An Advanced panel whose "Auto" names the wrong number is worse than
  // one that names none, because it invites correcting a value that was right.
  const guidanceId = findNode(graph, ['FluxGuidance'])
  const guidance = guidanceId ? graph[guidanceId]!.inputs['guidance'] : undefined

  return {
    steps:     n(stepsAt ? graph[stepsAt]!.inputs['steps'] : undefined, fallback.steps),
    cfg:       n(guidance, n(inputs['cfg'], fallback.cfg)),
    width:     n(latent['width'], fallback.width),
    height:    n(latent['height'], fallback.height),
    sampler:   s(inputs['sampler_name'], fallback.sampler),
    scheduler: s(inputs['scheduler'], fallback.scheduler),
    hasCfg:    guidanceId !== null || 'cfg' in inputs,
    turboKnown: fallback.turboKnown,
    qualityApplies: fallback.qualityApplies,
    bestSteps: styleBest(style).steps ?? n(stepsAt ? graph[stepsAt]!.inputs['steps'] : undefined, fallback.steps),
    bestPixels: fallback.bestPixels,
    ...(styleSideRange(style) ? { sideRange: styleSideRange(style)! } : {}),
    ...(styleRebalances(style) ? { rebalance: true } : {}),
    ...(n(inputs['cfg'], 0) === 1 && guidanceId === null && !styleUsesNegative(style) ? { cfgFixed: true } : {}),
  }
}

// ── Talking to ComfyUI ───────────────────────────────────────────────────────

async function comfyFetch(pathname: string, init?: RequestInit, timeoutMs = HTTP_MS): Promise<Response> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  const base = await serviceUrlSettled('image')
  try {
    return await fetch(`${base}${pathname}`, { ...init, signal: ctrl.signal })
  } catch (err) {
    // A dead GPU box is the expected failure here, and "fetch failed" tells
    // nobody anything. Name the host that didn't answer.
    const msg = err instanceof Error ? err.message : String(err)
    throw new Error(
      /abort/i.test(msg)
        ? `${base} did not respond within ${(timeoutMs / 1000).toFixed(0)}s`
        : `cannot reach ComfyUI at ${base} (${msg})`,
    )
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Anything ComfyUI can read, as a PNG.
 *
 * The gallery stores PNG only — `pngSize()` reads an IHDR, the file route's
 * guard is `<32 hex>.png`, and the ComfyUI upload names follow from that — so
 * a JPEG off the web cannot simply be written in. The browser converts on the
 * upload path (a canvas), but there is no browser here.
 *
 * Rather than carry an image library (the server image cross-builds for
 * linux/arm64 and every native dependency is one more thing to keep working),
 * the conversion is done by the machine that already exists for exactly this:
 * upload → LoadImage → SaveImage → download. It is one graph and no model, so
 * it costs no VRAM and finishes in well under a second.
 *
 * A picture that is ALREADY a PNG skips all of it, which is the common case
 * for Wikimedia.
 */
export async function toPng(bytes: Buffer, contentType = ''): Promise<Buffer> {
  const isPng = bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
  if (isPng) return bytes

  // JPEG in process, and it is the common case off the web. Doing it here
  // rather than on the GPU box is not an optimisation: the ComfyUI path below
  // goes through the SAME QUEUE as renders, so a picture asked for out loud
  // while a 100-step render is going waits two minutes behind it — which is
  // what "find me a photo" doing nothing for two minutes looked like.
  // jpeg-js is pure JavaScript, so it costs the arm64 build nothing.
  const isJpeg = bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
  if (isJpeg) {
    try {
      const raw = jpeg.decode(bytes, { useTArray: true, formatAsRGBA: true })
      return encodeRgbaPng(raw.width, raw.height, Buffer.from(raw.data), MAX_IMPORT_SIDE)
    } catch (err) {
      console.warn(`[image] in-process JPEG decode failed, falling back to the GPU box: ${err instanceof Error ? err.message : err}`)
    }
  }

  if (!comfyUrl()) throw new Error('that picture is not a PNG and there is no image server to convert it')

  // The extension has to match the bytes: ComfyUI picks its decoder from the
  // filename, so a JPEG called .png fails to load.
  const ext = /jpe?g/.test(contentType) ? 'jpg'
    : /webp/.test(contentType) ? 'webp'
    : /gif/.test(contentType) ? 'gif'
    : /bmp/.test(contentType) ? 'bmp'
    : 'jpg'
  const name = `touchsphere-import-${crypto.randomBytes(8).toString('hex')}.${ext}`
  const ref = await uploadInput(name, bytes, 'picture to convert')
  const graph: ComfyGraph = {
    load: { class_type: 'LoadImage', inputs: { image: ref } },
    save: { class_type: 'SaveImage', inputs: { images: ['load', 0], filename_prefix: 'touchsphere-import' } },
  }
  const promptId = await queuePrompt(graph)
  // Generous, because this shares the render queue: the conversion itself is
  // well under a second, but it starts only when whatever is drawing finishes.
  const deadline = Date.now() + 5 * 60_000
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 700))
    const res = await comfyFetch(`/history/${promptId}`, undefined, 10_000)
    if (!res.ok) continue
    const hist = await res.json() as Record<string, { status?: { status_str?: string; messages?: unknown[] }; outputs?: Record<string, { images?: OutputRef[] }> }>
    const h = hist[promptId]
    if (!h) continue
    if (h.status?.status_str === 'error') {
      throw new Error('the image server could not read that picture')
    }
    const out = h.outputs?.['save']?.images?.[0]
    if (out) return downloadOutput(out)
  }
  throw new Error('converting that picture took too long — the image server is busy rendering')
}

/** Long side cap for an imported picture: plenty for a redraw source, sane on the Pi's volume. */
const MAX_IMPORT_SIDE = 2048

/**
 * RGBA pixels as a PNG, downscaled to fit `maxSide`.
 *
 * The colour twin of the greyscale writer the mask composer uses, and here for
 * the same reason: the server image cross-builds for linux/arm64, so every
 * native dependency is one more thing that has to keep working, and a PNG
 * encoder over Node's own zlib is forty lines.
 *
 * Filter 0 (none) on every row. A smarter filter would compress better, but
 * this runs once per imported picture and the file is written to a local
 * volume, not sent anywhere.
 */
function encodeRgbaPng(width: number, height: number, rgba: Buffer, maxSide = 0): Buffer {
  let w = width, h = height, src = rgba
  const scale = maxSide > 0 ? Math.min(1, maxSide / Math.max(width, height)) : 1
  if (scale < 1) {
    // Box-average down, so a 12 MP photo does not arrive as aliased mush.
    w = Math.max(1, Math.round(width * scale))
    h = Math.max(1, Math.round(height * scale))
    const out = Buffer.alloc(w * h * 4)
    for (let y = 0; y < h; y++) {
      const y0 = Math.floor(y * height / h), y1 = Math.max(y0 + 1, Math.floor((y + 1) * height / h))
      for (let x = 0; x < w; x++) {
        const x0 = Math.floor(x * width / w), x1 = Math.max(x0 + 1, Math.floor((x + 1) * width / w))
        let r = 0, g = 0, b = 0, a = 0, n = 0
        for (let sy = y0; sy < y1; sy++) {
          for (let sx = x0; sx < x1; sx++) {
            const i = (sy * width + sx) * 4
            r += rgba[i]!; g += rgba[i + 1]!; b += rgba[i + 2]!; a += rgba[i + 3]!; n++
          }
        }
        const o = (y * w + x) * 4
        out[o] = r / n; out[o + 1] = g / n; out[o + 2] = b / n; out[o + 3] = a / n
      }
    }
    src = out
  }

  const stride = w * 4
  const raw = Buffer.alloc((stride + 1) * h)
  for (let y = 0; y < h; y++) {
    raw[y * (stride + 1)] = 0
    src.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride)
  }
  const crcTable = new Int32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    crcTable[n] = c
  }
  const crc = (buf: Buffer) => {
    let c = -1
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8)
    return (c ^ -1) >>> 0
  }
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length)
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data])
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(td))
    return Buffer.concat([len, td, c])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0   // 8-bit RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

/**
 * Put a picture found on the web into the gallery.
 *
 * The result is an ordinary gallery entry, so everything downstream — "Change
 * this", the mask editor, the edit planner, the lineage view — works on it
 * with no cases of its own. That is the whole point of routing it through
 * addUploadedImage rather than inventing a second kind of picture.
 */
export async function importWebImage(
  bytes: Buffer, contentType: string, caption: string,
  extra: { sourceUrl?: string; credit?: string } = {},
): Promise<StoredImage> {
  const png = await toPng(bytes, contentType)
  return addUploadedImage(png, caption, { ...extra, origin: 'web' })
}

// ── Masks: which part of a picture may change ────────────────────────────────
//
// A mask is a PNG the size of its source — white where the picture may be
// repainted, black where it must not — kept beside the gallery but NOT in it:
// it is not a picture anyone wants to see in a grid, and it is only meaningful
// against the one source it was drawn over. Two ways one comes to exist: the
// user paints it on the touchscreen (POST /api/image/mask), or names the part
// in words and findMask() has the GPU box find it. Both end up here, both go
// up to ComfyUI the same way the source does, and buildGraph() treats them
// identically.

function masksDir(): string {
  const dir = path.join(imagesDir(), 'masks')
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
  return dir
}

/** Keep the newest few dozen; a mask is a one-shot thing and this is a small disk. */
const MAX_MASKS = 60

export interface StoredMask { id: string; file: string; width: number; height: number }

/** Store a mask PNG the client painted. Validated the way uploads are. */
export function saveMask(bytes: Buffer): StoredMask {
  const size = pngSize(bytes)
  if (!size) throw new Error('that mask could not be read as a PNG')
  const id = crypto.randomBytes(16).toString('hex')
  const file = `${id}.png`
  const dest = path.join(masksDir(), file)
  const tmp = `${dest}.tmp-${process.pid}`
  fs.writeFileSync(tmp, bytes)
  fs.renameSync(tmp, dest)
  // Oldest-first pruning by mtime, same idea as the gallery's cap.
  try {
    const all = fs.readdirSync(masksDir()).filter(f => /^[a-f0-9]{32}\.png$/.test(f))
      .map(f => ({ f, t: fs.statSync(path.join(masksDir(), f)).mtimeMs }))
      .sort((a, b) => b.t - a.t)
    for (const old of all.slice(MAX_MASKS)) { try { fs.unlinkSync(path.join(masksDir(), old.f)) } catch { /* gone */ } }
  } catch { /* pruning is best-effort */ }
  return { id, file, width: size.width, height: size.height }
}

export function maskPath(file: string): string | null {
  const full = path.join(masksDir(), file)
  return fs.existsSync(full) ? full : null
}

/**
 * Decode a PNG far enough to measure it: how much of it is white, and where.
 *
 * Only what a MASK needs — 8-bit, non-interlaced, grey or RGB with or without
 * alpha — which is exactly what MaskToImage and a canvas both emit. Anything
 * else returns null and the caller treats the mask as unmeasured rather than
 * wrong. Written here rather than pulling in an image library because the
 * server image is built for linux/arm64 and every native dependency is a
 * cross-build to keep working.
 */
function maskCoverage(bytes: Buffer): { coverage: number; box: [number, number, number, number] } | null {
  const g = decodeGrey(bytes)
  if (!g) return null
  const { width: w, height: h, grey } = g
  let white = 0, minX = w, minY = h, maxX = -1, maxY = -1
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (grey[y * w + x]! > 127) {
        white++
        if (x < minX) minX = x; if (x > maxX) maxX = x
        if (y < minY) minY = y; if (y > maxY) maxY = y
      }
    }
  }
  return { coverage: white / (w * h), box: maxX < 0 ? [0, 0, 0, 0] : [minX, minY, maxX - minX + 1, maxY - minY + 1] }
}

/**
 * How different two pictures are, 0 (identical) to 1, on a coarse grey grid.
 *
 * Both are sampled onto the same 96-wide grid by relative position, so a
 * source and its Kontext output (a different pixel size) compare directly.
 * Exists for one question: did an edit step actually change anything? An
 * editor told to keep everything keeps everything, and a plan must notice
 * that rather than hand the untouched picture to the next step.
 */
export function imageDifference(fileA: string, fileB: string): number | null {
  return imageChange(fileA, fileB)?.peak ?? null
}

/**
 * Mean cell difference AND the peak: the mean of the top 2% of cells.
 *
 * The peak is the number that answers "did anything happen". An editor's
 * untouched output still differs faintly everywhere (its own resize and VAE
 * round trip), while a real edit — even a small one, a recoloured fringe —
 * is a cluster of cells that changed a lot. Measured on real renders: an
 * untouched Kontext output has a mean of ~1.8% and a recoloured 1%-of-the-
 * picture fringe a mean of 0.3%, so the mean cannot tell them apart; the
 * peaks can.
 */
export function imageChange(fileA: string, fileB: string): { mean: number; peak: number } | null {
  let a: ReturnType<typeof decodeGrey>, b: ReturnType<typeof decodeGrey>
  try {
    a = decodeGrey(fs.readFileSync(path.join(imagesDir(), fileA)))
    b = decodeGrey(fs.readFileSync(path.join(imagesDir(), fileB)))
  } catch { return null }
  if (!a || !b) return null
  // Each cell is the AVERAGE of every pixel in it, not one sampled pixel:
  // a source and its output are different sizes, and nearest sampling reads
  // the resampling itself as ~4% difference, which is the size of a real
  // small edit. Averaged, an untouched picture measures well under 1%.
  // The two pictures may not be the same shape: an editor snaps its output to
  // one of its own resolutions, and whether it got there by stretching or by
  // a centre crop is not written anywhere. Both alignments are tried and the
  // one that makes the pictures agree MORE is used — an untouched output then
  // measures near zero under the right alignment, while a real edit stays a
  // real edit under either.
  const GW = 64, GH = Math.max(8, Math.round(GW * a.height / a.width))
  type Img = NonNullable<typeof a>
  // A window onto an image: the region of it the grid maps over.
  const cellOf = (img: Img, win: { x: number; y: number; w: number; h: number }, gx: number, gy: number): number => {
    const x0 = Math.floor(win.x + gx / GW * win.w), x1 = Math.max(x0 + 1, Math.floor(win.x + (gx + 1) / GW * win.w))
    const y0 = Math.floor(win.y + gy / GH * win.h), y1 = Math.max(y0 + 1, Math.floor(win.y + (gy + 1) / GH * win.h))
    let t = 0
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) t += img.grey[y * img.width + x]!
    return t / ((x1 - x0) * (y1 - y0))
  }
  const full = (img: Img) => ({ x: 0, y: 0, w: img.width, h: img.height })
  // The centre crop of `img` that has `aspect`'s shape.
  const cropTo = (img: Img, aspect: number) => {
    const own = img.width / img.height
    if (Math.abs(own - aspect) < 1e-3) return full(img)
    if (own > aspect) { const w = Math.round(img.height * aspect); return { x: Math.round((img.width - w) / 2), y: 0, w, h: img.height } }
    const h = Math.round(img.width / aspect); return { x: 0, y: Math.round((img.height - h) / 2), w: img.width, h }
  }
  const candidates = [
    { wa: full(a), wb: full(b) },                                  // stretched to fit
    { wa: cropTo(a, b.width / b.height), wb: full(b) },            // A centre-cropped to B's shape
    { wa: full(a), wb: cropTo(b, a.width / a.height) },            // B centre-cropped to A's shape
  ]
  let best: { mean: number; peak: number } | null = null
  for (const { wa, wb } of candidates) {
    const diffs: number[] = []
    for (let gy = 0; gy < GH; gy++) {
      for (let gx = 0; gx < GW; gx++) diffs.push(Math.abs(cellOf(a, wa, gx, gy) - cellOf(b, wb, gx, gy)) / 255)
    }
    diffs.sort((x, y) => y - x)
    const top = Math.max(1, Math.round(diffs.length * 0.02))
    const peak = diffs.slice(0, top).reduce((t, v) => t + v, 0) / top
    const mean = diffs.reduce((t, v) => t + v, 0) / diffs.length
    if (!best || mean < best.mean) best = { mean, peak }
  }
  return best
}

/**
 * Decode an 8-bit non-interlaced PNG (grey, RGB, with or without alpha) to
 * one grey byte per pixel. Written here rather than pulling in an image
 * library because the server image is built for linux/arm64 and every native
 * dependency is a cross-build to keep working. Returns null for anything
 * fancier, and callers treat that as "unmeasured", never as an error.
 */
function decodeGrey(bytes: Buffer): { width: number; height: number; grey: Uint8Array } | null {
  const size = pngSize(bytes)
  if (!size) return null
  const depth = bytes[24], colour = bytes[25], interlace = bytes[28]
  if (depth !== 8 || interlace !== 0) return null
  const channels = colour === 0 ? 1 : colour === 2 ? 3 : colour === 4 ? 2 : colour === 6 ? 4 : 0
  if (!channels) return null
  // Concatenate IDAT chunks.
  const idat: Buffer[] = []
  let off = 8
  while (off + 8 <= bytes.length) {
    const len = bytes.readUInt32BE(off); const type = bytes.toString('ascii', off + 4, off + 8)
    if (type === 'IDAT') idat.push(bytes.subarray(off + 8, off + 8 + len))
    if (type === 'IEND') break
    off += 12 + len
  }
  let raw: Buffer
  try { raw = zlib.inflateSync(Buffer.concat(idat)) } catch { return null }
  const { width: w, height: h } = size
  const stride = w * channels
  if (raw.length < (stride + 1) * h) return null
  const prev = Buffer.alloc(stride), cur = Buffer.alloc(stride)
  const grey = new Uint8Array(w * h)
  for (let y = 0; y < h; y++) {
    const filter = raw[y * (stride + 1)]!
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1))
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? cur[i - channels]! : 0
      const b = prev[i]!
      const c = i >= channels ? prev[i - channels]! : 0
      let v = line[i]!
      if (filter === 1) v += a
      else if (filter === 2) v += b
      else if (filter === 3) v += (a + b) >> 1
      else if (filter === 4) { const p = a + b - c; const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c }
      cur[i] = v & 255
    }
    for (let x = 0; x < w; x++) {
      const i = x * channels
      grey[y * w + x] = channels >= 3
        ? (cur[i]! * 299 + cur[i + 1]! * 587 + cur[i + 2]! * 114) / 1000
        : cur[i]!
    }
    prev.set(cur)
  }
  return { width: w, height: h, grey }
}

/**
 * How much of the picture a named part may plausibly be.
 *
 * "The jacket" matching 59% of the picture is not a jacket, it is the
 * segmenter returning its best box for a thing that is not there — which is
 * how a plan repainted a woman's hair pink. A part that is by nature most of
 * the picture (background, sky, wall, floor) is allowed to be.
 */
export function maxCoverageFor(region: string): number {
  // A box is asked for precisely when the thing is big: a person, an area.
  if (/(^|[+\-−–]\s*)(box|area)\s*:/i.test(region)) return 0.85
  if (/\b(background|backdrop|sky|wall|walls|floor|ground|room|scene|surroundings|landscape|water|sea|ocean|field|grass|snow|everything)\b/i.test(region)) return 0.92
  // A whole person or animal fills half of most portraits; "the woman" at 51%
  // was measured correct on a picture where "her upper body" at 51% was not.
  if (/\b(woman|man|girl|boy|person|people|character|figure|body|lady|guy|child|kid|dog|cat|horse|animal)\b/i.test(region)) return 0.85
  return 0.45
}

// ── Region algebra: "the woman - the face - the orange hair" ─────────────────
//
// The finder locates CONCRETE things — a striped top, a face, a woman — and
// cannot locate an area ("her upper body" returned the hair, twice). But the
// region a new garment needs IS an area: the body without the head. So a
// region may be several finds combined: ` + ` unions, ` - ` subtracts, in
// order, each a plain phrase for the finder. The combined mask is stored and
// uploaded like any other, so nothing downstream knows the difference.

function parseRegion(region: string): { what: string; op: 'add' | 'sub'; box: boolean }[] {
  const out: { what: string; op: 'add' | 'sub'; box: boolean }[] = []
  // Split on " + " / " - " (with the surrounding spaces, so a hyphenated word survives).
  const parts = region.split(/\s+([+\-−–])\s+/)
  let op: 'add' | 'sub' = 'add'
  for (const p of parts) {
    if (p === '+') { op = 'add'; continue }
    if (p === '-' || p === '−' || p === '–') { op = 'sub'; continue }
    // "box: her torso and arms" — located as a rectangle by the vision model
    // rather than traced by the segmenter. For areas and whole people.
    const m = /^(box|area)\s*:\s*(.+)$/i.exec(p.trim())
    const what = (m ? m[2]! : p).trim()
    if (what) out.push({ what, op, box: !!m })
  }
  return out
}

/** Minimal PNG writer for an 8-bit greyscale mask — the inverse of decodeGrey, and as small. */
function encodeGreyPng(width: number, height: number, grey: Uint8Array): Buffer {
  const raw = Buffer.alloc((width + 1) * height)
  for (let y = 0; y < height; y++) {
    raw[y * (width + 1)] = 0
    raw.set(grey.subarray(y * width, (y + 1) * width), y * (width + 1) + 1)
  }
  const crcTable = new Int32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    crcTable[n] = c
  }
  const crc = (buf: Buffer) => {
    let c = -1
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8)
    return (c ^ -1) >>> 0
  }
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length)
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data])
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(td))
    return Buffer.concat([len, td, c])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8; ihdr[9] = 0; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

/**
 * Find a region that may be several finds combined (see parseRegion). A single
 * plain phrase goes straight to findMask; anything with ` + ` or ` - ` is
 * resolved term by term and composed here.
 */
export async function findRegion(sourceRef: string, region: string, threshold = 0.3, sourceFile = ''): Promise<FoundMask | null> {
  const terms = parseRegion(region)
  if (terms.length === 0) return null
  if (terms.length === 1 && !terms[0]!.box) return findMask(sourceRef, terms[0]!.what, threshold)
  // The picture itself: for the vision model's boxes, and for the mask size.
  const entry = /^[a-f0-9]{32}$/.test(sourceRef) ? listImages().find(e => e.id === sourceRef) : undefined
  if (/^[a-f0-9]{32}$/.test(sourceRef) && !entry) throw new Error('that picture is not in the gallery')
  const file = sourceFile || entry?.file || ''
  const srcBytes = file ? fs.readFileSync(path.join(imagesDir(), file)) : null
  const size = srcBytes ? pngSize(srcBytes) : null
  // Upload the source once for all the segmenter terms; only when one is needed.
  let ref = sourceRef
  if (entry && terms.some(t => !t.box)) {
    ref = await uploadInput(`touchsphere-src-${entry.id}.png`, srcBytes!, 'source picture')
  }
  let acc: Uint8Array | null = null
  let w = 0, h = 0
  const ensure = (gw: number, gh: number) => {
    if (!acc) { acc = new Uint8Array(gw * gh); w = gw; h = gh }
    return gw === w && gh === h
  }
  for (const t of terms) {
    if (t.box) {
      if (!srcBytes || !size) { console.log(`[image] region box "${t.what}" skipped: no source bytes`); continue }
      const box = await locateBox(srcBytes, t.what)
      if (!box) { if (t.op === 'add') console.log(`[image] region box "${t.what}" not located`); continue }
      if (!ensure(size.width, size.height)) continue
      const x0 = Math.floor(box.left * w), x1 = Math.ceil(box.right * w)
      const y0 = Math.floor(box.top * h), y1 = Math.ceil(box.bottom * h)
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) acc![y * w + x] = t.op === 'add' ? 255 : 0
      console.log(`[image] region ${t.op === 'add' ? '+' : '-'} box "${t.what}" (${(((x1 - x0) * (y1 - y0)) / (w * h) * 100).toFixed(1)}%)`)
      continue
    }
    const m = await findMask(ref, t.what, threshold)
    if (!m) {
      if (t.op === 'add') console.log(`[image] region term "${t.what}" found nothing`)
      continue
    }
    const full = maskPath(m.file)
    const g = full ? decodeGrey(fs.readFileSync(full)) : null
    if (!g) continue
    if (!ensure(g.width, g.height)) continue
    for (let i = 0; i < acc!.length; i++) {
      if (g.grey[i]! > 127) acc![i] = t.op === 'add' ? 255 : 0
    }
    console.log(`[image] region ${t.op === 'add' ? '+' : '-'} "${t.what}" (${(m.coverage * 100).toFixed(1)}%)`)
  }
  if (!acc) return null
  const bytes = encodeGreyPng(w, h, acc)
  const stored = saveMask(bytes)
  const measured = maskCoverage(bytes) ?? { coverage: 0, box: [0, 0, 0, 0] as [number, number, number, number] }
  const uploaded = await uploadInput(`touchsphere-mask-${stored.id}.png`, bytes, 'mask')
  console.log(`[image] region "${region}" → mask ${stored.id}, ${(measured.coverage * 100).toFixed(1)}% of the picture`)
  return { ...stored, ...measured, uploaded }
}

export function measureMask(file: string): { coverage: number; box: [number, number, number, number] } | null {
  const full = maskPath(file)
  if (!full) return null
  try { return maskCoverage(fs.readFileSync(full)) } catch { return null }
}

/** One multipart upload into ComfyUI's input directory; the name ComfyUI kept comes back. */
async function uploadInput(name: string, bytes: Buffer, what: string): Promise<string> {
  const form = new FormData()
  form.append('image', new Blob([new Uint8Array(bytes)], { type: 'image/png' }), name)
  form.append('type', 'input')
  form.append('overwrite', 'true')
  const res = await comfyFetch('/upload/image', { method: 'POST', body: form }, 60_000)
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw new Error(`ComfyUI would not accept the ${what} (${res.status}): ${body.slice(0, 200)}`)
  }
  const j = await res.json().catch(() => ({})) as { name?: string; subfolder?: string }
  const saved = j.name ?? name
  return j.subfolder ? `${j.subfolder}/${saved}` : saved
}

async function uploadMask(job: ImageJob): Promise<string> {
  const full = maskPath(job.maskFile)
  if (!full) throw new Error('the mask for this edit is missing from this server')
  const ref = await uploadInput(`touchsphere-mask-${job.mask}.png`, fs.readFileSync(full), 'mask')
  console.log(`[image] ${job.id} uploaded mask as ${ref}`)
  return ref
}

// The exact class names comfyui_segment_anything registers. Checked against
// /object_info rather than assumed, so a box without the pack simply does not
// offer "find it by name" instead of failing every attempt with a bare
// "node not found".
const SEG_LOADER_DINO = 'GroundingDinoModelLoader (segment anything)'
const SEG_LOADER_SAM  = 'SAMModelLoader (segment anything)'
const SEG_SEGMENT     = 'GroundingDinoSAMSegment (segment anything)'

let segCache: { at: number; ok: boolean } | null = null
/** The last answer, synchronously — for the per-request system prompt line, which cannot await. */
export function segmentationCached(): boolean { return segCache?.ok ?? false }
/** Whether the GPU box can turn a description into a mask. Cached for a minute. */
export async function segmentationAvailable(): Promise<boolean> {
  if (!comfyUrl()) return false
  if (segCache && Date.now() - segCache.at < 60_000) return segCache.ok
  let ok = false
  try {
    const res = await comfyFetch(`/object_info/${encodeURIComponent(SEG_SEGMENT)}`, undefined, 8000)
    ok = res.ok && Object.keys(await res.json() as object).length > 0
  } catch { ok = false }
  segCache = { at: Date.now(), ok }
  return ok
}

let inpaintCache: { at: number; ok: boolean } | null = null
/** Whether the graph nodes a masked edit needs exist. Core ComfyUI has them; an old build might not. */
export async function inpaintAvailable(): Promise<boolean> {
  if (!comfyUrl()) return false
  if (inpaintCache && Date.now() - inpaintCache.at < 300_000) return inpaintCache.ok
  let ok = false
  try {
    const r = await Promise.all(['SetLatentNoiseMask', 'ImageCompositeMasked', 'ImageToMask', 'GrowMask']
      .map(n => comfyFetch(`/object_info/${n}`, undefined, 8000).then(x => x.ok).catch(() => false)))
    ok = r.every(Boolean)
  } catch { ok = false }
  inpaintCache = { at: Date.now(), ok }
  return ok
}

// What one GPU box has installed says nothing about another, so every answer
// above is dropped when ComfyUI moves (Settings → AI box), the rebalance
// node's too: a cached yes from the old box would send Krea 2 draws to one
// without the node, where they fail instead of drawing without it.
onAiServiceChange(() => {
  holdModesCache = null
  structureCache = null
  segCache = null
  inpaintCache = null
  rebalanceCache = null
})

export interface FoundMask extends StoredMask { coverage: number; box: [number, number, number, number]; uploaded: string }

/**
 * Turn words into a mask on the GPU box: GroundingDINO finds the thing the
 * words name and Segment Anything traces it. The result comes back as a
 * white-on-black PNG, is stored like a painted mask, and is ALSO left in
 * ComfyUI's input directory under `uploaded` so a render that follows can
 * name it without a second round trip.
 *
 * `sourceRef` is the source as already uploaded to ComfyUI (a LoadImage name);
 * a gallery id is accepted too and uploaded here. Coverage is measured on the
 * way back so a description that matched nothing, or everything, can be said
 * out loud instead of quietly repainting the wrong amount.
 */
export async function findMask(sourceRef: string, what: string, threshold = 0.3): Promise<FoundMask | null> {
  if (!(await segmentationAvailable())) throw new Error('this GPU box cannot find parts by name — the Segment Anything node pack is not installed')
  let ref = sourceRef
  if (/^[a-f0-9]{32}$/.test(sourceRef)) {
    const entry = listImages().find(e => e.id === sourceRef)
    if (!entry) throw new Error('that picture is not in the gallery')
    ref = await uploadInput(`touchsphere-src-${entry.id}.png`, fs.readFileSync(path.join(imagesDir(), entry.file)), 'source picture')
  }
  const graph: ComfyGraph = {
    src:  { class_type: 'LoadImage', inputs: { image: ref } },
    dino: { class_type: SEG_LOADER_DINO, inputs: { model_name: 'GroundingDINO_SwinT_OGC (694MB)' } },
    sam:  { class_type: SEG_LOADER_SAM,  inputs: { model_name: 'sam_vit_b (375MB)' } },
    seg:  { class_type: SEG_SEGMENT, inputs: { sam_model: ['sam', 0], grounding_dino_model: ['dino', 0], image: ['src', 0], prompt: what.trim(), threshold } },
    m2i:  { class_type: 'MaskToImage', inputs: { mask: ['seg', 1] } },
    save: { class_type: 'SaveImage', inputs: { images: ['m2i', 0], filename_prefix: 'touchsphere-mask' } },
  }
  const promptId = await queuePrompt(graph)
  // A small poll of our own: awaitOutput() narrates into a render job, and this
  // is a side step with no frame of its own. Segmentation is seconds once the
  // two models are loaded; the first run downloads and loads them, so three
  // minutes is generous rather than tight.
  const deadline = Date.now() + 180_000
  let out: OutputRef | null = null
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 1500))
    const res = await comfyFetch(`/history/${promptId}`, undefined, 10_000)
    if (!res.ok) continue
    const hist = await res.json() as Record<string, { status?: { status_str?: string; messages?: unknown[] }; outputs?: Record<string, { images?: OutputRef[] }> }>
    const h = hist[promptId]
    if (!h) continue
    if (h.status?.status_str === 'error') {
      // The useful sentence is buried in the execution_error message; the
      // rest is timestamps. Name the node too, since "which model broke" is
      // the first question.
      const errs = (h.status.messages ?? []).filter((m): m is [string, Record<string, unknown>] =>
        Array.isArray(m) && m[0] === 'execution_error' && typeof m[1] === 'object' && m[1] !== null)
      const e = errs[0]?.[1]
      const msg = e
        ? `${String(e['node_type'] ?? e['node_id'] ?? 'a node')}: ${String(e['exception_message'] ?? '').split(/\r?\n/)[0]}`
        : JSON.stringify(h.status.messages ?? []).slice(0, 300)
      throw new Error(`the GPU box could not segment the picture — ${msg}`)
    }
    const imgs = h.outputs?.['save']?.images
    if (imgs?.length) { out = imgs[0]!; break }
  }
  if (!out) throw new Error('finding the part took too long on the GPU box')
  const bytes = await downloadOutput(out)
  const stored = saveMask(bytes)
  const m = maskCoverage(bytes) ?? { coverage: 0, box: [0, 0, 0, 0] as [number, number, number, number] }
  // Left in ComfyUI's input dir under a stable name so the render can use it.
  const uploaded = await uploadInput(`touchsphere-mask-${stored.id}.png`, bytes, 'mask')
  console.log(`[image] found "${what}" → mask ${stored.id}, ${(m.coverage * 100).toFixed(1)}% of the picture`)
  return { ...stored, ...m, uploaded }
}

/**
 * Put a stored picture into ComfyUI's input directory and return the name a
 * LoadImage node can use.
 *
 * Named after the image id with overwrite on, so redrawing the same picture
 * five times leaves one file on the GPU box rather than five. There is no
 * cleanup pass and deliberately so: these are the same PNGs the gallery already
 * caps at MAX_STORED, ComfyUI's input directory is the operator's disk, and a
 * dashboard that deletes files out of someone else's ComfyUI install is a worse
 * idea than a few megabytes.
 */
async function uploadSource(job: ImageJob): Promise<string> {
  const full = path.join(imagesDir(), job.sourceFile)
  let bytes: Buffer
  try {
    bytes = fs.readFileSync(full)
  } catch {
    throw new Error('the picture to redraw is missing from this server')
  }

  const name = `touchsphere-src-${job.source}.png`
  const form = new FormData()
  form.append('image', new Blob([new Uint8Array(bytes)], { type: 'image/png' }), name)
  form.append('type', 'input')
  form.append('overwrite', 'true')

  // No Content-Type header: fetch sets it with the multipart boundary, and
  // setting it by hand is the classic way to get a 400 with an empty body.
  const res = await comfyFetch('/upload/image', { method: 'POST', body: form }, 60_000)
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw new Error(`ComfyUI would not accept the source picture (${res.status}): ${body.slice(0, 200)}`)
  }
  const j = await res.json().catch(() => ({})) as { name?: string; subfolder?: string }
  // ComfyUI may rename on collision, so its answer wins over the name we sent.
  const saved = j.name ?? name
  const ref = j.subfolder ? `${j.subfolder}/${saved}` : saved
  console.log(`[image] ${job.id} uploaded source as ${ref} (${(bytes.length / 1024).toFixed(0)} KB)`)
  return ref
}

/**
 * The model inputs ComfyUI rejected because their choice list was empty
 * (`unet_name: 'x' not in []`), as the input names — e.g. ["unet_name"].
 * Exported for the test script.
 */
export function emptyModelFolders(nodeErrors: unknown): string[] {
  const out = new Set<string>()
  if (!nodeErrors || typeof nodeErrors !== 'object') return []
  for (const node of Object.values(nodeErrors as Record<string, { errors?: unknown }>)) {
    const errors = Array.isArray(node?.errors) ? node.errors : []
    for (const e of errors as { type?: string; extra_info?: { input_name?: string; input_config?: unknown } }[]) {
      const cfg = e?.extra_info?.input_config
      const choices = Array.isArray(cfg) ? cfg[0] : undefined
      if (e?.type === 'value_not_in_list' && Array.isArray(choices) && choices.length === 0 && e.extra_info?.input_name) {
        out.add(e.extra_info.input_name)
      }
    }
  }
  return [...out]
}

async function queuePrompt(graph: ComfyGraph): Promise<string> {
  // Qwen on llama-swap stays loaded for its ttl after reading the picture;
  // let it go first so the render has the card (see freeLlama()).
  await freeLlama()
  const res = await comfyFetch('/prompt', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    // client_id is what ComfyUI keys its WebSocket channel on. We don't listen,
    // but sending one keeps the job attributable in ComfyUI's own UI.
    body: JSON.stringify({ prompt: graph, client_id: 'touchsphere' }),
  })
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    // ComfyUI reports a bad graph as a structured node_errors blob. The useful
    // part is buried; surface it rather than "HTTP 400".
    let detail = body.slice(0, 400)
    let missing: string[] = []
    try {
      const j = JSON.parse(body) as { error?: { message?: string }; node_errors?: unknown }
      // A loader whose choice list is EMPTY means the machine has no models of
      // that kind at all — a box whose downloads never ran — not a bad pick.
      // Say that, rather than "'x.safetensors' not in []".
      missing = emptyModelFolders(j.node_errors)
      if (j.error?.message) detail = j.error.message
      if (j.node_errors && Object.keys(j.node_errors as object).length > 0) {
        detail += ` — ${JSON.stringify(j.node_errors).slice(0, 300)}`
      }
    } catch { /* non-JSON body */ }
    if (missing.length > 0) {
      let where = comfyUrl()
      try { where = new URL(where).hostname } catch { /* keep the raw URL */ }
      throw new Error(`the picture machine (${where}) has no ${missing.join(' / ')} models installed — ` +
        'its model download has not been run there; download them on that machine or pick another one under Settings → AI devices or AI box')
    }
    throw new Error(`ComfyUI rejected the workflow (${res.status}): ${detail}`)
  }
  const json = await res.json() as { prompt_id?: string }
  if (!json.prompt_id) throw new Error('ComfyUI accepted the workflow but returned no prompt_id')
  return json.prompt_id
}

interface OutputRef { filename: string; subfolder: string; type: string }

/** Poll /history until the render appears, or we run out of patience. */
/**
 * Is our prompt still sitting in ComfyUI's queue, un-started?
 *
 * Needed because /history only gains an entry when a prompt FINISHES, so from
 * here "queued behind eleven other jobs" and "rendering right now" look
 * identical — and they must not, because only one of them should burn the
 * render deadline. Returns null when ComfyUI can't be asked, which the caller
 * treats as "assume it is running": erring towards timing out is safer than
 * erring towards waiting forever.
 */
type QueueItem = { id: string; prompt: ComfyGraph }

/** ComfyUI's queue as two lists of {id, prompt}; null when it can't be asked. */
async function comfyQueue(): Promise<{ running: QueueItem[]; pending: QueueItem[] } | null> {
  try {
    const res = await comfyFetch('/queue', undefined, 10_000)
    if (!res.ok) return null
    const q = await res.json() as { queue_pending?: unknown[][]; queue_running?: unknown[][] }
    const item = (it: unknown[]): QueueItem => ({
      id: typeof it[1] === 'string' ? it[1] : '',
      prompt: (it[2] && typeof it[2] === 'object' ? it[2] : {}) as ComfyGraph,
    })
    return { running: (q.queue_running ?? []).map(item), pending: (q.queue_pending ?? []).map(item) }
  } catch {
    return null
  }
}

/**
 * At boot this server knows no jobs, so any prompt of ours still on the GPU box
 * is one nobody will collect: a restart mid-render left a stuck clip pass
 * holding the card and all of the box's RAM for over an hour. Ours is any
 * prompt that saves under a `touchsphere` prefix. Best effort, a few tries,
 * since the GPU box may come up after this server does.
 */
export async function dropOrphanPrompts(): Promise<void> {
  if (!imagesEnabled()) return
  for (let attempt = 0; attempt < 3; attempt++) {
    const q = await comfyQueue()
    if (q) {
      const ours = (it: QueueItem) => Object.values(it.prompt).some(n =>
        /^(latents\/)?touchsphere/.test(String(n?.inputs?.['filename_prefix'] ?? '')))
      const orphans = [...q.running, ...q.pending].filter(ours)
      for (const it of orphans) await dropFromQueue(it.id)
      if (orphans.length) console.log(`[startup] dropped ${orphans.length} prompt(s) an earlier run left on ComfyUI`)
      return
    }
    await new Promise(r => setTimeout(r, 60_000))
  }
}

async function stillQueued(promptId: string): Promise<boolean | null> {
  try {
    const res = await comfyFetch('/queue', undefined, 10_000)
    if (!res.ok) return null
    const q = await res.json() as {
      queue_pending?: unknown[][]
      queue_running?: unknown[][]
    }
    const idOf = (it: unknown[]): string => (typeof it[1] === 'string' ? it[1] : '')
    if ((q.queue_running ?? []).some(it => idOf(it) === promptId)) return false
    return (q.queue_pending ?? []).some(it => idOf(it) === promptId)
  } catch {
    return null
  }
}

/**
 * Drop our prompt from ComfyUI's queue.
 *
 * Called when we give up on a render, and it is the fix for a genuine death
 * spiral rather than tidiness. A timed-out job used to be abandoned while its
 * prompt stayed queued on the GPU box: the work still ran, nobody collected it,
 * and it made the queue deeper — so the NEXT render timed out sooner, leaving
 * another orphan behind it. Thirteen deep, every single render was failing
 * before it had started, and clearing the queue by hand was the only way out.
 */
async function dropFromQueue(promptId: string): Promise<void> {
  try {
    // A prompt already on the GPU is not in the pending list, so deleting it
    // does nothing: a stuck clip pass kept the card and all the RAM for over an
    // hour after we had given up on it. /interrupt stops whatever is running,
    // so only send it when that is ours.
    if ((await comfyQueue())?.running.some(it => it.id === promptId)) {
      await comfyFetch('/interrupt', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt_id: promptId }),
      }, 10_000)
      console.log(`[image] interrupted abandoned prompt ${promptId} on the GPU`)
    }
    await comfyFetch('/queue', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ delete: [promptId] }),
    }, 10_000)
    console.log(`[image] dropped abandoned prompt ${promptId} from ComfyUI's queue`)
  } catch (err) {
    // Best effort: we are already on a failure path and the render is lost
    // either way. Saying so beats throwing a second error over the first.
    console.warn('[image] could not drop the abandoned prompt:', err instanceof Error ? err.message : err)
  }
}

async function awaitOutput(promptId: string, job: ImageJob, announce = true): Promise<OutputRef[]> {
  // The deadline covers RENDERING, not queueing.
  //
  // ComfyUI is a shared box: its queue can hold work from another client, from
  // an earlier run of this server that was restarted mid-render, or simply from
  // the four pictures somebody asked for in a row. Counting that wait against a
  // render's own budget is what made a busy GPU fail every job it was given —
  // and each failure left its prompt in the queue, so the backlog grew with
  // every attempt. So the clock only advances while our prompt is not sitting
  // in the pending list, and a separate, far more generous budget bounds the
  // total so a genuinely stuck box still gives up eventually.
  // A clip is two 14B models, each read from disk on a box whose RAM cannot
  // hold both, so its render budget is far longer than a picture's.
  const budget = job.seconds ? Math.max(TIMEOUT_MS, VIDEO_TIMEOUT_MS * Math.max(1, animCost(job))) : TIMEOUT_MS
  let deadline = Date.now() + budget
  const hardStop = Date.now() + QUEUE_WAIT_MS
  // A clip's passes announce themselves (renderClip says which half is drawing).
  let announcedRunning = !announce
  let announcedQueued = false
  // A pass that waited behind other work puts its own words back once it starts.
  const resume = announce ? null : { phase: job.phase, detail: job.detail }

  while (Date.now() < deadline && Date.now() < hardStop) {
    await new Promise(r => setTimeout(r, POLL_MS))

    // Push the render deadline out for as long as we are still behind other
    // work. Checked before /history so a prompt that is merely waiting can
    // never consume the budget meant for drawing it.
    const queued = await stillQueued(promptId)
    if (queued === true) {
      deadline = Date.now() + budget
      if (!announcedQueued) {
        announcedQueued = true
        push(job, 'waiting for the GPU',
          'ComfyUI has accepted the job but is still working through other pictures ' +
          'ahead of it. The render clock has not started yet — this wait does not count ' +
          'against it, and the picture will begin as soon as the card is free.')
      }
      continue
    }
    if (announcedQueued && resume) {
      push(job, resume.phase, resume.detail)
      announcedQueued = false
    }

    const res = await comfyFetch(`/history/${encodeURIComponent(promptId)}`)
    if (!res.ok) continue                   // transient; keep waiting
    const hist = await res.json() as Record<string, {
      status?: { status_str?: string; completed?: boolean; messages?: unknown[] }
      outputs?: Record<string, Record<string, unknown>>
    }>
    const entry = hist[promptId]
    if (!entry) {
      // Not in history yet = still queued or mid-render. The first checkpoint
      // load is 20-40s of this, which is why the phase text matters.
      if (!announcedRunning && Date.now() - job.startedAt > 5000) {
        announcedRunning = true
        // Carefully NOT a claim about which part of the work is running.
        //
        // ComfyUI's /history gains an entry when a prompt FINISHES, so `!entry`
        // covers the checkpoint load and the sampling alike — real per-step
        // progress only comes over a WebSocket this server doesn't hold open.
        // The old text said "loading the model" for the whole render, which is
        // right for the first twenty seconds of a cold one and a plain untruth
        // for the two minutes after it. Warmth is the one thing we do know, so
        // that is the only thing asserted.
        const style = styleLabel(job.model) || 'this style'
        push(job, job.warm ? 'drawing' : 'loading the model',
          job.warm
            ? `${style} is already in the graphics card's memory, so this is the render ` +
              `itself — ${effectiveSteps(job)} steps at ${job.width}×${job.height}. ComfyUI ` +
              `reports nothing between accepting a job and finishing it, which is why the ` +
              `bar is measured against history rather than against real progress. ` +
              etaSentence(job)
            : `ComfyUI has taken the job. ${style} is not in the graphics card's memory ` +
              `yet, so 20-40s of this is loading it before a single step is drawn — once ` +
              `per style, and the next picture with it skips that entirely. ` +
              etaSentence(job))
      }
      continue
    }
    if (entry.status?.status_str === 'error') {
      // The node's own exception first: the message list opens with
      // execution_start and cache lines, which used to fill all 400 characters.
      const failure = (entry.status.messages ?? []).find(m => Array.isArray(m) && m[0] === 'execution_error') as [string, { node_type?: string; exception_message?: string }] | undefined
      const why = failure?.[1]?.exception_message ? `${failure[1].node_type ?? 'a node'}: ${failure[1].exception_message.trim()}` : ''
      const msg = (why || JSON.stringify(entry.status.messages ?? [])).slice(0, 400)
      throw new Error(`ComfyUI errored while rendering: ${msg}`)
    }
    // Every saved file across every output node. SaveVideo reports its clip
    // under `images` too (with `animated: [true]`), but newer builds have used
    // other keys, so any array of {filename} counts.
    const found: OutputRef[] = []
    for (const out of Object.values(entry.outputs ?? {})) {
      for (const list of Object.values(out ?? {})) {
        if (!Array.isArray(list)) continue
        for (const ref of list as Partial<OutputRef>[]) {
          // `temp` is a PreviewImage — it exists but gets swept, so it isn't a result.
          if (ref && typeof ref.filename === 'string' && ref.type !== 'temp') {
            found.push({ filename: ref.filename, subfolder: ref.subfolder ?? '', type: ref.type ?? 'output' })
          }
        }
      }
    }
    if (found.length) return found
    if (entry.status?.completed) {
      throw new Error('ComfyUI finished but produced no saved image')
    }
  }
  // Whatever we do next, this prompt must not be left on the GPU box: see
  // dropFromQueue. Awaited so the slot is actually free before the next job in
  // our own chain is submitted.
  await dropFromQueue(promptId)
  throw new Error(
    Date.now() >= hardStop
      ? `gave up after ${humanMs(QUEUE_WAIT_MS)} waiting for the image server`
      : `render did not finish within ${(budget / 1000).toFixed(0)}s`,
  )
}

async function downloadOutput(ref: OutputRef): Promise<Buffer> {
  const qs = new URLSearchParams({
    filename:  ref.filename,
    subfolder: ref.subfolder ?? '',
    type:      ref.type ?? 'output',
  })
  const res = await comfyFetch(`/view?${qs.toString()}`, undefined, 60_000)
  if (!res.ok) throw new Error(`could not download the image (HTTP ${res.status})`)
  return Buffer.from(await res.arrayBuffer())
}

/** Is ComfyUI actually there? Used by the Debug tab's connection checks. */
export async function comfyStats(): Promise<{ ok: boolean; detail: string }> {
  if (!comfyUrl()) return { ok: false, detail: 'no image server is configured (Settings → AI devices, or COMFYUI_URL) — image generation is disabled' }
  try {
    const res = await comfyFetch('/system_stats', undefined, 8000)
    if (!res.ok) return { ok: false, detail: `HTTP ${res.status} from ${comfyUrl()}` }
    const j = await res.json() as {
      devices?: { name?: string; vram_total?: number; vram_free?: number }[]
    }
    const dev = j.devices?.[0]
    const gb = (n?: number) => (n ? `${(n / 1024 ** 3).toFixed(1)} GB` : '?')
    return {
      ok: true,
      detail: dev
        ? `${dev.name ?? 'device'} — ${gb(dev.vram_free)} free of ${gb(dev.vram_total)}`
        : `reachable at ${comfyUrl()}`,
    }
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) }
  }
}

export { wire as jobWire }
