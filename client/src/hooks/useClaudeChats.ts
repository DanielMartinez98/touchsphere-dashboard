// The two things the Claude corner shows beside the board:
//
//  • Chats (the server's claude-jobs): what was sent from the dashboard to
//    Claude Code on one of the computers — typed or said in the corner, a
//    reply to an answer, a preset ("Have Claude look at it" on a download),
//    or the voice assistant — and what came back. One conversation is one
//    `chat`; every request in it is a job.
//  • The conversation log: what was asked of each session and what Claude
//    answered, open or ended in the last day, from computers that send text.
//
// Neither rides the board's once-a-second frame, because an answer can be
// pages long. The chats are one module-level store behind
// useSyncExternalStore: read once when the first screen wants them, then kept
// current by the `agents-jobs` SSE frame, so closing and reopening the panel
// shows the list at once rather than an empty box and a fetch.
//
// Every action resolves to what the server answered and THROWS its sentence
// (`{ error }`) when it refuses. Nothing here swallows a failure: the screen
// prints it under the button the finger was on.

import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { onServerEvent } from './useServerEvents'
import { api } from './useAgents'

export type JobState = 'writing' | 'queued' | 'running' | 'done' | 'failed' | 'cancelled'
export interface JobProgress { step?: string; steps: number; text?: string; at: number }
export interface ClaudeJob {
  id: string
  /** The id of the first job of the conversation; a reply shares it. */
  chat: string
  title: string
  /** What the person typed or said. */
  request: string
  /** What Claude was sent. Only on the whole job (GET /jobs/:id). */
  prompt?: string
  machine: string
  cwd?: string
  project?: string
  preset?: string
  source: 'tap' | 'voice' | 'preset' | 'reply'
  state: JobState
  createdAt: number
  startedAt?: number
  endedAt?: number
  heartbeatAt?: number
  progress?: JobProgress
  /** In lists: at most the start; `resultLength` says how long it really is. */
  result?: string
  resultLength?: number
  error?: string
  why?: string
  writtenBy?: string
  sessionId?: string
  sessionKey?: string
  costUsd?: number
  turns?: number
  denials?: number
  mode?: string
  claudeVersion?: string
  resumeOf?: string
  stopping?: boolean
  seen?: boolean
  /** Done or failed with a session, newest of its chat, and its computer can run. */
  canReply: boolean
}
export interface NewChat { request: string; machine?: string; cwd?: string; write?: boolean }

/** One conversation: its jobs oldest first. */
export interface Chat {
  id: string
  title: string
  jobs: ClaudeJob[]
  newest: ClaudeJob
  /** When it last moved, for "12 min ago" and the order of the list. */
  at: number
  /** Outcomes nobody has read yet. */
  unseen: ClaudeJob[]
}

export const jobIsLive = (j: ClaudeJob) => j.state === 'writing' || j.state === 'queued' || j.state === 'running'
export const jobIsUnseen = (j: ClaudeJob) => (j.state === 'done' || j.state === 'failed') && j.seen !== true

/** Jobs grouped into their conversations, the most recently active chat first. */
export function groupChats(jobs: ClaudeJob[]): Chat[] {
  const by = new Map<string, ClaudeJob[]>()
  for (const j of jobs) {
    const id = j.chat || j.id
    by.set(id, [...(by.get(id) ?? []), j])
  }
  return [...by].map(([id, list]) => {
    const ordered = [...list].sort((a, b) => a.createdAt - b.createdAt)
    const newest = ordered[ordered.length - 1]
    return {
      id,
      title: ordered[0].title || ordered[0].request.split('\n')[0],
      jobs: ordered,
      newest,
      at: newest.endedAt ?? newest.startedAt ?? newest.createdAt,
      unseen: ordered.filter(jobIsUnseen),
    }
  }).sort((a, b) => b.newest.createdAt - a.newest.createdAt)
}

