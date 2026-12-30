// The morning server check-up, client half (server: checkup.ts).
//
// One module store, because three things read it: the toast that says a new
// morning report is in, the full-screen card, and Settings → Check-up. The
// report arrives on GET once and then on the `checkup` SSE frame, which the
// server sends after every run and after every fix.

import { useSyncExternalStore } from 'react'
import { onServerEvent } from './useServerEvents'
import { requestPlexPanel } from './usePlex'

export type CheckLevel = 'ok' | 'info' | 'warn' | 'error'

export interface CheckFix {
  id: string
  label: string
  confirm?: string
  open?: 'downloads' | 'missing' | 'aibox' | 'server'
  done?: string
}
export interface CheckItem { id: string; level: CheckLevel; title: string; detail: string; lines?: string[]; fixes: CheckFix[] }
export interface CheckSection { id: string; label: string; level: CheckLevel; summary: string; items: CheckItem[] }
export interface CheckupReport { id: string; at: string; kind: 'morning' | 'manual'; tookMs: number; level: CheckLevel; headline: string; sections: CheckSection[] }
export interface CheckupSettings { enabled: boolean; time: string }

interface State {
  loaded: boolean
  report: CheckupReport | null
  settings: CheckupSettings
  running: boolean
  /** The id of the last report this device has looked at. */
  seen: string
  /** Whether the Plex corner (and so Downloads) exists on this screen right now. */
  plexHere: boolean
  error: string | null
}

let state: State = {
  loaded: false, report: null, settings: { enabled: true, time: '08:00' }, running: false,
  seen: (() => { try { return localStorage.getItem('checkup.seen') ?? '' } catch { return '' } })(),
  plexHere: true, error: null,
}
const listeners = new Set<() => void>()
function set(patch: Partial<State>) { state = { ...state, ...patch }; listeners.forEach(cb => cb()) }

let started = false
function start() {
  if (started) return
  started = true
  void refresh()
  // Anything can bring the card up by event, as Settings is: a voice reply, a
  // notification, a test.
  window.addEventListener('ts:open-checkup', () => openCheckup())
  onServerEvent('checkup', (data: unknown) => {
    const d = data as { report?: CheckupReport; settings?: CheckupSettings }
    set({ ...(d.report ? { report: d.report } : {}), ...(d.settings ? { settings: d.settings } : {}) })
  })
}

async function refresh() {
  try {
    const r = await fetch('/api/checkup')
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    const j = await r.json() as { report: CheckupReport | null; settings: CheckupSettings; running: boolean }
    set({ loaded: true, report: j.report, settings: j.settings, running: j.running, error: null })
  } catch (err) {
    set({ loaded: true, error: err instanceof Error ? err.message : String(err) })
  }
}

export function useCheckup(): State {
  start()
  return useSyncExternalStore(cb => { listeners.add(cb); return () => { listeners.delete(cb) } }, () => state)
}

export async function runCheckupNow(): Promise<void> {
  set({ running: true, error: null })
  try {
    const r = await fetch('/api/checkup/run', { method: 'POST' })
    const j = await r.json() as { report?: CheckupReport; error?: string }
    if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`)
    set({ report: j.report ?? state.report })
  } catch (err) {
    set({ error: err instanceof Error ? err.message : String(err) })
  } finally {
    set({ running: false })
  }
}

export async function saveCheckupSettings(patch: Partial<CheckupSettings>): Promise<void> {
  set({ settings: { ...state.settings, ...patch } })
  try {
    const r = await fetch('/api/checkup/settings', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch) })
    const j = await r.json() as { settings?: CheckupSettings }
    if (j.settings) set({ settings: j.settings })
  } catch { void refresh() }
}

/** Do one fix. Resolves with the sentence to show under it. */
export async function doCheckupFix(fix: CheckFix): Promise<{ ok: boolean; detail: string }> {
  if (fix.open) { openFrom(fix.open); return { ok: true, detail: '' } }
  try {
    const r = await fetch('/api/checkup/fix', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: fix.id }) })
    const j = await r.json() as { ok?: boolean; detail?: string; error?: string }
    return { ok: r.ok && j.ok !== false, detail: j.detail ?? j.error ?? `HTTP ${r.status}` }
  } catch (err) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) }
  }
}

function openFrom(where: NonNullable<CheckFix['open']>) {
  closeCheckup()
  if (where === 'downloads' || where === 'missing') requestPlexPanel({ tab: 'downloads' })
  else window.dispatchEvent(new CustomEvent('ts:open-settings', { detail: { tab: where } }))
}

export function markCheckupSeen(id: string | undefined) {
  if (!id || state.seen === id) return
  try { localStorage.setItem('checkup.seen', id) } catch { /* fine */ }
  set({ seen: id })
}

/** App.tsx says whether the Plex corner is on screen (it is the rest-mode corner). */
export function setCheckupPlexHere(here: boolean) {
  if (state.plexHere !== here) set({ plexHere: here })
}

// ── The full-screen card ─────────────────────────────────────────────────────

let openState = false
const openListeners = new Set<() => void>()
export function openCheckup() { openState = true; openListeners.forEach(cb => cb()) }
export function closeCheckup() { openState = false; openListeners.forEach(cb => cb()) }
export function useCheckupOpen(): boolean {
  return useSyncExternalStore(cb => { openListeners.add(cb); return () => { openListeners.delete(cb) } }, () => openState)
}
