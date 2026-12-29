// The Claude corner's board: the Claude Code sessions on every computer that
// reports (project threads in the cloud included), the subagents they started,
// what each computer can do, and a brief of the chats sent from this screen —
// as the server's /api/agents has them.
//
// One GET to catch up, then the `agents` SSE frame for every change (the
// server sends one at most once a second, and again from its own sweep when a
// row goes quiet). The GET is repeated now and then for one reason only: a
// server that has stopped answering sends no frame to say so, and a wall that
// keeps showing what it last heard is wrong without looking wrong.
//
// The second half of this file is the WORDS: every sentence the pill, the
// panel and the phone's card say about a session or a computer comes from the
// pure functions below, so the three can never describe one thing differently.
// Types mirror the shared contract (section B1).

import { useCallback, useEffect, useState } from 'react'
import { onServerEvent } from './useServerEvents'

export type SessionState = 'working' | 'waiting' | 'background' | 'idle' | 'error' | 'ended'
export type WaitKind = 'permission' | 'question' | 'plan' | 'input' | 'decision'
export type SessionSource = 'app' | 'terminal' | 'chat' | 'cloud' | 'vscode' | 'script'

export interface Activity { tool: string; label?: string; since: number; endedAt?: number }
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
export interface TextAt { text: string; at: number }
export interface AgentSession {
  key: string
  machine: string
  sessionId: string
  cwd: string
  project: string
  /** Cleaned by the server; absent when nothing usable is known. */
  title?: string
  titleFrom?: 'name' | 'app' | 'thread' | 'job' | 'prompt'
  source?: SessionSource
  /** Set when this session belongs to a chat sent from the dashboard: its chat card shows it. */
  jobId?: string
  /** Set when this cloud session is a project thread: the Project threads list shows it. */
  thread?: string
  model?: string
  permissionMode?: string
  remote: boolean
  state: SessionState
  stateSince: number
  quiet: boolean
  /** False = the session exists but nothing has been heard about what it did. */
  known: boolean
  waiting?: Waiting
  /** The tool in flight. */
  activity?: Activity
  /** The most recent tool, kept after it finished. */
  lastActivity?: Activity
  /** What Claude wrote while working. */
  note?: TextAt
  /** First line of the latest prompt. */
  lastPrompt?: TextAt
  /** Start of Claude's final message. */
  lastSaid?: TextAt
  /** Entries kept in its conversation log; 0 when its computer sends no text. */
  log: number
  error?: string
  backgroundTasks: number
  subagents: Subagent[]
  turns: number
  tools: number
  startedAt: number
  lastEventAt: number
  endedAt?: number
  endReason?: string
}
export interface ClaudeInstall { found: boolean; version?: string; where?: string; path?: string; signedIn?: boolean | null; error?: string }
export interface MachineStatus {
  platform?: string
  /** Hooks heard at least once. */
  reporter: boolean
  /** Watcher heard in the last 90 s. */
  watcher: boolean
  watcherAt?: number
  prompts?: boolean
  run?: boolean
  autoUpdate?: boolean
  /** Asked for work in the last 45 s. */
  listening: boolean
  /** The job id it is running. */
  busy?: string
  claude?: ClaudeInstall
  update: 'current' | 'old' | 'updating' | 'unknown'
  folders: string[]
  /** A chat sent now would start (or start when it is back on: see `listening`). */
  canRun: boolean
  /** One plain sentence whenever canRun is false, or it is not listening. */
  why?: string
  /** One plain sentence when something on that computer needs doing by the person. */
  problem?: string
  fix?: 'connect' | 'signin' | 'install-claude' | 'turn-on-run'
}
export interface MachineView { machine: string; lastEventAt: number; connectedAt?: number; sessions: AgentSession[]; status: MachineStatus }
export interface UnseenJob { id: string; chat: string; title: string; state: 'done' | 'failed'; machine: string; at: number; line: string }
export interface JobsBrief { running: number; queued: number; unseen: UnseenJob[] }
/** Project threads that are not resolved: how many, how many are not working, and when a whole list last arrived. */
export interface ThreadsBrief { open: number; needYou: number; listAt?: number }
/**
 * `idle` = it finished a turn and nothing more is known; only its own session
 * ever says that. `done` = it finished its work and nobody resolved it (a
 * cloud session: finished and not archived).
 */
