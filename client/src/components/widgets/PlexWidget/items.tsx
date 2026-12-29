/* eslint-disable react-refresh/only-export-components -- helpers live beside the components that use them */
// The pieces every library view is built from: how an item is titled, how far
// through it the viewer is, and the three ways it is drawn — a poster, a grid
// of posters, a landscape row. Shared by the browse layer, the library pages
// and the item page, so a film looks the same wherever it turns up.

import { createPortal } from 'react-dom'
import { Check, Play, Tv, X } from 'lucide-react'
import { openPlexPlayer, plexArt, plexImg, type PlexItem } from '../../../hooks/usePlex'
import { setPlexColumns, usePinchColumns, usePlexColumns } from '../../../hooks/useGalleryColumns'
import { ColumnSlider } from '../../ColumnSlider'

export const ACCENT = '#e5a00d'

/** "1.4 GB" — the size of a file or a release, the way a download page prints it. */
export function fmtBytes(b: number): string {
  if (b >= 1e12) return `${(b / 1e12).toFixed(2)} TB`
  if (b >= 1e9) return `${(b / 1e9).toFixed(1)} GB`
  if (b >= 1e6) return `${Math.round(b / 1e6)} MB`
  return `${Math.round(b / 1e3)} kB`
}

/** "3h old" / "12d old" / "2y old" — how long ago a release was posted. */
export function fmtAgeHours(h: number): string {
  if (h < 1) return 'just posted'
  if (h < 48) return `${Math.round(h)}h old`
  const d = h / 24
  if (d < 60) return `${Math.round(d)}d old`
  if (d < 730) return `${Math.round(d / 30)}mo old`
  return `${(d / 365).toFixed(1).replace(/\.0$/, '')}y old`
}

export function itemTitle(i: PlexItem): string {
  if (i.type === 'episode') {
    const se = i.parentIndex !== undefined && i.index !== undefined ? `S${i.parentIndex}E${i.index} · ` : ''
    return `${se}${i.title}`
  }
  return i.title
}

export function itemSubtitle(i: PlexItem): string {
  if (i.type === 'episode') return i.grandparentTitle ?? ''
  if (i.type === 'season') return i.parentTitle ?? ''
  const bits: string[] = []
  if (i.year) bits.push(String(i.year))
  if (i.type === 'show' && i.leafCount) bits.push(`${i.leafCount} episodes`)
  if (i.type === 'movie' && i.duration) bits.push(`${Math.round(i.duration / 60000)} min`)
  return bits.join(' · ')
}

export function progressOf(i: PlexItem): number {
  if (i.type === 'show' || i.type === 'season') return i.leafCount ? (i.viewedLeafCount ?? 0) / i.leafCount : 0
  if (i.viewOffset && i.duration) return i.viewOffset / i.duration
  return i.viewCount ? 1 : 0
}

export function Poster({ item, w = 120 }: { item: PlexItem; w?: number }) {
  const src = plexImg(item.thumb ?? item.art, w * 2)
  return src
    ? <img src={src} alt="" loading="lazy" className="w-full h-full object-cover" />
    : <div className="w-full h-full bg-gradient-to-br from-white/15 to-white/5 flex items-center justify-center"><Tv size={28} className="text-white/30" /></div>
}

/** One poster with its progress bar and watched tick — the cell of a grid or a strip. */
export function PosterCell({ item, onOpen, className = '' }: { item: PlexItem; onOpen: (key: string) => void; className?: string }) {
  const p = progressOf(item)
  return (
    <button type="button" onClick={() => onOpen(item.key)} className={`text-left active:scale-95 transition-transform ${className}`}>
      <div className="relative aspect-[2/3] rounded-xl overflow-hidden border border-hairline bg-white/5">
        <Poster item={item} />
        {p > 0 && p < 1 && <div className="absolute bottom-0 left-0 h-1 bg-[#e5a00d]" style={{ width: `${p * 100}%` }} />}
        {p >= 1 && <span className="absolute top-1.5 right-1.5 w-6 h-6 rounded-full bg-black/60 flex items-center justify-center"><Check size={14} className="text-white" /></span>}
      </div>
      <p className="mt-1.5 text-[13px] text-white leading-tight line-clamp-2">{itemTitle(item)}</p>
      <p className="text-[12px] text-ink-dim leading-tight line-clamp-1">{itemSubtitle(item)}</p>
    </button>
  )
}

/**
 * Always `columns` across — a per-device setting shared by every poster grid
 * in the corner (see useGalleryColumns), changed with the chips beside a grid's
 * heading or by pinching the grid. It was hard-coded to three, which is right
 * on the 7" kiosk and wrong on everything else.
 */
