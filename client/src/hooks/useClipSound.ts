import { useSyncExternalStore } from 'react'

// Whether Animate's clips play with sound, one choice per device. See
// components/ClipVideo.tsx.

const KEY = 'image.clipSound'
let soundOn = (() => { try { return localStorage.getItem(KEY) !== 'off' } catch { return true } })()
// Muted for this page because the browser refused sound, not because it was asked.
let blocked = false

const listeners = new Set<() => void>()
const emit = () => listeners.forEach(l => l())
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l) } }
const snapshot = () => (soundOn && !blocked ? 'on' : 'off')

export function setClipSound(on: boolean) {
  soundOn = on
  blocked = false
  try { localStorage.setItem(KEY, on ? 'on' : 'off') } catch { /* private mode */ }
  emit()
}

export function useClipSound(): boolean {
  return useSyncExternalStore(subscribe, snapshot) === 'on'
}


/** The browser refused to start a clip with sound: show it as muted until a tap. */
export function markClipSoundBlocked() {
  blocked = true
  emit()
}
