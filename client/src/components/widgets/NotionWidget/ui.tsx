// Small pieces every Tasks view draws, in the Draw tab's 2026-12 style: one
// segmented control (a quiet track, the chosen option in the corner's own
// green with a border), one section label (13px, readable at arm's length on
// the kiosk rather than the old 35% white) and one bottom sheet.
import type { ReactNode } from 'react'
import { X } from 'lucide-react'

export function Segmented<T extends string>({
  value, options, onChange, label, size = 'md',
}: {
  value:    T
  options:  { id: T; label: ReactNode }[]
  onChange: (v: T) => void
  label:    string
  size?:    'md' | 'sm'
}) {
  return (
    <div role="tablist" aria-label={label} className="flex p-1 rounded-2xl bg-white/5 border border-hairline">
      {options.map(o => (
        <button key={o.id} type="button" role="tab" aria-selected={value === o.id} onClick={() => onChange(o.id)}
          className={`flex-1 min-w-0 ${size === 'sm' ? 'h-10 px-2.5 sm:px-3' : 'h-11 px-2 sm:px-4'} rounded-xl text-[14px] font-semibold whitespace-nowrap
            flex items-center justify-center gap-1.5 transition-colors border
            ${value === o.id ? 'bg-green-500/20 text-white border-green-400/40' : 'text-white/60 border-transparent active:bg-white/[0.07]'}`}>
          {o.label}
        </button>
      ))}
    </div>
  )
}

export function SectionLabel({ children, tone = 'plain', count, right }: {
  children: ReactNode
  tone?:    'plain' | 'red' | 'amber' | 'green'
  count?:   number
  right?:   ReactNode
}) {
  const color = tone === 'red' ? 'text-red-300' : tone === 'amber' ? 'text-amber-200' : tone === 'green' ? 'text-green-300' : 'text-white/60'
  return (
    <div className="flex items-center gap-2 px-1 pt-2">
      <span className={`text-[13px] font-semibold uppercase tracking-widest ${color}`}>{children}</span>
      {count !== undefined && <span className="text-[13px] text-white/45 tabular-nums">{count}</span>}
      {right && <span className="ml-auto">{right}</span>}
    </div>
  )
}

/**
 * A sheet pinned to the bottom of the screen (fixed, for the reason TaskSheet
 * gives: an absolute sheet under a long list opens below the fold), centred and
 * narrower on a wide screen.
 */
export function Sheet({ title, onClose, children, footer }: {
  title:    ReactNode
  onClose:  () => void
  children: ReactNode
  footer?:  ReactNode
}) {
  return (
    <div className="fixed inset-0 z-[9050] flex flex-col justify-end lg:justify-center lg:items-center lg:p-6">
      <div className="absolute inset-0 bg-black/60" onClick={onClose} />
      <div className="relative bg-[#0e1117] border border-white/10 rounded-t-3xl lg:rounded-3xl w-full max-w-xl max-h-[88vh] flex flex-col kb-room">
        <div className="flex items-center gap-3 px-5 pt-4 pb-2 shrink-0">
          <h3 className="text-lg font-semibold text-white flex-1 min-w-0 truncate">{title}</h3>
          <button type="button" onClick={onClose} aria-label="Close"
            className="w-11 h-11 rounded-full bg-white/[0.07] text-white/70 flex items-center justify-center active:scale-90"><X size={20} /></button>
        </div>
        <div className="overflow-y-auto px-5 pb-5 flex flex-col gap-5">{children}</div>
        {footer && <div className="shrink-0 px-5 pt-3 border-t border-white/[0.06]" style={{ paddingBottom: 'max(1rem, env(safe-area-inset-bottom))' }}>{footer}</div>}
      </div>
    </div>
  )
}
