// Changing a picture: which picture and how (EditSourceCard, above the
// prompt), and how far the change may go (EditStrengthCard, below it).
//
// The four ways to change a picture used to be four buttons squeezed into one
// row, which overlapped on a phone and in the computer's narrow column, with a
// paragraph of small print under them. They are a two-by-two grid now, each
// with its whole description, and what to type is said in one line at the
// field it is about.

import { useState, type ReactNode } from 'react'
import { ChevronDown, Lasso, Pencil, Search, X } from 'lucide-react'
import type { HoldMode, ImageCapabilities } from '../../../hooks/useImages'
import { Choices, StepHead, SwitchRow } from './parts'

export interface EditModeOption<M extends string> { id: M; label: string; icon: ReactNode; hint: string }
interface Mask { url: string; coverage: number | null; what?: string }

export function EditSourceCard<M extends string>({
  source, modes, mode, onMode, mask, canFind, onMask, onUnmark, onOpen, onClear, children,
}: {
  source: { id: string; url: string; prompt: string }
  modes: EditModeOption<M>[]
  mode: M
  onMode: (m: M) => void
  mask: Mask | null
  /** Whether a part can be found from words as well as painted. */
  canFind: boolean
  /** Open the mask editor. */
  onMask: () => void
  onUnmark: () => void
  onOpen: () => void
  /** Back to drawing from scratch. */
  onClear: () => void
  children?: ReactNode
}) {
  return (
    <div className="flex flex-col gap-3 rounded-2xl bg-pink-500/[0.08] border border-pink-400/30 p-3 shrink-0">
      <div className="flex items-center gap-3">
        <button type="button" onClick={onOpen} aria-label="Look at the picture"
          className="relative w-20 h-20 shrink-0 rounded-xl overflow-hidden border border-hairline active:scale-95 transition-transform">
          <img src={source.url} alt={source.prompt} className="w-full h-full object-cover" />
        </button>
        <div className="min-w-0 flex-1">
          <span className="text-[14px] text-pink-200 font-semibold">Changing this picture</span>
          <p className="text-[14px] text-white/60 leading-snug line-clamp-2 mt-0.5">{source.prompt}</p>
        </div>
        <button type="button" onClick={onClear} aria-label="Stop changing it and draw from scratch"
          className="w-12 h-12 shrink-0 self-start rounded-full bg-white/10 flex items-center justify-center text-white/70 active:scale-90">
          <X size={18} />
        </button>
      </div>

      {/* Hidden when there is only one way: one option is not a decision. */}
      {modes.length > 1 && (
        <div role="radiogroup" aria-label="How to change it" className="grid grid-cols-2 gap-2">
          {modes.map(m => (
            <button
              key={m.id}
              type="button"
              role="radio"
              aria-checked={mode === m.id}
              onClick={() => onMode(m.id)}
              className={`min-h-[68px] rounded-xl px-3 py-2.5 flex flex-col items-start gap-1 text-left border
                          active:scale-[0.98] transition-colors ${
                mode === m.id ? 'bg-pink-500/25 text-white border-pink-400/45' : 'bg-white/5 text-white/75 border-transparent'}`}
            >
              <span className="flex items-center gap-2 text-[14px] font-semibold leading-tight">
                <span className={`shrink-0 ${mode === m.id ? 'text-pink-200' : 'text-white/50'}`}>{m.icon}</span>
                {m.label}
              </span>
              <span className={`text-[13px] leading-snug ${mode === m.id ? 'text-white/70' : 'text-white/50'}`}>{m.hint}</span>
            </button>
          ))}
        </div>
      )}

      {/* The marked part: its outline on the picture, how much it covers, and
          one button that says what a tap does. */}
      {mode === 'part' && (mask ? (
        <div className="flex items-center gap-3 rounded-xl bg-black/30 border border-hairline p-2">
          <button type="button" onClick={onMask} aria-label="Edit the marked part"
            className="relative w-16 h-16 shrink-0 rounded-lg overflow-hidden border border-hairline active:scale-95">
            {/* Stretched, both of them, so the outline sits where it belongs
                whatever the picture's shape. */}
            <img src={source.url} alt="" className="absolute inset-0 w-full h-full opacity-70" />
            <span aria-hidden className="absolute inset-0" style={{
              backgroundColor: 'rgba(244,114,182,0.75)',
              WebkitMaskImage: `url(${mask.url})`, maskImage: `url(${mask.url})`,
              WebkitMaskSize: '100% 100%', maskSize: '100% 100%',
              // The file is white on opaque black: read it by brightness, or
              // the whole thumbnail is tinted.
              maskMode: 'luminance',
            }} />
          </button>
          <div className="min-w-0 flex-1">
            <div className="text-[14px] text-white font-semibold">{mask.what ? `Found “${mask.what}”` : 'Part marked'}</div>
            <div className="text-[13px] text-white/55 leading-snug">
              {mask.coverage !== null ? `${Math.max(1, Math.round(mask.coverage * 100))}% of the picture. ` : ''}The rest stays the same.
            </div>
          </div>
          <button type="button" onClick={onMask} aria-label="Adjust the marked part"
            className="w-12 h-12 shrink-0 rounded-xl bg-white/10 flex items-center justify-center text-white/75 active:scale-95">
            <Pencil size={17} />
          </button>
          <button type="button" onClick={onUnmark} aria-label="Unmark"
            className="w-12 h-12 shrink-0 rounded-xl bg-white/5 flex items-center justify-center text-white/60 active:scale-95">
            <X size={17} />
          </button>
        </div>
      ) : (
        <button type="button" onClick={onMask}
          className="h-14 rounded-xl flex items-center justify-center gap-2 text-[15px] font-semibold
                     bg-pink-500/25 text-white border border-pink-400/45 active:scale-[0.98]">
          {canFind ? <Search size={17} /> : <Lasso size={17} />}
          {canFind ? 'Find or paint the part' : 'Paint the part'}
        </button>
      ))}
      {children}
    </div>
  )
}

