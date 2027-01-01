// The generated-image gallery, and the tap half of drawing.
//
// The voice half already existed (`generate_image` → a display payload →
// ImageOverlay). This is the other half of the rule the rest of the app follows:
// everything reachable by asking is reachable by tapping. Same store on disk,
// same job engine — the widget just POSTs the request the assistant would have.
//
// Refreshes off the shared `image` SSE event rather than polling, so a picture
// the ASSISTANT was asked for appears in the widget's grid too, without the
// widget knowing anything about the conversation.

import { useCallback, useEffect, useState } from 'react'
import { onServerEvent } from './useServerEvents'

/**
 * How a picture was drawn, as the server recorded it at the moment it landed.
 *
 * Every field is optional in practice — anything in the gallery from before the
 * server started recording this has no `settings` at all — so the UI prints
 * what is there and says nothing about what isn't, rather than captioning a
 * picture with a row of zeros. Mirrors ImageSettings in server/src/image.ts.
 */
export interface ImageSettings {
  style:      string
  styleLabel: string
  steps:      number
  cfg:        number
  sampler:    string
  scheduler:  string
  negative:   string
  lora?:         string
  loraStrength?: number
  source?:  string
  denoise?: number
  /** Only part of the source was repainted; `region` is what was named, if it was found by name. */
  mask?:    boolean
  region?:  string
  /** The ControlNet that held the pose during a redraw, when one did. */
  controlnet?: string
  /** The model's own inpainting patch that shaped a masked edit, when one was installed (Anima's LLLite file). */
  inpaintPatch?: string
  /** A masked edit on a style that has a patch ran without it: switched off, or the file was missing. */
  inpaintPatchSkipped?: 'off' | 'missing'
  /** How much of the source actually changed, 0-1. Absent for a fresh render or an older picture. */
  changed?:    number
  maskFile?:   string
  prefix?:     string
  /** The prompt as sent, prefix and booster included. */
  fullPrompt?: string
  tookMs:   number
  /** Set only when the prompt improver rewrote the prompt — see image-prompt.ts. */
  promptOriginal?: string
  retriedWith?:    string
  retryFailed?:    string
  improvedBy?:     string
  /** Which of the improver's ways of asking rewrote it: "Original" or an option's name. */
  improvedWith?:   string
  /** What the improver worked out before writing the prompt. */
  improverNotes?:  string
  /** Every model conversation behind the prompt, verbatim. Only /lineage sends it; the gallery list leaves it out. */
  conversation?:   AiExchange[]
  /** Which model did each AI step, in order, and whether a backup stood in for the main one. */
  ai?:             AiStepUsed[]
  /** Drawn in two passes: the composition at this size first, then enlarged and re-detailed. */
  hiresFrom?:      string
  /** Two or more people: how many, the size before widening, and the per-person prompts if those were used. */
  group?:          { people: number; widenedFrom?: string; regions?: string[]; regionsWhy?: string }
  /** Booster text that was appended to the prompt, when there was any. */
  optimizations?:  string
  /** What the prompt improver did, when it was on for this picture. Absent when it was off. */
  improver?:       ImproverOutcome
}

/** One message of a conversation with a language model, exactly as sent or answered. */
export interface AiTurn {
  role: 'system' | 'user' | 'assistant'
  text: string
  /** The source picture rode along with this message. */
  picture?: boolean
  note?: string
}

/** A whole conversation behind a picture's prompt: why it was asked, which model, every turn. */
export interface AiExchange {
  purpose: string
  model:   string
  turns:   AiTurn[]
  /** The main model that was wanted, when it failed and `model` (its backup) answered instead. */
  backupFor?: string
  backupWhy?: string
}

/** One AI step behind a picture: which model did it, and whether it was the backup. */
export interface AiStepUsed {
  purpose:    string
  model:      string
  backupFor?: string
  backupWhy?: string
}

/**
 * What the prompt improver did to one picture: rewrote the prompt, skipped it
 * on purpose (a marked part, an editing style), or failed and drew the words
 * as typed — with the reason, which used to live only in a passing status line.
 */
export interface ImproverOutcome {
  state: 'rewritten' | 'skipped' | 'failed'
  why?:  string
}

/**
 * The prompt improver's settings, plus the read-only context the editor needs.
 *
 * `preview` is what the template actually expands to for the style currently
 * selected — the whole reason it is sent is that a template full of
 * {{placeholders}} cannot be judged on its own, and the same words produce a
 * different system prompt in front of FLUX than in front of NoobAI.
 */
export interface PrompterSettings {
  enabled:  boolean
  template: string
  model:    string
  /** The house default, so "reset" doesn't have to duplicate it on the client. */
  defaultTemplate: string
  style:      string
  styleLabel: string
  /** The selected model's own published prompting guidance. */
  guidance:   string
  preview:    string
  /**
   * The redraw's look-at-the-picture step: the system prompt the vision model
   * is given before it is shown the source and the change. Same placeholders
   * as `template`, its own default and preview, plus the fixed user turn it
   * is paired with and the model that will actually see the picture.
   */
  visionTemplate:        string
  defaultVisionTemplate: string
  visionPreview:         string
  visionUserMessage:     string
  visionModel:           string
  /** The instruction rewriter — the one model call in the editing path. */
  editTemplate:          string
  defaultEditTemplate:   string
  editPreview:           string
  editUserMessage:       string
  editModel:             string
  /** Redraw an edit that changed less than this fraction; 0 = never. */
  retryBelow:            number
  /** Skip the check that every name and noun you typed survives the rewrite. */
  rewordFreely?:         boolean
  /** The improver thinks as long as it takes (true) or fast (false). */
  thinkLong?:            boolean
  /** Put the request into the tests' brief format before the improver rewrites it. */
  preEnabled?:           boolean
  /**
   * More ways of asking the improver, beside the original `template`. Created
   * and edited in Settings → Drawing; one is chosen in the Draw panel.
   */
  options:      PromptOption[]
  /** The one new pictures are rewritten with: `originalId` or an option's id. */
  active:       string
  activeName:   string
  originalId:   string
  originalName: string
  maxOptions:   number
}

export interface PromptOption {
  id:       string
  name:     string
  template: string
}

export interface StoredImage {
  id:     string
  prompt: string
  file:   string
  /** 'upload' for a picture the user added rather than one this app drew. */
  origin?: 'upload' | 'web'
  /** For a picture found on the web: where it came from. */
  sourceUrl?: string
  credit?:    string
  url:    string
  /** A clip made with "Animate": the mp4 file and its url. `url` is then its first frame. */
  video?:    string
  videoUrl?: string
  width:  number
  height: number
  seed:   number
  /** Style id that drew it. Absent on the very oldest entries. */
  model?:      string
  /** That id made readable, resolved by the server on the way out. */
  modelLabel?: string
  settings?:   ImageSettings
  /** The model comparison this picture was drawn for. Such pictures live on their board, not in the grid. */
  compare?:    string
  at:     string
}

