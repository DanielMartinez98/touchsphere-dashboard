// REST surface for ComfyUI image generation. The engine is in ../image.ts.
//
// Everything here is thin on purpose: POST kicks off a background job and hands
// back its id immediately, and the interesting part — progress — arrives on the
// existing SSE bus as `image` events rather than by polling this route. The GET
// endpoints exist for the case SSE can't cover: a screen that was closed while a
// render was running and needs to catch up when it reopens.

import { Router, Request, Response, raw } from 'express'
import fs from 'fs'
import {
  activeJob,
  addUploadedImage,
  cancelJob,
  findRegion,
  inpaintAvailable,
  maskPath,
  measureMask,
  saveMask,
  importWebImage,
  segmentationAvailable,
  structureAvailable,
  holdModes,
  safeTagsOn,
  inpaintPatchOn,
  styleRebalances,
  rebalanceAvailable,
  setInpaintPatchOn,
  fidelitySettings,
  setFidelity,
  type FidelitySettings,
  setSafeTags,
  comfyStats,
  comfyUrl,
  forgetImage,
  getJob,
  imagePath,
  imagesEnabled,
  jobWire,
  listImages,
  listLoras,
  listModelPatches,
  listModels,
  listWorkflowStyles,
  styleInpaintPatch,
  styleEdits,
  MAX_QUEUED,
  MAX_UPLOAD_BYTES,
  missingFiles,
  pendingJobs,
  pickLora,
  QUALITY_STEPS,
  selectedModel,
  selectedQuality,
  setSelectedModel,
  setSelectedQuality,
  startImage,
  styleDefaults,
  styleNeeds,
  styleLabel,
  stylePromptGuide,
  styleImproverGuide,
  stylePromptLength,
  styleImproverGuideDefault,
  styleOptimizations,
  styleNegativeFor,
  stylePrefixFor,
  styleUsesNegative,
  styleNegativePrefixFor,
  supersededCheckpoints,
  WORKFLOW_PREFIX,
  clearImages, styleUpscales, styleAnimates, styleTextVideo, styleIsKandinsky, styleIsH3, animDefaults, samplerChoices,
} from '../image'
import { cancelPlan, createPlan, getPlan, runPlan } from '../image-plan'
import { addStyles, createBoard, deleteBoard, estimateBoard, getBoard, listBoards, pick, renameBoard, resumeBoard, setRevealed, stopBoard } from '../image-compare'
import { findAndFetch } from '../image-web'
import { readStructure, writeStructure, DEFAULT_STRUCTURE } from '../image-structure'
import {
  buildSystemPrompt,
  improverSystemPrompt,
  DEFAULT_TEMPLATE,
  DEFAULT_VISION_TEMPLATE,
  DEFAULT_EDIT_TEMPLATE,
  editModel,
  editUserMessage,
  readPrompter,
  visionModel,
  visionUserMessage,
  writePrompter,
  addPromptOption,
  updatePromptOption,
  removePromptOption,
  setActivePrompt,
  resolvePromptOption,
  MAX_PROMPT_OPTIONS,
  ORIGINAL_NAME,
  ORIGINAL_OPTION,
} from '../image-prompt'
import { broadcast } from './system'
import {
  clearParamsFor,
  MEGAPIXEL_CHOICES,
  MULTIPLE_CHOICES,
  paramsFor,
  setParamsFor,
  REBALANCE_PRESETS,
} from '../image-params'

const router = Router()

// GET /api/image/check — is the GPU box actually there?
//
// The sibling of /api/system/check/elevenlabs, but it lives here rather than in
// the system router to avoid a require cycle: image.ts already imports
// broadcast() from routes/system, and having system import image back would
// close the loop for no gain.
//
// /system_stats is ComfyUI's cheapest authenticated-free endpoint and it returns
// the VRAM figures, which is the number you actually want when a render fails —
// "reachable" and "has room to load a checkpoint" are different questions.
router.get('/check', async (_req: Request, res: Response) => {
  const { ok, detail } = await comfyStats()
  if (!ok) {
    res.status(502).json({ error: detail, url: comfyUrl() || null })
    return
  }
  res.json({ ok: true, detail, url: comfyUrl() })
})

// GET /api/image/file/:file — serve a generated PNG off the volume.
//
// Registered FIRST: Express matches in order, and `GET /:id` below would
// otherwise swallow "file" as an image id. Same trap the guides router hit with
// its activity endpoint.
router.get('/file/:file', (req: Request, res: Response) => {
  const file = String(req.params['file'] ?? '')
  // Filenames are always the job id (16 random bytes) + .png. Reject anything
  // else rather than let a crafted name walk out of the images directory.
  // A clip made by "Animate" sits beside its poster as <id>.mp4 (or .webm).
  if (!/^[a-f0-9]{32}\.(png|mp4|webm)$/.test(file)) {
    res.status(400).json({ error: 'invalid image name' })
    return
  }
  const full = imagePath(file)
  if (!full) {
    res.status(404).json({ error: 'image not found' })
    return
  }
  if (!file.endsWith('.png')) {
    // sendFile answers Range requests, which a <video> element makes and iOS
    // insists on: a clip served as one plain stream will not play on a phone.
    res.sendFile(full, { maxAge: 31536000_000, immutable: true, headers: { 'Content-Type': file.endsWith('.mp4') ? 'video/mp4' : 'video/webm' } })
    return
  }
  res.setHeader('Content-Type', 'image/png')
  // The filename embeds a one-shot random id, so the bytes behind it never change.
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable')
  fs.createReadStream(full).pipe(res)
})

