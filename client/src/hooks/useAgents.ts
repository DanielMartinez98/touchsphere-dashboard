// The Agents corner's data: the Claude Code sessions on Daniel's machines and
// the subagents they started, as the server's /api/agents store has them.
//
// One GET to catch up, then the `agents` SSE frame for every change (the
// server sends one at most once a second, and again from its own sweep when a
// row goes quiet). No polling. Types mirror server/src/agents-core.ts.

import { useCallback, useEffect, useState } from 'react'
import { onServerEvent } from './useServerEvents'

export type SessionState = 'working' | 'waiting' | 'background' | 'idle' | 'error' | 'ended'
export type WaitKind = 'permission' | 'question' | 'plan' | 'input' | 'decision'

export interface Activity { tool: string; label?: string; since: number }
export interface Subagent {
  id: string
  type: string
  label?: string
  parentId: string | null
  state: 'running' | 'done'
  background: boolean
  startedAt: number
  endedAt?: number
  tools: number
  activity?: Activity
  lastEventAt: number
}
export interface Waiting { kind: WaitKind; tool?: string; label?: string; message?: string; agentId?: string; since: number }
export interface AgentSession {
  key: string
  machine: string
  sessionId: string
  cwd: string
  project: string
  title?: string
  model?: string
  permissionMode?: string
  remote: boolean
  state: SessionState
  stateSince: number
  waiting?: Waiting
  activity?: Activity
  error?: string
  backgroundTasks: number
  subagents: Subagent[]
  turns: number
  /** Prompts kept for it (GET /api/agents/prompts/:key), when its computer sends them. */
  prompts?: number
  tools: number
  startedAt: number
  lastEventAt: number
  endedAt?: number
  endReason?: string
  quiet: boolean
}
export interface AgentsView {
  at: number
  totals: { sessions: number; working: number; waiting: number; yourTurn?: number; subagents: number }
  machines: { machine: string; lastEventAt: number; connectedAt?: number; sessions: AgentSession[] }[]
  /** Has any machine ever reported? "Not set up" against "all quiet". */
  seen?: boolean
}
export interface AgentsSetup { url: string; script: string; windows: string; unix: string }

export interface AgentsState {
  view: AgentsView | null
  error: string | null
  /** The server's clock, as far as this screen can tell: for "0:42" and "3 min". */
  now: number
  dismiss: (key: string) => Promise<void>
  forget: (machine: string) => Promise<void>
}

export function useAgents(ticking = false): AgentsState {
  const [view, setView] = useState<AgentsView | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [skew, setSkew] = useState(0)
  const [now, setNow] = useState(() => Date.now())

  const load = useCallback(() => {
    fetch('/api/agents', { cache: 'no-store' })
      .then(r => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((v: AgentsView) => { const t = Date.now(); setView(v); setSkew(v.at - t); setNow(t); setError(null) })
      .catch((err: Error) => setError(err.message))
  }, [])

  useEffect(() => {
    const t = setTimeout(load, 0)
    // A frame carries the view without `seen`; once anything is in it, it has been seen.
    const off = onServerEvent('agents', (data: unknown) => {
      const v = data as AgentsView
      setView(prev => ({ ...v, seen: (prev?.seen ?? false) || v.machines.length > 0 }))
      const t = Date.now()
      setSkew(v.at - t); setNow(t)
    })
    const vis = () => { if (document.visibilityState === 'visible') load() }
    document.addEventListener('visibilitychange', vis)
    return () => { clearTimeout(t); off(); document.removeEventListener('visibilitychange', vis) }
  }, [load])

  // Elapsed times tick once a second while somebody is reading them, and the
  // pill's "waiting 3 min" every half minute otherwise.
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ticking ? 1000 : 30_000)
    return () => clearInterval(t)
  }, [ticking])

  const dismiss = useCallback(async (key: string) => {
    setView(v => v && { ...v, machines: v.machines.map(m => ({ ...m, sessions: m.sessions.filter(s => s.key !== key) })) })
    await fetch(`/api/agents/sessions/${encodeURIComponent(key)}`, { method: 'DELETE' }).catch(() => {})
  }, [])

  const forget = useCallback(async (machine: string) => {
    setView(v => v && { ...v, machines: v.machines.filter(m => m.machine !== machine) })
    await fetch(`/api/agents/machines/${encodeURIComponent(machine)}`, { method: 'DELETE' }).catch(() => {})
  }, [])

  return { view, error, now: now + skew, dismiss, forget }
}