export interface Hold { mode: HoldMode; strength: number; detail: 'fine' | 'normal' | 'coarse' }

// How firmly the original's structure is imposed, as three words. The numbers
// are the ones Settings' stepper reaches; these are the three anybody wants.
const HOLD_STRENGTHS = [
  { id: 'loose', label: 'Loose',    hint: 'Follows them loosely.', value: 0.35 },
  { id: 'mid',   label: 'Balanced', hint: 'Follows them closely, with some room.', value: 0.6 },
  { id: 'firm',  label: 'Firm',     hint: 'Follows them exactly.', value: 0.8 },
]
const HOLD_HINTS: Record<HoldMode, string> = {
  lines: 'Every outline stays, clothes included. Best for a new colour or material.',
  body:  'The body stays, its old outlines can go. Best for taking off or swapping clothes.',
  pose:  'Only the limbs stay put. Everything worn can change.',
}

export function EditStrengthCard({ strengths, strength, onStrength, capabilities, keepPose, onKeepPose, hold, onHold }: {
  strengths: { id: string; label: string; hint: string }[]
  strength: string
  onStrength: (id: string) => void
  capabilities: ImageCapabilities
  keepPose: boolean
  onKeepPose: (on: boolean) => void
  hold: Hold
  onHold: (patch: Partial<Hold>) => void
}) {
  // The three hold settings fold away: on or off is the decision most changes
  // need, and open they were taller than the rest of the card together.
  const [open, setOpen] = useState(false)
  const modeName = hold.mode === 'lines' ? 'Lines' : hold.mode === 'body' ? 'Body' : 'Pose'
  const firm = HOLD_STRENGTHS.find(s => Math.abs(hold.strength - s.value) < 0.08)
  const missing = (['lines', 'body', 'pose'] as const).some(m => !capabilities.holdModes[m])
  return (
    <div className="flex flex-col gap-3 shrink-0 rounded-2xl bg-white/[0.03] border border-hairline p-3">
      <StepHead>How much to change</StepHead>
      <Choices label="How much to change" options={strengths} value={strength} onChange={onStrength} />

      {capabilities.structure && (
        <div className="flex flex-col gap-2.5 border-t border-white/[0.08] pt-2">
          <SwitchRow on={keepPose} onChange={onKeepPose} title="Keep the pose and shapes"
            hint={keepPose ? 'Arms, hands and shoulders stay where they are.' : 'The pose may change too.'} />
          {keepPose && (
            <>
              <button type="button" onClick={() => setOpen(o => !o)} aria-expanded={open}
                className="h-11 -mx-1 px-1 rounded-lg flex items-center gap-2 text-[14px] text-white/70 active:bg-white/5">
                What to hold
                <span className="text-white/50 truncate">· {modeName}, {firm ? firm.label.toLowerCase() : `${Math.round(hold.strength * 100)}%`}</span>
                <ChevronDown size={16} className={`ml-auto text-white/50 transition-transform ${open ? 'rotate-180' : ''}`} />
              </button>
              {open && (
                <div className="flex flex-col gap-3">
                  <Choices<HoldMode> label="What to hold" value={hold.mode} onChange={mode => onHold({ mode })}
                    options={(['lines', 'body', 'pose'] as const).map(m => ({
                      id: m, label: m === 'lines' ? 'Lines' : m === 'body' ? 'Body' : 'Pose',
                      disabled: !capabilities.holdModes[m],
                    }))}
                    hint={HOLD_HINTS[hold.mode] + (missing ? ' The crossed-out ones need the comfyui_controlnet_aux pack on the image server.' : '')} />
                  <Choices label="How firmly" value={firm?.id ?? null}
                    onChange={id => onHold({ strength: HOLD_STRENGTHS.find(s => s.id === id)!.value })}
                    options={HOLD_STRENGTHS} />
                  {hold.mode === 'lines' && (
                    <Choices label="Line detail" value={hold.detail} onChange={detail => onHold({ detail })}
                      options={[
                        { id: 'fine', label: 'Fine lines' }, { id: 'normal', label: 'Normal' }, { id: 'coarse', label: 'Coarse' },
                      ]}
                      hint="Coarse lets folds and patterns move." />
                  )}
                  <span className="text-[13px] text-white/50">For this picture only. The default is in Settings, Drawing.</span>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  )
}
