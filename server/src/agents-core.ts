// The pure half of server/src/agents.ts: types, the event → state rules, what a
// computer's helper scripts say about themselves, and the view a screen draws.
// No imports, no clock of its own (now is passed in), so it runs in a test as is.

export type SessionState = 'working' | 'waiting' | 'background' | 'idle' | 'error' | 'ended'
export type WaitKind = 'permission' | 'question' | 'plan' | 'input' | 'decision'
export type TitleFrom = 'name' | 'app' | 'thread' | 'job' | 'prompt'
export type SessionSource = 'app' | 'terminal' | 'chat' | 'cloud' | 'vscode' | 'script'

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
  // ── protocol v2. All optional: the scripts installed before it send none of these.
  rv?: string                      // the sending script's own version (a hash of its bytes)
  platform?: string
  entrypoint?: string              // CLAUDE_CODE_ENTRYPOINT: what started the session
  job?: string                     // the dashboard chat this session was started for
  /** Never from the wire: agents.ts fills it in from the chat when `job` names one. */
  job_title?: string
  said?: string                    // Stop: Claude's final message, when the machine sends text
  said_at?: number
  note?: string                    // AssistantText: what Claude wrote alongside its tool calls
  title?: string                   // Notification
  title_from?: 'app'               // TitleChanged: session_title is the Claude app's sidebar title
  /** A project thread's id (cmsg_…), which the reporter reads from the wake that starts each of its turns. */
  thread?: string
  /** The thread's own set_thread_resolved call, and which way it went. */
  thread_resolved?: boolean
}

export interface Activity { tool: string; label?: string; since: number; endedAt?: number }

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
export interface Said { text: string; at: number }

/** A session as the store keeps it. What a screen gets is SessionView, built from it. */
export interface AgentSession {
  key: string                      // `${machine}:${session_id}`
  machine: string
  sessionId: string
  cwd: string
  project: string                  // last path segment of cwd
  title?: string
  titleFrom?: TitleFrom
  /** CLAUDE_CODE_ENTRYPOINT as reported; the view turns it into `source`. */
  entrypoint?: string
  /** The dashboard chat (claude-jobs.ts) this session belongs to. */
  jobId?: string
  /** The project thread this cloud session is (agents-threads.ts keeps the list of those). */
  thread?: string
  /** That thread resolved itself: its session is over for the board until the person writes to it again. */
  threadDone?: boolean
  model?: string
  permissionMode?: string
  remote: boolean
  state: SessionState
  stateSince: number               // server clock
  waiting?: Waiting
  activity?: Activity              // the main conversation's tool in flight
  activityId?: string              // its tool_use_id, so its own result closes it and no other
  lastActivity?: Activity
  note?: Said
  lastPrompt?: Said
  lastSaid?: Said
  error?: string
  backgroundTasks: number
  subagents: Subagent[]
  turns: number
  tools: number
  startedAt: number
  lastEventAt: number              // server clock
  lastTs: number                   // reporter clock of the newest event applied, never ahead of ours
  lastTsAt?: number                // server clock when that event arrived
  endedAt?: number
  endReason?: string
  /** Heard from the hooks at least once: the session file is then only a second source (see fileForHooked). */
  hooked?: boolean
  hookAt?: number                  // server clock of the last hook event
  /** A turn's end read in the session file while the hooks were still talking: see fileForHooked. */
  pendingStop?: number
  /** Known only from its session file, which never says the session was closed. */
  fromFile?: boolean
}

/** A launch seen on PreToolUse(Agent) that no SubagentStart has claimed yet. */
interface Launch { toolUseId?: string; type: string; label?: string; parentId: string | null; background: boolean; at: number; claimedBy?: string }

// ── a computer and its helper scripts ───────────────────────────────────────

export interface ClaudeFound { found: boolean; version?: string; where?: string; path?: string; signedIn?: boolean | null; error?: string }
export interface MachineCaps { prompts?: boolean; run?: boolean; autoUpdate?: boolean; runMode?: string; claude?: ClaudeFound; /** It sends its screen when "I'm stuck" asks (game-stuck.ts). */ screenshots?: boolean }

/**
 * A machine that has reported at least once, kept after its sessions are gone,
 * with everything its scripts have said about themselves. This record is the
 * one source for "which computers can take a chat": it is saved with the
 * sessions, so a restart forgets none of it.
 */
export interface KnownMachine {
  name: string                     // as first reported; matched without regard to case
  firstSeen: number
  lastSeen: number                 // any event
  platform?: string
  helloAt?: number                 // the installer's last hello
  reporterAt?: number              // the hooks' last event
  reporterRv?: string
  watcherAt?: number               // the watcher's last event, claim or job post
  watcherRv?: string
  /** 2 = the watcher says which version it is and reports while a chat runs; 1 = the first one, which does neither. */
  watcherV?: 1 | 2
  node?: string
  caps?: MachineCaps
  folders?: string[]
  claimAt?: number                 // it last asked for work
  running?: string                 // the chat it says it is running (v2), or the one it was handed (v1)
  /** Since when its scripts have differed from the ones this server serves (`want`). */
  mismatch?: { want: string; since: number }
  /** Only cloud sessions have reported under this name. */
  remote?: boolean
}

/** What the watcher sends when it asks for work (contract A2), already cut to size by the route. */
export interface ClaimBody {
  v?: number
  rv?: string
  reportRv?: string
  platform?: string
  node?: string
  caps?: MachineCaps
  folders?: string[]
  running?: string
}

export type ScriptRvs = Record<string, string>
export interface Tuning {
  /** A turn's end read in the file counts once the hooks have said nothing for this long. */
  lostHookMs: number
  /** After the installer's hello, how long a missing watcher is not yet a problem. */
  helloGraceMs: number
  /** A computer that last asked for work longer ago than this is off or asleep (it asks every five seconds). */
  listeningMs: number
}

