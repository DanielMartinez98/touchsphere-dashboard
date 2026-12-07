// The pieces every part of the Claude corner draws with: a section title, a
// text that is cut to a few lines until asked for, a copy button, a button
// that asks twice, and the bottom sheet.
//
// Every string these show is text a person or a model wrote somewhere else,
// so it is only ever rendered as text.

import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Check, ChevronDown, ChevronRight, Copy, Loader2, X } from 'lucide-react'
import { AGENTS_ACCENT } from '../../../hooks/useAgents'
import { copyText, messageOf } from './util'

export function Chevron({ open, size = 20 }: { open: boolean; size?: number }) {
  return open
    ? <ChevronDown size={size} className="shrink-0 text-white/50" aria-hidden />
    : <ChevronRight size={size} className="shrink-0 text-white/50" aria-hidden />
}

export function SectionTitle({ children, aside }: { children: React.ReactNode; aside?: React.ReactNode }) {
  return (
    // On a phone the aside goes under the title when the two do not fit on one line.
    <h3 className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 px-1 text-[14px] uppercase tracking-[0.14em] text-white/50 font-semibold">
      <span className="min-w-0">{children}</span>
      {aside ? <span className="ml-auto min-w-0 text-right normal-case tracking-normal font-normal text-white/45 tabular-nums">{aside}</span> : null}
    </h3>
  )
}

/** A small label on a row: where it runs, how it was started. */
export function Chip({ children }: { children: React.ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1 text-[14px] font-medium leading-none px-2.5 py-1.5 rounded-full bg-white/10 text-white/65 whitespace-nowrap">
      {children}
    </span>
  )
}

/** A sentence about something that went wrong, where the finger was. */
export function Problem({ children }: { children: React.ReactNode }) {
  return <p role="alert" className="selectable-text text-[16px] leading-snug text-red-300 [overflow-wrap:anywhere]">{children}</p>
}

/**
 * A text cut to a few lines, with "Show all" under it when there is more.
 *
 * A clamp rather than a box that scrolls: a scrolling box inside the panel
 * takes the finger's drag for itself and the panel stops moving. Whether
 * there IS more is measured (a ResizeObserver on the paragraph), because a
 * guess from the length is wrong on one of the three screens this runs on,
 * and the wrong way round hides text behind nothing. `more` says the text
 * itself is only a start (a list sent the first part of a long answer), and
 * `onShowAll` is where the parent fetches the rest.
 */
export function ClampText({ text, lines, className = '', more = false, onShowAll }: {
  text: string
  lines: number
  className?: string
  more?: boolean
  onShowAll?: () => void
}) {
  const ref = useRef<HTMLParagraphElement | null>(null)
  const [open, setOpen] = useState(false)
  const [clipped, setClipped] = useState(false)

  useEffect(() => {
    const el = ref.current
    if (!el || open || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => setClipped(el.scrollHeight > el.clientHeight + 1))
    ro.observe(el)
    return () => ro.disconnect()
  }, [open, text, lines])

  const toggle = () => {
    if (!open) onShowAll?.()
    setOpen(v => !v)
  }

  return (
    <div className="min-w-0 flex flex-col items-start">
      <p ref={ref}
         className={`selectable-text w-full whitespace-pre-wrap [overflow-wrap:anywhere] ${className}`}
         style={open ? undefined : { display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: lines, overflow: 'hidden' }}>
        {text}
      </p>
      {(open || clipped || more) && (
        <button type="button" onClick={toggle} aria-expanded={open}
          className="min-h-11 pr-3 text-[15px] font-semibold active:opacity-70" style={{ color: AGENTS_ACCENT }}>
          {open ? 'Show less' : 'Show all'}
        </button>
      )}
    </div>
  )
}

/**
 * Copy. `text` may be a function for a text that has to be fetched first (the
 * whole of an answer the list only carries the start of).
 */
