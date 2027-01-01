// The tap interface for ComfyUI: describe a picture, pick a shape, draw it,
// and browse what's already been drawn.
//
// This is the counterpart to `generate_image`, and deliberately the SAME job
// engine underneath — a picture the assistant was asked for and one typed here
// land in the same store and the same grid, and either one's progress arrives
// on the same SSE event. Nothing here knows about the conversation; it just
// POSTs the request the assistant would have.
//
// Tapping a thumbnail opens the existing full-screen ImageOverlay rather than a
// second viewer, so a picture looks the same however it was asked for.

import { useEffect, useRef, useState } from 'react'
import {
  Sparkles, Trash2, AlertTriangle, Check, Gauge, X, Clock, Brush,
  Wand2, ImagePlus, Loader2, LayoutGrid, Camera, History, ChevronDown, ChevronRight, Lightbulb,
  Lasso, ListChecks, Columns3, Clapperboard,
} from 'lucide-react'
import { TouchInput } from '../../TouchInput'
import { openImage } from '../../../hooks/useImageOverlay'
import { setGalleryColumns, useGalleryColumns, usePinchColumns } from '../../../hooks/useGalleryColumns'
import { ColumnSlider } from '../../ColumnSlider'
import {
  clearImageSource, clearMaskRequest, redrawImage, setImageMask, setImagePlanId, setImagePrompt,
  useImageMask, useImagePlanId, useImagePrompt, useImageSource, useMaskRequest, onDrawPanelRequest,
} from '../../../hooks/useImagePrompt'
import { cancelPlan, planEdit, runPlan, usePlan } from '../../../hooks/useEditPlan'
import AdvancedPanel from './AdvancedPanel'
import MaskEditor from './MaskEditor'
import CompareView from './CompareView'
import VideoTab from './VideoTab'
import { EditSourceCard, EditStrengthCard } from './EditCards'
import { PlanCard } from './PlanCard'
import { StepHead } from './parts'
import { StylePicker } from './StylePicker'
import { styleName } from './styleName'
import { STRENGTHS, styleUsable } from '../../../hooks/useImages'
import type {
  HoldMode, ImageCapabilities, ImageParams, ImageStyle, InpaintPatchInfo, Orientation, QueuedJob, StoredImage,
  StructureSettings, StyleDefaults,
} from '../../../hooks/useImages'

// How much of the MARKED part to throw away. A different ladder from
// STRENGTHS, because the question is different: outside the mask nothing
// changes whatever this says, so "light" here means "keep the shape of what
// was there and restyle it" and "replace" means exactly that.
const PART_STRENGTHS = [
  { id: 'light',    label: 'Restyle', hint: 'Keeps the shape of what is there and redoes its look.', denoise: 0.6 },
  { id: 'balanced', label: 'Rework',  hint: 'Loosely based on what is there.',                       denoise: 0.85 },
  { id: 'strong',   label: 'Replace', hint: 'Draws something new in its place.',                     denoise: 1 },
]

// The shared numbers (useImages' STRENGTHS, which the voice tool uses too)
// with the sentence this screen says about each.
const STRENGTH_HINTS: Record<string, string> = {
  light:    'Small details change. It stays very close to the original.',
  balanced: 'The layout stays, the look can change.',
  strong:   'Only the rough idea of the original is kept.',
}
const EDIT_STRENGTHS = STRENGTHS.map(s => ({ ...s, hint: STRENGTH_HINTS[s.id] ?? s.hint }))

/** How the source is being changed. `instruct` is an editing style (Kontext) doing it from words;
    `plan` hands the request to a model that splits it into steps and picks the tool for each. */
type EditMode = 'whole' | 'part' | 'instruct' | 'plan'

/** What the field asks for in each mode. */
const COMPOSE: Record<EditMode, { title: string; example: string; hint: string }> = {
  whole:    { title: 'Describe the new picture', example: 'The same cat in a spacesuit, at night, rain on the glass…',
              hint: 'Describe the whole picture, not only the change.' },
  part:     { title: 'What goes in the marked part?', example: 'A red woolly hat…',
              hint: 'Describe only that part. Your words are used exactly as typed.' },
  instruct: { title: 'What should change?', example: 'Put a red hat on the cat…',
              hint: 'Name the thing you mean instead of saying “it”. Everything else stays.' },
  plan:     { title: 'What should change?', example: 'Give him a red leather jacket, make it night and add rain…',
              hint: 'Ask for as many changes as you like, in plain words.' },
}

// Starters, not a menu. A blank box is the hardest thing to hand someone on a
// touchscreen with no keyboard, and these show the SHAPE of a prompt that works
// (subject, setting, lighting, style) better than any placeholder text.
const SUGGESTIONS = [
  'a ginger cat in a spacesuit, floating in a nebula, cinematic lighting, detailed',
  'a lighthouse in a storm, dramatic sky, oil painting',
  'a quiet Tokyo alley at night, neon signs, rain, cinematic',
  'a cosy cabin in snowy pines, warm window light, golden hour',
]

const ORIENTATIONS: { id: Orientation; label: string; box: string }[] = [
  // The preview box mirrors the real aspect ratio, so the choice is legible
  // without reading the pixel numbers.
  { id: 'portrait',  label: 'Portrait',  box: 'w-5 h-7' },
  { id: 'landscape', label: 'Landscape', box: 'w-7 h-5' },
  { id: 'square',    label: 'Square',    box: 'w-6 h-6' },
]

