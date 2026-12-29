// Per-style render parameters — the knobs that used to live only inside the
// graph JSON, made editable from the Draw panel.
//
// KEYED BY STYLE, not global, and that is the whole point of the file. cfg is
// the clearest case: Anima Base v1 wants cfg 4 where SDXL wants 8, which is
// exactly why image.ts refused to let the *quality* button touch cfg at all.
// One global cfg would have the same problem — switching style would silently
// wreck whichever model wasn't the one you tuned for. A style's settings follow
// the style, so "Anima at cfg 3.5 with the turbo LoRA" and "SDXL at cfg 8" are
// both remembered and neither can clobber the other.
//
// Everything is optional and every zero means "leave it alone": steps 0 falls
// through to the quality preset, cfg 0 to whatever the graph itself specifies,
// megapixels 0 to the fixed orientation sizes. So a user who never opens the
// Advanced section gets byte-identical behaviour to before this file existed.
//
// Same store shape as image-model.json / image-quality.json: one small JSON on
// the cache volume, read per request rather than cached, written atomically.
// Read per request for the same reason as the voice-pitch slider — a knob has
// to take effect on the NEXT picture, not after a container restart.

import fs from 'fs'
import path from 'path'

export type SeedMode = 'random' | 'fixed' | 'increment'

export interface ImageParams {
  /** Total pixel budget in megapixels. 0 = use the fixed orientation sizes. */
  megapixels:   number
  /** Round each side to a multiple of this. Latents are 8px; some models want 64. */
  multipleOf:   number
  /** Sampling steps. 0 = fall through to the quality preset. */
  steps:        number
  /** Classifier-free guidance. 0 = leave whatever the graph specifies. */
  cfg:          number
  /** Insert a model-only LoRA ahead of the sampler (Anima's turbo LoRA, etc.). */
  turbo:        boolean
  /** LoRA filename as ComfyUI knows it. '' = pick the obvious turbo one. */
  lora:         string
  /** LoRA strength, only meaningful while `turbo` is on. */
  loraStrength: number
  /**
   * Use the model's own inpainting patch (Anima's ControlNet-LLLite file) for
   * a masked edit when the box has it. ON by default — the patch is the better
   * repaint nearly always — and here rather than global because only the
   * styles that declare one have anything to switch. Off means the masked
   * edit runs the generic way, which occasionally suits a picture better.
   */
  inpaintPatch: boolean
  /**
   * KREA 2 PROMPT REBALANCE (a `rebalance` style only). Krea 2 conditions on
   * 12 stacked Qwen3-VL hidden-state layers; the ConditioningKrea2Rebalance
   * node (huwhitememes/comfyui-krea2-conditioning) scales each layer, then
   * the whole tensor. '' = off; a preset name (balanced, detail, subtle,
   * uniform); or 12 comma-separated gains. `rebalanceMultiplier` 0 = 1.
   * `rebalanceRenormalize` holds the overall magnitude after the per-layer
   * gains (the node's quality-preserving mode); off reproduces the original
   * nova452 node, which is what "balanced at ×2" was published against.
   */
  rebalance:            string
  rebalanceMultiplier:  number
  rebalanceRenormalize: boolean
  /** Where the seed comes from when the caller doesn't pass one. */
  seedMode:     SeedMode
  /** The seed itself, for 'fixed' and as the running value for 'increment'. */
  seed:         number
  /**
   * ANIMATE only (an `animates` style, AniSora). Every 0 / '' means "what the
   * graph says", so an untouched style renders exactly as before these existed.
   *
   * `shift` is the ModelSamplingSD3 shift on both experts (5 in the graph):
   * higher spends more of the schedule on the big shapes, i.e. the motion.
   * `highSteps` is how many of the steps the high-noise expert takes before
   * the low-noise one draws the detail (3 of 8 in the graph; auto keeps that
   * share at any step count). `videoRes` is the clip's size as the short side
   * of a 2:3 frame (768 → 768×1152, the same area at any other shape).
   * `shotSeconds` is the longest piece a clip is drawn in before the next
   * piece starts from its last frame (5). `sampler` / `scheduler` replace
   * euler / simple on both experts.
   */
  shift:        number
  highSteps:    number
  videoRes:     number
  shotSeconds:  number
  sampler:      string
  scheduler:    string
  /**
   * The four pieces of text this app adds to a render on the user's behalf, all
   * of them overridable per style.
   *
   * NULL IS NOT THE EMPTY STRING here, and the distinction is the whole reason
   * these are `string | null` rather than plain strings:
   *
   *   null → no override; use whatever the model's own card publishes.
   *   ''   → an override that is deliberately EMPTY; add nothing at all.
   *
   * With `'' = fall back`, which is what this was at first, there is no way to
   * say "stop putting `masterpiece, best quality, score_7, safe,` in front of
   * my prompt" — clearing the box would just restore it. Being able to turn a
   * built-in off is most of what "editable" means for text somebody else wrote.
   *
   * Per style for the same reason cfg is: this is model-specific text. The
   * booru terms NoobAI's card asks for are wasted on FLUX, which has no
   * negative at all, and the house English prose is wasted on a tag model — one
   * global set would be quietly wrong for whichever model it was not written
   * for.
   */
  /** Glued in FRONT of the prompt. NoobAI's quality ladder, Lumina's instruction line. */
  prefix:        string | null
  /** Appended AFTER the prompt. Animagine's quality tags. */
  optimizations: string | null
  /** The negative itself. */
  negative:      string | null
  /** Glued in front of the NEGATIVE — only instruction-tuned models ship one. */
  negativePrefix: string | null
  /**
   * Not glued to the picture prompt at all: the best practices the prompt
   * IMPROVER is told for this model, appended after whichever way of asking is
   * chosen (styleImproverGuide() in image.ts). Same null/'' contract.
   */
  improverGuide: string | null
}