export type Orientation = 'portrait' | 'landscape' | 'square'

export type JobStatus = 'queued' | 'running' | 'ready' | 'failed' | 'cancelled'

/**
 * One render waiting or in flight.
 *
 * The client keeps its own copy of the queue rather than asking for it: the
 * server pushes a frame whenever ONE job changes, and re-fetching the whole
 * list on every phase tick would be a request every couple of seconds on a Pi.
 * `queuedAt` is what the order is rebuilt from — see the note on the server's
 * wire() for why a position can't just be sent.
 */
export interface QueuedJob {
  id:       string
  prompt:   string
  status:   JobStatus
  /** The server's short label — "loading the model", "drawing", "saving". */
  phase:    string
  /** The same status in full sentences. See ImageJob.detail on the server. */
  detail:   string
  width:    number
  height:   number
  /**
   * How long a render LIKE THIS ONE takes on this box, from the server's timing
   * history — style, steps, size and whether the checkpoint was already loaded.
   * 0 = no usable history yet, and nothing should be shown for a 0.
   */
  etaMs:    number
  /** Time before the GPU reaches this job, summed over the ones ahead of it. */
  waitMs:   number
  /** The server's own elapsed figure, so a countdown anchors to it, not to mount. */
  elapsedMs: number
  queuedAt: number
}

/** Mirrors MAX_QUEUED in server/src/image.ts; the server's own answer wins. */
export const DEFAULT_QUEUE_MAX = 8

export interface ImageStyle {
  /** Checkpoint filename, or `wf:<id>` for a whole-workflow style. */
  id:    string
  label: string
  kind:  'checkpoint' | 'workflow'
  /**
   * Files this style needs that the image server hasn't got, as
   * `<folder>/<filename>`. Empty means it can run.
   *
   * A `wf:` style is three files on the GPU box's disk, and offering one whose
   * files are absent means the choice looks fine, queues fine, and fails
   * twenty seconds later naming a file the user has never heard of. The picker
   * greys these and prints the filename instead.
   */
  missing?: string[]
  /**
   * True for a style that EDITS a picture rather than drawing one (FLUX
   * Kontext). It needs a source, takes the prompt as an instruction, and has
   * no strength to pick — the panel changes shape around all three.
   */
  edits?: boolean
  /** True for an upscaler (UltraSharp): a picture in, a sharper ×4 picture out. Never a drawing style. */
  upscales?: boolean
  /** True for an animator (AniSora): a picture in, a short clip out. Never a drawing style. */
  animates?: boolean
  /** Can make a clip from words alone, with no first frame. */
  textVideo?: boolean
}

/**
 * Is there an installed upscaler to offer? Asked once and remembered: the
 * viewer opens from three places and none of them has the style list.
 */
let upscalerPromise: Promise<string | null> | null = null
export function upscalerStyle(): Promise<string | null> {
  if (!upscalerPromise) {
    upscalerPromise = fetch('/api/image/models')
      .then(r => (r.ok ? r.json() : null))
      .then((j: { styles?: ImageStyle[] } | null) => {
        const s = (j?.styles ?? []).find(st => st.upscales && !(st.missing?.length))
        return s?.id ?? null
      })
      .catch(() => null)
  }
  return upscalerPromise
}

/** Queue a sharpen-and-enlarge of a gallery picture; returns the job id. */
export async function enhanceImage(sourceId: string, prompt: string, style: string): Promise<string> {
  const res = await fetch('/api/image/generate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: prompt || 'sharpened and enlarged', source: sourceId, model: style }),
  })
  if (!res.ok) {
    const j = await res.json().catch(() => ({})) as { error?: string }
    throw new Error(j.error ?? `HTTP ${res.status}`)
  }
  const j = await res.json() as { id: string }
  return j.id
}

/**
 * The installed animators, quick one first. Asked once, like the upscaler,
 * and asked again while the answer is empty.
 */
let animatorPromise: Promise<string[]> | null = null
export function animatorStyles(): Promise<string[]> {
  if (!animatorPromise) {
    animatorPromise = fetch('/api/image/models')
      .then(r => (r.ok ? r.json() as Promise<StylesResponse> : null))
      .then(j => (j?.styles ?? []).filter(st => st.animates && !(st.missing?.length)).map(st => st.id))
      .catch(() => [] as string[])
      .then(ids => { if (!ids.length) animatorPromise = null; return ids })
  }
  return animatorPromise
}

/** The installed models that make a clip from words alone (no first frame). Asked like animatorStyles(). */
let textVideoPromise: Promise<string[]> | null = null
export function textVideoStyles(): Promise<string[]> {
  if (!textVideoPromise) {
    textVideoPromise = fetch('/api/image/models')
      .then(r => (r.ok ? r.json() as Promise<StylesResponse> : null))
      .then(j => (j?.styles ?? []).filter(st => st.textVideo && !(st.missing?.length)).map(st => st.id))
      .catch(() => [] as string[])
      .then(ids => { if (!ids.length) textVideoPromise = null; return ids })
  }
  return textVideoPromise
}

/** The three shapes a video from words can take, as a size the server fits to the model. */
export const VIDEO_SHAPES = {
  landscape: { width: 1152, height: 768, label: 'Wide' },
  portrait:  { width: 768,  height: 1152, label: 'Tall' },
  square:    { width: 1024, height: 1024, label: 'Square' },
} as const
export type VideoShape = keyof typeof VIDEO_SHAPES

/** Queue a clip made from words alone. Returns the job id. */
export async function makeVideo(prompt: string, style: string, seconds: number, shape: VideoShape, improve = false): Promise<string> {
  const { width, height } = VIDEO_SHAPES[shape]
  const res = await fetch('/api/image/generate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: prompt.trim(), model: style, seconds, width, height, improve }),
  })
  if (!res.ok) {
    const j = await res.json().catch(() => ({})) as { error?: string }
    throw new Error(j.error ?? `HTTP ${res.status}`)
  }
  const j = await res.json() as { id: string }
  return j.id
}

/** Queue a clip made from a gallery picture. Returns the job id. */
export async function animateImage(sourceId: string, motion: string, style: string, seconds: number, improve = false): Promise<string> {
  const res = await fetch('/api/image/generate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: motion.trim() || 'gentle natural motion', source: sourceId, model: style, seconds, improve }),
  })
  if (!res.ok) {
    const j = await res.json().catch(() => ({})) as { error?: string }
    throw new Error(j.error ?? `HTTP ${res.status}`)
  }
  const j = await res.json() as { id: string }
  return j.id
}

interface StylesResponse {
  models?:  string[]
  styles?:  ImageStyle[]
  selected?: string
  quality?:  string
  capabilities?: Partial<ImageCapabilities>
  structureSettings?: Partial<StructureSettings>
  safeTags?: boolean
  /** Whether a style's own inpainting patch may be used at all (Settings → Drawing). */
  inpaintPatch?: boolean
}

