// The pure half of server/src/agents.ts: types and the event → state rules.
// No imports, no clock of its own (now is passed in), so it runs in a test as is.

export type SessionState = 'working' | 'waiting' | 'background' | 'idle' | 'error' | 'ended'
export type WaitKind = 'permission' | 'question' | 'plan' | 'input' | 'decision'

export interface AgentEvent {
  v: 1
  machine: string
  ts: number                       // the reporter's clock; only ever compared with the same machine's
  hook_event_name: string
  session_id: string
  cwd?: string
  permission_mode?: string
  agent_id?: string                // set when the hook fired inside a subagent
  agent_type?: string
  session_title?: string
  remote?: boolean
  source?: string                  // SessionStart
  model?: string
  prompt_preview?: string          // UserPromptSubmit, only when the machine opted in
  prompt_at?: number               // when it was typed, from a transcript line
  prompt_replay?: boolean          // a past prompt the watcher found on first reading a file: record it, change nothing else
  prompt?: string                  // UserPromptSubmit, the whole prompt, when the machine sends prompts (agents-prompts.ts keeps it)
  tool_name?: string
  tool_use_id?: string
  tool_label?: string
  subagent_type?: string           // Agent tool
  run_in_background?: boolean
  agent_result?: { status?: string; agentId?: string; totalDurationMs?: number; totalToolUseCount?: number }
  is_interrupt?: boolean
  notification_type?: string
  message?: string
  stop_hook_active?: boolean
  background_tasks?: { type?: string; status?: string; agent_type?: string }[]
  error?: string                   // StopFailure
  reason?: string                  // SessionEnd
  /** Set by agents-watch.cjs, which reads Claude Code's session files instead of hooking them. */
  via?: 'transcript'
}

export interface Activity { tool: string; label?: string; since: number }

export interface Subagent {
  id: string
  type: string
  /** The Agent call's `description`, once the launch has been paired with this run. */
  label?: string
  parentId: string | null          // another subagent's id, or null for the main conversation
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
  key: string                      // `${machine}:${session_id}`
  machine: string
  sessionId: string
  cwd: string
  project: string                  // last path segment of cwd
  title?: string
  model?: string
  permissionMode?: string
  remote: boolean
  state: SessionState
  stateSince: number               // server clock
  waiting?: Waiting
  activity?: Activity              // the main conversation's tool in flight
  error?: string
  backgroundTasks: number
  subagents: Subagent[]
  turns: number
  /** How many prompts the prompt log holds for it (agents-prompts.ts), when its computer sends them. */
  prompts?: number
  tools: number
  startedAt: number
  lastEventAt: number              // server clock
  lastTs: number                   // reporter clock of the newest event applied
  endedAt?: number
  endReason?: string
  /** Heard from the hooks at least once: the session file watcher is then ignored for it. */
  hooked?: boolean
  /** Known only from its session file, which never says the session was closed. */
  fromFile?: boolean
}

/** A launch seen on PreToolUse(Agent) that no SubagentStart has claimed yet. */
interface Launch { toolUseId?: string; type: string; label?: string; parentId: string | null; background: boolean; at: number; claimedBy?: string }

/** A machine that has reported at least once, kept after its sessions are gone. */
export interface KnownMachine { name: string; firstSeen: number; lastSeen: number }

export interface Store { sessions: Map<string, AgentSession>; launches: Map<string, Launch[]>; machines: Map<string, KnownMachine> }
export const newStore = (): Store => ({ sessions: new Map(), launches: new Map(), machines: new Map() })

/**
 * The installer's hello (and every hook event) lands here: a machine that has
 * been connected stays listed with no sessions, so connecting one shows up at
 * once instead of only when a session started after the install does.
 */
export function noteMachine(store: Store, name: string, now: number): void {
  const m = store.machines.get(name)
  if (m) m.lastSeen = now
  else store.machines.set(name, { name, firstSeen: now, lastSeen: now })
}
export const CONNECTED_EVENT = 'Connected'

const MAX_SUBAGENTS = 40
const LAUNCH_TTL_MS = 120_000
const normId = (id?: string) => (id ?? '').replace(/^agent-/, '')
/** A prompt's first line, short enough for a row. */
export function firstLine(text: string): string {
  const line = text.split('\n').map(l => l.trim()).find(Boolean) ?? ''
  return line.length > 80 ? `${line.slice(0, 79)}…` : line
}

const project = (cwd: string) => cwd.split(/[\\/]/).filter(Boolean).pop() ?? ''
const NEEDS_USER: Record<string, WaitKind> = { AskUserQuestion: 'question', ExitPlanMode: 'plan' }
/**
 * A project thread (a cloud session in a Claude project) asks with a decision
 * card: the tool returns at once and the turn ends, but the thread is waiting
 * for the person until their next message, so that wait outlives its tool call
 * and the Stop after it. Matched on the tool's tail, since an MCP tool's name
 * carries its server's prefix.
 */