export type ThreadState = 'working' | 'blocked' | 'review_ready' | 'idle' | 'failed' | 'stopped' | 'done'
export interface ProjectThread {
  id: string
  /** `cloud` = a claude.ai/code session that belongs to no project. Absent = a project thread. */
  kind?: 'cloud'
  /** Its cloud session (cse_…), which is also how its page on claude.ai is addressed. */
  session?: string
  project?: string
  title: string
  state: ThreadState
  /** What it is asking, in its own words. */
  want?: string
  /** What it last did, in its own words (a cloud session's summary of its last turn). */
  did?: string
  /** Its cloud session was put away for being idle; the thread itself is still not resolved. */
  archived?: boolean
  createdAt?: number
  /** When something last happened in it. */
  lastAt: number
  heardAt: number
  /** Where its state came from last: a list of the project's threads, or its own session. */
  from: 'list' | 'live'
  sessionKey?: string
}
export interface ThreadsView {
  threads: ProjectThread[]
  /** When a whole list of project threads last arrived. */
  listAt?: number
  /** The same for the claude.ai/code sessions. */
  cloudAt?: number
  heardAt?: number
}

/**
 * One conversation on a computer, from that computer's own list (the Claude
 * app's sidebar, plus the ones started in a terminal): open right now or not.
 */
export interface PastConversation {
  /** Claude Code's session id: the board knows the same session by it while it runs. */
  id: string
  title: string
  titleFrom: 'app' | 'prompt' | 'folder'
  cwd?: string
  project: string
  source: 'app' | 'terminal'
  /** Started by a project thread or another device steering that computer, not by the person at it. */
  helper?: boolean
  state?: 'done' | 'blocked' | 'review_ready'
  want?: string
  turns?: number
  createdAt?: number
  lastAt: number
}
export interface MachineConversations { machine: string; at: number; rows: PastConversation[]; gone?: boolean }
export interface ConversationsView { machines: MachineConversations[] }
export interface AgentsView {
  at: number
  /** Sessions that belong to a chat from this screen are not counted here. */
  totals: { sessions: number; working: number; waiting: number; yourTurn: number; subagents: number }
  machines: MachineView[]
  jobs: JobsBrief
  threads: ThreadsBrief
  /** Has any machine ever reported? "Not set up" against "all quiet". GET only. */
  seen?: boolean
}
export interface AgentsSetup { url: string; command: string; warn?: string }

export interface AgentsState {
  view: AgentsView | null
  /** Why the last read failed, in the server's words; null while it answers. */
  error: string | null
  /** The server is not answering: say so rather than show what was last heard. */
  offline: boolean
  /** The server's clock, as far as this screen can tell: for "0:42" and "3 min". */
  now: number
  /** Both resolve when the server has done it, and throw its sentence when it refuses. */
  dismiss: (key: string) => Promise<void>
  forget: (machine: string) => Promise<void>
}

// ── talking to the server ───────────────────────────────────────────────────

/**
 * One request to this server. Resolves to the JSON body, or throws an Error
 * whose message is the server's own sentence (`{ error }`), so the screen can
 * print it where the finger is.
 */
export async function api<T>(url: string, init?: RequestInit): Promise<T> {
  let res: Response
  try {
    res = await fetch(url, {
      cache: 'no-store',
      ...init,
      headers: { ...(init?.body ? { 'content-type': 'application/json' } : {}), ...(init?.headers ?? {}) },
    })
  } catch {
    throw new Error('The dashboard did not answer. Check that this device can still reach it.')
  }
  const body = await res.json().catch(() => null) as (T & { error?: unknown }) | null
  if (!res.ok) {
    throw new Error(typeof body?.error === 'string' && body.error ? body.error : `The dashboard answered with an error (${res.status}).`)
  }
  return (body ?? {}) as T
}