interface Props {
  images:   StoredImage[]
  enabled:  boolean | null
  busy:     boolean
  /** Everything waiting or drawing, in draw order. Empty when the GPU is idle.
      Each row carries its own phase text, which is why the panel no longer
      takes a single `phase`: with a queue there isn't one. */
  queue:    QueuedJob[]
  /** How many may wait at once, from the server. */
  queueMax: number
  /** Why the last attempt to queue something was refused. '' = it wasn't. */
  drawError: string
  onCancel: (id: string) => void
  /** Styles available — checkpoints and whole-workflow styles alike. */
  styles:   ImageStyle[]
  /** What the GPU box can do to part of a picture — decides which edit modes are offered. */
  capabilities: ImageCapabilities
  /** Whether "keep the pose" is on by default (Settings → Drawing). null while unknown. */
  keepPoseDefault: boolean | null
  /** The saved pose-hold settings, which the panel's controls start from. */
  holdDefaults: StructureSettings | null
  /** The one in effect. '' = whatever the workflow specifies. */
  model:    string
  /** Sampling-quality preset: more steps, slower, better. */
  quality:  string
  /** Advanced per-style knobs — megapixels, steps, cfg, turbo LoRA, seed. */
  params:   ImageParams
  /** What the selected style's own graph specifies, under those knobs. */
  defaults: StyleDefaults | null
  loras:    string[]
  autoLora: string
  /** The selected style's inpainting patch, for the Advanced switch. null = none. */
  inpaintPatchInfo: InpaintPatchInfo | null
  onModel:    (model: string) => void
  onQuality:  (quality: string) => void
  onParams:   (patch: Partial<ImageParams>) => void
  onResetParams: () => void
  /** `source`/`denoise` are set only for a redraw; '' / 0 means draw from scratch.
      `mask` (a stored mask id) or `region` (the part in words) narrow it to part of the source. */
  onGenerate: (
    prompt: string, orientation: Orientation, source: string, denoise: number, improve: boolean,
    mask?: string, region?: string, structure?: boolean,
    hold?: { mode?: HoldMode; strength?: number; detail?: 'fine' | 'normal' | 'coarse' },
    promptOption?: string,
  ) => void
  onDelete:   (id: string) => void
  /** Empty the whole gallery — every render and upload. */
  onClear:    () => void
  /**
   * Whether the prompt improver is on by default, from the server's store.
   * null while it is still loading — the switch is hidden until it is known,
   * because a switch that flips itself a second after the panel opens reads as
   * the panel having changed the setting.
   */
  improveDefault: boolean | null
  /** Persist the switch, so it is remembered the next time the panel opens. */
  /**
   * The improver's ways of asking: the original first, then the options made
   * in Settings → Drawing. Chosen here, never created here — making one is a
   * paragraph of instructions, which belongs on the settings screen.
   */
  promptChoices: { id: string; name: string }[]
  /** The one in use. */
  activePrompt: string
  onPromptOption: (id: string) => void
  /** Add a picture from this device to the gallery. Resolves to its id, or null. */
  onUpload: (file: File) => Promise<{ id: string; prompt: string; file: string } | null>
}

/**
 * One row of the queue.
 *
 * The body opens the same full-screen frame the assistant's `generate_image`
 * opens, so a picture can be watched while it draws from either half of the
 * app. The trailing X is a second tap target rather than part of it, the same
 * split the guide's chapter rows use — leaving the queue and dropping an item
 * from it must never be the same guess.
 *
 * Cancelling is offered only for a job that hasn't started. The one on the GPU
 * is usually seconds from existing, and abandoning it would waste the render
 * that is already paid for; what a mis-tap on "Draw it" actually produces is
 * the four behind it, and those are exactly the ones this can drop.
 */
function QueueRow({
  job, position, onOpen, onCancel,
}: {
  job:      QueuedJob
  /** 0 for the one being drawn; 1, 2… for what is waiting behind it. */
  position: number
  onOpen:   () => void
  onCancel: () => void
}) {
  const drawing = position === 0

  return (
    <div className="flex items-center gap-2">
      <button
        type="button"
        onClick={onOpen}
        className={`flex-1 min-w-0 flex items-center gap-3 rounded-xl px-3 py-2.5 text-left
                    border transition active:scale-[0.99] ${
          drawing
            ? 'bg-pink-500/15 border-pink-400/30'
            : 'bg-white/5 border-hairline'
        }`}
      >
        <span className={`w-9 h-9 shrink-0 rounded-lg flex items-center justify-center ${
          drawing ? 'bg-pink-500/25 text-pink-200' : 'bg-white/10 text-white/45'
        }`}>
          {drawing
            ? <Sparkles size={16} className="animate-pulse" />
            : <span className="text-[13px] font-bold tabular-nums">{position}</span>}
        </span>
        <span className="min-w-0 flex flex-col gap-0.5">
          <span className="text-[13px] text-white/80 leading-snug line-clamp-1">
            {job.prompt || 'a picture'}
          </span>
          <span className="text-[13px] text-white/45 tabular-nums">
            {/* The server's short label for the live one — "loading the model"
                is the honest explanation for a 20s first render — and for the
                rest, where they are in the line plus what that costs in
                minutes. `waitMs` is recomputed server-side on every frame,
                because a job's wait changes when the one AHEAD of it moves. */}
            {drawing
              ? (job.phase || 'drawing')
              : `waiting · ${job.width}×${job.height}`}
            {job.etaMs > 0 && drawing && ` · about ${shortMs(job.etaMs)}`}
            {job.waitMs > 0 && !drawing && ` · starts in about ${shortMs(job.waitMs)}`}
          </span>
          {/* The verbose line, for the one on the GPU only. Every row carrying a
              paragraph would turn a queue of eight into a page of prose, and the
              waiting ones have nothing to report beyond their position — which
              the line above already gives them. */}
          {drawing && job.detail !== '' && (
            <span className="text-[13px] text-white/50 leading-snug line-clamp-3">
              {job.detail}
            </span>
          )}
        </span>
      </button>

      {drawing ? (
        // No cancel, and no dead button pretending otherwise.
        <span className="w-11 shrink-0" aria-hidden />
      ) : (
        <button
          type="button"
          onClick={onCancel}
          aria-label={`Remove "${job.prompt}" from the queue`}
          className="w-11 h-11 shrink-0 rounded-xl bg-white/5 border border-hairline
                     flex items-center justify-center text-white/45 active:scale-90 active:bg-red-500/40"
        >
          <X size={16} />
        </button>
      )}
    </div>
  )
}

/** "45s", "1m 20s" — mirrors humanMs() in server/src/image-timing.ts. */
function shortMs(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000))
  if (total < 60) return `${total}s`
  const m = Math.floor(total / 60)
  const s = total % 60
  return s === 0 ? `${m}m` : `${m}m ${s}s`
}

// Mirrors QUALITY_STEPS in server/src/image.ts — only so the Steps control's
// "Auto" can say which number it means. Duplicated for the same reason SIZES is.
// 'best' is per model, so it comes from the style's defaults instead (bestSteps).
const QUALITY_STEP_COUNT: Record<string, number> = { draft: 12, standard: 26, high: 44 }

// Steps are the honest quality lever; the labels say what that costs, because
// on a kiosk "High" with no warning just reads as the thing having got slower.
const QUALITIES: { id: string; label: string; hint: string }[] = [
  { id: 'draft',    label: 'Draft',    hint: 'fastest' },
  { id: 'standard', label: 'Standard', hint: 'balanced' },
  { id: 'high',     label: 'High',     hint: 'slowest' },
  // Each model's own best steps and canvas, from its card. The default.
  { id: 'best',     label: 'Best',     hint: 'this model at its best' },
]