const STICKY_ASK = /(^|__)request_decision$/
const THREAD_TITLE = /(^|__)rename_thread$/
const waitKind = (tool?: string): WaitKind | undefined =>
  tool ? (NEEDS_USER[tool] ?? (STICKY_ASK.test(tool) ? 'decision' : undefined)) : undefined

function setState(s: AgentSession, state: SessionState, now: number): void {
  if (s.state !== state) { s.state = state; s.stateSince = now }
  if (state !== 'waiting') delete s.waiting
  if (state !== 'error') delete s.error
}

function sub(s: AgentSession, ev: AgentEvent, now: number): Subagent {
  const id = normId(ev.agent_id)
  let a = s.subagents.find(x => x.id === id)
  if (!a) {
    a = { id, type: ev.agent_type || 'agent', parentId: null, state: 'running', background: false, startedAt: now, tools: 0, lastEventAt: now }
    s.subagents.push(a)
    if (s.subagents.length > MAX_SUBAGENTS) {
      const i = s.subagents.findIndex(x => x.state === 'done')
      s.subagents.splice(i >= 0 ? i : 0, 1)
    }
  }
  return a
}

/** Apply one event. Returns the session it touched, or null when the event was ignored. */
export function applyEvent(store: Store, ev: AgentEvent, now: number): AgentSession | null {
  noteMachine(store, ev.machine, now)
  if (ev.hook_event_name === CONNECTED_EVENT) return null
  const key = `${ev.machine}:${ev.session_id}`
  const name = ev.hook_event_name
  let s = store.sessions.get(key)
  // The hooks know more (permission prompts) and report in real time: once a
  // session has been heard from them, its file is only a second, worse copy.
  if (ev.via === 'transcript' && s?.hooked) return null

  // An end for a session never seen is not worth a row.
  if (!s && name === 'SessionEnd') return null
  if (!s) {
    s = {
      key, machine: ev.machine, sessionId: ev.session_id, cwd: ev.cwd ?? '', project: project(ev.cwd ?? ''),
      remote: ev.remote === true, state: 'idle', stateSince: now, backgroundTasks: 0, subagents: [],
      turns: 0, tools: 0, startedAt: now, lastEventAt: now, lastTs: 0,
    }
    store.sessions.set(key, s)
  }
  if (ev.via === 'transcript') s.fromFile = true
  else if (!s.hooked) { s.hooked = true; delete s.fromFile; s.lastTs = 0 }   // the two clocks are not comparable
  // Hooks run async, so two events can land out of order. A late one still
  // counts and still updates subagents, but may not move the session's state.
  const late = ev.ts < s.lastTs
  if (!late) s.lastTs = ev.ts
  s.lastEventAt = now
  if (s.state === 'ended' && name !== 'SessionEnd') { delete s.endedAt; delete s.endReason; setState(s, 'idle', now) }   // resumed
  if (ev.cwd && !ev.agent_id) { s.cwd = ev.cwd; s.project = project(ev.cwd) }
  if (ev.session_title) s.title = ev.session_title
  if (ev.permission_mode) s.permissionMode = ev.permission_mode
  const inSub = !!ev.agent_id && name !== 'SubagentStart' && name !== 'SubagentStop'
  const launches = store.launches.get(key) ?? []
  store.launches.set(key, launches.filter(l => now - l.at < LAUNCH_TTL_MS))

  switch (name) {
    case 'SessionStart':
      if (ev.model) s.model = ev.model
      // A compaction happens in the middle of a turn: it is not a new beginning.
      if (ev.source !== 'compact' && !late) { setState(s, 'idle', now); delete s.activity }
      break

    case 'UserPromptSubmit':
      if (ev.prompt_replay) {
        if (ev.prompt && !inSub && !s.title && !s.remote) s.title = firstLine(ev.prompt)
        break
      }
      s.turns++
      if (ev.prompt_preview && !s.title) s.title = ev.prompt_preview
      if (ev.prompt && !inSub) {
        s.prompts = (s.prompts ?? 0) + 1
        // A computer session has no title of its own: its first prompt's first line names it.
        if (!s.title && !s.remote) s.title = firstLine(ev.prompt)
      }
      if (!late) setState(s, 'working', now)
      break

    case 'PreToolUse': {
      s.tools++
      const act: Activity = { tool: ev.tool_name ?? '?', label: ev.tool_label, since: now }
      if (inSub) { const a = sub(s, ev, now); a.tools++; a.activity = act; a.lastEventAt = now; if (a.state === 'done') { a.state = 'running'; delete a.endedAt } }
      else s.activity = act
      if (ev.tool_name === 'Agent') {
        store.launches.get(key)!.push({ toolUseId: ev.tool_use_id, type: ev.subagent_type ?? 'general-purpose', label: ev.tool_label,
          parentId: ev.agent_id ? normId(ev.agent_id) : null, background: ev.run_in_background === true, at: now })
      }
      const kind = waitKind(ev.tool_name)
      if (!inSub && ev.tool_label && THREAD_TITLE.test(ev.tool_name ?? '')) s.title = ev.tool_label
      if (late) break
      if (kind) { setState(s, 'waiting', now); s.waiting = { kind, tool: kind === 'decision' ? undefined : ev.tool_name, label: kind === 'decision' ? ev.tool_label : undefined, agentId: ev.agent_id && normId(ev.agent_id), since: now } }
      else if (s.state !== 'waiting') setState(s, 'working', now)
      break
    }

    case 'PermissionRequest':
      if (late) break
      setState(s, 'waiting', now)
      s.waiting = { kind: 'permission', tool: ev.tool_name, label: ev.tool_label, agentId: ev.agent_id && normId(ev.agent_id), since: now }
      break

    case 'PostToolUse': case 'PostToolUseFailure': case 'PermissionDenied': {
      if (inSub) { const a = sub(s, ev, now); delete a.activity; a.lastEventAt = now }
      else if (s.activity?.tool === ev.tool_name) delete s.activity
      // The Agent call's result names the run it started: the one sure pairing.
      if (name === 'PostToolUse' && ev.tool_name === 'Agent' && ev.agent_result?.agentId) {
        const id = normId(ev.agent_result.agentId)
        const a = s.subagents.find(x => x.id === id)
        const l = store.launches.get(key)!.find(x => x.toolUseId && x.toolUseId === ev.tool_use_id)
        if (a) {
          if (ev.tool_label) a.label = ev.tool_label
          if (l) { a.parentId = l.parentId; if (l.claimedBy && l.claimedBy !== id) { const other = s.subagents.find(x => x.id === l.claimedBy); if (other && other.label === l.label) delete other.label } }
          if (ev.agent_result.status === 'async_launched') a.background = true
          if (ev.agent_result.status === 'completed') { a.state = 'done'; a.endedAt ??= now; if (ev.agent_result.totalToolUseCount !== undefined) a.tools = ev.agent_result.totalToolUseCount }
        }
        store.launches.set(key, store.launches.get(key)!.filter(x => x !== l))
      }
      if (late) break
      if (ev.is_interrupt) { setState(s, 'idle', now); delete s.activity; break }   // Esc: no Stop will follow
      const w = s.waiting
      if (s.state === 'waiting' && w && w.kind !== 'decision' && (!w.tool || w.tool === ev.tool_name) && (w.agentId ?? '') === (ev.agent_id ? normId(ev.agent_id) : '')) setState(s, 'working', now)
      break
    }

    case 'Notification': {
      if (late) break
      const t = ev.notification_type
      if (t === 'permission_prompt') { if (s.state !== 'waiting') { setState(s, 'waiting', now); s.waiting = { kind: 'permission', message: ev.message, since: now } } else if (s.waiting && !s.waiting.message) s.waiting.message = ev.message }
      else if (t === 'elicitation_dialog' || t === 'elicitation_url_dialog' || t === 'agent_needs_input') { setState(s, 'waiting', now); s.waiting = { kind: 'input', message: ev.message, since: now } }
      else if (t === 'elicitation_response' || t === 'elicitation_complete') { if (s.waiting?.kind === 'input') setState(s, 'working', now) }
      else if (t === 'idle_prompt') { if (s.state === 'working') setState(s, 'idle', now) }   // a missed Stop
      break
    }

    case 'SubagentStart': {
      const a = sub(s, ev, now)
      a.state = 'running'; delete a.endedAt; a.lastEventAt = now
      if (ev.agent_type) a.type = ev.agent_type
      if (!a.label) {
        // Oldest unclaimed launch of this type: right unless two of one type start at once.
        const l = store.launches.get(key)!.find(x => !x.claimedBy && x.type === a.type)
        if (l) { l.claimedBy = a.id; a.label = l.label; a.parentId = l.parentId; a.background = l.background }
      }
      if (!late && s.state !== 'waiting') setState(s, 'working', now)
      break
    }

    case 'SubagentStop': {
      // Also fires for Claude Code's own internal agents (prompt suggestions,
      // /btw), which never had a SubagentStart: an id nobody saw start is not ours.
      const a = s.subagents.find(x => x.id === normId(ev.agent_id))
      if (!a) break
      a.state = 'done'; a.endedAt = now; delete a.activity; a.lastEventAt = now
      if (ev.background_tasks) s.backgroundTasks = ev.background_tasks.length
      if (s.waiting?.agentId === a.id && !late) setState(s, 'working', now)
      break
    }

    case 'Stop':
      s.backgroundTasks = ev.background_tasks?.length ?? 0
      delete s.activity
      // Finished, or paused until background work wakes it: Stop says which.
      if (!late && s.waiting?.kind !== 'decision') setState(s, s.backgroundTasks > 0 ? 'background' : 'idle', now)
      break

    case 'StopFailure':
      delete s.activity
      if (!late) { setState(s, 'error', now); s.error = ev.error ?? 'unknown' }
      break

    case 'SessionEnd':
      setState(s, 'ended', now); s.endedAt = now; s.endReason = ev.reason; delete s.activity
      for (const a of s.subagents) if (a.state === 'running') { a.state = 'done'; a.endedAt = now }
      store.launches.delete(key)
      break

    default: break     // an event this server does not know still proves the session is alive
  }
  return s
}

