// The knobs that used to live only inside the graph JSON.
//
// Style and Quality above this cover the two decisions almost everybody makes.
// This is for the third kind of session — the one where you already know the
// model and are tuning it: Anima at cfg 3.5, turbo LoRA at 0.8, a fixed seed so
// changing one word in the prompt changes one thing in the picture.
//
// Everything is stored PER STYLE (see server/src/image-params.ts), so the panel
// always describes the style currently selected, and switching styles swaps the
// whole set rather than carrying SDXL's cfg over to Anima.
//
// Every control has an OFF position that reads "Auto" and names the number it
// would use — a knob whose neutral setting is a shrug is a knob you can't
// safely leave alone. Nothing here is required: untouched, this panel changes
// the render by exactly nothing.
//
// Touch rules, same as everywhere else in the app: no native <select> (TouchKio
// renders the OS popup badly), no drag-only sliders (a fingertip on a 7" screen
// can't land 0.05 reliably), so every numeric control is a big −/+ stepper and
// every choice is a chip.

import { useState } from 'react'
import {
  AudioLines, ChevronDown, Dices, Gauge, Grid3x3, Hash, Layers, RotateCcw, Sliders, Zap,
} from 'lucide-react'
import { TouchInput } from '../../TouchInput'
import {
  LIMITS, MEGAPIXELS, MULTIPLES, resolutionFor,
  type ImageParams, type InpaintPatchInfo, type Orientation, type SeedMode, type StyleDefaults,
} from '../../../hooks/useImages'

interface Props {
  params:    ImageParams
  /** What the selected style's own graph specifies. null = server didn't say. */
  defaults:  StyleDefaults | null
  /** Installed LoRAs, from ComfyUI. Empty when the GPU box is unreachable. */
  loras:     string[]
  /** The LoRA turbo would pick if left on Auto. '' = it couldn't find one. */
  autoLora:  string
  /** The style's own inpainting patch and whether the box has it. null = the style has none, no switch. */
  inpaintPatchInfo: InpaintPatchInfo | null
  /** Steps the current quality preset means, for the Steps control's "Auto". */
  qualitySteps: number
  /** Megapixels the Best preset draws at when the size is on Auto (0 = the orientation's size). */
  bestPixels?: number
  /** The shape selected above, so the resolution readout is the real one. */
  orientation: Orientation
  onChange:  (patch: Partial<ImageParams>) => void
  onReset:   () => void
}

// 44px minimum everywhere; these are 48. The kiosk is used at arm's length.
const CHIP = 'shrink-0 h-12 px-3.5 rounded-xl text-[14px] font-semibold whitespace-nowrap ' +
  'flex items-center justify-center transition-colors active:scale-95'
const CHIP_ON  = 'bg-pink-500/25 text-white border border-pink-400/40'
const CHIP_OFF = 'bg-white/5 text-white/65 border border-transparent'

const LABEL = 'text-[14px] text-white/80 font-semibold flex items-center gap-2'

/**
 * A number row: − / typed value / + .
 *
 * The steppers are for nudging — one more step, half a point of cfg — and stay
 * the fastest way to make a small change. The middle is a real field: tapping
 * it opens the number pad, because "eight taps of +" is not a way to ask for
 * 96 steps, and every knob here has a value somebody eventually knows exactly.
 *
 * `auto` is what value 0 means, spelled out — "Auto (26 from Quality)" rather
 * than a bare 0, because the whole point of leaving it at zero is that
 * something else decides and you should be able to see what. In the field it is
 * the placeholder, so clearing the pad and tapping Done hands the knob back.
 */
