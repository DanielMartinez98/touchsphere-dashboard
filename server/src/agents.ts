// The Agents corner's store: the Claude Code sessions on Daniel's machines and
// the subagents they started, as reported by scripts/agents/agents-report.cjs
// (a Claude Code hook) to POST /api/agents/event.
//
// The rules that turn hook events into state are in agents-core.ts, which is
// pure; this file is the shell around it: the clock, the token, persistence,
// the SSE frame and the sweep.

import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { broadcast } from './routes/system'
import { forgetMachinePrompts, forgetPrompts, notePrompt, noteTitle } from './agents-prompts'
import { applyEvent, newStore, noteMachine, CONNECTED_EVENT, type KnownMachine, sweepAndView, type AgentEvent, type AgentSession, type AgentsView } from './agents-core'

const MAX_SESSIONS = 200
const BROADCAST_EVERY_MS = 1000
const SAVE_EVERY_MS = 5000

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

// ── store ───────────────────────────────────────────────────────────────────

const store = newStore()
let loaded = false
let dirty = false
let broadcastTimer: NodeJS.Timeout | null = null
let saveTimer: NodeJS.Timeout | null = null
let lastView = ''

function storePath(): string { return path.join(cacheDir(), 'agents.json') }

function load(): void {
  if (loaded) return
  loaded = true
  try {
    const raw = JSON.parse(fs.readFileSync(storePath(), 'utf8')) as { sessions?: AgentSession[]; machines?: KnownMachine[] }
    for (const s of raw.sessions ?? []) {
      if (s && typeof s.key === 'string' && Array.isArray(s.subagents)) store.sessions.set(s.key, s)
    }
    for (const m of raw.machines ?? []) {
      if (m && typeof m.name === 'string' && typeof m.lastSeen === 'number') store.machines.set(m.name, m)
    }
    // A store saved before machines were kept: every machine with a session is known.
    for (const s of store.sessions.values()) if (!store.machines.has(s.machine)) noteMachine(store, s.machine, s.lastEventAt)
  } catch { /* first boot */ }
}

function save(): void {
  saveTimer = null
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

export function ingest(ev: AgentEvent): void {
  load()
  const isNew = !store.machines.has(ev.machine)
  const touched = applyEvent(store, ev, Date.now())
  const s = touched
  if (s) {
    if (ev.hook_event_name === 'UserPromptSubmit' && ev.prompt && !ev.agent_id) notePrompt(s.key, s.machine, s.project, s.title, ev.prompt, ev.prompt_at)
    else noteTitle(s.key, s.title)
  }
  if (ev.hook_event_name === CONNECTED_EVENT || isNew) { dirty = true; scheduleBroadcast(); scheduleSave() }
  if (!touched) return
  cap()
  dirty = true
  scheduleBroadcast()
  scheduleSave()
}

export function agentsView(): AgentsView {
  load()
  return sweepAndView(store, Date.now())
}

export function dismissSession(key: string): boolean {
  load()
  const had = store.sessions.delete(key)
  store.launches.delete(key)
  if (had) { scheduleBroadcast(); scheduleSave() }
  return had
}

/** Forget a connected machine and its rows (it comes back on its next event). */
export function forgetMachine(name: string): boolean {
  load()
  let had = store.machines.delete(name)
  for (const [key, s] of store.sessions) if (s.machine === name) { store.sessions.delete(key); store.launches.delete(key); had = true }
  forgetMachinePrompts(name)
  if (had) { scheduleBroadcast(); scheduleSave() }
  return had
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
    .filter(m => m.sessions.some(s => s.state === 'waiting' || s.state === 'error'))
    .map(m => m.machine)
  return ` CLAUDE AGENTS: ${v.totals.working} Claude Code session${v.totals.working === 1 ? '' : 's'} working, ` +
    `${v.totals.subagents} subagent${v.totals.subagents === 1 ? '' : 's'} running` +
    (v.totals.waiting ? `, ${v.totals.waiting} waiting for the user (on ${waitingOn.join(', ')})` : '') + '.'
}

/** The sweep: rows go quiet or expire with no event to trigger a frame. */
export function startAgentsSweep(): void {
  load()
  const t = setInterval(() => {
    const before = lastView
    pushView()
    if (lastView !== before || dirty) { dirty = false; scheduleSave() }
  }, 30_000)
  t.unref()
}

/** For the test: flush pending work at once. */
export function flushAgents(): void {
  if (broadcastTimer) { clearTimeout(broadcastTimer); pushView() }
  if (saveTimer) { clearTimeout(saveTimer); save() }
}
