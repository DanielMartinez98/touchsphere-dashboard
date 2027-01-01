// The prompt improver: one short model call that rewrites what the user typed
// into a prompt for the picture model that is actually going to draw it.
//
// WHY IT IS ITS OWN MODULE AND ITS OWN MODEL CALL
//
// It deliberately does not go through /api/chat, and it is not the assistant.
// Three properties fall out of that, and all three are the point:
//
//   • **Independent model.** `OLLAMA_IMAGE_MODEL` (or the model named in the
//     store) picks it, falling back to OLLAMA_MODEL only so a box that has
//     configured nothing still works. The chat model is chosen for latency
//     because somebody is standing at the kiosk mid-sentence; this call happens
//     inside a render that already takes a minute, so a slower and better model
//     costs nothing anyone can perceive. Same reasoning as OLLAMA_GUIDE_MODEL.
//   • **A brand new conversation every single time.** There is no history here,
//     no session, nothing module-level that survives a call: `improvePrompt()`
//     builds two messages from scratch and throws them away. That is not an
//     oversight to be optimised later — it is the contract. Rewriting "a cat in
//     a hat" must not be coloured by the fact that the last picture was a
//     cyberpunk street, and session.ts's continue/maybe/new scoring has no
//     business anywhere near it.
//   • **No tools.** It has one job: emit a line of text.
//
// WHY THE TEMPLATE IS THE USER'S
//
// The house default below is a starting point, not a policy. Prompting styles
// are a matter of taste and they move faster than this app does, so the whole
// system prompt is editable in Settings → Drawing and stored on the volume.
// What the user does NOT have to write, and cannot get wrong, is the
// model-specific half: `{{style}}` and `{{guidance}}` are substituted from the
// selected style's own published best practice, so the same template does the
// right thing whether the render is going to a booru-tag model or to FLUX's
// T5-XXL.
//
// Those two strings are passed IN rather than read from image.ts, and that is
// deliberate: image.ts calls this module, so importing back out of it would
// make a require cycle of exactly the kind /api/image/check was moved into the
// image router to avoid. This module knows how to talk to a model; it does not
// need to know what a style is.

import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { ollamaUrlFor, ollamaUrlSettled } from './ai-devices'
import { answeredBy, llmChat, llmTimeoutMs, modelFor, type Answered } from './llm-backend'
import { noteUse, placeOf } from './ai-usage'
import { chosenModel } from './model-choices'
import { boxNameFor } from './ai-box'

// Where the PICTURE-side models live — the improver, the vision composer, the
// region box finder and (in image-plan.ts) the edit planner. Separate from the
// chat's OLLAMA_URL because the two want different places: the conversation
// wants the cloud model's quality and nobody minds where a prompt rewrite
// runs, while every one of these calls sits inside a render that is already
// spending the GPU box's time — and the cloud's per-session usage limit is
// far better spent on talking than on rewriting "a cat in a hat". Defaults to
// OLLAMA_URL so a setup with one Ollama is unchanged.
//   OLLAMA_IMAGE_URL=http://<gpu-box>:11434
// Resolved per call by ollamaUrlFor('image') (ai-devices.ts): the language-model
// device picked in Settings, else this env var through the AI box.
const OLLAMA_MODEL   = process.env['OLLAMA_MODEL']   ?? 'gemma3'
const OLLAMA_API_KEY = process.env['OLLAMA_API_KEY'] ?? ''

/** Where the picture-side model calls go — for the startup log and Settings. */
// Re-pointed per call when that host is one of AI_BOXES (Settings → AI box).
export function imageModelUrl(): string { return ollamaUrlFor('image') }

/** The model that rewrites prompts. See the header for why it is not the chat one. */
const ENV_MODEL = process.env['OLLAMA_IMAGE_MODEL'] ?? ''
/**
 * The model that LOOKS at a picture before a redraw — see composeRedrawPrompt.
 * Falls back to the improver's model and then the chat model, because on the
 * box this was written for the chat model (gemma4) can see, and a separate
 * setting nobody fills in would silently switch the feature off.
 */
const ENV_VISION_MODEL = process.env['OLLAMA_VISION_MODEL'] ?? ''

// Shorter than the guide generator's three minutes and longer than the chat
// route's: a render is already tens of seconds, so a few more for a better
// prompt is a good trade — but a hung improver must not hold a queued job open
// indefinitely, because the picture behind it is what the user actually wanted.
const TIMEOUT_MS = Number(process.env['OLLAMA_IMAGE_TIMEOUT_MS'] ?? 45_000)

// The improver reasons before it answers (see ANSWER_FORMAT). Told to think
// fast it keeps TIMEOUT_MS; told to take as long as it takes it gets this,
// which is not a budget but the line past which a model is assumed hung —
// a queued picture is still waiting behind it.
const THINK_LONG_TIMEOUT_MS = Number(process.env['OLLAMA_IMAGE_THINK_TIMEOUT_MS'] ?? 15 * 60_000)

/** Longer than this and the "prompt" is an essay the sampler will truncate anyway. */
const MAX_PROMPT_CHARS = 1200

export const DEFAULT_TEMPLATE = `You rewrite a short image request into a prompt for one specific image model.

The model is {{style}}.
How this model asks to be prompted:
{{guidance}}

Rules:
- Keep the user's subject, their named characters and their intent exactly. Never swap the subject for something else, and never drop a detail they bothered to type.
- Add only what a good prompt for THIS model needs: composition, lighting, setting, mood, level of detail.
- Do not invent extra people, and do not ask for text, captions, watermarks or signatures.
- Reply with the prompt itself and nothing else — no quotes, no preamble, no explanation, no markdown.`

/**
 * The PRE-IMPROVER: the step before the model-specific improver. It turns the
 * user's request, however it was typed, into the one shape the model tests
 * were written in (draw-models-2026-12's "prose" prompts): the medium and the
 * series' official style first, then every named character as full name plus
 * series, their look only when known for certain, what they wear in THIS
 * scene, the action, the place, the light, the art style and the shot. It is
 * deliberately model-neutral — no tags, no weights, no quality words — because
 * specialising for the model that draws it is the improver's job, and the
 * improver's instructions are the user's and are never touched by this.
 * Asked for on request: "the prompts your test use look very different to
 * mine". Structure only, no worked examples: an example scene in the Anima
 * guide once had the improver copying its clothes into unrelated pictures.
 */
export const DEFAULT_PRE_TEMPLATE = `You turn a short picture request into a clear, complete picture brief. Another model will later rewrite your brief for the specific image model that draws it, so write plain, neutral English: no tag lists, no weights, no brackets, no quality words like "masterpiece", no model names.

Write the brief as one paragraph of short, concrete sentences, in this order:
1. The medium and the style, first: "An anime illustration in the official style of <series>:" when the request names a series or a character from one; otherwise what the picture is (an anime illustration, a photograph, a watercolour painting, a 3D render…). Then the subject in one line: who is doing what, where.
2. Every named character by their full name followed by "from <series>" (Sakura Haruno from Naruto), the first time they appear. Keep the user's spelling of every name and series.
3. Each character's appearance (hair, eyes, signature marks or accessories), ONLY when you are certain of it. If you are not completely sure what a character looks like, leave appearance out: the name and series are enough, and a wrong colour is far worse than none.
4. What each person wears in THIS scene. Their usual outfit unless the scene calls for something else (a pool calls for swimwear, snow for a coat), or the user said what they wear.
5. The action and the pose at one exact instant: what each person is doing, facing which way, with what expression. For two or more people, say who is on the left and who is on the right, and what each one does.
6. The setting and what is in the background, the time of day and the lighting.
7. The art style details (cel shading, clean lineart, soft painterly light, film photo… whatever fits the medium).
8. The shot, last: close-up, upper body shot, medium full shot, full body shot, wide shot, plus a camera angle when it matters.

Rules:
- Everything the user asked for stays, exactly: every character, series, object, colour, clothing, action, place, time and mood they typed. Never swap a character you do not know for one you do.
- Fill in only what the user left open, and only in ways that support the request.
- State how many people and animals there are. Do not add people, text, captions, signatures or watermarks the user did not ask for.
- Two or more people (a crossover above all): say the number first ("Two people:"), then give each person their OWN sentence, left to right, that names them in full with their series and says what they look like, wear and do. Never write he, she or they when there is more than one person: repeat the name, so no detail can belong to the wrong one. Then one sentence for what they do together. A character keeps their own series' look even beside someone from another series.
- Words the user wants written in the picture go in double quotes.
- About 60 to 140 words.

Think first in a few short notes, then write the brief between <prompt> and </prompt>. Only the text between those tags is kept.`

/** The user turn the pre-improver is given. */
export function preUserMessage(request: string): string {
  return `Picture request: ${request}`
}

/**
 * The system prompt for composeRedrawPrompt(): what the vision model is told
 * before it is shown the picture and the change. Editable in Settings for the
 * same reason the improver's template is — it is prompting taste, and the user
 * standing at the kiosk can read the description it produced (the picture's
 * details panel keeps both) and will have opinions about it. The same two
 * placeholders are filled from the selected style, and the user message it is
 * paired with is fixed: "Change wanted: <what they typed>" beside the image.
 */
export const DEFAULT_VISION_TEMPLATE = `You write prompts for an image model that REPAINTS an existing picture. You are shown the picture, and the user says what they want changed about it.

The image model is {{style}}.
How this model asks to be prompted:
{{guidance}}

Rules:
- Describe the WHOLE picture as it should look AFTER the change: the subject, its appearance, pose, clothing, the setting, the lighting and the art style. The model does not see the original — your description is all it gets, so anything you leave out is lost.
- Keep everything the user did not ask to change exactly as it is in the picture. Apply their change fully and literally.
- If the user typed a complete description rather than a change, use it as the description and only add what you can see that it leaves out.
- Do not invent extra people, and do not ask for text, captions, watermarks or signatures.
- Reply with the prompt itself and nothing else — no quotes, no preamble, no explanation, no markdown.`

/**
 * The system prompt for the instruction rewriter — the one model call in the
 * FLUX Kontext path. Kontext itself is a diffusion model and reads no LLM
 * output; this runs only when an edit came back having changed almost
 * nothing, to say the same change the way an editor can act on it.
 *
 * Editable for the same reason the other two are: it decides what the editor
 * is asked, the result is visible on every retried picture, and prompting
 * taste moves faster than this app does. `{{style}}` and `{{guidance}}` are
 * filled in from the selected style, so the model's own published guide can
 * be pulled in by anyone who wants it.
 */