export function NumberField({
  value, onChange, min, max, step, decimals = 0, auto, ariaLabel,
}: {
  value:    number
  onChange: (v: number) => void
  min:      number
  max:      number
  step:     number
  decimals?: number
  /** Text shown instead of the number when value is 0. Omit if 0 is a real value. */
  auto?:    string
  ariaLabel: string
}) {
  // Float steps (cfg 0.5, strength 0.05) accumulate error fast; round to the
  // control's own precision on every change rather than letting 0.7000000001
  // reach the server and come back as a different-looking number.
  const round = (n: number) => Math.round(n * 10 ** decimals) / 10 ** decimals
  const bump = (dir: number) => {
    // Stepping UP out of "auto" should land on something usable, not on `step`
    // — one step above 0 for cfg would be 0.5, which no model wants.
    const from = value === 0 && auto ? min : value
    const next = value === 0 && auto && dir > 0 ? min : round(from + dir * step)
    onChange(Math.max(auto ? 0 : min, Math.min(max, next)))
  }

  /**
   * Take whatever came off the number pad.
   *
   * It can be anything — empty, '.', '1.2.3' — and a NaN reaching the server
   * comes back as the field's previous value with no explanation, which reads
   * as the panel refusing to save. So: strip, parse, and clamp HERE, to the
   * same bounds the server uses (LIMITS mirrors image-params.ts), so the number
   * that lands in the box is the number that will be rendered with.
   */
  const commit = (raw: string) => {
    const cleaned = raw.replace(/[^\d.]/g, '')
    const n = parseFloat(cleaned)
    // Emptying the field is how you get back to Auto without hunting for the
    // Auto button; on a knob where 0 isn't special it means the minimum.
    if (!Number.isFinite(n)) return onChange(auto ? 0 : min)
    if (auto && n <= 0) return onChange(0)
    onChange(round(Math.max(min, Math.min(max, n))))
  }

  const btn = 'w-14 h-12 rounded-xl bg-white/5 border border-hairline text-white/70 ' +
    'text-xl font-semibold flex items-center justify-center active:scale-95 active:bg-white/15 ' +
    'disabled:opacity-25'

  // Trailing zeros are noise on a field you type into: 1.5, not 1.50, and 4
  // rather than 4.0 — the decimals only bound the precision, they don't have to
  // be spelled out.
  const shown = value === 0 && auto ? '' : String(round(value))
  // What is being typed, until it is committed; null when the field shows the value.
  const [draft, setDraft] = useState<string | null>(null)

  return (
    <div className="flex items-center gap-2">
      <button type="button" className={btn} onClick={() => bump(-1)}
              disabled={value === 0 && !!auto} aria-label="Less">−</button>
      <TouchInput
        value={draft ?? shown}
        onChange={setDraft}
        // commit() clamps and saves; "9" on the way to "96" must not be either,
        // so the box shows what is typed and the number lands when editing ends.
        onCommit={v => { setDraft(null); commit(v) }}
        placeholder={auto ?? ''}
        ariaLabel={ariaLabel}
        numeric
        className="flex-1 min-w-0 h-12 rounded-xl bg-white/[0.07] border border-hairline text-center
                   text-white text-[15px] font-semibold tabular-nums
                   placeholder:text-white/45 placeholder:text-[13px] placeholder:font-normal"
      />
      <button type="button" className={btn} onClick={() => bump(1)}
              disabled={value >= max} aria-label="More">+</button>
      {/* Getting BACK to auto has to be one tap. Without it, a stepper you
          nudged once can never be un-set without knowing that 0 is special. */}
      {auto && value !== 0 && (
        <button
          type="button"
          onClick={() => onChange(0)}
          className="w-14 h-12 rounded-xl bg-white/5 border border-hairline text-[13px]
                     font-semibold text-white/45 active:scale-95"
        >
          Auto
        </button>
      )}
    </div>
  )
}

/** The allowed range, said out loud next to the knob it applies to. */
function Range({ min, max, unit = '' }: { min: number; max: number; unit?: string }) {
  return (
    <span className="ml-auto normal-case tracking-normal text-white/45 tabular-nums text-[13px] font-normal">
      {min}–{max}{unit}
    </span>
  )
}

