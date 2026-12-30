// The Agents corner's store: the Claude Code sessions on Daniel's machines and
// the subagents they started, as reported by scripts/agents/agents-report.cjs
// (a Claude Code hook) and agents-watch.cjs (which reads the session files) to
// POST /api/agents/event, and what each computer's scripts say about
// themselves when they ask for work (POST /api/agents/jobs/claim).
//
// The rules that turn events into state are in agents-core.ts, which is pure;
// this file is the shell around it: the clock, the token, the versions of the
// scripts this server serves, persistence, the SSE frame and the sweep.

import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { broadcast } from './routes/system'
import { sessionMovedOn } from './agents-asks'
import { flushConversations, forgetConversations } from './agents-conversations'
import { flushLog, forgetMachineLogs, logCount, noteEntry, noteTitle } from './agents-prompts'
import { dropSessionLinks, flushThreads, noteThreadLive, noteThreadResolved, onThreadsChange, threadsBrief, type ThreadState } from './agents-threads'
import {
  applyClaim, applyEvent, canonMachine, cleanPrompt, findMachine, heardAt, inCloud, linkJob, machineStatus, newStore, noteMachine, sweepAndView, CONNECTED_EVENT,
  type AgentEvent, type AgentSession, type AgentsView, type ClaimBody, type JobsBrief, type KnownMachine, type MachineStatus, type ScriptRvs,
} from './agents-core'

const MAX_SESSIONS = 200
const BROADCAST_EVERY_MS = 1000
const SAVE_EVERY_MS = 5000
/** A computer that only asked for work again changed nothing worth a write: its "last asked" is saved this often. */
const SOFT_SAVE_EVERY_MS = 60_000

function cacheDir(): string {
  const dir = process.env['CACHE_DIR'] ?? '/tmp/touchsphere-cache'
  try { fs.mkdirSync(dir, { recursive: true }) } catch { /* exists */ }
  return dir
}

function writeAtomic(file: string, text: string, mode?: number): void {
  const tmp = `${file}.tmp-${process.pid}`
  try { fs.writeFileSync(tmp, text, mode ? { mode } : undefined); fs.renameSync(tmp, file) }
  catch (err) { try { fs.unlinkSync(tmp) } catch { /* nothing */ } console.error('[agents] write failed:', err) }
}

// ── token ───────────────────────────────────────────────────────────────────
//
// Required: a forged event puts text on the wall. AGENTS_TOKEN from the env
// wins; without one the server makes its own on first use and keeps it on the
// volume, so setting a machine up is one pasted command (the panel's setup
// view shows it, and the dashboard is only reachable on the tailnet).

let token: string | null = null
export function agentsToken(): string {
  if (token) return token
  const env = (process.env['AGENTS_TOKEN'] ?? '').trim()
  if (env) return (token = env)
  const file = path.join(cacheDir(), 'agents-token')
  try {
    const t = fs.readFileSync(file, 'utf8').trim()
    if (t.length >= 16) return (token = t)
  } catch { /* none yet */ }
  token = crypto.randomBytes(24).toString('hex')
  writeAtomic(file, token + '\n', 0o600)
  return token
}

export function tokenOk(given: string | undefined): boolean {
  if (!given) return false
  const a = Buffer.from(given), b = Buffer.from(agentsToken())
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

// ── the scripts this server serves ──────────────────────────────────────────
//
// Each script's version is the first 12 hex characters of the sha256 of its
// bytes, and a script works its own out the same way, so "is that computer's
// copy the one I serve" needs no version number anybody has to remember to
// bump. Same relative place in the repo (src → ../../scripts) and in the image
// (dist → /app/scripts).

export const SCRIPTS_DIR = path.resolve(__dirname, '../../scripts/agents')
export const SCRIPT_NAMES = ['install.cjs', 'agents-report.cjs', 'agents-watch.cjs'] as const

const rvCache = new Map<string, { mtimeMs: number; size: number; rv: string }>()
let rvsAt = 0
let rvs: ScriptRvs = {}

export function scriptRvs(): ScriptRvs {
  // A stat per file, a hash only when one changed; at most every few seconds,
  // since every event and claim asks.
  if (Date.now() - rvsAt < 3000) return rvs
  rvsAt = Date.now()
  const out: ScriptRvs = {}
  for (const name of SCRIPT_NAMES) {
    const file = path.join(SCRIPTS_DIR, name)
    try {
      const st = fs.statSync(file)
      const hit = rvCache.get(name)
      if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) { out[name] = hit.rv; continue }
      const rv = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 12)
      rvCache.set(name, { mtimeMs: st.mtimeMs, size: st.size, rv })
      out[name] = rv
    } catch { rvCache.delete(name) }     // not in this build
  }
  return (rvs = out)
}