// GET /api/image/models — which checkpoints are installed, and which is picked.
//
// Asked of ComfyUI live rather than configured, so the list is exactly what a
// render can succeed with: drop a new .safetensors on the GPU box and it shows
// up here without touching the dashboard.
router.get('/models', async (_req: Request, res: Response) => {
  if (!imagesEnabled()) {
    res.status(503).json({ error: 'no image server is configured (Settings → AI devices, or COMFYUI_URL)', models: [], selected: '' })
    return
  }
  try {
    // Checkpoints and workflow styles in ONE list. Anima is three files behind
    // three loader nodes rather than a ckpt_name, so it can only appear beside
    // the checkpoints if "style" covers both kinds — which is also what makes a
    // user-supplied workflow selectable instead of a hidden global override.
    const checkpoints = await listModels()
    const workflows = listWorkflowStyles()
    // Which workflow styles can actually run. A `wf:` style is three files on
    // the GPU box's disk, and until this check existed the picker offered every
    // one of them regardless — so choosing "Anima Turbo v1.1" on a box that
    // only has the base model looked fine, queued fine, and failed twenty
    // seconds later with ComfyUI's own "value not in list". One pass over the
    // union of everything they need, so it stays a couple of requests however
    // many styles there are.
    const allNeeds = [...new Set(workflows.flatMap(w => styleNeeds(w.id)))]
    const absent = new Set(await missingFiles(allNeeds))
    // A checkpoint that a `wf:` style wraps is hidden here. It would otherwise
    // appear twice — once as the raw file ComfyUI reports, once as the style —
    // and the raw entry renders through the default SDXL graph with none of the
    // model's own settings, so it is the same model quietly set up to fail.
    const wrapped = supersededCheckpoints()
    const styles = [
      ...checkpoints.filter(n => !wrapped.has(n)).map(name => ({
        id: name, label: name, kind: 'checkpoint' as const, missing: [] as string[],
      })),
      ...workflows.map(w => ({
        id: w.id, label: w.label, kind: 'workflow' as const,
        missing: styleNeeds(w.id).filter(n => absent.has(n)),
        // An editor rather than a painter: the panel hides the strength chips,
        // relabels the button and refuses to offer "Draw it" with no source.
        ...(styleEdits(w.id) ? { edits: true } : {}),
        // An upscaler: the panel keeps it out of the Style row (it cannot draw)
        // and the viewer offers it as a button on a finished picture.
        ...(styleUpscales(w.id) ? { upscales: true } : {}),
        // Animates a picture into a clip: also not a way to draw, offered as
        // "Animate" on a finished picture in the viewer.
        ...(styleAnimates(w.id) ? { animates: true } : {}),
        ...(styleTextVideo(w.id) ? { textVideo: true } : {}),
        ...(styleIsKandinsky(w.id) ? { family: 'kandinsky' } : styleIsH3(w.id) ? { family: 'h3' } : {}),
      })),
    ]
    // What the GPU box can do to PART of a picture. Asked of ComfyUI itself, so
    // the panel offers "paint the part" only where the inpaint nodes exist and
    // "find it by name" only where the Segment Anything pack is installed —
    // a button for a node that isn't there fails a minute later with a bare
    // "node not found", which is the failure this whole file argues against.
    const [inpaint, segmentation, structure, modes] = await Promise.all([inpaintAvailable(), segmentationAvailable(), structureAvailable(), holdModes()])
    res.setHeader('Cache-Control', 'no-store')
    res.json({
      // `models` kept for older clients that predate workflow styles.
      models: checkpoints,
      styles,
      selected: selectedModel(),
      quality: selectedQuality(),
      qualities: Object.keys(QUALITY_STEPS),
      capabilities: { inpaint, segmentation, structure, holdModes: modes },
      // The pose-hold settings ride along so the Draw panel's toggle can
      // start on the user's default without a second request.
      structureSettings: readStructure(),
      // Whether the built-in `safe` / `nsfw` tags are added (Settings → Drawing).
      safeTags: safeTagsOn(),
      // Whether a style's own inpainting patch may be used (Settings → Drawing).
      inpaintPatch: inpaintPatchOn(),
    })
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    console.warn('[image] listing checkpoints failed:', detail)
    res.status(502).json({ error: detail, models: [], selected: selectedModel() })
  }
})

// POST /api/image/model  { model }
//
// Persists the choice for EVERYONE — the Draw panel and the assistant's
// generate_image both draw with it. Picking a checkpoint means "draw in this
// style", and a style that only applied to typed requests would be a bug.
router.post('/model', async (req: Request, res: Response) => {
  const model = typeof (req.body as { model?: unknown })?.model === 'string'
    ? (req.body as { model: string }).model.trim()
    : ''

  // '' is legitimate — it means "go back to whatever the workflow specifies".
  // Anything else has to be a checkpoint ComfyUI actually has, or every later
  // render fails with a "value not in list" that points nowhere near this route.
  if (model.startsWith(WORKFLOW_PREFIX)) {
    // A workflow style is validated against what this server can build, not
    // against ComfyUI's checkpoint list — it has no ckpt_name at all.
    if (!listWorkflowStyles().some(w => w.id === model)) {
      res.status(400).json({ error: `no such style: ${model}` })
      return
    }
  } else if (model) {
    try {
      const models = await listModels()
      if (!models.includes(model)) {
        res.status(400).json({ error: `no such checkpoint: ${model}`, models })
        return
      }
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : String(err) })
      return
    }
  }
  setSelectedModel(model)
  res.json({ ok: true, selected: model })
})

// POST /api/image/quality  { quality: 'draft' | 'standard' | 'high' | 'best' }
//
// Sampling steps only — see QUALITY_STEPS. Shared with the assistant for the
// same reason the style is: it's a preference about how pictures get drawn on
// this dashboard, not a property of who asked.
router.post('/quality', (req: Request, res: Response) => {
  const quality = typeof (req.body as { quality?: unknown })?.quality === 'string'
    ? (req.body as { quality: string }).quality.trim()
    : ''
  try {
    setSelectedQuality(quality)
    res.json({ ok: true, quality, steps: QUALITY_STEPS[quality] })
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : String(err),
      qualities: Object.keys(QUALITY_STEPS),
    })
  }
})