type RawSession = Omit<AgentSession, 'known' | 'log' | 'subagents' | 'quiet'> & Partial<Pick<AgentSession, 'known' | 'log' | 'subagents' | 'quiet'>>
interface RawView {
  at?: number
  totals?: Partial<AgentsView['totals']>
  machines?: (Omit<MachineView, 'status' | 'sessions'> & { status?: Partial<MachineStatus>; sessions?: RawSession[] })[]
  jobs?: Partial<JobsBrief>
  threads?: Partial<ThreadsBrief>
  seen?: boolean
}

const NO_STATUS: MachineStatus = { reporter: false, watcher: false, listening: false, update: 'unknown', folders: [], canRun: false }

/**
 * The view as this screen reads it: every field the contract promises is
 * there, whatever sent it. A server one build behind (no `status`, no `jobs`)
 * then draws as "nothing known" instead of taking the corner down.
 */
function normalise(raw: RawView): AgentsView {
  return {
    at: raw.at ?? Date.now(),
    totals: { sessions: 0, working: 0, waiting: 0, yourTurn: 0, subagents: 0, ...(raw.totals ?? {}) },
    machines: (raw.machines ?? []).map(m => ({
      ...m,
      status: { ...NO_STATUS, ...(m.status ?? {}), folders: m.status?.folders ?? [] },
      sessions: (m.sessions ?? []).map(s => ({ ...s, known: s.known ?? true, log: s.log ?? 0, subagents: s.subagents ?? [], quiet: s.quiet ?? false })),
    })),
    jobs: { running: raw.jobs?.running ?? 0, queued: raw.jobs?.queued ?? 0, unseen: raw.jobs?.unseen ?? [] },
    threads: { open: raw.threads?.open ?? 0, needYou: raw.threads?.needYou ?? 0, ...(raw.threads?.listAt ? { listAt: raw.threads.listAt } : {}) },
    ...(raw.seen !== undefined ? { seen: raw.seen } : {}),
  }
}

/** The board, once: for a screen that only needs to look something up (a download's "is that computer on?"). */
export function fetchAgentsView(): Promise<AgentsView> {
  return api<RawView>('/api/agents').then(normalise)
}

export function fetchAgentsSetup(): Promise<AgentsSetup> {
  return api<AgentsSetup>('/api/agents/setup')
}

const REFRESH_MS = 45_000
const RETRY_MS = 10_000

export function useAgents(ticking = false): AgentsState {
  const [view, setView] = useState<AgentsView | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [skew, setSkew] = useState(0)
  const [now, setNow] = useState(() => Date.now())

  const load = useCallback(() => {
    fetchAgentsView()
      .then(v => { const t = Date.now(); setView(v); setSkew(v.at - t); setNow(t); setError(null) })
      .catch((err: Error) => setError(err.message))
  }, [])

  useEffect(() => {
    const t = setTimeout(load, 0)
    // A frame carries the view without `seen`; once anything is in it, it has been seen.
    const off = onServerEvent('agents', (data: unknown) => {
      const v = normalise((data ?? {}) as RawView)
      setView(prev => ({ ...v, seen: (prev?.seen ?? false) || v.machines.length > 0 }))
      const at = Date.now()
      setSkew(v.at - at); setNow(at); setError(null)
    })
    const vis = () => { if (document.visibilityState === 'visible') load() }
    document.addEventListener('visibilitychange', vis)
    return () => { clearTimeout(t); off(); document.removeEventListener('visibilitychange', vis) }
  }, [load])

  // The "are you still there" read: slow while the server answers, quicker
  // while it does not, so the corner comes back soon after the server does.
  useEffect(() => {
    const t = setInterval(load, error ? RETRY_MS : REFRESH_MS)
    return () => clearInterval(t)
  }, [load, error])

  // Elapsed times tick once a second while somebody is reading them, and the
  // pill's "waiting 3 min" every half minute otherwise.
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ticking ? 1000 : 30_000)
    return () => clearInterval(t)
  }, [ticking])

  const dismiss = useCallback(async (key: string) => {
    await api(`/api/agents/sessions/${encodeURIComponent(key)}`, { method: 'DELETE' })
    setView(v => v && { ...v, machines: v.machines.map(m => ({ ...m, sessions: m.sessions.filter(s => s.key !== key) })) })
  }, [])

  const forget = useCallback(async (machine: string) => {
    await api(`/api/agents/machines/${encodeURIComponent(machine)}`, { method: 'DELETE' })
    setView(v => v && { ...v, machines: v.machines.filter(m => m.machine !== machine) })
  }, [])

  return { view, error, offline: error !== null, now: now + skew, dismiss, forget }
}