/**
 * What the GPU box can do to PART of a picture, asked of ComfyUI itself.
 *
 * `inpaint` — the mask nodes exist, so a painted part can be repainted on any
 * drawing style. `segmentation` — the Segment Anything pack is installed, so a
 * part can be found from words. The panel offers each only when it is true:
 * a button for a node that isn't there fails a minute later with a bare
 * "node not found".
 */
export interface ImageCapabilities {
  inpaint:      boolean
  segmentation: boolean
  /** A ControlNet is installed, so a redraw can hold the source's pose. */
  structure:    boolean
  /** Which hold modes the box can run: lines is core, body and pose need the preprocessor pack. */
  holdModes:    { lines: boolean; body: boolean; pose: boolean }
}

export type HoldMode = 'lines' | 'body' | 'pose'
/** Settings → Drawing → Changing a picture. Mirrors server/src/image-structure.ts. */
export interface StructureSettings {
  enabled:  boolean
  mode:     HoldMode
  strength: number
  end:      number
  detail:   'fine' | 'normal' | 'coarse'
}
const DEFAULT_STRUCTURE_SETTINGS: StructureSettings = { enabled: true, mode: 'lines', strength: 0.65, end: 0.7, detail: 'normal' }

/** A stored mask, as the server describes it. */
export interface MaskResult {
  id:       string
  url:      string
  width:    number
  height:   number
  /** Share of the picture that is marked, 0-1; null if the server couldn't measure it. */
  coverage: number | null
  /** What was searched for, when the outline came from words. */
  what?:    string
}

/**
 * Send a painted mask (white = change, black = keep) and get its id back.
 * Throws with the server's sentence on refusal; the editor shows it.
 */
export async function uploadMask(blob: Blob): Promise<MaskResult> {
  const res = await fetch('/api/image/mask', { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: blob })
  const j = await res.json().catch(() => ({})) as Partial<MaskResult> & { error?: string }
  if (!res.ok || !j.id || !j.url) throw new Error(j.error ?? `HTTP ${res.status}`)
  return { id: j.id, url: j.url, width: j.width ?? 0, height: j.height ?? 0, coverage: typeof j.coverage === 'number' ? j.coverage : null }
}

/** Have the GPU box find the part named in words and return it as a mask. */
export async function findMask(source: string, what: string): Promise<MaskResult> {
  const res = await fetch('/api/image/mask/find', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ source, what }),
  })
  const j = await res.json().catch(() => ({})) as Partial<MaskResult> & { error?: string }
  if (!res.ok || !j.id || !j.url) throw new Error(j.error ?? `HTTP ${res.status}`)
  return { id: j.id, url: j.url, width: j.width ?? 0, height: j.height ?? 0, coverage: typeof j.coverage === 'number' ? j.coverage : null, what }
}

export type SeedMode = 'random' | 'fixed' | 'increment'

/**
 * The advanced render knobs, stored PER STYLE on the server.
 *
 * Every zero means "leave it alone": steps 0 falls through to the quality
 * preset, cfg 0 to whatever the style's graph specifies, megapixels 0 to the
 * fixed orientation sizes. So a panel nobody has opened behaves exactly as it
 * did before these existed.
 */
export interface ImageParams {
  megapixels:   number
  multipleOf:   number
  steps:        number
  cfg:          number
  turbo:        boolean
  lora:         string
  loraStrength: number
  /** Use the style's own inpainting patch for a masked edit (on by default; only styles that have one show the switch). */
  inpaintPatch: boolean
  seedMode:     SeedMode
  seed:         number
  /**
   * The four pieces of text the app adds for you, all overridable per style.
   *
   * null means "no override — use what the model's card publishes"; '' means an
   * override that is deliberately empty, i.e. add nothing. They are different
   * answers and the UI has to be able to express both, or a built-in prefix
   * could never be switched off.
   */
  prefix:         string | null
  optimizations:  string | null
  negative:       string | null
  negativePrefix: string | null
  /** What the prompt improver is told about this model. Same null/'' contract. Optional: an older server omits it. */
  improverGuide?: string | null
  /**
   * Krea 2 prompt rebalance (server image-params.ts): '' off, a preset name, or
   * 12 comma-separated layer gains; multiplier 0 = 1. Optional: an older server
   * omits them.
   */
  rebalance?:            string
  rebalanceMultiplier?:  number
  rebalanceRenormalize?: boolean
  /** ANIMATE only: 0 / '' = the graph's own. Optional: an older server omits them. */
  shift?:       number
  highSteps?:   number
  videoRes?:    number
  shotSeconds?: number
  sampler?:     string
  scheduler?:   string
}

/** What an animating style's own graph says (server's AnimSettings). */
export interface AnimDefaults {
  steps: number; highSteps: number; cfg: number; shift: number
  sampler: string; scheduler: string; res: number; shotSeconds: number
}

/** What the selected style's own graph specifies, so "Auto" can name a number. */
export interface StyleDefaults {
  steps:      number
  cfg:        number
  width:      number
  height:     number
  sampler:    string
  scheduler:  string
  hasCfg:     boolean
  turboKnown: boolean
  /** False for a distilled style (Anima Turbo), whose steps come from the model. */
  qualityApplies: boolean
  /** The model's published side range in px (Krea 2: 1024-2048); absent = none. */
  sideRange?: [number, number]
  /** The style's conditioning can be rebalanced (Krea 2). */
  rebalance?: boolean
  /** Distilled to cfg 1 with no negative (Krea 2 Turbo, Ideogram): raising cfg burns it. */
  cfgFixed?: boolean
  /** Steps the Best quality preset uses for this style. */
  bestSteps?: number
  /** Megapixels the Best preset draws at with the size on Auto; 0 = the orientation's fixed size. */
  bestPixels?: number
  /** Whether the box has the rebalance node, and its named profiles. Filled in from the params response. */
  rebalanceInfo?: RebalanceInfo | null
}

export interface RebalanceInfo {
  installed: boolean
  presets:   Record<string, number[]>
}

export const DEFAULT_PARAMS: ImageParams = {
  megapixels: 0, multipleOf: 8, steps: 0, cfg: 0,
  prefix: null, optimizations: null, negative: null, negativePrefix: null, improverGuide: null,
  turbo: false, lora: '', loraStrength: 1, inpaintPatch: true,
  rebalance: '', rebalanceMultiplier: 0, rebalanceRenormalize: false,
  seedMode: 'random', seed: 0,
  shift: 0, highSteps: 0, videoRes: 0, shotSeconds: 0, sampler: '', scheduler: '',
}