// ── store ───────────────────────────────────────────────────────────────────

const store = newStore()
let loaded = false
let dirty = false
let softDirty = false
let savedAt = 0
let broadcastTimer: NodeJS.Timeout | null = null
let saveTimer: NodeJS.Timeout | null = null
let lastView = ''

function storePath(): string { return path.join(cacheDir(), 'agents.json') }

/** A timing rule's length, from the env when the test wants to see it happen in seconds. */
function envMs(name: string, fallback: number): number {
  const raw = process.env[name]
  const n = Number(raw)
  return raw && Number.isFinite(n) && n >= 0 ? n : fallback
}

function load(): void {
  if (loaded) return
  loaded = true
  store.tuning.lostHookMs = envMs('AGENTS_LOST_HOOK_MS', store.tuning.lostHookMs)
  store.tuning.helloGraceMs = envMs('AGENTS_HELLO_GRACE_MS', store.tuning.helloGraceMs)
  store.tuning.listeningMs = envMs('AGENTS_LISTENING_MS', store.tuning.listeningMs)
  try {
    const raw = JSON.parse(fs.readFileSync(storePath(), 'utf8')) as { sessions?: AgentSession[]; machines?: KnownMachine[] }
    for (const s of raw.sessions ?? []) {
      if (s && typeof s.key === 'string' && Array.isArray(s.subagents)) store.sessions.set(s.key, s)
    }
    // A record saved before the scripts said anything about themselves is just
    // a name and two times: every field added since is optional.
    for (const m of raw.machines ?? []) {
      if (m && typeof m.name === 'string' && typeof m.lastSeen === 'number' && !findMachine(store, m.name)) store.machines.set(m.name.toLowerCase(), m)
    }
    // A store saved before machines were kept: every machine with a session is known.
    for (const s of store.sessions.values()) if (!findMachine(store, s.machine)) noteMachine(store, s.machine, s.lastEventAt)
  } catch { /* first boot */ }
  // Saved while a session on a computer could still be taken for a project
  // thread: it is a session of its own, and the thread's row lets go of it.
  for (const s of store.sessions.values()) if (!inCloud(s)) { delete s.thread; delete s.threadDone }
  dropSessionLinks(key => { const s = store.sessions.get(key); return !s ? 'missing' : inCloud(s) && s.thread ? 'keep' : 'wrong' })
}

/** Load, and bring the served scripts' versions up to date: every way in starts here. */
function ready(): void {
  load()
  store.latest = scriptRvs()
}

function save(): void {
  saveTimer = null
  savedAt = Date.now()
  softDirty = false
  writeAtomic(storePath(), JSON.stringify({ sessions: [...store.sessions.values()], machines: [...store.machines.values()] }))
}

function scheduleSave(): void {
  if (!saveTimer) saveTimer = setTimeout(save, SAVE_EVERY_MS)
}

function pushView(): void {
  broadcastTimer = null
  const view = agentsView()
  const json = JSON.stringify({ ...view, at: 0 })
  if (json === lastView) return
  lastView = json
  broadcast('agents', view)
}

