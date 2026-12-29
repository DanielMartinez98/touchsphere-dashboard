/**
 * How Settings is found and moved around in, on every screen it runs on.
 *
 * It was four rows of chips across the top: about 280px of every screen spent
 * on navigation before any setting showed, and on a phone each row ran off the
 * right edge with nothing saying what was hidden there (Memory, Schedule, AI
 * models). Two shapes replace it, picked by width and nothing else:
 *
 *  - Narrow (a phone, the 720px kiosk): a phone's own settings screen. A list
 *    of every page, grouped, each row with its icon, its name and one line of
 *    what is inside; tapping one opens it full width with "‹ Settings" back.
 *  - Wide (a computer, from 1024px): the same list as a sidebar beside the
 *    open page, so moving between pages is one tap and the page gets the room.
 *
 * Both have a find field, because seventeen pages is enough that "where was
 * the bedtime alert" is a real question; it matches names, the line under each
 * and a few extra words per page.
 */
import { useState } from 'react'
import { ChevronRight, Search, X as XIcon, type LucideIcon } from 'lucide-react'
import { TouchInput } from '../TouchInput'

export interface NavPage<Id extends string = string> {
  id:     Id
  group:  string
  label:  string
  icon:   LucideIcon
  /** One line: what the settings on this page do. */
  about:  string
  /** Tile colour, as a CSS colour. */
  tint:   string
  /** More words the find field matches. */
  words?: string
}

function matches(p: NavPage, q: string): boolean {
  const hay = `${p.label} ${p.group} ${p.about} ${p.words ?? ''}`.toLowerCase()
  return q.toLowerCase().split(/\s+/).filter(Boolean).every(w => hay.includes(w))
}

/** The coloured square every page carries, here and on its own header. */
export function PageTile({ page, size = 36 }: { page: NavPage; size?: number }) {
  const Icon = page.icon
  return (
    <span
      className="shrink-0 rounded-[10px] flex items-center justify-center text-white"
      style={{ width: size, height: size, background: page.tint, boxShadow: 'inset 0 1px 0 rgb(255 255 255 / 0.25)' }}
    >
      <Icon size={Math.round(size * 0.52)} strokeWidth={2.2} />
    </span>
  )
}

export function SettingsNav<Id extends string>({ pages, groups, current, onPick, compact }: {
  pages:   NavPage<Id>[]
  groups:  readonly string[]
  /** The open page, highlighted; null on the narrow list, where none is open. */
  current: Id | null
  onPick:  (id: Id) => void
  /** The sidebar: no line under each name, tighter rows. */
  compact?: boolean
}) {
  const [q, setQ] = useState('')
  const found = q.trim() ? pages.filter(p => matches(p, q.trim())) : null

  const row = (p: NavPage<Id>) => {
    const on = p.id === current
    return (
      <li key={p.id}>
        <button
          type="button"
          onClick={() => onPick(p.id)}
          aria-current={on ? 'page' : undefined}
          className={`w-full flex items-center gap-3 text-left transition-colors active:bg-white/[0.08] ${
            compact ? 'min-h-12 px-2.5 py-1.5 rounded-xl' : 'min-h-[64px] pl-3 pr-2 py-2.5'
          } ${on ? 'bg-cyan-500/[0.16]' : ''}`}
        >
          <PageTile page={p} size={compact ? 30 : 36} />
          <span className="min-w-0 flex-1 flex items-center gap-2">
            <span className="min-w-0 flex-1">
              <span className={`block font-medium ${on ? 'text-white' : 'text-white/85'} ${compact ? 'text-[14.5px]' : 'text-[16px]'}`}>
                {p.label}
              </span>
              {!compact && (
                <span className="text-[13px] text-white/45 leading-snug mt-0.5 line-clamp-2">{p.about}</span>
              )}
            </span>
            {!compact && <ChevronRight size={18} className="text-white/25 shrink-0" />}
          </span>
        </button>
      </li>
    )
  }

  const list = (items: NavPage<Id>[]) => (
    <ul className={compact ? 'space-y-0.5' : 'set-card overflow-hidden divide-y divide-white/[0.07]'}>
      {items.map(row)}
    </ul>
  )

  return (
    <div className={compact ? 'space-y-4' : 'space-y-6'}>
      <label className={`flex items-center gap-2 rounded-xl bg-white/[0.07] border border-white/[0.08] px-3 ${compact ? 'h-11' : 'h-12'}`}>
        <Search size={16} className="text-white/40 shrink-0" />
        <TouchInput
          value={q}
          onChange={setQ}
          placeholder="Find a setting"
          ariaLabel="Find a setting"
          className="flex-1 min-w-0 bg-transparent text-[15px] text-white placeholder:text-white/35 outline-none h-full"
        />
        {q && (
          <button type="button" onClick={() => setQ('')} aria-label="Clear"
            className="w-9 h-9 -mr-1.5 rounded-full flex items-center justify-center text-white/45 active:bg-white/10">
            <XIcon size={16} />
          </button>
        )}
      </label>

      {found ? (
        found.length ? list(found) : (
          <p className="text-[14px] text-white/45 px-1">Nothing matches “{q.trim()}”.</p>
        )
      ) : groups.map(g => {
        const items = pages.filter(p => p.group === g)
        if (!items.length) return null
        return (
          <section key={g} className={compact ? 'space-y-1' : 'space-y-2'}>
            <h3 className={`set-label ${compact ? 'px-2.5' : 'px-3'}`}>{g}</h3>
            {list(items)}
          </section>
        )
      })}
    </div>
  )
}
