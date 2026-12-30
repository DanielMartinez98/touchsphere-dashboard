// The game guide, full screen, in two layers.
//
//   1. The chapter list — nothing but the chapters, the way that game's community
//      divides it up, each with its own progress. Short enough to take in at a
//      glance from arm's length.
//   2. One chapter — tap a chapter and its whole checklist gets the screen, with
//      its walkthrough video and its own scroll.
//
// Steps deliberately do NOT appear in the list: a 12-chapter game is a few
// hundred of them, and inline expansion turned the guide into an endless page you
// had to scroll past to find anything.
//
// Both layers live inside the media widget's expanded overlay (already
// full-screen and portalled to body), so they're absolute layers here rather than
// portals of their own.

import { useEffect, useRef, useState } from 'react'
import {
  ArrowLeft, Check, CheckCheck, ChevronRight, Play, RefreshCw, ListOrdered, Square, Trash2,
  Loader2, AlertTriangle, X, Map as MapIcon, MapPin, Sparkles,
} from 'lucide-react'
import type {
  Guide, GuideImage, GuideMap, GuideSection, GuideStep, GuideVideo, MediaItem, SectionKind,
} from '../../../types'
import { guideProgress } from '../../../types'
import { openBrowse } from '../../../hooks/useBrowse'
import { MediaCover } from './MediaCover'
import { TouchKeyboard } from '../../TouchKeyboard'
import { useKeyboardMode } from '../../../hooks/useKeyboardMode'
import { StuckButton, StuckSheet } from './StuckSheet'

const KIND_LABEL: Record<SectionKind, string> = {
  progression: 'Walkthrough',
  collectible: 'Collectibles',
  sidequest:   'Side quests',
  reference:   'Reference',
}

// Colour carries the same meaning as the label so the eye can group chapters
// without reading them: cyan for the critical path, amber for things to find,
// violet for optional quests, grey for material you don't "complete".
const KIND_CLASS: Record<SectionKind, string> = {
  progression: 'bg-cyan-400/20 text-cyan-200',
  collectible: 'bg-amber-400/20 text-amber-200',
  sidequest:   'bg-violet-400/20 text-violet-200',
  reference:   'bg-white/10 text-white/50',
}

/**
 * Leave the guide entirely.
 *
 * Deliberately the same object as the close button on every expanded widget —
 * round, 56px, top-right, same glass — because that is the one gesture in this
 * app that already means "I'm done with this screen". The guide used to offer
 * only a small back-arrow at the top LEFT, which reads as "up one level", is
 * where nothing else in the app puts its exit, and from inside a chapter took
 * two taps to get out of.
 */
function CloseGuideButton({ onClick }: { onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} aria-label="Close the guide"
      className="w-14 h-14 shrink-0 rounded-full bg-glass-2 border border-hairline flex items-center justify-center text-white/80 active:scale-90 active:bg-white/25 transition-colors">
      <X size={26} strokeWidth={2.25} />
    </button>
  )
}

function playVideo(video: GuideVideo) {
  openBrowse({
    kind: 'video',
    url: `https://www.youtube.com/watch?v=${video.videoId}`,
    title: video.title,
    videoId: video.videoId,
    ...(video.channel ? { channel: video.channel } : {}),
  })
}

const sectionCounts = (s: GuideSection) => {
  const done = s.steps.filter(x => x.done).length
  const total = s.steps.length
  return { done, total, pct: total > 0 ? Math.round((done / total) * 100) : 0, complete: total > 0 && done === total }
}

interface Part {
  key:      string
  title:    string
  /**
   * Index of this run's first step in `section.steps`.
   *
   * This is what "tick the whole part" is addressed by, on both sides. A heading
   * can legitimately recur later in a chapter, so a name cannot identify a run —
   * and the server walks forward from this same index while the group matches,
   * which reproduces the grouping below exactly.
   */
  from:     number
  /** Steps with the number they carry in the chapter — the numbering stays 1..n across parts. */
  steps:    Array<{ step: GuideStep; n: number }>
  done:     number
  complete: boolean
}

/**
 * The chapter's sub-chapters, derived from runs of consecutive steps sharing a
 * `group` (see GuideStep). A chapter written before sub-chapters existed, or by
 * a model that ignored them, yields one untitled part — which renders as the
 * plain step list it always was.
 */
function toParts(steps: GuideStep[]): Part[] {
  const parts: Part[] = []
  steps.forEach((step, i) => {
    const title = step.group ?? ''
    const last = parts[parts.length - 1]
    // Compared against the previous *run*, not against every part, so a heading
    // that legitimately recurs later in the chapter opens a new part rather than
    // reaching back and scattering steps into an earlier one.
    if (!last || last.title !== title) {
      parts.push({ key: `${title}#${i}`, title, from: i, steps: [], done: 0, complete: false })
    }
    const part = parts[parts.length - 1]!
    part.steps.push({ step, n: i + 1 })
    if (step.done) part.done++
  })
  for (const p of parts) p.complete = p.steps.length > 0 && p.done === p.steps.length
  return parts
}

/** Thin progress track. */
function Bar({ pct, accent = 'bg-[var(--accent,#06b6d4)]', height = 'h-2' }: {
  pct: number
  accent?: string
  height?: string
}) {
  return (
    <div className={`${height} w-full bg-white/10 rounded-full overflow-hidden`}>
      <div className={`h-full ${accent} rounded-full transition-all duration-300`}
           style={{ width: `${Math.min(100, Math.max(0, pct))}%` }} />
    </div>
  )
}

function WatchRow({ video, label }: { video: GuideVideo; label: string }) {
  return (
    <button type="button" onClick={() => playVideo(video)}
      className="w-full flex items-center gap-3 px-3 h-14 rounded-xl bg-red-500/12 border border-red-500/25 active:bg-red-500/20 text-left">
      <span className="w-8 h-8 shrink-0 rounded-full bg-red-500/80 text-white flex items-center justify-center">
        <Play size={14} fill="currentColor" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-semibold text-white/90 truncate">{label}</span>
        <span className="block text-xs text-white/45 truncate">
          {video.title}{video.channel ? ` · ${video.channel}` : ''}
        </span>
      </span>
    </button>
  )
}

/** A cached wiki picture. The filename is a hash, so the URL is stable forever. */
const imageUrl = (img: GuideImage) => `/api/guides/image/${img.file}`

/**
 * The picture beside one step.
 *
 * Deliberately small and inline rather than a lightbox. A step's picture answers
 * "which door / what does this look like", which is a glance, not a study — and
 * a full-screen viewer here would fight the map, the video and the browser
 * overlay for the same gesture. Capped in height so a tall piece of item art
 * cannot push the next three steps off the screen.
 */
