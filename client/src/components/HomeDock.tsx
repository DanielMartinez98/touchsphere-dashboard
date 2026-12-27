import { Keyboard, Mic, MicOff, Settings } from 'lucide-react'
import { useMuted, toggleMuted } from '../hooks/useMuted'
import { useRipple } from '../hooks/useRipple'

/** Opens the typing sheet that VoiceInterface owns. */
export const OPEN_TYPING = 'ts:open-typing'

/**
 * The bottom centre of the wall: Settings, the microphone and typing, as one
 * dock between the two bottom corners.
 *
 * They used to be three separate things: the gear and the mic as two loose
 * circles, and the keyboard button floating on the sphere at the lower right,
 * where nothing said what it was and it covered the orb. As one row they read
 * as the screen's own controls, each with a word under it, and all three are
 * where a thumb already is.
 */
export function HomeDock() {
  const muted = useMuted()
  return (
    <div className="absolute bottom-[calc(0.5rem+env(safe-area-inset-bottom))] sm:bottom-3 xl:landscape:bottom-5 left-1/2 -translate-x-1/2 z-20 flex items-end gap-1 p-1 rounded-[28px] bg-black/55 backdrop-blur-xl border border-white/10 shadow-[0_18px_40px_-18px_rgba(0,0,0,0.9)]">
      <DockButton label="Settings" onClick={() => window.dispatchEvent(new CustomEvent('ts:open-settings'))}>
        <Settings size={24} />
      </DockButton>
      {/* Muting releases the mic device entirely: the wake-word listener tears
          down and orb taps stop opening the mic. Red so a muted wall is
          unmistakable from across the room. */}
      <DockButton label={muted ? 'Muted' : 'Mic'} aria={muted ? 'Unmute microphone' : 'Mute microphone'} pressed={muted} onClick={toggleMuted} danger={muted}>
        {muted ? <MicOff size={24} /> : <Mic size={24} />}
      </DockButton>
      <DockButton label="Type" aria="Type to the assistant" onClick={() => window.dispatchEvent(new CustomEvent(OPEN_TYPING))}>
        <Keyboard size={24} />
      </DockButton>
    </div>
  )
}

function DockButton({ label, aria, onClick, pressed, danger, children }: {
  label: string
  aria?: string
  onClick: () => void
  pressed?: boolean
  danger?: boolean
  children: React.ReactNode
}) {
  const { onPointerDown, rippleLayer } = useRipple()
  return (
    <button
      type="button"
      onClick={onClick}
      onPointerDown={onPointerDown}
      aria-label={aria ?? label}
      aria-pressed={pressed}
      className={`relative overflow-hidden w-[54px] sm:w-[60px] h-[58px] sm:h-[64px] rounded-[24px] flex flex-col items-center justify-center gap-0.5 active:scale-90 transition ${
        danger ? 'bg-red-500/25 text-red-200 border border-red-400/60' : 'text-white/80 border border-transparent active:bg-white/10'}`}
    >
      {rippleLayer}
      {children}
      <span className="text-[12px] font-medium leading-none">{label}</span>
    </button>
  )
}