// GET /api/image/params[?style=] — the render knobs for one style.
//
// Returns three things at once because the panel needs all three to draw an
// honest control: the user's saved `values`, the `defaults` the style's own
// graph specifies (so a control sitting on "Auto" can say what auto actually
// is — cfg 8 for SDXL, cfg 4 for Anima), and the installed `loras` the turbo
// toggle can choose from.
//
// `style` defaults to the one currently selected, which is what the Draw panel
// always wants; the query parameter exists so a future settings screen can
// inspect one it isn't using.
router.get('/params', async (req: Request, res: Response) => {
  const style = typeof req.query['style'] === 'string' ? req.query['style'] : selectedModel()
  const values = paramsFor(style)
  // The LoRA list is the only part that needs the GPU box, and it must not be
  // able to blank the whole panel: a dead ComfyUI still has saved knobs worth
  // showing. Empty list, no error.
  let loras: string[] = []
  try {
    if (imagesEnabled()) loras = await listLoras()
  } catch (err) {
    console.warn('[image] listing LoRAs failed:', err instanceof Error ? err.message : err)
  }
  // The style's own inpainting patch, if it declares one, and whether the box
  // has the file — so the Advanced switch for it can say "not installed"
  // rather than flipping a control that has nothing to do. Null for a style
  // without one: the switch is then not shown at all.
  const patchFile = styleInpaintPatch(style)
  const inpaintPatch = patchFile
    ? { file: patchFile, installed: (imagesEnabled() ? await listModelPatches() : []).some(f => f.split(/[\\/]/).pop() === patchFile) }
    : null
  res.setHeader('Cache-Control', 'no-store')
  res.json({
    style,
    styleLabel: styleLabel(style),
    values,
    defaults: styleDefaults(style),
    // The text a style brings of its own, so the Settings fields can show what
    // they are overriding as a placeholder rather than starting blank. A blank
    // box over a model that HAS a published negative reads as "there is none",
    // which is the opposite of true and the reason someone would then type a
    // worse one from memory.
    text: {
      negative:      styleNegativeFor(style),
      optimizations: styleOptimizations(style),
      // Read-only: this is where a card that specifies a lead-in puts it, and
      // it is shown so the appended field's placement makes sense.
      prefix:         stylePrefixFor(style),
      negativePrefix: styleNegativePrefixFor(style),
      // False for a style with no second text encode at all (FLUX). The field
      // is then shown as not applicable rather than as an empty editable box.
      usesNegative:  styleUsesNegative(style),
      // What the prompt improver is told about this model when nothing is
      // overridden. Empty for an editor or the upscaler, where it never runs.
      improverGuide: styleImproverGuideDefault(style),
    },
    loras,
    // What turbo would use if the user leaves the LoRA on "Auto" — shown in the
    // panel so "Auto" names a file instead of being a shrug.
    autoLora: pickLora(loras, []),
    inpaintPatch,
    // Krea 2's prompt rebalance: null for any other style (the control is then
    // not shown), else whether the box has the node and the named profiles.
    rebalance: styleRebalances(style)
      ? { installed: imagesEnabled() ? await rebalanceAvailable() : false, presets: REBALANCE_PRESETS }
      : null,
    choices: { megapixels: MEGAPIXEL_CHOICES, multipleOf: MULTIPLE_CHOICES },
    // An animating style's sampling knobs: what Auto means for each, and the
    // sampler and scheduler names this ComfyUI accepts (empty when it cannot
    // be asked, and the sheet then offers the defaults only).
    ...(styleAnimates(style)
      ? { anim: { defaults: animDefaults(style), ...(imagesEnabled() ? await samplerChoices() : { samplers: [], schedulers: [] }) } }
      : {}),
    quality: selectedQuality(),
    qualitySteps: QUALITY_STEPS[selectedQuality()] ?? 0,
  })
})

// POST /api/image/params  { style?, reset?, ...knobs }
//
// A PATCH in spirit — every field is optional and anything omitted keeps its
// current value, so the panel can send one knob per tap instead of round-
// tripping the whole object and risking a stale overwrite. `reset: true`
// forgets the style's knobs entirely and hands back the defaults.
router.post('/params', (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Record<string, unknown>
  const style = typeof body['style'] === 'string' ? body['style'] : selectedModel()
  const values = body['reset'] === true ? clearParamsFor(style) : setParamsFor(style, body)
  res.json({ ok: true, style, values, defaults: styleDefaults(style) })
})

// GET /api/image/job/:id — one job's state, for a client that reconnected.
router.get('/job/:id', (req: Request, res: Response) => {
  const job = getJob(String(req.params['id'] ?? ''))
  if (!job) {
    res.status(404).json({ error: 'no such job' })
    return
  }
  res.json(jobWire(job))
})

// GET /api/image/active — whatever is rendering right now, or null.
// This is what lets the overlay show a live job after a page reload.
router.get('/active', (_req: Request, res: Response) => {
  const job = activeJob()
  res.json(job ? jobWire(job) : null)
})

// GET /api/image/queue — everything waiting or drawing, in order.
//
// The catch-up half of the queue, for the same reason /active was: SSE only
// carries what happens from now on, so a panel opened while four renders are
// stacked up would show an empty list and a busy GPU. The client keeps its own
// copy from `image` frames after this.
// ── Edit plans: one request, several renders ─────────────────────────────

// POST /api/image/plan { source, request, run? } — look at the picture and
// split the request into steps. Answers at once with the plan in `planning`;
// the steps arrive over the `image-plan` SSE event. With run:true the steps
// start as soon as they exist; otherwise POST /plan/:id/run after reading it.
router.post('/plan', (req: Request, res: Response) => {
  if (!imagesEnabled()) { res.status(503).json({ error: 'no image server is configured (Settings → AI devices, or COMFYUI_URL)' }); return }
  const body = req.body as Record<string, unknown> | undefined
  const source = typeof body?.['source'] === 'string' && /^[a-f0-9]{32}$/.test(body['source']) ? body['source'] : ''
  const request = typeof body?.['request'] === 'string' ? body['request'].trim() : ''
  if (!source || !request) { res.status(400).json({ error: 'source (a gallery id) and request (what to change) are required' }); return }
  // `minSteps` is the panel's "More steps": re-plan the same request finer.
  const minSteps = typeof body?.['minSteps'] === 'number' ? body['minSteps'] : 0
  const plan = createPlan(source, request, body?.['run'] === true, minSteps)
  res.status(plan.status === 'failed' ? 400 : 202).json(plan)
})

router.get('/plan/:id', (req: Request, res: Response) => {
  const plan = getPlan(String(req.params['id'] ?? ''))
  if (!plan) { res.status(404).json({ error: 'no such plan' }); return }
  res.setHeader('Cache-Control', 'no-store')
  res.json(plan)
})