// Mirrors MEGAPIXEL_CHOICES / MULTIPLE_CHOICES in server/src/image-params.ts.
// Duplicated for the same reason SIZES is: the panel has to draw its buttons
// before it has spoken to the server, and these are a handful of constants.
//
// These are the one-tap PRESETS, not the range. Every numeric knob in the
// Advanced panel can also be typed on the number pad, and the LIMITS below are
// what actually bounds it — kept in step with the server so a typed value is
// clamped identically on both sides. A field that let you type 400 steps and
// then showed 150 without saying so would read as the panel losing the setting.
export const MEGAPIXELS = [0, 0.5, 1, 1.5, 2, 3, 4, 6, 8, 12, 16]
export const MULTIPLES  = [8, 16, 32, 64, 128]

/**
 * How much of the source picture a redraw throws away, behind three words.
 *
 * Named rather than numbered for the same reason the orientation buttons are
 * shapes rather than pixel counts: nobody standing at a kiosk knows what 0.65
 * means, and a fingertip cannot land it on a slider anyway. The numbers are the
 * model author's own guidance — 0.5-0.6 for a small edit, 0.75-0.85 for a
 * creative reinterpretation — and they match STRENGTH in the server's
 * image-tools.ts, so a redraw asked for out loud and one tapped here land in
 * the same place.
 */
export const STRENGTHS: { id: string; label: string; hint: string; denoise: number }[] = [
  { id: 'light',    label: 'Light',    hint: 'tweak details', denoise: 0.45 },
  { id: 'balanced', label: 'Balanced', hint: 'keep the layout', denoise: 0.65 },
  { id: 'strong',   label: 'Strong',   hint: 'just the idea', denoise: 0.85 },
]

export const LIMITS = {
  megapixels:   { min: 0.25, max: 16  },
  multipleOf:   { min: 8,    max: 512 },
  steps:        { min: 1,    max: 150 },
  cfg:          { min: 1,    max: 30  },
  loraStrength: { min: 0,    max: 2   },
  seed:         { min: 0,    max: 2 ** 31 - 1 },
}

// MIN_DIM / MAX_USER_DIM in server/src/image.ts. Mirrored so the panel's
// resolution readout is the size that will actually be rendered rather than the
// one that was asked for.
const MIN_SIDE = 256
const MAX_SIDE = 6144

/** The text a style brings of its own, before any per-style override. */
export interface StyleText {
  /** The negative actually in effect when nobody overrides it. */
  negative:      string
  /** Booster appended by default. '' for most styles — see styleOptimizations. */
  optimizations: string
  /** The lead-in this model's card puts in FRONT of every prompt. '' for most. */
  prefix:         string
  /** The lead-in in front of the NEGATIVE. Only instruction-tuned models ship one. */
  negativePrefix: string
  /** False for a model with no negative prompt at all (FLUX). Optional: an older server omits it. */
  usesNegative?: boolean
  /** The improver's best practices for this model. '' for an editor or the upscaler. Optional: an older server omits it. */
  improverGuide?: string
}

/** The selected style's own inpainting patch, when it declares one, and whether the box has it. */
export interface InpaintPatchInfo {
  file:      string
  installed: boolean
}

export interface ParamsResponse {
  style?:      string
  styleLabel?: string
  values?:     Partial<ImageParams>
  defaults?:   Partial<StyleDefaults>
  text?:       StyleText
  loras?:      string[]
  autoLora?:   string
  /** Null (or absent, on an older server) for a style without a patch. */
  inpaintPatch?: InpaintPatchInfo | null
  /** Krea 2's prompt rebalance; null (or absent) for any other style. */
  rebalance?: RebalanceInfo | null
  /** An animating style's defaults and the sampler/scheduler names the box accepts. */
  anim?: { defaults: AnimDefaults; samplers: string[]; schedulers: string[] }
}

/**
 * Styles from the response, tolerating a server that predates them.
 *
 * The dashboard and the server update independently (Watchtower pulls the image
 * on its own schedule), so a client can briefly be newer than the API it talks
 * to. Falling back to the flat `models` list keeps the picker working instead of
 * rendering empty.
 */
function stylesOf(j: StylesResponse): ImageStyle[] {
  if (j.styles?.length) return j.styles
  return (j.models ?? []).map(m => ({ id: m, label: m, kind: 'checkpoint' as const }))
}

/** Can this style actually draw? A server that predates `missing` says yes. */
export const styleUsable = (st: ImageStyle): boolean => (st.missing?.length ?? 0) === 0

// Mirrors SIZES in server/src/routes/image-tools.ts. Duplicated rather than
// fetched: it's three constants, and the widget has to draw the aspect-ratio
// buttons before it has spoken to the server at all.
export const SIZES: Record<Orientation, { width: number; height: number }> = {
  portrait:  { width: 768,  height: 1152 },
  landscape: { width: 1152, height: 768  },
  square:    { width: 896,  height: 896  },
}