export const DEFAULT_EDIT_TEMPLATE = `You write instructions for an image EDITING model ({{style}}). You are shown a picture and what the user wants changed in it. The editor is literal, so write the change the way it needs it:
- Name the subject as it actually appears in the picture ("the woman with dark hair in the striped top", "the red car on the left"), never "her", "it" or "the character".
- Say the change concretely: what it becomes, its colour, material, position. "Replace her striped top with a blue bikini top" rather than "put a bikini on her".
- To add something, say where it goes and how it is worn or placed. To remove something, say what fills the space.
- Then ONE short clause naming only what is at risk ("Keep her face and pose."). Never a list of everything to keep — that reads as "change nothing".
- Two sentences at most. Plain English. No quality words, no style words unless the user asked for a style. Answer with the instruction only.`

/**
 * The system prompt for Animate's improver: shown the start picture and the
 * motion typed, it writes the motion the way the animator follows best. The
 * rules are what nine AniSora V3.2 test clips showed (2026-11-06): one
 * concrete action in order, gestures and expressions rather than big
 * locomotion or camera moves, the movement and not the look (the picture
 * already fixes the look), a static camera unless one was asked for, pacing
 * words, and nothing a close-up cannot do (a bust has no legs to walk on).
 * The user's, like the others: Settings → Prompts → "Improve an animation".
 */
export const DEFAULT_ANIMATE_TEMPLATE = `You write motion prompts for an image-to-video model ({{style}}). You are shown the first frame of the clip and the motion the user asked for. The picture already fixes how everything looks; your prompt only says how it MOVES.

What this model does well: hand and arm gestures (waving, arms up, an arm over the head, hands on hips), facial expressions (smiling, laughing, singing with the mouth open, blinking, closing the eyes), small head turns and nods, swaying, dancing in place, hair and clothes moving in the wind.
What it does badly: big full-body moves (jumping clear off the ground, bouncing, walking or running across the frame) and camera moves (zoom, push-in, pan, tracking). When the user asks for one of those, write the closest thing that works instead: "crouches slightly, then springs up onto her toes with both arms thrown up" rather than "jumps high".

Rules:
- Look at the picture first. If it is a close-up or upper-body shot, use only what is visible: no walking, kicking or jumping, because there are no legs in frame to move.
- Name the subject briefly as it appears ("the girl", "the boy with the sword") — never describe hair, eyes, clothes or the background.
- Write ONE action as a short ordered sequence, body part by body part: who moves, which part, which way, then what happens next. Add pacing words ("slowly", "quickly", "several times").
- Keep everything the user asked for; you may only make it more concrete.
- Unless the user asked for a camera move, end with "Static camera."
- Start with "Japanese anime style." Write plain English, one to three short sentences, under 60 words. No quality words, no negative prompt.`

/** The fixed user turn beside the first frame, for Animate's improver. */
export function animateUserMessage(motion: string): string {
  return `Motion the user asked for: ${motion}`
}

/** The fixed user turn that rides beside the picture, so the whole conversation can be judged. */
export function editUserMessage(request: string): string {
  return `The user wants: ${request}\nThe previous attempt with those exact words changed nothing in the picture. Write the instruction that will.`
}

export interface PrompterSettings {
  /** Whether the Draw panel's toggle starts on. The panel can still override per render. */
  enabled:  boolean
  /** The system prompt. `{{style}}` and `{{guidance}}` are substituted per render. */
  template: string
  /** Overrides OLLAMA_IMAGE_MODEL. '' means "whatever the environment says". */
  model:    string
  /**
   * The system prompt for the redraw's look-at-the-picture step. Same
   * placeholders, same "cleared means reset" rule as `template`.
   */
  visionTemplate: string
  /** The system prompt for the instruction rewriter. Same rules again. */
  editTemplate:   string
  /** Overrides the vision model for the instruction rewriter alone. '' follows it. */
  editModel:      string
  /** The system prompt for Animate's improver. Same rules again. */
  animateTemplate: string
  /**
   * Run the pre-improver before the improver: the request is first put into
   * the brief format the model tests use (DEFAULT_PRE_TEMPLATE), then the
   * chosen way of asking specialises that brief for the model. On by default.
   */
  preEnabled:     boolean
  /** The pre-improver's system prompt. Cleared means the default, as for `template`. */
  preTemplate:    string
  /** Overrides the pre-improver's model. '' follows the improver's model. */
  preModel:       string
  /**
   * Draw an edit again, with the instruction rewritten, when it changed less
   * than this fraction of the picture (the peak-cell measure, see
   * imageChange()). 0 means never: the measured change is shown and nothing
   * is judged. It shipped at 0.05 and was turned off on request — a tiny real
   * edit (an eye colour, a small logo) sits under any floor, and a redraw that
   * the user did not ask for costs a minute of GPU.
   */
  retryBelow:     number
  /**
   * Let the improver reword the request: skip the check that every name and
   * noun the user typed survives the rewrite. Off by default, because that
   * check is what stops "launch from dragon ball" becoming "goku".
   */
  rewordFreely:   boolean
  /**
   * How long the improver may think before it writes the prompt: true = as
   * long as it takes (no length cap, a hung-model deadline only), false =
   * a few quick notes within the usual time limit. Appended after the
   * answer format, never written into the user's instructions.
   */
  thinkLong:      boolean
  /**
   * More ways to ask, beside the original `template`. Each is a named copy of
   * the instructions that can be changed without touching the original, so two
   * approaches can be tried side by side on the same request. Created, renamed,
   * edited and deleted in Settings → Drawing; CHOSEN in the Draw panel, because
   * which way of asking suits a picture is decided while composing it.
   */
  options:        PromptOption[]
  /** Which one rewrites prompts: ORIGINAL_OPTION, or an option's id. */
  active:         string
}

/** One extra way of asking the improver. Same placeholders and rules as `template`. */
export interface PromptOption {
  /** Stable, never shown: `opt-` and six hex. The name can change; the id cannot. */
  id:       string
  /** What the Draw panel's chip says. "Option B" until renamed. */
  name:     string
  /** The system prompt. Cleared means the house default, exactly as for the original. */
  template: string
}

/** The id that means "the original instructions" — `template` itself. */
export const ORIGINAL_OPTION = 'original'
/** What the original is called beside the options. */
export const ORIGINAL_NAME = 'Original'
/** Original plus eight: A to I. More is a list nobody can compare on a 7" screen. */
export const MAX_PROMPT_OPTIONS = 8
const OPTION_ID = /^opt-[a-f0-9]{6}$/
const MAX_NAME = 40

const DEFAULTS: PrompterSettings = {
  enabled:  false,
  template: DEFAULT_TEMPLATE,
  model:    '',
  visionTemplate: DEFAULT_VISION_TEMPLATE,
  editTemplate:   DEFAULT_EDIT_TEMPLATE,
  editModel:      '',
  animateTemplate: DEFAULT_ANIMATE_TEMPLATE,
  preEnabled:     true,
  preTemplate:    DEFAULT_PRE_TEMPLATE,
  preModel:       '',
  retryBelow:     0,
  rewordFreely:   false,
  thinkLong:      true,
  options:        [],
  active:         ORIGINAL_OPTION,
}

function storePath(): string {
  const dir = process.env['CACHE_DIR'] ?? '/tmp/touchsphere-cache'
  try { fs.mkdirSync(dir, { recursive: true }) } catch { /* already there */ }
  return path.join(dir, 'image-prompter.json')
}

/**
 * Read per request rather than cached, the same shape and reason as the style
 * and quality stores: editing the template in Settings has to affect the NEXT
 * picture, not the next restart.
 */
export function readPrompter(): PrompterSettings {
  try {
    const raw = JSON.parse(fs.readFileSync(storePath(), 'utf8')) as Partial<PrompterSettings>
    return {
      enabled:  raw.enabled === true,
      // An empty template would silently disable the model-specific half, so it
      // falls back rather than being honoured — "cleared" means "reset" here.
      template: typeof raw.template === 'string' && raw.template.trim()
        ? raw.template.slice(0, 8000)
        : DEFAULTS.template,
      model:    typeof raw.model === 'string' ? raw.model.trim().slice(0, 120) : '',
      visionTemplate: typeof raw.visionTemplate === 'string' && raw.visionTemplate.trim()
        ? raw.visionTemplate.slice(0, 8000)
        : DEFAULTS.visionTemplate,
      editTemplate: typeof raw.editTemplate === 'string' && raw.editTemplate.trim()
        ? raw.editTemplate.slice(0, 8000)
        : DEFAULTS.editTemplate,
      animateTemplate: typeof raw.animateTemplate === 'string' && raw.animateTemplate.trim()
        ? raw.animateTemplate.slice(0, 8000)
        : DEFAULTS.animateTemplate,
      editModel: typeof raw.editModel === 'string' ? raw.editModel.trim().slice(0, 120) : '',
      preEnabled: raw.preEnabled !== false,
      preTemplate: typeof raw.preTemplate === 'string' && raw.preTemplate.trim()
        ? raw.preTemplate.slice(0, 8000)
        : DEFAULTS.preTemplate,
      preModel: typeof raw.preModel === 'string' ? raw.preModel.trim().slice(0, 120) : '',
      retryBelow: typeof raw.retryBelow === 'number' && Number.isFinite(raw.retryBelow)
        ? Math.min(0.5, Math.max(0, raw.retryBelow)) : 0,
      rewordFreely: raw.rewordFreely === true,
      thinkLong: raw.thinkLong !== false,
      ...readOptions(raw.options, raw.active),
    }
  } catch {
    return { ...DEFAULTS, options: [] }
  }
}

/**
 * The options as stored, re-validated on every read: a hand-edited file or an
 * older build's must never put a nameless option, a duplicate id or an active
 * choice that no longer exists in front of the Draw panel.
 */
function readOptions(rawOptions: unknown, rawActive: unknown): { options: PromptOption[]; active: string } {
  const options: PromptOption[] = []
  const seen = new Set<string>()
  for (const o of Array.isArray(rawOptions) ? rawOptions : []) {
    if (!o || typeof o !== 'object') continue
    const { id, name, template } = o as Partial<PromptOption>
    if (typeof id !== 'string' || !OPTION_ID.test(id) || seen.has(id)) continue
    seen.add(id)
    options.push({
      id,
      name: typeof name === 'string' && name.trim() ? name.trim().slice(0, MAX_NAME) : `Option ${optionLetter(options.length + 1)}`,
      template: typeof template === 'string' && template.trim() ? template.slice(0, 8000) : DEFAULT_TEMPLATE,
    })
    if (options.length >= MAX_PROMPT_OPTIONS) break
  }
  const active = typeof rawActive === 'string' && options.some(o => o.id === rawActive) ? rawActive : ORIGINAL_OPTION
  return { options, active }
}

/** A, B, C… by position, the original being A. */
function optionLetter(position: number): string {
  return String.fromCharCode(65 + Math.max(0, Math.min(25, position)))
}

