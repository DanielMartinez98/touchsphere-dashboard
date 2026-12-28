// The silent half of a check-in: an urgent one that met a busy screen (a panel
// open, a video playing, a finger on the glass) is shown here instead of
// being spoken over it. Tap to hear it, × to let it go.

import type { Nudge } from '../hooks/useNudges'

export function NudgeBanner({ nudge, onHear, onDismiss }: { nudge: Nudge; onHear: () => void; onDismiss: () => void }) {
  return (
    <div className="fixed top-4 left-1/2 -translate-x-1/2 z-[9450] max-w-[92%] w-[480px] bg-amber-500/20 border border-amber-400/45 backdrop-blur-md rounded-2xl shadow-xl flex items-stretch">
      <button type="button" onClick={onHear} className="flex-1 min-w-0 flex items-center gap-4 text-left px-5 py-4 active:scale-[0.98] transition-transform">
        <span className="w-10 h-10 rounded-xl bg-amber-400/25 flex items-center justify-center flex-shrink-0 text-amber-100" aria-hidden>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" /><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
          </svg>
        </span>
        <span className="flex-1 min-w-0">
          <span className="block text-amber-50 text-[16px] font-semibold truncate">{nudge.short}</span>
          <span className="block text-amber-100/80 text-[13px] mt-0.5 truncate">Tap to hear it</span>
        </span>
      </button>
      <button type="button" onClick={onDismiss} aria-label="Dismiss" className="w-14 flex items-center justify-center text-amber-100/80 text-2xl active:bg-white/10 rounded-r-2xl">×</button>
    </div>
  )
}