// ── colours (the only ones this corner uses) ────────────────────────────────

export const AGENTS_ACCENT = '#ff7a45'
export const YOUR_TURN = '#4ade80'
export const WORKING = '#fdba74'
export const FAILED = '#f87171'
/** A waiting session's line, readable on the dark card where the solid accent is too heavy for a sentence. */
export const WANTS = '#ffb38f'

export const STATE_DOT: Record<SessionState, string> = {
  waiting: AGENTS_ACCENT,
  error: FAILED,
  working: WORKING,
  background: '#fcd34d',
  idle: YOUR_TURN,
  ended: 'rgba(255,255,255,0.3)',
}

// ── clocks ──────────────────────────────────────────────────────────────────

/** A running clock: "0:42", "3:10", "1 h 5 min". */
export function elapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `0:${String(s).padStart(2, '0')}`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}:${String(s % 60).padStart(2, '0')}`
  const h = Math.floor(m / 60)
  return `${h} h ${m % 60} min`
}

/** How long since, bare: "just now", "3 min", "2 h", "4 d". */
export function ago(ms: number): string {
  const m = Math.floor(Math.max(0, ms) / 60_000)
  if (m < 1) return 'just now'
  if (m < 60) return `${m} min`
  const h = Math.floor(m / 60)
  return h < 24 ? `${h} h` : `${Math.floor(h / 24)} d`
}

/** The same as a phrase: "just now", "3 min ago". */
export function agoWords(ms: number): string {
  const a = ago(ms)
  return a === 'just now' ? a : `${a} ago`
}

/** How long something took: "42 s", "3 min 10 s", "1 h 5 min". */
export function took(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s} s`
  const m = Math.floor(s / 60)
  if (m < 60) return s % 60 ? `${m} min ${s % 60} s` : `${m} min`
  return `${Math.floor(m / 60)} h ${m % 60} min`
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

/** A moment on the wall clock: "14:02", with the day in front when it was not today. */
export function clock(ts: number, now?: number): string {
  const d = new Date(ts)
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  if (now === undefined) return hm
  const n = new Date(now)
  const sameDay = d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate()
  return sameDay ? hm : `${DAYS[d.getDay()]} ${hm}`
}

// ── which sessions ──────────────────────────────────────────────────────────

const isCloud = (s: AgentSession) => s.remote || s.machine === 'cloud'

/** Every session on the board that is not a dashboard chat's own (those are shown by their chat card). */
export function boardSessions(view: AgentsView | null): AgentSession[] {
  if (!view) return []
  return view.machines.flatMap(m => m.sessions).filter(s => !s.jobId)
}

/** Every session that wants the person, oldest wait first. */
export function needsYou(view: AgentsView | null): AgentSession[] {
  return boardSessions(view)
    .filter(s => s.state === 'waiting' || s.state === 'error')
    .sort((a, b) => (a.waiting?.since ?? a.stateSince) - (b.waiting?.since ?? b.stateSince))
}

