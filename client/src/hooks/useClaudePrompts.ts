// Two things the Claude corner shows beside the board:
//
//  • Claude jobs (server/src/claude-jobs.ts): prompts sent from here to Claude
//    Code on one of the computers — by the Ask Claude sheet, a preset button
//    ("Have Claude look at it" on a download), or the voice assistant — and
//    the answer each one came back with.
//  • The prompt log (server/src/agents-prompts.ts): what was asked of each
//    session, open or ended in the last day, from computers that send prompts.
//
// Both follow their own SSE frame (`agents-jobs`, `agents-prompts`) while the
// panel is open; neither rides the board's once-a-second frame, because a
// prompt or an answer can be pages long.

import { useCallback, useEffect, useState } from 'react'
import { onServerEvent } from './useServerEvents'

export type JobState = 'writing' | 'queued' | 'running' | 'done' | 'failed' | 'cancelled'
export interface ClaudeJob {
  id: string
  title: string
  request: string
  prompt: string
  machine: string
  cwd?: string
  project?: string
  preset?: string
  source: 'tap' | 'voice' | 'preset'
  state: JobState
  createdAt: number
  startedAt?: number
  endedAt?: number
  result?: string
  error?: string
  sessionId?: string
  costUsd?: number
  writtenBy?: string
  why?: string
}
export interface Runner { machine: string; lastPoll: number; folders: string[]; online: boolean }
export interface NewJob { request: string; machine: string; cwd?: string; project?: string; write: boolean }

async function call<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { ...init, headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) } })
  const body = await res.json().catch(() => ({})) as T & { error?: string }
  if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`)
  return body
}

export function useClaudeJobs(active: boolean) {
  const [jobs, setJobs] = useState<ClaudeJob[]>([])
  const [runners, setRunners] = useState<Runner[]>([])
  const load = useCallback(() => {
    call<{ jobs: ClaudeJob[]; runners: Runner[] }>('/api/agents/jobs')
      .then(d => { setJobs(d.jobs); setRunners(d.runners) })
      .catch(() => { /* keep what is shown */ })
  }, [])
  useEffect(() => {
    if (!active) return
    load()
    const off = onServerEvent('agents-jobs', load)
    // "Listening" goes stale with no event: a computer that stops asking says nothing.
    const t = window.setInterval(load, 30_000)
    return () => { off(); window.clearInterval(t) }
  }, [active, load])

  const create = useCallback(async (j: NewJob) => {
    const job = await call<ClaudeJob>('/api/agents/jobs', { method: 'POST', body: JSON.stringify(j) })
    setJobs(prev => [job, ...prev.filter(x => x.id !== job.id)])
    return job
  }, [])
  const cancel = useCallback(async (id: string) => {
    await call(`/api/agents/jobs/${encodeURIComponent(id)}/cancel`, { method: 'POST' }).catch(() => undefined)
    load()
  }, [load])
  const remove = useCallback(async (id: string) => {
    setJobs(prev => prev.filter(x => x.id !== id))
    await call(`/api/agents/jobs/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => load())
  }, [load])
  return { jobs, runners, create, cancel, remove }
}

/** "Have Claude look at it" on a download. Resolves to the job, or throws the server's sentence. */
export function askClaudeAboutDownload(hash: string, machine?: string): Promise<ClaudeJob> {
  return call<ClaudeJob>(`/api/agents/jobs/download/${encodeURIComponent(hash)}`, { method: 'POST', body: JSON.stringify(machine ? { machine } : {}) })
}

// ── prompt log ──────────────────────────────────────────────────────────────

export interface PromptEntry { at: number; text: string }
export interface PromptLogSummary { key: string; machine: string; project: string; title?: string; lastAt: number; count: number; latest: PromptEntry }
export interface PromptLog { key: string; machine: string; project: string; title?: string; lastAt: number; prompts: PromptEntry[] }

export function usePromptLogs(active: boolean) {
  const [logs, setLogs] = useState<PromptLogSummary[]>([])
  const load = useCallback(() => {
    call<{ sessions: PromptLogSummary[] }>('/api/agents/prompts').then(d => setLogs(d.sessions)).catch(() => { /* keep */ })
  }, [])
  useEffect(() => {
    if (!active) return
    load()
    return onServerEvent('agents-prompts', load)
  }, [active, load])
  return logs
}

/** One session's prompts, refetched when it gets a new one. */
export function usePromptLog(key: string) {
  const [log, setLog] = useState<PromptLog | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let cancelled = false
    const load = () => call<PromptLog>(`/api/agents/prompts/${encodeURIComponent(key)}`)
      .then(l => { if (!cancelled) { setLog(l); setError(null) } })
      .catch((e: Error) => { if (!cancelled) setError(e.message) })
    load()
    const off = onServerEvent('agents-prompts', (d: unknown) => { if ((d as { key?: string } | null)?.key === key) load() })
    return () => { cancelled = true; off() }
  }, [key])
  return { log, error }
}