export function CopyButton({ text, label, words = 'Copy', square = false, onError }: {
  text: string | (() => Promise<string>)
  label: string
  words?: string
  /** Icon only, 48px: beside a command box. */
  square?: boolean
  onError?: (message: string) => void
}) {
  const [state, setState] = useState<'idle' | 'busy' | 'done' | 'failed'>('idle')
  const copy = async () => {
    if (state === 'busy') return
    setState('busy')
    try {
      const ok = await copyText(typeof text === 'function' ? await text() : text)
      setState(ok ? 'done' : 'failed')
    } catch (e) {
      setState('failed')
      onError?.(messageOf(e))
    }
    window.setTimeout(() => setState('idle'), 2000)
  }
  const icon = state === 'busy' ? <Loader2 size={18} className="animate-spin" />
    : state === 'done' ? <Check size={18} className="text-emerald-300" />
    : <Copy size={18} />
  if (square) {
    return (
      <button type="button" onClick={() => void copy()} aria-label={label}
        className="w-12 h-12 rounded-xl bg-white/10 border border-hairline flex items-center justify-center shrink-0 text-white/80 active:scale-90">
        {icon}
      </button>
    )
  }
  return (
    <button type="button" onClick={() => void copy()} aria-label={label}
      className="min-h-11 px-4 rounded-full bg-white/5 border border-hairline text-[15px] text-white/75 flex items-center gap-2 active:scale-95">
      {icon}{state === 'done' ? 'Copied' : state === 'failed' ? 'Could not copy' : words}
    </button>
  )
}

/**
 * A button that asks once more before it does it: "Remove" → "Really
 * remove?". The second tap has five seconds; after that it is "Remove" again.
 * A refusal goes to `onError`, for the parent to print beside it.
 */
export function TwoTap({ label, confirm, icon, onConfirm, onError }: {
  label: string
  confirm: string
  icon?: React.ReactNode
  onConfirm: () => Promise<unknown> | void
  onError?: (message: string | null) => void
}) {
  const [armed, setArmed] = useState(false)
  const [busy, setBusy] = useState(false)
  const timer = useRef(0)
  const tap = async () => {
    window.clearTimeout(timer.current)
    if (!armed) {
      setArmed(true)
      timer.current = window.setTimeout(() => setArmed(false), 5000)
      return
    }
    setBusy(true)
    onError?.(null)
    try { await onConfirm() } catch (e) { onError?.(messageOf(e)) }
    setBusy(false)
    setArmed(false)
  }
  return (
    <button type="button" onClick={() => void tap()} disabled={busy}
      className={`min-h-11 px-4 rounded-full border text-[15px] flex items-center gap-2 active:scale-95 disabled:opacity-50 ${
        armed ? 'bg-red-500/20 border-red-400/60 text-red-200 font-semibold' : 'bg-white/5 border-hairline text-white/65'}`}>
      {busy ? <Loader2 size={17} className="animate-spin" /> : icon}{armed ? confirm : label}
    </button>
  )
}

/**
 * A bottom sheet, pinned to the screen and rendered at the document body.
 *
 * Both halves matter. `fixed` is relative to the nearest ancestor with a
 * transform, and the panel this is opened from sits inside one (the corner's
 * opening animation), under a scroll container: placed there, a sheet opens
 * wherever the panel happens to be scrolled to. At the body, the bottom is
 * the bottom of the screen.
 *
 * It rides on top of the on-screen keyboard (`--ts-keyboard-h`) instead of
 * padding itself with `kb-room`, so a field in it is never under the board,
 * and it carries `data-keyboard-keep`, so a tap on the sheet's own rows while
 * the board is up does not close the board and drop the sheet under the finger.
 */
export function Sheet({ title, onClose, children, footer }: {
  title: string
  onClose: () => void
  children: React.ReactNode
  footer?: React.ReactNode
}) {
  return createPortal(
    <div className="fixed inset-x-0 top-0 z-[9050] flex flex-col justify-end" style={{ bottom: 'var(--ts-keyboard-h, 0px)' }}>
      <div className="absolute inset-0 bg-black/60" onClick={onClose} />
      <div data-keyboard-keep role="dialog" aria-label={title}
           className="relative w-full max-w-3xl mx-auto max-h-[88%] flex flex-col bg-[#0e1117] border-t border-hairline rounded-t-3xl notion-sheet text-white">
        <div className="shrink-0 px-5 pt-3 pb-1">
          <div className="w-10 h-1 rounded-full bg-white/15 mx-auto mb-2" />
          <div className="flex items-center gap-3">
            <h2 className="text-[18px] font-semibold leading-snug min-w-0 flex-1">{title}</h2>
            <button type="button" onClick={onClose} aria-label="Close"
              className="w-11 h-11 -mr-1 rounded-full bg-white/5 border border-hairline flex items-center justify-center text-white/70 active:scale-90 shrink-0">
              <X size={20} />
            </button>
          </div>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-3">{children}</div>
        {footer ? (
          <div className="shrink-0 px-5 pt-2" style={{ paddingBottom: 'max(1.25rem, env(safe-area-inset-bottom))' }}>{footer}</div>
        ) : null}
      </div>
    </div>,
    document.body,
  )
}