export function PosterGrid({ items, onOpen }: { items: PlexItem[]; onOpen: (key: string) => void }) {
  const columns = usePlexColumns()
  const pinch = usePinchColumns(columns, setPlexColumns)
  return (
    <div className="grid gap-3" style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }} {...pinch}>
      {items.map(i => <PosterCell key={i.key} item={i} onOpen={onOpen} />)}
    </div>
  )
}

/** The slider for the grid above, in the corner's amber. */
export function PlexColumnSlider() {
  const columns = usePlexColumns()
  return <ColumnSlider value={columns} onChange={setPlexColumns} accent="amber" />
}

/** A landscape row: for episodes and continue-watching, where the title carries more than the art. */
export function Row({ item, onOpen, trailing, detail }: { item: PlexItem; onOpen: (key: string) => void; trailing?: React.ReactNode; detail?: React.ReactNode }) {
  const p = progressOf(item)
  return (
    <div className="flex items-center gap-3 rounded-2xl bg-white/5 border border-hairline overflow-hidden">
      <button type="button" onClick={() => onOpen(item.key)} className="flex items-center gap-3 flex-1 min-w-0 text-left p-2 active:bg-white/10">
        <div className="relative w-14 h-[84px] rounded-lg overflow-hidden shrink-0 bg-white/5">
          <Poster item={item} w={56} />
          {p > 0 && p < 1 && <div className="absolute bottom-0 left-0 h-1 bg-[#e5a00d]" style={{ width: `${p * 100}%` }} />}
        </div>
        <div className="min-w-0 flex-1">
          {item.type !== 'episode' && item.type !== 'season' && itemSubtitle(item) && <p className="text-[12px] text-white/55 line-clamp-1">{itemSubtitle(item)}</p>}
          <p className="text-[15px] text-white font-semibold leading-snug line-clamp-2">{itemTitle(item)}</p>
          {item.type === 'season' && item.leafCount ? (
            <p className="text-[12px] text-white/55 mt-0.5">{item.viewedLeafCount ?? 0} of {item.leafCount} watched</p>
          ) : null}
          {item.viewOffset && item.duration ? (
            <p className="text-[12px] text-[#e5a00d]/90 mt-0.5">{Math.round((item.duration - item.viewOffset) / 60000)} min left</p>
          ) : item.viewCount && item.type === 'episode' ? <p className="text-[12px] text-white/45 mt-0.5 flex items-center gap-1"><Check size={12} />Watched</p> : null}
          {detail && <div className="mt-1">{detail}</div>}
        </div>
      </button>
      {trailing}
    </div>
  )
}

/**
 * A section heading. The old ones were 11px at 40% white, which on the kiosk
 * at arm's length read as a smudge; this is the size and contrast the Draw
 * redesign settled on.
 */
export function Heading({ children, className = '' }: { children: React.ReactNode; className?: string }) {
  return <h3 className={`text-[13px] uppercase tracking-widest text-white/55 font-semibold flex items-center gap-1.5 ${className}`}>{children}</h3>
}

/** What to call an item when it is handed to the player. */
export function playTitle(i: PlexItem): string {
  return i.type === 'episode' ? `${i.grandparentTitle ?? ''} ${itemTitle(i)}`.trim() : i.title
}

/**
 * One "continue watching" card: the landscape art, how far in, and a Play
 * button that resumes without opening the page first. The old rows were tall
 * and only opened the item, so picking something back up was two taps and
 * three of them filled the kiosk's first screen.
 */
export function ContinueCard({ item, onOpen, className = '' }: { item: PlexItem; onOpen: (key: string) => void; className?: string }) {
  const p = progressOf(item)
  const art = plexArt(item.type === 'episode' ? (item.thumb ?? item.art ?? item.grandparentArt) : (item.art ?? item.thumb), 480)
  const left = item.viewOffset && item.duration ? Math.round((item.duration - item.viewOffset) / 60000) : 0
  return (
    <div className={`relative rounded-2xl overflow-hidden bg-white/5 border border-hairline ${className}`}>
      <button type="button" onClick={() => onOpen(item.key)} className="block w-full text-left active:opacity-80">
        <div className="relative aspect-video bg-white/5">
          {art ? <img src={art} alt="" loading="lazy" className="w-full h-full object-cover" /> : <Poster item={item} />}
          <div className="absolute inset-0 bg-gradient-to-t from-black/85 via-black/10 to-transparent" />
          {p > 0 && p < 1 && (
            <div className="absolute bottom-0 inset-x-0 h-1.5 bg-white/20">
              <div className="h-full bg-[#e5a00d]" style={{ width: `${p * 100}%` }} />
            </div>
          )}
        </div>
        <div className="px-3 pt-2 pb-3 pr-16">
          <p className="text-[12px] text-white/55 line-clamp-1">{item.type === 'episode' ? item.grandparentTitle : itemSubtitle(item)}</p>
          <p className="text-[15px] text-white font-semibold leading-snug line-clamp-1">{itemTitle(item)}</p>
          {left > 0 && <p className="text-[12px] text-white/55">{left} min left</p>}
        </div>
      </button>
      <button type="button" aria-label={`Play ${itemTitle(item)}`}
        onClick={() => openPlexPlayer({ key: item.key, title: playTitle(item) })}
        className="absolute right-3 bottom-3 w-12 h-12 rounded-full text-black flex items-center justify-center active:scale-90 shadow-lg"
        style={{ background: ACCENT }}>
        <Play size={20} fill="currentColor" className="ml-0.5" />
      </button>
    </div>
  )
}

