// The Watch / Play list, full screen.
//
// Redesigned 2026-12-24 the same way the Draw tab was (PR #77). What changed,
// and why:
//
// - One field finds AND adds. The list had an add field and no search, so the
//   only way to check whether something was already on it was to scroll, and a
//   duplicate was one tap away. Typing now narrows the list as you go, says
//   when the title is already there, and offers "Add" with the type spelled
//   out ("Game / Show / Movie"), where it used to be three unlabelled icons
//   with "show" silently preselected.
// - Every row has its next step on it. The status pill on a row looked like a
//   button and did nothing; it is now "Start" on something not started and
//   "Done" on something in progress, so the common change is one tap and the
//   sheet is only for the rest.
// - "Shuffle" was a button that scrambled a list already split into sections;
//   it is now one of three orders (Added, A–Z, Shuffled), and "Pick for me"
//   lands on a card that can start the pick, open its guide or roll again.
// - The type filter carries counts, and the counts of what's in progress / up
//   next / finished sit under the title instead of "N total".
// - Sheets are portalled and centred on a wide screen (the model sheet's
//   pattern) instead of a strip pinned to the bottom of a desktop window, and
//   on a computer the panel is two columns: finding and picking on the left,
//   kept in view, and the list on the right, two rows across when there is room.
// - Natural height, no inner scroller: Widget already scrolls the panel, and a
//   second scroll container is the nested-scroll dead zone Draw removed.
// - Text is 13px and up, where it had 11–12px labels on a kiosk read at arm's
//   length.

import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { motion } from 'framer-motion'
import {
  Dices, Star, Plus, X, Circle, Play, Check, ChevronDown, ChevronRight, Trash2, Undo2,
  Image as ImageIcon, Pencil, ListOrdered, Loader2, ListChecks, Search, ArrowDownAZ, Shuffle, Clock,
  RotateCcw,
} from 'lucide-react'
import type { ArtworkResult, GuideSummary, MediaItem, MediaStatus, MediaType } from '../../../types'
import { statusesFor } from '../../../types'
import { MediaTypeIcon } from './MediaTypeIcon'
import { MediaCover } from './MediaCover'
import { openGuide } from '../../../hooks/useGuideOverlay'
import { TouchKeyboard } from '../../TouchKeyboard'
import { useKeyboardMode } from '../../../hooks/useKeyboardMode'

const STATUS_LABEL: Record<MediaStatus, string> = {
  not_started: 'Not started',
  in_progress: 'In progress',
  done:        'Done',
  dropped:     'Dropped',
}

const STATUS_ICON: Record<MediaStatus, React.ReactElement> = {
  not_started: <Circle size={16} />,
  in_progress: <Play size={16} />,
  done:        <Check size={17} />,
  dropped:     <X size={16} />,
}

const STATUS_PILL_CLASS: Record<MediaStatus, string> = {
  not_started: 'bg-white/10 text-white/70',
  in_progress: 'bg-cyan-400/25 text-cyan-100',
  done:        'bg-emerald-500/25 text-emerald-200',
  dropped:     'bg-rose-500/20 text-rose-200',
}

const TYPES: MediaType[] = ['game', 'show', 'movie']
type Filter = 'all' | MediaType
type Order = 'added' | 'az' | 'shuffle'

const TYPE_LABEL: Record<MediaType, string> = { game: 'Game', show: 'Show', movie: 'Movie' }
const TYPE_PLURAL: Record<MediaType, string> = { game: 'Games', show: 'Shows', movie: 'Movies' }

// The corner's red, a step lighter so it reads on black. Inline rather than a
// theme token because it is this panel's identity, like pink is Draw's.
const RED = 'text-rose-300'

function stored<T extends string>(key: string, ok: readonly T[], fallback: T): T {
  try {
    const v = localStorage.getItem(key)
    return v && (ok as readonly string[]).includes(v) ? v as T : fallback
  } catch { return fallback }
}
function store(key: string, v: string) {
  try { localStorage.setItem(key, v) } catch { /* private mode: fine */ }
}

/** Lowercase, no accents, no punctuation: "Pokémon: Red" finds "pokemon red". */
function norm(s: string): string {
  return s.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
}

/** The one-tap next step for a row, or null when there isn't an obvious one. */
function nextStep(item: MediaItem): { status: MediaStatus; label: string; icon: React.ReactElement } | null {
  if (item.status === 'not_started') {
    // A movie has no "in progress" (MOVIE_STATUSES), so its next step is done.
    return item.type === 'movie'
      ? { status: 'done', label: 'Watched', icon: <Check size={17} /> }
      : { status: 'in_progress', label: 'Start', icon: <Play size={16} /> }
  }
  if (item.status === 'in_progress') return { status: 'done', label: 'Done', icon: <Check size={17} /> }
  return null
}

// ── Sheet ────────────────────────────────────────────────────────────────────
// Portalled to the body: a bottom sheet on a phone and the kiosk, a centred
// card on a wide screen. Above the expanded widget (9000), below the guide's
// window only in the sense that opening the guide closes the sheet first.

function Sheet({ label, onClose, children }: { label: string; onClose: () => void; children: React.ReactNode }) {
  return createPortal(
    <div className="fixed inset-0 z-[9150] flex items-end sm:items-center justify-center bg-black/70" onClick={onClose}>
      <div
        role="dialog"
        aria-label={label}
        onClick={e => e.stopPropagation()}
        className="w-full sm:max-w-lg max-h-[88vh] flex flex-col rounded-t-3xl sm:rounded-3xl bg-zinc-900 border border-hairline notion-sheet"
        style={{ paddingBottom: 'max(1rem, env(safe-area-inset-bottom))' }}
      >
        {children}
      </div>
    </div>,
    document.body,
  )
}