function scheduleBroadcast(): void {
  // Trailing, at most once a second: tool events come in bursts and each
  // frame goes to every screen.
  if (!broadcastTimer) broadcastTimer = setTimeout(pushView, BROADCAST_EVERY_MS)
}

function changed(): void {
  dirty = true
  scheduleBroadcast()
  scheduleSave()
}

function cap(): void {
  if (store.sessions.size <= MAX_SESSIONS) return
  const oldest = [...store.sessions.values()]
    .filter(s => s.state !== 'working' && s.state !== 'waiting')
    .sort((a, b) => a.lastEventAt - b.lastEventAt)
  for (const s of oldest) {
    if (store.sessions.size <= MAX_SESSIONS) break
    store.sessions.delete(s.key); store.launches.delete(s.key)
  }
}

// ── the chats' half ─────────────────────────────────────────────────────────
//
// claude-jobs.ts needs this file (which computers can take a chat), and this
// file needs three things from it: the board's summary of the chats, which
// chat a session belongs to, and to be told when a computer is forgotten.
// Two modules importing each other would each see the other half-built, so
// claude-jobs.ts imports this one and registers those three here.

export interface JobsHooks {
  brief(): JobsBrief
  /**
   * The chat a session belongs to: the one its event names (`jobId`), else the
   * newest one that was given this session id on this computer. Either way the
   * chat learns that its session really exists.
   */
  chatOf(machine: string, sessionId: string, jobId?: string): { id: string; title: string } | null
  forgetMachine(machine: string): void
  flush(): void
}
let jobsHooks: JobsHooks | null = null
export function registerJobs(hooks: JobsHooks): void { jobsHooks = hooks }

/** The chats changed in a way the board shows (its `jobs`). */
export function boardChanged(): void { scheduleBroadcast() }
// …and so did the list of open project threads (its `threads`).
onThreadsChange(() => scheduleBroadcast())

/** A chat learned which session it runs in, or was renamed: its session's row follows. */
export function linkJobSession(machine: string, sessionId: string, jobId: string, title?: string): void {
  ready()
  if (linkJob(store, `${canonMachine(store, machine)}:${sessionId}`, jobId, title)) changed()
}

// ── events ──────────────────────────────────────────────────────────────────

/** The few facts about a machine that an event can change without touching a session. */
function machineSig(m: KnownMachine | undefined, now: number): string {
  if (!m) return ''
  return [m.platform, !!m.reporterAt, m.reporterRv, now - (m.watcherAt ?? 0) < 90_000, m.watcherV, m.watcherRv, m.remote, m.mismatch?.since].join('|')
}

export function ingest(ev: AgentEvent): void {
  ready()
  const now = Date.now()
  const before = machineSig(findMachine(store, ev.machine), now)
  const hello = ev.hook_event_name === CONNECTED_EVENT
  if (jobsHooks && !hello) {
    if (ev.job) {
      // Only a chat this server knows: the first watcher set the variable to "1".
      const j = jobsHooks.chatOf(ev.machine, ev.session_id, ev.job)
      if (j) ev.job_title = j.title
      else delete ev.job
    } else {
      // The scripts installed before chats were linked say nothing, but a chat
      // names its session before it starts: a new row is checked against that.
      const s = store.sessions.get(`${canonMachine(store, ev.machine)}:${ev.session_id}`)
      if (!s || (!s.jobId && ev.hook_event_name === 'SessionStart')) {
        const j = jobsHooks.chatOf(ev.machine, ev.session_id)
        if (j) { ev.job = j.id; ev.job_title = j.title }
      }
    }
  }
  const s = applyEvent(store, ev, now)
  // A question asked of the dashboard ends when the session moves on without it:
  // it was answered on the computer.
  if (!ev.agent_id && !hello && /^(PostToolUse|PostToolUseFailure|PermissionDenied|UserPromptSubmit|Stop|SessionEnd)$/.test(ev.hook_event_name)) {
    sessionMovedOn(canonMachine(store, ev.machine), ev.session_id)
  }
  if (s && !ev.agent_id) {
    if (ev.hook_event_name === 'UserPromptSubmit' && ev.prompt) noteEntry(s.key, s.machine, s.project, s.title, 'you', cleanPrompt(ev.prompt), ev.prompt_at)
    else if (ev.hook_event_name === 'Stop' && ev.said) noteEntry(s.key, s.machine, s.project, s.title, 'claude', ev.said, ev.said_at)
    else noteTitle(s.key, s.title)
  }
  // A turn's end read in the file of a session the hooks report waits for the
  // hooks to stay silent (agents-core.ts, fileForHooked): look again then.
  if (ev.via === 'transcript' && ev.hook_event_name === 'Stop') setTimeout(scheduleBroadcast, store.tuning.lostHookMs + 100).unref()
  if (hello || machineSig(findMachine(store, ev.machine), now) !== before) changed()
  if (!s) return
  if (s.thread && !ev.agent_id) threadFollows(s, ev)
  cap()
  changed()
}