/** Patch one or more fields. Write-then-rename, the memory.ts pattern. */
export function writePrompter(patch: Partial<PrompterSettings>): PrompterSettings {
  const next: PrompterSettings = { ...readPrompter() }
  if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled
  if (typeof patch.template === 'string') {
    next.template = patch.template.trim() ? patch.template.slice(0, 8000) : DEFAULTS.template
  }
  if (typeof patch.model === 'string') next.model = patch.model.trim().slice(0, 120)
  if (typeof patch.visionTemplate === 'string') {
    next.visionTemplate = patch.visionTemplate.trim() ? patch.visionTemplate.slice(0, 8000) : DEFAULTS.visionTemplate
  }
  if (typeof patch.editTemplate === 'string') {
    next.editTemplate = patch.editTemplate.trim() ? patch.editTemplate.slice(0, 8000) : DEFAULTS.editTemplate
  }
  if (typeof patch.editModel === 'string') next.editModel = patch.editModel.trim().slice(0, 120)
  if (typeof patch.animateTemplate === 'string') {
    next.animateTemplate = patch.animateTemplate.trim() ? patch.animateTemplate.slice(0, 8000) : DEFAULTS.animateTemplate
  }
  if (typeof patch.preEnabled === 'boolean') next.preEnabled = patch.preEnabled
  if (typeof patch.preTemplate === 'string') {
    next.preTemplate = patch.preTemplate.trim() ? patch.preTemplate.slice(0, 8000) : DEFAULTS.preTemplate
  }
  if (typeof patch.preModel === 'string') next.preModel = patch.preModel.trim().slice(0, 120)
  if (typeof patch.retryBelow === 'number' && Number.isFinite(patch.retryBelow)) {
    next.retryBelow = Math.min(0.5, Math.max(0, patch.retryBelow))
  }
  if (typeof patch.rewordFreely === 'boolean') next.rewordFreely = patch.rewordFreely
  if (typeof patch.thinkLong === 'boolean') next.thinkLong = patch.thinkLong
  // `options` and `active` are not patched here: each has its own function
  // below with its own rules, and a stray field in a settings patch must not
  // be able to replace the whole list.
  try { return save(next) } catch { return next }   // logged in save(); as before, never a 500
}

function save(next: PrompterSettings): PrompterSettings {
  const p = storePath()
  const tmp = `${p}.tmp-${process.pid}`
  try {
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8')
    fs.renameSync(tmp, p)
  } catch (err) {
    try { fs.unlinkSync(tmp) } catch { /* nothing to clean up */ }
    console.error('[image-prompt] failed to write settings:', err)
    throw new Error('could not save the prompt improver settings')
  }
  return next
}

// ── Options: more ways to ask, beside the original ───────────────────────────

/**
 * Add an option. It starts as a COPY of the original's current instructions,
 * because the usual reason to make one is "the same, but…" — and the original
 * itself is never touched by anything an option does.
 */
export function addPromptOption(name?: string): PromptOption {
  const current = readPrompter()
  if (current.options.length >= MAX_PROMPT_OPTIONS) {
    throw new Error(`There can be at most ${MAX_PROMPT_OPTIONS} options besides the original.`)
  }
  const taken = new Set(current.options.map(o => o.name.toLowerCase()))
  // "Option B" for the first, then the next letter nobody is using, so deleting
  // B and adding again gives B back rather than skipping to E.
  let letter = 1
  while (taken.has(`option ${optionLetter(letter).toLowerCase()}`) && letter < 25) letter++
  const option: PromptOption = {
    id: `opt-${crypto.randomBytes(3).toString('hex')}`,
    name: name && name.trim() ? checkName(name, current.options) : `Option ${optionLetter(letter)}`,
    template: current.template,
  }
  save({ ...current, options: [...current.options, option] })
  return option
}

/** A name the Draw panel can show as its own chip: not empty, not the original's, not another option's. */
function checkName(name: string, options: PromptOption[], self?: string): string {
  const n = name.trim().slice(0, MAX_NAME)
  if (!n) throw new Error('An option needs a name — it is what the Draw panel shows.')
  if (n.toLowerCase() === ORIGINAL_NAME.toLowerCase()) throw new Error(`"${ORIGINAL_NAME}" is the name of the original.`)
  if (options.some(o => o.id !== self && o.name.toLowerCase() === n.toLowerCase())) {
    throw new Error(`There is already an option called "${n}".`)
  }
  return n
}

/** Rename an option or change its instructions. Cleared instructions mean the house default. */
export function updatePromptOption(id: string, patch: { name?: unknown; template?: unknown }): PromptOption {
  const current = readPrompter()
  const at = current.options.findIndex(o => o.id === id)
  if (at < 0) throw new Error('That option no longer exists.')
  const option = { ...current.options[at]! }
  if (typeof patch.name === 'string') option.name = checkName(patch.name, current.options, id)
  if (typeof patch.template === 'string') {
    option.template = patch.template.trim() ? patch.template.slice(0, 8000) : DEFAULT_TEMPLATE
  }
  const options = [...current.options]
  options[at] = option
  save({ ...current, options })
  return option
}

/** Delete an option. If it was the one in use, the original takes over. */
export function removePromptOption(id: string): boolean {
  const current = readPrompter()
  if (!current.options.some(o => o.id === id)) return false
  save({
    ...current,
    options: current.options.filter(o => o.id !== id),
    active: current.active === id ? ORIGINAL_OPTION : current.active,
  })
  return true
}

/** Choose which way of asking rewrites prompts from now on. */
export function setActivePrompt(id: string): string {
  const current = readPrompter()
  if (id !== ORIGINAL_OPTION && !current.options.some(o => o.id === id)) {
    throw new Error('That option no longer exists.')
  }
  save({ ...current, active: id })
  return id
}

/**
 * The option a render will be rewritten with: the one asked for, or with none
 * asked for, the one chosen in the Draw panel. One that no longer exists falls
 * back to the original. Never fails, because the improver never fails a render:
 * a deleted option costs the picture its chosen instructions, not the picture.
 */
export function resolvePromptOption(id?: string): { id: string; name: string; template: string } {
  const s = readPrompter()
  const original = { id: ORIGINAL_OPTION, name: ORIGINAL_NAME, template: s.template }
  // Asked for by the picture (including an explicit "original"), else chosen in the panel.
  const want = id ? id : s.active
  if (want === ORIGINAL_OPTION) return original
  const o = s.options.find(x => x.id === want)
  return o ? { id: o.id, name: o.name, template: o.template } : original
}

/** Which model will do the rewriting, by precedence. */
export function prompterModel(): string {
  return readPrompter().model || ENV_MODEL || OLLAMA_MODEL
}

/**
 * How long a prompt a model reads well (promptLength in image.ts): the range
 * to aim for and the most it may be handed, in words for a model read by a
 * language model and in tags for one read by CLIP.
 */
export interface PromptLength { unit: 'words' | 'tags'; target: [number, number]; max: number }

/** Words or tags in a prompt, as the improver is told to count them. */
export function countUnits(text: string, unit: PromptLength['unit']): number {
  return unit === 'tags'
    ? text.split(',').map(t => t.trim()).filter(Boolean).length
    : text.split(/\s+/).filter(Boolean).length
}

/**
 * The length rule appended after the model's best practices. A rule of its
 * own rather than a line in each page, because the number is the one the
 * answer is checked against below, and the two must never disagree.
 */
export function lengthRule(len?: PromptLength): string {
  if (!len) return ''
  const u = len.unit
  return `\n\nLENGTH FOR THIS MODEL (added by the app; a hard limit): the finished prompt should be ` +
    `${len.target[0]} to ${len.target[1]} ${u} long and must NEVER be more than ${len.max} ${u}. Use the ` +
    `short end for one simple subject and the long end for a busy scene, several characters or a fight. ` +
    `Count the ${u} of your draft before you answer; a prompt over ${len.max} ${u} is sent back to be shortened.`
}

/**
 * Cut a prompt to fit: at the last whole sentence (or tag) inside the limit,
 * so what reaches the sampler is the front of the prompt — subject, characters,
 * action — and never half a word. The last resort after the model was asked
 * to shorten it and could not; the old answer to a long rewrite was to throw
 * all of it away and draw the user's three words instead.
 */
export function fitLength(text: string, len: PromptLength | undefined, maxChars: number): string {
  let out = text.trim()
  if (len?.unit === 'tags') {
    const tags = out.split(',').map(t => t.trim()).filter(Boolean)
    out = tags.slice(0, len.max).join(', ')
  } else if (len) {
    const sentences = out.split(/(?<=[.!?])\s+/)
    let kept: string[] = []
    let n = 0
    for (const sen of sentences) {
      const w = countUnits(sen, 'words')
      if (n + w > len.max) break
      kept.push(sen); n += w
    }
    if (!kept.length) kept = [out.split(/\s+/).slice(0, len.max).join(' ')]
    out = kept.join(' ')
  }
  if (out.length > maxChars) {
    const cut = out.slice(0, maxChars)
    const at = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf(', '))
    out = (at > maxChars / 2 ? cut.slice(0, at + 1) : cut.replace(/\s+\S*$/, '')).trim()
  }
  return out
}

/** What a style is called and how it wants to be prompted. Supplied by image.ts. */
export interface StyleFacts {
  /** Human label, e.g. "FLUX.1 dev". */
  label:    string
  /** That model's published prompting guidance. */
  guidance: string
  /**
   * The improver's best practices for this model (styleImproverGuide() in
   * image.ts): appended after the chosen way of asking, never written into it.
   */
  bestPractices?: string
  /**
   * The longest rewrite accepted, in characters. MAX_PROMPT_CHARS when absent;
   * Infinity for Anima, whose encoder reads a prompt of any length (see
   * promptLimit() in image.ts) — the improver and the redraw composer then
   * keep a long answer instead of refusing it, and the model may write as
   * much as it wants.
   */
  maxChars?: number
  /** How long a prompt this model reads well; told to the model and enforced. */
  length?: PromptLength
  /**
   * The model reads sentences (promptStyle 'prose'), not comma-separated tags.
   * Decides how stripInvented() takes the rewrite apart: by sentence here, by
   * tag otherwise. Splitting prose on commas made the first "tag" the whole
   * opening sentence, and one mention of hair in it deleted the medium, the
   * character and the series together.
   */
  prose?: boolean
}

/**
 * Fill the template for one render.
 *
 * Exported so the settings screen can show the user exactly what their template
 * turns into for the style they are on — a template with a placeholder in it is
 * hard to judge in the abstract, and this is the cheapest possible preview.
 */