/** Everything at work right now, a chat's session included, most recently active first. */
export function atWork(view: AgentsView | null): AgentSession[] {
  if (!view) return []
  return view.machines.flatMap(m => m.sessions)
    .filter(s => (s.state === 'working' || s.state === 'background') && !s.quiet && s.known)
    .sort((a, b) => b.lastEventAt - a.lastEventAt)
}

/** Sessions that finished and wait for a reply, newest first. */
export function yourTurn(view: AgentsView | null): AgentSession[] {
  return boardSessions(view)
    .filter(s => s.state === 'idle' && !s.quiet && s.known)
    .sort((a, b) => b.stateSince - a.stateSince)
}

/** Sessions that are open and not asking for anything: at work or finished, the ones still heard from first. */
export function activeSessions(view: AgentsView | null): AgentSession[] {
  return boardSessions(view)
    .filter(s => s.state === 'working' || s.state === 'background' || s.state === 'idle')
    .sort((a, b) => Number(a.quiet) - Number(b.quiet) || b.lastEventAt - a.lastEventAt)
}

/** The number for a badge: sessions that need the person, plus chat outcomes nobody has read. */
export function attention(view: AgentsView | null): number {
  return view ? needsYou(view).length + view.jobs.unseen.length : 0
}

/** Computers with something that needs doing on them. */
export function troubled(view: AgentsView | null): MachineView[] {
  return view ? view.machines.filter(m => !!m.status.problem) : []
}

export interface ProjectGroup {
  project: string
  sessions: AgentSession[]
  waiting: number
  yourTurn: number
  working: number
  lastEventAt: number
}

const RANK: Record<SessionState, number> = { waiting: 0, error: 0, idle: 1, working: 2, background: 2, ended: 3 }

/**
 * The board's sessions grouped by the folder they work in (a repository's
 * name, for a project thread as for a PC), what wants the person first: a
 * group with something waiting, then one whose turn it is, then the busiest,
 * newest first.
 */
export function byProject(view: AgentsView | null, hide?: Set<string>): ProjectGroup[] {
  const groups = new Map<string, AgentSession[]>()
  for (const s of boardSessions(view)) {
    // Shown elsewhere on the panel: as its project thread's row.
    if (hide?.has(s.key)) continue
    const name = s.project || 'No folder'
    groups.set(name, [...(groups.get(name) ?? []), s])
  }
  const rank = (g: ProjectGroup) => (g.waiting ? 0 : g.yourTurn ? 1 : g.working ? 2 : 3)
  return [...groups].map(([project, sessions]) => ({
    project,
    sessions: sessions.sort((a, b) => RANK[a.state] - RANK[b.state] || b.lastEventAt - a.lastEventAt),
    waiting: sessions.filter(s => s.state === 'waiting' || s.state === 'error').length,
    yourTurn: sessions.filter(s => s.state === 'idle' && !s.quiet && s.known).length,
    working: sessions.filter(s => (s.state === 'working' || s.state === 'background') && !s.quiet).length,
    lastEventAt: Math.max(...sessions.map(s => s.lastEventAt)),
  })).sort((a, b) => rank(a) - rank(b) || b.lastEventAt - a.lastEventAt)
}

// ── words: project threads ──────────────────────────────────────────────────

export const THREAD_DOT: Record<ThreadState, string> = {
  blocked: AGENTS_ACCENT, failed: FAILED, review_ready: YOUR_TURN, idle: YOUR_TURN, stopped: 'rgba(255,255,255,0.4)', working: WORKING,
  done: 'rgba(255,255,255,0.28)',
}

