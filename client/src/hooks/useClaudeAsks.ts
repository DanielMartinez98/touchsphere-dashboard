// What Claude Code on the user's computers is asking them right now, and the
// answer given from this screen (server/src/agents-asks.ts). A computer waits
// for an answer here for a while (Settings: 45 s), then asks on its own screen.
//
// One GET, then the `agents-asks` SSE frame, which carries the whole view.

import { useCallback, useEffect, useState } from 'react'
import { onServerEvent } from './useServerEvents'
import { api } from './useAgents'

export interface AskOption { label: string; description?: string }
export interface AskQuestion { question: string; header?: string; options: AskOption[]; multiSelect?: boolean }
export interface ClaudeAsk {
  id: string
  machine: string
  sessionId: string
  project?: string
  kind: 'question' | 'permission' | 'plan'
  tool?: string
  label?: string
  questions: AskQuestion[]
  createdAt: number
  expiresAt: number
  state: 'waiting' | 'answered' | 'gone'
  answer?: { answers?: Record<string, string>; allow?: boolean; by: 'tap' | 'voice'; at: number }
  goneWhy?: string
}
export interface AskSettings { on: boolean; waitSec: number; speak: boolean; permissions: boolean }
export interface AsksView { settings: AskSettings; asks: ClaudeAsk[] }

export interface ClaudeAsksState {
  view: AsksView | null
  answer: (id: string, body: { choices?: string[]; allow?: boolean }) => Promise<void>
  saveSettings: (patch: Partial<AskSettings>) => Promise<void>
}

export function useClaudeAsks(): ClaudeAsksState {
  const [view, setView] = useState<AsksView | null>(null)

  useEffect(() => {
    let cancelled = false
    const load = () => api<AsksView>('/api/agents/asks').then(v => { if (!cancelled) setView(v) }).catch(() => { /* the frame will do */ })
    void load()
    const off = onServerEvent('agents-asks', (d: unknown) => { if (d && typeof d === 'object') setView(d as AsksView) })
    const vis = () => { if (document.visibilityState === 'visible') void load() }
    document.addEventListener('visibilitychange', vis)
    return () => { cancelled = true; off(); document.removeEventListener('visibilitychange', vis) }
  }, [])

  const answer = useCallback(async (id: string, body: { choices?: string[]; allow?: boolean }) => {
    const r = await api<{ ask: ClaudeAsk }>(`/api/agents/asks/${encodeURIComponent(id)}/answer`, { method: 'POST', body: JSON.stringify(body) })
    setView(v => v && { ...v, asks: v.asks.map(a => (a.id === id ? r.ask : a)) })
  }, [])

  const saveSettings = useCallback(async (patch: Partial<AskSettings>) => {
    const r = await api<{ settings: AskSettings }>('/api/agents/asks/settings', { method: 'POST', body: JSON.stringify(patch) })
    setView(v => (v ? { ...v, settings: r.settings } : { settings: r.settings, asks: [] }))
  }, [])

  return { view, answer, saveSettings }
}