/**
 * A bottom sheet on a phone and the kiosk, a centred dialog on a computer —
 * the shape the Draw tab's model picker uses. Portaled to the body so it
 * covers the whole panel, not just the scroll box it was opened from, and so
 * the thing it asks about is never off screen while it asks.
 */
export function PlexSheet({ title, icon, onClose, children, footer }: {
  title: string; icon?: React.ReactNode; onClose: () => void; children: React.ReactNode; footer?: React.ReactNode
}) {
  return createPortal(
    <div className="fixed inset-0 z-[9150] flex items-end sm:items-center justify-center bg-black/70" onClick={onClose}>
      <div role="dialog" aria-label={title} onClick={e => e.stopPropagation()}
        className="w-full sm:max-w-lg max-h-[85vh] flex flex-col rounded-t-3xl sm:rounded-3xl bg-zinc-900 border border-hairline"
        style={{ paddingBottom: 'max(1rem, env(safe-area-inset-bottom))' }}>
        <div className="flex items-center gap-2 px-4 pt-4 pb-2 shrink-0">
          {icon}
          <h3 className="text-[17px] font-semibold text-white flex-1 min-w-0 truncate">{title}</h3>
          <button type="button" onClick={onClose} aria-label="Close"
            className="w-11 h-11 rounded-full bg-white/10 flex items-center justify-center text-white/70 active:scale-90">
            <X size={18} />
          </button>
        </div>
        <div className="overflow-y-auto px-4 pb-2 flex flex-col gap-2 min-h-0">{children}</div>
        {footer && <div className="px-4 pt-2 flex gap-2 shrink-0">{footer}</div>}
      </div>
    </div>,
    document.body,
  )
}

/** One choice in a sheet: a full-width row with a tick on the chosen one. */
export function SheetRow({ on, label, hint, icon, onPick }: { on: boolean; label: string; hint?: string; icon?: React.ReactNode; onPick: () => void }) {
  return (
    <button type="button" onClick={onPick}
      className={`w-full min-h-[52px] rounded-xl px-3 py-2 flex items-center gap-3 text-left border active:scale-[0.99] ${
        on ? 'bg-[#e5a00d]/15 border-[#e5a00d]/40 text-white' : 'bg-white/5 border-transparent text-white/80'}`}>
      {icon}
      <span className="min-w-0 flex-1">
        <span className="block text-[15px] font-semibold truncate">{label}</span>
        {hint && <span className="block text-[12px] text-white/50 truncate">{hint}</span>}
      </span>
      {on && <Check size={18} className="text-[#e5a00d] shrink-0" />}
    </button>
  )
}

/** A segmented switch, amber when on: Draw's tab control in this corner's colour. */
export function Segmented<T extends string>({ value, options, onChange, label, full = false }: {
  value: T; options: { id: T; label: React.ReactNode }[]; onChange: (v: T) => void; label: string; full?: boolean
}) {
  return (
    <div role="tablist" aria-label={label} className={`flex p-1 gap-1 rounded-2xl bg-white/5 border border-hairline ${full ? 'w-full' : ''}`}>
      {options.map(o => (
        <button key={o.id} type="button" role="tab" aria-selected={value === o.id} onClick={() => onChange(o.id)}
          className={`${full ? 'flex-1' : ''} h-11 px-4 rounded-xl text-[14px] font-semibold flex items-center justify-center gap-1.5 transition-colors ${
            value === o.id ? 'bg-[#e5a00d]/20 text-white border border-[#e5a00d]/45' : 'text-white/60 border border-transparent'}`}>
          {o.label}
        </button>
      ))}
    </div>
  )
}
