// The state of the house, for the particle sphere to show without a word.
//
// Four signals, each read from something the dashboard already knows:
//
//   rain     the Open-Meteo timeline (useTimeline): rain likely in the next
//            three hours. 0..1, the strongest hour's chance, or 0.
//   record   the App Store summary: the newest day is the best day on record.
//   claude   Claude sessions waiting on the person, plus project threads that
//            want an answer (the Claude corner's own "need you" count).
//   unwell   the server says it is not well (GET /api/device/health), or it
//            has stopped answering at all for two checks in a row.
//
// The sphere draws them: falling particles for rain, gold sparks for a record,
// an orange heartbeat for Claude, a slow dim for an unwell server. Voice
// states still win over all of it, since a conversation is the one thing on
// screen that is happening right now.
//
// `?house=rain,record,claude,unwell` (any subset, or `none`) forces the signals
// for a look at each effect without waiting for weather or a record day.

import { useEffect, useMemo, useState } from 'react'
import { useTimeline } from './useTimeline'
import { onServerEvent } from './useServerEvents'
import { needsYou, type AgentsView } from './useAgents'

export interface HouseState {
  rain: number
  record: boolean
  claude: number
  unwell: boolean
  /** Why the server reads as unwell, for the log and anyone curious. */
  unwellWhy: string[]
}

const RAIN_HOURS = 3
const RAIN_MIN_CHANCE = 0.5
const HEALTH_MS = 60_000
const SUMMARY_MS = 60 * 60_000

/** The signals `?house=` forces, or null when the address names none. */
export function forcedHouse(): HouseState | null {
  try {
    const q = new URLSearchParams(window.location.search).get('house')
    if (q === null) return null
    const on = new Set(q.split(',').map(s => s.trim()))
    return {
      rain: on.has('rain') ? 0.9 : 0,
      record: on.has('record'),
      claude: on.has('claude') ? 1 : 0,
      unwell: on.has('unwell'),
      unwellWhy: on.has('unwell') ? ['forced by ?house='] : [],
    }
  } catch { return null }
}

/** Rain in the next few hours, 0..1: the strongest hour's chance, when it is likely at all. */
export function rainSoon(slots: { offset_min: number; rain_chance: number; precip: number }[]): number {
  // offset_min is from when the timeline was loaded; the timeline refreshes
  // hourly, so the window is up to an hour loose, which is fine for a glance.
  let best = 0
  for (const s of slots) {
    if (s.offset_min < -30 || s.offset_min > RAIN_HOURS * 60) continue
    const chance = s.precip >= 0.3 ? Math.max(s.rain_chance, 0.6) : s.rain_chance
    if (chance > best) best = chance
  }
  return best >= RAIN_MIN_CHANCE ? best : 0
}

function useServerHealth(): { unwell: boolean; why: string[] } {
  const [state, setState] = useState<{ unwell: boolean; why: string[] }>({ unwell: false, why: [] })
  useEffect(() => {
    let misses = 0
    let cancelled = false
    const check = async () => {
      try {
        const res = await fetch('/api/device/health', { cache: 'no-store' })
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const h = await res.json() as { ok: boolean; reasons: string[] }
        misses = 0
        if (!cancelled) setState(s => (s.unwell === !h.ok && s.why.join() === h.reasons.join()) ? s : { unwell: !h.ok, why: h.reasons })
      } catch {
        // A 429 or a blip is not an illness: only two missed checks in a row
        // (two minutes without an answer) dim the sphere.
        misses++
        if (misses >= 2 && !cancelled) setState(s => s.unwell ? s : { unwell: true, why: ['The server is not answering.'] })
      }
    }
    void check()
    const t = setInterval(() => void check(), HEALTH_MS)
    return () => { cancelled = true; clearInterval(t) }
  }, [])
  return state
}

function useRecordDay(): boolean {
  const [record, setRecord] = useState(false)
  useEffect(() => {
    let cancelled = false
    const load = () => {
      fetch('/api/app-store/summary', { cache: 'no-store' })
        .then(r => r.ok ? r.json() : null)
        .then((s: { asOf?: string; records?: { bestDay?: { date: string } | null } } | null) => {
          if (cancelled) return
          const best = s?.records?.bestDay?.date
          setRecord(!!best && !!s?.asOf && best === s.asOf)
        })
        .catch(() => { /* not configured, or down: no sparks */ })
    }
    load()
    const t = setInterval(load, SUMMARY_MS)
    const off = onServerEvent('app-store', load)
    return () => { cancelled = true; clearInterval(t); off() }
  }, [])
  return record
}

export function useHouseState(agents: AgentsView | null): HouseState {
  const { timeline } = useTimeline()
  const health = useServerHealth()
  const record = useRecordDay()
  const rain = useMemo(() => rainSoon(timeline), [timeline])
  const claude = needsYou(agents).length + (agents?.threads?.needYou ?? 0)
  const force = useMemo(() => forcedHouse(), [])

  useEffect(() => {
    if (health.unwell) console.warn('[house] server unwell:', health.why.join(' '))
  }, [health.unwell, health.why])

  return force ?? { rain, record, claude, unwell: health.unwell, unwellWhy: health.why }
}