export function useImages() {
  const [images,  setImages]  = useState<StoredImage[]>([])
  const [enabled, setEnabled] = useState<boolean | null>(null)   // null = not asked yet
  const [loading, setLoading] = useState(true)
  // Everything waiting or drawing, from ANY source — asked for here or out
  // loud. One GPU, one queue: the collapsed pill, the Draw button and the queue
  // strip all read this, so a picture the assistant was asked for takes its
  // place in the same line as one that was typed.
  const [queue,    setQueue]    = useState<QueuedJob[]>([])
  const [queueMax, setQueueMax] = useState(DEFAULT_QUEUE_MAX)
  // Why the last attempt to queue something didn't take. Shown under the Draw
  // button rather than logged: a full queue is a thing the person tapping needs
  // to read, and it was previously visible only in the console.
  const [drawError, setDrawError] = useState('')
  // Installed checkpoints and the one in effect. Asked of the server rather
  // than configured here, because ComfyUI is the only thing that knows what is
  // actually on the GPU box's disk.
  // Styles cover BOTH kinds: a checkpoint filename, and a `wf:` workflow style
  // like Anima that is three files behind three loader nodes and has no
  // ckpt_name to swap. The picker shouldn't care which is which.
  const [styles,  setStyles]     = useState<ImageStyle[]>([])
  const [capabilities, setCapabilities] = useState<ImageCapabilities>({ inpaint: false, segmentation: false, structure: false, holdModes: { lines: false, body: false, pose: false } })
  const [structure, setStructureState] = useState<StructureSettings | null>(null)
  // Whether the built-in safe/nsfw tags are added. null until the server says.
  const [safeTags, setSafeTagsState] = useState<boolean | null>(null)
  // The global inpainting-patch switch (Settings → Drawing). null until the server says.
  const [inpaintPatchOn, setInpaintPatchOnState] = useState<boolean | null>(null)
  const readCaps = (j: StylesResponse): ImageCapabilities => ({
    inpaint: j.capabilities?.inpaint === true, segmentation: j.capabilities?.segmentation === true,
    structure: j.capabilities?.structure === true,
    holdModes: {
      lines: j.capabilities?.holdModes?.lines === true,
      body:  j.capabilities?.holdModes?.body === true,
      pose:  j.capabilities?.holdModes?.pose === true,
    },
  })
  const readStructureSettings = (j: StylesResponse): StructureSettings | null =>
    j.structureSettings ? { ...DEFAULT_STRUCTURE_SETTINGS, ...j.structureSettings } : null
  const [model,   setModelState] = useState('')
  const [quality, setQualityState] = useState('best')
  // The advanced knobs for the style currently selected, what that style's own
  // graph specifies underneath them, and the LoRAs turbo mode can choose from.
  // Reloaded whenever `model` changes, because the knobs are stored per style.
  const [params,   setParamsState] = useState<ImageParams>(DEFAULT_PARAMS)
  const [defaults, setDefaults]    = useState<StyleDefaults | null>(null)
  const [loras,    setLoras]       = useState<string[]>([])
  const [autoLora, setAutoLora]    = useState('')
  const [inpaintPatchInfo, setInpaintPatchInfo] = useState<InpaintPatchInfo | null>(null)

  const refresh = useCallback(async () => {
    try {
      const res = await fetch('/api/image')
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const j = await res.json() as { enabled: boolean; images: StoredImage[] }
      setImages(j.images ?? [])
      setEnabled(j.enabled)
    } catch (err) {
      console.warn('[images] list failed:', err)
      setEnabled(false)
    } finally {
      setLoading(false)
    }
  }, [])

  // Initial load. Inlined with a cancelled guard rather than calling refresh(),
  // matching useGuides — an unmount mid-flight must not set state on a dead hook.
  useEffect(() => {
    let cancelled = false
    fetch('/api/image')
      .then(r => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((j: { enabled: boolean; images: StoredImage[] }) => {
        if (cancelled) return
        setImages(j.images ?? [])
        setEnabled(j.enabled)
        setLoading(false)
      })
      .catch(err => {
        if (cancelled) return
        console.warn('[images] list failed:', err)
        setEnabled(false)
        setLoading(false)
      })
    return () => { cancelled = true }
  }, [])

  const loadModels = useCallback(async () => {
    try {
      const res = await fetch('/api/image/models')
      const j = await res.json() as StylesResponse
      setStyles(stylesOf(j))
      setCapabilities(readCaps(j))
      const st = readStructureSettings(j); if (st) setStructureState(st)
      if (typeof j.safeTags === 'boolean') setSafeTagsState(j.safeTags)
      if (typeof j.inpaintPatch === 'boolean') setInpaintPatchOnState(j.inpaintPatch)
      setModelState(j.selected ?? '')
      setQualityState(j.quality ?? 'best')
    } catch (err) {
      console.warn('[images] model list failed:', err)
    }
  }, [])

  // Initial model list — inlined with a cancelled guard for the same reason as
  // the gallery load above, rather than routed through loadModels().
  useEffect(() => {
    let cancelled = false
    fetch('/api/image/models')
      .then(r => r.json())
      .then((j: StylesResponse) => {
        if (cancelled) return
        setStyles(stylesOf(j))
        setCapabilities(readCaps(j))
        const st = readStructureSettings(j); if (st) setStructureState(st)
        if (typeof j.safeTags === 'boolean') setSafeTagsState(j.safeTags)
        if (typeof j.inpaintPatch === 'boolean') setInpaintPatchOnState(j.inpaintPatch)
        setModelState(j.selected ?? '')
        setQualityState(j.quality ?? 'best')
      })
      .catch(err => { if (!cancelled) console.warn('[images] model list failed:', err) })
    return () => { cancelled = true }
  }, [])

  /**
   * Switch checkpoints.
   *
   * Optimistic, then reconciled: the picker has to feel instant on a touchscreen,
   * but the server validates the name against what ComfyUI actually has, so its
   * answer wins. Nothing is drawn here — the choice applies to the next picture,
   * from this panel or from the assistant.
   */
  const setModel = useCallback(async (next: string) => {
    setModelState(next)
    try {
      const res = await fetch('/api/image/model', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: next }),
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
    } catch (err) {
      console.warn('[images] setting model failed:', err)
      void loadModels()          // put the real value back
    }
  }, [loadModels])

  /**
   * Fetch the advanced knobs for one style. Returns them rather than setting
   * them, so the caller decides whether its answer is still wanted — see the
   * effect below.
   *
   * Takes the style explicitly rather than reading `model` from state, so a
   * save can reload exactly the style it wrote without waiting for a re-render.
   */
  const fetchParams = useCallback(async (style: string): Promise<ParamsResponse | null> => {
    try {
      const res = await fetch(`/api/image/params?style=${encodeURIComponent(style)}`)
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return await res.json() as ParamsResponse
    } catch (err) {
      // A server that predates this endpoint 404s. Null falls back to defaults,
      // and every zero in those means "leave it alone" anyway.
      console.warn('[images] params load failed:', err)
      return null
    }
  }, [])

  const applyParams = useCallback((j: ParamsResponse | null) => {
    setParamsState({ ...DEFAULT_PARAMS, ...(j?.values ?? {}) })
    setDefaults(j?.defaults ? { ...j.defaults, rebalanceInfo: j.rebalance ?? null } as StyleDefaults : null)
    setLoras(j?.loras ?? [])
    setAutoLora(j?.autoLora ?? '')
    setInpaintPatchInfo(j?.inpaintPatch ?? null)
  }, [])

  // Follow the selected style. Runs on mount too (model starts '' and settles
  // to the real value once /models answers), which is what loads them initially.
  //
  // The cancelled guard is load-bearing rather than hygiene here: tapping
  // through three styles fires three requests, and without it the slowest one
  // wins and the panel ends up describing a style you aren't on — which the
  // next tap would then SAVE against the style you are.
  useEffect(() => {
    let cancelled = false
    void fetchParams(model).then(j => { if (!cancelled) applyParams(j) })
    return () => { cancelled = true }
  }, [model, fetchParams, applyParams])

  /**
   * Change one knob.
   *
   * A PATCH: only the changed field goes up, and the server's normalized answer
   * comes back as the new truth. Optimistic first, like setModel — on a
   * touchscreen a control that waits for a round trip before it moves reads as
   * a control that didn't register the tap.
   */
  const setParams = useCallback(async (patch: Partial<ImageParams>) => {
    const style = model
    setParamsState(prev => ({ ...prev, ...patch }))
    try {
      const res = await fetch('/api/image/params', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ style, ...patch }),
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const j = await res.json() as ParamsResponse
      if (j.values) setParamsState({ ...DEFAULT_PARAMS, ...j.values })
    } catch (err) {
      console.warn('[images] params save failed:', err)
      void fetchParams(style).then(applyParams)     // put the real values back
    }
  }, [model, fetchParams, applyParams])

  /**
   * Save knobs for a NAMED style rather than the selected one.
   *
   * Settings → Drawing edits every model's negative and booster from one
   * screen, including models that are not currently in effect, so it cannot go
   * through `setParams` — that one is bound to `model` on purpose, because the
   * Draw panel must never write a knob against a style the user has since
   * switched away from.
   */
  const setParamsForStyle = useCallback(async (
    style: string, patch: Partial<ImageParams>,
  ): Promise<ParamsResponse | null> => {
    try {
      const res = await fetch('/api/image/params', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ style, ...patch }),
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const j = await res.json() as ParamsResponse
      // If it happened to be the style in effect, keep the Draw panel in step
      // rather than letting the two screens disagree until the next reload.
      if (style === model && j.values) setParamsState({ ...DEFAULT_PARAMS, ...j.values })
      return j
    } catch (err) {
      console.warn('[images] params save failed:', err)
      return null
    }
  }, [model])

  /** Forget this style's knobs — back to whatever its own graph specifies. */
  const resetParams = useCallback(async () => {
    const style = model
    setParamsState(DEFAULT_PARAMS)
    try {
      await fetch('/api/image/params', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ style, reset: true }),
      })
    } catch (err) {
      console.warn('[images] params reset failed:', err)
    }
    // Reload regardless: a reset also re-reads the style's own defaults, which
    // is the half of the panel the local DEFAULT_PARAMS above can't guess.
    applyParams(await fetchParams(style))
  }, [model, fetchParams, applyParams])

  /** Change the quality preset. Same optimistic-then-reconciled shape as setModel. */
  const setQuality = useCallback(async (next: string) => {
    setQualityState(next)
    try {
      const res = await fetch('/api/image/quality', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ quality: next }),
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
    } catch (err) {
      console.warn('[images] setting quality failed:', err)
      void loadModels()
    }
  }, [loadModels])

  // Retry while the image server is down.
  //
  // `enabled` was fetched exactly once at mount, which is wrong for a kiosk in
  // two ways that both really happen: the Pi boots at the same moment as the
  // server and can win the race, and the GPU box gets switched on hours after
  // the dashboard did. Either way the panel latched on "isn't reachable" and
  // stayed there until someone reloaded — which on a kiosk with no keyboard is
  // nobody. One small request every 30s, only while it is actually broken.
  useEffect(() => {
    if (enabled !== false) return
    const t = setInterval(() => { void refresh(); void loadModels() }, 30_000)
    return () => clearInterval(t)
  }, [enabled, refresh, loadModels])

  // Follow every render, from whichever source started it. A frame either puts
  // a job into the queue (queued/running) or takes it out (ready/failed/
  // cancelled); 'ready' additionally refetches the gallery.
  useEffect(() => onServerEvent('image', data => {
    const job = frameToJob(data)
    if (!job) return
    setQueue(prev => mergeJob(prev, job))
    if (job.status === 'ready') void refresh()
  }), [refresh])

  // Catch up on renders already in flight when the dashboard loads or the
  // widget mounts — SSE only carries what happens from now on, and a Pi that
  // reloaded mid-render would otherwise show an idle corner over a busy GPU.
  useEffect(() => {
    let cancelled = false
    fetch('/api/image/queue')
      .then(r => (r.ok ? r.json() : null))
      .then((j: { max?: number; jobs?: unknown[] } | null) => {
        if (cancelled || !j) return
        if (typeof j.max === 'number' && j.max > 0) setQueueMax(j.max)
        const seeded = (j.jobs ?? []).map(frameToJob).filter((x): x is QueuedJob => x !== null)
        // Merged rather than assigned: a frame can land between the request and
        // its answer, and this list is the older of the two.
        setQueue(prev => seeded.reduce(mergeJob, prev))
      })
      .catch(() => { /* offline server; the pill already says so via `enabled` */ })
    return () => { cancelled = true }
  }, [])

  /**
   * Queue a render. Returns the new job id, or null if the server refused.
   *
   * Several may be in flight; the server draws them one at a time. The answer is
   * merged into the queue here rather than waiting for its SSE frame — the two
   * race, and on a touchscreen a tap that appears to do nothing for half a
   * second reads as a tap that missed.
   */
  const generate = useCallback(async (
    prompt: string,
    orientation: Orientation,
    /** Redraw: the id of the gallery picture to start from. '' = draw fresh. */
    source = '',
    /** How much of that source to throw away. Ignored without a source. */
    denoise = 0,
    /**
     * Rewrite the prompt for the chosen style first.
     *
     * `undefined` is meaningful and is NOT the same as false: it means "use the
     * saved default", which the server resolves at queue time. The panel sends
     * a boolean because it has a switch on screen; anything else can leave it
     * out and get the user's setting.
     */
    improve?: boolean,
    /** Change only this part: a stored mask id (see uploadMask). '' = the whole picture. */
    mask = '',
    /** …or the part in words, found on the GPU box during the render. */
    region = '',
    /** Hold the source's pose with a ControlNet. Omitted = the server's default (yes for a redraw). */
    structure?: boolean,
    /** How it is held, for this picture only. Omitted = the saved setting. */
    hold?: { mode?: HoldMode; strength?: number; detail?: 'fine' | 'normal' | 'coarse' },
    /**
     * Which of the improver's options rewrites it. Sent even though the panel
     * also saves the choice, so a chip tapped a moment before Draw cannot lose
     * a race with its own save. Omitted = the one chosen.
     */
    promptOption?: string,
  ): Promise<string | null> => {
    const size = SIZES[orientation]
    setDrawError('')
    try {
      const res = await fetch('/api/image/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // Width and height go up regardless, and the server ignores them for a
        // redraw: an img2img latent is the source's own shape. Sending them
        // anyway keeps one request shape instead of two.
        body: JSON.stringify({
          prompt, width: size.width, height: size.height,
          ...(source ? { source, denoise } : {}),
          ...(source && mask ? { mask } : {}),
          ...(source && region && !mask ? { region } : {}),
          ...(source && typeof structure === 'boolean' ? { structure } : {}),
          ...(source && hold?.mode ? { hold: hold.mode } : {}),
          ...(source && typeof hold?.strength === 'number' ? { holdStrength: hold.strength } : {}),
          ...(source && hold?.detail ? { holdDetail: hold.detail } : {}),
          ...(typeof improve === 'boolean' ? { improve } : {}),
          ...(improve && promptOption ? { promptOption } : {}),
        }),
      })
      if (!res.ok) {
        const j = await res.json().catch(() => ({})) as { error?: string }
        throw new Error(j.error ?? `HTTP ${res.status}`)
      }
      const j = await res.json() as { id: string }
      const job = frameToJob(j)
      if (job) setQueue(prev => mergeJob(prev, job))
      return j.id
    } catch (err) {
      console.error('[images] generate failed:', err)
      setDrawError(err instanceof Error ? err.message : 'could not start that picture')
      return null
    }
  }, [])

  /**
   * Drop a queued render.
   *
   * Optimistic, like the gallery's delete: the row is the user's own tap. Only a
   * job that hasn't started can go — the server answers 409 for the one already
   * on the GPU — so a refused cancel re-reads the queue and puts the row back
   * rather than leaving the list lying about what is coming.
   */
  const cancel = useCallback(async (id: string) => {
    setQueue(prev => prev.filter(j => j.id !== id))
    try {
      const res = await fetch(`/api/image/job/${id}/cancel`, { method: 'POST' })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
    } catch (err) {
      console.warn('[images] cancel failed:', err)
      try {
        const r = await fetch('/api/image/queue')
        const j = await r.json() as { jobs?: unknown[] }
        setQueue((j.jobs ?? []).map(frameToJob).filter((x): x is QueuedJob => x !== null))
      } catch { /* offline — the next SSE frame will straighten the list out */ }
    }
  }, [])

  const remove = useCallback(async (id: string) => {
    // Optimistic: the grid is the user's own tap, and a failed DELETE is put
    // back by the next refresh rather than blocking the animation.
    setImages(prev => prev.filter(i => i.id !== id))
    try {
      const res = await fetch(`/api/image/${id}`, { method: 'DELETE' })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
    } catch (err) {
      console.warn('[images] delete failed:', err)
      void refresh()
    }
  }, [refresh])

  /** Empty the gallery. The panel's "Clear all", after its second tap. */
  const clear = useCallback(async () => {
    setImages([])
    try {
      const res = await fetch('/api/image', { method: 'DELETE' })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
    } catch (err) {
      console.warn('[images] clear failed:', err)
      void refresh()
    }
  }, [refresh])

  const busy = queue.length > 0
  // The head of the queue is the one on the GPU — pendingJobs() on the server is
  // in draw order and mergeJob preserves it. Falling back to [0] covers the
  // moment between a job being queued and run() marking it 'running'.
  const drawing = queue.find(j => j.status === 'running') ?? queue[0]

  // ── The prompt improver ──
  //
  // Loaded once and re-read whenever the style changes, because `preview` and
  // `guidance` are answers ABOUT the selected style — a panel still showing
  // FLUX's guidance after a switch to NoobAI would be describing the wrong
  // model, which is the one thing this feature exists to get right.
  const [prompter, setPrompterState] = useState<PrompterSettings | null>(null)

  useEffect(() => {
    let cancelled = false
    fetch('/api/image/prompter')
      .then(r => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((j: PrompterSettings) => { if (!cancelled) setPrompterState(j) })
      .catch(err => console.warn('[images] prompter load failed:', err))
    return () => { cancelled = true }
  }, [model])

  /** Patch the improver's settings. Optimistic — it is the user's own tap. */
  const setPrompter = useCallback(async (patch: Partial<PrompterSettings>) => {
    setPrompterState(prev => (prev ? { ...prev, ...patch } : prev))
    try {
      const res = await fetch('/api/image/prompter', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      // Re-read rather than trusting the echo: editing the template changes
      // `preview`, which is computed server-side and is the point of the panel.
      const fresh = await fetch('/api/image/prompter')
      if (fresh.ok) setPrompterState(await fresh.json() as PrompterSettings)
    } catch (err) {
      console.warn('[images] prompter save failed:', err)
    }
  }, [])

  // Settings and the Draw panel are separate hooks, often on separate screens
  // (a phone and the kiosk): an option created in one has to appear in the
  // other without a reload, so every change on the server is announced.
  useEffect(() => onServerEvent('image-prompter', () => {
    fetch('/api/image/prompter')
      .then(r => (r.ok ? r.json() : null))
      .then((j: PrompterSettings | null) => { if (j) setPrompterState(j) })
      .catch(() => { /* the next change or a reopen catches up */ })
  }), [])

  /**
   * The improver's options. Each answers with the whole improver view, which
   * replaces ours: deleting the option in use moves the choice back to the
   * original, and the screen must not have to guess that. Resolves to an
   * error sentence for the screen to show, or '' when it worked.
   */
  const promptOptionCall = useCallback(async (method: string, path: string, body?: unknown): Promise<string> => {
    try {
      const res = await fetch(path, {
        method,
        headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      const j = await res.json().catch(() => ({})) as PrompterSettings & { error?: string }
      if (!res.ok) return j.error ?? `HTTP ${res.status}`
      setPrompterState(j)
      return ''
    } catch (err) {
      return err instanceof Error ? err.message : 'could not reach the server'
    }
  }, [])
  const addPromptOption = useCallback(() => promptOptionCall('POST', '/api/image/prompter/options', {}), [promptOptionCall])
  const updatePromptOption = useCallback((id: string, patch: { name?: string; template?: string }) =>
    promptOptionCall('PATCH', `/api/image/prompter/options/${encodeURIComponent(id)}`, patch), [promptOptionCall])
  const removePromptOption = useCallback((id: string) =>
    promptOptionCall('DELETE', `/api/image/prompter/options/${encodeURIComponent(id)}`), [promptOptionCall])
  /** The Draw panel's chips. Optimistic, like the Improve switch beside them. */
  const setActivePrompt = useCallback((id: string) => {
    setPrompterState(prev => {
      if (!prev) return prev
      const name = id === prev.originalId ? prev.originalName : prev.options.find(o => o.id === id)?.name ?? prev.activeName
      return { ...prev, active: id, activeName: name }
    })
    return promptOptionCall('POST', '/api/image/prompter/active', { id })
  }, [promptOptionCall])

  /**
   * Add a picture from the user's device to the gallery.
   *
   * The file is drawn onto a canvas and re-exported as PNG before it is sent,
   * which is doing three jobs at once: it normalises whatever the phone handed
   * over (HEIC, JPEG, anything the BROWSER can decode) into the one format the
   * gallery stores, it gives the server a file it can size from an IHDR chunk
   * with no image library on an arm64 build, and it caps the dimensions — a
   * 12-megapixel photo is a pointless base for an img2img latent and would eat
   * the upload limit for nothing.
   */
  /** Switch the built-in safety tags on or off, for every style. */
  const setSafeTags = useCallback(async (on: boolean) => {
    setSafeTagsState(on)
    try {
      const res = await fetch('/api/image/safety', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ safeTags: on }),
      })
      if (res.ok) setSafeTagsState((await res.json() as { safeTags: boolean }).safeTags)
    } catch { /* the next models fetch restores the truth */ }
  }, [])

  /** Switch the inpainting patch on or off for every style (Settings → Drawing). */
  const setInpaintPatchOn = useCallback(async (on: boolean) => {
    setInpaintPatchOnState(on)
    try {
      const res = await fetch('/api/image/inpaint-patch', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ on }),
      })
      if (res.ok) setInpaintPatchOnState((await res.json() as { on: boolean }).on)
    } catch { /* the next models fetch restores the truth */ }
  }, [])

  /** Patch the pose-hold settings; the answer is the whole saved record. */
  const setStructure = useCallback(async (patch: Partial<StructureSettings>) => {
    setStructureState(prev => ({ ...(prev ?? DEFAULT_STRUCTURE_SETTINGS), ...patch }))
    try {
      const res = await fetch('/api/image/structure', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch),
      })
      if (res.ok) setStructureState(await res.json() as StructureSettings)
    } catch { /* the next models fetch restores the truth */ }
  }, [])

  const upload = useCallback(async (file: File): Promise<StoredImage | null> => {
    setDrawError('')
    try {
      const bitmap = await createImageBitmap(file)
      // Long side capped. Generous enough that a redraw still has real detail
      // to work from, small enough that the POST is a second, not a minute.
      const MAX_SIDE = 2048
      const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height))
      // Rounded to even numbers: every latent this app produces is a multiple
      // of 8, and handing the sampler an odd-sized source just makes ComfyUI
      // round it somewhere we can't see.
      const w = Math.max(8, Math.round((bitmap.width  * scale) / 2) * 2)
      const h = Math.max(8, Math.round((bitmap.height * scale) / 2) * 2)

      const canvas = document.createElement('canvas')
      canvas.width = w
      canvas.height = h
      const ctx = canvas.getContext('2d')
      if (!ctx) throw new Error('this browser would not give us a canvas')
      ctx.drawImage(bitmap, 0, 0, w, h)
      bitmap.close()

      const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'))
      if (!blob) throw new Error('the picture could not be converted')

      const res = await fetch('/api/image/upload', {
        method: 'POST',
        headers: {
          'Content-Type': 'image/png',
          // Headers are latin-1 on the wire and a filename can be anything.
          'X-Image-Caption': encodeURIComponent(file.name.replace(/\.[^.]+$/, '').slice(0, 200)),
        },
        body: blob,
      })
      if (!res.ok) {
        const j = await res.json().catch(() => ({})) as { error?: string }
        throw new Error(j.error ?? `HTTP ${res.status}`)
      }
      const stored = await res.json() as StoredImage
      setImages(prev => [stored, ...prev.filter(e => e.id !== stored.id)])
      return stored
    } catch (err) {
      console.error('[images] upload failed:', err)
      setDrawError(err instanceof Error ? err.message : 'could not add that picture')
      return null
    }
  }, [])

  return {
    images, enabled, loading, busy,
    phase: drawing?.phase ?? '',
    // What the collapsed corner counts down: the estimate for the picture
    // actually on the GPU, not for the whole queue, which the pill has no room
    // to explain. Gated on 'running' because a job that is still QUEUED reports
    // its queue wait as `elapsedMs` — counting an estimate of render time down
    // against time spent waiting would run the pill to zero before the GPU had
    // touched it.
    drawingEtaMs: drawing?.status === 'running' ? drawing.etaMs : 0,
    drawingElapsedMs: drawing?.elapsedMs ?? 0,
    queue, queueMax, queueFull: queue.length >= queueMax, drawError, cancel,
    styles, model, setModel, capabilities, structure, setStructure, safeTags, setSafeTags,
    inpaintPatchOn, setInpaintPatchOn,
    quality, setQuality,
    params, defaults, loras, autoLora, inpaintPatchInfo, setParams, resetParams,
    generate, remove, clear, refresh,
    prompter, setPrompter, upload,
    addPromptOption, updatePromptOption, removePromptOption, setActivePrompt,
    fetchParams, setParamsForStyle,
  }
}