router.post('/plan/:id/run', async (req: Request, res: Response) => {
  const plan = await runPlan(String(req.params['id'] ?? ''))
  if (!plan) { res.status(404).json({ error: 'no such plan' }); return }
  res.json(plan)
})

router.post('/plan/:id/cancel', (req: Request, res: Response) => {
  const plan = cancelPlan(String(req.params['id'] ?? ''))
  if (!plan) { res.status(404).json({ error: 'no such plan' }); return }
  res.json(plan)
})

// ── Model comparisons (image-compare.ts) ──
//
// GET  /compare                    every board, newest first
// POST /compare/estimate           { styles, pictures, improve } → { ms } before anything is queued
// POST /compare                    { prompts[], styles[], seeds, width, height, orientation, improve, promptOption, blind, name }
//                                  kind 'video' + source (a gallery id) + seconds: animators on one picture
// GET  /compare/:id
// POST /compare/:id/pick           { row, style|null }
// POST /compare/:id/reveal         { revealed }
// POST /compare/:id/stop | /resume
// POST /compare/:id/styles         { styles[] } — add columns to a board that exists
// POST /compare/:id/name           { name }
// DELETE /compare/:id              ?keep=1 keeps the pictures in the gallery's test pile
const strList = (v: unknown, max = 64): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, max) : []

router.get('/compare', (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store')
  res.json({ boards: listBoards() })
})

router.post('/compare/estimate', (req: Request, res: Response) => {
  const body = req.body as Record<string, unknown> | undefined
  const styles = strList(body?.['styles'])
  const pictures = typeof body?.['pictures'] === 'number' ? Math.max(1, Math.min(64, body['pictures'])) : 1
  res.json({ ms: estimateBoard(styles, pictures, body?.['improve'] !== false) })
})

router.post('/compare', async (req: Request, res: Response) => {
  if (!imagesEnabled()) { res.status(503).json({ error: 'no image server is configured (Settings → AI devices, or COMFYUI_URL)' }); return }
  const body = req.body as Record<string, unknown> | undefined
  const num = (k: string) => typeof body?.[k] === 'number' && Number.isFinite(body[k]) ? body[k] as number : undefined
  const o = body?.['orientation']
  try {
    const b = await createBoard({
      ...(body?.['kind'] === 'video' || body?.['kind'] === 'text-video' ? { kind: body['kind'] } : {}),
      ...(typeof body?.['source'] === 'string' && /^[a-f0-9]{32}$/.test(body['source']) ? { source: body['source'] } : {}),
      ...(num('seconds') !== undefined ? { seconds: num('seconds')! } : {}),
      prompts: strList(body?.['prompts'], 6),
      styles: strList(body?.['styles']),
      seeds: num('seeds') ?? 1,
      ...(o === 'portrait' || o === 'landscape' || o === 'square' ? { orientation: o } : {}),
      ...(num('width') !== undefined ? { width: num('width')! } : {}),
      ...(num('height') !== undefined ? { height: num('height')! } : {}),
      improve: body?.['improve'] !== false,
      ...(typeof body?.['promptOption'] === 'string' && /^(original|opt-[a-f0-9]{6})$/.test(body['promptOption']) ? { promptOption: body['promptOption'] } : {}),
      blind: body?.['blind'] === true,
      ...(typeof body?.['name'] === 'string' ? { name: body['name'] } : {}),
    })
    res.status(202).json(b)
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) })
  }
})

router.get('/compare/:id', (req: Request, res: Response) => {
  const b = getBoard(String(req.params['id'] ?? ''))
  if (!b) { res.status(404).json({ error: 'no such comparison' }); return }
  res.setHeader('Cache-Control', 'no-store')
  res.json(b)
})

router.post('/compare/:id/pick', (req: Request, res: Response) => {
  const body = req.body as Record<string, unknown> | undefined
  try {
    const b = pick(String(req.params['id'] ?? ''), Number(body?.['row']), typeof body?.['style'] === 'string' ? body['style'] : null)
    if (!b) { res.status(404).json({ error: 'no such comparison' }); return }
    res.json(b)
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) })
  }
})

router.post('/compare/:id/reveal', (req: Request, res: Response) => {
  const b = setRevealed(String(req.params['id'] ?? ''), (req.body as { revealed?: unknown } | undefined)?.revealed !== false)
  if (!b) { res.status(404).json({ error: 'no such comparison' }); return }
  res.json(b)
})

router.post('/compare/:id/stop', (req: Request, res: Response) => {
  const b = stopBoard(String(req.params['id'] ?? ''))
  if (!b) { res.status(404).json({ error: 'no such comparison' }); return }
  res.json(b)
})

router.post('/compare/:id/resume', (req: Request, res: Response) => {
  if (!imagesEnabled()) { res.status(503).json({ error: 'no image server is configured' }); return }
  const b = resumeBoard(String(req.params['id'] ?? ''))
  if (!b) { res.status(404).json({ error: 'no such comparison' }); return }
  res.json(b)
})

router.post('/compare/:id/styles', async (req: Request, res: Response) => {
  try {
    const b = await addStyles(String(req.params['id'] ?? ''), strList((req.body as Record<string, unknown> | undefined)?.['styles']))
    res.json(b)
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) })
  }
})

router.post('/compare/:id/name', (req: Request, res: Response) => {
  const name = (req.body as { name?: unknown } | undefined)?.name
  const b = renameBoard(String(req.params['id'] ?? ''), typeof name === 'string' ? name : '')
  if (!b) { res.status(404).json({ error: 'no such comparison' }); return }
  res.json(b)
})

router.delete('/compare/:id', (req: Request, res: Response) => {
  if (!deleteBoard(String(req.params['id'] ?? ''), req.query['keep'] !== '1')) { res.status(404).json({ error: 'no such comparison' }); return }
  res.json({ ok: true })
})

router.get('/queue', (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store')
  res.json({ max: MAX_QUEUED, jobs: pendingJobs().map(jobWire) })
})

