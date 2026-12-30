// Picture of the day: the overnight rest-mode backdrop (server/src/daily-picture.ts).
//
// One module store shared by App (the backdrop and its Keep / Skip card) and
// Settings → Drawing, fed by one GET and the `daily-picture` SSE frame the
// server sends on every change, so a tap on the phone moves the wall at once.

import { useEffect, useState } from 'react'
import { onServerEvent } from './useServerEvents'

export interface DailySettings {
  on: boolean
  hour: number
  shape: 'portrait' | 'landscape'
  models: string[]
  weather: boolean
  season: boolean
  watching: boolean
  dim: number
}

export interface DailyEntry {
  day: string
  status: 'drawing' | 'ready' | 'failed'
  style: string
  styleLabel: string
  request: string
  theme: string[]
  prompt?: string
  imageId?: string
  file?: string
  error?: string
  verdict?: 'kept' | 'skipped'
  at: string
}

export interface DailyView {
  settings: DailySettings
  timeZone: string
  day: string
  today: DailyEntry | null
  backdrop: {
    day: string; imageId: string; url: string; style: string; styleLabel: string
    theme: string[]; verdict: 'kept' | 'skipped' | null
  } | null
  waiting: string
  likes: { style: string; label: string; kept: number; skipped: number; score: number }[]
  history: DailyEntry[]
}

let view: DailyView | null = null
let error = ''
const listeners = new Set<() => void>()
const emit = () => { for (const l of listeners) l() }
let started = false

function set(next: DailyView | null, err = ''): void { if (next) view = next; error = err; emit() }

async function load(): Promise<void> {
  try {
    const res = await fetch('/api/daily-picture')
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    set(await res.json() as DailyView)
  } catch (e) {
    set(null, e instanceof Error ? e.message : 'unreachable')
    // A busy minute (a 429) or a restart: try again shortly rather than in 15 minutes.
    setTimeout(() => { void load() }, 20_000)
  }
}

async function post(path: string, body: unknown = {}): Promise<{ ok: boolean; why?: string }> {
  try {
    const res = await fetch(`/api/daily-picture${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })
    const j = await res.json().catch(() => null) as (DailyView & { ok?: boolean; why?: string; error?: string }) | null
    if (j && 'settings' in j) set(j)
    return { ok: res.ok, why: j?.why ?? j?.error }
  } catch (e) { return { ok: false, why: e instanceof Error ? e.message : 'unreachable' } }
}

function start(): void {
  if (started) return
  started = true
  void load()
  onServerEvent('daily-picture', d => { if (d && typeof d === 'object' && 'settings' in d) set(d as DailyView) })
  // The day rolls over with nobody tapping: refetch now and then so "today" is today.
  setInterval(() => { void load() }, 15 * 60_000)
}

export const dailyActions = {
  keep:  (day: string) => post(`/${day}/verdict`, { verdict: 'kept' }),
  skip:  (day: string) => post(`/${day}/verdict`, { verdict: 'skipped' }),
  now:   () => post('/now'),
  save:  (patch: Partial<DailySettings>) => post('/settings', patch),
}

export function useDailyPicture(): { view: DailyView | null; error: string } {
  const [, force] = useState(0)
  useEffect(() => {
    start()
    const l = () => force(n => n + 1)
    listeners.add(l)
    return () => { listeners.delete(l) }
  }, [])
  return { view, error }
}
