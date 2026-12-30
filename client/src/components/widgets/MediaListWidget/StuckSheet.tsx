// "I'm stuck": the guide asks the computer the game runs on for its screen, a
// local vision model finds the chapter and step it shows, and this sheet says
// where that is, with the screenshot it was read from so a wrong answer is
// easy to spot. The same answer is a voice tool (im_stuck).

import { useEffect, useRef, useState } from 'react'
import { AlertTriangle, CheckCheck, LifeBuoy, Loader2, Volume2, X } from 'lucide-react'

export interface StuckView {
  sectionId:    string
  stepId:       string
  chapterIndex: number
  stepIndex:    number
  chapterTitle: string
  chapterCount: number
  stepCount:    number
  stepText:     string
  note?:        string
  subs?:        string[]
  seen?:        string
  confidence:   'high' | 'medium' | 'low'
  guessed?:     string
  notGame?:     boolean
  machine?:     string
  windowTitle?: string
  earlierOpen:  number
  shotUrl?:     string
}

type State =
  | { phase: 'looking' }
  | { phase: 'done'; view: StuckView; caughtUp?: number }
  | { phase: 'error'; error: string }

/** The round button that starts it, in the guide's header and on a chapter page. */
export function StuckButton({ onClick, compact }: { onClick: () => void; compact?: boolean }) {
  return (
    <button type="button" onClick={onClick}
      className={`${compact ? 'h-14 px-4' : 'h-13 w-full px-4'} rounded-full bg-amber-400/15 border border-amber-400/35 text-amber-100
                  flex items-center justify-center gap-2 active:scale-95 active:bg-amber-400/25 transition-colors`}>
      <LifeBuoy size={18} className="shrink-0" />
      <span className="text-sm font-semibold">I’m stuck</span>
      {!compact && <span className="text-[12px] font-normal text-amber-100/55">find my place from the game screen</span>}
    </button>
  )
}