// ── what the wire carries ────────────────────────────────────────────────────

/** Nothing heard for this long, by state, and the row is shown as quiet. */
export const QUIET_MS: Record<SessionState, number> = {
  working: 5 * 60_000, waiting: Infinity, background: 6 * 3_600_000, idle: Infinity, error: Infinity, ended: Infinity,
}
const IN_TOOL_QUIET_MS = 30 * 60_000        // a build or a test run is one long silent tool call
const DROP_ENDED_MS = 5 * 60_000
const DROP_IDLE_MS = 72 * 3_600_000
const DROP_QUIET_MS = 12 * 3_600_000
const DONE_SUBAGENT_MS = 10 * 60_000
const FORGET_MACHINE_MS = 30 * 24 * 3_600_000
const DROP_FILE_IDLE_MS = 6 * 3_600_000      // no SessionEnd ever comes from a file

export interface SessionView extends AgentSession { quiet: boolean }
export interface AgentsView {
  at: number
  totals: { sessions: number; working: number; waiting: number; yourTurn: number; subagents: number }
  machines: { machine: string; lastEventAt: number; connectedAt?: number; sessions: SessionView[] }[]
}

const ORDER: SessionState[] = ['waiting', 'error', 'working', 'background', 'idle', 'ended']

/** Drop what is over, and return what a screen draws. */
export function sweepAndView(store: Store, now: number): AgentsView {
  const byMachine = new Map<string, SessionView[]>()
  for (const [key, s] of store.sessions) {
    const silent = now - s.lastEventAt
    const running = s.subagents.some(a => a.state === 'running')
    const limit = s.state === 'working' && (s.activity || running) ? IN_TOOL_QUIET_MS : QUIET_MS[s.state]
    const quiet = silent > limit
    if ((s.state === 'ended' && silent > DROP_ENDED_MS) || (s.endReason === 'clear' || s.endReason === 'resume') ||
        (quiet && silent > DROP_QUIET_MS) || silent > DROP_IDLE_MS ||
        (s.fromFile && s.state !== 'working' && s.state !== 'waiting' && silent > DROP_FILE_IDLE_MS)) { store.sessions.delete(key); store.launches.delete(key); continue }
    s.subagents = s.subagents.filter(a => a.state === 'running' || now - (a.endedAt ?? now) < DONE_SUBAGENT_MS)
    const list = byMachine.get(s.machine) ?? []
    list.push({ ...s, quiet })
    byMachine.set(s.machine, list)
  }
  for (const [name, m] of store.machines) {
    if (byMachine.has(name)) continue
    if (now - m.lastSeen > FORGET_MACHINE_MS) { store.machines.delete(name); continue }
    byMachine.set(name, [])
  }
  const machines = [...byMachine].map(([machine, sessions]) => ({
    machine,
    lastEventAt: Math.max(store.machines.get(machine)?.lastSeen ?? 0, ...sessions.map(s => s.lastEventAt)),
    connectedAt: store.machines.get(machine)?.firstSeen,
    sessions: sessions.sort((a, b) => ORDER.indexOf(a.state) - ORDER.indexOf(b.state) || b.lastEventAt - a.lastEventAt),
  })).sort((a, b) => a.machine.localeCompare(b.machine))
  const all = machines.flatMap(m => m.sessions).filter(s => s.state !== 'ended')
  return {
    at: now,
    totals: {
      sessions: all.length,
      working: all.filter(s => (s.state === 'working' || s.state === 'background') && !s.quiet).length,
      waiting: all.filter(s => s.state === 'waiting' || s.state === 'error').length,
      yourTurn: all.filter(s => s.state === 'idle' && !s.quiet).length,
      subagents: all.reduce((n, s) => n + s.subagents.filter(a => a.state === 'running').length, 0),
    },
    machines,
  }
}