export async function fetchAgentsSetup(): Promise<AgentsSetup> {
  const r = await fetch('/api/agents/setup', { cache: 'no-store' })
  if (!r.ok) throw new Error(`HTTP ${r.status}`)
  return r.json() as Promise<AgentsSetup>
}

// ── words ───────────────────────────────────────────────────────────────────

export const AGENTS_ACCENT = '#ff7a45'

/** Every session that wants the user, oldest wait first. */
export function needsYou(view: AgentsView | null): AgentSession[] {
  if (!view) return []
  return view.machines.flatMap(m => m.sessions)
    .filter(s => s.state === 'waiting' || s.state === 'error')
    .sort((a, b) => (a.waiting?.since ?? a.stateSince) - (b.waiting?.since ?? b.stateSince))
}

export interface ProjectGroup {
  project: string
  sessions: AgentSession[]
  waiting: number
  yourTurn: number
  working: number
  lastEventAt: number
}

const RANK: Record<AgentSession['state'], number> = { waiting: 0, error: 0, idle: 1, working: 2, background: 2, ended: 3 }

/**
 * Every session grouped by the folder it works in (a repository's name, for a
 * project thread as for a PC), what wants the person first: a group with
 * something waiting, then one whose turn it is, then the busiest, newest first.
 */
export function byProject(view: AgentsView | null): ProjectGroup[] {
  if (!view) return []
  const groups = new Map<string, AgentSession[]>()
  for (const s of view.machines.flatMap(m => m.sessions)) {
    const name = s.project || 'No folder'
    groups.set(name, [...(groups.get(name) ?? []), s])
  }
  const rank = (g: ProjectGroup) => (g.waiting ? 0 : g.yourTurn ? 1 : g.working ? 2 : 3)
  return [...groups].map(([project, sessions]) => ({
    project,
    sessions: sessions.sort((a, b) => RANK[a.state] - RANK[b.state] || b.lastEventAt - a.lastEventAt),
    waiting: sessions.filter(s => s.state === 'waiting' || s.state === 'error').length,
    yourTurn: sessions.filter(s => s.state === 'idle' && !s.quiet).length,
    working: sessions.filter(s => (s.state === 'working' || s.state === 'background') && !s.quiet).length,
    lastEventAt: Math.max(...sessions.map(s => s.lastEventAt)),
  })).sort((a, b) => rank(a) - rank(b) || b.lastEventAt - a.lastEventAt)
}

/** Where a session runs, in words: a project thread or claude.ai/code is "Cloud". */
export const placeName = (s: AgentSession) => (s.remote || s.machine === 'cloud' ? 'Cloud' : s.machine)

export function elapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `0:${String(s).padStart(2, '0')}`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}:${String(s % 60).padStart(2, '0')}`
  const h = Math.floor(m / 60)
  return `${h} h ${m % 60} min`
}

export function ago(ms: number): string {
  const m = Math.floor(Math.max(0, ms) / 60_000)
  if (m < 1) return 'just now'
  if (m < 60) return `${m} min`
  const h = Math.floor(m / 60)
  return h < 24 ? `${h} h` : `${Math.floor(h / 24)} d`
}

const KIND: Record<WaitKind, string> = {
  permission: 'Wants permission',
  question: 'Has a question',
  plan: 'Has a plan to approve',
  input: 'Waiting for you',
  decision: 'Asked you',
}

/** What a waiting session wants, in a few words. */
export function wantLine(s: AgentSession): string {
  if (s.state === 'error') return `Stopped: ${s.error ?? 'an error'}`
  const w = s.waiting
  if (!w) return 'Waiting for you'
  const what = [w.tool, w.label].filter(Boolean).join(' · ')
  return what ? `${KIND[w.kind]}: ${what}` : KIND[w.kind]
}

/** What a session is doing, in a few words (no clock). */
export function doingLine(s: AgentSession): string {
  switch (s.state) {
    case 'waiting': case 'error': return wantLine(s)
    case 'background': return `Waiting on ${s.backgroundTasks || 'its'} background task${s.backgroundTasks === 1 ? '' : 's'}`
    case 'idle': return 'Your turn: finished, waiting for your reply'
    case 'ended': return 'Ended'
    default: {
      const a = s.activity
      if (!a) return 'Thinking'
      return a.label ? `${a.tool} · ${a.label}` : a.tool
    }
  }
}