export const DEFAULT_PARAMS: ImageParams = {
  megapixels:   0,
  multipleOf:   8,
  steps:        0,
  cfg:          0,
  turbo:        false,
  lora:         '',
  loraStrength: 1,
  inpaintPatch: true,
  rebalance:            '',
  rebalanceMultiplier:  0,
  rebalanceRenormalize: false,
  seedMode:     'random',
  seed:         0,
  shift:        0,
  highSteps:    0,
  videoRes:     0,
  shotSeconds:  0,
  sampler:      '',
  scheduler:    '',
  // null, not '': nothing is overridden until somebody overrides it.
  prefix:         null,
  optimizations:  null,
  negative:       null,
  negativePrefix: null,
  improverGuide:  null,
}

// Bounds. These are operator settings, not model-supplied ones, so they're
// looser than the guards in image.ts on what the LLM may ask for — but a
// fat-fingered 400-step render on a kiosk with no keyboard to cancel it is
// still worth preventing.
//
// The chip rows in the panel are PRESETS, not the range: every one of these
// numbers is also typeable on the panel's number pad, so the arrays below only
// decide what gets a one-tap shortcut while the MIN/MAX constants decide what
// is actually allowed. That split is why the caps can be generous — nobody
// reaches 16 MP by mis-tapping a chip.
export const MEGAPIXEL_CHOICES = [0, 0.5, 1, 1.5, 2, 3, 4, 6, 8, 12, 16]
export const MULTIPLE_CHOICES  = [8, 16, 32, 64, 128]
export const MIN_MEGAPIXELS = 0.25
// 16 MP is where the budget stops. It is a deliberate cap rather than a
// technical one: MAX_USER_DIM in image.ts is set high enough that every
// orientation reaches 16 MP exactly (4000² square, 3264×4896 portrait), so the
// number asked for is the number rendered right up to the ceiling instead of
// being quietly trimmed by a dimension clamp on the long side. What the card
// can actually hold is a separate question, and one only the person watching
// VRAM can answer — SDXL well past its training resolution produces duplicated
// limbs and repeated horizons long before it runs out of memory.
export const MAX_MEGAPIXELS = 16
// The multiple is a rounding grid, not a model capability, so nothing in the
// stack breaks at a large one — it just rounds harder, and a side is still
// clamped to MAX_USER_DIM afterwards. 512 is where it stops being a grid and
// starts being the resolution.
export const MIN_MULTIPLE = 8
export const MAX_MULTIPLE = 512
export const MAX_STEPS = 150
export const MAX_CFG   = 30
export const MAX_LORA  = 2
export const MAX_SEED = 2 ** 31 - 1
export const MAX_SHIFT = 20
export const MIN_VIDEO_RES = 384
/** 1024 (1024×1536) is past what measured as fitting a 24 GB card at 5 s; it is allowed, with a warning on screen. */
export const MAX_VIDEO_RES = 1024
export const MAX_SHOT_SECONDS = 5
/** The node's own range is ±1000; past ~3 the picture burns, so 10 is plenty. */
export const MAX_REBALANCE_MULTIPLIER = 10
export const MAX_REBALANCE_GAIN = 20
/** The node's named profiles, copied from its source (nodes.py, PRESET_WEIGHTS). */
export const REBALANCE_PRESETS: Record<string, number[]> = {
  balanced: [1, 1, 1, 1, 1, 1, 1, 2.5, 5, 1.1, 4, 1],
  detail:   [0.8, 0.8, 0.9, 0.9, 1, 1, 1.2, 3, 6, 1.5, 5, 1.2],
  subtle:   [1, 1, 1, 1, 1, 1, 1, 1.5, 2, 1, 1.5, 1],
  uniform:  [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
}

/**
 * A rebalance setting as 12 gains, or null when off or unreadable. A preset
 * name maps to its profile; anything else must be exactly 12 numbers in
 * 0..MAX_REBALANCE_GAIN (Krea 2 has 12 taps; the node silently falls back to
 * a plain multiply on any other count, which would look like the gains did
 * nothing).
 */
export function rebalanceWeights(v: string): number[] | null {
  const t = v.trim().toLowerCase()
  if (!t || t === 'off') return null
  if (REBALANCE_PRESETS[t]) return REBALANCE_PRESETS[t]!
  const parts = t.split(/[,;\s]+/).filter(Boolean).map(Number)
  if (parts.length !== 12 || parts.some(n => !Number.isFinite(n) || n < 0 || n > MAX_REBALANCE_GAIN)) return null
  return parts
}

/**
 * Cap on the two free-text fields. Long enough for the longest published
 * negative (NoobAI's is ~170 characters) several times over, short enough that
 * the store stays a small JSON file the volume can hold a style-key per model.
 */
const MAX_TEXT = 2000
/** The improver's best practices are a page of instructions, not a tag line. */
const MAX_GUIDE = 8000

const num = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) ? v : null

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n))