export function buildSystemPrompt(template: string, style: StyleFacts): string {
  return template
    .replace(/\{\{\s*style\s*\}\}/gi, style.label || 'an image model')
    .replace(/\{\{\s*guidance\s*\}\}/gi, style.guidance)
}

/**
 * How the improver must hand its answer back — appended by the app AFTER the
 * user's chosen instructions, never part of them, so whichever way of asking
 * is picked in the Draw panel stays exactly as written.
 *
 * It exists because a one-shot "reply with the prompt and nothing else" makes
 * the model compose the picture in the same breath as writing it, and the
 * first thing to suffer is anything with more than one moving part: a fight
 * came back as two characters standing near each other, because nobody had
 * decided who swings, who is hit and in which instant. So the model is told to
 * work that out first, in the open, and then to put only the finished prompt
 * between tags the server can find. The notes never reach the image model;
 * they are kept on the picture so "why did it write that" has an answer.
 */
export const ANSWER_FORMAT = `

HOW TO ANSWER (this replaces any earlier instruction about replying with the prompt alone). Work slowly and step by step in plain notes before you write anything final:
1. Restate the request in your own words, then list every item the user actually asked for: each subject, named character and their series, action, object, colour, clothing, place, time of day, style and mood. These are fixed: the picture must show exactly these, and nothing may replace them.
2. Note what the user did NOT specify. Those details are yours to choose, but only in ways that support the request and never contradict it. Where something could be read two ways, take the most literal, ordinary reading of the user's words and say why.
3. Plan the picture: who and what is in it, where each is in the frame, and what each is doing at this exact instant. For a fight or any action: who attacks and who defends, the single frozen moment shown (wind-up, impact, dodge, aftermath), each body's pose and facing, what hits what and where, and the motion and effects around it (speed lines, debris, sparks, dust). State the exact number of every kind of person and animal (one woman, two cats) so no one extra appears. Turn every outcome or relationship the user named (who is winning or losing, who is bigger, who is afraid) into something the picture visibly shows, such as a pile of captured pieces beside the winner, a shattered shield, a cowering pose.
4. Write a draft of the prompt in your notes, following the instructions and the best practices for this model above.
5. Check the draft against your list from step 1, item by item: is every item there, unchanged and clearly stated? Did you add a person, object, outfit, colour or style the user did not ask for and the picture does not need? Would someone reading only the draft picture what the user asked for? Is it inside the length limit for this model? Fix the draft and check again until every answer is right.
6. Then write the finished prompt for the image model between <prompt> and </prompt>. Only the text between those tags is sent to the image model and everything else is thrown away, so the prompt must stand on its own and must not mention your notes.`

/** The last line, from Settings → Drawing → "Take as long as it takes". */
export function thinkingLine(long: boolean): string {
  return long
    ? '\n7. Take as long as it takes. There is no limit on your notes: work through every step above and every part of the picture until nothing is left undecided and the draft passes every check, then write the prompt.'
    : '\n7. Think fast: short notes on each step, but never skip the check in step 5, then the prompt.'
}

/**
 * The model's best practices, appended after the chosen way of asking.
 *
 * A step of its own rather than the {{guidance}} placeholder, because a way of
 * asking the user wrote need not contain that placeholder at all — and then the
 * improver was writing for a model it had been told nothing about. Every way of
 * asking now ends on the same per-model page, which leads with what matters
 * most here: a named character must come out looking like their series.
 */
export function bestPracticesBlock(style: StyleFacts): string {
  const text = style.bestPractices?.trim()
  if (!text) return ''
  return `\n\nBEST PRACTICES FOR ${style.label || 'THIS MODEL'} (added by the app for this model; ` +
    `they take priority over anything above that disagrees with them):\n${text}`
}

/** The improver's whole system prompt: the chosen instructions, the model's best practices, the answer format, how long to think. */
export function improverSystemPrompt(template: string, style: StyleFacts, long = readPrompter().thinkLong): string {
  const built = buildSystemPrompt(template, style)
  // A way of asking that already carries the same page through {{guidance}}
  // (Anima's two are one text) does not need it twice.
  const page = style.bestPractices?.trim()
  const block = page && built.includes(page) ? '' : bestPracticesBlock(style)
  return built + block + lengthRule(style.length) + ANSWER_FORMAT + thinkingLine(long)
}

/**
 * Split an improver answer into its notes and its prompt. The LAST <prompt>
 * block wins, since a model thinking aloud sometimes drafts one in its notes;
 * an unclosed tag (the answer ran out) takes everything after it. No tag at
 * all is a model that ignored the format: the whole answer is treated as the
 * prompt, which is how this behaved before, and the length check after it
 * catches one that was really an essay.
 */
export function splitAnswer(raw: string): { prompt: string; notes: string } {
  const text = raw.trim()
  const open = text.toLowerCase().lastIndexOf('<prompt>')
  if (open < 0) return { prompt: unwrap(text), notes: '' }
  const close = text.toLowerCase().indexOf('</prompt>', open)
  const body = text.slice(open + '<prompt>'.length, close < 0 ? undefined : close)
  return { prompt: unwrap(body), notes: text.slice(0, open).trim().slice(0, 8000) }
}

/**
 * Strip the wrapping a chat model puts around a one-line answer.
 *
 * Asked for "the prompt and nothing else", a local model still routinely
 * returns it fenced, quoted, or behind "Here's the improved prompt:". Left in,
 * every one of those becomes tokens the text encoder spends on nothing.
 */