export default function AdvancedPanel({
  params, defaults, loras, autoLora, inpaintPatchInfo, qualitySteps, bestPixels = 0, orientation, onChange, onReset,
}: Props) {
  const [open, setOpen] = useState(false)

  const res = resolutionFor(orientation, params, defaults?.sideRange, bestPixels)
  // Turbo splices an installed LoRA in front of the sampler; with none on the
  // box there is literally nothing for the switch to insert.
  const noLoras = loras.length === 0
  // Which knobs are actually doing something, so the collapsed header can say
  // so — an Advanced section that hides a cfg override is how you end up
  // debugging a "broken model" that is just set to cfg 1.
  const active = [
    params.megapixels > 0 && `${params.megapixels} MP`,
    params.steps > 0 && `${params.steps} steps`,
    params.cfg > 0 && `cfg ${params.cfg}`,
    params.turbo && 'turbo',
    // Only a departure from the default is worth a word in the header.
    inpaintPatchInfo && !params.inpaintPatch && 'inpaint patch off',
    params.seedMode !== 'random' && `seed ${params.seed}`,
    defaults?.rebalance && params.rebalance &&
      `rebalance ${/^[a-z]+$/.test(params.rebalance) ? params.rebalance : 'custom'} ×${params.rebalanceMultiplier || 1}`,
  ].filter(Boolean) as string[]

  const seedModes: { id: SeedMode; label: string; hint: string }[] = [
    { id: 'random',    label: 'Random',    hint: 'new every time' },
    { id: 'fixed',     label: 'Fixed',     hint: 'same every time' },
    { id: 'increment', label: 'Increment', hint: '+1 each render' },
  ]

  return (
    <div className="flex flex-col gap-2 shrink-0">
      <button
        type="button"
        onClick={() => setOpen(o => !o)}
        className="h-14 rounded-2xl bg-white/5 border border-hairline px-4 flex items-center gap-2
                   active:scale-[0.99] active:bg-white/10 transition"
      >
        <Sliders size={15} className="text-white/45" />
        <span className="text-[15px] font-semibold text-white/80">Advanced</span>
        {/* The summary lives on the closed header on purpose: the failure mode
            of a collapsed panel is forgetting what you left inside it. */}
        {!open && (
          <span className={`text-[13px] truncate ${active.length ? 'text-pink-200/90' : 'text-white/45'}`}>
            {active.length ? active.join(' · ') : 'all on Auto'}
          </span>
        )}
        <ChevronDown
          size={16}
          className={`ml-auto text-white/40 transition-transform ${open ? 'rotate-180' : ''}`}
        />
      </button>

      {open && (
        <div className="flex flex-col rounded-2xl bg-white/[0.03] border border-hairline px-3.5
                        divide-y divide-white/[0.08] [&>*]:py-4">

          {/* ── Resolution ──
              Megapixels sets the SIZE; the orientation buttons above still set
              the shape. Keeping the two apart is why one setting covers all
              three orientations instead of needing nine fixed sizes — and it's
              how ComfyUI's own Anima template does it. */}
          <div className="flex flex-col gap-2">
            <div className={LABEL}>
              <Grid3x3 size={13} />
              Resolution
              <span className="ml-auto normal-case tracking-normal text-white/50 tabular-nums">
                {res.width} × {res.height}
              </span>
            </div>
            <div className="flex gap-2 overflow-x-auto pb-1 -mx-1 px-1">
              {MEGAPIXELS.map(mp => (
                <button
                  key={mp}
                  type="button"
                  onClick={() => onChange({ megapixels: mp })}
                  className={`${CHIP} ${params.megapixels === mp ? CHIP_ON : CHIP_OFF}`}
                >
                  {mp === 0 ? 'Preset' : `${mp} MP`}
                </button>
              ))}
            </div>
            {/* The chips are shortcuts, not the range — 2.4 MP is a perfectly
                reasonable thing to want and there is no chip for it. Empty
                means Preset, so clearing the pad is how you get back out. */}
            <NumberField
              value={params.megapixels}
              onChange={megapixels => onChange({ megapixels })}
              min={LIMITS.megapixels.min} max={LIMITS.megapixels.max} step={0.25} decimals={2}
              auto="or type a size in MP"
              ariaLabel="Megapixels"
            />
            {defaults?.sideRange && (
              <p className="text-[13px] text-white/45">
                This model draws {defaults.sideRange[0]}–{defaults.sideRange[1]} px a side, so the size is kept in that range.
              </p>
            )}
            {params.megapixels > 0 && (
              <>
                <div className={LABEL}>
                  Align each side to
                  <Range min={LIMITS.multipleOf.min} max={LIMITS.multipleOf.max} />
                </div>
                <div className="flex gap-2">
                  {MULTIPLES.map(m => (
                    <button
                      key={m}
                      type="button"
                      onClick={() => onChange({ multipleOf: m })}
                      className={`${CHIP} flex-1 ${params.multipleOf === m ? CHIP_ON : CHIP_OFF}`}
                    >
                      {m}
                    </button>
                  ))}
                </div>
                <NumberField
                  value={params.multipleOf}
                  onChange={multipleOf => onChange({ multipleOf })}
                  min={LIMITS.multipleOf.min} max={LIMITS.multipleOf.max} step={8}
                  ariaLabel="Align each side to"
                />
                <span className="text-[13px] text-white/50 leading-snug">
                  Models are trained on a grid. 8 suits SDXL; some newer models seam
                  unless both sides land on 64. Anything typed here is rounded to a
                  multiple of 8 — ComfyUI's latent space leaves no choice about that.
                </span>
              </>
            )}
          </div>

          {/* ── Steps ── */}
          <div className="flex flex-col gap-2">
            <div className={LABEL}>
              <Gauge size={13} />
              Steps
              <Range min={LIMITS.steps.min} max={LIMITS.steps.max} />
            </div>
            <NumberField
              value={params.steps}
              onChange={steps => onChange({ steps })}
              min={LIMITS.steps.min} max={LIMITS.steps.max} step={1}
              // A distilled style takes its steps from the model, not the
              // Quality row: "26 from Quality" over Krea 2 Turbo's 8 invited
              // typing 26 in, which is three times slower and no better.
              auto={defaults && !defaults.qualityApplies
                ? `Auto: ${defaults.steps}, from the model`
                : `Auto: ${qualitySteps}, from Quality`}
              ariaLabel="Sampling steps"
            />
          </div>

          {/* ── Guidance ──
              Deliberately NOT wired to the Quality buttons: cfg is per-model
              tuning, not a speed/quality dial. Anima wants 4 where SDXL wants
              8, which is exactly why it needs its own control and why that
              control's default is "whatever this style already says". */}
          {defaults?.hasCfg !== false && (
            <div className="flex flex-col gap-2">
              <div className={LABEL}>
                <Sliders size={13} />
                Guidance (CFG)
                <Range min={LIMITS.cfg.min} max={LIMITS.cfg.max} />
              </div>
              <NumberField
                value={params.cfg}
                onChange={cfg => onChange({ cfg })}
                min={LIMITS.cfg.min} max={LIMITS.cfg.max} step={0.5} decimals={1}
                auto={defaults ? `Auto: ${defaults.cfg}, from the model` : 'Auto'}
                ariaLabel="Guidance scale"
              />
              {defaults?.cfgFixed ? (
                <span className={`text-[13px] leading-snug ${params.cfg > 1 ? 'text-amber-300/90' : 'text-white/50'}`}>
                  This model is distilled to run at 1 with no negative prompt. Anything
                  higher burns the picture and takes twice as long, so leave it on Auto.
                </span>
              ) : (
                <span className="text-[13px] text-white/50 leading-snug">
                  How hard the model is pushed toward the prompt. Too high burns the
                  image; turbo LoRAs usually want 1–2.
                </span>
              )}
            </div>
          )}

          {/* ── Turbo ──
              ComfyUI's Anima template ships this as a switch node in the graph;
              flattening the graph for /prompt threw the switch away, and this
              puts it back. Offered for any style — a LoRA is a LoRA — but the
              auto-pick only knows which one belongs to the styles that say so. */}
          {/* Only where a turbo LoRA belongs (Anima's), or where one was
              already switched on and has to stay reachable to switch off: on
              Krea, AniMos or Ideogram the Auto pick was Anima's LoRA, which
              does not fit those models and spoils the picture. */}
          {(defaults?.turboKnown || params.turbo) && (
          <div className="flex flex-col gap-2">
            <button
              type="button"
              // Nothing to turn on. The switch used to flip happily on a box
              // with no LoRAs and the render then came out normal — turbo on,
              // no turbo, no explanation. A control that cannot do its job has
              // to say so before it is touched, not after the picture arrives.
              disabled={noLoras}
              onClick={() => !noLoras && onChange({ turbo: !params.turbo })}
              className={`h-12 rounded-xl px-4 flex items-center gap-2.5 border transition-colors ${
                noLoras
                  ? 'bg-white/[0.03] border-hairline text-white/25'
                  : params.turbo
                    ? 'bg-amber-400/20 border-amber-300/40 text-white active:scale-[0.99]'
                    : 'bg-white/5 border-hairline text-white/55 active:scale-[0.99]'
              }`}
            >
              <Zap size={15} className={params.turbo && !noLoras ? 'text-amber-300' : 'text-white/40'} />
              <span className="text-[14px] font-semibold">Turbo LoRA</span>
              {/* A track-and-knob switch rather than a checkbox: it reads as
                  on/off from across the room, which a tick does not. */}
              <span className={`ml-auto w-11 h-6 rounded-full p-0.5 transition-colors ${
                params.turbo && !noLoras ? 'bg-amber-300/70' : 'bg-white/15'
              }`}>
                <span className={`block w-5 h-5 rounded-full bg-white/70 transition-transform ${
                  params.turbo && !noLoras ? 'translate-x-5' : ''
                }`} />
              </span>
            </button>

            {noLoras && (
              <span className="text-[13px] text-white/50 leading-snug">
                No LoRAs are installed on the image server, so there is no turbo LoRA to
                add. Put one in ComfyUI's <span className="font-mono">models/loras</span>
                {' '}folder on the GPU box and it appears here.
              </span>
            )}

            {params.turbo && (
              <>
                <div className={LABEL}>LoRA</div>
                <div className="flex gap-2 overflow-x-auto pb-1 -mx-1 px-1">
                  <button
                    type="button"
                    onClick={() => onChange({ lora: '' })}
                    className={`${CHIP} ${params.lora === '' ? CHIP_ON : CHIP_OFF}`}
                  >
                    {/* Auto names the file it would use. "Auto" on its own is
                        useless when the whole question is which file. */}
                    {autoLora ? `Auto · ${autoLora.replace(/\.safetensors$/i, '')}` : 'Auto'}
                  </button>
                  {loras.map(l => (
                    <button
                      key={l}
                      type="button"
                      onClick={() => onChange({ lora: l })}
                      className={`${CHIP} ${params.lora === l ? CHIP_ON : CHIP_OFF}`}
                    >
                      {l.replace(/\.safetensors$/i, '')}
                    </button>
                  ))}
                </div>
                {noLoras && (
                  // Reachable when turbo was switched on against a box that HAD
                  // a LoRA and no longer does, since the setting is stored per
                  // style and outlives the file. It now fails the render rather
                  // than drawing a normal picture, so it has to be loud.
                  <span className="text-[13px] text-amber-300/70 leading-snug">
                    Turbo is on but the image server has no LoRAs installed — renders will
                    fail until you add one or switch Turbo off.
                  </span>
                )}

                <div className={LABEL}>
                  Strength
                  <Range min={LIMITS.loraStrength.min} max={LIMITS.loraStrength.max} />
                </div>
                <NumberField
                  value={params.loraStrength}
                  onChange={loraStrength => onChange({ loraStrength })}
                  min={LIMITS.loraStrength.min} max={LIMITS.loraStrength.max}
                  step={0.05} decimals={2}
                  ariaLabel="LoRA strength"
                />
                <span className="text-[13px] text-white/50 leading-snug">
                  A turbo LoRA cuts the steps it needs, so drop Steps to around 8 and
                  Guidance to 1–2 when it's on.
                </span>
              </>
            )}
          </div>
          )}

          {/* ── Inpainting patch ──
              Only for a style that declares one (Anima's ControlNet-LLLite
              file). On by default: a masked "Just a part" edit is painted
              knowing what surrounds it. Off runs the generic repaint, which
              occasionally suits a picture better — and, like Turbo, the
              switch says so when the file is not on the box rather than
              flipping a control that has nothing to do. */}
          {inpaintPatchInfo && (() => {
            const missing = !inpaintPatchInfo.installed
            const on = params.inpaintPatch && !missing
            return (
              <div className="flex flex-col gap-2">
                <button
                  type="button"
                  disabled={missing}
                  onClick={() => !missing && onChange({ inpaintPatch: !params.inpaintPatch })}
                  className={`h-12 rounded-xl px-4 flex items-center gap-2.5 border transition-colors ${
                    missing
                      ? 'bg-white/[0.03] border-hairline text-white/25'
                      : on
                        ? 'bg-pink-500/20 border-pink-400/40 text-white active:scale-[0.99]'
                        : 'bg-white/5 border-hairline text-white/55 active:scale-[0.99]'
                  }`}
                >
                  <Layers size={15} className={on ? 'text-pink-300' : 'text-white/40'} />
                  <span className="text-[14px] font-semibold">Inpainting patch</span>
                  <span className={`ml-auto w-11 h-6 rounded-full p-0.5 transition-colors ${
                    on ? 'bg-pink-400/70' : 'bg-white/15'
                  }`}>
                    <span className={`block w-5 h-5 rounded-full bg-white/70 transition-transform ${
                      on ? 'translate-x-5' : ''
                    }`} />
                  </span>
                </button>
                <span className="text-[13px] text-white/50 leading-snug">
                  {missing
                    ? <>The file for it is not on the image server. Put{' '}
                        <span className="font-mono">{inpaintPatchInfo.file}</span> in ComfyUI's{' '}
                        <span className="font-mono">models/model_patches</span> folder on the GPU box.</>
                    : params.inpaintPatch
                      ? 'Used when you change just a part of a picture in this style: the part is painted to fit what surrounds it.'
                      : 'Off: a changed part is repainted the generic way, with only the mask telling the sampler where to paint.'}
                </span>
              </div>
            )
          })()}

          {/* ── Prompt rebalance (Krea 2) ──
              Krea 2 reads its prompt through 12 stacked layers of its text
              encoder; this scales each layer (deeper ones carry fine detail
              and identity), then the whole thing. Shown only for a style that
              has that stack. */}
          {defaults?.rebalance && (
            <RebalanceRow
              params={params}
              info={defaults.rebalanceInfo ?? null}
              onChange={onChange}
            />
          )}

          {/* ── Seed ──
              Random is right for "draw me a cat"; Fixed is what makes iterating
              on ONE picture possible, because changing a word in the prompt then
              changes one thing rather than everything. */}
          <div className="flex flex-col gap-2">
            <div className={LABEL}>
              <Hash size={13} />
              Seed
            </div>
            <div className="flex gap-2">
              {seedModes.map(m => (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => onChange({
                    seedMode: m.id,
                    // Moving off Random with no seed yet would pin every picture
                    // to 0 forever, which looks like the control doing nothing.
                    ...(m.id !== 'random' && params.seed === 0
                      ? { seed: Math.floor(Math.random() * 2 ** 31) }
                      : {}),
                  })}
                  className={`flex-1 h-14 rounded-xl flex flex-col items-center justify-center leading-tight
                              transition-colors active:scale-95 ${
                    params.seedMode === m.id
                      ? 'bg-pink-500/25 text-white border border-pink-400/40'
                      : 'bg-white/5 text-white/45 border border-transparent'
                  }`}
                >
                  <span className="text-[14px] font-semibold">{m.label}</span>
                  <span className="text-[12px] text-white/50">{m.hint}</span>
                </button>
              ))}
            </div>

            {params.seedMode !== 'random' && (
              <div className="flex gap-2">
                <TouchInput
                  value={String(params.seed)}
                  onCommit={v => {
                    // The touch keyboard can produce anything; a NaN seed would
                    // be rejected server-side and silently snap back to 0.
                    const n = parseInt(v.replace(/\D/g, ''), 10)
                    onChange({
                      seed: Number.isFinite(n) ? Math.min(n, LIMITS.seed.max) : 0,
                    })
                  }}
                  ariaLabel="Seed value"
                  numeric
                  className="flex-1 h-12 bg-white/[0.07] text-white rounded-xl px-4 text-[15px]
                             font-semibold tabular-nums border border-hairline"
                />
                <button
                  type="button"
                  onClick={() => onChange({ seed: Math.floor(Math.random() * 2 ** 31) })}
                  aria-label="Roll a new seed"
                  className="w-14 h-12 rounded-xl bg-white/5 border border-hairline
                             flex items-center justify-center text-white/60 active:scale-95"
                >
                  <Dices size={18} />
                </button>
              </div>
            )}
          </div>

          <div>
          <button
            type="button"
            onClick={onReset}
            className="w-full h-12 rounded-xl bg-white/5 border border-hairline flex items-center
                       justify-center gap-2 text-[14px] font-semibold text-white/65 active:scale-[0.99]"
          >
            <RotateCcw size={14} />
            Reset to the model's own settings
          </button>
          </div>
        </div>
      )}
    </div>
  )
}