// POST /api/image/job/:id/cancel — drop one render that hasn't started.
//
// 409 rather than 404 when the job exists but is already drawing or done: those
// are different problems for the caller, and "no such job" would send someone
// looking for a bug that isn't there.
router.post('/job/:id/cancel', (req: Request, res: Response) => {
  const id = String(req.params['id'] ?? '')
  const job = cancelJob(id)
  if (job) {
    res.json({ ok: true, job: jobWire(job) })
    return
  }
  if (getJob(id)) {
    res.status(409).json({ error: 'that picture is already being drawn — it can only be deleted after' })
    return
  }
  res.status(404).json({ error: 'no such job' })
})

// POST /api/image/generate  { prompt, negative?, width?, height?, seed?, source?, denoise? }
//
// `source` is the id of a picture already in the gallery and turns this into a
// REDRAW: it is encoded to a latent and the sampler starts from that, with
// `denoise` saying how much of it to throw away. The size then comes from the
// source, so width/height are ignored — see startImage().
// Returns the queued job — NOT the finished image. Renders take seconds to
// minutes and holding the request open for that would tie up the Pi's socket
// and time out behind Caddy.
router.post('/generate', (req: Request, res: Response) => {
  if (!imagesEnabled()) {
    res.status(503).json({ error: 'no image server is configured — pick a picture machine under Settings → AI devices, or set COMFYUI_URL' })
    return
  }
  // Checked here as well as in startImage() so the panel gets a status it can
  // act on — the tap half shows this text under the button, where the person
  // who just tapped is looking, rather than opening a frame that says it failed.
  if (pendingJobs().length >= MAX_QUEUED) {
    res.status(429).json({
      error: `The queue is full — ${MAX_QUEUED} pictures are already waiting. Let one finish first.`,
    })
    return
  }
  const body = req.body as Record<string, unknown> | undefined
  const prompt = typeof body?.['prompt'] === 'string' ? body['prompt'].trim() : ''
  if (!prompt) {
    res.status(400).json({ error: 'prompt is required' })
    return
  }
  const num = (k: string): number | undefined => {
    const v = body?.[k]
    return typeof v === 'number' && Number.isFinite(v) ? v : undefined
  }
  const source = typeof body?.['source'] === 'string' && /^[a-f0-9]{32}$/.test(body['source'])
    ? body['source'] : ''
  // Same reasoning as the queue-full check above: startImage() refuses this
  // too, but the panel wants a status it can print under the button.
  const style = typeof body?.['model'] === 'string' && body['model'] ? body['model'] : selectedModel()
  if ((styleEdits(style) || styleUpscales(style) || (styleAnimates(style) && !styleTextVideo(style))) && !source) {
    res.status(400).json({
      error: 'This style changes an existing picture rather than drawing one — tap "Change this" ' +
             'on a picture first, or pick a different style.',
    })
    return
  }
  const job = startImage({
    prompt,
    ...(typeof body?.['model'] === 'string' && body['model'] ? { model: body['model'] } : {}),
    ...(typeof body?.['negative'] === 'string' ? { negative: body['negative'] } : {}),
    ...(num('steps') !== undefined ? { steps: num('steps')! } : {}),
    ...(num('cfg')   !== undefined ? { cfg:   num('cfg')!   } : {}),
    ...(num('width')  !== undefined ? { width:  num('width')!  } : {}),
    ...(num('height') !== undefined ? { height: num('height')! } : {}),
    ...(num('seed')   !== undefined ? { seed:   num('seed')!   } : {}),
    // Validated against the gallery in startImage() rather than here, so the
    // refusal arrives on the same channel every other outcome does — as a
    // failed job with a sentence in it, not as a 400 the overlay has no frame
    // for. The shape check is here because an id is a filename stem.
    ...(source ? { source } : {}),
    ...(num('denoise') !== undefined ? { denoise: num('denoise')! } : {}),
    // A clip's length, for an animating style. Clamped in startImage().
    ...(num('seconds') !== undefined ? { seconds: num('seconds')! } : {}),
    // Change only part of it: a painted mask's id, or the part in words.
    ...(typeof body?.['mask'] === 'string' && /^[a-f0-9]{32}$/.test(body['mask']) ? { mask: body['mask'] } : {}),
    ...(typeof body?.['region'] === 'string' && body['region'].trim() ? { region: body['region'].trim() } : {}),
    // Keep the pose through a ControlNet. Omitted means yes for a redraw.
    ...(typeof body?.['structure'] === 'boolean' ? { structure: body['structure'] } : {}),
    ...(body?.['hold'] === 'lines' || body?.['hold'] === 'body' || body?.['hold'] === 'pose' ? { hold: body['hold'] } : {}),
    ...(typeof body?.['holdStrength'] === 'number' ? { holdStrength: body['holdStrength'] } : {}),
    ...(typeof body?.['holdEnd'] === 'number' ? { holdEnd: body['holdEnd'] } : {}),
    ...(body?.['holdDetail'] === 'fine' || body?.['holdDetail'] === 'normal' || body?.['holdDetail'] === 'coarse'
      ? { holdDetail: body['holdDetail'] } : {}),
    // Omitted rather than defaulted when the panel doesn't say: undefined means
    // "use the saved default", which is resolved in startImage() at queue time.
    ...(typeof body?.['improve'] === 'boolean' ? { improve: body['improve'] } : {}),
    // Which of the improver's options to rewrite with. Shape-checked only; an
    // id that no longer exists falls back to the original at queue time.
    ...(typeof body?.['promptOption'] === 'string' && /^(original|opt-[a-f0-9]{6})$/.test(body['promptOption'])
      ? { promptOption: body['promptOption'] } : {}),
  })
  res.status(202).json(jobWire(job))
})

// GET /api/image/prompter — the prompt improver's settings.
//
// Returns the template AND what it currently expands to for the style that is
// selected, because a template full of {{placeholders}} is genuinely hard to
// judge in the abstract — the preview is what shows that picking FLUX and
// picking NoobAI produce two different system prompts from the same words.
router.get('/prompter', (_req: Request, res: Response) => {
  res.json(prompterView())
})