function unwrap(raw: string): string {
  let text = raw.trim()
  // A fenced block, with or without a language tag.
  const fenced = text.match(/```(?:\w+)?\s*([\s\S]*?)```/)
  if (fenced?.[1]) text = fenced[1].trim()
  // A leading "Here is the improved prompt:" style preamble, but only when it
  // is on its own line — a colon inside a real prompt is legitimate.
  text = text.replace(/^[^\n:]{0,60}:\s*\n+/, '').trim()
  // Surrounding quotes, straight or curly.
  const quoted = text.match(/^["'“‘]([\s\S]+)["'”’]$/)
  if (quoted?.[1]) text = quoted[1].trim()
  // Models fond of markdown sometimes bold the whole thing.
  text = text.replace(/^\*\*([\s\S]+)\*\*$/, '$1').trim()
  return text
}

/**
 * A failed call, said the way a person needs it. An abort is our own deadline
 * firing, and "This operation was aborted" read as a crash; the model is loaded
 * fresh for every picture (keep_alive 0), so a slow first answer is usually
 * the load, not the model being gone. Undici hides the real cause of
 * "fetch failed" (refused, unknown host, timeout) one level down.
 */
export function describeCallError(err: unknown, who: string, url: string, timeoutMs = TIMEOUT_MS): string {
  const e = err as { name?: string; message?: string; cause?: { code?: string; message?: string } }
  if (e?.name === 'AbortError' || /aborted/i.test(e?.message ?? '')) {
    return `${who} took longer than ${Math.round(timeoutMs / 1000)}s to answer (it is loaded fresh for each picture, so it may still have been loading)`
  }
  const cause = e?.cause?.code || e?.cause?.message || ''
  let host = url
  try { host = new URL(url).host } catch { /* keep as is */ }
  return `${who} could not be reached at ${host}${cause ? ` (${cause})` : e?.message ? ` (${String(e.message).slice(0, 80)})` : ''}`
}

/**
 * A model that declined, rather than one that broke. Told apart so the
 * picture says "refused" plainly instead of reading as a fault to fix.
 */
export function looksLikeRefusal(text: string): boolean {
  return /^(i'?m sorry|sorry,|i can(?:no|')t|i cannot|i won'?t|i am unable|i'?m unable|as an ai)\b/i.test(text.trim())
}

export interface Improvement {
  /** The prompt to actually render. Always non-empty. */
  prompt:   string
  /** What the user typed, kept so the picture can show both. */
  original: string
  /** True when the rewrite was used; false when it fell back to the original. */
  changed:  boolean
  /** Which model answered — recorded against the picture. */
  model:    string
  /** How long it took, so it can be subtracted from the render's timing sample. */
  ms:       number
  /** Why it fell back, for the job's detail line. '' when it worked. */
  why:      string
  /** Which way of asking the improver used — "Original" or an option's name. Only the improver has options. */
  option?:  string
  /** What the improver worked out before writing the prompt. '' when it wrote none. */
  notes?:   string
  /** Every message sent and answered, verbatim — what "How it was made" shows. */
  conversation?: AiExchange
}

/** One message of a conversation with a language model, exactly as sent or answered. */
export interface AiTurn {
  role: 'system' | 'user' | 'assistant'
  text: string
  /** The source picture rode along with this message (a vision call). */
  picture?: boolean
  /** A line of context the screen shows above the message ("second try"). */
  note?: string
}

/**
 * A whole conversation behind one picture's prompt: which model, why it was
 * asked, and every turn. Kept on the picture because the final prompt alone
 * hides the half that decides it — the instructions the model was given and
 * what it worked out before answering.
 */
export interface AiExchange {
  purpose: string
  model:   string
  turns:   AiTurn[]
  /** The main model that was wanted, when it failed and `model` (its backup) answered instead. */
  backupFor?: string
  /** Why the main model was not used. */
  backupWhy?: string
}

/** The backup fields of an exchange, when the backup answered. */
export function backupOf(used: Answered | undefined): Pick<AiExchange, 'backupFor' | 'backupWhy'> {
  return used?.backup ? { backupFor: used.wanted ?? '', ...(used.why ? { backupWhy: used.why } : {}) } : {}
}

/** A turn is stored on every picture in the gallery index, so a runaway answer is cut. */
const MAX_TURN_CHARS = 24_000
export function turn(role: AiTurn['role'], text: string, extra: Omit<AiTurn, 'role' | 'text'> = {}): AiTurn {
  const t = text.length > MAX_TURN_CHARS ? `${text.slice(0, MAX_TURN_CHARS)}\n… (${text.length - MAX_TURN_CHARS} more characters not kept)` : text
  return { role, text: t, ...extra }
}

/**
 * Rewrite one prompt. Never throws and never returns nothing.
 *
 * Every failure path falls back to the prompt the user typed, because the
 * alternative — failing the render over an optional nicety — would make the
 * toggle actively dangerous to leave on. A dead Ollama box should cost you a
 * better prompt, not your picture.
 */
export async function improvePrompt(prompt: string, style: StyleFacts, optionId?: string, typed?: string): Promise<Improvement> {
  // `typed` is what the user typed, when `prompt` is the pre-improver's brief
  // of it: the words that must survive are the USER's, not every word of the
  // brief (a brief's "cel shading" is the improver's to reword).
  const mustKeep = typed ?? prompt
  const started = Date.now()
  const settings = readPrompter()
  const model = settings.model || ENV_MODEL || OLLAMA_MODEL
  // Which way of asking: the option this picture was queued with, resolved
  // again here so an option deleted while the picture waited falls back to the
  // original instead of failing the render.
  const option = resolvePromptOption(optionId)
  let notes = ''
  const turns: AiTurn[] = []
  const give = (changed: boolean, text: string, why: string): Improvement => ({
    prompt: text, original: prompt, changed, model, ms: Date.now() - started, why, option: option.name, notes,
    ...(turns.length ? { conversation: { purpose: `Rewriting your prompt for ${style.label || 'this style'} (${option.name})`, model, turns } } : {}),
  })
  const maxChars = style.maxChars ?? MAX_PROMPT_CHARS

  const ctrl = new AbortController()
  const timeoutMs = settings.thinkLong ? THINK_LONG_TIMEOUT_MS : TIMEOUT_MS
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  let url = imageModelUrl()
  try {
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (OLLAMA_API_KEY) headers['authorization'] = `Bearer ${OLLAMA_API_KEY}`

    const ask = async (extra: string, temperature: number): Promise<{ prompt: string; notes: string }> => {
      url = (await ollamaUrlSettled('image')).replace(/\/$/, '')
      const system = improverSystemPrompt(option.template, style, settings.thinkLong) + extra
      // A retry is a fresh call with the same instructions plus a correction;
      // repeating several thousand characters of instructions would bury it.
      if (extra) turns.push(turn('system', extra.trim(), { note: 'Second try: the same instructions as above, with this added' }))
      else turns.push(turn('system', system))
      turns.push(turn('user', prompt))
      const res = await fetch(`${url}/api/chat`, {
        method: 'POST',
        headers,
        signal: ctrl.signal,
        body: JSON.stringify({
          model,
          stream: false,
          // think:false for the same reason as the chat and guide routes — a
          // reasoning model puts its answer in `thinking` and leaves `content`
          // empty, which would read here as "the improver returned nothing".
          think: false,
          // TWO MESSAGES, BUILT HERE, EVERY TIME. No history is threaded in and
          // none is kept: see the header. This is the whole of the conversation.
          messages: [
            { role: 'system', content: system },
            { role: 'user',   content: prompt },
          ],
          // Warmer than the guide generator's 0.3: this is a creative rewrite
          // rather than structured extraction, and a cold model returns the input
          // almost verbatim, which makes the whole feature look broken.
          // num_ctx for the same reason as chat.ts: Ollama's 4096 default
          // truncates from the front, and the front is the instructions.
          // Unloaded the moment it answers: this model shares the card with ComfyUI,
        // and a render that starts while 5 GB of language model is still resident
        // runs in paged mode — a 53 s edit took 6 minutes that way.
        keep_alive: 0,
        // Room for the notes as well as the prompt. Thinking fast, 1000 tokens
        // is a few notes and a full prompt; taking as long as it takes, and on
        // a style with no length limit (Anima), there is no cap — the deadline
        // above still ends a model that never stops. num_ctx is raised with it
        // so a long think is not truncated from the front, where the rules are.
        options: {
          num_ctx: settings.thinkLong ? 16384 : 8192, temperature,
          num_predict: settings.thinkLong || !Number.isFinite(maxChars) ? -1 : style.length ? 2500 : 1000,
        },
        }),
      })
      noteUse('improver', { model, backup: false, ok: res.ok, where: placeOf(url, boxNameFor) })
      if (!res.ok) {
        const body = await res.text().catch(() => '')
        console.warn(`[image-prompt] ollama ${res.status}: ${body.slice(0, 200)}`)
        turns.push(turn('assistant', `(no answer: HTTP ${res.status}${body ? ` — ${body.slice(0, 300)}` : ''})`))
        throw new Error(`${model} answered HTTP ${res.status}${body ? `: ${body.slice(0, 120)}` : ''}`)
      }
      const json = (await res.json()) as { message?: { content?: string }; response?: string }
      const raw = json.message?.content ?? json.response ?? ''
      turns.push(turn('assistant', raw))
      return splitAnswer(raw)
    }
    let text: string
    try {
      const first = await ask('', 0.7)
      text = first.prompt
      notes = first.notes
    } catch (err) {
      const httpErr = err instanceof Error && err.message.startsWith(`${model} answered HTTP`)
      if (!httpErr) noteUse('improver', { model, backup: false, ok: false, where: placeOf(url, boxNameFor), why: describeCallError(err, model, url, timeoutMs) })
      return give(false, prompt, httpErr ? (err as Error).message : describeCallError(err, model, url, timeoutMs))
    }
    if (!text) return give(false, prompt, `${model} returned an empty answer`)
    if (looksLikeRefusal(text)) return give(false, prompt, `${model} refused to rewrite this prompt`)
    // TOO LONG IS SENT BACK, THEN CUT — NEVER THROWN AWAY. It used to be
    // thrown away whole, and the user's three words drawn instead: on
    // Qwen-Image, whose own enhancer writes 400–500 words, that was most
    // rewrites, and it read as "it drew something else". The model is told
    // the limit (lengthRule), asked once to shorten an answer over it, and
    // an answer still over it is cut at the last whole sentence or tag.
    // Not checked for Anima (maxChars is Infinity, no length), whose encoder reads it all.
    const len = style.length
    const tooLong = (t: string) => t.length > maxChars || (len ? countUnits(t, len.unit) > len.max : false)
    if (tooLong(text)) {
      const have = len ? `${countUnits(text, len.unit)} ${len.unit}` : `${text.length} characters`
      const limit = len ? `${len.max} ${len.unit} (aim for ${len.target[0]} to ${len.target[1]})` : `${maxChars} characters`
      let fixed = ''
      try {
        const again = await ask(
          `\n\nYOUR PREVIOUS PROMPT WAS ${have.toUpperCase()} LONG; THE LIMIT FOR THIS MODEL IS ${limit}. ` +
          `This was it:\n${text}\n\nShorten it to fit. Keep every word of the user's request, the named ` +
          `characters and their series, the main action and the composition; drop the least important ` +
          `detail first. Put the shortened prompt between <prompt> and </prompt>.`,
          0.3,
        )
        if (again.prompt && !tooLong(again.prompt)) fixed = again.prompt
      } catch { /* cut below */ }
      if (fixed) {
        notes += `${notes ? '\n\n' : ''}[The first prompt was ${have} long, over this model's limit of ${limit}; it was asked to shorten it.]`
        text = fixed
      } else {
        text = fitLength(text, len, maxChars)
        notes += `${notes ? '\n\n' : ''}[The prompt was ${have} long, over this model's limit of ${limit}, and could not be shortened by the model; it was cut at the last whole ${len?.unit === 'tags' ? 'tag' : 'sentence'} that fits.]`
      }
    }
    // A model that refuses, or answers the question instead of rewriting it,
    // usually comes back SHORTER than the request. Keeping the user's own words
    // is strictly better than rendering an apology.
    if (text.length < Math.min(12, prompt.length)) {
      return give(false, prompt, 'the rewrite came back too short to be a prompt')
    }
    // THE USER'S SUBJECT SURVIVES OR THE REWRITE IS THROWN AWAY. Asked for
    // "launch from dragon ball", the local model wrote "goku, dragon ball": it
    // did not know the character and substituted the one it did. A rewrite is
    // only ever allowed to add; every significant word the user typed must
    // still be there.
    // A booru-style rewrite that came back as one run of words with no commas
    // is the model ignoring the format ("[count] lunch (dragon ball) dragon
    // ball @toriyama world setting …"); the encoder cannot tell where one
    // tag ends, so the user's own words are safer.
    if (!text.includes(',') && text.split(/\s+/).length > 8 && /\btags?\b/i.test(style.guidance)) {
      return give(false, prompt, 'the rewrite came back as one run of words with no commas, so your own words were kept')
    }
    let lost = settings.rewordFreely ? [] : missingWords(mustKeep, text)
    if (lost.length > 0) {
      // One more go, colder and told what went wrong. On an 8B model the
      // first answer misspells a surname ("hiyuga") often enough that always
      // falling back would throw away the tag form that draws the character.
      try {
        const again = await ask(
          `\n\nYOUR PREVIOUS ANSWER DROPPED THE WORD(S) "${lost.join('", "')}" FROM THE REQUEST. Every ` +
          `word of the request must appear in the prompt, spelled exactly as the user spelled it or as ` +
          `Danbooru spells that name. Put the corrected prompt between <prompt> and </prompt>.`,
          0.3,
        )
        if (again.prompt && !tooLong(again.prompt) && missingWords(mustKeep, again.prompt).length === 0) {
          text = again.prompt
          if (again.notes) notes = again.notes
          lost = []
        }
      } catch { /* the fallback below */ }
    }
    if (lost.length > 0) {
      return give(false, prompt, `the rewrite dropped "${lost.join('", "')}" from your request twice, so your own words were kept`)
    }
    // And it may not invent what the user did not say: a hair or eye colour
    // ("red hair" for a black-haired character), or an artist tag — the
    // dashboard adds the series' creator from a table, and a made-up @ tag
    // would block the right one.
    const cleaned = stripInvented(prompt, text, style.prose)
    return give(cleaned !== prompt, cleaned, '')
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.warn('[image-prompt] error:', msg)
    return give(false, prompt, describeCallError(err, model, url, timeoutMs))
  } finally {
    clearTimeout(timer)
  }
}

/**
 * The pre-improver: put the request into the brief format the model tests use
 * (DEFAULT_PRE_TEMPLATE) before the improver specialises it. Same contract as
 * improvePrompt — never throws, never returns nothing, and on any failure
 * hands back the user's own words so the improver runs exactly as before.
 * One call, no thinking budget of its own: the improver after it is the step
 * that takes as long as it takes.
 */
export async function preparePrompt(prompt: string): Promise<Improvement> {
  const started = Date.now()
  const settings = readPrompter()
  const model = settings.preModel || settings.model || ENV_MODEL || OLLAMA_MODEL
  let notes = ''
  const turns: AiTurn[] = []
  const give = (changed: boolean, text: string, why: string): Improvement => ({
    prompt: text, original: prompt, changed, model, ms: Date.now() - started, why, notes,
    ...(turns.length ? { conversation: { purpose: 'Putting your request into the brief format first', model, turns } } : {}),
  })
  // The same deadline as the improver: on a box whose card is full the
  // model answers from system RAM, and a first brief took 167 s that way.
  const timeoutMs = settings.thinkLong ? THINK_LONG_TIMEOUT_MS : TIMEOUT_MS * 2
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  let url = imageModelUrl()
  try {
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (OLLAMA_API_KEY) headers['authorization'] = `Bearer ${OLLAMA_API_KEY}`
    const user = preUserMessage(prompt)
    const ask = async (extra: string): Promise<{ prompt: string; notes: string }> => {
      url = (await ollamaUrlSettled('image')).replace(/\/$/, '')
      const system = settings.preTemplate + extra
      if (extra) turns.push(turn('system', extra.trim(), { note: 'Second try: the same instructions as above, with this added' }))
      else turns.push(turn('system', system))
      turns.push(turn('user', user))
      const res = await fetch(`${url}/api/chat`, {
        method: 'POST', headers, signal: ctrl.signal,
        body: JSON.stringify({
          model, stream: false, think: false, keep_alive: 0,
          messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
          options: { num_ctx: 8192, temperature: extra ? 0.3 : 0.5, num_predict: 1500 },
        }),
      })
      noteUse('prepare', { model, backup: false, ok: res.ok, where: placeOf(url, boxNameFor) })
      if (!res.ok) {
        const body = await res.text().catch(() => '')
        turns.push(turn('assistant', `(no answer: HTTP ${res.status}${body ? ` — ${body.slice(0, 300)}` : ''})`))
        throw new Error(`${model} answered HTTP ${res.status}`)
      }
      const json = (await res.json()) as { message?: { content?: string }; response?: string }
      const raw = json.message?.content ?? json.response ?? ''
      turns.push(turn('assistant', raw))
      return splitAnswer(raw)
    }
    let first: { prompt: string; notes: string }
    try { first = await ask('') } catch (err) {
      const msg = err instanceof Error && err.message.startsWith(`${model} answered HTTP`) ? err.message : describeCallError(err, model, url, timeoutMs)
      return give(false, prompt, msg)
    }
    let text = first.prompt
    notes = first.notes
    if (!text) return give(false, prompt, `${model} returned an empty brief`)
    if (looksLikeRefusal(text)) return give(false, prompt, `${model} refused to write a brief for this request`)
    if (text.length < Math.min(12, prompt.length)) return give(false, prompt, 'the brief came back too short')
    if (text.length > 2400) text = fitLength(text, { unit: 'words', target: [60, 140], max: 300 }, 2400)
    let lost = settings.rewordFreely ? [] : missingWords(prompt, text)
    if (lost.length) {
      try {
        const again = await ask(
          `\n\nYOUR PREVIOUS BRIEF DROPPED THE WORD(S) "${lost.join('", "')}" FROM THE REQUEST. This was it:\n${text}\n\n` +
          'Every word of the request must appear in the brief, spelled as the user spelled it. ' +
          'Put the corrected brief between <prompt> and </prompt>.',
        )
        if (again.prompt && missingWords(prompt, again.prompt).length === 0) {
          text = again.prompt
          if (again.notes) notes = again.notes
          lost = []
        }
      } catch { /* fallback below */ }
    }
    if (lost.length) return give(false, prompt, `the brief dropped "${lost.join('", "')}" twice, so your own words went to the improver`)
    return give(text !== prompt, text, '')
  } catch (err) {
    return give(false, prompt, describeCallError(err, model, url, timeoutMs))
  } finally {
    clearTimeout(timer)
  }
}

const KEEP_STOPWORDS = new Set([
  'from', 'with', 'and', 'the', 'this', 'that', 'into', 'onto', 'over', 'under', 'near', 'her', 'his',
  'their', 'them', 'they', 'she', 'him', 'who', 'while', 'when', 'where', 'some', 'very', 'like', 'just',
  'please', 'draw', 'make', 'picture', 'image', 'photo', 'render', 'wearing', 'holding', 'sitting',
  'standing', 'looking', 'background', 'style', 'anime', 'original', 'character', 'series', 'version',
  // Intensifiers and hedges: they shade a request but name nothing in it, and
  // a rewrite that says "completely" for "fully" lost nothing worth a fallback.
  'fully', 'really', 'quite', 'totally', 'completely', 'extremely', 'super', 'pretty', 'rather', 'somewhat',
  'slightly', 'highly', 'much', 'more', 'most', 'also', 'even', 'still', 'only', 'then', 'than', 'there',
  'here', 'about', 'around', 'each', 'other', 'both', 'being', 'have', 'having', 'doing', 'going', 'should',
  'would', 'could', 'want', 'need', 'something', 'someone', 'thing', 'things', 'kind', 'sort', 'make',
  'made', 'look', 'looks', 'show', 'showing', 'shows', 'together', 'against', 'behind', 'between',
])

/**
 * Adverbs and -ful adjectives ("beautifully", "colourful"). They shade the
 * subject rather than name it, and the model's synonym keeps the request; a
 * name or a noun still has to survive. Seven letters or more and not -ily, so
 * short names like Emily, Kelly or Holly are never waved through.
 */
const SOFT_ENDINGS = /^(?=.{7,}$).*(?:[^i]ly|ful)$/

/**
 * The significant words of the request that the rewrite no longer contains.
 * Four letters or more, not a filler word, matched loosely (a plural, a
 * possessive, a hyphen) so "hancock's" still counts as "hancock".
 */
export function missingWords(original: string, rewrite: string): string[] {
  // Long vowels folded on both sides, so the Danbooru romanisation the model
  // is asked for ("hyuuga", "joutarou") still counts as the name the user
  // typed ("hyuga", "jotaro").
  const fold = (s: string) => s.replace(/ou/g, 'o').replace(/([aeiou])\1/g, '$1')
  const norm = (s: string) => fold(
    s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/['’]s/g, '').replace(/[^a-z0-9\s-]/g, ' '),
  )
  const have = norm(rewrite)
  const words = [...new Set(norm(original).split(/[\s-]+/).filter(w =>
    w.length >= 4 && !KEEP_STOPWORDS.has(w) && !/^\d+$/.test(w) && !SOFT_ENDINGS.test(w)))]
  // Matched on the stem as well, so "fighting" survives as "fight" or
  // "fights" and "dueling" as "duel".
  const stem = (w: string) => w.replace(/(ing|ed|es|s)$/, '')
  return words.filter(w => !have.includes(w) && !have.includes(stem(w)))
}

/** Hair and eye colours, and artist tags, that the user never asked for. */
/** An @artist tag as the model writes it: the @ and up to four name words. */
const ARTIST_TAG = /@[a-z0-9_.'-]+(?: [a-z0-9_.'-]+){0,3}/gi

export function stripInvented(original: string, rewrite: string, prose = false): string {
  const o = original.toLowerCase()
  const saidLook = /\b(hair|eyes?|blonde?|brunette|redhead)\b/.test(o)
  const ownArtists = new Set((original.match(ARTIST_TAG) ?? []).map(a => a.trim().toLowerCase()))
  let text = rewrite
    // "[count]" — the guide's order line copied back as a literal.
    .replace(/\[[a-z /]+\]/gi, ' ')
    // An artist the user did not type, wherever it sits in the text.
    .replace(ARTIST_TAG, a => (ownArtists.has(a.trim().toLowerCase()) ? a : ' '))
  if (prose) return stripInventedProse(text, saidLook)
  const tags = text.split(',').map(t => t.trim().replace(/\s{2,}/g, ' ')).filter(Boolean)
  const seen = new Set<string>()
  const kept = tags.filter(t => {
    const l = t.toLowerCase().replace(/[.!]+$/, '')
    if (!saidLook && /\b(hair|eyes?)\b/.test(l) && !/\bwet hair\b|\bhair ornament\b|\bhairband\b|\bhair ribbon\b/.test(l)) return false
    // "by masashi kishimoto" is not a tag, and a dangling "by" is the model
    // reaching for one; the creator arrives as an @ tag from the dashboard.
    if (/^by(\s|$)/.test(l)) return false
    // A weighted tag the user did not write — "(haruno sakura:1.4)" copied
    // from the guide's own syntax, on a character nobody asked for.
    if (/:\s*\d+(\.\d+)?\)?$/.test(l) && !o.includes(l.replace(/[():]|\d+(\.\d+)?/g, '').trim())) return false
    // The same tag twice ("boa hancock, one piece, …, boa hancock, one piece") is
    // the model padding, and a repeated tag is a doubled weight.
    if (seen.has(l)) return false
    seen.add(l)
    return true
  })
  return kept.join(', ').replace(/\s+,/g, ',').trim()
}