// ── the store ───────────────────────────────────────────────────────────────

interface Store { jobs: ClaudeJob[]; loaded: boolean; error: string | null }

let store: Store = { jobs: [], loaded: false, error: null }
const listeners = new Set<() => void>()
/** Whole jobs (all of `result`, and `prompt`), as fetched by id. */
const whole = new Map<string, Promise<ClaudeJob>>()
let stopFollowing: (() => void) | null = null

function set(next: Partial<Store>): void {
  store = { ...store, ...next }
  for (const l of listeners) l()
}
const newestFirst = (a: ClaudeJob, b: ClaudeJob) => b.createdAt - a.createdAt

function upsert(job: ClaudeJob): void {
  const before = store.jobs.find(j => j.id === job.id)
  // A whole copy fetched while the job was still moving is out of date now.
  if (before && (before.state !== job.state || before.resultLength !== job.resultLength)) whole.delete(job.id)
  set({ jobs: [job, ...store.jobs.filter(j => j.id !== job.id)].sort(newestFirst) })
}
function drop(ids: string[]): void {
  for (const id of ids) whole.delete(id)
  set({ jobs: store.jobs.filter(j => !ids.includes(j.id)) })
}

function load(): Promise<void> {
  return api<{ jobs?: ClaudeJob[] }>('/api/agents/jobs')
    .then(d => set({ jobs: [...(d.jobs ?? [])].sort(newestFirst), loaded: true, error: null }))
    .catch((e: Error) => set({ error: e.message }))
}

function follow(): () => void {
  void load()
  const off = onServerEvent('agents-jobs', (data: unknown) => {
    const f = data as { job?: ClaudeJob; removed?: string[] } | null
    if (f?.job?.id) upsert(f.job)
    else if (Array.isArray(f?.removed)) drop(f.removed)
    else void load()
  })
  // A phone that slept missed whatever was sent meanwhile.
  const vis = () => { if (document.visibilityState === 'visible') void load() }
  document.addEventListener('visibilitychange', vis)
  return () => { off(); document.removeEventListener('visibilitychange', vis) }
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb)
  if (listeners.size === 1) stopFollowing = follow()
  return () => {
    listeners.delete(cb)
    if (listeners.size === 0) { stopFollowing?.(); stopFollowing = null }
  }
}
const snapshot = () => store

/** The chats sent from this dashboard, kept current while a screen shows them. */
export function useClaudeChats(): Store & { chats: Chat[]; reload: () => void } {
  const s = useSyncExternalStore(subscribe, snapshot)
  const chats = useMemo(() => groupChats(s.jobs), [s.jobs])
  return { ...s, chats, reload: reloadChats }
}

function reloadChats(): void { void load() }

// ── actions ─────────────────────────────────────────────────────────────────

const jobUrl = (id: string, rest = '') => `/api/agents/jobs/${encodeURIComponent(id)}${rest}`

/** Start a chat. The new job is in the list by the time this resolves. */
export async function createChat(chat: NewChat): Promise<ClaudeJob> {
  const job = await api<ClaudeJob>('/api/agents/jobs', { method: 'POST', body: JSON.stringify(chat) })
  upsert(job)
  return job
}

/** Continue the conversation `id` ended: same chat, computer and folder, and Claude's own session. */
export async function replyToChat(id: string, request: string): Promise<ClaudeJob> {
  const job = await api<ClaudeJob>(jobUrl(id, '/reply'), { method: 'POST', body: JSON.stringify({ request }) })
  upsert(job)
  return job
}

/** Send a failed request again, in the same chat. */
export async function retryChat(id: string): Promise<ClaudeJob> {
  const job = await api<ClaudeJob>(jobUrl(id, '/retry'), { method: 'POST' })
  upsert(job)
  return job
}