/**
 * Everything the improver's two screens draw, in one shape: GET answers with
 * it, and so does every change below, so a screen never has to guess what a
 * save did to the rest (deleting the option in use moves the choice back to
 * the original, for one).
 */
function prompterView() {
  const settings = readPrompter()
  const style = selectedModel()
  const active = resolvePromptOption()
  return {
    ...settings,
    // The improver's ways of asking. The original is `template` and is listed
    // under its own fields; these are the extra ones, created in Settings and
    // chosen in the Draw panel.
    options:      settings.options,
    active:       active.id,
    activeName:   active.name,
    originalId:   ORIGINAL_OPTION,
    originalName: ORIGINAL_NAME,
    maxOptions:   MAX_PROMPT_OPTIONS,
    defaultTemplate: DEFAULT_TEMPLATE,
    style:      style,
    styleLabel: styleLabel(style),
    // The model-specific half, shown separately so it is obvious it comes from
    // the app rather than from anything the user has to maintain.
    guidance:   stylePromptGuide(style),
    // What the improver will actually be told: the CHOSEN option's
    // instructions expanded for this style, which is what a new picture gets.
    preview:    improverSystemPrompt(active.template, {
      label:    styleLabel(style),
      guidance: stylePromptGuide(style),
      bestPractices: styleImproverGuide(style),
      length:   stylePromptLength(style),
    }),
    // The look-at-the-picture half of a redraw: its template, the default
    // for "reset", what it expands to for this style, the fixed user turn it
    // is paired with, and which model actually sees the picture.
    defaultVisionTemplate: DEFAULT_VISION_TEMPLATE,
    visionPreview: buildSystemPrompt(settings.visionTemplate, {
      label:    styleLabel(style),
      guidance: stylePromptGuide(style),
    }),
    visionUserMessage: visionUserMessage('<what you typed>'),
    visionModel: visionModel(),
    // The instruction rewriter: the one model call in the editing path. It
    // runs only when an edit came back having changed almost nothing.
    defaultEditTemplate: DEFAULT_EDIT_TEMPLATE,
    editPreview: buildSystemPrompt(settings.editTemplate, {
      label:    styleLabel(style),
      guidance: stylePromptGuide(style),
    }),
    editUserMessage: editUserMessage('<what you typed>'),
    editModel: editModel(),
  }
}

/** Tell every open screen the improver changed: the phone's Settings and the kiosk's Draw panel are two hooks. */
function prompterChanged(): void {
  broadcast('image-prompter', {})
}

// POST /api/image/prompter/options { name? } — a new way of asking, copied from the original.
router.post('/prompter/options', (req: Request, res: Response) => {
  const name = (req.body as { name?: unknown } | undefined)?.name
  try {
    const option = addPromptOption(typeof name === 'string' ? name : undefined)
    console.log(`[image] prompt improver: added "${option.name}"`)
    prompterChanged()
    res.status(201).json({ ...prompterView(), created: option.id })
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) })
  }
})

// PATCH /api/image/prompter/options/:id { name?, template? } — rename it, or change what it says.
router.patch('/prompter/options/:id', (req: Request, res: Response) => {
  const body = (req.body ?? {}) as { name?: unknown; template?: unknown }
  try {
    const option = updatePromptOption(String(req.params['id']), body)
    console.log(`[image] prompt improver: "${option.name}"${typeof body.name === 'string' ? ' renamed' : ''}${typeof body.template === 'string' ? ' edited' : ''}`)
    prompterChanged()
    res.json(prompterView())
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) })
  }
})

// DELETE /api/image/prompter/options/:id — the original takes over if it was in use.
router.delete('/prompter/options/:id', (req: Request, res: Response) => {
  let removed = false
  try {
    removed = removePromptOption(String(req.params['id']))
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) })
    return
  }
  if (!removed) { res.status(404).json({ error: 'That option no longer exists.' }); return }
  console.log(`[image] prompt improver: removed ${req.params['id']}`)
  prompterChanged()
  res.json(prompterView())
})

// POST /api/image/prompter/active { id } — which way of asking new pictures use. The Draw panel's chips.
router.post('/prompter/active', (req: Request, res: Response) => {
  const id = (req.body as { id?: unknown } | undefined)?.id
  if (typeof id !== 'string') { res.status(400).json({ error: 'id is required' }); return }
  try {
    setActivePrompt(id)
    console.log(`[image] prompt improver: now using ${resolvePromptOption(id).name}`)
    prompterChanged()
    res.json(prompterView())
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) })
  }
})

// GET /api/image/lineage/:id — the chain of pictures this one came from, and
// for each link, everything that decided how it turned out.
//
// It exists for one question — "why did this come back unchanged?" — which
// cannot be answered from the picture alone: the reason is always in what the
// render was ASKED, and the settings that quietly overrode it (the region that
// missed, the pose hold that pinned the very lines you wanted gone, an edit
// whose prompt told the model to keep everything). All of that is already
// recorded per picture; this walks the `source` links and hands it over in one
// request so the viewer can draw it.
router.get('/lineage/:id', (req: Request, res: Response) => {
  const all = listImages()
  const byId = new Map(all.map(e => [e.id, e]))
  const chain: typeof all = []
  let cur = byId.get(String(req.params['id'] ?? ''))
  // Oldest first, and bounded: a redraw chain is user-made data and a cycle
  // (however it got there) must not hang the request.
  const seen = new Set<string>()
  while (cur && !seen.has(cur.id) && chain.length < 24) {
    seen.add(cur.id)
    chain.unshift(cur)
    const src = cur.settings?.source
    cur = src ? byId.get(src) : undefined
  }
  if (chain.length === 0) { res.status(404).json({ error: 'no such picture' }); return }
  res.setHeader('Cache-Control', 'no-store')
  res.json({
    chain: chain.map(e => ({
      id: e.id,
      url: `/api/image/file/${e.file}`,
      prompt: e.prompt,
      width: e.width, height: e.height,
      at: e.at,
      origin: e.origin ?? 'render',
      settings: e.settings ?? null,
      // The mask as a url, so the region can be drawn over the thumbnail.
      maskUrl: e.settings?.maskFile ? `/api/image/mask/${e.settings.maskFile}` : null,
      // Whether the picture it came from is still in the gallery; a pruned
      // one leaves a link that goes nowhere, and the view says so.
      sourceMissing: !!e.settings?.source && !byId.has(e.settings.source),
    })),
  })
})