/**
 * The prose half of stripInvented(). A sentence is the unit: one that is
 * ABOUT hair or eye colour (a guessed colour beats the character's name and
 * draws a stranger) is dropped, but never the opening sentence, which carries
 * the medium, the character and the series, and never one that also does
 * something else (an action, a place) — there only the colour words go.
 * Commas are left alone: in a sentence they are punctuation, not separators.
 */
function stripInventedProse(text: string, saidLook: boolean): string {
  const sentences = text.split(/(?<=[.!?])\s+/).map(s => s.trim()).filter(Boolean)
  if (saidLook) return sentences.join(' ')
  const LOOK = /\b(hair|eyes?)\b/i
  const COLOUR = /\b(?:(?:light|dark|bright|pale|deep|vivid|soft|pastel|jet|platinum|strawberry|dirty)[\s-])?(?:pink|red|crimson|scarlet|orange|blonde?|golden|yellow|green|emerald|teal|cyan|turquoise|blue|azure|navy|indigo|violet|purple|lavender|magenta|brown|chestnut|auburn|hazel|amber|black|raven|grey|gray|silver|white|platinum)(?:[\s-]coloured|[\s-]colored)?\b/gi
  const kept: string[] = []
  sentences.forEach((sen, i) => {
    if (!LOOK.test(sen)) { kept.push(sen); return }
    // Mostly about the look: the hair or eye words plus colours and styling.
    const words = sen.split(/\s+/).length
    const aboutLook = (sen.match(/\b(hair|eyes?|ponytail|bangs|fringe|twintails|bun|braids?|colou?red|styled|framing|has|her|his|their|and|with|in|a|the|short|long|shoulder-length|spiky|straight|wavy)\b/gi) ?? []).length +
      (sen.match(COLOUR) ?? []).length
    if (i > 0 && aboutLook / words > 0.55) return
    // Keep the sentence, take only the colour off the hair and eyes.
    kept.push(sen.replace(new RegExp(`${COLOUR.source}(?=[\\s-]+(?:[a-z-]+\\s+){0,2}(?:hair|eyes?)\\b)`, 'gi'), '').replace(/\s{2,}/g, ' ').replace(/\s+([,.])/g, '$1'))
  })
  return kept.join(' ').trim()
}

/** The model composeRedrawPrompt() will use. */
export function visionModel(): string {
  return chosenModel('vision') || modelFor('vision', ollamaVisionModel())
}

/** The model that writes an animation's motion: its own pick in Settings → Prompts, else the picture reader. */
export function animateModel(): string {
  return chosenModel('animate') || visionModel()
}

/** The model that plans an edit ("Plan it for me"): its own pick, else the picture reader. */
export function plannerModel(): string {
  return chosenModel('planner') || visionModel()
}