/** Stop a job. Waiting ones are cancelled at once; a running one says `stopping` until its computer confirms. */
export async function cancelChat(id: string): Promise<ClaudeJob> {
  const job = await api<ClaudeJob>(jobUrl(id, '/cancel'), { method: 'POST' })
  if (job?.id) upsert(job)
  return job
}

/** Its outcome has been read. */
export async function markChatSeen(id: string): Promise<void> {
  await api(jobUrl(id, '/seen'), { method: 'POST' })
  const job = store.jobs.find(j => j.id === id)
  if (job && !job.seen) set({ jobs: store.jobs.map(j => (j.id === id ? { ...j, seen: true } : j)) })
}

/** Remove a whole conversation (the server stops a running one first). */
export async function removeChat(chat: Chat): Promise<void> {
  await api(jobUrl(chat.newest.id, '?chat=1'), { method: 'DELETE' })
  drop(chat.jobs.map(j => j.id))
}

/** The whole job: all of the answer, and the prompt Claude was sent. */
export function fetchWholeJob(id: string): Promise<ClaudeJob> {
  const cached = whole.get(id)
  if (cached) return cached
  const p = api<ClaudeJob>(jobUrl(id))
  whole.set(id, p)
  p.catch(() => { if (whole.get(id) === p) whole.delete(id) })
  return p
}

/** "Have Claude look at it" on a download. Resolves to the job, or throws the server's sentence. */
export async function askClaudeAboutDownload(hash: string, machine?: string): Promise<ClaudeJob> {
  const job = await api<ClaudeJob>(`/api/agents/jobs/download/${encodeURIComponent(hash)}`, { method: 'POST', body: JSON.stringify(machine ? { machine } : {}) })
  // Only a screen that is already showing the chats keeps the list; nobody else needs it.
  if (listeners.size > 0 && job?.id) upsert(job)
  return job
}

// ── the conversation log ────────────────────────────────────────────────────

export interface LogEntry { at: number; role: 'you' | 'claude'; text: string }
export interface LogSummary { key: string; machine: string; project: string; title?: string; lastAt: number; count: number; latest: LogEntry }
export interface SessionLog { key: string; machine: string; project: string; title?: string; lastAt: number; entries: LogEntry[] }

const logUrl = (key: string) => `/api/agents/log/${encodeURIComponent(key)}`

/** Every session with a log in the last day, newest first. */
export function useAgentLogs(): { logs: LogSummary[]; error: string | null } {
  const [logs, setLogs] = useState<LogSummary[]>([])
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let cancelled = false
    const load = () => api<{ sessions?: LogSummary[] }>('/api/agents/log')
      .then(d => { if (!cancelled) { setLogs(d.sessions ?? []); setError(null) } })
      .catch((e: Error) => { if (!cancelled) setError(e.message) })
    void load()
    const off = onServerEvent('agents-log', () => { void load() })
    return () => { cancelled = true; off() }
  }, [])
  return { logs, error }
}

/** One session's conversation, oldest first, refetched when it grows. */
export function useAgentLog(key: string): { log: SessionLog | null; error: string | null } {
  const [got, setGot] = useState<{ key: string; log: SessionLog | null; error: string | null } | null>(null)
  useEffect(() => {
    let cancelled = false
    const load = () => api<SessionLog>(logUrl(key))
      .then(l => { if (!cancelled) setGot({ key, log: { ...l, entries: l.entries ?? [] }, error: null }) })
      .catch((e: Error) => { if (!cancelled) setGot(prev => ({ key, log: prev?.key === key ? prev.log : null, error: e.message })) })
    void load()
    const off = onServerEvent('agents-log', (d: unknown) => { if ((d as { key?: string } | null)?.key === key) void load() })
    return () => { cancelled = true; off() }
  }, [key])
  // What was fetched for another key is not this session's.
  return got?.key === key ? { log: got.log, error: got.error } : { log: null, error: null }
}

export async function removeAgentLog(key: string): Promise<void> {
  await api(logUrl(key), { method: 'DELETE' })
}