// ── Safety tags ──────────────────────────────────────────────────────────────

// GET/POST /api/image/fidelity — what is added for a named character on Anima:
// the creator's @ tag, the meta tag, the user's own tags.
router.get('/fidelity', (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store')
  res.json(fidelitySettings())
})
router.post('/fidelity', (req: Request, res: Response) => {
  const body = (req.body ?? {}) as Partial<FidelitySettings>
  res.json(setFidelity(body))
})

// GET/POST /api/image/safety { safeTags } — whether the built-in `safe` prefix
// tag and `nsfw` negative tag are added for every style.
router.get('/safety', (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store')
  res.json({ safeTags: safeTagsOn() })
})
router.post('/safety', (req: Request, res: Response) => {
  const body = req.body as { safeTags?: unknown } | undefined
  if (typeof body?.safeTags !== 'boolean') { res.status(400).json({ error: 'safeTags must be a boolean' }); return }
  setSafeTags(body.safeTags)
  res.json({ safeTags: safeTagsOn() })
})

// GET/POST /api/image/inpaint-patch { on } — whether a style's own inpainting
// patch (Anima's LLLite file) is used for masked edits, for every style at
// once. The per-style switch in Draw → Advanced still applies underneath.
router.get('/inpaint-patch', (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store')
  res.json({ on: inpaintPatchOn() })
})
router.post('/inpaint-patch', (req: Request, res: Response) => {
  const body = req.body as { on?: unknown } | undefined
  if (typeof body?.on !== 'boolean') { res.status(400).json({ error: 'on must be a boolean' }); return }
  setInpaintPatchOn(body.on)
  res.json({ on: inpaintPatchOn() })
})

// ── Keeping the pose ─────────────────────────────────────────────────────────

// GET /api/image/structure — the settings, their defaults, and which hold
// modes this box can actually run (body and pose need comfyui_controlnet_aux).
router.get('/structure', async (_req: Request, res: Response) => {
  const [available, modes] = await Promise.all([structureAvailable(), holdModes()])
  res.setHeader('Cache-Control', 'no-store')
  res.json({ ...readStructure(), defaults: DEFAULT_STRUCTURE, available, modes })
})

// POST /api/image/structure — patch any of enabled / mode / strength / end / detail.
router.post('/structure', (req: Request, res: Response) => {
  const body = req.body as Record<string, unknown> | undefined
  const patch: Record<string, unknown> = {}
  for (const k of ['enabled', 'mode', 'strength', 'end', 'detail']) if (body && k in body) patch[k] = body[k]
  res.json(writeStructure(patch))
})

// POST /api/image/prompter — patch one or more of its settings.
router.post('/prompter', (req: Request, res: Response) => {
  const body = req.body as Record<string, unknown> | undefined
  const patch: {
    enabled?: boolean; template?: string; model?: string
    visionTemplate?: string; editTemplate?: string; editModel?: string; retryBelow?: number; rewordFreely?: boolean; thinkLong?: boolean
    preEnabled?: boolean; preTemplate?: string; preModel?: string
  } = {}
  if (typeof body?.['enabled']  === 'boolean') patch.enabled  = body['enabled']
  if (typeof body?.['template'] === 'string')  patch.template = body['template']
  if (typeof body?.['model']    === 'string')  patch.model    = body['model']
  if (typeof body?.['visionTemplate'] === 'string') patch.visionTemplate = body['visionTemplate']
  if (typeof body?.['editTemplate'] === 'string') patch.editTemplate = body['editTemplate']
  if (typeof body?.['editModel']    === 'string') patch.editModel    = body['editModel']
  if (typeof body?.['retryBelow']   === 'number') patch.retryBelow   = body['retryBelow']
  if (typeof body?.['rewordFreely'] === 'boolean') patch.rewordFreely = body['rewordFreely']
  if (typeof body?.['thinkLong']    === 'boolean') patch.thinkLong    = body['thinkLong']
  if (typeof body?.['preEnabled']   === 'boolean') patch.preEnabled   = body['preEnabled']
  if (typeof body?.['preTemplate']  === 'string')  patch.preTemplate  = body['preTemplate']
  if (typeof body?.['preModel']     === 'string')  patch.preModel     = body['preModel']
  const saved = writePrompter(patch)
  console.log(
    `[image] prompt improver ${saved.enabled ? 'on' : 'off'}` +
    `${patch.template !== undefined ? ', template edited' : ''}` +
    `${patch.visionTemplate !== undefined ? ', redraw template edited' : ''}` +
    `${patch.editTemplate !== undefined ? ', edit-instruction template edited' : ''}` +
    `${patch.editModel !== undefined ? `, editModel=${saved.editModel || '(follows the vision model)'}` : ''}` +
    `${patch.retryBelow !== undefined ? `, retryBelow=${saved.retryBelow > 0 ? `${Math.round(saved.retryBelow * 100)}%` : 'never'}` : ''}` +
    `${patch.model !== undefined ? `, model=${saved.model || '(default)'}` : ''}`+
    `${patch.preEnabled !== undefined ? `, pre-improver ${saved.preEnabled ? 'on' : 'off'}` : ''}`,
  )
  prompterChanged()
  res.json(saved)
})

// POST /api/image/web { query } — find a picture on the web and put it in the
// gallery, where it can be redrawn like anything else.
router.post('/web', async (req: Request, res: Response) => {
  const q = typeof (req.body as { query?: unknown })?.query === 'string'
    ? (req.body as { query: string }).query.trim() : ''
  if (!q) { res.status(400).json({ error: 'query is required' }); return }
  try {
    const got = await findAndFetch(q)
    if (!got) { res.status(404).json({ error: `nothing usable came back for "${q}"` }); return }
    const credit = [got.hit.source, got.hit.license].filter(Boolean).join(' · ')
    const entry = await importWebImage(got.bytes, got.type, got.hit.title || q, {
      sourceUrl: got.hit.pageUrl || got.hit.url,
      credit,
    })
    res.status(201).json({ ...entry, url: `/api/image/file/${entry.file}` })
  } catch (err) {
    res.status(502).json({ error: err instanceof Error ? err.message : String(err) })
  }
})