/** A thread's state in words. The clock beside it is the row's own business. */
export function threadWords(t: ProjectThread): string {
  const cloud = t.kind === 'cloud'
  switch (t.state) {
    // A decision card asks one question; a cloud session says what it needs in a sentence of its own.
    case 'blocked': return t.want ? (cloud ? `Waiting for you: ${t.want}` : `Asks you to decide: ${t.want}`) : 'Waiting for your answer'
    case 'review_ready': return 'Ready for you to look at'
    case 'idle': return 'It replied. Your turn'
    case 'failed': return 'Failed'
    case 'stopped': return 'Stopped. A message starts it again'
    case 'done': return cloud ? 'Finished. Not archived' : t.archived ? 'Finished long ago. Never resolved' : 'Finished. Not resolved yet'
    default: return 'Working'
  }
}

/** "4 threads open in Claude's cloud, 3 for you": for the pill and the panel's summary; '' when there are none. */
export function threadsLine(b: ThreadsBrief | undefined): string {
  if (!b || b.open === 0) return ''
  const open = `${b.open} thread${b.open === 1 ? '' : 's'} open in the cloud`
  return b.needYou ? `${open}, ${b.needYou} for you` : open
}

/** The board session a thread is, when its session reports here. */
export function threadSession(t: ProjectThread, sessions: AgentSession[]): AgentSession | undefined {
  return sessions.find(s => s.key === t.sessionKey) ?? sessions.find(s => s.thread === t.id)
}

/** The keys of the board sessions the open threads are: the sessions list leaves those to the threads' own rows. */
export function threadSessionKeys(threads: ProjectThread[] | undefined, view: AgentsView | null): Set<string> {
  const sessions = boardSessions(view)
  const keys = new Set<string>()
  for (const t of threads ?? []) { const s = threadSession(t, sessions); if (s) keys.add(s.key) }
  return keys
}

/** A thread's page on claude.ai, from its cloud session's id; undefined when that is not known. */
export function threadUrl(t: ProjectThread): string | undefined {
  const m = /^(?:cse|session)_([A-Za-z0-9]{10,80})$/.exec(t.session ?? (t.kind === 'cloud' ? t.id : ''))
  return m ? `https://claude.ai/code/session_${m[1]}` : undefined
}

// ── words: a session ────────────────────────────────────────────────────────

/** Where a session runs: a project thread or claude.ai/code is "Cloud". */
export const placeName = (s: AgentSession) => (isCloud(s) ? 'Cloud' : s.machine)

/** A computer's name as the screen says it. */
export const machineName = (machine: string) => (machine === 'cloud' ? 'Cloud' : machine)

const SOURCE: Record<SessionSource, string> = {
  app: 'Claude app', terminal: 'Terminal', chat: 'From this screen', cloud: 'Cloud', vscode: 'VS Code', script: 'Script',
}

/** How the session was started, or '' when nobody knows. */
export function sourceWords(s: AgentSession): string {
  if (s.source) return SOURCE[s.source]
  return isCloud(s) ? SOURCE.cloud : ''
}

/**
 * What to call a session. Its title when it has one; otherwise the folder it
 * works in and when it started, which is at least true. Never a bare
 * "Session": on a board of six that says nothing six times.
 */
export function sessionTitle(s: AgentSession, now?: number): string {
  const t = s.title?.trim()
  if (t) return t
  return `${s.project || (isCloud(s) ? 'Cloud thread' : 'No folder')} · started ${clock(s.startedAt, now)}`
}

/** A session in a word or three, where there is no room for more: its title, else its folder. */
export const shortName = (s: AgentSession) => s.title?.trim() || s.project || placeName(s)

const toolLine = (a: Activity) => (a.label ? `${a.tool} · ${a.label}` : a.tool)

/** What Claude wrote during the turn that is running now (a note from before the latest prompt is old news). */
function currentNote(s: AgentSession): string | undefined {
  const n = s.note
  if (!n?.text.trim()) return undefined
  return !s.lastPrompt || n.at >= s.lastPrompt.at ? n.text.trim() : undefined
}