/**
 * A cloud session that is a project thread: the thread's row in the list of
 * open threads (agents-threads.ts) follows what its session is doing.
 */
function threadFollows(s: AgentSession, ev: AgentEvent): void {
  const id = s.thread as string
  if (ev.hook_event_name === 'PostToolUse' && ev.thread_resolved !== undefined) { noteThreadResolved(id, ev.thread_resolved); return }
  if (s.state === 'ended' || ev.prompt_replay) return
  const state: ThreadState = s.state === 'working' || s.state === 'background' ? 'working'
    : s.state === 'waiting' ? 'blocked'
      : s.state === 'error' ? 'failed' : 'idle'
  noteThreadLive(id, {
    state, sessionKey: s.key,
    // Only a name the thread gave itself: its first prompt is not its title.
    title: s.titleFrom === 'thread' || s.titleFrom === 'name' ? s.title : undefined,
    want: s.waiting?.label ?? s.waiting?.message,
    reopens: ev.hook_event_name === 'UserPromptSubmit',
  })
}

// ── computers ───────────────────────────────────────────────────────────────

const statusOf = (m: KnownMachine, now: number) => machineStatus(m, store.latest, now, store.tuning)

/** A watcher asked for work. Returns the computer's record, under the name it is shown by. */
export function noteClaim(machine: string, body: ClaimBody): KnownMachine {
  ready()
  const now = Date.now()
  const known = findMachine(store, machine)
  const before = known ? JSON.stringify(statusOf(known, now)) : ''
  const m = applyClaim(store, machine, body, now)
  if (JSON.stringify(statusOf(m, now)) !== before) changed()
  else softDirty = true
  return m
}

/**
 * A computer posted about a chat (progress, a result), or was handed one: its
 * watcher is alive. `running` sets or (null) clears the chat it is busy with,
 * which for the first watcher is the only way to know, since it says nothing
 * between taking a chat and answering it.
 */
export function noteRunner(machine: string, running?: string | null): void {
  ready()
  const m = findMachine(store, machine)
  if (!m) return
  m.watcherAt = Date.now()
  softDirty = true
  if (running === null) { if (m.running) { delete m.running; changed() } }
  else if (running && m.running !== running) { m.running = running; changed() }
}

/** A chat ended without its computer saying so (given up on, cancelled, removed): it is not busy with it any more. */
export function releaseRunner(machine: string, jobId: string): void {
  ready()
  const m = findMachine(store, machine)
  if (m?.running === jobId) { delete m.running; changed() }
}

export interface MachineInfo {
  machine: string
  status: MachineStatus
  /** When anything last came from it. */
  heardAt: number
  watcherV?: 1 | 2
  /** Cloud sessions report under this name: never a place to send a chat. */
  cloud: boolean
}

const infoOf = (m: KnownMachine, now: number): MachineInfo => ({
  machine: m.name, status: statusOf(m, now), heardAt: heardAt(m), watcherV: m.watcherV,
  cloud: !!m.remote || m.name.toLowerCase() === 'cloud',
})