function SheetHead({ title, sub, onClose }: { title: string; sub?: string; onClose: () => void }) {
  return (
    <div className="flex items-center gap-3 px-5 pt-4 pb-3">
      <div className="min-w-0 flex-1">
        <h3 className="text-[17px] font-semibold text-white truncate">{title}</h3>
        {sub && <p className="text-[13px] text-white/55 mt-0.5 truncate">{sub}</p>}
      </div>
      <button type="button" onClick={onClose} aria-label="Close"
        className="w-11 h-11 shrink-0 rounded-full bg-white/10 text-white/70 flex items-center justify-center active:scale-90">
        <X size={18} />
      </button>
    </div>
  )
}

// ── Cover picker ─────────────────────────────────────────────────────────────
// The auto-match takes the provider's top hit, which is wrong often enough for
// ambiguous titles ("Dune", "The Office", numbered sequels). This sheet shows
// the other candidates so a bad guess is a two-tap fix rather than a dead end.

function CoverPicker({ item, onClose, onPick }: {
  item: MediaItem
  onClose: () => void
  onPick: (imageUrl: string) => void
}) {
  const [results, setResults] = useState<ArtworkResult[] | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let cancelled = false
    fetch(`/api/artwork/search?type=${item.type}&q=${encodeURIComponent(item.title)}`)
      .then(res => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        return res.json() as Promise<ArtworkResult[]>
      })
      .then(data => { if (!cancelled) setResults(data) })
      .catch(err => {
        console.error('[MediaList] cover search failed:', err)
        if (!cancelled) setFailed(true)
      })
    return () => { cancelled = true }
  }, [item.type, item.title])

  return (
    <Sheet label="Choose a cover" onClose={onClose}>
      <SheetHead title="Choose a cover" sub={item.title} onClose={onClose} />
      <div className="overflow-y-auto px-5 pb-3">
        {results === null && !failed && (
          <p className="text-white/55 text-[15px] text-center py-10 flex items-center justify-center gap-2">
            <Loader2 size={16} className="animate-spin" /> Searching…
          </p>
        )}
        {failed && <p className="text-white/55 text-[15px] text-center py-10">Couldn’t reach the artwork service</p>}
        {results?.length === 0 && <p className="text-white/55 text-[15px] text-center py-10">No artwork found for this title. Renaming it may help.</p>}
        {results && results.length > 0 && (
          <div className="grid grid-cols-3 sm:grid-cols-4 gap-3">
            {results.map(r => (
              <button key={r.id} type="button"
                onClick={() => { onPick(r.imageUrl); onClose() }}
                className="flex flex-col gap-1.5 active:scale-95 transition-transform text-left">
                <img src={r.imageUrl} alt="" className="w-full aspect-[2/3] object-cover rounded-lg bg-white/5" />
                <span className="text-[13px] text-white/75 leading-tight line-clamp-2">{r.title}</span>
                {r.year && <span className="text-[13px] text-white/45 -mt-1">{r.year}</span>}
              </button>
            ))}
          </div>
        )}
      </div>
    </Sheet>
  )
}

// ── Rename sheet ─────────────────────────────────────────────────────────────
// A misspelled title is the usual reason an item has no cover, so renaming is
// also the fix-up path for artwork: the server re-runs the lookup on save.