/** Why a turn ended in an error, from Claude Code's own code for it. */
const STOP_WORDS: Record<string, string> = {
  rate_limit: 'it reached the usage limit',
  authentication_failed: 'Claude Code is not signed in there',
  billing_error: 'a billing problem on the account',
  invalid_request: 'the request was refused',
  server_error: "Claude's servers had a problem",
  overloaded: "Claude's servers were too busy",
  max_output_tokens: 'the answer grew too long',
}
const stopWords = (code?: string) => (code ? STOP_WORDS[code] ?? code.replace(/_/g, ' ') : 'an error')

/** What a session wants from the person, in its own words where it gave any. No clock. */
export function wantLine(s: AgentSession): string {
  if (s.state === 'error') return `Stopped: ${stopWords(s.error)}`
  const w = s.waiting
  if (!w) return 'Waiting for you'
  const label = w.label?.trim()
  const message = w.message?.trim()
  switch (w.kind) {
    case 'permission': {
      const what = [w.tool, label].filter(Boolean).join(' · ')
      return what ? `Wants permission: ${what}` : message || 'Wants permission'
    }
    case 'question': return label || message ? `Asks: ${label || message}` : 'Has a question for you'
    case 'plan': return label ? `Has a plan to approve: ${label}` : 'Has a plan to approve'
    case 'decision': return label || message ? `Asks you to decide: ${label || message}` : 'Asks you to decide'
    default: return message || label || 'Waiting for you'
  }
}

/** The state of a session as one line, with its clock. */
export function stateLine(s: AgentSession, now: number): string {
  if (s.state === 'ended') return s.endedAt ? `Ended ${agoWords(now - s.endedAt)}` : 'Ended'
  if (!s.known) return 'Open. Nothing heard from it yet.'
  switch (s.state) {
    case 'waiting': case 'error': {
      const since = now - (s.waiting?.since ?? s.stateSince)
      return `${wantLine(s)} · ${since < 60_000 ? 'just now' : `waiting ${ago(since)}`}`
    }
    case 'idle': return `Your turn · finished ${agoWords(now - s.stateSince)}`
    default: {
      if (s.quiet) return `No signal for ${ago(now - s.lastEventAt)}. It may have been stopped.`
      if (s.state === 'background') return `Waiting on ${s.backgroundTasks || 'its'} background task${s.backgroundTasks === 1 ? '' : 's'}`
      if (s.activity) return `${toolLine(s.activity)} · ${elapsed(now - s.activity.since)}`
      return currentNote(s) ?? `Working · ${elapsed(now - s.stateSince)}`
    }
  }
}

/** What a session is doing in a few words, no clock: for a pill or a one-line list. */
export function doingLine(s: AgentSession): string {
  if (s.state === 'ended') return 'Ended'
  if (!s.known) return 'Nothing heard from it yet'
  switch (s.state) {
    case 'waiting': case 'error': return wantLine(s)
    case 'idle': return 'Your turn'
    case 'background': return `Waiting on ${s.backgroundTasks || 'its'} background task${s.backgroundTasks === 1 ? '' : 's'}`
    default: return s.quiet ? 'No signal' : s.activity ? toolLine(s.activity) : currentNote(s) ?? 'Working'
  }
}

/**
 * The line under the state, when there is something worth one: what Claude
 * concluded (a finished session), what it wrote beside the tool it is running,
 * otherwise what it was last asked.
 */
export function detailLine(s: AgentSession): string | undefined {
  if (!s.known) return undefined
  const asked = s.lastPrompt?.text.trim() ? `Asked: ${s.lastPrompt.text.trim()}` : undefined
  if (s.state === 'idle' || s.state === 'ended') return s.lastSaid?.text.trim() || asked
  if (s.state === 'working' && s.activity && !s.quiet) return currentNote(s) ?? asked
  return asked
}

// ── words: a computer ───────────────────────────────────────────────────────

const WHERE: Record<string, string> = {
  desktop: 'in the Claude app',
  path: 'on the PATH',
  home: 'in the home folder',
  config: 'set in agents.json',
  process: 'found from a running session',
}