/** Coerce anything (a JSON file, a request body) into a valid ImageParams. */
export function normalizeParams(raw: unknown, base: ImageParams = DEFAULT_PARAMS): ImageParams {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const mp       = num(o['megapixels'])
  const mult     = num(o['multipleOf'])
  const steps    = num(o['steps'])
  const cfg      = num(o['cfg'])
  const strength = num(o['loraStrength'])
  const seed     = num(o['seed'])
  const mode     = o['seedMode']
  const shift    = num(o['shift'])
  const high     = num(o['highSteps'])
  const res      = num(o['videoRes'])
  const shot     = num(o['shotSeconds'])
  // A sampler or scheduler name is a ComfyUI option string; ensureSamplers()
  // swaps one the box lacks for euler at queue time, so only the shape is checked.
  const word = (k: string, fallback: string) => {
    const v = o[k]
    return typeof v === 'string' && /^[a-z0-9_]{0,40}$/i.test(v.trim()) ? v.trim() : fallback
  }

  return {
    // 0 is a real value here ("off"), so it can't be filtered out by truthiness.
    // Two decimals because the value is typed now rather than picked off a
    // chip, and 1.3333333 would come back looking like a different number.
    megapixels:   mp === null
      ? base.megapixels
      : (mp <= 0 ? 0 : Math.round(clamp(mp, MIN_MEGAPIXELS, MAX_MEGAPIXELS) * 100) / 100),
    // Any multiple of 8 in range, not one of five fixed choices — but STILL a
    // multiple of 8, because that is the one part of this that is a real
    // constraint: ComfyUI's latent space is 8px, and a side of 1000 (a perfectly
    // reasonable-looking "multiple of 100") errors inside the graph.
    multipleOf:   mult === null || mult <= 0
      ? base.multipleOf
      : clamp(Math.round(mult / 8) * 8, MIN_MULTIPLE, MAX_MULTIPLE),
    steps:        steps === null ? base.steps : clamp(Math.round(steps), 0, MAX_STEPS),
    cfg:          cfg === null ? base.cfg : clamp(Math.round(cfg * 10) / 10, 0, MAX_CFG),
    turbo:        typeof o['turbo'] === 'boolean' ? o['turbo'] : base.turbo,
    lora:         typeof o['lora'] === 'string' ? o['lora'].trim().slice(0, 200) : base.lora,
    loraStrength: strength === null
      ? base.loraStrength
      : clamp(Math.round(strength * 100) / 100, 0, MAX_LORA),
    inpaintPatch: typeof o['inpaintPatch'] === 'boolean' ? o['inpaintPatch'] : base.inpaintPatch,
    // Kept as typed (a preset name or the 12 numbers) when it parses, '' when
    // it does not, so a bad paste turns the feature off rather than half-on.
    rebalance:    typeof o['rebalance'] === 'string'
      ? (rebalanceWeights(o['rebalance']) ? (REBALANCE_PRESETS[o['rebalance'].trim().toLowerCase()] ? o['rebalance'].trim().toLowerCase() : rebalanceWeights(o['rebalance'])!.join(', ')) : '')
      : base.rebalance,
    rebalanceMultiplier: num(o['rebalanceMultiplier']) === null
      ? base.rebalanceMultiplier
      : (num(o['rebalanceMultiplier'])! <= 0 ? 0 : clamp(Math.round(num(o['rebalanceMultiplier'])! * 100) / 100, 0.05, MAX_REBALANCE_MULTIPLIER)),
    rebalanceRenormalize: typeof o['rebalanceRenormalize'] === 'boolean' ? o['rebalanceRenormalize'] : base.rebalanceRenormalize,
    seedMode:     mode === 'random' || mode === 'fixed' || mode === 'increment'
      ? mode
      : base.seedMode,
    seed:         seed === null ? base.seed : clamp(Math.round(seed), 0, MAX_SEED),
    shift:        shift === null ? base.shift : (shift <= 0 ? 0 : clamp(Math.round(shift * 10) / 10, 0.5, MAX_SHIFT)),
    highSteps:    high === null ? base.highSteps : clamp(Math.round(high), 0, MAX_STEPS),
    // Snapped to 16: the Wan VAE is 8px and its patch 2×2.
    videoRes:     res === null ? base.videoRes : (res <= 0 ? 0 : clamp(Math.round(res / 16) * 16, MIN_VIDEO_RES, MAX_VIDEO_RES)),
    shotSeconds:  shot === null ? base.shotSeconds : clamp(Math.round(shot), 0, MAX_SHOT_SECONDS),
    sampler:      word('sampler', base.sampler),
    scheduler:    word('scheduler', base.scheduler),
    // Free text. `text()` below is where the three-state rule lives.
    prefix:         text(o, 'prefix', base.prefix),
    optimizations:  text(o, 'optimizations', base.optimizations),
    negative:       text(o, 'negative', base.negative),
    negativePrefix: text(o, 'negativePrefix', base.negativePrefix),
    improverGuide:  text(o, 'improverGuide', base.improverGuide, MAX_GUIDE),
  }
}

