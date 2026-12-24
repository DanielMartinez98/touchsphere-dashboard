// The pieces the Draw panel's screens share (editing, Animate, the mask
// editor), so a choice looks and reads the same wherever it is made: a short
// heading in plain words, a row of equal choices with one sentence under it
// about the one that is picked, and one kind of switch.

import type { ReactNode } from 'react'

/** A heading, numbered when the screen is a sequence of steps. */
export function StepHead({ n, children, aside }: { n?: number; children: ReactNode; aside?: ReactNode }) {
  return (
    <div className="flex items-center gap-2 text-[14px] font-semibold text-white/80">
      {n !== undefined && (
        <span className="w-6 h-6 shrink-0 rounded-full bg-white/10 text-[13px] flex items-center justify-center text-white/75">{n}</span>
      )}
      <span className="min-w-0 flex-1">{children}</span>
      {aside && <span className="shrink-0 font-normal text-[13px] text-white/50">{aside}</span>}
    </div>
  )
}

/** Equal choices in one row. The hint shown is the picked one's, so the buttons stay one word. */
export function Choices<T extends string | number>({ options, value, onChange, label, hint }: {
  options: { id: T; label: string; hint?: string; disabled?: boolean }[]
  value: T | null
  onChange: (id: T) => void
  label: string
  /** Overrides the picked option's own hint. */
  hint?: ReactNode
}) {
  const said = hint ?? options.find(o => o.id === value)?.hint
  return (
    <div className="flex flex-col gap-1.5">
      <div role="radiogroup" aria-label={label} className="flex gap-1.5">
        {options.map(o => (
          <button
            key={o.id}
            type="button"
            role="radio"
            aria-checked={value === o.id}
            disabled={o.disabled}
            onClick={() => onChange(o.id)}
            className={`flex-1 min-w-0 h-12 rounded-xl px-1 text-[14px] font-semibold border transition-colors active:scale-95 ${
              o.disabled ? 'bg-white/[0.03] text-white/25 border-transparent line-through'
              : value === o.id ? 'bg-pink-500/25 text-white border-pink-400/45'
              : 'bg-white/5 text-white/65 border-transparent'}`}
          >
            {o.label}
          </button>
        ))}
      </div>
      {said && <span className="text-[13px] text-white/55 leading-snug">{said}</span>}
    </div>
  )
}

/** On or off, with a sentence saying what each means. */
export function SwitchRow({ on, onChange, title, hint, icon }: {
  on: boolean
  onChange: (on: boolean) => void
  title: string
  hint?: ReactNode
  icon?: ReactNode
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      onClick={() => onChange(!on)}
      className="w-full min-h-12 flex items-center gap-3 text-left active:scale-[0.99] transition-transform"
    >
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5 text-[15px] font-semibold text-white/90">{icon}{title}</span>
        {hint && <span className="block text-[13px] text-white/55 leading-snug mt-0.5">{hint}</span>}
      </span>
      <span className={`w-12 h-7 shrink-0 rounded-full p-0.5 flex transition-colors ${
        on ? 'bg-pink-500/80 justify-end' : 'bg-white/15 justify-start'}`}>
        <span className="w-6 h-6 rounded-full bg-white shadow" />
      </span>
    </button>
  )
}