export interface MachineFacts {
  /** Its helper scripts against the ones this dashboard serves; absent when unknown. */
  helper?: string
  /** Claude Code on it. */
  claude?: string
  /** Whether a chat from this screen would run there. */
  chats?: string
  /** Whether prompts and replies leave it. */
  text?: string
  /** "last heard 3 h ago". */
  heard: string
  /** All of it as one line, for a list of computers to pick from. */
  line: string
}

/** A computer in short facts, for its card and for the picker. */
export function machineFacts(m: MachineView, now: number): MachineFacts {
  const st = m.status
  const last = Math.max(m.lastEventAt || 0, st.watcherAt ?? 0)
  const heard = last ? `last heard ${agoWords(now - last)}` : 'not heard from yet'
  if (m.machine === 'cloud') return { heard, line: 'Project threads and claude.ai/code report here; chats cannot be sent to them.' }

  const helper = st.update === 'current' ? 'Up to date'
    : st.update === 'updating' ? 'Updating itself…'
    : st.update === 'old' ? 'Needs reconnecting'
    : undefined

  const c = st.claude
  const claude = !c ? undefined
    : !c.found ? 'Claude Code not found'
    : [`Claude Code${c.version ? ` ${c.version}` : ''}`, c.where ? WHERE[c.where] : '', c.signedIn === false ? 'not signed in' : ''].filter(Boolean).join(' · ')

  const chats = st.run === false ? 'Chats off'
    : st.busy ? 'Busy with a chat'
    : !st.listening ? 'Off or asleep'
    : st.canRun ? 'Takes chats from this screen'
    : 'Cannot take chats'

  const text = st.prompts === true ? 'Sends prompts and replies'
    : st.prompts === false ? 'Keeps prompts on the computer'
    : undefined

  const version = c?.found ? `Claude Code${c.version ? ` ${c.version}` : ''}` : ''
  const line = !st.canRun ? st.problem ?? st.why ?? 'Cannot take a chat.'
    : st.busy ? 'Busy with another chat'
    : !st.listening ? `Off or asleep · ${heard}`
    : ['Ready', version].filter(Boolean).join(' · ')

  return { helper, claude, chats, text, heard, line }
}

// ── words: the whole board ──────────────────────────────────────────────────

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

/**
 * The panel's one sentence, and whatever else is true beside it. `head` is the
 * first thing that applies (needs you, working, your turn, all quiet); `rest`
 * is the others, for a smaller line under it.
 */
export function summary(view: AgentsView | null, offline: boolean): { head: string; rest: string } {
  if (!view) return { head: offline ? 'Server offline' : 'Loading…', rest: '' }
  if (offline) return { head: 'Server offline', rest: 'The dashboard is not answering. What is below is what it last said.' }
  const needs = needsYou(view).length
  const working = view.totals.working + view.jobs.running
  const turn = view.totals.yourTurn
  const answered = view.jobs.unseen.filter(j => j.state === 'done').length
  const failed = view.jobs.unseen.length - answered
  const parts = [
    needs ? `${needs} need${needs === 1 ? 's' : ''} you` : '',
    working ? `${working} working` : '',
    turn ? `${turn} waiting for your reply` : '',
  ].filter(Boolean)
  const extra = [
    answered ? plural(answered, 'new answer') : '',
    failed ? `${plural(failed, 'chat')} failed` : '',
    view.jobs.queued ? `${plural(view.jobs.queued, 'chat')} waiting for a computer` : '',
    view.totals.subagents ? `${plural(view.totals.subagents, 'subagent')} running` : '',
    threadsLine(view.threads),
  ].filter(Boolean)
  const head = parts[0] ?? (view.seen || view.machines.length ? 'All quiet' : 'Not set up yet')
  return { head, rest: [...parts.slice(1), ...extra].join(' · ') }
}