interface ParkedTitle { title: string; from: TitleFrom; at: number }

export interface Store {
  sessions: Map<string, AgentSession>
  launches: Map<string, Launch[]>
  /** By lower-cased name: LOKLO_PC and Loklo_PC are one computer. */
  machines: Map<string, KnownMachine>
  /** A title that arrived before its session's first event. */
  titles: Map<string, ParkedTitle>
  /** The versions of the scripts this server serves, for `update`. */
  latest: ScriptRvs
  tuning: Tuning
}
export const newStore = (): Store => ({
  sessions: new Map(), launches: new Map(), machines: new Map(), titles: new Map(), latest: {},
  tuning: { lostHookMs: 20_000, helloGraceMs: 60_000, listeningMs: 45_000 },
})

export const REPORT_SCRIPT = 'agents-report.cjs'
export const WATCH_SCRIPT = 'agents-watch.cjs'
export const CONNECTED_EVENT = 'Connected'

export function findMachine(store: Store, name: string): KnownMachine | undefined {
  return store.machines.get(name.toLowerCase())
}

/** The name a computer is shown under: the one it first reported with. */
export function canonMachine(store: Store, name: string): string {
  return findMachine(store, name)?.name ?? name
}

/**
 * The installer's hello (and every event and claim) lands here: a machine that
 * has been connected stays listed with no sessions, so connecting one shows up
 * at once instead of only when a session started after the install does.
 */
export function noteMachine(store: Store, name: string, now: number): KnownMachine {
  let m = findMachine(store, name)
  if (m) m.lastSeen = now
  else { m = { name, firstSeen: now, lastSeen: now }; store.machines.set(name.toLowerCase(), m) }
  return m
}

/** Keep `mismatch` in step: the clock that decides between "updating itself" and "older version". */
function noteRvs(store: Store, m: KnownMachine, now: number): void {
  const lw = store.latest[WATCH_SCRIPT], lr = store.latest[REPORT_SCRIPT]
  const differs = m.watcherV === 2 && !!lw && !!lr && (m.watcherRv !== lw || m.reporterRv !== lr)
  if (!differs) { delete m.mismatch; return }
  const want = `${lw}/${lr}`
  if (m.mismatch?.want !== want) m.mismatch = { want, since: now }
}

/** What an event says about the machine it came from. */
function noteEventMachine(store: Store, ev: AgentEvent, now: number): KnownMachine {
  const m = noteMachine(store, ev.machine, now)
  if (ev.platform) m.platform = ev.platform
  const hello = ev.hook_event_name === CONNECTED_EVENT
  // The first watcher said hello as session "install" too, but marked like all it sends.
  if (ev.via === 'transcript' || (hello && ev.session_id === 'watcher')) {
    m.watcherAt = now
    if (ev.rv) { m.watcherRv = ev.rv; m.watcherV = 2 }
    else m.watcherV ??= 1
    m.remote = false
  } else if (hello) {
    m.helloAt = now
  } else {
    m.reporterAt = now
    if (ev.rv) m.reporterRv = ev.rv
    if (ev.remote) m.remote ??= true
    else m.remote = false
  }
  noteRvs(store, m, now)
  return m
}

/** A watcher asked for work: everything it says about its computer. */
export function applyClaim(store: Store, name: string, c: ClaimBody, now: number): KnownMachine {
  const m = noteMachine(store, name, now)
  m.claimAt = now
  m.watcherAt = now
  m.remote = false
  const v2 = (c.v ?? 1) >= 2
  m.watcherV = v2 ? 2 : 1
  if (c.platform) m.platform = c.platform
  if (c.node) m.node = c.node
  if (c.folders) m.folders = c.folders
  // The first watcher asks only between chats: asking at all means it runs none.
  if (!v2) delete m.running
  if (v2) {
    if (c.rv) m.watcherRv = c.rv
    // '' = it has no reporter file at all, which is worth knowing too.
    if (c.reportRv !== undefined) m.reporterRv = c.reportRv || undefined
    if (c.caps) m.caps = c.caps
    // It claims while a chat runs and says which; silence about one means it has none.
    if (c.running) m.running = c.running
    else delete m.running
  }
  noteRvs(store, m, now)
  return m
}

const WATCHER_ALIVE_MS = 90_000
const UPDATING_MS = 10 * 60_000

export interface MachineStatus {
  platform?: string
  reporter: boolean                // hooks heard at least once
  watcher: boolean                 // watcher heard in the last 90 s
  watcherAt?: number
  prompts?: boolean
  run?: boolean
  autoUpdate?: boolean
  listening: boolean               // asked for work in the last 45 s
  busy?: string                    // the chat it is running
  claude?: ClaudeFound
  update: 'current' | 'old' | 'updating' | 'unknown'
  folders: string[]
  canRun: boolean
  why?: string
  problem?: string
  fix?: 'connect' | 'signin' | 'install-claude' | 'turn-on-run'
}