// -- Queue bookkeeping ------------------------------------------------------

/** One `image` frame (or a /queue entry, or a POST answer) as a queue row. */
function frameToJob(data: unknown): QueuedJob | null {
  const d = data as Record<string, unknown> | null
  if (!d || typeof d['id'] !== 'string' || typeof d['status'] !== 'string') return null
  return {
    id:       d['id'],
    prompt:   typeof d['prompt'] === 'string' ? d['prompt'] : '',
    status:   d['status'] as JobStatus,
    phase:    typeof d['phase'] === 'string' ? d['phase'] : '',
    detail:   typeof d['detail'] === 'string' ? d['detail'] : '',
    width:    typeof d['width']  === 'number' ? d['width']  : 0,
    height:   typeof d['height'] === 'number' ? d['height'] : 0,
    etaMs:    typeof d['etaMs']  === 'number' ? d['etaMs']  : 0,
    waitMs:   typeof d['waitMs'] === 'number' ? d['waitMs'] : 0,
    elapsedMs: typeof d['elapsedMs'] === 'number' ? d['elapsedMs'] : 0,
    // A server that predates the queue sends no queuedAt. Falling back to now
    // puts such a job at the end of the list rather than dropping it.
    queuedAt: typeof d['queuedAt'] === 'number' ? d['queuedAt'] : Date.now(),
  }
}