/**
 * One of the four overridable text fields, honouring the null/''/absent split.
 *
 * A PATCH sends only the keys it means to change, so "absent" has to keep the
 * current value while an explicit `null` clears the override back to the
 * model's own default — which is why this tests for the key's presence rather
 * than just its type. Trimmed because every one of these is glued to another
 * string and a trailing space is invisible in a text box; `joinPrefix` and
 * `joinPrompt` put the right separator back.
 */
function text(o: Record<string, unknown>, key: string, fallback: string | null, max = MAX_TEXT): string | null {
  if (!(key in o)) return fallback
  const v = o[key]
  if (v === null) return null
  return typeof v === 'string' ? v.trim().slice(0, max) : fallback
}

// ── Store ────────────────────────────────────────────────────────────────────

type Store = Record<string, ImageParams>

function file(): string {
  return path.join(process.env['CACHE_DIR'] ?? '/tmp/touchsphere-cache', 'image-params.json')
}

/**
 * Bumped when the MEANING of a stored value changes rather than its shape.
 *
 * v1 stored the text fields as plain strings where '' meant "not set", so an
 * entry saved for any reason at all — someone nudging cfg — came back carrying
 * `negative: ''`. v2 made '' a real answer meaning "add nothing", which turns
 * every one of those v1 entries into an instruction to switch the model's own
 * published negative OFF. That is not a hypothetical: seven styles on the live
 * kiosk had exactly that, and reading them under v2 rules silently stripped
 * NoobAI's, Anima's, NetaYume's and FLUX's negatives on the next render.
 *
 * So entries without the marker are migrated on read: '' becomes null (no
 * override), while any NON-empty string is left exactly alone, because that one
 * really was somebody typing something.
 */
const STORE_VERSION = 2

/** Text fields whose empty-string meaning changed between v1 and v2. */
const TEXT_KEYS = ['prefix', 'optimizations', 'negative', 'negativePrefix'] as const