/** The Ollama model that looks at pictures: what visionModel() is when llama-server is not in use, and its fallback when it is. */
export function ollamaVisionModel(): string {
  return ENV_VISION_MODEL || prompterModel()
}

/**
 * The model that rewrites a failed edit instruction. Its own setting because
 * it is the only LLM in the editing path and worth being able to change
 * without moving the redraw composer with it; falls back to the vision model,
 * since it is shown a picture and must be able to see.
 */
export function editModel(): string {
  return readPrompter().editModel || visionModel()
}

/**
 * The user turn that rides beside the picture. Exported so the settings screen
 * can show the whole conversation rather than just the system half — a
 * template is judged against what follows it.
 */
export function visionUserMessage(change: string): string {
  return `Change wanted: ${change}`
}

/**
 * Write the full prompt for an img2img redraw by LOOKING at the source picture.
 *
 * Plain img2img has a contract that nobody standing at a kiosk knows about: the
 * prompt has to describe the WHOLE picture that should come out, not the
 * change. The sampler is handed the source's layout as a noised latent and the
 * prompt as the only description of what that layout depicts — so "make it
 * night" over a picture of a fox produces a picture of "make it night", with a
 * fox-shaped composition. And for a picture the user uploaded there is no
 * description at all: its "prompt" is the filename.
 *
 * So this call does the thing the user is being asked to do by hand: it is
 * given the picture and the change, and it returns a description of the
 * picture WITH the change, written in the register the target model wants
 * (booru tags for NoobAI, a T5 paragraph for FLUX) — the same `{{guidance}}`
 * the improver substitutes, because it is the same fact about the same model.
 *
 * Same contract as improvePrompt(): a fresh two-message conversation every
 * time, no tools, never throws, never fails the render. A dead vision model
 * costs a better prompt, not the picture.
 */
export async function composeRedrawPrompt(
  image: Buffer, change: string, style: StyleFacts,
): Promise<Improvement> {
  const started = Date.now()
  let model = visionModel()
  let used: Answered | undefined
  // The user's own template (Settings → Drawing), read per call for the same
  // reason the improver's is: an edit has to reach the NEXT redraw.
  const system = buildSystemPrompt(readPrompter().visionTemplate, style) + lengthRule(style.length)
  const turns: AiTurn[] = [turn('system', system), turn('user', visionUserMessage(change), { picture: true })]
  const give = (changed: boolean, text: string, why: string): Improvement => ({
    prompt: text, original: change, changed, model, ms: Date.now() - started, why,
    conversation: { ...backupOf(used), purpose: 'Looking at the picture and writing the whole prompt with your change', model, turns },
  })
  const maxChars = style.maxChars ?? MAX_PROMPT_CHARS

  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), llmTimeoutMs('vision', TIMEOUT_MS))
  let url = imageModelUrl()
  try {
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (OLLAMA_API_KEY) headers['authorization'] = `Bearer ${OLLAMA_API_KEY}`

    url = (await ollamaUrlSettled('image')).replace(/\/$/, '')
    const res = await llmChat('vision', url, {
      method: 'POST',
      headers,
      signal: ctrl.signal,
      body: JSON.stringify({
        model,
        stream: false,
        think: false,
        messages: [
          { role: 'system', content: system },
          // Ollama's multimodal shape: base64 images ride beside the text.
          { role: 'user', content: visionUserMessage(change), images: [image.toString('base64')] },
        ],
        // Cooler than the improver's 0.7: this is description, not invention,
        // and the whole point is fidelity to what is in the picture.
        // A picture rides in this one, so the window has to hold it too.
        // Unloaded the moment it answers: this model shares the card with ComfyUI,
        // and a render that starts while 5 GB of language model is still resident
        // runs in paged mode — a 53 s edit took 6 minutes that way.
        keep_alive: 0,
        // Uncapped for Anima, as in improvePrompt().
        options: { num_ctx: 8192, temperature: 0.4, num_predict: Number.isFinite(maxChars) ? (style.length ? 1200 : 500) : -1 },
      }),
    }, ollamaVisionModel())
    used = answeredBy(res)
    if (used) model = used.model

    if (!res.ok) {
      const body = await res.text().catch(() => '')
      console.warn(`[image-prompt] vision ${res.status}: ${body.slice(0, 200)}`)
      turns.push(turn('assistant', `(no answer: HTTP ${res.status}${body ? ` — ${body.slice(0, 300)}` : ''})`))
      return give(false, change, `${model} answered HTTP ${res.status}${body ? `: ${body.slice(0, 120)}` : ''}`)
    }
    const json = (await res.json()) as { message?: { content?: string }; response?: string }
    const raw = json.message?.content ?? json.response ?? ''
    turns.push(turn('assistant', raw))
    let text = unwrap(raw)
    if (!text) return give(false, change, `${model} returned an empty answer`)
    if (looksLikeRefusal(text)) return give(false, change, `${model} refused to describe this picture`)
    // Cut to fit rather than thrown away, as in improvePrompt().
    if (text.length > maxChars || (style.length && countUnits(text, style.length.unit) > style.length.max)) {
      text = fitLength(text, style.length, maxChars)
    }
    // A description of a whole picture is never shorter than the change asked
    // for. One that is has refused, or answered a question nobody asked.
    if (text.length < Math.min(24, change.length)) {
      return give(false, change, 'the description came back too short to be a prompt')
    }
    return give(text !== change, text, '')
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.warn('[image-prompt] vision error:', msg)
    return give(false, change, describeCallError(err, model, url, llmTimeoutMs('vision', TIMEOUT_MS)))
  } finally {
    clearTimeout(timer)
  }
}

/**
 * The instruction an editor (FLUX Kontext) will act on, written by a model
 * that can SEE the picture, after the user's own words changed nothing.
 *
 * Kontext reads an instruction, and it is literal: "put a bikini on woman"
 * works when there is a woman it can find and a garment it can swap, and
 * comes back untouched when the subject is not named the way it appears, the
 * change is vague ("make it better"), or the sentence lists what to keep.
 * This asks the vision model to look at the picture and write the same
 * change as Kontext wants it — the subject named as it appears, the change
 * concrete, one short clause on what is at risk — and it never throws: a
 * failure hands the user's words back with the reason.
 */
export async function composeKontextInstruction(
  image: Buffer, request: string, style: StyleFacts,
): Promise<Improvement> {
  const started = Date.now()
  let model = editModel()
  let used: Answered | undefined
  const system = buildSystemPrompt(readPrompter().editTemplate, style)
  const turns: AiTurn[] = [turn('system', system), turn('user', editUserMessage(request), { picture: true })]
  const give = (changed: boolean, text: string, why: string): Improvement => ({
    prompt: text, original: request, changed, model, ms: Date.now() - started, why,
    conversation: { ...backupOf(used), purpose: 'Rewriting an edit that changed nothing', model, turns },
  })
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), llmTimeoutMs('vision', TIMEOUT_MS))
  try {
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (OLLAMA_API_KEY) headers['authorization'] = `Bearer ${OLLAMA_API_KEY}`
    const res = await llmChat('vision', (await ollamaUrlSettled('image')).replace(/\/$/, ''), {
      method: 'POST',
      headers,
      signal: ctrl.signal,
      body: JSON.stringify({
        model,
        stream: false,
        think: false,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: editUserMessage(request), images: [image.toString('base64')] },
        ],
        // Unloaded the moment it answers: this model shares the card with
        // ComfyUI, and the render it is about to trigger needs the VRAM.
        keep_alive: 0,
        // No cap on the answer and no length check below: an instruction is
        // used however long it comes back. TIMEOUT_MS still ends a model that
        // never stops.
        options: { num_ctx: 8192, temperature: 0.3, num_predict: -1 },
      }),
    }, ollamaVisionModel(), 'edit')
    used = answeredBy(res)
    if (used) model = used.model
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      turns.push(turn('assistant', `(no answer: HTTP ${res.status}${body ? ` — ${body.slice(0, 300)}` : ''})`))
      return give(false, request, `the ${model} model answered ${res.status}: ${body.slice(0, 80)}`)
    }
    const json = (await res.json()) as { message?: { content?: string }; response?: string }
    const raw = json.message?.content ?? json.response ?? ''
    turns.push(turn('assistant', raw))
    const text = unwrap(raw).replace(/\s+/g, ' ').trim()
    if (!text) return give(false, request, `${model} returned nothing`)
    if (text.toLowerCase() === request.toLowerCase()) return give(false, request, `${model} gave the same words back`)
    return give(true, text, '')
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return give(false, request, `${model} could not be reached (${msg.slice(0, 80)})`)
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Animate's improver: the vision model is shown the clip's first frame and the
 * motion typed, and writes the motion the way the animator follows best (see
 * DEFAULT_ANIMATE_TEMPLATE). Same contract as the other rewriters: a fresh
 * conversation, never throws, and any failure hands back the user's words with
 * the reason, so a dead model costs a better prompt and never the clip. It
 * thinks in notes first and answers between <prompt> tags, like the improver.
 */
export async function composeAnimatePrompt(image: Buffer | null, motion: string, style: StyleFacts): Promise<Improvement> {
  const started = Date.now()
  let model = animateModel()
  let used: Answered | undefined
  // From text alone (Draw's Video mode) there is no first frame: the user's
  // instructions stay as they are and one step is appended after them.
  const system = buildSystemPrompt(readPrompter().animateTemplate, style) + (image ? '' : NO_FIRST_FRAME) + ANSWER_FORMAT_MOTION
  const user = image ? animateUserMessage(motion) : `Video the user asked for: ${motion}`
  const turns: AiTurn[] = [turn('system', system), turn('user', user, image ? { picture: true } : undefined)]
  const give = (changed: boolean, text: string, why: string, notes = ''): Improvement => ({
    prompt: text, original: motion, changed, model, ms: Date.now() - started, why, notes,
    conversation: { ...backupOf(used), purpose: 'Looking at the first frame and writing the motion', model, turns },
  })
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), llmTimeoutMs('vision', TIMEOUT_MS))
  let url = imageModelUrl()
  try {
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (OLLAMA_API_KEY) headers['authorization'] = `Bearer ${OLLAMA_API_KEY}`
    url = (await ollamaUrlSettled('image')).replace(/\/$/, '')
    const res = await llmChat('vision', url, {
      method: 'POST',
      headers,
      signal: ctrl.signal,
      body: JSON.stringify({
        model,
        stream: false,
        think: false,
        messages: [
          { role: 'system', content: system },
          image ? { role: 'user', content: user, images: [image.toString('base64')] } : { role: 'user', content: user },
        ],
        // Unloaded at once: the animator needs the whole card and most of the RAM.
        keep_alive: 0,
        options: { num_ctx: 8192, temperature: 0.4, num_predict: 900 },
      }),
    }, ollamaVisionModel(), 'animate')
    used = answeredBy(res)
    if (used) model = used.model
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      turns.push(turn('assistant', `(no answer: HTTP ${res.status}${body ? ` — ${body.slice(0, 300)}` : ''})`))
      return give(false, motion, `${model} answered HTTP ${res.status}${body ? `: ${body.slice(0, 120)}` : ''}`)
    }
    const json = (await res.json()) as { message?: { content?: string }; response?: string }
    const raw = json.message?.content ?? json.response ?? ''
    turns.push(turn('assistant', raw))
    const { prompt, notes } = splitAnswer(raw)
    const text = unwrap(prompt).replace(/\s+/g, ' ').trim()
    if (!text) return give(false, motion, `${model} returned an empty answer`)
    if (looksLikeRefusal(text)) return give(false, motion, `${model} refused to write this motion`)
    // A whole scene from text alone needs room for who, where and the sound.
    const cap = image ? 600 : 1500
    if (text.length > cap) return give(false, motion, `the motion came back ${text.length} characters long`)
    if (text.length < 12) return give(false, motion, 'the motion came back too short to be a prompt')
    return give(text !== motion, text, '', notes)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.warn('[image-prompt] animate error:', msg)
    return give(false, motion, describeCallError(err, model, url, llmTimeoutMs('vision', TIMEOUT_MS)))
  } finally {
    clearTimeout(timer)
  }
}