/** Draw → Advanced for Krea 2: off, a named profile or 12 gains, a multiplier and the magnitude hold. */
function RebalanceRow({ params, info, onChange }: {
  params:   ImageParams
  info:     { installed: boolean; presets: Record<string, number[]> } | null
  onChange: (patch: Partial<ImageParams>) => void
}) {
  const value = params.rebalance ?? ''
  const presets = info?.presets ?? {}
  const isPreset = value !== '' && /^[a-z]+$/.test(value)
  const custom = value !== '' && !isPreset
  // What the custom field opens on: the 12 numbers of whatever is chosen now.
  const shownWeights = custom ? value : (presets[isPreset ? value : 'balanced'] ?? []).join(', ')
  const [draft, setDraft] = useState<string | null>(null)
  const [bad, setBad] = useState(false)
  const missing = info !== null && !info.installed
  const chips: { id: string; label: string }[] = [
    { id: '', label: 'Off' },
    ...['balanced', 'detail', 'subtle', 'uniform'].filter(k => presets[k]).map(k => ({ id: k, label: k[0]!.toUpperCase() + k.slice(1) })),
    { id: 'custom', label: 'Custom' },
  ]
  const commitCustom = (raw: string) => {
    setDraft(null)
    const nums = raw.split(/[,;\s]+/).filter(Boolean).map(Number)
    const ok = nums.length === 12 && nums.every(n => Number.isFinite(n) && n >= 0 && n <= 20)
    setBad(!ok)
    if (ok) onChange({ rebalance: nums.join(', ') })
  }
  return (
    <div className="flex flex-col gap-2">
      <div className={LABEL}>
        <AudioLines size={13} />
        Prompt rebalance
      </div>
      <div className="flex gap-2 overflow-x-auto no-scrollbar">
        {chips.map(c => {
          const on = c.id === 'custom' ? custom : c.id === '' ? value === '' : value === c.id
          return (
            <button
              key={c.id || 'off'}
              type="button"
              onClick={() => {
                setBad(false)
                if (c.id === 'custom') onChange({ rebalance: shownWeights || '1, 1, 1, 1, 1, 1, 1, 2.5, 5, 1.1, 4, 1' })
                else onChange({ rebalance: c.id })
              }}
              className={`${CHIP} ${on ? CHIP_ON : CHIP_OFF}`}
            >
              {c.label}
            </button>
          )
        })}
      </div>
      {value !== '' && (
        <>
          {custom && (
            <TouchInput
              value={draft ?? value}
              onChange={setDraft}
              onCommit={commitCustom}
              ariaLabel="Twelve layer gains"
              plain
              className="h-12 bg-white/[0.07] text-white rounded-xl px-4 text-[14px] font-mono
                         tabular-nums border border-hairline"
            />
          )}
          {!custom && shownWeights && (
            <span className="text-[13px] text-white/50 font-mono">{shownWeights}</span>
          )}
          {bad && (
            <span className="text-[13px] text-amber-300/80">Needs exactly 12 numbers from 0 to 20, separated by commas.</span>
          )}
          <div className={LABEL}>
            Multiplier
            <Range min={0.05} max={10} />
          </div>
          <NumberField
            value={params.rebalanceMultiplier ?? 0}
            onChange={rebalanceMultiplier => onChange({ rebalanceMultiplier })}
            min={0.05} max={10} step={0.25} decimals={2}
            auto="Auto: ×1"
            ariaLabel="Rebalance multiplier"
          />
          <button
            type="button"
            onClick={() => onChange({ rebalanceRenormalize: !params.rebalanceRenormalize })}
            className={`h-12 rounded-xl px-4 flex items-center gap-2.5 border transition-colors active:scale-[0.99] ${
              params.rebalanceRenormalize
                ? 'bg-pink-500/20 border-pink-400/40 text-white'
                : 'bg-white/5 border-hairline text-white/55'
            }`}
          >
            <span className="text-[14px] font-semibold">Hold the overall strength</span>
            <span className={`ml-auto w-11 h-6 rounded-full p-0.5 transition-colors ${
              params.rebalanceRenormalize ? 'bg-pink-400/70' : 'bg-white/15'
            }`}>
              <span className={`block w-5 h-5 rounded-full bg-white/70 transition-transform ${
                params.rebalanceRenormalize ? 'translate-x-5' : ''
              }`} />
            </span>
          </button>
        </>
      )}
      <span className={`text-[13px] leading-snug ${missing ? 'text-amber-300/90' : 'text-white/50'}`}>
        {missing
          ? 'The node for this is not on the image server, so pictures are drawn without it. Install comfyui-krea2-conditioning in ComfyUI.'
          : 'Turns up the deeper layers of Krea\'s text encoder, which carry fine detail and likeness, then scales the whole prompt by the multiplier. Above ×2 pictures can burn. "Hold the overall strength" keeps only the change in balance.'}
      </span>
    </div>
  )
}