function readStore(): Store {
  try {
    const parsed = JSON.parse(fs.readFileSync(file(), 'utf8')) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: Store = {}
    for (const [style, v] of Object.entries(parsed as Record<string, unknown>)) {
      const entry = normalizeParams(v)
      const stamped = !!v && typeof v === 'object'
        && (v as Record<string, unknown>)['v'] === STORE_VERSION
      if (!stamped) {
        for (const k of TEXT_KEYS) if (entry[k] === '') entry[k] = null
      }
      out[style] = entry
    }
    return out
  } catch {
    return {}                 // never saved, or unreadable — everything defaults
  }
}

function writeStore(store: Store): void {
  const dir = process.env['CACHE_DIR'] ?? '/tmp/touchsphere-cache'
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
  const p = file()
  const tmp = `${p}.tmp-${process.pid}`
  try {
    // Stamped per entry rather than once at the top of the file, because the
    // file is a flat map of style → params and a top-level key would be
    // indistinguishable from a style called "v".
    const stamped = Object.fromEntries(
      Object.entries(store).map(([style, params]) => [style, { ...params, v: STORE_VERSION }]),
    )
    fs.writeFileSync(tmp, JSON.stringify(stamped, null, 2), 'utf8')
    fs.renameSync(tmp, p)
  } catch (err) {
    try { fs.unlinkSync(tmp) } catch { /* nothing to clean up */ }
    console.error('[image] failed to save render parameters:', err)
  }
}

/** The saved knobs for one style. Untouched styles read as all-defaults. */
export function paramsFor(style: string): ImageParams {
  return readStore()[style] ?? { ...DEFAULT_PARAMS }
}

/** Merge a partial update into one style's knobs and persist. Returns the result. */
export function setParamsFor(style: string, patch: unknown): ImageParams {
  const store = readStore()
  const next = normalizeParams(patch, store[style] ?? DEFAULT_PARAMS)
  store[style] = next
  writeStore(store)
  console.log(
    `[image] params for ${style || '(workflow default)'}: ` +
    `${next.megapixels || 'preset'}MP/${next.multipleOf} steps=${next.steps || 'auto'} ` +
    `cfg=${next.cfg || 'graph'} turbo=${next.turbo ? `${next.lora || 'auto'}@${next.loraStrength}` : 'off'} ` +
    `seed=${next.seedMode}${next.seedMode === 'random' ? '' : `:${next.seed}`}` +
    `${next.inpaintPatch ? '' : ' inpaint-patch=off'}` +
    `${next.rebalance ? ` rebalance=${next.rebalance}×${next.rebalanceMultiplier || 1}${next.rebalanceRenormalize ? '/renorm' : ''}` : ''}`,
  )
  return next
}

/** Forget one style's knobs entirely — the Reset button. */
export function clearParamsFor(style: string): ImageParams {
  const store = readStore()
  // The NUMBERS go back to Auto; the four text overrides stay. They live in
  // the same per-style record, but they are edited in a different place
  // (Settings → Drawing, each with its own "Use the model's own"), and the
  // Advanced panel's Reset used to delete the whole record — which is how a
  // negative prompt someone had typed went missing after nudging cfg and
  // resetting it. A reset that silently takes out something it never showed
  // is the same silent-override failure this store exists to prevent.
  const cur = store[style]
  const kept: ImageParams = {
    ...DEFAULT_PARAMS,
    ...(cur ? {
      prefix: cur.prefix, optimizations: cur.optimizations,
      negative: cur.negative, negativePrefix: cur.negativePrefix,
      improverGuide: cur.improverGuide,
    } : {}),
  }
  const hasText = [kept.prefix, kept.optimizations, kept.negative, kept.negativePrefix, kept.improverGuide]
    .some(v => v !== null)
  if (hasText) store[style] = kept
  else delete store[style]
  writeStore(store)
  console.log(`[image] params for ${style || '(workflow default)'} reset to the style's own defaults${hasText ? ' (text overrides kept)' : ''}`)
  return kept
}

/**
 * Advance a stored seed after a render used it.
 *
 * Only 'increment' writes anything back: 'fixed' means fixed, and 'random'
 * never consulted the stored value in the first place. Kept here rather than in
 * image.ts so the file that owns the store is the only thing that writes it.
 */
export function advanceSeed(style: string, used: number): void {
  const store = readStore()
  const cur = store[style]
  if (!cur || cur.seedMode !== 'increment') return
  store[style] = { ...cur, seed: (used + 1) % (MAX_SEED + 1) }
  writeStore(store)
}
