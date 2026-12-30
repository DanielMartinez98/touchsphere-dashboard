// The rest-mode backdrop painted overnight, and the one-line card that asks
// whether to keep it. See server/src/daily-picture.ts.
//
// The picture sits UNDER the mode's gradient layers, with a veil over it so
// the corners and the clock stay readable. The card only appears while the
// picture has no verdict, in the slot the work timer uses in work mode (this
// is rest mode, where that slot is free), and steps aside during a voice turn.

import { useState } from 'react'
import { Check, X } from 'lucide-react'
import { dailyActions, useDailyPicture } from '../hooks/useDailyPicture'

export function DailyBackdrop({ show }: { show: boolean }) {
  const { view } = useDailyPicture()
  const b = view?.backdrop
  const [loaded, setLoaded] = useState('')
  if (!show || !b) return null
  return (
    <div aria-hidden className="absolute inset-0 pointer-events-none">
      <img
        src={b.url}
        alt=""
        onLoad={() => setLoaded(b.url)}
        className={`absolute inset-0 w-full h-full object-cover transition-opacity duration-[1500ms] ${loaded === b.url ? 'opacity-100' : 'opacity-0'}`}
      />
      <div className="absolute inset-0" style={{ background: `rgb(0 0 0 / ${view!.settings.dim})` }} />
      {/* Darker at the edges, where the cards are. */}
      <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_center,transparent_35%,rgb(0_0_0/0.55)_100%)]" />
    </div>
  )
}

export function DailyVerdictCard({ hidden }: { hidden: boolean }) {
  const { view } = useDailyPicture()
  const b = view?.backdrop
  const [busy, setBusy] = useState(false)
  if (hidden || !b || b.verdict) return null
  const act = async (f: (day: string) => Promise<unknown>) => {
    setBusy(true)
    try { await f(b.day) } finally { setBusy(false) }
  }
  const about = b.theme.length ? b.theme.join(' · ') : 'Painted overnight'
  return (
    <div className="absolute left-1/2 -translate-x-1/2 bottom-[88px] sm:bottom-[96px] sm:portrait:bottom-[276px] xl:landscape:bottom-[108px] z-20 w-[min(92vw,440px)] rounded-[24px] border border-violet-300/30 bg-black/55 backdrop-blur-xl shadow-lg">
      <div className="flex items-center gap-3 pl-4 pr-2 py-2">
        <div className="flex-1 min-w-0">
          <p className="text-[16px] font-semibold text-white leading-tight truncate">Picture of the day</p>
          <p className="text-[14px] text-white/60 leading-tight truncate mt-0.5">{about} · {b.styleLabel}</p>
        </div>
        <button
          type="button"
          disabled={busy}
          onClick={() => { void act(dailyActions.skip) }}
          className="h-12 px-4 rounded-2xl bg-white/10 text-white/85 text-[15px] font-medium flex items-center gap-1.5 active:scale-95 transition-transform disabled:opacity-50"
        >
          <X size={18} /> Skip
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => { void act(dailyActions.keep) }}
          className="h-12 px-4 rounded-2xl bg-violet-500/80 text-white text-[15px] font-semibold flex items-center gap-1.5 active:scale-95 transition-transform disabled:opacity-50"
        >
          <Check size={18} /> Keep
        </button>
      </div>
    </div>
  )
}