/**
 * Fold one job into the queue.
 *
 * Anything finished (ready, failed, cancelled) leaves the list — the gallery is
 * where a finished picture lives, and a failure has already been reported to
 * whoever asked for it. Everything else is upserted and the list re-ordered by
 * `queuedAt`, which is the order the server will draw them in.
 */
function mergeJob(list: QueuedJob[], job: QueuedJob): QueuedJob[] {
  const without = list.filter(j => j.id !== job.id)
  if (job.status !== 'queued' && job.status !== 'running') return without
  return [...without, job].sort((a, b) => a.queuedAt - b.queuedAt)
}

/**
 * The size a render will actually come out at.
 *
 * Mirrors sizeForMegapixels() in server/src/image.ts — the server is still the
 * one that decides, but the panel has to be able to say "1.5 MP portrait means
 * 1024×1536" at the moment you tap it, and a round trip per tap to find out
 * would make the control feel broken. The formula is four lines; keeping it in
 * step is cheaper than an endpoint.
 */
export function resolutionFor(
  o: Orientation, p: ImageParams, sideRange?: [number, number], bestPixels = 0,
): { width: number; height: number } {
  const base = SIZES[o]
  // Mirrors startImage(): on the Best preset with the size on Auto, a model's
  // own best canvas, snapped to 64.
  const mp = p.megapixels > 0 ? p.megapixels : bestPixels
  const mult0 = p.megapixels > 0 ? p.multipleOf : Math.max(64, p.multipleOf)
  const mult = mult0 >= 8 ? Math.round(mult0 / 8) * 8 : 8
  const aspect = base.width / base.height
  const target = mp * 1_000_000
  const snap = (n: number) =>
    Math.max(MIN_SIDE, Math.min(MAX_SIDE, Math.max(mult, Math.round(n / mult) * mult)))
  const size = mp <= 0 ? base : {
    width:  snap(Math.sqrt(target * aspect)),
    height: snap(Math.sqrt(target / aspect)),
  }
  return sideRange ? fitSideRange(size, sideRange, Math.max(16, p.multipleOf)) : size
}

/** Mirrors fitSideRange() in server/src/image.ts: shape kept, sides brought into the model's range. */
export function fitSideRange(
  size: { width: number; height: number }, [lo, hi]: [number, number], multipleOf: number,
): { width: number; height: number } {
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