function RenameSheet({ item, onClose, onSave }: {
  item: MediaItem
  onClose: () => void
  onSave: (title: string) => void
}) {
  const [value, setValue] = useState(item.title)
  const inputRef = useRef<HTMLInputElement>(null)
  const touch = useKeyboardMode() === 'touch'

  const commit = () => {
    const trimmed = value.trim()
    if (trimmed && trimmed !== item.title) onSave(trimmed)
    onClose()
  }

  return (
    <Sheet label="Rename" onClose={onClose}>
      <SheetHead title="Rename" sub="Fixing the spelling fetches the cover again." onClose={onClose} />
      <div className="flex gap-2 px-5 pb-3" data-keyboard-keep>
        <input
          type="text"
          inputMode={touch ? 'none' : undefined}
          enterKeyHint="done"
          autoFocus
          ref={inputRef}
          value={value}
          onChange={e => setValue(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') commit() }}
          className="flex-1 min-w-0 h-12 bg-white/10 text-white rounded-xl px-4 text-base outline-none"
        />
        <button type="button" onClick={commit}
          className="px-5 h-12 bg-rose-400 text-black font-bold rounded-xl active:scale-95">
          Save
        </button>
      </div>
      {touch && <TouchKeyboard value={value} onChange={setValue} onDone={commit} targetRef={inputRef} />}
    </Sheet>
  )
}

// ── Item sheet: everything about one title ───────────────────────────────────

function GuideLabel({ guide }: { guide: GuideSummary | undefined }) {
  if (guide?.status === 'generating') return <><Loader2 size={17} className="animate-spin" /> Building the guide…</>
  if (guide?.status === 'ready') return <><ListOrdered size={17} /> Open the guide · {guide.percent}%</>
  if (guide?.status === 'failed') return <><ListOrdered size={17} /> Guide failed · try again</>
  return <><ListOrdered size={17} /> Make a game guide</>
}

function ItemSheet({
  item, guide, onClose, onSetStatus, onToggleStar, onDelete, onChangeCover, onRename, onOpenGuide,
}: {
  item: MediaItem
  guide: GuideSummary | undefined
  onClose: () => void
  onSetStatus: (status: MediaStatus) => void
  onToggleStar: () => void
  onDelete: () => void
  onChangeCover: () => void
  onRename: () => void
  onOpenGuide: () => void
}) {
  const statuses = statusesFor(item.type)
  return (
    <Sheet label={item.title} onClose={onClose}>
      <div className="flex items-start gap-4 px-5 pt-5 pb-4">
        <MediaCover item={item} className="w-[72px] h-[108px] rounded-xl" />
        <div className="flex-1 min-w-0 pt-1">
          <p className="text-[18px] font-semibold text-white leading-snug line-clamp-3">{item.title}</p>
          <p className="text-[14px] text-white/55 mt-1 flex items-center gap-1.5">
            <MediaTypeIcon type={item.type} className="text-base" />{TYPE_LABEL[item.type]}
            {item.starred && <><span className="text-white/25">·</span><Star size={13} className="text-amber-300" fill="currentColor" />Starred</>}
          </p>
        </div>
        <button type="button" onClick={onClose} aria-label="Close"
          className="w-11 h-11 shrink-0 rounded-full bg-white/10 text-white/70 flex items-center justify-center active:scale-90">
          <X size={18} />
        </button>
      </div>

      <div className="overflow-y-auto px-5 flex flex-col gap-4">
        {/* Where it stands. Two across: four statuses fit one glance, and a
            movie's two don't leave a half-empty column. */}
        <div className="flex flex-col gap-2">
          <span className="text-[13px] uppercase tracking-widest text-white/50 font-semibold">Where you are</span>
          <div className="grid grid-cols-2 gap-2">
            {statuses.map(s => (
              <button key={s} type="button"
                onClick={() => { onSetStatus(s); onClose() }}
                aria-pressed={item.status === s}
                className={`h-12 px-3 rounded-xl text-[15px] font-semibold flex items-center gap-2 transition-colors active:scale-[0.98] border ${
                  item.status === s
                    ? STATUS_PILL_CLASS[s] + ' border-white/25'
                    : 'bg-white/5 text-white/65 border-transparent'}`}>
                {STATUS_ICON[s]}
                {item.type === 'movie' && s === 'done' ? 'Watched' : STATUS_LABEL[s]}
                {item.status === s && <Check size={15} className="ml-auto opacity-70" />}
              </button>
            ))}
          </div>
        </div>

        {/* Guides are a game thing: the generator's prompts assume a game. */}
        {item.type === 'game' && (
          <button type="button" onClick={onOpenGuide}
            className="h-12 rounded-xl text-[15px] font-semibold bg-cyan-400/15 text-cyan-200 border border-cyan-300/30 active:bg-cyan-400/25 flex items-center justify-center gap-2">
            <GuideLabel guide={guide} />
          </button>
        )}

        <div className="grid grid-cols-3 gap-2">
          <button type="button" onClick={() => { onToggleStar(); onClose() }}
            className={`h-14 rounded-xl text-[14px] font-semibold flex flex-col items-center justify-center gap-0.5 ${
              item.starred ? 'bg-amber-400/20 text-amber-200' : 'bg-white/5 text-white/70 active:bg-white/10'}`}>
            <Star size={18} fill={item.starred ? 'currentColor' : 'none'} />
            {item.starred ? 'Unstar' : 'Star'}
          </button>
          <button type="button" onClick={onRename}
            className="h-14 rounded-xl text-[14px] font-semibold bg-white/5 text-white/70 active:bg-white/10 flex flex-col items-center justify-center gap-0.5">
            <Pencil size={18} /> Rename
          </button>
          <button type="button" onClick={onChangeCover}
            className="h-14 rounded-xl text-[14px] font-semibold bg-white/5 text-white/70 active:bg-white/10 flex flex-col items-center justify-center gap-0.5">
            <ImageIcon size={18} /> Cover
          </button>
        </div>

        {/* Apart from the rest, so it is never the thing next to a thumb.
            Undoable for five seconds from the toast. */}
        <button type="button" onClick={onDelete}
          className="h-12 mb-1 rounded-xl text-[15px] font-semibold text-red-300 bg-red-500/10 active:bg-red-500/20 flex items-center justify-center gap-2">
          <Trash2 size={16} /> Remove from the list
        </button>
      </div>
    </Sheet>
  )
}

// ── Pieces of the panel ──────────────────────────────────────────────────────

function SectionHeader({ label, count, hint }: { label: string; count: number; hint?: string }) {
  return (
    <div className="flex items-baseline gap-2 px-1 pt-1">
      <span className="text-[13px] font-semibold uppercase tracking-widest text-white/60">{label}</span>
      <span className="text-[13px] text-white/40 tabular-nums">{count}</span>
      {hint && <span className="text-[13px] text-white/35 truncate">· {hint}</span>}
    </div>
  )
}

function Segmented<T extends string>({ value, options, onChange, label }: {
  value: T
  options: { id: T; label: React.ReactNode }[]
  onChange: (v: T) => void
  label: string
}) {
  return (
    <div role="tablist" aria-label={label} className="flex p-1 rounded-2xl bg-white/5 border border-hairline">
      {options.map(o => (
        <button key={o.id} type="button" role="tab" aria-selected={value === o.id} onClick={() => onChange(o.id)}
          className={`flex-1 h-11 px-3 rounded-xl text-[14px] font-semibold whitespace-nowrap flex items-center justify-center gap-1.5 transition-colors ${
            value === o.id ? 'bg-rose-500/25 text-white border border-rose-400/40' : 'text-white/60 border border-transparent'}`}>
          {o.label}
        </button>
      ))}
    </div>
  )
}

interface Props {
  items: MediaItem[]
  addItem: (title: string, type: MediaType) => void
  removeItem: (id: string) => void
  markDone: (id: string) => void
  toggleStar: (id: string) => void
  setStatus: (id: string, status: MediaStatus) => void
  setCover: (id: string, coverUrl: string) => void
  renameItem: (id: string, title: string) => void
  /** Guide progress per media item id — drives the row bars and the sheet button.
   *  Opening, building and editing a guide all happen in GuideOverlay. */
  guides: Record<string, GuideSummary>
}

export default function MediaListExpanded({
  items, addItem, removeItem, toggleStar, setStatus, setCover, renameItem, guides,
}: Props) {
  const [query, setQuery] = useState('')
  const [showKeyboard, setShowKeyboard] = useState(false)
  const addRef = useRef<HTMLInputElement>(null)
  // Filter, order and the type new titles get are remembered per device, like
  // Draw's tab: the kiosk in the living room and the phone want different ones.
  const [filter, setFilterState] = useState<Filter>(() => stored('media.filter', ['all', ...TYPES] as const, 'all'))
  const [order, setOrderState] = useState<Order>(() => stored('media.order', ['added', 'az', 'shuffle'] as const, 'added'))
  const [addType, setAddTypeState] = useState<MediaType>(() => stored('media.addType', TYPES, 'show'))
  const setFilter = (f: Filter) => {
    setFilterState(f); store('media.filter', f)
    // Looking at games means the next title typed is most likely a game.
    if (f !== 'all') { setAddTypeState(f); store('media.addType', f) }
  }
  const setAddType = (t: MediaType) => { setAddTypeState(t); store('media.addType', t) }
  const [shuffleSeed, setShuffleSeed] = useState(() => (Date.now() & 0xffffffff) || 1)
  const setOrder = (o: Order) => {
    // Tapping Shuffled again deals again.
    if (o === 'shuffle') setShuffleSeed((Date.now() & 0xffffffff) || 1)
    setOrderState(o); store('media.order', o)
  }

  const [recommendedId, setRecommendedId] = useState<string | null>(null)
  const [rolling, setRolling] = useState(false)
  const rollTimer = useRef<number | null>(null)
  const [sheetItemId, setSheetItemId] = useState<string | null>(null)
  const [coverItemId, setCoverItemId] = useState<string | null>(null)
  const [renameItemId, setRenameItemId] = useState<string | null>(null)
  const [showFinished, setShowFinished] = useState(false)

  useEffect(() => () => {
    if (rollTimer.current !== null) window.clearTimeout(rollTimer.current)
  }, [])

  // Pending delete — the item is hidden immediately but only removed on the
  // server after a 5s undo window. Deleting a second item commits the first.
  const [pendingDelete, setPendingDelete] = useState<MediaItem | null>(null)
  const pendingTimer = useRef<number | null>(null)

  function commitPendingDelete() {
    if (pendingTimer.current !== null) {
      window.clearTimeout(pendingTimer.current)
      pendingTimer.current = null
    }
    setPendingDelete(prev => {
      if (prev) removeItem(prev.id)
      return null
    })
  }

  function requestDelete(item: MediaItem) {
    commitPendingDelete()
    setPendingDelete(item)
    setSheetItemId(null)
    if (recommendedId === item.id) setRecommendedId(null)
    pendingTimer.current = window.setTimeout(() => {
      pendingTimer.current = null
      setPendingDelete(prev => {
        if (prev) removeItem(prev.id)
        return null
      })
    }, 5000)
  }

  function undoDelete() {
    if (pendingTimer.current !== null) {
      window.clearTimeout(pendingTimer.current)
      pendingTimer.current = null
    }
    setPendingDelete(null)
  }

  // A device with a keyboard of its own (a phone, a desktop) types with it;
  // the kiosk gets the on-screen board. One rule for the whole app.
  const native = useKeyboardMode() === 'native'

  const q = norm(query)
  const exact = q ? items.find(i => norm(i.title) === q && i.id !== pendingDelete?.id) ?? null : null

  const handleAdd = (e?: React.SyntheticEvent) => {
    e?.preventDefault()
    const trimmed = query.trim()
    if (!trimmed) {
      if (!native) setShowKeyboard(true)
      else addRef.current?.focus()
      return
    }
    // Already there: show it rather than add a second copy.
    if (exact) { setSheetItemId(exact.id); return }
    addItem(trimmed, addType)
    setQuery('')
    setShowKeyboard(false)
  }

  // Return on the keyboard. The field is a search as much as an add, so
  // return only adds when nothing on the list matches what was typed; with
  // matches on screen it just puts the keyboard away and the Add button says
  // exactly what a tap would add.
  const handleReturn = (e?: React.SyntheticEvent) => {
    e?.preventDefault()
    const matches = q && items.some(i => i.id !== pendingDelete?.id && norm(i.title).includes(q))
    if (query.trim() && !matches) { handleAdd(); return }
    setShowKeyboard(false)
    if (native) addRef.current?.blur()
  }

  const live = useMemo(
    () => pendingDelete ? items.filter(i => i.id !== pendingDelete.id) : items,
    [items, pendingDelete],
  )

  const typeCounts = useMemo(() => {
    const c: Record<Filter, number> = { all: live.length, game: 0, show: 0, movie: 0 }
    for (const i of live) c[i.type]++
    return c
  }, [live])

  const ordered = useMemo(() => {
    let base = filter === 'all' ? live : live.filter(i => i.type === filter)
    if (q) base = base.filter(i => norm(i.title).includes(q))
    if (order === 'az') return base.slice().sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }))
    if (order === 'shuffle') {
      const arr = base.slice()
      let h = shuffleSeed
      for (let i = arr.length - 1; i > 0; i--) {
        h = (h * 1664525 + 1013904223) >>> 0
        const j = h % (i + 1)
        ;[arr[i], arr[j]] = [arr[j], arr[i]]
      }
      return arr
    }
    return base
  }, [live, filter, q, order, shuffleSeed])

  // Continue (in progress) → Up next (not started) → Finished (done/dropped,
  // folded). Starred first inside the first two.
  const sections = useMemo(() => {
    const starFirst = (arr: MediaItem[]) => [...arr.filter(i => i.starred), ...arr.filter(i => !i.starred)]
    return {
      cont:     starFirst(ordered.filter(i => i.status === 'in_progress')),
      upNext:   starFirst(ordered.filter(i => i.status === 'not_started')),
      finished: ordered.filter(i => i.status === 'done' || i.status === 'dropped'),
    }
  }, [ordered])

  const totals = useMemo(() => ({
    cont:     live.filter(i => i.status === 'in_progress').length,
    upNext:   live.filter(i => i.status === 'not_started').length,
    finished: live.filter(i => i.status === 'done' || i.status === 'dropped').length,
  }), [live])

  // Recommend with a short roulette: the card flicks through candidates,
  // slowing before it lands. Picks from what's on screen (the filter and the
  // search), so "a game for tonight" is Games → Pick for me.
  const recommend = () => {
    const pool = [...sections.cont, ...sections.upNext]
    if (pool.length === 0) { setRecommendedId(null); return }
    if (rollTimer.current !== null) window.clearTimeout(rollTimer.current)
    if (pool.length === 1) { setRecommendedId(pool[0].id); return }
    setRolling(true)
    const steps = 9
    let i = 0
    const spin = () => {
      setRecommendedId(prev => {
        let pick = pool[Math.floor(Math.random() * pool.length)]
        if (pick.id === prev) pick = pool[(pool.indexOf(pick) + 1) % pool.length]
        return pick.id
      })
      i++
      if (i < steps) rollTimer.current = window.setTimeout(spin, 55 + i * i * 4)
      else { rollTimer.current = null; setRolling(false) }
    }
    spin()
  }

  const recommended = recommendedId ? live.find(i => i.id === recommendedId) ?? null : null
  const sheetItem = sheetItemId ? items.find(i => i.id === sheetItemId) ?? null : null
  const coverItem = coverItemId ? items.find(i => i.id === coverItemId) ?? null : null
  const renameTarget = renameItemId ? items.find(i => i.id === renameItemId) ?? null : null

  const renderRow = (item: MediaItem, idx: number) => {
    const isRecommended = item.id === recommendedId
    const isInactive = item.status === 'done' || item.status === 'dropped'
    const guide = guides[item.id]
    const step = nextStep(item)
    return (
      <motion.div
        key={item.id}
        layout
        initial={{ opacity: 0, y: 8 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{
          layout:  { type: 'spring', stiffness: 420, damping: 34 },
          opacity: { duration: 0.2, delay: Math.min(idx * 0.03, 0.24) },
          y:       { duration: 0.2, delay: Math.min(idx * 0.03, 0.24) },
        }}
        className={`flex items-center gap-3 rounded-2xl p-2.5 border transition-colors ${
          isRecommended
            ? 'bg-rose-500/10 border-rose-400/40'
            : item.starred && !isInactive
              ? 'bg-amber-400/[0.07] border-amber-400/25'
              : 'bg-white/[0.04] border-hairline'}`}
      >
        {/* The cover and title are one target that opens the sheet; the two
            buttons at the end are their own. */}
        <button type="button" onClick={() => setSheetItemId(item.id)}
          className="flex-1 min-w-0 flex items-center gap-3 text-left active:opacity-70">
          <MediaCover item={item} className={`w-[52px] h-[78px] rounded-lg ${isInactive ? 'opacity-50' : ''}`} />
          <span className="flex-1 min-w-0">
            <span className={`block text-[16px] font-semibold leading-snug line-clamp-2 ${
              isInactive ? 'text-white/45' : 'text-white'}`}>
              {item.title}
            </span>
            <span className="flex items-center gap-2 mt-1 text-[13px] text-white/55">
              <MediaTypeIcon type={item.type} className="text-[15px] shrink-0" />
              <span className="shrink-0">{TYPE_LABEL[item.type]}</span>
              {isInactive && (
                <span className={`shrink-0 px-2 py-0.5 rounded-full text-[13px] font-semibold ${STATUS_PILL_CLASS[item.status]}`}>
                  {item.type === 'movie' && item.status === 'done' ? 'Watched' : STATUS_LABEL[item.status]}
                </span>
              )}
              {/* Guide progress, so how far through a game is visible without
                  opening anything. */}
              {!isInactive && guide?.status === 'ready' && guide.counted.total > 0 && (
                <>
                  <span className="flex-1 h-1.5 min-w-6 max-w-28 bg-white/10 rounded-full overflow-hidden">
                    <span className="block h-full bg-cyan-300/70 rounded-full" style={{ width: `${guide.percent}%` }} />
                  </span>
                  <span className="text-white/50 tabular-nums shrink-0">{guide.percent}%</span>
                </>
              )}
              {!isInactive && guide?.status === 'generating' && (
                <span className="flex items-center gap-1 text-cyan-200/80 shrink-0">
                  <Loader2 size={12} className="animate-spin" /> guide
                </span>
              )}
            </span>
          </span>
        </button>
        <button
          type="button"
          onClick={() => toggleStar(item.id)}
          aria-label={item.starred ? `Unstar ${item.title}` : `Star ${item.title}`}
          aria-pressed={!!item.starred}
          className={`w-11 h-11 rounded-full flex items-center justify-center active:scale-90 shrink-0 ${
            item.starred ? 'bg-amber-400/25 text-amber-300' : 'text-white/35'}`}
        >
          <Star size={19} fill={item.starred ? 'currentColor' : 'none'} />
        </button>
        {step ? (
          <button
            type="button"
            onClick={() => setStatus(item.id, step.status)}
            aria-label={`${step.label}: ${item.title}`}
            className={`h-11 px-3 rounded-xl text-[14px] font-semibold flex items-center gap-1.5 shrink-0 active:scale-95 border ${
              step.status === 'done'
                ? 'bg-emerald-500/15 text-emerald-200 border-emerald-400/30'
                : 'bg-cyan-400/15 text-cyan-100 border-cyan-300/30'}`}
          >
            {step.icon}<span className="hidden min-[380px]:inline">{step.label}</span>
          </button>
        ) : (
          <button
            type="button"
            onClick={() => setStatus(item.id, item.type === 'movie' ? 'not_started' : 'in_progress')}
            aria-label={`Again: ${item.title}`}
            className="h-11 w-11 rounded-xl flex items-center justify-center shrink-0 text-white/45 bg-white/5 active:scale-95"
          >
            <RotateCcw size={17} />
          </button>
        )}
      </motion.div>
    )
  }

  const nothingVisible = sections.cont.length === 0 && sections.upNext.length === 0 && sections.finished.length === 0
  // While searching, finished titles are shown open: the thing you're looking
  // for may well be one you've finished.
  const finishedOpen = showFinished || !!q

  const filterTabs: { id: Filter; label: React.ReactNode }[] = [
    { id: 'all', label: <>All <span className="text-white/45 tabular-nums">{typeCounts.all}</span></> },
    ...TYPES.map(t => ({
      id: t,
      label: <><MediaTypeIcon type={t} className="text-[15px]" /><span className="hidden min-[420px]:inline">{TYPE_PLURAL[t]}</span>
        <span className="text-white/45 tabular-nums">{typeCounts[t]}</span></>,
    })),
  ]

  // ── The left column on a computer: find or add, then pick ──
  const controls = (
    <>
      {/* Find or add. One field: typing narrows the list below, and the row
          under it adds what you typed. */}
      <div className="rounded-2xl bg-white/[0.03] border border-hairline p-3 flex flex-col gap-3">
        <div className="relative">
          <Search size={18} className="absolute left-4 top-1/2 -translate-y-1/2 text-white/40 pointer-events-none" />
          <input
            type="text"
            inputMode={native ? 'text' : 'none'}
            enterKeyHint="go"
            value={query}
            onChange={e => setQuery(e.target.value)}
            onKeyDown={native ? e => { if (e.key === 'Enter') handleReturn(e) } : undefined}
            onClick={native ? undefined : () => setShowKeyboard(true)}
            onPointerDown={native ? undefined : () => setShowKeyboard(true)}
            ref={addRef}
            aria-label="Find or add a title"
            placeholder="Find or add a title…"
            className="w-full h-12 bg-white/10 text-white placeholder-white/40 rounded-xl pl-11 pr-12 text-base outline-none cursor-text"
          />
          {query && (
            <button type="button" onClick={() => setQuery('')} aria-label="Clear"
              className="absolute right-1 top-1/2 -translate-y-1/2 w-10 h-10 rounded-full flex items-center justify-center text-white/50 active:bg-white/10">
              <X size={17} />
            </button>
          )}
        </div>

        {/* The type, said in words. Three bare icons with "show" quietly
            preselected was how a game ended up filed as a show. */}
        <div className="flex items-center gap-2">
          <span className="text-[13px] text-white/55 font-semibold shrink-0 w-14">Add as</span>
          <div className="flex-1 flex gap-1.5">
            {TYPES.map(t => (
              <button key={t} type="button" onClick={() => setAddType(t)} aria-pressed={addType === t}
                className={`flex-1 h-11 rounded-xl text-[14px] font-semibold flex items-center justify-center gap-1.5 border transition-colors active:scale-95 ${
                  addType === t ? 'bg-white/20 text-white border-white/25' : 'bg-white/5 text-white/55 border-transparent'}`}>
                <MediaTypeIcon type={t} className="text-[16px]" />
                <span className="hidden min-[360px]:inline">{TYPE_LABEL[t]}</span>
              </button>
            ))}
          </div>
        </div>

        {exact ? (
          <button type="button" onClick={() => setSheetItemId(exact.id)}
            className="h-12 rounded-xl text-[15px] font-semibold bg-amber-400/15 text-amber-100 border border-amber-300/30 flex items-center justify-center gap-2 active:scale-[0.98] px-3">
            <Check size={17} className="shrink-0" />
            <span className="truncate">Already on the list · {STATUS_LABEL[exact.status].toLowerCase()}</span>
          </button>
        ) : (
          <button type="button" onPointerDown={native ? undefined : handleAdd} onClick={native ? handleAdd : undefined}
            className={`h-12 rounded-xl text-[15px] font-bold flex items-center justify-center gap-2 active:scale-[0.98] px-3 transition-colors ${
              query.trim() ? 'bg-rose-400 text-black' : 'bg-white/5 text-white/45 border border-hairline'}`}>
            <Plus size={19} strokeWidth={2.5} className="shrink-0" />
            <span className="truncate">{query.trim() ? `Add “${query.trim()}” as a ${TYPE_LABEL[addType].toLowerCase()}` : 'Type a title to add it'}</span>
          </button>
        )}
      </div>

      {/* Pick for me, and how the list is ordered. */}
      <div className="flex flex-col gap-2">
        <button type="button" onClick={recommend} disabled={rolling || totals.cont + totals.upNext === 0}
          className="h-12 rounded-2xl text-[15px] font-semibold bg-rose-500/15 text-rose-100 border border-rose-400/30 flex items-center justify-center gap-2 active:scale-[0.98] disabled:opacity-40">
          <Dices size={18} />
          {filter === 'all' ? 'Pick something for me' : `Pick a ${TYPE_LABEL[filter].toLowerCase()} for me`}
        </button>

        {recommended && (
          <motion.div
            initial={{ opacity: 0, y: -8 }}
            animate={{ opacity: 1, y: 0, scale: rolling ? 0.99 : 1 }}
            className="rounded-2xl border border-rose-400/40 bg-rose-500/10 p-3 flex flex-col gap-3"
            style={{ boxShadow: rolling ? 'none' : '0 0 30px 0 rgba(244, 63, 94, 0.22)' }}
          >
            <div className="flex items-center gap-3">
              <motion.div key={recommended.id} initial={{ opacity: 0.4, scale: 0.92 }} animate={{ opacity: 1, scale: 1 }}>
                <MediaCover item={recommended} className="w-[64px] h-[96px] rounded-xl" />
              </motion.div>
              <div className="flex-1 min-w-0">
                <div className="text-[13px] uppercase tracking-widest text-rose-200 font-bold">
                  {rolling ? 'Rolling…' : `Tonight · ${TYPE_LABEL[recommended.type]}`}
                </div>
                <div className="text-[18px] font-semibold font-display text-white leading-snug line-clamp-2">{recommended.title}</div>
                {!rolling && (
                  <div className="text-[13px] text-white/55 mt-0.5">{STATUS_LABEL[recommended.status]}</div>
                )}
              </div>
              <button type="button" onClick={() => setRecommendedId(null)} disabled={rolling} aria-label="Dismiss the pick"
                className="w-11 h-11 self-start rounded-full bg-white/10 text-white/60 flex items-center justify-center active:scale-90 disabled:opacity-40">
                <X size={18} />
              </button>
            </div>
            <div className="flex gap-2">
              {recommended.status === 'not_started' && recommended.type !== 'movie' && (
                <button type="button" disabled={rolling}
                  onClick={() => { setStatus(recommended.id, 'in_progress'); setRecommendedId(null) }}
                  className="flex-1 h-11 rounded-xl bg-rose-400 text-black text-[14px] font-bold flex items-center justify-center gap-1.5 active:scale-95 disabled:opacity-40">
                  <Play size={16} /> Start it
                </button>
              )}
              {recommended.type === 'game' && (
                <button type="button" disabled={rolling}
                  onClick={() => openGuide(recommended.id)}
                  className="flex-1 h-11 rounded-xl bg-white/10 text-white/85 text-[14px] font-semibold flex items-center justify-center gap-1.5 active:scale-95 disabled:opacity-40">
                  <ListOrdered size={16} /> Guide
                </button>
              )}
              <button type="button" onClick={recommend} disabled={rolling}
                className="flex-1 h-11 rounded-xl bg-white/10 text-white/85 text-[14px] font-semibold flex items-center justify-center gap-1.5 active:scale-95 disabled:opacity-40">
                <Dices size={16} /> Again
              </button>
            </div>
          </motion.div>
        )}

        <div className="flex items-center gap-2">
          <span className="text-[13px] text-white/55 font-semibold shrink-0 w-14">Order</span>
          <div className="flex-1">
            <Segmented<Order> label="Order" value={order} onChange={setOrder} options={[
              { id: 'added', label: <><Clock size={15} />Added</> },
              { id: 'az', label: <><ArrowDownAZ size={16} />A–Z</> },
              { id: 'shuffle', label: <><Shuffle size={15} />Shuffle</> },
            ]} />
          </div>
        </div>
      </div>
    </>
  )

  const list = (
    <div className="flex flex-col gap-3 min-w-0">
      {nothingVisible && (
        <div className="rounded-2xl border border-dashed border-white/15 py-10 px-6 text-center">
          <p className="text-white/70 text-[16px] font-semibold">
            {items.length === 0 ? 'Nothing on the list yet'
              : q ? `Nothing called “${query.trim()}”`
              : `No ${filter === 'all' ? 'titles' : TYPE_PLURAL[filter].toLowerCase()} on the list`}
          </p>
          <p className="text-white/50 text-[14px] mt-1">
            {items.length === 0 || q
              ? 'Type a title above and add it. The cover is found for you.'
              : 'Pick another type above, or add one.'}
          </p>
        </div>
      )}

      {sections.cont.length > 0 && (
        <section className="flex flex-col gap-2">
          <SectionHeader label="Playing / watching" count={sections.cont.length} />
          <div className="grid gap-2 xl:grid-cols-2">{sections.cont.map(renderRow)}</div>
        </section>
      )}

      {sections.upNext.length > 0 && (
        <section className="flex flex-col gap-2">
          <SectionHeader label="Up next" count={sections.upNext.length}
            hint={sections.upNext.some(i => i.starred) ? 'starred first' : undefined} />
          <div className="grid gap-2 xl:grid-cols-2">{sections.upNext.map(renderRow)}</div>
        </section>
      )}

      {sections.finished.length > 0 && (
        <section className="flex flex-col gap-2">
          <button type="button" onClick={() => setShowFinished(v => !v)} disabled={!!q} aria-expanded={finishedOpen}
            className="h-11 -mx-1 px-1 rounded-xl flex items-center gap-2 active:bg-white/5 text-left">
            {finishedOpen ? <ChevronDown size={16} className="text-white/50" /> : <ChevronRight size={16} className="text-white/50" />}
            <span className="text-[13px] font-semibold uppercase tracking-widest text-white/60">Finished</span>
            <span className="text-[13px] text-white/40 tabular-nums">{sections.finished.length}</span>
            {!finishedOpen && <span className="text-[13px] text-white/35">· tap to show</span>}
          </button>
          {finishedOpen && <div className="grid gap-2 xl:grid-cols-2">{sections.finished.map(renderRow)}</div>}
        </section>
      )}
    </div>
  )

  return (
    // NATURAL HEIGHT, no inner scroller: Widget wraps this in its own
    // `overflow-auto`, and a second scroll container is a dead zone on touch.
    <div
      className="flex flex-col gap-4 pt-16"
      style={{
        paddingLeft:   'max(1rem, env(safe-area-inset-left))',
        paddingRight:  'max(1rem, env(safe-area-inset-right))',
        paddingBottom: pendingDelete ? '6rem' : 'max(1.5rem, env(safe-area-inset-bottom))',
      }}
    >
      {/* Title, what's on the list, and which kind to show. */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-3 sm:pr-14">
        <div className="flex items-center gap-2 mr-auto min-w-0 pr-14 sm:pr-0">
          <ListChecks size={20} className={RED} />
          <div className="min-w-0">
            <h2 className="text-lg font-semibold text-white leading-tight">Watch &amp; play</h2>
            <p className="text-[13px] text-white/55 tabular-nums">
              {totals.cont} in progress · {totals.upNext} up next · {totals.finished} finished
            </p>
          </div>
        </div>
        <div className="w-full sm:w-auto sm:min-w-[420px]">
          <Segmented<Filter> label="Show" value={filter} onChange={setFilter} options={filterTabs} />
        </div>
      </div>

      {/* Two columns on a wide screen: finding, adding and picking on the left,
          kept in view; the list on the right. One column everywhere else. */}
      <div className="flex flex-col gap-4 lg:grid lg:grid-cols-[minmax(340px,400px)_minmax(0,1fr)] lg:gap-8 lg:items-start">
        <div className="flex flex-col gap-4 min-w-0 lg:sticky lg:top-0">{controls}</div>
        {list}
      </div>

      {/* Undo toast — five seconds after a remove. Fixed to the panel's window
          (the dialog is transformed, so `fixed` is relative to it). */}
      {pendingDelete && (
        <div className="fixed bottom-5 left-4 right-4 sm:left-auto sm:right-6 sm:w-[420px] z-30 flex items-center gap-3 bg-[#16181d] border border-hairline rounded-2xl px-4 py-3 shadow-2xl"
             style={{ marginBottom: 'env(safe-area-inset-bottom)' }}>
          <Trash2 size={17} className="text-red-400/80 shrink-0" />
          <span className="flex-1 text-[15px] text-white/85 truncate">Removed “{pendingDelete.title}”</span>
          <button type="button" onClick={undoDelete}
            className="flex items-center gap-1.5 text-rose-200 font-semibold text-[15px] px-4 h-11 rounded-full bg-rose-500/15 active:bg-rose-500/30">
            <Undo2 size={16} /> Undo
          </button>
        </div>
      )}

      {sheetItem && (
        <ItemSheet
          item={sheetItem}
          guide={guides[sheetItem.id]}
          onClose={() => setSheetItemId(null)}
          onSetStatus={s => setStatus(sheetItem.id, s)}
          onToggleStar={() => toggleStar(sheetItem.id)}
          onDelete={() => requestDelete(sheetItem)}
          onChangeCover={() => { setCoverItemId(sheetItem.id); setSheetItemId(null) }}
          onRename={() => { setRenameItemId(sheetItem.id); setSheetItemId(null) }}
          onOpenGuide={() => {
            // The guide is a top-level overlay (GuideOverlay), the same store
            // the assistant writes to.
            openGuide(sheetItem.id)
            setSheetItemId(null)
          }}
        />
      )}

      {coverItem && (
        <CoverPicker item={coverItem} onClose={() => setCoverItemId(null)} onPick={url => setCover(coverItem.id, url)} />
      )}

      {renameTarget && (
        <RenameSheet item={renameTarget} onClose={() => setRenameItemId(null)} onSave={title => renameItem(renameTarget.id, title)} />
      )}

      {showKeyboard && !native && (
        <TouchKeyboard value={query} onChange={setQuery} onDone={() => handleReturn()} targetRef={addRef} />
      )}
    </div>
  )
}