/** Appended after the user's Animate instructions when there is no picture: a clip from text alone. */
const NO_FIRST_FRAME = `

THERE IS NO FIRST FRAME THIS TIME. The video is made from your words alone, so the prompt must also say what is in the shot: who or what (for a named character: the full name and the series, their look only when you are certain), what they wear, the setting, the light and the art style (for anime: 2D anime, clean cel shading). Keep it to one shot and one clear action, step by step, then the camera, then the sound. Follow the video model's own format given above.`

/** Animate's answer format: a few notes, then the motion between tags. */
const ANSWER_FORMAT_MOTION = `

HOW TO ANSWER:
1. First, a few short notes: how much of the body is in frame, what the user asked for, and whether it is something this model does well or needs turning into the closest thing that works.
2. Then the finished motion prompt between <prompt> and </prompt>. Only the text between those tags is sent to the video model.`

/** A rectangle in fractions of the picture, 0-1, from the top-left. */
export interface Box { left: number; top: number; right: number; bottom: number }

/**
 * Where a thing is, as a box, by LOOKING — the vision model rather than the
 * segmenter. The segmenter (GroundingDINO + SAM) traces concrete objects to
 * their outline and is the right tool for "the hat"; it cannot locate an
 * AREA ("her torso and arms") or, on drawn pictures, a whole person — asked
 * for "the woman" on an anime still it returned the hair plus wallpaper
 * speckle. A vision model can name that area to within a rectangle, which
 * is exactly enough for "repaint this region": the inpainting model decides
 * what goes inside, and the feathered paste-back hides the rectangle's edge.
 *
 * Asked with NAMED keys in thousandths, because a bare [a,b,c,d] is ambiguous
 * between models — Gemma answers [top, left, bottom, right] where others
 * answer x-first — and named keys were confirmed to be honoured. Never
 * throws; null means "could not locate", and the caller says so.
 */
export async function locateBox(image: Buffer, what: string): Promise<Box | null> {
  let model = visionModel()
  let used: Answered | undefined
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), llmTimeoutMs('vision', TIMEOUT_MS))
  try {
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (OLLAMA_API_KEY) headers['authorization'] = `Bearer ${OLLAMA_API_KEY}`
    const res = await llmChat('vision', (await ollamaUrlSettled('image')).replace(/\/$/, ''), {
      method: 'POST', headers, signal: ctrl.signal,
      body: JSON.stringify({
        model, stream: false, think: false, format: 'json',
        messages: [
          {
            role: 'system',
            content:
              'You locate things in a picture. Answer ONLY JSON with these keys: ' +
              '{"found":true|false,"left":0-1000,"top":0-1000,"right":0-1000,"bottom":0-1000} where left/right ' +
              'are horizontal positions as thousandths of the image WIDTH from the left edge, and top/bottom are ' +
              'vertical positions as thousandths of the image HEIGHT from the top edge, tightly around the thing. ' +
              'If the thing is not in the picture, answer {"found":false}.',
          },
          { role: 'user', content: `Locate: ${what}`, images: [image.toString('base64')] },
        ],
        // locateBox is shown a picture too — same window as the others.
        options: { num_ctx: 8192, temperature: 0, num_predict: 120 },
      }),
    }, ollamaVisionModel())
    used = answeredBy(res)
    if (used) model = used.model
    if (!res.ok) { console.warn(`[image-prompt] locate ${res.status}`); return null }
    const json = (await res.json()) as { message?: { content?: string }; response?: string }
    const text = unwrap(json.message?.content ?? json.response ?? '')
    const start = text.indexOf('{'), end = text.lastIndexOf('}')
    if (start < 0 || end <= start) return null
    const j = JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>
    if (j['found'] === false) return null
    const n = (k: string) => {
      const v = Number(j[k])
      if (!Number.isFinite(v)) return NaN
      return v > 1 ? v / 1000 : v
    }
    const box = { left: n('left'), top: n('top'), right: n('right'), bottom: n('bottom') }
    if ([box.left, box.top, box.right, box.bottom].some(v => !Number.isFinite(v) || v < 0 || v > 1)) return null
    if (box.right - box.left < 0.02 || box.bottom - box.top < 0.02) return null
    console.log(`[image-prompt] "${what}" → box l${(box.left * 100).toFixed(0)} t${(box.top * 100).toFixed(0)} r${(box.right * 100).toFixed(0)} b${(box.bottom * 100).toFixed(0)}% (${model})`)
    return box
  } catch (err) {
    console.warn(`[image-prompt] locate failed: ${err instanceof Error ? err.message : String(err)}`)
    return null
  } finally {
    clearTimeout(timer)
  }
}

/**
 * How many people a picture prompt asks for: the Danbooru count tags (2girls,
 * 1boy, 1girl…) and the brief's own "Two people:" opening. 0 when it names
 * nobody, 1 for a solo picture. Only the numbers matter here: a group picture
 * is drawn wide, and with the regional switch on each person gets a prompt of
 * their own (splitPeople()).
 */
export function peopleIn(prompt: string): number {
  const text = prompt.toLowerCase()
  let n = 0
  for (const m of text.matchAll(/\b(\d)\s*(girls|boys|others)\b/g)) n += Number(m[1])
  n += (text.match(/\b1\s*(girl|boy|other)\b/g) ?? []).length
  if (/\bmultiple (girls|boys|others)\b/.test(text)) n = Math.max(n, 2)
  if (n >= 2) return n
  const WORDS: Record<string, number> = { two: 2, three: 3, four: 4, five: 5 }
  const w = text.match(/\b(two|three|four|five)\s+(people|characters|persons|girls|boys|women|men)\b/)
  if (w) return WORDS[w[1]!]!
  return n
}

export const REGION_MAX_PEOPLE = 4

/**
 * One prompt per person, left to right, for regional prompting: the base
 * prompt still describes the whole scene, and each of these is laid over that
 * person's part of the picture so the model draws their own look there rather
 * than a mix of both. Copied out of the prompt by the improver's model, never
 * invented: the tags and sentences that belong to that person and nobody
 * else. Never fails the render: null means draw without regions.
 */
export async function splitPeople(prompt: string, people: number): Promise<{ regions: string[] | null; why: string; ms: number; conversation?: AiExchange }> {
  const started = Date.now()
  const settings = readPrompter()
  const model = settings.model || ENV_MODEL || OLLAMA_MODEL
  const system =
    `You split a picture prompt that shows ${people} people into one short prompt per person, ordered from the LEFT of the picture to the RIGHT. ` +
    'For each person copy, word for word, only what belongs to that person: their character tag and series tag (or their full name and series), ' +
    'the artist tag of their series if there is one, and the sentence or sentences about their look, clothes, expression and action. ' +
    'Add nothing that is not in the prompt. Leave out every other person, count tags such as 2girls or 1boy, and the word solo. ' +
    'If the prompt does not say who is on the left, keep the order in which they are named. ' +
    `Answer ONLY JSON: {"people":["prompt for the left person", ...]} with exactly ${people} entries.`
  const turns: AiTurn[] = [turn('system', system), turn('user', prompt)]
  const give = (regions: string[] | null, why: string) => ({
    regions, why, ms: Date.now() - started,
    conversation: { purpose: 'Giving each person their own part of the picture', model, turns },
  })
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), settings.thinkLong ? THINK_LONG_TIMEOUT_MS : TIMEOUT_MS * 2)
  let url = imageModelUrl()
  try {
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (OLLAMA_API_KEY) headers['authorization'] = `Bearer ${OLLAMA_API_KEY}`
    url = (await ollamaUrlSettled('image')).replace(/\/$/, '')
    const res = await fetch(`${url}/api/chat`, {
      method: 'POST', headers, signal: ctrl.signal,
      body: JSON.stringify({
        model, stream: false, think: false, keep_alive: 0, format: 'json',
        messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }],
        options: { num_ctx: 8192, temperature: 0, num_predict: 1200 },
      }),
    })
    noteUse('improver', { model, backup: false, ok: res.ok, where: placeOf(url, boxNameFor) })
    if (!res.ok) { turns.push(turn('assistant', `(no answer: HTTP ${res.status})`)); return give(null, `${model} answered HTTP ${res.status}`) }
    const json = (await res.json()) as { message?: { content?: string }; response?: string }
    const raw = json.message?.content ?? json.response ?? ''
    turns.push(turn('assistant', raw))
    const text = unwrap(raw)
    const start = text.indexOf('{'), end = text.lastIndexOf('}')
    if (start < 0 || end <= start) return give(null, 'the answer was not JSON')
    const list = (JSON.parse(text.slice(start, end + 1)) as { people?: unknown }).people
    if (!Array.isArray(list)) return give(null, 'the answer had no list of people')
    const regions = list
      .map(x => typeof x === 'string' ? x.replace(/\b(\d\s*(girls?|boys?|others?)|solo)\b\s*,?\s*/gi, '').replace(/\s+/g, ' ').trim().slice(0, 600) : '')
      .filter(Boolean)
    if (regions.length !== people) return give(null, `it gave ${regions.length} people where the prompt has ${people}`)
    return give(regions, '')
  } catch (err) {
    return give(null, describeCallError(err, model, url))
  } finally {
    clearTimeout(timer)
  }
}
