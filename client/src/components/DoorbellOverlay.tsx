// The door camera, full screen (the caption above the picture, never over
// the camera's own timestamp), when someone rings (or when asked to show it).
//
// Above every other window and the away-dim (z 9800), below the lock screen:
// a visitor is the most time-sensitive thing that can happen at the desk, and
// the film or picture underneath is paused, not closed (App passes the ring
// into the players' `hold`). The live view is Smart Calendar's MJPEG of the
// doorbell camera, through this server, in a plain <img>; the snapshot the
// doorbell took on the ring sits behind it until the first live frame lands,
// and stays if the live view can't be had.
//
// The gate and door buttons press the doorbell's own unlock relays, so each
// takes two taps: the first arms it for four seconds, the second opens.

import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { X, DoorOpen, Fence, BellRing, Video } from 'lucide-react'
import { closeDoor, expandDoor, useDoorbell, type DoorbellRing } from '../hooks/useDoorbell'

export function DoorbellOverlay() {
  const { ring, compact } = useDoorbell()
  if (!ring) return null
  return createPortal(compact ? <RingCard ring={ring} /> : <DoorView key={ring.id} ring={ring} />, document.body)
}

function when(at: string): string {
  const t = new Date(at)
  return Number.isNaN(t.getTime()) ? '' : t.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
}

/** Announcements on but the camera off: a card at the top with a way to look. */
function RingCard({ ring }: { ring: DoorbellRing }) {
  useAutoClose(ring)
  return (
    <div className="fixed top-4 left-1/2 -translate-x-1/2 z-[9800] w-[min(520px,92%)] rounded-3xl bg-amber-500/25 border border-amber-300/50 backdrop-blur-md shadow-2xl flex items-center gap-3 p-3">
      <span className="w-12 h-12 rounded-2xl bg-amber-400/30 flex items-center justify-center text-amber-100 shrink-0"><BellRing size={26} /></span>
      <span className="flex-1 min-w-0">
        <span className="block text-white text-lg font-semibold truncate">Someone's at the door</span>
        <span className="block text-amber-50/80 text-sm truncate">{ring.name} · {when(ring.at)}</span>
      </span>
      {ring.hasLive && (
        <button type="button" onClick={expandDoor} className="h-12 px-4 rounded-2xl bg-white/90 text-black font-semibold flex items-center gap-2 active:scale-95">
          <Video size={20} /> Look
        </button>
      )}
      <button type="button" onClick={closeDoor} aria-label="Dismiss" className="w-12 h-12 rounded-full bg-white/15 flex items-center justify-center text-white active:scale-90"><X size={24} /></button>
    </div>
  )
}

function useAutoClose(ring: DoorbellRing) {
  useEffect(() => {
    const ms = Math.max(15, ring.settings.closeAfterSec || 120) * 1000
    const t = setTimeout(closeDoor, ms)
    return () => clearTimeout(t)
  }, [ring])
}