function StepImage({ image, dimmed }: { image: GuideImage; dimmed: boolean }) {
  return (
    <div className={`pl-10 sm:pl-11 pr-2 pb-2 -mt-1 transition-opacity ${dimmed ? 'opacity-30' : ''}`}>
      <img
        src={imageUrl(image)}
        alt={image.title ?? ''}
        loading="lazy"
        className="max-h-40 w-auto max-w-full rounded-lg border border-hairline object-contain"
      />
    </div>
  )
}

/** The establishing shot at the top of a chapter. */
function ChapterImage({ image }: { image: GuideImage }) {
  return (
    <figure className="shrink-0 rounded-2xl overflow-hidden border border-hairline">
      <img src={imageUrl(image)} alt={image.title ?? ''} loading="lazy"
           className="w-full max-h-52 object-cover" />
      {image.title && (
        <figcaption className="px-3 py-1.5 text-[11px] text-white/30 bg-white/[0.03] truncate">
          {image.title}
        </figcaption>
      )}
    </figure>
  )
}

// ── The map ──────────────────────────────────────────────────────────────────
//
// Two populations of pin on one picture, and the difference is visible because
// it matters. A NUMBERED pin belongs to a step and was placed by the generator
// from a compass phrase in the research notes — it has never been checked
// against the picture, so it is drawn hollow and dashed and says "roughly" when
// opened. A ROUND pin is one the user dropped: exact, labelled, theirs.
//
// Both drag. For a step pin that is the repair — the generator got it into the
// right ninth of the map and a finger puts it on the door — and dragging clears
// the approximate flag on the server, because it has now been placed by someone
// who can see what it is pointing at.

interface MapPinView {
  key:    string
  x:      number
  y:      number
  label:  string
  /** Step pins carry their number; user pins have none. */
  n?:     number
  approx: boolean
  stepId?: string
  pinId?:  string
}

