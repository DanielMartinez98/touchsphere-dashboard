// Check-ins on the kiosk: when to say what the server proposed (server/src/nudges.ts).
//
// The server decides WHETHER there is something worth saying and whether
// anyone is there. This hook decides WHEN, because only the kiosk can tell
// that the screen is in use — and that must stay here: which panel is open,
// whether a video plays, whether the keyboard is up. None of it is sent
// anywhere; the server only ever hears "said", "shown", "expired" or "busy".
//
// A free moment is: the voice loop idle, no panel or full-screen window open,
// no keyboard up, no touch for BUSY_TOUCH_MS, and the page visible. A check-in
// waits for one until it expires. An urgent one (a meeting in ten minutes)
// that keeps meeting a busy screen is shown as a silent banner instead of
// being spoken over whatever is happening.

import { useCallback, useEffect, useRef, useState } from 'react'
import { onServerEvent } from './useServerEvents'
import { useBrowse } from './useBrowse'
import { useImageTarget } from './useImageOverlay'
import { useGuideTarget } from './useGuideOverlay'
import { usePlexPlayerTarget } from './usePlex'
import { useFocusTimer } from './useFocusTimer'
import type { VoiceState } from './useVoice'

export interface Nudge {
  id: string; key: string
  source: 'arrival' | 'calendar' | 'claude' | 'break' | 'weather' | 'test'
  urgency: 'urgent' | 'normal'
  text: string; short: string; why: string
  followUp: boolean
  createdAt: number; expiresAt: number
}

/** A touch this recent means a finger is on the glass doing something. */
const BUSY_TOUCH_MS = 45_000
/** An urgent check-in that has waited this long on a busy screen becomes a banner. */
const URGENT_WAIT_MS = 60_000
const CLIENT_ID = `kiosk-${Math.random().toString(36).slice(2, 8)}`

const post = (url: string, body: unknown = {}) =>
  fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

function keyboardUp(): boolean {
  const h = getComputedStyle(document.documentElement).getPropertyValue('--ts-keyboard-h').trim()
  return !!h && h !== '0px'
}

/** Why now is not a good moment, or null when it is. Pure apart from the DOM reads. */
export function busyReason(o: {
  voiceBusy: boolean; panelOpen: boolean; overlayOpen: boolean; touchedAgoMs: number
}): string | null {
  if (o.voiceBusy) return 'already talking'
  if (document.visibilityState !== 'visible') return 'screen not visible'
  if (o.overlayOpen) return 'a window is open'
  if (o.panelOpen) return 'a panel is open'
  if (keyboardUp()) return 'typing'
  if (o.touchedAgoMs < BUSY_TOUCH_MS) return 'the screen is being used'
  return null
}

export function useNudges({ voice, panelOpen, enabled }: {
  voice: VoiceState
  /** A corner's panel or Settings is open. */
  panelOpen: boolean
  /** Kiosk only, never a phone, never while locked. */
  enabled: boolean
}) {
  const [pending, setPending] = useState<Nudge | null>(null)
  const [banner, setBanner] = useState<Nudge | null>(null)
  const touchedAt = useRef(0)
  const waitingSince = useRef(0)
  const lastReason = useRef('')
  const delivering = useRef(false)

  const browse = useBrowse(), image = useImageTarget(), guide = useGuideTarget(), plex = usePlexPlayerTarget()
  const focus = useFocusTimer()
  const overlayOpen = !!(browse || image || guide || plex)
  const voiceBusy = voice.isListening || voice.isSpeaking || voice.isThinking || voice.isTranscribing

  // What the server offers, now and from here on.
  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    fetch('/api/nudges').then(r => r.json()).then((j: { pending?: Nudge | null }) => {
      if (!cancelled && j.pending) setPending(j.pending)
    }).catch(() => { /* the SSE frame will do */ })
    const off = onServerEvent('nudge', (raw: unknown) => {
      const n = (raw as { nudge?: Nudge | null } | null)?.nudge ?? null
      setPending(n)
      waitingSince.current = n ? Date.now() : 0
    })
    return () => { cancelled = true; off() }
  }, [enabled])

  // A touch, for "the screen is being used" and, once a minute at most, for
  // the server's "someone is there" when there is no desk sensor.
  useEffect(() => {
    if (!enabled) return
    let reported = 0
    const tz = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone } catch { return undefined } })()
    // The server's clock is UTC; quiet hours and "good morning" are ours.
    void post('/api/nudges/activity', { touch: false, tz }).catch(() => {})
    const on = () => {
      touchedAt.current = Date.now()
      if (Date.now() - reported > 60_000) { reported = Date.now(); void post('/api/nudges/activity', { tz }).catch(() => {}) }
    }
    window.addEventListener('pointerdown', on, { passive: true })
    return () => window.removeEventListener('pointerdown', on)
  }, [enabled])

  const done = useCallback((n: Nudge, outcome: string, note?: string) => {
    void post(`/api/nudges/${n.id}/done`, { outcome, note }).catch(() => {})
    setPending(p => (p?.id === n.id ? null : p))
  }, [])

  const say = useCallback(async (n: Nudge): Promise<boolean> => {
    if (delivering.current) return false
    delivering.current = true
    try {
      const res = await post(`/api/nudges/${n.id}/claim`, { client: CLIENT_ID })
      if (!res.ok) { setPending(p => (p?.id === n.id ? null : p)); return false }
      const spoke = await voice.speakFirst(n.text, n.followUp)
      done(n, spoke ? 'said' : 'dropped', spoke ? undefined : 'could not be spoken')
      return spoke
    } catch {
      return false
    } finally { delivering.current = false }
  }, [voice, done])

  // The loop: every couple of seconds, is this a free moment?
  useEffect(() => {
    if (!enabled || !pending) return
    const check = () => {
      const n = pending
      if (Date.now() > n.expiresAt) { done(n, lastReason.current ? 'busy' : 'expired', lastReason.current || undefined); return }
      if (n.source === 'break' && focus.status === 'running') { done(n, 'dropped', 'the focus timer is running'); return }
      // "Try one now" is tapped from Settings, so the panel is open and the
      // screen was just touched: waiting for a free moment meant it never came.
      const why = n.source === 'test'
        ? (voiceBusy ? 'already talking' : null)
        : busyReason({ voiceBusy, panelOpen, overlayOpen, touchedAgoMs: Date.now() - touchedAt.current })
      lastReason.current = why ?? ''
      if (!why) { void say(n); return }
      // Never spoken over a busy screen; an urgent one becomes a quiet banner.
      if (n.urgency === 'urgent' && !voiceBusy && Date.now() - (waitingSince.current || n.createdAt) > URGENT_WAIT_MS) {
        setBanner(n)
        done(n, 'shown', why)
      }
    }
    check()
    const t = window.setInterval(check, 2500)
    return () => window.clearInterval(t)
  }, [enabled, pending, voiceBusy, panelOpen, overlayOpen, focus.status, say, done])

  // A banner goes away by itself: it is a reminder, not a task.
  useEffect(() => {
    if (!banner) return
    const t = window.setTimeout(() => setBanner(null), Math.max(15_000, Math.min(120_000, banner.expiresAt - Date.now())))
    return () => window.clearTimeout(t)
  }, [banner])

  return {
    banner,
    dismissBanner: () => setBanner(null),
    /** Tap on the banner: hear it now. */
    hearBanner: () => { const b = banner; setBanner(null); if (b) void voice.speakFirst(b.text, b.followUp) },
  }
}