function DoorView({ ring }: { ring: DoorbellRing }) {
  useAutoClose(ring)
  const [liveOk, setLiveOk] = useState<boolean | null>(ring.hasLive ? null : false)
  const [snapOk, setSnapOk] = useState(ring.hasSnapshot)
  const live = `/api/doorbell/${encodeURIComponent(ring.bell)}/live?r=${ring.id}`
  const snap = `/api/doorbell/${encodeURIComponent(ring.bell)}/snapshot?r=${ring.id}`
  const headline = ring.manual ? ring.name : ring.test ? 'Test ring' : "Someone's at the door"

  // Escape closes on a computer.
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') closeDoor() }
    window.addEventListener('keydown', k)
    return () => window.removeEventListener('keydown', k)
  }, [])

  return (
    <div className="fixed inset-0 z-[9800] bg-black flex flex-col select-none">
      <div className="shrink-0 flex items-start gap-3 p-4" style={{ paddingTop: 'max(1rem, env(safe-area-inset-top))' }}>
        <span className="w-12 h-12 rounded-2xl bg-amber-400/25 border border-amber-300/40 flex items-center justify-center text-amber-100 shrink-0"><BellRing size={24} /></span>
        <span className="flex-1 min-w-0">
          <span className="block text-white text-2xl font-semibold truncate">{headline}</span>
          <span className="block text-white/70 text-base truncate">
            {ring.name} · {ring.manual ? 'live' : when(ring.at)}{liveOk ? ' · live' : ''}
          </span>
        </span>
        <button type="button" onClick={closeDoor} aria-label="Close the door camera"
          className="w-14 h-14 shrink-0 rounded-full bg-glass-2 border border-hairline flex items-center justify-center text-white/80 active:scale-90 active:bg-white/25">
          <X size={26} strokeWidth={2.25} />
        </button>
      </div>
      <div className="relative flex-1 min-h-0 flex items-center justify-center">
        {snapOk && liveOk !== true && (
          <img src={snap} alt="" onError={() => setSnapOk(false)} className="absolute inset-0 w-full h-full object-contain" />
        )}
        {ring.hasLive && liveOk !== false && (
          <img src={live} alt={`${ring.name} camera`} onLoad={() => setLiveOk(true)} onError={() => setLiveOk(false)}
            className={`relative max-w-full max-h-full object-contain ${liveOk ? '' : 'opacity-0'}`} />
        )}
        {!snapOk && liveOk === false && (
          <p className="text-white/60 text-lg px-6 text-center">The camera isn't answering right now.</p>
        )}
        {liveOk === null && (
          <span className="absolute bottom-4 left-1/2 -translate-x-1/2 text-white/70 text-sm bg-black/50 rounded-full px-3 py-1">Connecting to the camera…</span>
        )}

      </div>

      {(ring.canGate || ring.canDoor) && (
        <div className="shrink-0 flex gap-3 justify-center p-4" style={{ paddingBottom: 'max(1rem, env(safe-area-inset-bottom))' }}>
          {ring.canGate && <OpenButton ring={ring} which="gate" label="Open gate" icon={<Fence size={22} />} />}
          {ring.canDoor && <OpenButton ring={ring} which="door" label="Unlock door" icon={<DoorOpen size={22} />} />}
        </div>
      )}
    </div>
  )
}

function OpenButton({ ring, which, label, icon }: { ring: DoorbellRing; which: 'gate' | 'door'; label: string; icon: React.ReactNode }) {
  const [state, setState] = useState<'idle' | 'armed' | 'busy' | 'done' | 'failed'>('idle')
  useEffect(() => {
    if (state !== 'armed' && state !== 'done' && state !== 'failed') return
    const t = setTimeout(() => setState('idle'), state === 'armed' ? 4000 : 3000)
    return () => clearTimeout(t)
  }, [state])
  const tap = () => {
    if (state === 'idle' || state === 'failed') { setState('armed'); return }
    if (state !== 'armed') return
    setState('busy')
    fetch(`/api/doorbell/${encodeURIComponent(ring.bell)}/open`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ which }),
    }).then(r => setState(r.ok ? 'done' : 'failed')).catch(() => setState('failed'))
  }
  const text = state === 'armed' ? 'Tap again to open' : state === 'busy' ? 'Opening…' : state === 'done' ? 'Opened' : state === 'failed' ? "Didn't open, try again" : label
  return (
    <button type="button" onClick={tap} disabled={state === 'busy'}
      className={`h-14 px-5 rounded-2xl font-semibold text-lg whitespace-nowrap flex items-center gap-2 active:scale-95 transition-colors ${
        state === 'armed' ? 'bg-amber-400 text-black' : state === 'done' ? 'bg-emerald-500 text-black' : state === 'failed' ? 'bg-red-500/80 text-white' : 'bg-white/15 text-white border border-white/20'}`}>
      {icon}{text}
    </button>
  )
}