export function machineInfo(name: string): MachineInfo | null {
  ready()
  const m = findMachine(store, name)
  return m ? infoOf(m, Date.now()) : null
}

/**
 * The computers that can send their screen now: they said so in their last
 * claim, and that claim was recent enough that the next one is seconds away.
 */
export function screenMachines(now = Date.now()): string[] {
  ready()
  return [...store.machines.values()]
    .filter(m => !m.remote && m.caps?.screenshots === true && now - (m.claimAt ?? 0) < 60_000)
    .sort((a, b) => (b.claimAt ?? 0) - (a.claimAt ?? 0))
    .map(m => m.name)
}

export function machineInfos(): MachineInfo[] {
  ready()
  const now = Date.now()
  return [...store.machines.values()].map(m => infoOf(m, now))
}

// ── the board ───────────────────────────────────────────────────────────────

export function agentsView(): AgentsView {
  ready()
  const view = sweepAndView(store, Date.now(), logCount)
  if (jobsHooks) view.jobs = jobsHooks.brief()
  view.threads = threadsBrief()
  return view
}

/** Take a row off the board, whatever state it is in (it comes back on its next event). */
export function dismissSession(key: string): boolean {
  load()
  const had = store.sessions.delete(key)
  store.launches.delete(key)
  if (had) changed()
  return had
}

/** Forget a connected machine, its rows and the chats still waiting for it (it comes back on its next event). */
export function forgetMachine(name: string): boolean {
  load()
  const id = name.toLowerCase()
  let had = store.machines.delete(id)
  for (const [key, s] of store.sessions) if (s.machine.toLowerCase() === id) { store.sessions.delete(key); store.launches.delete(key); had = true }
  forgetMachineLogs(name)
  if (forgetConversations(name)) had = true
  jobsHooks?.forgetMachine(name)
  if (had) changed()
  return had
}

/** The name a computer is listed under, however its script spelled it; undefined when it never reported. */
/** The name a computer is shown by, for a name its scripts sent. */
export function canonicalMachine(name: string): string { ready(); return canonMachine(store, name) }

export function knownMachineName(name: string): string | undefined {
  ready()
  return findMachine(store, name)?.name
}

/** Has any machine ever reported? Decides "not set up" against "all quiet". */
export function agentsSeen(): boolean {
  load()
  return store.sessions.size > 0 || store.machines.size > 0 || fs.existsSync(storePath())
}

/**
 * One line for the assistant's system prompt: counts and machine names only.
 * Labels are text another model wrote and must not reach this prompt.
 */
export function agentsForPrompt(): string {
  const v = agentsView()
  if (v.totals.sessions === 0) return ''
  const waitingOn = v.machines
    .filter(m => m.sessions.some(s => !s.jobId && (s.state === 'waiting' || s.state === 'error')))
    .map(m => m.machine)
  return ` CLAUDE AGENTS: ${v.totals.working} Claude Code session${v.totals.working === 1 ? '' : 's'} working, ` +
    `${v.totals.subagents} subagent${v.totals.subagents === 1 ? '' : 's'} running` +
    (v.totals.waiting ? `, ${v.totals.waiting} waiting for the user (on ${waitingOn.join(', ')})` : '') + '.'
}

/** The sweep: rows go quiet or expire, and a computer stops listening, with no event to trigger a frame. */
export function startAgentsSweep(): void {
  load()
  const t = setInterval(() => {
    const before = lastView
    pushView()
    if (lastView !== before || dirty || (softDirty && Date.now() - savedAt > SOFT_SAVE_EVERY_MS)) { dirty = false; scheduleSave() }
  }, 30_000)
  t.unref()
}

/** For shutdown and the test: flush pending work at once. */
export function flushAgents(): void {
  if (broadcastTimer) { clearTimeout(broadcastTimer); pushView() }
  if (saveTimer) clearTimeout(saveTimer)
  if (saveTimer || softDirty) save()
  flushLog()
  flushThreads()
  flushConversations()
  jobsHooks?.flush()
}
