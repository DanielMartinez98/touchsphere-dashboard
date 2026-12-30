// The doorbell on screen: which ring (if any) the door camera is up for.
//
// The server (server/src/doorbell.ts) hears rings from Smart Calendar and
// sends a `doorbell` SSE frame to every screen. This is the module store the
// overlay, the Plex player's hold and the announcement all read, for the same
// reason useBrowse is one: a ring and a spoken "show me the door" both open it,
// and neither can reach into a component's useState.

import { useSyncExternalStore } from 'react'
import { onServerEvent } from './useServerEvents'

export interface DoorbellSettings {
  enabled: boolean; speak: boolean; showCamera: boolean; line: string; closeAfterSec: number
}

export interface DoorbellRing {
  id: string; bell: string; name: string; at: string
  hasLive: boolean; hasSnapshot: boolean; canGate: boolean; canDoor: boolean
  test?: boolean; manual?: boolean
  settings: DoorbellSettings
}

let current: DoorbellRing | null = null
/** A ring announced silently as a card, camera not yet opened. */
let compact = false
const listeners = new Set<() => void>()
const ringListeners = new Set<(r: DoorbellRing) => void>()
const emit = () => { for (const l of listeners) l() }

export function openDoor(r: DoorbellRing, asCard = false): void {
  current = r; compact = asCard; emit()
}
export function expandDoor(): void { if (current) { compact = false; emit() } }
export function closeDoor(): void { if (current) { current = null; compact = false; emit() } }

let snap: { ring: DoorbellRing | null; compact: boolean } = { ring: null, compact: false }
function snapshot() {
  if (snap.ring !== current || snap.compact !== compact) snap = { ring: current, compact }
  return snap
}
function subscribe(cb: () => void) { listeners.add(cb); return () => { listeners.delete(cb) } }

export function useDoorbell() { return useSyncExternalStore(subscribe, snapshot, snapshot) }

/** Called once per new ring (not for a "show me the door"), for the announcement. */
export function onDoorbellRing(cb: (r: DoorbellRing) => void): () => void {
  ringListeners.add(cb)
  return () => { ringListeners.delete(cb) }
}

let wired = false
let lastId = ''
/** Start listening for rings. Idempotent; App calls it once. */
export function listenForDoorbell(): void {
  if (wired) return
  wired = true
  onServerEvent('doorbell', (raw: unknown) => {
    const r = (raw as { ring?: DoorbellRing } | null)?.ring
    if (!r || typeof r.id !== 'string' || r.id === lastId) return
    lastId = r.id
    openDoor(r, !r.manual && r.settings.showCamera === false)
    if (!r.manual) for (const cb of ringListeners) cb(r)
  })
}

/** A short two-note chime, so the ring is heard before the voice has loaded. */
export function playDoorChime(): void {
  try {
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!Ctx) return
    const ctx = new Ctx()
    const note = (freq: number, at: number, len: number) => {
      const o = ctx.createOscillator(), g = ctx.createGain()
      o.type = 'sine'; o.frequency.value = freq
      g.gain.setValueAtTime(0.0001, ctx.currentTime + at)
      g.gain.exponentialRampToValueAtTime(0.35, ctx.currentTime + at + 0.02)
      g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + at + len)
      o.connect(g).connect(ctx.destination)
      o.start(ctx.currentTime + at); o.stop(ctx.currentTime + at + len + 0.05)
    }
    note(659.25, 0, 0.6)    // E5
    note(523.25, 0.45, 0.9) // C5 — "ding dong"
    setTimeout(() => void ctx.close().catch(() => {}), 1800)
  } catch { /* no audio, the voice still speaks */ }
}