// ── Masks: which part of a picture may change ────────────────────────────────

// POST /api/image/mask — a mask the user painted, as raw PNG bytes (white =
// change). Stored beside the gallery, not in it; the id goes on the next
// generate as `mask`.
router.post(
  '/mask',
  raw({ type: ['image/png'], limit: MAX_UPLOAD_BYTES }),
  (req: Request, res: Response) => {
    const bytes = req.body as unknown
    if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
      res.status(400).json({ error: 'send the mask PNG as the request body with Content-Type: image/png' })
      return
    }
    try {
      const m = saveMask(bytes)
      const measured = measureMask(m.file)
      res.status(201).json({ ...m, url: `/api/image/mask/${m.file}`, coverage: measured?.coverage ?? null })
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) })
    }
  },
)

// POST /api/image/mask/find { source, what, threshold? } — have the GPU box
// find the part named in words and return it as a mask, WITH how much of the
// picture it covers, so the panel can show the outline and the user can say
// "no, not that" before a render is spent on it.
router.post('/mask/find', async (req: Request, res: Response) => {
  if (!imagesEnabled()) { res.status(503).json({ error: 'no image server is configured (Settings → AI devices, or COMFYUI_URL)' }); return }
  const body = req.body as Record<string, unknown> | undefined
  const source = typeof body?.['source'] === 'string' && /^[a-f0-9]{32}$/.test(body['source']) ? body['source'] : ''
  const what = typeof body?.['what'] === 'string' ? body['what'].trim().slice(0, 120) : ''
  const threshold = typeof body?.['threshold'] === 'number' ? Math.max(0.05, Math.min(0.9, body['threshold'])) : 0.3
  if (!source || !what) { res.status(400).json({ error: 'source (a gallery id) and what (the part, in words) are required' }); return }
  try {
    const found = await findRegion(source, what, threshold)
    if (!found) { res.status(502).json({ error: 'the GPU box returned no mask' }); return }
    res.json({ id: found.id, url: `/api/image/mask/${found.file}`, width: found.width, height: found.height, coverage: found.coverage, box: found.box })
  } catch (err) {
    res.status(502).json({ error: err instanceof Error ? err.message : String(err) })
  }
})

// GET /api/image/mask/:file — the mask PNG, for the panel's preview overlay.
router.get('/mask/:file', (req: Request, res: Response) => {
  const file = String(req.params['file'] ?? '')
  if (!/^[a-f0-9]{32}\.png$/.test(file)) { res.status(400).json({ error: 'invalid mask name' }); return }
  const full = maskPath(file)
  if (!full) { res.status(404).json({ error: 'mask not found' }); return }
  res.setHeader('Content-Type', 'image/png')
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable')
  fs.createReadStream(full).pipe(res)
})

// POST /api/image/upload — add a picture of the user's own to the gallery.
//
// Raw PNG bytes, not multipart: the client has already drawn whatever the user
// picked onto a canvas and exported it, so there is exactly one file and no
// fields to go with it — and a multipart parser would be a dependency bought
// for nothing. The canvas step is also what normalises HEIC, JPEG and whatever
// else a phone hands over into the one format the gallery stores.
//
// The caption rides in a header rather than the body for the same reason: the
// body IS the file.
router.post(
  '/upload',
  raw({ type: ['image/png'], limit: MAX_UPLOAD_BYTES }),
  (req: Request, res: Response) => {
    const bytes = req.body as unknown
    if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
      res.status(400).json({ error: 'send the PNG bytes as the request body with Content-Type: image/png' })
      return
    }
    // A header is latin-1 on the wire, so the client sends it URI-encoded.
    let caption = ''
    const raw_caption = req.get('x-image-caption')
    if (raw_caption) {
      try { caption = decodeURIComponent(raw_caption) } catch { caption = raw_caption }
    }
    try {
      res.status(201).json(addUploadedImage(bytes, caption))
    } catch (err) {
      // pngSize() refusing is the expected failure and it is the user's file,
      // not a server fault, so it is a 400 with the reason rather than a 500.
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) })
    }
  },
)

// GET /api/image — the gallery, newest first.
router.get('/', (_req: Request, res: Response) => {
  // Freshly generated images are the whole point of asking, and a heuristically
  // cached list means the newest one is missing from it — the same trap
  // /api/guides hit before it started sending no-store.
  res.setHeader('Cache-Control', 'no-store')
  res.json({
    enabled: imagesEnabled(),
    // `modelLabel` is resolved here rather than stored, so an image drawn before
    // settings were recorded still gets a readable style name — and so the
    // client never has to carry the `wf:` id table to caption a picture.
    images: listImages().map(e => ({
      ...e,
      // The model conversations are tens of kilobytes a picture, and only the
      // "How it was made" view reads them (from /lineage), so the list that
      // every screen polls and the phone caches leaves them out.
      // A picture drawn before `ai` was recorded still says which models wrote it.
      ...(e.settings?.conversation ? {
        settings: {
          ...e.settings, conversation: undefined,
          ai: e.settings.ai ?? e.settings.conversation.map(c => ({ purpose: c.purpose, model: c.model })),
        },
      } : {}),
      url: `/api/image/file/${e.file}`,
      ...(e.video ? { videoUrl: `/api/image/file/${e.video}` } : {}),
      modelLabel: styleLabel(e.settings?.style ?? e.model ?? ''),
    })),
  })
})

// DELETE /api/image — the whole gallery. The panel asks twice before calling.
router.delete('/', (_req: Request, res: Response) => {
  res.json({ ok: true, removed: clearImages() })
})

// DELETE /api/image/:id — drop one image and its file.
router.delete('/:id', (req: Request, res: Response) => {
  const id = String(req.params['id'] ?? '')
  if (!/^[a-f0-9]{32}$/.test(id)) {
    res.status(400).json({ error: 'invalid image id' })
    return
  }
  if (!forgetImage(id)) {
    res.status(404).json({ error: 'no such image' })
    return
  }
  res.json({ ok: true })
})

export default router