export function StuckSheet({ itemId, onClose, onGo }: {
  itemId:  string
  onClose: () => void
  /** Open the chapter on the step that was found. */
  onGo:    (sectionId: string, stepId: string) => void
}) {
  const [state, setState] = useState<State>({ phase: 'looking' })
  const [catching, setCatching] = useState(false)
  const audio = useRef<HTMLAudioElement | null>(null)

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const r = await fetch(`/api/guides/${encodeURIComponent(itemId)}/stuck`, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
        })
        const j = await r.json().catch(() => ({})) as StuckView & { error?: string }
        if (cancelled) return
        if (!r.ok) setState({ phase: 'error', error: j.error || `The dashboard answered ${r.status}.` })
        else setState({ phase: 'done', view: j })
      } catch (err) {
        if (!cancelled) setState({ phase: 'error', error: err instanceof Error ? err.message : String(err) })
      }
    })()
    return () => { cancelled = true; audio.current?.pause() }
  }, [itemId])

  const readAloud = (v: StuckView) => {
    audio.current?.pause()
    const text = `${v.stepText}. ${v.note ?? ''}`.trim()
    const a = new Audio(`/api/tts?text=${encodeURIComponent(text.slice(0, 600))}`)
    audio.current = a
    void a.play().catch(() => {})
  }

  const catchUp = async (v: StuckView) => {
    setCatching(true)
    try {
      const r = await fetch(`/api/guides/${encodeURIComponent(itemId)}/steps/${encodeURIComponent(v.sectionId)}/${encodeURIComponent(v.stepId)}/before`, { method: 'POST' })
      const j = await r.json().catch(() => ({})) as { ticked?: number }
      if (r.ok) setState({ phase: 'done', view: { ...v, earlierOpen: 0 }, caughtUp: j.ticked ?? 0 })
    } finally { setCatching(false) }
  }

  return (
    <div className="absolute inset-0 z-[70] flex items-end sm:items-center justify-center bg-black/60" onClick={onClose}>
      <div onClick={e => e.stopPropagation()}
        className="w-full sm:max-w-[560px] max-h-[92%] overflow-auto rounded-t-[28px] sm:rounded-[28px] bg-[#0d1119] border border-hairline
                   p-4 sm:p-5 pb-[max(1rem,env(safe-area-inset-bottom))] flex flex-col gap-3">
        <div className="flex items-center gap-3">
          <span className="w-10 h-10 rounded-2xl bg-amber-400/20 text-amber-200 flex items-center justify-center shrink-0">
            <LifeBuoy size={20} />
          </span>
          <p className="flex-1 text-lg font-semibold text-white">Where you are</p>
          <button type="button" onClick={onClose} aria-label="Close"
            className="w-12 h-12 rounded-full bg-glass-2 border border-hairline text-white/70 flex items-center justify-center active:scale-95">
            <X size={20} />
          </button>
        </div>

        {state.phase === 'looking' && (
          <div className="flex flex-col items-center text-center gap-3 py-8">
            <Loader2 size={30} className="animate-spin text-amber-200" />
            <p className="text-base text-white/85">Looking at your game screen…</p>
            <p className="text-sm text-white/45 leading-snug max-w-[380px]">
              Your computer sends a screenshot, then the AI on your own PC finds the chapter and step it shows.
              This takes up to half a minute.
            </p>
          </div>
        )}

        {state.phase === 'error' && (
          <div className="rounded-2xl bg-amber-500/10 border border-amber-500/30 p-4">
            <p className="flex items-center gap-2 text-sm font-semibold text-amber-200"><AlertTriangle size={16} /> Couldn’t find your place</p>
            <p className="text-sm text-amber-100/70 mt-1.5 leading-snug">{state.error}</p>
          </div>
        )}

        {state.phase === 'done' && (() => {
          const v = state.view
          const guessed = v.guessed || v.notGame
          return (
            <>
              {v.shotUrl && (
                <img src={v.shotUrl} alt="Your screen" className="w-full max-h-[220px] object-contain rounded-xl bg-black/40" />
              )}
              {guessed ? (
                <p className="text-sm text-amber-200/85 leading-snug flex gap-2">
                  <AlertTriangle size={16} className="shrink-0 mt-0.5" />
                  <span>
                    {v.notGame ? 'Your screen didn’t show the game' : `Couldn’t read your screen: ${v.guessed}`}.
                    {' '}This is the first step you haven’t ticked.
                  </span>
                </p>
              ) : (
                <p className="text-sm text-white/55 leading-snug">
                  {v.seen ? <>On screen: <span className="text-white/80">{v.seen}</span></> : 'Read from your screen'}
                  {v.machine && <span className="text-white/35"> · {v.machine}</span>}
                  {v.confidence === 'low' && <span className="text-amber-200/80"> · best guess</span>}
                </p>
              )}

              <div className="rounded-2xl bg-glass border border-hairline p-4">
                <p className="text-[12px] font-medium uppercase tracking-[0.12em] text-white/40">
                  Chapter {v.chapterIndex + 1} · {v.chapterTitle} · step {v.stepIndex + 1} of {v.stepCount}
                </p>
                <p className="text-[17px] text-white leading-snug mt-1.5 break-words">{v.stepText}</p>
                {v.note && <p className="text-[15px] text-white/60 leading-relaxed mt-1.5 break-words">{v.note}</p>}
                {v.subs && v.subs.length > 0 && (
                  <ul className="mt-2 flex flex-col gap-1">
                    {v.subs.map(s => <li key={s} className="text-sm text-white/55 leading-snug">• {s}</li>)}
                  </ul>
                )}
              </div>

              <div className="grid grid-cols-2 gap-2">
                <button type="button" onClick={() => onGo(v.sectionId, v.stepId)}
                  className="h-13 rounded-xl bg-[var(--accent,#06b6d4)] text-black text-sm font-bold active:scale-95">
                  Go to this step
                </button>
                <button type="button" onClick={() => readAloud(v)}
                  className="h-13 rounded-xl bg-white/[0.07] text-white/80 text-sm font-semibold active:bg-white/10 flex items-center justify-center gap-2">
                  <Volume2 size={16} /> Read it out
                </button>
              </div>

              {v.earlierOpen > 0 && !guessed && (
                <button type="button" disabled={catching} onClick={() => void catchUp(v)}
                  className="h-13 rounded-xl bg-emerald-500/15 text-emerald-200 border border-emerald-500/30 text-sm font-semibold active:bg-emerald-500/25 disabled:opacity-50 flex items-center justify-center gap-2">
                  {catching ? <Loader2 size={16} className="animate-spin" /> : <CheckCheck size={16} />}
                  Tick the {v.earlierOpen} step{v.earlierOpen === 1 ? '' : 's'} before it
                </button>
              )}
              {state.caughtUp !== undefined && (
                <p className="text-sm text-emerald-300/80 text-center">Ticked {state.caughtUp} step{state.caughtUp === 1 ? '' : 's'}.</p>
              )}
            </>
          )
        })()}
      </div>
    </div>
  )
}