/** "3 h ago", for the one sentence that says a computer is off. */
export function ago(ms: number): string {
  if (ms < 90_000) return 'a moment ago'
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)} min ago`
  if (ms < 48 * 3_600_000) return `${Math.round(ms / 3_600_000)} h ago`
  return `${Math.round(ms / 86_400_000)} days ago`
}

/** When anything at all last came from it. */
export function heardAt(m: KnownMachine): number {
  return Math.max(m.lastSeen, m.claimAt ?? 0, m.watcherAt ?? 0)
}

const P_NO_WATCHER = 'It shows its sessions, but cannot take chats or show what was said. Run Connect a computer on it once more.'
const P_OLD = 'Its helper is an older version. Run Connect a computer on it once more; after that it keeps itself up to date.'
const P_NO_CLAUDE = 'Claude Code was not found on it, so a chat cannot start there. Install the Claude app or Claude Code on it, or set "claude" in .touchsphere/agents.json to its full path.'
const pSignIn = (path?: string) => `Claude Code is not signed in for background use on it. On that computer run: "${path || 'claude'}" auth login`
const W_RUN_OFF = 'Chats from this screen are turned off on it ("run": false in .touchsphere/agents.json).'
const W_JUST_CONNECTED = 'Just connected. Its helper has not said hello yet.'
const W_CLOUD = 'Cloud sessions only report here. A chat from this screen needs one of your computers.'

function updateOf(m: KnownMachine, latest: ScriptRvs, now: number): MachineStatus['update'] {
  const lw = latest[WATCH_SCRIPT], lr = latest[REPORT_SCRIPT]
  const everWatcher = !!m.watcherAt || !!m.claimAt
  if (!m.reporterAt && !everWatcher) return 'unknown'           // nothing but a hello
  if (!lw || !lr) return 'unknown'                              // this build serves no scripts to compare with
  if (!everWatcher || m.watcherV !== 2 || !m.reporterRv) return 'old'
  if (m.watcherRv === lw && m.reporterRv === lr) return 'current'
  // A current watcher replaces its own files within a minute or two of seeing
  // newer ones. Ten minutes on, it is not going to.
  const alive = now - (m.watcherAt ?? 0) < WATCHER_ALIVE_MS
  if (alive && m.caps?.autoUpdate !== false && m.mismatch && now - m.mismatch.since < UPDATING_MS) return 'updating'
  return 'old'
}

/**
 * What a screen needs to know about one computer: whether a chat sent to it
 * would start, and, when something on it needs doing by the person, one
 * sentence saying what. A computer that is merely off has no `problem`.
 */
export function machineStatus(m: KnownMachine, latest: ScriptRvs, now: number, tuning: Tuning): MachineStatus {
  if (m.remote || m.name.toLowerCase() === 'cloud') {
    return {
      platform: m.platform, reporter: !!m.reporterAt, watcher: false, listening: false, folders: [],
      update: m.reporterRv && m.reporterRv === latest[REPORT_SCRIPT] ? 'current' : 'unknown',
      canRun: false, why: W_CLOUD,
    }
  }
  const caps = m.caps ?? {}
  const claude = caps.claude
  const everWatcher = !!m.watcherAt || !!m.claimAt
  // The first watcher never claims while a chat runs, so the chat it was handed stands in for the asking.
  const listening = now - (m.claimAt ?? 0) < tuning.listeningMs || (m.watcherV !== 2 && !!m.running)
  const update = updateOf(m, latest, now)
  // The first watcher asks for work only when its "run" is on: one that never asked cannot take a chat.
  const asks = m.watcherV === 2 || !!m.claimAt
  const canRun = everWatcher && asks && caps.run !== false && claude?.found !== false && claude?.signedIn !== false

  let problem: string | undefined
  let fix: MachineStatus['fix']
  const waitingForHello = !everWatcher && !!m.helloAt && now - m.helloAt < tuning.helloGraceMs
  if (!everWatcher) { if (!waitingForHello) { problem = P_NO_WATCHER; fix = 'connect' } }
  else if (update === 'old') { problem = P_OLD; fix = 'connect' }
  else if (claude?.found === false) { problem = P_NO_CLAUDE; fix = 'install-claude' }
  else if (claude?.signedIn === false) { problem = pSignIn(claude.path); fix = 'signin' }

  let why: string | undefined
  if (!canRun) {
    if (!everWatcher) why = waitingForHello ? W_JUST_CONNECTED : P_NO_WATCHER
    else if (caps.run === false) { why = W_RUN_OFF; fix ??= 'turn-on-run' }
    else if (claude?.found === false) why = P_NO_CLAUDE
    else if (claude?.signedIn === false) why = pSignIn(claude.path)
    else why = problem ?? W_RUN_OFF
  } else if (!listening) {
    why = `Off or asleep: last heard ${ago(now - heardAt(m))}. A chat sent now waits until it is back.`
  }
  return {
    platform: m.platform,
    reporter: !!m.reporterAt,
    watcher: now - (m.watcherAt ?? 0) < WATCHER_ALIVE_MS,
    // To the minute: a listening computer asks every five seconds, and each
    // new value here would be a new frame on every screen.
    watcherAt: m.watcherAt ? Math.floor(m.watcherAt / 60_000) * 60_000 : undefined,
    prompts: caps.prompts, run: caps.run, autoUpdate: caps.autoUpdate,
    listening, busy: m.running, claude, update,
    folders: m.folders ?? [],
    canRun, why, problem, fix,
  }
}

// ── titles ──────────────────────────────────────────────────────────────────

const ENTITIES: Record<string, string> = { '&lt;': '<', '&gt;': '>', '&amp;': '&', '&quot;': '"', '&#39;': "'" }
const letters = (s: string) => (s.match(/\p{L}/gu) ?? []).length

/**
 * A prompt as Claude Code received it is often not what the person typed: the
 * Claude app, Remote Control and project threads wrap it (`<wake …><message …>`)
 * and reminders ride along. This takes the wrappers off and leaves the words.
 */
function unwrap(text: string): string {
  let t = text
  const msg = /<message\b[^>]*>([\s\S]*?)<\/message>/i.exec(t)
  if (msg) t = msg[1]
  else {
    // A message passed on by a project's coordinator: the person's own words are the cited ones.
    const cited = [...t.matchAll(/<cited\b[^>]*>([\s\S]*?)<\/cited>/gi)].map(m => m[1]).find(c => letters(c) >= 3)
    if (cited) t = cited
  }
  // A prompt cut at its length limit can end inside a reminder: then to the end.
  t = t.replace(/<system-reminder\b[^>]*>[\s\S]*?(?:<\/system-reminder>|$)/gi, '\n')
  t = t.replace(/<\/?[a-zA-Z][\w:.-]*(?:\s[^<>]*)?\/?>/g, ' ')
  // After the tags, so a "<" the person typed (and the harness escaped) is kept.
  return t.replace(/&(?:lt|gt|amp|quot|#39);/g, e => ENTITIES[e] ?? e)
}

const WRAPPED = /<(?:wake|message|coordinator-relay|relay|cited|session-context|system-reminder|system-note|project-memory)\b/i
/** Sentences the harness writes round a message it passes on: never what anybody asked for. */
const HARNESS_LINE = /^\s*(?:A message from this project.s coordinator session\b|The messages? below (?:are|is|was) |The note below was written by |User messages are copied verbatim\b)/i

/**
 * A prompt as the conversation log shows it: all of what the person wrote,
 * without the wrapping a project thread or the Claude app put round it. A
 * prompt nobody wrapped is left as typed (a "<div>" in it is the person's).
 */
export function cleanPrompt(text: string): string {
  if (typeof text !== 'string' || !WRAPPED.test(text)) return text
  const said = [...text.matchAll(/<(message|cited)\b[^>]*>([\s\S]*?)<\/\1>/gi)].map(m => m[2])
  let t = said.length ? said.join('\n\n') : text
  t = t.replace(/<(system-reminder|system-note|session-context|project-memory)\b[^>]*>[\s\S]*?(?:<\/\1[^>]*>|$)/gi, '\n')
  t = t.replace(/<\/?[a-zA-Z][\w:.-]*(?:\s[^<>]*)?\/?>/g, ' ')
  t = t.replace(/&(?:lt|gt|amp|quot|#39);/g, e => ENTITIES[e] ?? e)
  t = t.split(/\r?\n/).map(l => l.replace(/[ \t]+/g, ' ').trim()).join('\n').replace(/\n{3,}/g, '\n\n').trim()
  return t || text
}

function wordCut(line: string, max: number): string {
  if (line.length <= max) return line
  let cut = line.slice(0, max - 1)
  const space = cut.lastIndexOf(' ')
  if (space > max / 2) cut = cut.slice(0, space)
  return `${cut.replace(/[\s,;:.\-–]+$/, '')}…`
}

/** The first line of `text` that says something, with wrappers and markdown marks off, at most `max` long. */
export function cleanLine(text: string, max: number, minLetters = 1, markdown = true): string | undefined {
  if (typeof text !== 'string') return undefined
  for (const raw of unwrap(text).split(/\r?\n/)) {
    if (HARNESS_LINE.test(raw)) continue
    let l = raw
    if (markdown) l = l.replace(/\*\*|`/g, '').replace(/^\s*(?:(?:#{1,6}|>|[-*+•]|\d{1,3}[.)])\s+)+/, '')
    l = l.replace(/\s+/g, ' ').trim()
    if (letters(l) >= Math.max(1, minLetters)) return wordCut(l, max)
  }
  return undefined
}

/**
 * A few words to call a session by, from a prompt: its first line that says
 * something, cut to its first sentence when that is short, else at a word.
 * Undefined when nothing with three letters is left ("ok", a bare wrapper).
 */
export function cleanTitle(text: string): string | undefined {
  const line = cleanLine(text, 4000, 3)
  if (!line) return undefined
  // A sentence ends at . ! ? before a capital or the end, so "agents.json",
  // "v2.1.335" and "e.g. this" do not end one.
  const m = /^(.{8,}?[.!?])(?=\s+[\p{Lu}\d"'“(\[]|\s*$)/u.exec(line)
  const sentence = m ? m[1] : line
  if (sentence.length <= 90) return sentence.replace(/(?<!\.)\.$/, '')
  return wordCut(line, 80)
}

const TITLE_RANK: Record<TitleFrom, number> = { prompt: 1, job: 2, thread: 3, app: 4, name: 5 }

/**
 * A session can be named from five places, best first: the name it was given
 * (the hook's session_title), the Claude app's sidebar title, a project
 * thread's own rename, the dashboard chat it belongs to, its first prompt.
 * A worse source never replaces a better one; the same source does, except a
 * prompt: the first one names the session and lastPrompt follows the rest.
 */
function setTitle(s: AgentSession, text: string | undefined, from: TitleFrom): void {
  if (!text) return
  const have = s.title ? TITLE_RANK[s.titleFrom ?? 'prompt'] : 0
  const rank = TITLE_RANK[from]
  if (rank < have || (from === 'prompt' && rank === have)) return
  s.title = text
  s.titleFrom = from
}

/** A title somebody wrote as a title: only wrappers and stray whitespace come off. */
const givenTitle = (text: string | undefined) => (text ? cleanLine(text, 120, 1, false) : undefined)

function titleOfEvent(ev: AgentEvent): { title: string; from: TitleFrom } | undefined {
  const title = givenTitle(ev.session_title)
  if (!title) return undefined
  // The app's placeholder for a session it has not named yet.
  if (ev.title_from === 'app' && /^Local session/i.test(title)) return undefined
  return { title, from: ev.title_from === 'app' ? 'app' : 'name' }
}

/** Attach a session to the dashboard chat it was started for (claude-jobs.ts). */
export function linkJob(store: Store, key: string, jobId: string, title?: string): boolean {
  const s = store.sessions.get(key)
  if (!s) return false
  const before = `${s.jobId}|${s.title}`
  s.jobId = jobId
  setTitle(s, givenTitle(title), 'job')
  return before !== `${s.jobId}|${s.title}`
}

// ── events ──────────────────────────────────────────────────────────────────

const MAX_SUBAGENTS = 40
const LAUNCH_TTL_MS = 120_000
const PARKED_TITLE_MS = 10 * 60_000
const MAX_PARKED_TITLES = 300
/** Two events out of order are "late" only this close together: a clock set back must not freeze a session. */
const LATE_WINDOW_MS = 3000
const SAID_ON_BOARD = 400
const normId = (id?: string) => (id ?? '').replace(/^agent-/, '')

export const project = (cwd: string) => cwd.split(/[\\/]/).filter(Boolean).pop() ?? ''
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
  // What Claude wrote while working is over once the work is.
  if (state === 'idle' || state === 'ended' || state === 'error') delete s.note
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

/** A time a script gave, when it can be believed (not ahead of this clock). */
const sane = (at: number | undefined, now: number) => (at && at > 0 && at <= now ? at : now)

function setSaid(s: AgentSession, ev: AgentEvent, now: number): void {
  const text = ev.said?.trim()
  if (!text) return
  const at = sane(ev.said_at, now)
  if (s.lastSaid && s.lastSaid.at > at) return
  s.lastSaid = { text: text.length > SAID_ON_BOARD ? `${text.slice(0, SAID_ON_BOARD - 1)}…` : text, at }
}

/** The text of a prompt: the session's name if it has none, and what was last asked. */
function setPrompt(s: AgentSession, ev: AgentEvent, now: number): void {
  const text = ev.prompt ?? ev.prompt_preview
  if (!text || ev.agent_id) return
  setTitle(s, cleanTitle(text), 'prompt')
  const line = cleanLine(text, 200)
  const at = sane(ev.prompt_at, now)
  if (line && (!s.lastPrompt || at >= s.lastPrompt.at)) s.lastPrompt = { text: line, at }
}

function closeActivity(s: AgentSession, now: number): void {
  if (s.activity) s.lastActivity = { ...s.activity, endedAt: now }
  delete s.activity
  delete s.activityId
}

/** What an event may still tell about a session whose state it must not move. */
function passive(s: AgentSession, ev: AgentEvent, now: number): void {
  const t = titleOfEvent(ev)
  if (t) setTitle(s, t.title, t.from)
  if (ev.hook_event_name === 'Stop' && !ev.agent_id) setSaid(s, ev, now)
  if (ev.hook_event_name === 'UserPromptSubmit' && ev.prompt_replay) setPrompt(s, ev, now)
}

/**
 * The session file of a session the hooks report. The hooks are quicker and
 * know more (permission prompts), so the file may not move such a session,
 * with one exception. It is still the only source for three things: the Claude
 * app's title, the prompts typed before this server knew the session, and
 * what Claude wrote. The exception is a lost hook: hooks run async and are
 * killed with their session, so the Stop that ends a turn sometimes never
 * arrives, and the row would read "working" until it went quiet. A turn's end
 * read in the file counts when the hooks have said nothing for lostHookMs;
 * if they are still talking it is parked, and the sweep applies it once they
 * have stayed silent that long after it.
 */
function fileForHooked(store: Store, s: AgentSession, ev: AgentEvent, now: number): AgentSession | null {
  switch (ev.hook_event_name) {
    case 'UserPromptSubmit':
      if (!ev.prompt_replay || !ev.prompt) return null
      passive(s, ev, now)
      return s
    case 'AssistantText':
      if (!ev.note || ev.agent_id || (s.state !== 'working' && s.state !== 'waiting' && s.state !== 'background')) return null
      s.note = { text: ev.note, at: now }
      s.lastEventAt = now          // writing is a sign of life: a long answer with no tool call is not "no signal"
      return s
    case 'Stop': {
      if (ev.agent_id) return null
      const said = s.lastSaid?.at
      setSaid(s, ev, now)
      if (s.state === 'working') {
        if (now - (s.hookAt ?? 0) > store.tuning.lostHookMs) { endTurnFromFile(s, now); return s }
        s.pendingStop = now
      }
      return s.lastSaid?.at !== said || !!ev.said ? s : null
    }
    default: return null
  }
}

function endTurnFromFile(s: AgentSession, at: number): void {
  delete s.pendingStop
  closeActivity(s, at)
  setState(s, 'idle', at)
  s.lastEventAt = Math.max(s.lastEventAt, at)
}

/** Apply one event. Returns the session it touched, or null when the event was ignored. */
export function applyEvent(store: Store, ev: AgentEvent, now: number): AgentSession | null {
  const m = noteEventMachine(store, ev, now)
  if (ev.hook_event_name === CONNECTED_EVENT) return null
  const key = `${m.name}:${ev.session_id}`
  const name = ev.hook_event_name
  const fromFile = ev.via === 'transcript'
  let s = store.sessions.get(key)
  if (name === 'TitleChanged') {
    // A title is not a sign of life, and not worth a row either: the watcher
    // reads one for every session the Claude app remembers. For a session not
    // seen yet it is kept for the row that session's first real event makes.
    const t = titleOfEvent(ev)
    if (!t) return null
    if (!s) {
      store.titles.set(key, { ...t, at: now })
      if (store.titles.size > MAX_PARKED_TITLES) store.titles.delete(store.titles.keys().next().value as string)
      return null
    }
    const before = s.title
    setTitle(s, t.title, t.from)
    return s.title !== before ? s : null
  }
  if (fromFile && s?.hooked) return fileForHooked(store, s, ev, now)

  if (!s) {
    // An end for a session never seen is not worth a row.
    if (name === 'SessionEnd') return null
    s = {
      key, machine: m.name, sessionId: ev.session_id, cwd: ev.cwd ?? '', project: project(ev.cwd ?? ''),
      remote: ev.remote === true, state: 'idle', stateSince: now, backgroundTasks: 0, subagents: [],
      turns: 0, tools: 0, startedAt: now, lastEventAt: now, lastTs: 0,
    }
    store.sessions.set(key, s)
    const parked = store.titles.get(key)
    if (parked) { store.titles.delete(key); if (now - parked.at < PARKED_TITLE_MS) setTitle(s, parked.title, parked.from) }
  }
  if (fromFile) s.fromFile = true
  else {
    if (!s.hooked) { s.hooked = true; delete s.fromFile; s.lastTs = 0 }   // the two clocks are not comparable
    s.hookAt = now
    delete s.pendingStop
  }
  // Hooks run async, so two events can land out of order. A late one still
  // counts and still updates subagents, but may not move the session's state.
  // The reporter's clock is never taken ahead of this one, and "late" needs
  // the event it lost to to be seconds old: when a PC's clock is set back,
  // everything it sends would otherwise be late until it caught up.
  const ts = Math.min(ev.ts, now)
  const late = ts < s.lastTs && now - (s.lastTsAt ?? 0) < LATE_WINDOW_MS
  if (!late) { s.lastTs = ts; s.lastTsAt = now }

  if (s.state === 'ended' && name !== 'SessionEnd') {
    // Only a new beginning brings an ended session back. A Stop that lost the
    // race with its own SessionEnd (the one hook that is not async) must not.
    const revives = !late && (name === 'SessionStart' || name === 'PreToolUse' || (name === 'UserPromptSubmit' && !ev.prompt_replay))
    if (!revives) { passive(s, ev, now); return s }
    delete s.endedAt; delete s.endReason; setState(s, 'idle', now)
  }
  s.lastEventAt = now
  if (ev.cwd && !ev.agent_id) { s.cwd = ev.cwd; s.project = project(ev.cwd) }
  const titled = titleOfEvent(ev)
  if (titled) setTitle(s, titled.title, titled.from)
  if (ev.permission_mode) s.permissionMode = ev.permission_mode
  if (ev.entrypoint && !ev.agent_id) s.entrypoint = ev.entrypoint
  if (ev.remote) s.remote = true
  if (ev.job) { s.jobId = ev.job; setTitle(s, givenTitle(ev.job_title), 'job') }
  // Only a session in Claude's cloud can BE a project thread. A session on a
  // computer that a thread handed its message to (Remote Control) starts with
  // the same wake, and used to be taken for the thread: its own Stop then read
  // as "the thread replied, your turn" while the thread was still working.
  if (!inCloud(s)) { delete s.thread; delete s.threadDone }
  else if (ev.thread && !ev.agent_id) s.thread = ev.thread
  if (!ev.agent_id && inCloud(s)) {
    // A thread that resolved itself is finished, whatever its turn still does
    // after that call; the person's next message opens it again.
    if (name === 'PostToolUse' && ev.thread_resolved !== undefined) { if (ev.thread_resolved) s.threadDone = true; else delete s.threadDone }
    else if (name === 'UserPromptSubmit' && !ev.prompt_replay) delete s.threadDone
  }
  const inSub = !!ev.agent_id && name !== 'SubagentStart' && name !== 'SubagentStop'
  const launches = store.launches.get(key) ?? []
  store.launches.set(key, launches.filter(l => now - l.at < LAUNCH_TTL_MS))

  switch (name) {
    case 'SessionStart':
      if (ev.model) s.model = ev.model
      // A compaction happens in the middle of a turn: it is not a new beginning.
      if (ev.source !== 'compact' && !late) { setState(s, 'idle', now); closeActivity(s, now) }
      break

    case 'UserPromptSubmit':
      // A session with no title of its own is named by its first prompt, and
      // the newest one is what the row shows as "asked".
      setPrompt(s, ev, now)
      if (ev.prompt_replay) break
      s.turns++
      delete s.note
      if (!late) setState(s, 'working', now)
      break

    case 'PreToolUse': {
      s.tools++
      const act: Activity = { tool: ev.tool_name ?? '?', label: ev.tool_label, since: now }
      if (inSub) { const a = sub(s, ev, now); a.tools++; a.activity = act; a.lastEventAt = now; if (a.state === 'done') { a.state = 'running'; delete a.endedAt } }
      else { s.activity = act; s.activityId = ev.tool_use_id }
      if (ev.tool_name === 'Agent') {
        store.launches.get(key)!.push({ toolUseId: ev.tool_use_id, type: ev.subagent_type ?? 'general-purpose', label: ev.tool_label,
          parentId: ev.agent_id ? normId(ev.agent_id) : null, background: ev.run_in_background === true, at: now })
      }
      const kind = waitKind(ev.tool_name)
      if (!inSub && ev.tool_label && THREAD_TITLE.test(ev.tool_name ?? '')) setTitle(s, givenTitle(ev.tool_label), 'thread')
      if (late) break
      // A question's or a decision card's label is what is being asked.
      if (kind) { setState(s, 'waiting', now); s.waiting = { kind, tool: kind === 'decision' ? undefined : ev.tool_name, label: kind === 'plan' ? undefined : ev.tool_label, agentId: ev.agent_id && normId(ev.agent_id), since: now } }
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
      else if (s.activity && (ev.tool_use_id && s.activityId ? s.activityId === ev.tool_use_id : s.activity.tool === ev.tool_name)) closeActivity(s, now)
      else if (!s.activity && ev.tool_name) s.lastActivity = { tool: ev.tool_name, label: ev.tool_label, since: now, endedAt: now }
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
      if (ev.is_interrupt) { setState(s, 'idle', now); closeActivity(s, now); break }   // Esc: no Stop will follow
      const w = s.waiting
      if (s.state === 'waiting' && w && w.kind !== 'decision' && (!w.tool || w.tool === ev.tool_name) && (w.agentId ?? '') === (ev.agent_id ? normId(ev.agent_id) : '')) setState(s, 'working', now)
      break
    }

    case 'Notification': {
      if (late) break
      const t = ev.notification_type
      const message = ev.message ?? ev.title
      if (t === 'permission_prompt') { if (s.state !== 'waiting') { setState(s, 'waiting', now); s.waiting = { kind: 'permission', message, since: now } } else if (s.waiting && !s.waiting.message) s.waiting.message = message }
      else if (t === 'elicitation_dialog' || t === 'elicitation_url_dialog' || t === 'agent_needs_input') { setState(s, 'waiting', now); s.waiting = { kind: 'input', message, since: now } }
      else if (t === 'elicitation_response' || t === 'elicitation_complete') { if (s.waiting?.kind === 'input') setState(s, 'working', now) }
      else if (t === 'idle_prompt') { if (s.state === 'working') setState(s, 'idle', now) }   // a missed Stop
      break
    }

    case 'AssistantText':
      // Only the watcher sends these, a few seconds behind: one that arrives
      // after its turn's Stop would sit on a finished session.
      if (ev.note && !inSub && !late && (s.state === 'working' || s.state === 'waiting' || s.state === 'background')) s.note = { text: ev.note, at: now }
      break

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
      closeActivity(s, now)
      delete s.note
      setSaid(s, ev, now)
      // Finished, or paused until background work wakes it: Stop says which.
      if (!late && s.waiting?.kind !== 'decision') setState(s, s.backgroundTasks > 0 ? 'background' : 'idle', now)
      break

    case 'StopFailure':
      closeActivity(s, now)
      if (!late) { setState(s, 'error', now); s.error = ev.error ?? 'unknown' }
      break

    case 'SessionEnd':
      setState(s, 'ended', now); s.endedAt = now; s.endReason = ev.reason; closeActivity(s, now)
      for (const a of s.subagents) if (a.state === 'running') { a.state = 'done'; a.endedAt = now }
      store.launches.delete(key)
      break

    default: break     // an event this server does not know still proves the session is alive
  }
  return s
}

// ── what the wire carries ────────────────────────────────────────────────────

const MIN = 60_000
const HOUR = 3_600_000
/**
 * Nothing heard for `quiet`, by state, and the row is shown as quiet; for
 * `drop`, and it goes. Working: Esc fires no Stop, so a session stopped by
 * hand looks like one that is thinking. Idle: after six hours it is no longer
 * anybody's turn. Waiting and error stay a day, since they are the rows that
 * were asking for something.
 */
const QUIET_WORKING_MS = 5 * MIN
const QUIET_IN_TOOL_MS = 30 * MIN           // a build or a test run is one long silent tool call
const DROP_AFTER_QUIET_WORKING_MS = 2 * HOUR
const QUIET_IDLE_MS = 6 * HOUR
const QUIET_ASKING_MS = 12 * HOUR
const DROP_MS = 24 * HOUR
const DROP_UNKNOWN_IDLE_MS = 30 * MIN       // a row that never said what it did
const DROP_ENDED_MS = 5 * MIN
const DONE_SUBAGENT_MS = 10 * MIN
const SILENT_SUBAGENT_MS = 30 * MIN         // a SubagentStop that never came
const FORGET_MACHINE_MS = 30 * 24 * HOUR
const DROP_FILE_IDLE_MS = 6 * HOUR          // no SessionEnd ever comes from a file

export interface SessionView {
  key: string; machine: string; sessionId: string; cwd: string; project: string
  title?: string
  titleFrom?: TitleFrom
  source?: SessionSource
  jobId?: string
  /** The project thread it is: the Project threads list shows it, so the sessions list does not. */
  thread?: string
  model?: string; permissionMode?: string; remote: boolean
  state: SessionState; stateSince: number; quiet: boolean
  /** false = the session exists but nothing has been heard about what it did. */
  known: boolean
  waiting?: Waiting
  activity?: Activity
  lastActivity?: Activity
  note?: Said
  lastPrompt?: Said
  lastSaid?: Said
  /** Entries kept in its conversation log (agents-prompts.ts); 0 when its computer sends no text. */
  log: number
  error?: string; backgroundTasks: number; subagents: Subagent[]
  turns: number; tools: number; startedAt: number; lastEventAt: number; endedAt?: number; endReason?: string
}
export interface MachineView { machine: string; lastEventAt: number; connectedAt?: number; sessions: SessionView[]; status: MachineStatus }
export interface UnseenJob { id: string; chat: string; title: string; state: 'done' | 'failed'; machine: string; at: number; line: string }
export interface JobsBrief { running: number; queued: number; unseen: UnseenJob[] }
/** Project threads that are not resolved (agents-threads.ts): how many, and how many are not working. */
export interface ThreadsBrief { open: number; needYou: number; listAt?: number }
export interface AgentsView {
  at: number
  /** Sessions that belong to a dashboard chat are not counted: the chat's own card shows them. */
  totals: { sessions: number; working: number; waiting: number; yourTurn: number; subagents: number }
  machines: MachineView[]
  jobs: JobsBrief
  threads: ThreadsBrief
}

const ORDER: SessionState[] = ['waiting', 'error', 'working', 'background', 'idle', 'ended']

/** Runs in Claude's cloud (a project thread, claude.ai/code), not on a computer. */
export function inCloud(s: Pick<AgentSession, 'remote' | 'machine'>): boolean {
  return !!s.remote || s.machine.toLowerCase() === 'cloud'
}

function sourceOf(s: AgentSession): SessionSource | undefined {
  if (s.jobId) return 'chat'
  const e = (s.entrypoint ?? '').toLowerCase()
  if (s.remote || e === 'remote' || s.machine.toLowerCase() === 'cloud') return 'cloud'
  if (e === 'claude-desktop') return 'app'
  if (e === 'cli') return 'terminal'
  if (e === 'claude-vscode') return 'vscode'
  if (e.startsWith('sdk')) return 'script'
  return undefined
}

/** Has anything been heard about what it did: a prompt, a tool call, a note, an answer. */
const isKnown = (s: AgentSession) => s.turns > 0 || s.tools > 0 || !!s.lastPrompt || !!s.lastSaid || !!s.note

function viewOf(s: AgentSession, quiet: boolean, log: number): SessionView {
  return {
    key: s.key, machine: s.machine, sessionId: s.sessionId, cwd: s.cwd, project: s.project,
    title: s.title, titleFrom: s.title ? s.titleFrom ?? 'prompt' : undefined,
    source: sourceOf(s), jobId: s.jobId, thread: s.thread,
    model: s.model, permissionMode: s.permissionMode, remote: s.remote,
    state: s.state, stateSince: s.stateSince, quiet, known: isKnown(s),
    waiting: s.waiting, activity: s.activity, lastActivity: s.lastActivity,
    note: s.note, lastPrompt: s.lastPrompt, lastSaid: s.lastSaid, log,
    error: s.error, backgroundTasks: s.backgroundTasks, subagents: s.subagents,
    turns: s.turns, tools: s.tools, startedAt: s.startedAt, lastEventAt: s.lastEventAt, endedAt: s.endedAt, endReason: s.endReason,
  }
}

/** Drop what is over, and return what a screen draws. `log` says how long a session's conversation log is. */
export function sweepAndView(store: Store, now: number, log: (key: string) => number = () => 0): AgentsView {
  const byMachine = new Map<string, SessionView[]>()
  for (const [key, s] of store.sessions) {
    // A turn's end read in the file, which the hooks have neither confirmed nor contradicted since.
    if (s.pendingStop && now - s.pendingStop >= store.tuning.lostHookMs) {
      if (s.state === 'working' && (s.hookAt ?? 0) <= s.pendingStop) endTurnFromFile(s, s.pendingStop)
      else delete s.pendingStop
    }
    for (const a of s.subagents) {
      if (a.state === 'running' && now - a.lastEventAt > SILENT_SUBAGENT_MS) { a.state = 'done'; a.endedAt = a.lastEventAt; delete a.activity }
    }
    s.subagents = s.subagents.filter(a => a.state === 'running' || now - (a.endedAt ?? now) < DONE_SUBAGENT_MS)
    const silent = now - s.lastEventAt
    const running = s.subagents.some(a => a.state === 'running')
    let quietAfter = Infinity
    let dropAfter = DROP_MS
    switch (s.state) {
      case 'working': quietAfter = s.activity || running ? QUIET_IN_TOOL_MS : QUIET_WORKING_MS; dropAfter = quietAfter + DROP_AFTER_QUIET_WORKING_MS; break
      case 'background': quietAfter = QUIET_IDLE_MS; break
      case 'idle': quietAfter = QUIET_IDLE_MS; if (!isKnown(s)) dropAfter = DROP_UNKNOWN_IDLE_MS; break
      case 'waiting': case 'error': quietAfter = QUIET_ASKING_MS; break
      case 'ended': dropAfter = DROP_ENDED_MS; break
    }
    if (silent > dropAfter || s.endReason === 'clear' || s.endReason === 'resume' ||
        (s.fromFile && s.state !== 'working' && s.state !== 'waiting' && silent > DROP_FILE_IDLE_MS)) {
      store.sessions.delete(key); store.launches.delete(key); continue
    }
    const id = s.machine.toLowerCase()
    const list = byMachine.get(id) ?? []
    // A resolved thread's session is kept (its next message revives it) but not shown or counted.
    if (!s.threadDone) list.push(viewOf(s, silent > quietAfter, log(key)))
    byMachine.set(id, list)
  }
  for (const [id, m] of store.machines) {
    if (byMachine.has(id)) continue
    if (now - heardAt(m) > FORGET_MACHINE_MS) { store.machines.delete(id); continue }
    byMachine.set(id, [])
  }
  for (const [key, t] of store.titles) if (now - t.at > PARKED_TITLE_MS) store.titles.delete(key)
  const machines = [...byMachine].map(([id, sessions]) => {
    // A store saved before machines were kept can hold a session with no record.
    const m = store.machines.get(id) ?? noteMachine(store, sessions[0]?.machine ?? id, Math.max(now, ...sessions.map(s => s.lastEventAt)))
    return {
      machine: m.name,
      lastEventAt: Math.max(m.lastSeen, ...sessions.map(s => s.lastEventAt)),
      connectedAt: m.firstSeen,
      sessions: sessions.sort((a, b) => ORDER.indexOf(a.state) - ORDER.indexOf(b.state) || b.lastEventAt - a.lastEventAt),
      status: machineStatus(m, store.latest, now, store.tuning),
    }
  }).sort((a, b) => a.machine.localeCompare(b.machine))
  const all = machines.flatMap(m => m.sessions).filter(s => s.state !== 'ended' && !s.jobId)
  return {
    at: now,
    totals: {
      sessions: all.length,
      working: all.filter(s => (s.state === 'working' || s.state === 'background') && !s.quiet).length,
      waiting: all.filter(s => s.state === 'waiting' || s.state === 'error').length,
      // A row that has only just appeared, with nothing known about it, is not asking for anybody.
      yourTurn: all.filter(s => s.state === 'idle' && !s.quiet && s.known).length,
      subagents: all.reduce((n, s) => n + s.subagents.filter(a => a.state === 'running').length, 0),
    },
    machines,
    jobs: { running: 0, queued: 0, unseen: [] },
    threads: { open: 0, needYou: 0 },
  }
}
