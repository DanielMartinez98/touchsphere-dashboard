// The pieces the Clock, Calendar and Weather tabs are drawn from, so the three
// read as one panel and as siblings of the Draw tab: a titled section, the one
// card surface, and the one segmented switch. Touch rules as everywhere — no
// hover-only affordances, nothing under 13px, 44px targets or bigger.

import type { ReactNode } from 'react'

/** A titled group. The title is small caps; `action` sits on its right. */
export function Section({ title, icon, action, children, className = '' }: {
  title: ReactNode
  icon?: ReactNode
  action?: ReactNode
  children?: ReactNode
  className?: string
}) {
  return (
    <section className={`flex flex-col gap-2 min-w-0 ${className}`}>
      <div className="flex items-center gap-2 min-h-[2.25rem] px-1">
        <h3 className="flex items-center gap-1.5 text-[13px] uppercase tracking-widest font-semibold text-white/55">
          {icon}{title}
        </h3>
        {action && <div className="ml-auto flex items-center gap-2">{action}</div>}
      </div>
      {children}
    </section>
  )
}

/** The one surface. */
export function Card({ children, className = '' }: { children: ReactNode; className?: string }) {
  return (
    <div className={`rounded-2xl bg-white/[0.03] border border-hairline ${className}`}>
      {children}
    </div>
  )
}

/** A row of choices where exactly one is on — the Draw tab's switch. */
export function Segmented<T extends string>({ value, options, onChange, label, size = 'md', className = '' }: {
  value: T
  options: { id: T; label: ReactNode; icon?: ReactNode; badge?: number }[]
  onChange: (v: T) => void
  label: string
  size?: 'md' | 'lg'
  className?: string
}) {
  const h = size === 'lg' ? 'h-12' : 'h-11'
  return (
    <div role="tablist" aria-label={label} className={`flex p-1 gap-1 rounded-2xl bg-white/5 border border-hairline ${className}`}>
      {options.map(o => (
        <button
          key={o.id}
          type="button"
          role="tab"
          aria-selected={value === o.id}
          onClick={() => onChange(o.id)}
          className={`flex-1 ${h} px-3 rounded-xl text-[14px] font-semibold flex items-center justify-center gap-1.5
                      whitespace-nowrap transition-colors active:scale-95 ${
            value === o.id
              ? 'bg-yellow-400/20 text-white border border-yellow-300/40'
              : 'text-white/55 border border-transparent'
          }`}
        >
          {o.icon}{o.label}
          {!!o.badge && (
            <span className="min-w-5 h-5 px-1.5 rounded-full bg-yellow-400/80 text-black text-[12px] font-bold flex items-center justify-center">
              {o.badge}
            </span>
          )}
        </button>
      ))}
    </div>
  )
}

/** A quiet secondary button. */
export function GhostButton({ children, onClick, disabled, label, className = '' }: {
  children: ReactNode
  onClick: () => void
  disabled?: boolean
  label?: string
  className?: string
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      className={`h-11 px-4 rounded-xl bg-white/5 border border-hairline text-[14px] font-semibold text-white/80
                  flex items-center justify-center gap-1.5 active:scale-95 active:bg-white/10 disabled:opacity-35 ${className}`}
    >
      {children}
    </button>
  )
}