function ChapterMapView({
  map, section, onClose, onAddPin, onMovePin, onRemovePin, onMoveStepPin, onJumpToStep, shared,
}: {
  map:      GuideMap
  section:  GuideSection | null
  onClose:  () => void
  onAddPin: (x: number, y: number, label: string) => void
  onMovePin: (pinId: string, x: number, y: number) => void
  onRemovePin: (pinId: string) => void
  onMoveStepPin: (stepId: string, x: number, y: number) => void
  onJumpToStep: (stepId: string) => void
  /** True when this is the whole-game map standing in for a chapter's own. */
  shared:   boolean
}) {
  const frameRef = useRef<HTMLDivElement | null>(null)
  const [dragging, setDragging] = useState<string | null>(null)
  const [selected, setSelected] = useState<MapPinView | null>(null)
  const [adding, setAdding] = useState<{ x: number; y: number } | null>(null)
  const touch = useKeyboardMode() === 'touch'
  const [draft, setDraft] = useState('')

  const pins: MapPinView[] = [
    ...(section?.steps ?? []).flatMap((step, i) => step.pin
      ? [{
          key: `s:${step.id}`, x: step.pin.x, y: step.pin.y, label: step.text,
          n: i + 1, approx: step.pin.approx === true, stepId: step.id,
        }]
      : []),
    ...map.pins.map(pin => ({
      key: `p:${pin.id}`, x: pin.x, y: pin.y, label: pin.label, approx: false, pinId: pin.id,
    })),
  ]

  /** A pointer position as a fraction of the image box, clamped to it. */
  const fractionOf = (e: { clientX: number; clientY: number }) => {
    const box = frameRef.current?.getBoundingClientRect()
    if (!box || box.width === 0 || box.height === 0) return null
    return {
      x: Math.min(1, Math.max(0, (e.clientX - box.left) / box.width)),
      y: Math.min(1, Math.max(0, (e.clientY - box.top) / box.height)),
    }
  }

  return (
    <div className="absolute inset-0 z-30 bg-black/95 flex flex-col">
      <div className="flex items-start gap-3 px-4 pt-4 pb-3 shrink-0">
        <div className="min-w-0 flex-1">
          <p className="text-[11px] uppercase tracking-widest text-white/35 font-semibold mb-1">
            {shared ? 'World map' : 'Chapter map'}
          </p>
          <h2 className="text-base font-semibold text-white/90 leading-tight truncate">
            {section?.title ?? 'Map'}
          </h2>
        </div>
        <CloseGuideButton onClick={onClose} />
      </div>

      <div className="flex-1 min-h-0 overflow-auto px-4 pb-4">
        {/* The image sizes itself and the pins are positioned as a percentage of
            it, so nothing has to know the rendered size and a rotation or a
            different screen moves every pin correctly with no recalculation. */}
        <div ref={frameRef} className="relative inline-block max-w-full select-none"
          onPointerDown={e => {
            // A tap on bare map starts a new pin. On a pin, the pin's own
            // handler stops this from firing.
            const at = fractionOf(e)
            if (at && !dragging) { setAdding(at); setDraft('') }
          }}
        >
          <img src={imageUrl(map.image)} alt={map.image.title ?? 'Map'}
               className="max-w-full h-auto rounded-xl border border-hairline pointer-events-none" />

          {pins.map(pin => (
            <button key={pin.key} type="button"
              onPointerDown={e => { e.stopPropagation(); setDragging(pin.key) }}
              onPointerMove={e => {
                if (dragging !== pin.key) return
                e.stopPropagation()
                // Only committed on release: a PATCH per pointermove would be
                // dozens of writes across one drag.
              }}
              onPointerUp={e => {
                e.stopPropagation()
                if (dragging !== pin.key) return
                setDragging(null)
                const at = fractionOf(e)
                // A tap and a drag arrive the same way; treat anything that
                // barely moved as a tap so a pin can still be opened.
                if (!at || (Math.abs(at.x - pin.x) < 0.01 && Math.abs(at.y - pin.y) < 0.01)) {
                  setSelected(pin)
                  return
                }
                if (pin.stepId) onMoveStepPin(pin.stepId, at.x, at.y)
                else if (pin.pinId) onMovePin(pin.pinId, at.x, at.y)
              }}
              aria-label={pin.label}
              className="absolute -translate-x-1/2 -translate-y-1/2 touch-none"
              style={{ left: `${pin.x * 100}%`, top: `${pin.y * 100}%` }}
            >
              <span className={`w-8 h-8 rounded-full flex items-center justify-center text-[11px] font-bold
                                shadow-lg active:scale-90 transition ${
                pin.n === undefined
                  ? 'bg-cyan-400 text-black border-2 border-white/70'
                  : pin.approx
                    ? 'bg-black/70 text-amber-200 border-2 border-dashed border-amber-300/80'
                    : 'bg-amber-400 text-black border-2 border-white/70'
              }`}>
                {pin.n ?? <MapPin size={14} />}
              </span>
            </button>
          ))}
        </div>

        <p className="text-[11px] text-white/30 leading-snug mt-3 max-w-[520px]">
          Tap the map to drop your own pin. Drag any pin to move it.
          {pins.some(p => p.approx) && ' Dashed pins were placed from the written directions ' +
            'rather than from the picture, so they are only roughly right until you move them.'}
        </p>
      </div>

      {/* Naming a new pin. A sheet rather than an inline field because the
          on-screen keyboard covers the bottom third of the screen, which is
          where the map is. */}
      {adding && (
        <div className="absolute inset-0 z-40 flex flex-col justify-end bg-black/60">
          <div className="bg-[#111827] rounded-t-3xl px-5 pt-4 pb-6">
            <p className="text-sm font-semibold text-white mb-3">What is here?</p>
            <input
              value={draft}
              readOnly={touch}
              inputMode={touch ? 'none' : undefined}
              onChange={e => setDraft(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') { onAddPin(adding.x, adding.y, draft.trim()); setAdding(null) } }}
              autoFocus={!touch}
              placeholder="bomb wall, heart piece, the shop…"
              className="w-full bg-white/10 text-white rounded-xl px-4 py-3 text-sm border border-hairline mb-3"
            />
            {touch && <TouchKeyboard
              value={draft}
              onChange={setDraft}
              onDone={() => {
                onAddPin(adding.x, adding.y, draft.trim())
                setAdding(null)
              }}
            />}
            <button type="button" onClick={() => setAdding(null)}
              className="w-full h-12 rounded-xl bg-white/10 text-white/70 text-sm font-semibold">
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* Tapping a pin. A step pin offers to jump to its step, which is the
          reason a pin is worth attaching to one at all. */}
      {selected && (
        <div className="absolute inset-0 z-40 flex flex-col justify-end bg-black/60"
             onClick={() => setSelected(null)}>
          <div className="bg-[#111827] rounded-t-3xl px-5 pt-4 pb-8" onClick={e => e.stopPropagation()}>
            {selected.n !== undefined && (
              <p className="text-[11px] uppercase tracking-widest text-white/35 font-semibold mb-1">
                Step {selected.n}{selected.approx ? ' · roughly placed' : ''}
              </p>
            )}
            <p className="text-sm text-white/85 leading-snug mb-4">{selected.label || 'Unlabelled pin'}</p>
            <div className="flex gap-2">
              {selected.stepId && (
                <button type="button"
                  onClick={() => { onJumpToStep(selected.stepId!); setSelected(null) }}
                  className="flex-1 h-12 rounded-xl bg-white/15 text-white text-sm font-semibold active:scale-95">
                  Go to the step
                </button>
              )}
              {selected.pinId && (
                <button type="button"
                  onClick={() => { onRemovePin(selected.pinId!); setSelected(null) }}
                  className="flex-1 h-12 rounded-xl bg-red-500/20 border border-red-400/30 text-red-200 text-sm font-semibold active:scale-95">
                  Remove pin
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

// ── Layer 2: one chapter ─────────────────────────────────────────────────────

function ChapterPage({
  section, index, total, busy, onBack, onClose, onToggleStep, onToggleSub, onTogglePart,
  onToggleAll, onRebuild, onEnrich, onJump, onOpenMap, hasMap, highlightStepId, onStuck,
}: {
  section:      GuideSection
  index:        number
  total:        number
  /** Something is already generating for this guide — no second rebuild. */
  busy:         boolean
  /** Back to the chapter list. */
  onBack:       () => void
  /** Out of the guide altogether, from inside a chapter. */
  onClose:      () => void
  onToggleStep: (stepId: string) => void
  onToggleSub:  (stepId: string, subId: string) => void
  /** Tick a whole sub-chapter, addressed by the index its run starts at. */
  onTogglePart: (fromIndex: number, done: boolean) => void
  onToggleAll:  (done: boolean) => void
  onRebuild:    () => void
  /** Additive pass: detail, sub-steps and pictures, with every tick left alone. */
  onEnrich:     () => void
  /** Move to the previous/next chapter without going back to the list. */
  onJump:       (delta: number) => void
  /** Open the map for this chapter (its own, or the whole-game one). */
  onOpenMap:    () => void
  hasMap:       boolean
  /** A step to show and mark: "I'm stuck" found the player there. */
  highlightStepId?: string | null
  onStuck:      () => void
}) {
  const { done, total: steps, pct, complete } = sectionCounts(section)
  const rebuilding = busy && section.state === 'pending'
  const parts = toParts(section.steps)

  // Which parts the user has explicitly opened or shut. Everything not in here
  // follows the default below, so the list keeps rearranging itself sensibly as
  // boxes get ticked — right up until the user overrides one, which then stays
  // put. Keyed by part, and a part with no heading is never collapsible.
  const [overrides, setOverrides] = useState<Record<string, boolean>>({})
  const holds = (p: Part) => !!highlightStepId && p.steps.some(x => x.step.id === highlightStepId)
  const isOpen = (p: Part) => overrides[p.key] ?? (holds(p) || !p.title || !p.complete)
  const toggleOpen = (p: Part) => setOverrides(o => ({ ...o, [p.key]: !isOpen(p) }))

  // Bring the found step into view: by hand, inside this scroller only, since
  // scrollIntoView would also scroll the app's overflow-hidden root.
  const scroller = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    if (!highlightStepId) return
    const t = setTimeout(() => {
      const box = scroller.current
      const el = box?.querySelector<HTMLElement>(`[data-step-id="${CSS.escape(highlightStepId)}"]`)
      if (!box || !el) return
      box.scrollTop += el.getBoundingClientRect().top - box.getBoundingClientRect().top - 96
    }, 60)
    return () => clearTimeout(t)
  }, [highlightStepId, section.id])

  return (
    <div className="absolute inset-0 z-[55] flex flex-col bg-[#07090f]">
      <div className="shrink-0 px-3 sm:px-4 pt-[max(1rem,env(safe-area-inset-top))] pb-3 border-b border-hairline">
        {/* Nav row: one tap back to the chapter list, one tap out of the guide.
            Both are spelled out — the back arrow carries a word rather than
            leaving the user to guess which level it goes up to. */}
        <div className="flex items-center justify-between gap-3 mb-3">
          <button type="button" onClick={onBack}
            className="h-14 pl-3 pr-5 rounded-full bg-glass-2 border border-hairline text-white/75 flex items-center gap-2 active:scale-95 active:bg-white/15 transition-colors">
            <ArrowLeft size={20} />
            <span className="text-sm font-semibold">Chapters</span>
          </button>
          <span className="flex items-center gap-2">
            <StuckButton compact onClick={onStuck} />
            <CloseGuideButton onClick={onClose} />
          </span>
        </div>

        <div className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <p className="text-[11px] font-medium uppercase tracking-[0.14em] text-white/40">
              Chapter {index + 1} of {total}
            </p>
            <p className="text-lg font-semibold text-white leading-tight mt-0.5">{section.title}</p>
            <span className={`inline-block mt-1.5 px-2 py-0.5 rounded-full text-[10px] font-semibold uppercase tracking-wider ${KIND_CLASS[section.kind]}`}>
              {KIND_LABEL[section.kind]}
            </span>
            {!section.counts && (
              <span className="ml-2 text-[10px] text-white/35 uppercase tracking-wider">not counted</span>
            )}
          </div>
          {complete && <Check size={22} className="text-emerald-400 shrink-0 mt-1" />}
        </div>

        {steps > 0 && (
          <div className="mt-3 flex items-center gap-3">
            <Bar pct={pct} accent={complete ? 'bg-emerald-400/80' : 'bg-[var(--accent,#06b6d4)]'} height="h-1.5" />
            <span className="text-sm font-semibold text-white/70 tabular-nums shrink-0">{done}/{steps}</span>
          </div>
        )}
      </div>

      <div ref={scroller} className="flex-1 min-h-0 overflow-auto scroll-fade-y px-3 sm:px-4 py-3 flex flex-col gap-3">
        {section.summary && (
          <p className="text-[15px] sm:text-sm text-white/55 leading-relaxed sm:leading-snug">{section.summary}</p>
        )}

        {/* The establishing shot, above the video row: it is the fastest way to
            know you are in the right place, and it costs nothing to scroll past. */}
        {section.image && <ChapterImage image={section.image} />}

        {section.video && <WatchRow video={section.video} label="Watch this chapter" />}

        {hasMap && (
          <button type="button" onClick={onOpenMap}
            className="w-full flex items-center gap-3 px-3 h-14 rounded-xl bg-cyan-500/12 border border-cyan-500/25 active:bg-cyan-500/20 text-left">
            <span className="w-8 h-8 shrink-0 rounded-full bg-cyan-500/80 text-black flex items-center justify-center">
              <MapIcon size={16} />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-semibold text-white/90">Open the map</span>
              <span className="block text-[11px] text-white/40">
                See where these steps happen, and mark your own spots
              </span>
            </span>
            <ChevronRight size={18} className="text-white/30 shrink-0" />
          </button>
        )}

        {/* Both live at the top rather than under the steps: the whole point of
            "I already did this one" is not having to scroll past sixty boxes to
            say so, and a chapter you want rewritten is one you don't want to read. */}
        <div className="grid grid-cols-2 gap-2">
          <button type="button" disabled={steps === 0} onClick={() => onToggleAll(!complete)}
            className={`h-13 rounded-xl text-sm font-semibold flex items-center justify-center gap-2 disabled:opacity-30 ${
              complete
                ? 'bg-white/[0.06] text-white/70 active:bg-white/10'
                : 'bg-emerald-500/15 text-emerald-200 border border-emerald-500/30 active:bg-emerald-500/25'
            }`}>
            {complete ? <><Square size={16} /> Clear all</> : <><CheckCheck size={16} /> Mark all done</>}
          </button>
          <button type="button" disabled={busy} onClick={onRebuild}
            className="h-13 rounded-xl text-sm font-semibold bg-white/[0.06] text-white/70 active:bg-white/10 disabled:opacity-40 flex items-center justify-center gap-2">
            {rebuilding
              ? <><Loader2 size={16} className="animate-spin" /> Rewriting…</>
              : <><RefreshCw size={16} /> Redo this chapter</>}
          </button>
        </div>

        {/* The safe half of "this chapter is thin".
            "Redo" re-researches and replaces the steps, which only keeps the
            ticks whose wording survives the rewrite; this adds explanations,
            sub-steps, pictures and map pins to the steps already here and cannot
            move a single box. For a game someone is part-way through that is a
            different offer entirely, so it gets its own button and says so. */}
        {steps > 0 && (
          <button type="button" disabled={busy} onClick={onEnrich}
            className="h-13 w-full rounded-xl text-sm font-semibold bg-cyan-500/12 border border-cyan-500/25
                       text-cyan-100 active:bg-cyan-500/20 disabled:opacity-40 flex items-center justify-center gap-2">
            <Sparkles size={16} />
            Add detail &amp; pictures
            <span className="text-[11px] font-normal text-white/40">keeps your ticks</span>
          </button>
        )}

        {steps === 0 && (
          <div className="rounded-2xl bg-amber-500/10 border border-amber-500/30 p-4">
            <p className="flex items-center gap-2 text-sm font-semibold text-amber-200">
              {rebuilding
                ? <><Loader2 size={16} className="animate-spin" /> Researching this chapter…</>
                : <><AlertTriangle size={16} /> Nothing researched for this chapter</>}
            </p>
            <p className="text-xs text-amber-100/60 mt-1.5 leading-snug">
              {rebuilding
                ? 'Reading what the community has written about this part. It fills in here when it lands.'
                : section.state === 'pending'
                  ? 'It hasn’t been researched yet — this fills in while the guide is being built.'
                  : '“Redo this chapter” searches again with wider terms. It only touches this chapter — ' +
                    'the rest of the guide and everything you’ve ticked off stays put.'}
            </p>
          </div>
        )}

        {/* Sub-chapters. A finished part collapses to a single line, so a long
            chapter you're half-way through shows the part you're actually on
            rather than thirty struck-through steps you have to scroll past. */}
        {parts.map(part => {
          const open = isOpen(part)
          // shrink-0 below is load-bearing, not spacing. These cards are children
          // of a `flex flex-col` scroll container, so they are flex items with
          // flex-shrink:1 — and `overflow-hidden` (which is what keeps the steps
          // inside the rounded corners) makes their automatic minimum height
          // compute to 0 instead of their content height. A chapter whose steps
          // are taller than the viewport therefore gets SQUASHED rather than
          // scrolled: cards overlap and steps are sliced through the middle. It
          // bites hardest on a phone, where the viewport is shortest.
          return (
            <div key={part.key} className="shrink-0 rounded-2xl border border-hairline bg-white/[0.02] overflow-hidden">
              {/* TWO tap targets, the same split the chapter rows in the list
                  use: the body opens the part, the trailing circle ticks the
                  whole run off where it stands. Picking a guide up part-way
                  through a game means marking several parts done before reading
                  anything, and doing that by opening each one and tapping eight
                  boxes is the work this exists to remove. */}
              {part.title && (
                <div className="w-full flex items-stretch">
                  <button type="button" onClick={() => toggleOpen(part)}
                    aria-expanded={open}
                    className="min-w-0 flex-1 flex items-center gap-3 pl-3.5 pr-2 py-3 text-left active:bg-white/[0.06]">
                    <span className="w-7 h-7 shrink-0 rounded-full flex items-center justify-center bg-white/[0.07] text-white/40">
                      <ChevronRight size={16} className={`transition-transform ${open ? 'rotate-90' : ''}`} />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className={`block text-[15px] sm:text-sm font-semibold leading-tight break-words ${
                        part.complete ? 'text-white/45' : 'text-white/85'
                      }`}>
                        {part.title}
                      </span>
                    </span>
                    <span className="text-xs tabular-nums text-white/40 shrink-0">
                      {part.done}/{part.steps.length}
                    </span>
                  </button>
                  <button type="button"
                    onClick={() => onTogglePart(part.from, !part.complete)}
                    aria-label={part.complete
                      ? `Clear every step in ${part.title}`
                      : `Mark every step in ${part.title} done`}
                    className="w-12 shrink-0 flex items-center justify-center active:bg-white/[0.06]">
                    <span className={`w-7 h-7 rounded-full border-2 flex items-center justify-center transition-colors ${
                      part.complete
                        ? 'bg-emerald-500/30 border-emerald-500/60 text-emerald-300'
                        : 'border-white/25 text-transparent'
                    }`}>
                      <Check size={15} strokeWidth={3} />
                    </span>
                  </button>
                </div>
              )}

              {open && (
                <div className="flex flex-col px-1 pb-1">
                  {part.steps.map(({ step, n }) => (
                    <div key={step.id} data-step-id={step.id}
                      className={`border-b border-white/[0.04] last:border-0 ${step.id === highlightStepId ? 'rounded-lg bg-amber-400/10 ring-1 ring-amber-400/40' : ''}`}>
                    {step.id === highlightStepId && (
                      <p className="px-2.5 pt-2 text-[12px] font-semibold uppercase tracking-[0.12em] text-amber-200/90">You are here</p>
                    )}
                    <button type="button" onClick={() => onToggleStep(step.id)}
                      className="w-full flex items-start gap-2.5 sm:gap-3 py-3 px-2 sm:px-2.5 min-h-13 text-left active:bg-white/[0.05] rounded-lg">
                      <span className={`mt-0.5 w-7 h-7 shrink-0 rounded-md border-2 flex items-center justify-center transition-colors ${
                        step.done
                          ? 'bg-emerald-500/30 border-emerald-500/60 text-emerald-300'
                          : 'border-white/30'
                      }`}>
                        {step.done && <Check size={16} strokeWidth={3} />}
                      </span>
                      {/* Type scale is phone-first, with sm: restoring the kiosk's
                          own sizes. A step is read at arm's length on a 720px
                          panel and at reading distance on a 390px phone, and the
                          note — which carries the actual "how do I do this" — was
                          12px in both. break-words because a step is full of
                          proper nouns and a 390px column has nowhere to put
                          "Gerudo Training Ground" if it can't break it. */}
                      <span className="min-w-0 flex-1">
                        <span className={`block text-[16px] sm:text-[15px] leading-snug break-words ${
                          step.done ? 'line-through text-white/35' : 'text-white/90'
                        }`}>
                          <span className="text-white/30 tabular-nums mr-2">{n}</span>
                          {step.text}
                        </span>
                        {step.note && (
                          <span className={`block text-[14px] sm:text-xs mt-1 leading-relaxed sm:leading-snug break-words ${
                            step.done ? 'text-white/20' : 'text-white/55 sm:text-white/45'
                          }`}>
                            {step.note}
                          </span>
                        )}
                      </span>
                    </button>
                  {/* Sub-steps and the picture sit OUTSIDE the step's own button.
                      They have to: a checkbox nested inside another button is
                      invalid HTML and, more to the point, every tap on a sub
                      would also toggle the step it lives in. */}
                  {step.image && <StepImage image={step.image} dimmed={step.done} />}
                  {step.subs && step.subs.length > 0 && (
                    <div className="flex flex-col pl-10 sm:pl-11 pr-2 pb-2 -mt-1">
                      {step.subs.map(sub => (
                        <button key={sub.id} type="button"
                          onClick={() => onToggleSub(step.id, sub.id)}
                          className="flex items-start gap-2.5 py-2 px-1.5 min-h-11 text-left active:bg-white/[0.05] rounded-lg">
                          {/* Round, where a step's box is square. The shape is the
                              only thing distinguishing the two at a glance once
                              the list is scrolled and the indent is off screen. */}
                          <span className={`mt-px w-6 h-6 shrink-0 rounded-full border-2 flex items-center justify-center transition-colors ${
                            sub.done
                              ? 'bg-emerald-500/25 border-emerald-500/50 text-emerald-300'
                              : 'border-white/25'
                          }`}>
                            {sub.done && <Check size={13} strokeWidth={3} />}
                          </span>
                          <span className={`min-w-0 flex-1 text-[14px] sm:text-[13px] leading-snug break-words ${
                            sub.done ? 'line-through text-white/30' : 'text-white/70'
                          }`}>
                            {sub.text}
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                  </div>
                  ))}
                </div>
              )}
            </div>
          )
        })}

        {section.source && (
          <button type="button"
            onClick={() => openBrowse({ kind: 'web', url: section.source!.url, title: section.title, site: section.source!.site, embeddable: false })}
            className="text-left text-[11px] text-white/30 active:text-white/60 pt-1">
            researched from {section.source.site} — open the page
          </button>
        )}

        {/* Straight into the next chapter, so a play session doesn't bounce back
            through the list every time. The bottom inset keeps the last step and
            these buttons clear of the iPhone's home indicator, which otherwise
            sits on top of them — env() is 0 on the kiosk. */}
        <div className="grid grid-cols-2 gap-2 pt-2 pb-[max(1rem,env(safe-area-inset-bottom))]">
          <button type="button" disabled={index === 0} onClick={() => onJump(-1)}
            className="h-13 rounded-xl text-sm font-semibold bg-white/[0.06] text-white/70 active:bg-white/10 disabled:opacity-30">
            ← Previous
          </button>
          <button type="button" disabled={index === total - 1} onClick={() => onJump(1)}
            className="h-13 rounded-xl text-sm font-semibold bg-white/[0.06] text-white/70 active:bg-white/10 disabled:opacity-30">
            Next →
          </button>
        </div>
      </div>
    </div>
  )
}

// ── Reorder sheet ────────────────────────────────────────────────────────────
// Regenerating with a custom order is the UI half of what the assistant does
// when you say "order it by boss instead" — same `order` field on the server.

function ReorderSheet({
  guide, onClose, onSubmit,
}: {
  guide:    Guide
  onClose:  () => void
  onSubmit: (order: string) => void
}) {
  const [value, setValue] = useState(guide.orderOverride ?? '')
  // Handed to the keyboard so its caret, selection and toolbar act on this
  // field rather than blindly appending at the end.
  const inputRef = useRef<HTMLInputElement>(null)
  const touch = useKeyboardMode() === 'touch'

  const commit = () => {
    onSubmit(value.trim())
    onClose()
  }

  return (
    <div className="absolute inset-0 z-[60] flex flex-col justify-end" onClick={onClose}>
      <div className="absolute inset-0 bg-black/60" />
      <div className="relative bg-[#0e1117] border-t border-hairline rounded-t-3xl notion-sheet"
           onClick={e => e.stopPropagation()}>
        <div className="px-5 pt-3 pb-4">
          <div className="w-10 h-1 rounded-full bg-white/15 mx-auto mb-4" />
          <p className="text-base font-semibold text-white mb-1">Rebuild in a different order</p>
          <p className="text-xs text-white/45 mb-3">
            e.g. “by boss order”, “speedrun route”, “just the side quests”. Leave empty to use however
            the community organizes it. This replaces the guide and every ticked step.
          </p>
          <div className="flex gap-2">
            {/* Not readOnly: Chromium paints no caret in one, and tapping into the
                middle of the text is how you move the caret. inputMode="none"
                is what keeps the native keyboard away. */}
            <input type="text" inputMode={touch ? 'none' : undefined} value={value} ref={inputRef}
              onChange={e => setValue(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') commit() }}
              autoFocus
              placeholder="how should it be organized?"
              className="flex-1 bg-glass-2 text-white rounded-xl px-4 py-3 text-base outline-none placeholder:text-white/25" />
            <button type="button" onClick={commit}
              className="px-5 bg-[var(--accent,#06b6d4)] text-black font-bold rounded-xl active:scale-95">
              Rebuild
            </button>
          </div>
        </div>
        {touch && <TouchKeyboard value={value} onChange={setValue} onDone={commit} targetRef={inputRef} />}
      </div>
    </div>
  )
}

// ── Layer 1: the chapter list ────────────────────────────────────────────────

/**
 * Resolve a chapter the assistant named: a section id, a 1-based number
 * ("chapter 3"), an exact title, or a distinctive part of one.
 */
function resolveChapter(guide: Guide | null, hint: string | undefined): string | null {
  if (!guide || !hint) return null
  const h = hint.trim().toLowerCase()
  if (!h) return null
  const byId = guide.sections.find(s => s.id === hint)
  if (byId) return byId.id
  const num = Number(h.replace(/^chapter\s*/, ''))
  if (Number.isInteger(num) && num >= 1 && num <= guide.sections.length) {
    return guide.sections[num - 1]!.id
  }
  const loose = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '')
  return (
    guide.sections.find(s => s.title.toLowerCase() === h) ??
    guide.sections.find(s => loose(s.title) === loose(h)) ??
    guide.sections.find(s => loose(s.title).includes(loose(h))) ??
    guide.sections.find(s => loose(h).includes(loose(s.title)))
  )?.id ?? null
}

interface Props {
  item:         MediaItem
  guide:        Guide | null
  loading:      boolean
  onClose:      () => void
  onToggleStep: (sectionId: string, stepId: string) => void
  /** Tick one sub-step; the step above it follows on the server. */
  onToggleSub: (sectionId: string, stepId: string, subId: string) => void
  /** Tick a whole sub-chapter, addressed by the index its run starts at. */
  onTogglePart: (sectionId: string, fromIndex: number, done: boolean) => void
  /** Tick or clear every step in one chapter at once. */
  onToggleSection: (sectionId: string, done: boolean) => void
  /** Map editing. `sectionId` null means the whole-game map. */
  onAddPin: (sectionId: string | null, x: number, y: number, label: string) => void
  onMovePin: (sectionId: string | null, pinId: string, x: number, y: number) => void
  onRemovePin: (sectionId: string | null, pinId: string) => void
  onMoveStepPin: (sectionId: string, stepId: string, x: number, y: number) => void
  /** Re-research one chapter, leaving the rest of the guide alone. */
  onRebuildSection: (sectionId: string) => void
  /** Add detail and pictures to one chapter without touching its steps. */
  onEnrichSection: (sectionId: string) => void
  /** Start or rebuild. `order` overrides the community ordering. */
  onGenerate:   (order?: string) => void
  onDelete:     () => void
  /** Chapter the assistant asked for — name, number, or id. */
  chapterHint?: string | undefined
  /** A step to mark, from "I'm stuck" by voice. */
  stepHint?: string | undefined
  /** Bumped per command, so saying it again re-applies the hint after browsing. */
  hintSeq?:     number
}

export function GuideView({
  item, guide, loading, onClose, onToggleStep, onToggleSub, onTogglePart, onToggleSection,
  onRebuildSection, onEnrichSection, onAddPin, onMovePin, onRemovePin, onMoveStepPin,
  onGenerate, onDelete, chapterHint, stepHint, hintSeq = 0,
}: Props) {
  // Which chapter's map is on screen, if any. Held here rather than inside
  // ChapterPage because the map is a full-screen layer over the whole guide, and
  // because a chapter with no map of its own shows the GUIDE's — which
  // ChapterPage has no handle on.
  const [mapOpen, setMapOpen] = useState(false)
  // Taps win over the assistant's hint, but only until the next command: a new
  // hintSeq makes the tap stale and the hint takes over again. Derived rather
  // than an effect, so no render is spent syncing one to the other.
  const [tapped, setTapped] = useState<{ seq: number; id: string | null } | null>(null)
  const [showReorder, setShowReorder]   = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [stuckOpen, setStuckOpen] = useState(false)
  // The step "I'm stuck" found from a tap, which wins over the voice hint until the next command.
  const [foundStep, setFoundStep] = useState<{ seq: number; id: string } | null>(null)

  const generating = guide?.status === 'generating'
  const progress = guide ? guideProgress(guide) : null

  const openId = tapped?.seq === hintSeq ? tapped.id : resolveChapter(guide, chapterHint)
  const setOpenId = (id: string | null) => setTapped({ seq: hintSeq, id })
  const highlight = foundStep?.seq === hintSeq ? foundStep.id : tapped?.seq === hintSeq ? null : (stepHint ?? null)

  const openIndex = guide ? guide.sections.findIndex(s => s.id === openId) : -1
  const openSection = openIndex >= 0 ? guide!.sections[openIndex]! : null

  return (
    <div className="absolute inset-0 z-50 flex flex-col bg-[#07090f]">
      {/* Header — fixed, so the 100% bar is always in view while the list scrolls.
          pt is safe-area aware: on a notched iPhone the overlay is full-bleed
          (viewport-fit=cover), so a flat 1rem puts the title and the close button
          under the Dynamic Island. env() is 0 on the kiosk, which keeps its
          existing 1rem exactly. */}
      <div className="shrink-0 px-3 sm:px-4 pt-[max(1rem,env(safe-area-inset-top))] pb-3 border-b border-hairline">
        <div className="flex items-start gap-3">
          <MediaCover item={item} className="w-[44px] h-[66px] rounded-lg" />
          <div className="min-w-0 flex-1 self-center">
            <p className="text-base font-semibold text-white leading-tight">{item.title}</p>
            <p className="text-xs text-white/40 mt-0.5 leading-snug line-clamp-2">
              {guide?.organization || 'Game guide'}
            </p>
          </div>
          <CloseGuideButton onClick={onClose} />
        </div>

        {progress && (
          <div className="mt-3">
            <div className="flex items-baseline justify-between mb-1.5">
              <span className="text-xs font-medium uppercase tracking-[0.14em] text-white/50">
                Toward 100%
              </span>
              <span className="text-lg font-bold text-white tabular-nums leading-none">
                {progress.percent}%
              </span>
            </div>
            <Bar pct={progress.percent} />
            <p className="text-xs text-white/40 mt-1.5 tabular-nums">
              {progress.counted.done} / {progress.counted.total} steps that count
              {progress.all.total !== progress.counted.total &&
                ` · ${progress.all.total - progress.counted.total} reference`}
            </p>
          </div>
        )}

        {guide && guide.sections.some(x => x.steps.length > 0) && (
          <div className="mt-3"><StuckButton onClick={() => setStuckOpen(true)} /></div>
        )}

        {generating && (
          <div className="mt-3 flex items-center gap-2 text-sm text-[var(--accent,#06b6d4)]">
            <Loader2 size={15} className="animate-spin shrink-0" />
            <span className="truncate">{guide?.phase ?? 'Researching…'}</span>
          </div>
        )}
      </div>

      {/* Chapter list — the scrolling part */}
      <div className="flex-1 min-h-0 overflow-auto scroll-fade-y px-3 sm:px-4 py-3 flex flex-col gap-2.5">
        {loading && !guide && (
          <p className="text-white/45 text-sm text-center py-12">Loading guide…</p>
        )}

        {!loading && !guide && (
          <div className="flex flex-col items-center text-center gap-4 py-10 px-4">
            <ListOrdered size={40} className="text-white/25" />
            <div>
              <p className="text-base font-semibold text-white">No guide yet</p>
              <p className="text-sm text-white/45 mt-1.5 leading-snug">
                I’ll read what this game’s community has written and build a chapter list the way they
                organize it — dungeons or chapters first, then the collectibles and side quests that
                count toward 100%. Each chapter gets its own checklist and a video.
              </p>
              <p className="text-xs text-white/30 mt-2">Takes a few minutes. You can close this and come back.</p>
            </div>
            <button type="button" onClick={() => onGenerate()}
              className="h-13 px-6 rounded-xl bg-[var(--accent,#06b6d4)] text-black font-bold active:scale-95">
              Build the guide
            </button>
          </div>
        )}

        {guide?.status === 'failed' && (
          <div className="rounded-2xl bg-amber-500/10 border border-amber-500/30 p-4">
            <p className="flex items-center gap-2 text-sm font-semibold text-amber-200">
              <AlertTriangle size={16} /> Couldn’t finish this guide
            </p>
            <p className="text-xs text-amber-100/60 mt-1.5 leading-snug">{guide.error}</p>
            <button type="button" onClick={() => onGenerate(guide.orderOverride)}
              className="mt-3 h-11 px-4 rounded-xl bg-amber-400/25 text-amber-100 text-sm font-semibold active:scale-95 flex items-center gap-2">
              <RefreshCw size={15} /> Try again
            </button>
          </div>
        )}

        {guide?.video && <WatchRow video={guide.video} label="Watch the full walkthrough" />}

        {guide && guide.sections.length > 0 && (
          <p className="text-xs font-medium uppercase tracking-[0.14em] text-white/40 px-1 pt-1">
            {guide.sections.length} chapters
          </p>
        )}

        {/* A row is two targets, not one: the body opens the chapter, the trailing
            circle ticks the whole thing off where it stands. Sitting down with a
            guide for a game you're part-way through means marking four chapters
            done before you read anything, and that shouldn't cost four screens
            and two hundred taps. Nested buttons aren't legal, hence the div. */}
        {guide?.sections.map((section, i) => {
          const { done, total, pct, complete } = sectionCounts(section)
          return (
            <div key={section.id}
              className={`w-full rounded-2xl border flex items-stretch transition-colors ${
                complete ? 'bg-emerald-500/[0.07] border-emerald-500/25' : 'bg-glass border-hairline'
              }`}>
              <button type="button" onClick={() => setOpenId(section.id)}
                className="min-w-0 flex-1 text-left p-3 sm:p-3.5 flex items-center gap-2.5 sm:gap-3 active:bg-white/[0.05] rounded-l-2xl">
                <span className={`w-9 h-9 shrink-0 rounded-xl flex items-center justify-center text-sm font-bold tabular-nums ${
                  complete ? 'bg-emerald-500/25 text-emerald-300' : 'bg-white/[0.07] text-white/50'
                }`}>
                  {complete ? <Check size={18} strokeWidth={3} /> : i + 1}
                </span>

                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-2 flex-wrap">
                    <span className="text-[15px] font-semibold text-white leading-tight break-words">{section.title}</span>
                    <span className={`px-2 py-0.5 rounded-full text-[10px] font-semibold uppercase tracking-wider ${KIND_CLASS[section.kind]}`}>
                      {KIND_LABEL[section.kind]}
                    </span>
                    {section.video && <Play size={11} className="text-red-400/80" fill="currentColor" />}
                  </span>

                  {section.state === 'pending' ? (
                    <span className="flex items-center gap-2 mt-1.5 text-xs text-white/40">
                      <Loader2 size={12} className="animate-spin" />
                      {generating ? 'being researched…' : 'waiting to be researched'}
                    </span>
                  ) : total === 0 ? (
                    <span className="flex items-center gap-1.5 mt-1.5 text-xs text-amber-300/70">
                      <AlertTriangle size={12} /> nothing found — open it to redo this chapter
                    </span>
                  ) : (
                    <span className="flex items-center gap-2 mt-1.5">
                      <Bar pct={pct} height="h-1.5"
                           accent={complete ? 'bg-emerald-400/80' : 'bg-[var(--accent,#06b6d4)]'} />
                      <span className="text-xs tabular-nums text-white/50 shrink-0">{done}/{total}</span>
                    </span>
                  )}
                </span>

                <ChevronRight size={20} className="text-white/25 shrink-0" />
              </button>

              <button type="button" disabled={total === 0}
                onClick={() => onToggleSection(section.id, !complete)}
                aria-label={complete ? `Clear ${section.title}` : `Mark ${section.title} complete`}
                className="w-13 sm:w-16 shrink-0 flex items-center justify-center rounded-r-2xl border-l border-white/[0.06] active:bg-white/[0.07] disabled:opacity-20">
                <span className={`w-9 h-9 rounded-full border-2 flex items-center justify-center transition-colors ${
                  complete
                    ? 'bg-emerald-500/30 border-emerald-500/60 text-emerald-300'
                    : 'border-white/25 text-transparent'
                }`}>
                  <Check size={18} strokeWidth={3} />
                </span>
              </button>
            </div>
          )
        })}

        {generating && (guide?.sections.length ?? 0) === 0 && (
          <div className="flex flex-col gap-2.5">
            {/* Skeletons, so the wait for the chapter list has a shape to it. */}
            {[0, 1, 2, 3].map(i => (
              <div key={i} className="h-[76px] shrink-0 rounded-2xl bg-white/[0.04] border border-hairline animate-pulse" />
            ))}
          </div>
        )}

        {guide && (
          <div className="mt-4 pt-4 border-t border-hairline flex flex-col gap-3 pb-[max(1rem,env(safe-area-inset-bottom))]">
            {guide.sources.length > 0 && (
              <div>
                <p className="text-[11px] font-medium uppercase tracking-[0.14em] text-white/35 mb-1.5">
                  Researched from
                </p>
                <div className="flex flex-col gap-1">
                  {guide.sources.map(s => (
                    <button key={s.url} type="button"
                      onClick={() => openBrowse({ kind: 'web', url: s.url, title: s.title || s.site, site: s.site, embeddable: false })}
                      className="text-left text-xs text-white/45 active:text-white/70 truncate">
                      {s.site} — {s.title}
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="grid grid-cols-2 gap-2">
              <button type="button" onClick={() => setShowReorder(true)} disabled={generating}
                className="h-13 rounded-xl text-sm font-semibold bg-white/[0.06] text-white/70 active:bg-white/10 disabled:opacity-40 flex items-center justify-center gap-2">
                <ListOrdered size={16} /> Reorder
              </button>
              <button type="button" onClick={() => onGenerate(guide.orderOverride)} disabled={generating}
                className="h-13 rounded-xl text-sm font-semibold bg-white/[0.06] text-white/70 active:bg-white/10 disabled:opacity-40 flex items-center justify-center gap-2">
                <RefreshCw size={16} /> Rebuild
              </button>
            </div>
            <button type="button"
              onClick={() => { if (confirmDelete) { onDelete(); onClose() } else setConfirmDelete(true) }}
              className={`h-13 rounded-xl text-sm font-semibold flex items-center justify-center gap-2 ${
                confirmDelete
                  ? 'bg-red-500/30 text-red-200 active:bg-red-500/40'
                  : 'bg-red-500/12 text-red-400/80 active:bg-red-500/20'
              }`}>
              <Trash2 size={16} />
              {confirmDelete ? 'Tap again to delete this guide' : 'Delete guide'}
            </button>
            <p className="text-[11px] text-white/25 leading-snug">
              Written by an AI from the pages above — it can be wrong or out of date. Rebuilding
              starts from scratch and clears every tick.
            </p>
          </div>
        )}
      </div>

      {openSection && guide && (
        <ChapterPage
          section={openSection}
          index={openIndex}
          total={guide.sections.length}
          busy={generating}
          onBack={() => setOpenId(null)}
          onClose={onClose}
          onToggleStep={stepId => onToggleStep(openSection.id, stepId)}
          onToggleSub={(stepId, subId) => onToggleSub(openSection.id, stepId, subId)}
          onTogglePart={(from, done) => onTogglePart(openSection.id, from, done)}
          onToggleAll={done => onToggleSection(openSection.id, done)}
          onOpenMap={() => setMapOpen(true)}
          hasMap={!!(openSection.map ?? guide.map)}
          highlightStepId={highlight}
          onStuck={() => setStuckOpen(true)}
          onRebuild={() => onRebuildSection(openSection.id)}
          onEnrich={() => onEnrichSection(openSection.id)}
          onJump={delta => {
            const next = guide.sections[openIndex + delta]
            if (next) setOpenId(next.id)
          }}
        />
      )}

      {/* The map, over everything in the guide. A chapter falls back to the
          whole-game map, and `shared` is what lets the header say which one you
          are looking at — "World map" over Termina is correct, "Chapter map"
          over it would be a small lie repeated on every chapter. */}
      {mapOpen && guide && openSection && (openSection.map ?? guide.map) && (
        <ChapterMapView
          map={(openSection.map ?? guide.map)!}
          section={openSection}
          shared={!openSection.map}
          onClose={() => setMapOpen(false)}
          onAddPin={(x, y, label) => onAddPin(openSection.id, x, y, label)}
          onMovePin={(pinId, x, y) => onMovePin(openSection.id, pinId, x, y)}
          onRemovePin={pinId => onRemovePin(openSection.id, pinId)}
          onMoveStepPin={(stepId, x, y) => onMoveStepPin(openSection.id, stepId, x, y)}
          // Closing the map IS going to the step: the chapter page is already
          // behind it, scrolled where it was. A second navigation would be a
          // second thing to undo.
          onJumpToStep={() => setMapOpen(false)}
        />
      )}

      {stuckOpen && guide && (
        <StuckSheet
          itemId={item.id}
          onClose={() => setStuckOpen(false)}
          onGo={(sectionId, stepId) => {
            setTapped({ seq: hintSeq, id: sectionId })
            setFoundStep({ seq: hintSeq, id: stepId })
            setStuckOpen(false)
          }}
        />
      )}

      {showReorder && guide && (
        <ReorderSheet
          guide={guide}
          onClose={() => setShowReorder(false)}
          onSubmit={order => onGenerate(order || undefined)}
        />
      )}
    </div>
  )
}
