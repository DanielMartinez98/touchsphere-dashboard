// The year in review on screen, and its data.
//
// Same module-store shape as useGuideOverlay: `show_wrapped` is a voice tool,
// and a voice command can't reach into a component's useState.

import { useEffect, useState, useSyncExternalStore } from 'react'

export interface Ranked { name: string; count: number }
export interface Wrapped {
  year: number; generatedAt: string; timeZone: string
  watch: {
    plays: number; episodes: number; movies: number; hours: number | null; shows: number
    topShows: { name: string; episodes: number; hours: number | null; thumb?: string }[]
    movieList: { name: string; thumb?: string }[]
    binge: { date: string; count: number; show?: string } | null
    months: number[]; busiestMonth: number | null
    first: { name: string; date: string } | null; last: { name: string; date: string } | null
    lateNight: number
  } | null
  list: { total: number; done: number; byType: Record<string, { total: number; done: number }>; starred: number } | null
  guides: { steps: number; chapters: number; games: { name: string; steps: number; percent: number }[]; finished: string[]; busiestDay: { date: string; steps: number } | null } | null
  draw: {
    pictures: number; clips: number; uploads: number; renders: number; gpuMinutes: number
    topStyles: Ranked[]; reworked: { id: string; prompt: string; versions: number } | null
    favourite: { id: string; prompt: string } | null; months: number[]; boards: number; picksByStyle: Ranked[]
  } | null
  apps: {
    currency: string; approx: boolean; downloads: number; earned: number; proceeds: number; adRevenue: number; spend: number
    impressions: number | null
    bestMonth: { month: number; downloads: number; earned: number } | null
    bestDay: { date: string; downloads: number } | null
    topApps: { name: string; downloads: number; earned: number }[]
    topCountries: { code: string; downloads: number }[]; months: number[]
  } | null
  claude: { chats: number; finished: number; machines: Ranked[]; busiestMonth: number | null } | null
  assistant: { learned: number; preferences: number; topics: Ranked[]; pinned: number } | null
  weather: {
    place: string | null; hottest: { date: string; c: number }; coldest: { date: string; c: number }
    wettest: { date: string; mm: number } | null; rainyDays: number; totalRainMm: number; days: number
  } | null
  calendar: { events: number; busiestMonth: number | null; busiestWeekday: string | null; busiestDay: { date: string; count: number } | null } | null
  notes: string[]
  errors: Record<string, string>
}

let current: { year: number; seq: number } | null = null
let seq = 0
const listeners = new Set<() => void>()
const emit = () => listeners.forEach(cb => cb())
const subscribe = (cb: () => void) => { listeners.add(cb); return () => { listeners.delete(cb) } }
const snapshot = () => current

/** Which year a Wrapped is for: this one in December, last year in January. */
export function wrappedYear(now = new Date()): number {
  return now.getMonth() === 0 ? now.getFullYear() - 1 : now.getFullYear()
}

/** Wrapped season: from December 15 to the end of January, when the dock offers it. */
export function inWrappedSeason(now = new Date()): boolean {
  return (now.getMonth() === 11 && now.getDate() >= 15) || now.getMonth() === 0
}

export function openWrapped(year = wrappedYear()) {
  current = { year, seq: ++seq }
  emit()
}
export function closeWrapped() {
  if (!current) return
  current = null
  emit()
}
export function isWrappedOpen() { return current !== null }
export function useWrappedTarget() { return useSyncExternalStore(subscribe, snapshot, snapshot) }

/** The year's numbers; null while loading. The player is remounted per open, so nothing to reset. */
export function useWrappedData(year: number | null): { data: Wrapped | null; error: string } {
  const [data, setData] = useState<Wrapped | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    if (year === null) return
    let cancelled = false
    fetch(`/api/wrapped?year=${year}`)
      .then(async r => { const j = await r.json(); if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`); return j as Wrapped })
      .then(j => { if (!cancelled) setData(j) })
      .catch(e => { if (!cancelled) setError(e instanceof Error ? e.message : String(e)) })
    return () => { cancelled = true }
  }, [year])
  return { data, error }
}