export default function ImageExpanded({
  images, enabled, busy, queue, queueMax, drawError,
  styles, capabilities, keepPoseDefault, holdDefaults, model, quality,
  params, defaults, loras, autoLora, inpaintPatchInfo,
  onModel, onQuality, onParams, onResetParams, onGenerate, onDelete, onClear, onCancel,
  improveDefault, onUpload,
  promptChoices, activePrompt, onPromptOption,
}: Props) {
  // The compose field lives in a module store rather than here, so the
  // full-screen viewer's "Use as prompt" can hand a finished picture's prompt
  // back to it — a portal at the top of the tree cannot reach into this
  // component's useState. It also means the text survives closing the panel,
  // which is what you want on a device where typing a prompt is the most
  // expensive thing in the app.
  const prompt = useImagePrompt()
  const setPrompt = setImagePrompt
  // The picture this render starts from, when the user tapped "Change this" on
  // one. Same store as the prompt, and for the same reason: both are pieces of
  // the request being composed, and both are set from the full-screen viewer.
  const source = useImageSource()
  const [strength, setStrength] = useState('balanced')
  const [partStrength, setPartStrength] = useState('strong')
  // Hold the pose with a ControlNet. On by default: "change the jacket" means
  // the jacket, not where her arm is. Off is for a change that IS the pose.
  // Seeded from the setting once it is known, the pattern the improve switch
  // uses: a toggle that flips itself a second after the panel opens reads as
  // the panel having changed the setting.
  const [keepPoseState, setKeepPoseState] = useState<{ on: boolean; seeded: boolean }>({ on: true, seeded: false })
  if (!keepPoseState.seeded && keepPoseDefault !== null) setKeepPoseState({ on: keepPoseDefault, seeded: true })
  const keepPose = keepPoseState.on
  const setKeepPose = (f: (v: boolean) => boolean) => setKeepPoseState(s => ({ on: f(s.on), seeded: true }))
  // The rest of the hold, per request. Seeded from the saved settings the same
  // way, so the panel opens on what Settings says and every change here is for
  // this picture only.
  const [hold, setHoldState] = useState<{ v: { mode: HoldMode; strength: number; detail: 'fine' | 'normal' | 'coarse' }; seeded: boolean }>(
    { v: { mode: 'lines', strength: 0.6, detail: 'normal' }, seeded: false })
  if (!hold.seeded && holdDefaults) {
    setHoldState({ v: { mode: holdDefaults.mode, strength: holdDefaults.strength, detail: holdDefaults.detail }, seeded: true })
  }
  const setHold = (patch: Partial<{ mode: HoldMode; strength: number; detail: 'fine' | 'normal' | 'coarse' }>) =>
    setHoldState(s => ({ v: { ...s.v, ...patch }, seeded: true }))
  // "Change" and "Reuse prompt" in the viewer fill the fields at the top of this
  // panel, which was usually left scrolled down in the gallery the picture was
  // opened from: the tap then looked as if it had done nothing. Every scroller
  // around the fields goes back to its top, by hand rather than with
  // scrollIntoView, which would also move the app's own overflow-hidden root.
  const composeRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => onDrawPanelRequest(() => {
    for (let el = composeRef.current as HTMLElement | null; el; el = el.parentElement) {
      if (/(auto|scroll)/.test(getComputedStyle(el).overflowY)) el.scrollTop = 0
    }
  }), [])
  // Which part of the source may change, when only part of it should. In the
  // same store as the source, for the same reason: it is a piece of the request.
  const mask = useImageMask()
  const [maskEditor, setMaskEditor] = useState(false)
  // 'whole' or 'part' is the user's pick; an editing style overrides both,
  // since Kontext decides what to keep from the instruction and takes no mask.
  const [pickedMode, setPickedMode] = useState<'whole' | 'part' | 'plan'>('whole')
  // The plan for this source, when one has been asked for. Lives in the prompt
  // store beside the source so it is dropped with it.
  const planId = useImagePlanId()
  const plan = usePlan(planId || null)
  const [planning, setPlanning] = useState(false)
  const [planError, setPlanError] = useState('')
  // The selected style, and whether it EDITS rather than draws. An editor
  // (FLUX Kontext) changes the meaning of nearly everything below: the prompt
  // is an instruction, there is no strength to choose, and with no source
  // there is nothing it can do at all.
  const current = styles.find(st => st.id === model)
  const editStyle = current?.edits === true
  // The one installed editor, for the shortcut chip on the source card. Only
  // offered when it is usable and not already selected — a dead chip on a
  // touchscreen is a tap that looks broken.
  const editor = styles.find(st => st.edits && styleUsable(st))
  // The style to go back to when leaving the editor for "whole" or "part":
  // the one that was selected when the jump was made here, else the first
  // usable non-editing style. Remembered rather than asked, because the style
  // row is a scroller a screen further down. Written only in the handler
  // that jumps, never during render.
  const lastDrawStyle = useRef('')
  // A plan is offered when there is more than one tool for it to choose from.
  const canPlan = (capabilities.inpaint && capabilities.segmentation) || !!editor || editStyle
  const mode: EditMode = pickedMode === 'plan' && canPlan ? 'plan'
    : editStyle ? 'instruct'
    : pickedMode === 'part' && capabilities.inpaint ? 'part' : 'whole'
  // Modes on offer. Only shown as a row when there is a choice: one option is
  // not a decision, and a row of one button is a permanent reminder that the
  // GPU box lacks something.
  const modes: { id: EditMode; label: string; icon: React.ReactNode; hint: string }[] = [
    { id: 'whole', label: 'Whole picture', icon: <Brush size={17} />, hint: 'Repaint all of it' },
    ...(capabilities.inpaint
      ? [{ id: 'part' as EditMode, label: 'Just a part', icon: <Lasso size={17} />, hint: 'Mark it, the rest stays' }]
      : []),
    ...(editor || editStyle
      ? [{ id: 'instruct' as EditMode, label: 'Tell it', icon: <Wand2 size={17} />, hint: 'Say the change in words' }]
      : []),
    ...(canPlan
      ? [{ id: 'plan' as EditMode, label: 'Plan it for me', icon: <ListChecks size={17} />, hint: 'Several changes at once' }]
      : []),
  ]
  const chooseMode = (m: EditMode) => {
    if (m === 'plan') { setPickedMode('plan'); return }
    if (m === 'instruct') {
      if (current && !editStyle) lastDrawStyle.current = current.id
      if (editor) onModel(editor.id)
      return
    }
    if (editStyle) {
      const back = lastDrawStyle.current || styles.find(st => !st.edits && !st.upscales && !st.animates && styleUsable(st))?.id
      if (back) onModel(back)
    }
    setPickedMode(m)
    if (m === 'part' && !mask) setMaskEditor(true)
  }
  // The viewer's "Change part of this": open the editor as the panel comes up.
  // Deferred a tick — setting state in an effect trips the lint rule, and the
  // panel has to have mounted for the editor to portal over it anyway.
  const partRequested = useMaskRequest()
  useEffect(() => {
    if (!partRequested || !source || !capabilities.inpaint) return
    const t = setTimeout(() => {
      clearMaskRequest()
      setPickedMode('part')
      setMaskEditor(true)
    }, 0)
    return () => clearTimeout(t)
  }, [partRequested, source, capabilities.inpaint])
  // "Change this" seeds the field with the original's own prompt, which is the
  // right start for img2img (the edit is then two words) and the wrong one for
  // an editor, where the original's description reads as "repaint all of this".
  // Cleared once per source, and only while it still IS the seed — a
  // half-typed instruction is never thrown away. Derived in the render body
  // rather than an effect, the pattern the improve switch below already uses.
  const [unseeded, setUnseeded] = useState('')
  if (source && editStyle && unseeded !== source.id && prompt === source.prompt) {
    setPrompt('')
    setUnseeded(source.id)
  }
  const [orientation, setOrientation] = useState<Orientation>('portrait')
  // The improve switch. Held locally so a tap is instant, seeded from the
  // server's saved default and re-seeded when that arrives — derived in the
  // render body rather than in an effect, the pattern the ImageOverlay's
  // details toggle already uses to stay clear of react-hooks/set-state-in-effect.
  const [improve, setImprove] = useState({ on: false, seeded: false })
  if (!improve.seeded && improveDefault !== null) {
    setImprove({ on: improveDefault, seeded: true })
  }
  // The hidden file input behind "Use my own picture". A file picker cannot be
  // opened programmatically without a real input, so there is one, off screen.
  const fileRef = useRef<HTMLInputElement | null>(null)
  const [uploading, setUploading] = useState(false)
  // The gallery's file picker and the camera share one handler.
  const cameraRef = useRef<HTMLInputElement>(null)
  const onPicked = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    // Cleared straight away so picking the SAME file twice still fires a
    // change event the second time.
    e.target.value = ''
    if (!file) return
    setUploading(true)
    const added = await onUpload(file)
    setUploading(false)
    if (added) {
      // Straight into the redraw slot: adding your own picture and then having
      // to find it in the grid to tap "Change this" would be two steps for one
      // intention.
      redrawImage({ id: added.id, url: `/api/image/file/${added.file}`, prompt: added.prompt })
      // …but then blank the compose field. redrawImage seeds it from the
      // source PROMPT, which is right for one of our own pictures and wrong
      // here, where that string is just the filename. The card keeps the
      // filename as its caption, which is what makes it identifiable.
      setImagePrompt('')
    }
  }
  // The last few things asked for, newest first, one entry per distinct
  // prompt. Re-typing forty words on the on-screen keyboard is the most
  // expensive thing this app asks of anyone, and the gallery already knows
  // every prompt that ever worked.
  const recentPrompts = (() => {
    const seen = new Set<string>()
    const out: string[] = []
    for (const img of images) {
      if (img.origin === 'upload') continue
      const p = img.prompt.trim()
      if (!p || seen.has(p.toLowerCase())) continue
      seen.add(p.toLowerCase())
      out.push(p)
      if (out.length >= 6) break
    }
    return out
  })()
  // Two-step delete. These take real time and GPU to make, so a stray fingertip
  // on a 7" screen must not be able to destroy one in a single tap.
  const [confirming, setConfirming] = useState<string | null>(null)
  // The gallery's delete buttons live behind "Select": a trash can on every
  // thumbnail was the loudest thing in the grid and the easiest mis-tap on it.
  const [selecting, setSelecting] = useState(false)
  // Draw or Compare, remembered per device like the other panel state.
  const [tab, setTabState] = useState<'draw' | 'video' | 'compare'>(() => {
    try { const t = localStorage.getItem('image.tab'); return t === 'compare' || t === 'video' ? t : 'draw' } catch { return 'draw' }
  })
  const setTab = (t: 'draw' | 'video' | 'compare') => { setTabState(t); try { localStorage.setItem('image.tab', t) } catch { /* fine */ } }
  // Pictures drawn for a comparison live on their board, not in this grid.
  const gallery = images.filter(img => !img.compare)
  // "Clear all" asks twice; the second tap has a few seconds to arrive.
  const [clearing, setClearing] = useState(false)
  // The ideas (recent prompts + starters) fold away, closed by default and
  // remembered per device: open, they push the gallery a screen down from the
  // prompt, and on a kiosk the gallery is what most visits are for.
  const [ideasOpen, setIdeasOpen] = useState<boolean>(() => {
    try { return localStorage.getItem('image.ideasOpen') === '1' } catch { return false }
  })
  const toggleIdeas = () => {
    setIdeasOpen(o => { try { localStorage.setItem('image.ideasOpen', o ? '0' : '1') } catch { /* fine */ } return !o })
  }
  // How many across. Per device, see useGalleryColumns. Two ways to change
  // it: the chips above the grid, and pinching the grid itself — the gesture
  // every photo app uses for exactly this, and the one a finger tries first.
  const columns = useGalleryColumns()
  const pinch = usePinchColumns(columns, setGalleryColumns)

  // Deliberately NOT gated on `busy` any more. Renders are still drawn one at a
  // time, but asking for four pictures is one thought, and making someone stand
  // at the kiosk for ninety seconds between them was the feature that was
  // missing. The only thing that closes the button is a full queue.
  const full = queue.length >= queueMax
  const canDraw = enabled !== false && prompt.trim().length > 0 && !full && !(editStyle && !source)
    && !(mode === 'part' && !mask)
    && !(mode === 'plan' && (planning || (plan !== null && plan.status !== 'done' && plan.status !== 'failed' && plan.status !== 'cancelled')))
  // A distilled style carries its own step count; the draft/standard/high preset
  // does not reach it. Defaults to true so a server that predates the field —
  // Watchtower updates the two halves independently — keeps the row live.
  // The improver never runs for a marked part, an editor or a plan (the server
  // uses those words as they are), so the switch is not offered there.
  const canImprove = !source ? !editStyle : mode === 'whole'
  const qualityApplies = defaults?.qualityApplies !== false

  async function makePlan(minSteps = 0) {
    if (!source || !prompt.trim() || planning) return
    setPlanning(true)
    setPlanError('')
    try {
      const p = await planEdit(source.id, prompt.trim(), false, minSteps)
      setImagePlanId(p.id)
    } catch (err) {
      setPlanError(err instanceof Error ? err.message : 'could not plan that')
    } finally {
      setPlanning(false)
    }
  }
  async function startPlan() {
    if (!plan || plan.status !== 'ready') return
    setPlanError('')
    try {
      await runPlan(plan.id)
      // The frame follows the plan from here — same moment the Draw button
      // opens a frame on a single render.
      openImage('', plan.request, undefined, plan.id)
    } catch (err) {
      setPlanError(err instanceof Error ? err.message : 'could not start the plan')
    }
  }
  function dropPlan() {
    if (plan && (plan.status === 'running' || plan.status === 'planning')) void cancelPlan(plan.id).catch(() => { /* shown by the next frame */ })
    setImagePlanId('')
  }

  function draw() {
    if (!canDraw) return
    if (mode === 'plan') { void makePlan(); return }
    const d = mode === 'part'
      ? (PART_STRENGTHS.find(x => x.id === partStrength)?.denoise ?? 1)
      : (STRENGTHS.find(x => x.id === strength)?.denoise ?? 0.65)
    // An editor takes no strength: it runs the whole schedule over the source
    // and keeps what the instruction doesn't touch. 1 says so on the wire.
    onGenerate(
      prompt.trim(), orientation, source?.id ?? '', source ? (editStyle ? 1 : d) : 0, improve.on,
      mode === 'part' && mask ? mask.id : '',
      '',
      capabilities.structure && mode !== 'instruct' ? keepPose : undefined,
      capabilities.structure && mode !== 'instruct' && keepPose ? hold.v : undefined,
      activePrompt,
    )
    // The prompt is deliberately KEPT, not cleared: the common next action is
    // another go at the same idea with a word changed, and re-typing it on an
    // on-screen keyboard is the most expensive thing in this panel.
  }

  return (
    // NATURAL HEIGHT, no h-full and no inner scroller. Widget already wraps this
    // in `flex-1 min-h-0 overflow-auto`, so a second scroll container here left
    // the outer one with nothing to scroll and made a drag anywhere except the
    // gallery do nothing at all — the classic nested-scroll dead zone on touch.
    // Padding is safe-area aware for a notched phone; env() is 0 on the kiosk.
    <div
      className="flex flex-col gap-4 pt-16"
      style={{
        paddingLeft:   'max(1rem, env(safe-area-inset-left))',
        paddingRight:  'max(1rem, env(safe-area-inset-right))',
        paddingBottom: 'max(1.5rem, env(safe-area-inset-bottom))',
      }}
    >
      {/* Title and the two things this corner does. Draw is one picture;
          Compare is the same prompt through several models (or one picture through several animators), as a board
          to pick winners from. */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 shrink-0 pr-14">
        <Sparkles size={20} className="text-pink-300" />
        <h2 className="text-lg font-semibold text-white mr-auto">{tab === 'compare' ? 'Compare' : tab === 'video' ? 'Make a video' : source ? 'Change a picture' : 'Draw a picture'}</h2>
        <div role="tablist" aria-label="Draw or compare" className="flex p-1 rounded-2xl bg-white/5 border border-hairline">
          {([['draw', 'Draw', <Sparkles key="d" size={15} />], ['video', 'Video', <Clapperboard key="v" size={15} />], ['compare', 'Compare', <Columns3 key="c" size={15} />]] as const).map(([id, label, icon]) => (
            <button key={id} type="button" role="tab" aria-selected={tab === id} onClick={() => setTab(id)}
              className={`h-11 px-4 rounded-xl text-[14px] font-semibold flex items-center gap-1.5 transition-colors ${
                tab === id ? 'bg-pink-500/25 text-white border border-pink-400/40' : 'text-white/55 border border-transparent'}`}>
              {icon}{label}
            </button>
          ))}
        </div>
      </div>

      {enabled === false && (
        <div className="flex items-start gap-3 rounded-2xl bg-amber-500/10 border border-amber-400/30 p-4 shrink-0">
          <AlertTriangle size={20} className="text-amber-400 shrink-0 mt-0.5" />
          <p className="text-[13px] text-white/70 leading-relaxed">
            The image server isn't reachable. Check that the GPU machine is awake and
            that <span className="font-mono text-white/85">COMFYUI_URL</span> is set —
            Settings → Debug has a connection check for it.
          </p>
        </div>
      )}

      {tab === 'video' ? (
        <VideoTab />
      ) : tab === 'compare' ? (
        <CompareView
          styles={styles}
          images={images}
          draft={source ? '' : prompt}
          improveDefault={improveDefault}
          promptChoices={promptChoices}
          activePrompt={activePrompt}
          onUpload={onUpload}
        />
      ) : (
      // Two columns on a wide screen — what you ask for on the left, kept in
      // view, and what you got on the right — one column everywhere else.
      <div className="flex flex-col gap-4 lg:grid lg:grid-cols-[minmax(380px,460px)_minmax(0,1fr)] lg:gap-8 lg:items-start">
      <div ref={composeRef} className="flex flex-col gap-4 min-w-0 lg:sticky lg:top-0 lg:max-h-[calc(100dvh-9rem)] lg:overflow-y-auto lg:pr-2 lg:-mr-2 lg:pb-1">
      {/* ── Changing this one ──
          Above the prompt because it changes what the prompt MEANS: with a
          source, the text describes the change or the picture you want out,
          not a fresh idea. */}
      {source && (
        <EditSourceCard<EditMode>
          source={source}
          modes={modes}
          mode={mode}
          onMode={chooseMode}
          mask={mask}
          canFind={capabilities.segmentation}
          onMask={() => setMaskEditor(true)}
          onUnmark={() => setImageMask(null)}
          onOpen={() => openImage(source.id, source.prompt, source.url)}
          onClear={clearImageSource}
        />
      )}

      {maskEditor && source && (
        <MaskEditor
          source={source}
          initial={mask}
          canFind={capabilities.segmentation}
          onDone={m => { setImageMask({ id: m.id, url: m.url, coverage: m.coverage, ...(m.what ? { what: m.what } : {}) }); setMaskEditor(false) }}
          onClose={() => setMaskEditor(false)}
        />
      )}

      {/* An editor with nothing to edit. Said here, above the field, rather
          than as a greyed button with no explanation. */}
      {editStyle && !source && (
        <div className="flex items-start gap-3 rounded-2xl bg-white/5 border border-hairline p-3 shrink-0">
          <Wand2 size={18} className="text-pink-300 shrink-0 mt-0.5" />
          <span className="text-[13px] text-white/60 leading-snug">
            <span className="text-white">{current?.label}</span> changes a picture rather than
            drawing one. Tap a picture below and choose "Change this", or use one of your own —
            or pick another style to draw from scratch.
          </span>
        </div>
      )}

      {/* ── Compose ──
          What to type differs by the KIND of change, and it is the thing most
          likely to go wrong: a repaint works from the words alone, so a prompt
          that only names the change draws only the change; an editor is the
          reverse. Said in one line at the field, not in a paragraph above it. */}
      <div className="shrink-0 flex flex-col gap-2">
        {source && <StepHead>{COMPOSE[mode].title}</StepHead>}
        <TouchInput
          value={prompt}
          onChange={setPrompt}
          multiline
          rows={3}
          placeholder={source ? COMPOSE[mode].example : editStyle ? 'Make it night time…' : 'A ginger cat in a spacesuit…'}
          ariaLabel={source ? COMPOSE[mode].title : 'What should the picture show?'}
          className="w-full bg-white/10 text-white rounded-2xl px-4 py-3 text-[15px] leading-relaxed
                     placeholder:text-white/40 border border-hairline"
        />
        {source && (
          <span className="text-[13px] text-white/55 leading-snug">
            {mode === 'whole' && improve.on
              ? 'Say the change. It looks at the picture and writes the full description for you.'
              : COMPOSE[mode].hint}
          </span>
        )}
      </div>

      {/* The plan: the steps a model wrote for this request, each with the tool
          it chose and why, shown BEFORE anything renders, since a plan that
          misread "the hat" is cheaper to fix as a sentence than as pictures. */}
      {source && mode === 'plan' && plan && (
        <PlanCard
          plan={plan}
          onRun={() => void startPlan()}
          onDrop={dropPlan}
          onMore={plan.status === 'ready' && plan.steps.length < 8 && !planning
            ? () => void makePlan(plan.steps.length + 1)
            : undefined}
          onOpenStep={st => {
            if (st.imageId) openImage(st.imageId, st.prompt, `/api/image/file/${st.imageId}.png`)
            else if (st.jobId) openImage(st.jobId, st.prompt)
          }}
        />
      )}
      {source && mode === 'plan' && planError && (
        <span className="text-[14px] text-red-300 leading-snug shrink-0">{planError}</span>
      )}

      {/* ── Improve my prompt ──
          Directly under the field it acts on, because it changes what that text
          becomes. The label says which model does it so it is obvious this is not the assistant reading over your shoulder.
          It applies to the pictures asked for from this panel only and is NOT
          saved: the default it starts from is Settings → Drawing's. It used to
          write the default too, so turning it off for one picture quietly
          turned it off for every later one, which read as "the improver
          sometimes does nothing". */}
      {improveDefault !== null && canImprove && (
        <button
          type="button"
          role="switch"
          aria-checked={improve.on}
          onClick={() => {
            const on = !improve.on
            setImprove({ on, seeded: true })
          }}
          className={`shrink-0 flex items-center gap-3 rounded-2xl px-3 py-3 border text-left
                      transition-colors active:scale-[0.99] ${
            improve.on
              ? 'bg-violet-500/15 border-violet-400/40'
              : 'bg-white/5 border-hairline'
          }`}
        >
          <span className={`w-11 h-6 shrink-0 rounded-full p-0.5 flex transition-colors ${
            improve.on ? 'bg-violet-400/80 justify-end' : 'bg-white/15 justify-start'
          }`}>
            <span className="w-5 h-5 rounded-full bg-white shadow" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-1.5 text-[14px] font-semibold text-white/90">
              <Wand2 size={14} className={improve.on ? 'text-violet-300' : 'text-white/45'} />
              Improve my prompt
            </span>
            <span className="block text-[13px] text-white/50 leading-snug mt-0.5">
              {improve.on
                ? 'A separate model rewrites it the way this style asks to be prompted, ' +
                  'on a fresh conversation each time.'
                : 'Draw exactly what you typed.'}
            </span>
          </span>
        </button>
      )}

      {/* How far to go, and what must stay where it is. Under the words, which
          come first. Absent for an editor and a plan, which have no such dial. */}
      {source && (mode === 'whole' || mode === 'part') && (
        <EditStrengthCard
          strengths={mode === 'part' ? PART_STRENGTHS : EDIT_STRENGTHS}
          strength={mode === 'part' ? partStrength : strength}
          onStrength={mode === 'part' ? setPartStrength : setStrength}
          capabilities={capabilities}
          keepPose={keepPose}
          onKeepPose={on => setKeepPose(() => on)}
          hold={hold.v}
          onHold={setHold}
        />
      )}

      {/* ── Which way of asking ──
          The improver's options, made in Settings → Prompts and picked here,
          beside the switch they belong to. Only when there is a choice, and
          only when the improver will actually run on these instructions: a
          redraw is described by the picture-reading model instead, and an
          editing style takes the words as typed, so a row of chips there would
          be a choice that changes nothing. */}
      {improve.on && !source && !editStyle && promptChoices.length > 1 && (
        <div className="flex flex-col gap-2 shrink-0">
          <span className="text-[13px] uppercase tracking-widest text-white/55 font-semibold flex items-center gap-1.5">
            <Wand2 size={13} />
            Rewrite with
          </span>
          <div className="flex gap-2 overflow-x-auto pb-1 -mx-1 px-1" role="radiogroup" aria-label="Which way the prompt is rewritten">
            {promptChoices.map(choice => {
              const on = choice.id === activePrompt
              return (
                <button
                  key={choice.id}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  onClick={() => { if (!on) onPromptOption(choice.id) }}
                  className={`shrink-0 h-12 px-4 rounded-2xl text-[13px] font-semibold whitespace-nowrap
                              flex items-center gap-2 transition-colors active:scale-95 ${
                    on
                      ? 'bg-violet-500/25 text-white border border-violet-400/40'
                      : 'bg-white/5 text-white/50 border border-transparent'
                  }`}
                >
                  {on && <Check size={15} />}
                  {choice.name}
                </button>
              )
            })}
          </div>
        </div>
      )}

      {/* ── Start from a picture of your own ──
          Hidden while already redrawing: the source card above is the control
          for that, and a second way in would just be a way to lose the picture
          you already chose. */}
      {!source && (
        <div className="shrink-0">
          <input ref={fileRef} type="file" accept="image/*" className="hidden" onChange={onPicked} />
          {/* `capture` is what makes a phone open the camera directly instead
              of the photo library. On a desktop or the kiosk it degrades to
              the same file picker — never a dead button. */}
          <input ref={cameraRef} type="file" accept="image/*" capture="environment" className="hidden" onChange={onPicked} />
          <div className="flex gap-2">
            <button
              type="button"
              disabled={uploading}
              onClick={() => fileRef.current?.click()}
              className="flex-1 min-w-0 flex items-center justify-center gap-2 rounded-2xl px-3 h-12 bg-white/5
                         border border-hairline active:bg-white/10 text-[14px] font-semibold text-white/75 disabled:opacity-50"
            >
              {uploading ? <Loader2 size={16} className="animate-spin" /> : <ImagePlus size={16} />}
              {uploading ? 'Adding it…' : 'Start from my own picture'}
            </button>
            <button
              type="button"
              disabled={uploading}
              onClick={() => cameraRef.current?.click()}
              aria-label="Take a photo and change it"
              className="w-12 h-12 shrink-0 rounded-2xl bg-white/5 border border-hairline flex items-center
                         justify-center text-white/70 active:bg-white/10 disabled:opacity-50"
            >
              <Camera size={19} />
            </button>
          </div>
        </div>
      )}

      {/* ── Ideas: recent prompts, then the starters ──
          One folding section, closed by default (see ideasOpen). Only for a
          blank box with no source: the starters are ideas for nothing, and
          swapping one in would silently throw away the picture being changed.
          Recent first — a thing you already asked for is a better first draft
          than an invented one. */}
      {prompt.trim() === '' && !source && (
        <div className="flex flex-col gap-2 shrink-0">
          <button
            type="button"
            onClick={toggleIdeas}
            aria-expanded={ideasOpen}
            className="h-11 -mx-1 px-1 rounded-xl flex items-center gap-2 text-[13px] uppercase tracking-widest text-white/55 font-semibold active:bg-white/5"
          >
            {ideasOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            <Lightbulb size={12} />Ideas
            <span className="normal-case tracking-normal text-white/40 font-normal">
              · {recentPrompts.length ? `${recentPrompts.length} recent, ` : ''}{SUGGESTIONS.length} starters
            </span>
          </button>
          {ideasOpen && (
            <>
              {recentPrompts.length > 0 && (
                <>
                  <span className="text-[12px] uppercase tracking-widest text-white/45 font-semibold flex items-center gap-1.5 mt-1">
                    <History size={12} />Recent
                  </span>
                  {recentPrompts.map(p => (
                    <button
                      key={p}
                      type="button"
                      onClick={() => setPrompt(p)}
                      className="text-left text-[13px] text-white/60 bg-white/5 rounded-xl px-3 py-2.5
                                 border border-hairline active:bg-white/15 active:scale-[0.99] transition line-clamp-2"
                    >
                      {p}
                    </button>
                  ))}
                </>
              )}
              <span className="text-[12px] uppercase tracking-widest text-white/45 font-semibold mt-1">Try one</span>
              {SUGGESTIONS.map(s => (
                <button
                  key={s}
                  type="button"
                  onClick={() => setPrompt(s)}
                  className="text-left text-[13px] text-white/60 bg-white/5 rounded-xl px-3 py-2.5
                             border border-hairline active:bg-white/15 active:scale-[0.99] transition"
                >
                  {s}
                </button>
              ))}
            </>
          )}
        </div>
      )}

      {/* A plan picks the model for each step itself, so the model and its
          settings would be controls that change nothing. */}
      {mode === 'plan' && source ? (
        <p className="text-[13px] text-white/55 leading-snug shrink-0">
          The plan picks the best model for each step, and shows you the steps before anything is drawn.
        </p>
      ) : (<>
      {/* ── Model ──
          One button that names the model that will draw, and a sheet with the
          rest. It was a scroller of twenty chips with the chosen one usually
          off screen. */}
      <div className="shrink-0">
        <StylePicker styles={styles} model={model} onModel={onModel} />
      </div>

      {/* ── Quality and shape ──
          Quality is sampling steps and nothing else: cfg and sampler stay with
          the style, because those are per-model tuning — Anima wants cfg 4
          where SDXL wants 8. Two compact rows in one card, rather than two
          rows of tall buttons and a third for the shape. */}
      <div className="flex flex-col gap-2.5 shrink-0 rounded-2xl bg-white/[0.03] border border-hairline p-3">
        <div className="flex items-center gap-2">
          <span className="w-16 shrink-0 text-[13px] text-white/55 font-semibold flex items-center gap-1.5"><Gauge size={14} />Quality</span>
          <div className={`flex-1 flex gap-1.5 ${params.steps > 0 || !qualityApplies ? 'opacity-40' : ''}`}>
            {QUALITIES.map(q => (
              <button
                key={q.id}
                type="button"
                onClick={() => onQuality(q.id)}
                className={`flex-1 h-12 rounded-xl text-[14px] font-semibold transition-colors active:scale-95 ${
                  quality === q.id
                    ? 'bg-white/20 text-white border border-white/25'
                    : 'bg-white/5 text-white/55 border border-transparent'
                }`}
              >
                {q.label}
              </button>
            ))}
          </div>
        </div>
        {/* A preset that isn't in effect must not look like it is: Advanced's
            Steps wins when it is set, and a distilled style sets its own. */}
        {(params.steps > 0 || !qualityApplies) && (
          <span className="text-[13px] text-pink-200/80 pl-[4.5rem] -mt-1">
            {params.steps > 0 ? `Overridden in Advanced: ${params.steps} steps` : 'This model sets its own steps'}
          </span>
        )}
        {/* Hidden on a redraw: an img2img latent is the source's own shape. */}
        {!source && (
          <div className="flex items-center gap-2">
            <span className="w-16 shrink-0 text-[13px] text-white/55 font-semibold">Shape</span>
            <div className="flex-1 flex gap-1.5">
              {ORIENTATIONS.map(o => (
                <button
                  key={o.id}
                  type="button"
                  onClick={() => setOrientation(o.id)}
                  aria-label={o.label}
                  className={`flex-1 h-12 rounded-xl flex items-center justify-center gap-2 text-[14px] font-semibold
                              transition-colors active:scale-95 ${
                    orientation === o.id
                      ? 'bg-white/20 text-white border border-white/25'
                      : 'bg-white/5 text-white/55 border border-transparent'
                  }`}
                >
                  <span className={`${o.box} rounded-[3px] border-2 ${
                    orientation === o.id ? 'border-pink-300' : 'border-white/30'
                  }`} aria-hidden />
                  <span className="hidden min-[400px]:inline">{o.label}</span>
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* ── Advanced ──
          Collapsed by default: the two decisions above cover almost every
          session, and a kiosk panel that opens on nine controls is a panel
          nobody reads. It lives below orientation because the resolution
          readout inside it depends on the shape chosen there. */}
      <AdvancedPanel
        params={params}
        defaults={defaults}
        loras={loras}
        autoLora={autoLora}
        inpaintPatchInfo={inpaintPatchInfo}
        qualitySteps={quality === 'best' ? (defaults?.bestSteps ?? defaults?.steps ?? 26) : (QUALITY_STEP_COUNT[quality] ?? 26)}
        bestPixels={quality === 'best' ? (defaults?.bestPixels ?? 0) : 0}
        orientation={orientation}
        onChange={onParams}
        onReset={onResetParams}
      />
      </>)}

      {/* The button stays in reach while the settings above it scroll: on a
          phone and on the kiosk it used to be two screens below the prompt.
          It sits on the on-screen keyboard's top edge while that is up. The
          line under it says what the tap will use, so nobody has to scroll
          back up to check which model is selected. */}
      <div
        className="sticky z-10 shrink-0 -mx-1 px-1 pt-2 pb-1 bg-gradient-to-t from-black via-black/90 to-transparent"
        style={{ bottom: 'var(--ts-keyboard-h, 0px)' }}
      >
      <button
        type="button"
        onClick={draw}
        disabled={!canDraw}
        className={`w-full h-16 rounded-2xl flex flex-col items-center justify-center leading-tight shrink-0
                    transition ${
          canDraw
            ? 'bg-[#4a1a33] border border-pink-400/45 text-white active:scale-[0.98] active:bg-[#5c2040]'
            : 'bg-[#141418] border border-hairline text-white/35'
        }`}
      >
        <span className="flex items-center gap-2 text-base font-semibold">
        {/* The label says which of the two things this tap does. While the GPU
            is busy it is genuinely a different action — the picture is not
            starting now — and a button that still said "Draw it" would be
            promising something the queue can't deliver for a minute. */}
        {full ? (
          <>
            <Clock size={20} />
            Queue is full
          </>
        ) : busy ? (
          <>
            {source ? <Brush size={20} /> : <Sparkles size={20} />}
            Add to the queue
          </>
        ) : source ? (
          <>
            {mode === 'plan' ? (planning ? <Loader2 size={20} className="animate-spin" /> : <ListChecks size={20} />)
              : mode === 'part' ? <Lasso size={20} /> : <Brush size={20} />}
            {mode === 'plan' ? (planning ? 'Looking at the picture…' : 'Plan the edit')
              : mode === 'instruct' ? 'Edit it' : mode === 'part' ? 'Change the part' : 'Redraw it'}
          </>
        ) : (
          <>
            <Sparkles size={20} />
            Draw it
          </>
        )}
        </span>
        <span className={`text-[12px] font-normal mt-0.5 truncate max-w-[90%] ${canDraw ? 'text-white/60' : 'text-white/30'}`}>
          {[
            ...(mode === 'plan' && source ? ['You see the steps first'] : [
            styleName(current) || 'the default model',
            qualityApplies && params.steps === 0 ? QUALITIES.find(q => q.id === quality)?.label : params.steps > 0 ? `${params.steps} steps` : '',
            source ? '' : ORIENTATIONS.find(o => o.id === orientation)?.label,
            improve.on && canImprove ? 'improved' : '',
            ]),
          ].filter(Boolean).join(' · ')}
        </span>
      </button>
      </div>

      {/* A refusal belongs where the finger already is. This used to reach the
          console only, so a tap that did nothing looked like a broken button. */}
      {drawError !== '' && (
        <div className="flex items-start gap-2 rounded-xl bg-amber-500/10 border border-amber-400/30 px-3 py-2.5 shrink-0">
          <AlertTriangle size={15} className="text-amber-400 shrink-0 mt-0.5" />
          <span className="text-[12px] text-white/70 leading-snug">{drawError}</span>
        </div>
      )}

      </div>
      <div className="flex flex-col gap-4 min-w-0">
      {/* ── Queue ──
          Between the button and the gallery on purpose: it is the answer to
          "did that tap work?", and it is what the next tap on Draw adds to.
          Absent entirely when the GPU is idle — an empty list headed "Queue" is
          a permanent reminder of a feature nobody is using. */}
      {queue.length > 0 && (
        <div className="flex flex-col gap-2 shrink-0">
          <span className="text-[13px] uppercase tracking-widest text-white/55 font-semibold flex items-center gap-1.5">
            <Clock size={13} />
            Drawing
            <span className="ml-auto normal-case tracking-normal text-white/30 tabular-nums">
              {queue.length} of {queueMax}
            </span>
          </span>
          {queue.map((j, i) => (
            <QueueRow
              key={j.id}
              job={j}
              position={i}
              onOpen={() => openImage(j.id, j.prompt)}
              onCancel={() => onCancel(j.id)}
            />
          ))}
          <span className="text-[13px] text-white/45 leading-snug">
            One at a time. Tap a picture to watch it, or × to drop one that hasn't started.
          </span>
        </div>
      )}

      {/* ── Gallery ──
          Flows in the page rather than scrolling on its own; see the note on the
          container above. Always `columns` across, whatever the viewport: it
          used to be a breakpoint (two on a phone, three from 380px), which
          followed the screen and could never be changed by the person looking
          at it. Now it is a per-device setting with chips and a pinch. */}
      <div>
        {gallery.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 mb-2">
            <span className="text-[13px] uppercase tracking-widest text-white/55 font-semibold flex items-center gap-1.5 mr-auto">
              <LayoutGrid size={14} />Gallery <span className="text-white/35 normal-case tracking-normal">· {gallery.length}</span>
            </span>
            {selecting && (
              // Clear the lot. Two taps, and the second must come within a few
              // seconds; the button says what it will do rather than opening a dialog.
              clearing ? (
                <button
                  type="button"
                  onClick={() => { setClearing(false); setSelecting(false); onClear() }}
                  onBlur={() => setClearing(false)}
                  className="h-10 px-3 rounded-xl bg-red-600/85 text-white text-[13px] font-semibold active:scale-95"
                >
                  Delete all {gallery.length}?
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => { setClearing(true); setTimeout(() => setClearing(false), 4000) }}
                  className="h-10 px-3 rounded-xl bg-white/5 text-white/60 text-[13px] font-semibold flex items-center gap-1.5 active:bg-white/15"
                >
                  <Trash2 size={14} />Clear all
                </button>
              )
            )}
            <button
              type="button"
              onClick={() => { setSelecting(v => !v); setConfirming(null) }}
              aria-pressed={selecting}
              className={`h-10 px-3 rounded-xl text-[13px] font-semibold flex items-center gap-1.5 active:scale-95 ${
                selecting ? 'bg-white/20 text-white' : 'bg-white/5 text-white/60'}`}
            >
              {selecting ? <><Check size={14} />Done</> : <><Trash2 size={14} />Delete…</>}
            </button>
            <ColumnSlider value={columns} onChange={setGalleryColumns} />
          </div>
        )}
        {gallery.length === 0 ? (
          <p className="text-[14px] text-white/40 text-center py-8">
            Nothing drawn yet. Pictures you make — here or by asking out loud — collect here.
          </p>
        ) : (
          <div
            className="grid gap-2"
            style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}
            {...pinch}
          >
            {gallery.map(img => (
              <div key={img.id} className="relative aspect-square">
                <button
                  type="button"
                  onClick={() => (selecting ? setConfirming(img.id) : openImage(img.id, img.prompt, img.url))}
                  className={`w-full h-full rounded-xl overflow-hidden border active:scale-95 transition-transform ${
                    selecting ? 'border-white/25 opacity-80' : 'border-hairline'}`}
                >
                  <img src={img.url} alt={img.prompt} className="w-full h-full object-cover" loading="lazy" />
                  {/* A clip: its poster here, with a play mark so it reads as one. */}
                  {img.video && (
                    <span className="absolute left-1.5 bottom-1.5 w-7 h-7 rounded-full bg-black/60 text-white
                                     flex items-center justify-center text-[12px] pointer-events-none">▶</span>
                  )}
                </button>

                {/* Deleting is a mode, not a button on every picture: tap
                    "Delete…", then a picture, then "Delete?" on it. Two taps on
                    the picture itself, so a stray fingertip still can't lose one. */}
                {selecting && (confirming === img.id ? (
                  <button
                    type="button"
                    onClick={() => { onDelete(img.id); setConfirming(null) }}
                    onBlur={() => setConfirming(null)}
                    className="absolute inset-0 rounded-xl bg-red-600/85 text-white text-[14px]
                               font-semibold flex items-center justify-center active:scale-95"
                  >
                    Delete?
                  </button>
                ) : (
                  <span className="absolute top-1.5 right-1.5 w-9 h-9 rounded-full bg-black/70 border border-hairline
                                   flex items-center justify-center text-white/75 pointer-events-none">
                    <Trash2 size={15} />
                  </span>
                ))}
              </div>
            ))}
          </div>
        )}
      </div>
      </div>
      </div>
      )}
    </div>
  )
}
