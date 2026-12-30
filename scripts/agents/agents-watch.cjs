#!/usr/bin/env node
'use strict'
// TouchSphere agents watcher. Runs in the background on a computer and does
// four things for the dashboard's Claude corner:
//
// 1. Reads the session files Claude Code writes as it works
//    (~/.claude/projects/**.jsonl), so every session shows: ones opened before
//    the hooks were installed, the Claude app's, Remote Control's, the SDK's.
//    A session that also reports through the hooks is still sent; the
//    dashboard decides which of the two it believes.
// 2. Reads the Claude app's own title for each of its sessions
//    (<Claude data dir>/claude-code-sessions/*/*/local_*.json), the name the
//    person sees in the app's sidebar.
// 3. Asks the dashboard for work every few seconds and runs each chat it is
//    given as `claude -p` here, reporting what Claude is doing while it runs
//    and its answer when it ends. With "run": false it still asks (so the
//    dashboard knows this computer and its version) and is never given one.
// 4. Sends the list of every conversation on this computer used in the last
//    two months (the app's sidebar, plus the ones started in a terminal), so
//    the corner shows what is ON this computer, not only what is open on it:
//    each one's title, folder, when it was last used and whether Claude ended
//    its last turn asking for something.
//
// What leaves the computer is the same as the hook reporter's: tool names and
// a few words on each call (Bash's own description, a file's base name, a
// URL's host, the question Claude is asking), session titles, folders, this
// script's version and where Claude Code was found. Never a command, a file's
// contents or a tool's result. Text leaves it only with "prompts": true: the
// prompts typed, what Claude wrote beside its tool calls (300 characters),
// its final message of a turn (4,000), and the first prompt of a conversation
// the app never named (600, to name it by). A chat sent from the dashboard sends
// its answer back to the dashboard, which is what it was sent for.
//
//   node agents-watch.cjs                run (one per user; a second one exits)
//   node agents-watch.cjs --status       ask the running one how it is doing (JSON; exit 1 when none runs)
//   node agents-watch.cjs --find-claude  say where Claude Code is on this computer (JSON)
//   node agents-watch.cjs --dry-run      print what one scan would send, send nothing
//
// Config: ~/.touchsphere/agents.json, as the hook reporter's, plus
//   "run": true          the dashboard may start Claude Code here
//   "runMode": "auto"    the permission mode those chats run in
//   "claude": "<path>"   where Claude Code is, when it is not found by itself
//   "autoUpdate": false  do not replace these scripts when the dashboard has newer ones
// Log: ~/.touchsphere/watch.log

const fs = require('fs')
const os = require('os')
const path = require('path')
const net = require('net')
const cp = require('child_process')
const crypto = require('crypto')

// The list of every conversation on this computer is put together this often (TS_AGENTS_CONV_MS: tests).
const CONV_MS = Number(process.env.TS_AGENTS_CONV_MS) >= 500 ? Number(process.env.TS_AGENTS_CONV_MS) : 60_000
const CONV_RESEND_MS = 30 * 60_000     // …and sent again this often though nothing changed (the dashboard may have lost it)
const CONV_AGE_MS = 60 * 24 * 3_600_000 // a conversation untouched this long is not on the list
const CONV_MAX = 80
const HEAD_BYTES = 256 * 1024          // how much of a session file's start is read for its folder and first prompt
const SCAN_MS = 2000                   // known session files are read this often
const LIST_MS = 10_000                 // the projects folder is listed this often, for new ones
const TAIL_BYTES = 512 * 1024          // first sight of a file: replay this much of its end
const RECENT_MS = 6 * 3_600_000        // a file untouched this long is not an open session
const FORGET_MS = 24 * 3_600_000
const APP_SCAN_MS = 30_000             // the Claude app's session records are listed this often
const APP_REREAD_MS = 60_000           // …and one record is read at most this often
const NOTE_GAP_MS = 3000               // at most one AssistantText per session in this long
const WIN = process.platform === 'win32'
const ARGS = process.argv.slice(2)
const DRY = ARGS.includes('--dry-run')
const HOME = path.join(os.homedir(), '.touchsphere')
const STARTED = Date.now()

function config() {
  let file = {}
  try { file = JSON.parse(fs.readFileSync(path.join(HOME, 'agents.json'), 'utf8')) } catch { /* none */ }
  const env = process.env
  return {
    url: (env.TS_AGENTS_URL || file.url || '').replace(/\/+$/, ''),
    token: env.TS_AGENTS_TOKEN || file.token || '',
    machine: env.TS_AGENTS_MACHINE || file.machine || os.hostname(),
    promptChars: Number(file.promptChars) > 0 ? Math.min(Number(file.promptChars), 200) : 0,
    prompts: env.TS_AGENTS_PROMPTS ? env.TS_AGENTS_PROMPTS === '1' : file.prompts === true,
    run: env.TS_AGENTS_RUN ? env.TS_AGENTS_RUN === '1' : file.run === true,
    claude: env.TS_AGENTS_CLAUDE || (typeof file.claude === 'string' ? file.claude : ''),
    runMode: typeof file.runMode === 'string' && /^[A-Za-z]{1,30}$/.test(file.runMode) ? file.runMode : 'auto',
    autoUpdate: file.autoUpdate !== false,
    // "I'm stuck" in a game guide may ask for this computer's screen; false and it is never asked.
    screenshots: env.TS_AGENTS_SCREENSHOTS ? env.TS_AGENTS_SCREENSHOTS === '1' : file.screenshots !== false,
  }
}
const cfg = config()
const projectsDir = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects')

const rvOf = buf => crypto.createHash('sha256').update(buf).digest('hex').slice(0, 12)
const rvOfFile = file => { try { return rvOf(fs.readFileSync(file)) } catch { return '' } }
/** Which copy of this script is running: the dashboard compares it with the one it serves. */
const RV = rvOfFile(__filename)
let reportSeen = { key: '', rv: '' }
/** The installed hook reporter's version, read again only when the file changed. */
function reportRv() {
  const file = path.join(HOME, 'agents-report.cjs')
  try {
    const st = fs.statSync(file)
    const key = `${st.size}:${st.mtimeMs}`
    if (key !== reportSeen.key) reportSeen = { key, rv: rvOfFile(file) }
  } catch { reportSeen = { key: '', rv: '' } }
  return reportSeen.rv
}

const sleep = ms => new Promise(r => setTimeout(r, ms))
const str = (v, max) => (typeof v === 'string' && v ? v.slice(0, max) : undefined)
const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
const base = p => (typeof p === 'string' && p ? p.split(/[\\/]/).filter(Boolean).pop() : undefined)
const names = dir => { try { return fs.readdirSync(dir) } catch { return [] } }

// ── log ─────────────────────────────────────────────────────────────────────

const logFile = path.join(HOME, 'watch.log')
const QUIET = DRY || ARGS.includes('--status') || ARGS.includes('--find-claude')
function log(msg) {
  const line = `${new Date().toISOString()} ${msg}\n`
  if (QUIET) { if (DRY) process.stderr.write(line); return }
  try {
    if (fs.existsSync(logFile) && fs.statSync(logFile).size > 256 * 1024) fs.renameSync(logFile, logFile + '.1')
    fs.appendFileSync(logFile, line)
  } catch { /* nowhere to write */ }
}
const logged = new Set()
/** One line per kind of failure, however often it happens. */
function logOnce(kind, msg) { if (logged.has(kind)) return; logged.add(kind); log(msg) }

// ── one watcher per user: a local endpoint, which also answers `status` and `quit` ──
//
// A pid file is not proof of anything: it survives a reboot and its pid is then
// somebody else's, which used to stop the watcher from ever starting. A named
// pipe (Windows) or a unix socket exists only while its owner runs.

const pidFile = path.join(HOME, 'watch.pid')
function ipcPath() {
  if (process.env.TS_AGENTS_IPC) return process.env.TS_AGENTS_IPC       // tests
  if (WIN) {
    let user = ''
    try { user = os.userInfo().username } catch { user = process.env.USERNAME || '' }
    return '\\\\.\\pipe\\touchsphere-agents-' + (String(user).replace(/[^A-Za-z0-9_-]/g, '_') || 'user')
  }
  return path.join(HOME, 'watch.sock')
}

/** Send one command to the running watcher; its one-line answer, or null when nobody answers. */
function ask(cmd, ms) {
  return new Promise(resolve => {
    let text = '', done = false
    const c = net.connect(ipcPath())
    const finish = v => { if (done) return; done = true; clearTimeout(timer); try { c.destroy() } catch { /* gone */ } resolve(v) }
    const timer = setTimeout(() => finish(null), ms)
    c.setEncoding('utf8')
    c.on('connect', () => c.write(cmd + '\n'))
    c.on('data', d => { text += d; if (text.includes('\n')) finish(text.split('\n')[0]) })
    c.on('end', () => finish(text.trim() || null))
    c.on('error', () => finish(null))
  })
}

/** Does anybody answer on the endpoint? */
function served(sock) {
  return new Promise(resolve => {
    let done = false
    const c = net.connect(sock)
    const finish = v => { if (done) return; done = true; clearTimeout(timer); try { c.destroy() } catch { /* gone */ } resolve(v) }
    const timer = setTimeout(() => finish(true), 2000)      // connected but slow is still somebody
    c.on('connect', () => finish(true))
    c.on('error', () => finish(false))                      // ECONNREFUSED, ENOENT: nobody
  })
}

function listenOn(sock) {
  return new Promise(resolve => {
    const server = net.createServer(onClient)
    server.once('error', err => resolve({ err }))
    server.listen(sock, () => { server.removeAllListeners('error'); server.on('error', () => { /* a client's trouble */ }); resolve({ server }) })
  })
}

/** The endpoint's server when this watcher is the one, 'served' when another is, null when there can be none. */
async function takeEndpoint() {
  const sock = ipcPath()
  fs.mkdirSync(HOME, { recursive: true })
  let r = await listenOn(sock)
  if (r.server) return r.server
  if (await served(sock)) return 'served'
  if (r.err.code === 'EADDRINUSE') {
    // A socket file nobody answers on was left by a watcher that was killed.
    if (!WIN) { try { fs.unlinkSync(sock) } catch { /* already gone */ } }
    r = await listenOn(sock)
    if (r.server) return r.server
    if (r.err.code === 'EADDRINUSE') return 'served'        // another one took it in between
  }
  log(`no local endpoint at ${sock} (${r.err.code || r.err.message}); running without one, so --status and a clean restart will not work`)
  return null
}

let ipcServer = null
let closing = false

function onClient(c) {
  let buf = ''
  c.setEncoding('utf8')
  c.on('error', () => { /* it hung up */ })
  c.on('data', d => {
    buf += d
    const i = buf.indexOf('\n')
    if (i < 0) { if (buf.length > 200) c.destroy(); return }
    const cmd = buf.slice(0, i).trim()
    buf = ''
    if (cmd === 'status') statusLine().then(s => { try { c.end(s + '\n') } catch { /* it hung up */ } })
    else if (cmd === 'quit') {
      const go = () => shutdown('asked to quit')
      try { c.end('bye\n', go) } catch { go() }
      setTimeout(go, 300)
    } else { try { c.end('{"error":"unknown command"}\n') } catch { /* it hung up */ } }
  })
}

function shutdown(why) {
  if (closing) return
  closing = true
  if (running) stopJob(running, 'quit')                     // leaves its result on disk for the next watcher to send
  try { if (ipcServer) ipcServer.close() } catch { /* closing anyway */ }
  if (ipcServer && !WIN) { try { fs.unlinkSync(ipcPath()) } catch { /* already gone */ } }
  try { if (Number(fs.readFileSync(pidFile, 'utf8')) === process.pid) fs.unlinkSync(pidFile) } catch { /* not ours */ }
  log(`stopping (${why})`)
  process.exit(0)
}

// ── the dashboard ───────────────────────────────────────────────────────────

let dash = 'unknown'             // ok | refused | unreachable | unknown
let firstContactDone
const firstContact = new Promise(r => { firstContactDone = r })
function heard(state) { dash = state; firstContactDone() }

function post(pathname, body, ms) {
  return fetch(cfg.url + pathname, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-agents-token': cfg.token },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(ms),
  })
}

let clock = 0
const queue = []
let sending = false
let failing = false

function send(ev) {
  const body = { v: 1, rv: RV, platform: process.platform, machine: cfg.machine, ts: Math.max(Date.now(), ++clock), via: 'transcript', ...ev }
  clock = body.ts
  for (const k of Object.keys(body)) if (body[k] === undefined) delete body[k]
  if (DRY) { console.log(JSON.stringify(body)); return }
  queue.push(body)
  if (queue.length > 2000) queue.splice(0, queue.length - 2000)
  pump()
}

async function pump() {
  if (sending) return
  sending = true
  while (queue.length) {
    const body = queue[0]
    try {
      const r = await post('/api/agents/event', body, 5000)
      if (r.status === 401) { heard('refused'); logOnce('token', 'the dashboard refused the token; fix ~/.touchsphere/agents.json'); queue.length = 0; break }
      heard('ok')
      queue.shift()
      if (failing) { failing = false; log('dashboard reachable again') }
    } catch (err) {
      heard('unreachable')
      if (!failing) { failing = true; log(`dashboard unreachable (${err && err.cause ? err.cause.code || err.cause.message : err.message}); retrying`) }
      await sleep(10_000)
    }
  }
  sending = false
}

// ── reading a transcript ────────────────────────────────────────────────────

/** A few words on what a tool call is, never its content. Kept the same as agents-report.cjs's. */
function toolLabel(name, input) {
  if (name === 'ExitPlanMode') return 'a plan to approve'
  if (!input || typeof input !== 'object') return undefined
  switch (name) {
    case 'Bash': case 'PowerShell': case 'Agent': case 'Task': return str(input.description, 80)   // the model's own summary, not the command
    case 'Read': case 'Edit': case 'Write': case 'NotebookEdit': return base(input.file_path || input.notebook_path)
    case 'WebFetch': try { return new URL(input.url).hostname } catch { return undefined }
    // What Claude is asking the person: the words on the card, which the corner shows as what it waits on.
    case 'AskUserQuestion': return Array.isArray(input.questions) && input.questions[0] ? str(input.questions[0].question, 160) : undefined
    default:
      // A project thread's own name, and the question on a decision card: words
      // Claude wrote for the person, which the corner shows as the thread's title
      // and as what it is waiting on.
      if (/(^|__)rename_thread$/.test(name)) return str(input.title, 80)
      if (/(^|__)request_decision$/.test(name)) return str(input.question, 120)
      return undefined
  }
}

/** A user line that is something the person typed, not a tool result or a wrapper. */
function promptText(line) {
  if (line.isMeta || line.isCompactSummary || line.isVisibleInTranscriptOnly) return null
  const c = line.message && line.message.content
  let text = null
  if (typeof c === 'string') text = c
  else if (Array.isArray(c)) {
    if (c.some(b => b && b.type === 'tool_result')) return null
    const t = c.find(b => b && b.type === 'text')
    text = t ? t.text : null
  }
  if (typeof text !== 'string') return null
  if (/^\s*<(local-command|command-name|command-message|bash-|system-reminder)/.test(text)) return null
  return text
}

const files = new Map()      // path → { offset, rest, session, agentId, pending: Map, announced, real, held, tail }
const announced = new Set()  // session ids this watcher has told the dashboard about
const notes = new Map()      // session id → { at, held }: the AssistantText throttle

/** The text Claude closed a turn with, attached to the Stop that ends it, once. */
function withSaid(f, ev) {
  if (cfg.prompts && f.tail && !f.tail.said) {
    f.tail.said = true
    ev.said = f.tail.text.slice(0, 4000)
    if (f.tail.at) ev.said_at = f.tail.at
  }
  return ev
}

function events(f, line) {
  const out = []
  const sid = line.sessionId || f.session
  if (!sid) return out
  f.session = sid
  const agent = f.agentId || (line.isSidechain && line.agentId) || undefined
  const common = { session_id: sid, cwd: str(line.cwd, 300), agent_id: agent, entrypoint: str(line.entrypoint, 30) }
  if (line.cwd && !agent && typeof line.cwd === 'string') { folders.delete(line.cwd); folders.add(line.cwd) }

  if (line.type === 'summary' || line.type === 'custom-title' || line.type === 'ai-title') {
    const t = str(line.summary || line.customTitle || line.aiTitle || line.title, 120)
    if (t && !agent) out.push({ ...common, hook_event_name: 'TitleChanged', session_title: t })
    return out
  }
  if (line.type === 'system' && (line.subtype === 'turn_duration' || line.subtype === 'stop_hook_summary') && !agent) {
    out.push(withSaid(f, { ...common, hook_event_name: 'Stop' }))
    return out
  }

  if (line.type === 'assistant' && line.message) {
    const blocks = Array.isArray(line.message.content) ? line.message.content : []
    const tool = blocks.some(b => b && b.type === 'tool_use')
    if (!agent && cfg.prompts) {
      // Claude Code writes one message as one line or as a line per block, so
      // the words beside a tool call are on its line or on the line before it.
      const text = blocks.filter(b => b && b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n').trim()
      if (tool) {
        const beside = text || (f.tail && !f.tail.said ? f.tail.text : '')
        if (beside) out.push({ ...common, hook_event_name: 'AssistantText', note: beside.replace(/\s+/g, ' ').slice(0, 300) })
        f.tail = null
      } else if (text) {
        const at = Date.parse(line.timestamp)
        f.tail = { text, at: Number.isFinite(at) ? at : undefined, said: false }
      }
    }
    for (const b of blocks) {
      if (!b || b.type !== 'tool_use') continue
      const name = b.name === 'Task' ? 'Agent' : str(b.name, 80)
      f.pending.set(b.id, name)
      const ev = { ...common, hook_event_name: 'PreToolUse', tool_name: name, tool_use_id: str(b.id, 80), tool_label: toolLabel(b.name, b.input) }
      if (name === 'Agent' && b.input) { ev.subagent_type = str(b.input.subagent_type, 80) || 'general-purpose'; ev.run_in_background = b.input.run_in_background === true || undefined }
      out.push(ev)
    }
    if (!tool && (line.message.stop_reason === 'end_turn' || line.message.stop_reason === 'stop_sequence')) {
      out.push(agent ? { ...common, hook_event_name: 'SubagentStop' } : withSaid(f, { ...common, hook_event_name: 'Stop' }))
    }
    if (line.message.model && !agent) f.model = str(line.message.model, 60)
    return out
  }

  if (line.type === 'user' && line.message) {
    const c = line.message.content
    if (Array.isArray(c) && c.some(b => b && b.type === 'tool_result')) {
      for (const b of c) {
        if (!b || b.type !== 'tool_result') continue
        const name = f.pending.get(b.tool_use_id) || undefined
        f.pending.delete(b.tool_use_id)
        const text = typeof b.content === 'string' ? b.content : Array.isArray(b.content) ? b.content.map(x => (x && x.text) || '').join(' ') : ''
        const interrupt = /\[Request interrupted by user/.test(text)
        const ev = { ...common, hook_event_name: b.is_error ? 'PostToolUseFailure' : 'PostToolUse', tool_name: name, tool_use_id: str(b.tool_use_id, 80), is_interrupt: interrupt || undefined }
        const r = line.toolUseResult
        if (name === 'Agent' && r && typeof r === 'object' && !Array.isArray(r)) {
          ev.agent_result = { status: str(r.status, 30) || (r.agentId ? 'completed' : undefined), agentId: str(r.agentId, 80),
            totalDurationMs: Number.isFinite(r.totalDurationMs) ? r.totalDurationMs : undefined,
            totalToolUseCount: Number.isFinite(r.totalToolUseCount) ? r.totalToolUseCount : undefined }
        }
        out.push(ev)
      }
      return out
    }
    const text = promptText(line)
    if (text === null) return out
    if (!agent) f.tail = null
    if (/^\[Request interrupted by user/.test(text)) { if (!agent) out.push({ ...common, hook_event_name: 'Stop' }); return out }
    if (agent) { out.push({ ...common, hook_event_name: 'SubagentStart', agent_type: str(f.agentType, 80) }); return out }
    const ev = { ...common, hook_event_name: 'UserPromptSubmit' }
    if (cfg.promptChars) ev.prompt_preview = text.replace(/\s+/g, ' ').trim().slice(0, cfg.promptChars)
    if (cfg.prompts && text.trim()) {
      ev.prompt = text.trim().slice(0, 8000)
      const at = Date.parse(line.timestamp)
      if (Number.isFinite(at)) ev.prompt_at = at
    }
    out.push(ev)
    return out
  }
  return out
}

/**
 * First sight of a file: replay its tail locally and send only where it
 * stands now (started, mid-turn with these tools open, or finished and what
 * Claude said last), not the hundreds of events that got it there.
 */
function settle(f, evs) {
  if (!f.session) return
  const agent = f.agentId
  let working = false, title, cwd, entrypoint, note = null, last = null
  const open = new Map()
  for (const e of evs) {
    if (e.cwd) cwd = e.cwd
    if (e.entrypoint) entrypoint = e.entrypoint
    if (e.hook_event_name === 'TitleChanged') title = e.session_title
    if (e.hook_event_name === 'UserPromptSubmit' || e.hook_event_name === 'SubagentStart') { working = true; open.clear(); note = null; last = null }
    if (e.hook_event_name === 'AssistantText') note = e
    if (e.hook_event_name === 'PreToolUse') { working = true; open.set(e.tool_use_id, e) }
    if (e.hook_event_name === 'PostToolUse' || e.hook_event_name === 'PostToolUseFailure') { open.delete(e.tool_use_id); if (e.is_interrupt) working = false }
    if (e.hook_event_name === 'Stop' || e.hook_event_name === 'SubagentStop') {
      working = false; open.clear(); note = null
      if (e.said) last = { said: e.said, said_at: e.said_at }
    }
  }
  const common = { session_id: f.session, cwd, agent_id: agent, entrypoint }
  if (agent) {
    if (working) { send({ ...common, hook_event_name: 'SubagentStart', agent_type: f.agentType }); for (const e of open.values()) send(e) }
    return
  }
  announced.add(f.session)
  titlesDue = true
  send({ ...common, hook_event_name: 'SessionStart', source: 'resume', model: f.model, session_title: title })
  // The last few prompts, so a session already open shows what was asked of it.
  // Already-known ones are not stored twice (the server matches the text).
  for (const e of evs.filter(e => e.hook_event_name === 'UserPromptSubmit' && e.prompt).slice(-5)) send({ ...e, prompt_replay: true })
  if (working) {
    send({ ...common, hook_event_name: 'UserPromptSubmit' })
    if (note) { notes.set(f.session, { at: Date.now(), held: null }); send(note) }
    for (const e of open.values()) send(e)
  } else send({ ...common, hook_event_name: 'Stop', ...(last || {}) })
}

/** Send what a file's new lines amount to. Of several AssistantTexts, the last; and not more often than every few seconds. */
function dispatch(evs) {
  const lastNote = new Map()
  evs.forEach((e, i) => { if (e.hook_event_name === 'AssistantText') lastNote.set(e.session_id, i) })
  const now = Date.now()
  evs.forEach((e, i) => {
    const name = e.hook_event_name
    if (name === 'AssistantText') {
      if (lastNote.get(e.session_id) !== i) return
      const n = notes.get(e.session_id) || { at: 0, held: null }
      notes.set(e.session_id, n)
      if (now - n.at >= NOTE_GAP_MS) { n.at = now; n.held = null; send(e) } else n.held = e
      return
    }
    if ((name === 'Stop' || name === 'UserPromptSubmit') && !e.agent_id) { const n = notes.get(e.session_id); if (n) n.held = null }
    send(e)
  })
}

/** A note that arrived too soon after the one before goes out when its turn comes, unless the turn ended first. */
function flushNotes(now) {
  for (const [sid, n] of notes) {
    if (n.held && now - n.at >= NOTE_GAP_MS) { const e = n.held; n.held = null; n.at = now; send(e) }
    else if (!n.held && now - n.at > FORGET_MS) notes.delete(sid)
  }
}

function readNew(file, f, now) {
  let st
  try { st = fs.statSync(file) } catch { files.delete(file); return }
  if (now - st.mtimeMs > FORGET_MS) { files.delete(file); return }   // long closed: stop looking at it
  if (st.size < f.offset) { f.offset = 0; f.rest = '' }      // rewritten
  if (st.size === f.offset) return
  const fd = fs.openSync(file, 'r')
  try {
    const len = Math.min(st.size - f.offset, 8 * 1024 * 1024)
    const buf = Buffer.alloc(len)
    fs.readSync(fd, buf, 0, len, f.offset)
    f.offset += len
    const text = f.rest + buf.toString('utf8')
    const lines = text.split('\n')
    f.rest = lines.pop() || ''
    const evs = []
    for (const raw of lines) {
      if (f.skipFirst) { f.skipFirst = false; continue }
      if (!raw.trim()) continue
      let line
      try { line = JSON.parse(raw) } catch { continue }
      if (!line || typeof line !== 'object') continue
      if (line.type === 'user' || line.type === 'assistant') f.real = true
      for (const e of events(f, line)) evs.push(e)
    }
    if (f.announced) { dispatch(evs); return }
    // A file with no line from the person or from Claude yet is not a session
    // worth a row: wait for one before saying anything about it.
    f.held = f.held.concat(evs)
    if (!f.real) { if (f.held.length > 400) f.held = f.held.slice(-400); return }
    f.announced = true
    const all = f.held
    f.held = []
    settle(f, all)
  } finally { fs.closeSync(fd) }
}

function agentMeta(file) {
  // <session>/subagents/agent-<id>.jsonl, with an optional agent-<id>.meta.json beside it
  const m = /[\\/]([^\\/]+)[\\/]subagents[\\/]agent-([^\\/]+)\.jsonl$/.exec(file)
  if (!m) return null
  let type
  try { const meta = JSON.parse(fs.readFileSync(file.replace(/\.jsonl$/, '.meta.json'), 'utf8')); type = meta.agentType || meta.agent_type || meta.subagent_type } catch { /* none */ }
  return { session: m[1], agentId: m[2], agentType: type }
}

function listFiles() {
  const out = []
  let dirs = []
  try { dirs = fs.readdirSync(projectsDir, { withFileTypes: true }).filter(d => d.isDirectory()) } catch { return out }
  for (const d of dirs) {
    const dir = path.join(projectsDir, d.name)
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { continue }
    for (const e of entries) {
      if (e.isFile() && e.name.endsWith('.jsonl')) out.push(path.join(dir, e.name))
      else if (e.isDirectory()) {
        const sub = path.join(dir, e.name, 'subagents')
        try { for (const s of fs.readdirSync(sub)) if (s.endsWith('.jsonl')) out.push(path.join(sub, s)) } catch { /* no subagents */ }
      }
    }
  }
  return out
}

let listedAt = 0
let appAt = 0
let titlesDue = false
let allFiles = []            // every session file under the projects folder, as last listed
let convAt = 0

function scan() {
  const now = Date.now()
  // Walking the whole projects folder is the costly part, and a new session can
  // wait a few seconds to be noticed; the files already known are cheap to stat.
  if (now - listedAt >= LIST_MS) {
    listedAt = now
    allFiles = listFiles()
    for (const file of allFiles) {
      if (files.has(file)) continue
      let st
      try { st = fs.statSync(file) } catch { continue }
      if (now - st.mtimeMs > RECENT_MS) continue
      const meta = agentMeta(file)
      // A subagent's file is read after its session's, so the session row exists first.
      files.set(file, { offset: Math.max(0, st.size - TAIL_BYTES), rest: '', skipFirst: st.size > TAIL_BYTES, pending: new Map(), announced: false, real: false, held: [], tail: null,
        session: meta ? meta.session : path.basename(file, '.jsonl'), agentId: meta ? meta.agentId : undefined, agentType: meta ? meta.agentType : undefined })
    }
  }
  for (const [file, f] of files) {
    try { readNew(file, f, now) } catch (err) { logOnce('read:' + file, `could not read ${path.basename(file)}: ${err.message}`) }
  }
  flushNotes(now)
  try {
    if (now - appAt >= APP_SCAN_MS) { appAt = now; readAppTitles(now) }
    if (titlesDue) { titlesDue = false; sendAppTitles() }
  } catch (err) { logOnce('app', `could not read the Claude app's session titles: ${err.message}`) }
  if (now - convAt >= CONV_MS && (DRY || dash === 'ok')) {
    convAt = now
    sendConversations(now).catch(err => logOnce('conversations', `could not put together the list of conversations: ${err && err.message}`))
  }
}

// ── the Claude app's own session titles ─────────────────────────────────────
//
// The app keeps one record per Code-tab session, with the title its sidebar
// shows. A session file has no title of its own, so this is the only place the
// name the person sees can be read from.

let appDirsAt = 0
let appDirsList = []
/** Where the Claude app keeps its data on this computer: the folders that exist. */
function appDirs() {
  const now = Date.now()
  if (appDirsAt && now - appDirsAt < 300_000) return appDirsList
  appDirsAt = now
  const out = []
  const add = d => { try { if (d && fs.statSync(d).isDirectory() && !out.includes(d)) out.push(d) } catch { /* not there */ } }
  const each = (root, re, tail) => { for (const n of names(root)) if (re.test(n)) add(path.join(root, n, ...tail)) }
  for (const d of String(process.env.TS_AGENTS_APP_DIRS || '').split(path.delimiter)) add(d)       // tests
  if (WIN) {
    const local = process.env.LOCALAPPDATA, roaming = process.env.APPDATA
    if (local) each(path.join(local, 'Claude-Data'), /^claude_/i, [])                             // the Store install
    if (roaming) add(path.join(roaming, 'Claude'))
    if (local) each(path.join(local, 'Packages'), /^Claude_/i, ['LocalCache', 'Roaming', 'Claude'])
  } else if (process.platform === 'darwin') add(path.join(os.homedir(), 'Library', 'Application Support', 'Claude'))
  else add(path.join(os.homedir(), '.config', 'Claude'))
  appDirsList = out
  return out
}

const appRecords = new Map()   // record file → { mtime, readAt, sid, title }
const sentTitle = new Map()    // session id → the title last sent for it

function readAppTitles(now) {
  const seen = new Set()
  for (const dir of appDirs()) {
    const root = path.join(dir, 'claude-code-sessions')
    for (const a of names(root)) for (const b of names(path.join(root, a))) for (const n of names(path.join(root, a, b))) {
      if (!/^local_.+\.json$/i.test(n)) continue
      const file = path.join(root, a, b, n)
      let st
      try { st = fs.statSync(file) } catch { continue }
      // Every record the list of conversations wants, not only the ones in use today.
      if (now - st.mtimeMs > CONV_AGE_MS) continue
      seen.add(file)
      const known = appRecords.get(file)
      if (known && (known.mtime === st.mtimeMs || now - known.readAt < APP_REREAD_MS)) continue
      const rec = { ...(known || {}), mtime: st.mtimeMs, readAt: now }
      appRecords.set(file, rec)
      try {
        if (st.size > 32 * 1024 * 1024) throw new Error('it is larger than 32 MB')
        const j = JSON.parse(fs.readFileSync(file, 'utf8')) || {}
        rec.sid = str(j.cliSessionId, 80)
        rec.title = typeof j.title === 'string' ? j.title.trim().slice(0, 120) : ''
        rec.cwd = str(j.originCwd, 300) || str(j.cwd, 300)
        rec.createdAt = num(j.createdAt)
        rec.lastAt = num(j.lastActivityAt)
        rec.archived = j.isArchived === true
        rec.turns = num(j.completedTurns)
        // Started by a project thread or another device steering this computer, not by the person at it.
        const rc = j.remoteControlSpawn
        rec.helper = !!(rc && typeof rc === 'object' && rc.projectThreadChild) || /^Local session \(from a project\)/i.test(rec.title)
        // How its last turn ended, in the app's own words: finished, or waiting for the person.
        const sum = j.postTurnSummary && typeof j.postTurnSummary === 'object' ? j.postTurnSummary : null
        rec.status = sum ? str(sum.status_category, 30) : undefined
        rec.want = sum ? str(sum.needs_action, 300) : undefined
      } catch (err) {
        rec.mtime = -1                                       // half-written, most likely: read it again next time
        logOnce('app-record', `could not read a Claude app session record (${n}: ${err.message})`)
      }
    }
  }
  for (const file of appRecords.keys()) if (!seen.has(file)) appRecords.delete(file)
  titlesDue = true
}

function sendAppTitles() {
  for (const rec of appRecords.values()) {
    if (!rec.sid || !rec.title || /^Local session/i.test(rec.title)) continue      // the app's placeholder
    if (!announced.has(rec.sid)) continue                    // a title alone is not a session: wait for its file
    if (sentTitle.get(rec.sid) === rec.title) continue
    sentTitle.set(rec.sid, rec.title)
    send({ hook_event_name: 'TitleChanged', session_id: rec.sid, session_title: rec.title, title_from: 'app' })
  }
}

// ── every conversation on this computer ─────────────────────────────────────
//
// The dashboard's board knows a session while it runs. The person's list is
// longer: every conversation in the Claude app's sidebar, and the ones started
// in a terminal. This puts that list together, from the app's records and from
// Claude Code's own session files, and sends it when it changes, so the corner
// can show what is ON this computer and not only what is open on it right now.
// Names, folders and times; the first prompt only when "prompts" is on, and
// only for a conversation the app never named.

const heads = new Map()      // session file → { size, cwd, first, startedAt, done }

/** What the start of a session file says: its folder, when it began, the first thing typed. */
function headOf(file, st) {
  const known = heads.get(file)
  // The start of a file does not change: read it again only while it had nothing to say yet.
  if (known && (known.done || known.size === st.size)) return known
  const h = { size: st.size, cwd: undefined, first: undefined, startedAt: undefined, done: st.size >= HEAD_BYTES }
  let fd
  try {
    fd = fs.openSync(file, 'r')
    const buf = Buffer.alloc(Math.min(st.size, HEAD_BYTES))
    fs.readSync(fd, buf, 0, buf.length, 0)
    for (const raw of buf.toString('utf8').split('\n')) {
      if (!raw.trim()) continue
      let line
      try { line = JSON.parse(raw) } catch { continue }       // the last one may be cut
      if (!h.cwd && typeof line.cwd === 'string') h.cwd = line.cwd.slice(0, 300)
      if (!h.startedAt && typeof line.timestamp === 'string') { const t = Date.parse(line.timestamp); if (t > 0) h.startedAt = t }
      if (!h.first && line.type === 'user' && !line.isSidechain) { const t = promptText(line); if (t && t.trim()) h.first = t.trim().slice(0, 2000) }
      if (h.cwd && h.first) { h.done = true; break }
    }
  } catch { /* gone, or locked: next time */ } finally { if (fd !== undefined) try { fs.closeSync(fd) } catch { /* closed */ } }
  heads.set(file, h)
  return h
}

/** Every conversation on this computer used in the last two months, newest first. */
function conversations(now) {
  const rows = new Map()
  for (const rec of appRecords.values()) {
    if (!rec.sid || rec.mtime < 0) continue
    if (rec.archived) { rows.set(rec.sid, null); continue }   // put away in the app: not on its sidebar, not on this list
    rows.set(rec.sid, {
      id: rec.sid, app: true, title: rec.title && !/^Local session/i.test(rec.title) ? rec.title : undefined,
      cwd: rec.cwd, createdAt: rec.createdAt, lastAt: rec.lastAt || rec.mtime,
      helper: rec.helper || undefined, status: rec.status, want: rec.want, turns: rec.turns,
    })
  }
  for (const file of allFiles) {
    if (/[\\/]subagents[\\/]/.test(file)) continue
    const sid = path.basename(file, '.jsonl')
    if (rows.get(sid) === null) continue
    let st
    try { st = fs.statSync(file) } catch { continue }
    let row = rows.get(sid)
    if (!row) {
      if (now - st.mtimeMs > CONV_AGE_MS) continue
      row = { id: sid, lastAt: st.mtimeMs }
      rows.set(sid, row)
    }
    row.lastAt = Math.max(row.lastAt || 0, st.mtimeMs)
    if (!row.title || !row.cwd || !row.createdAt) {
      const h = headOf(file, st)
      if (!row.cwd) row.cwd = h.cwd
      if (!row.createdAt) row.createdAt = h.startedAt
      if (!row.title && cfg.prompts && h.first) row.first = h.first.slice(0, 600)
    }
  }
  if (heads.size > allFiles.length) { const have = new Set(allFiles); for (const file of heads.keys()) if (!have.has(file)) heads.delete(file) }
  const out = []
  for (const row of rows.values()) {
    if (!row || !row.lastAt || now - row.lastAt > CONV_AGE_MS) continue
    for (const k of Object.keys(row)) if (row[k] === undefined) delete row[k]
    out.push(row)
  }
  out.sort((a, b) => b.lastAt - a.lastAt)
  return out.slice(0, CONV_MAX)
}

let convSent = ''
let convSentAt = 0
let convSending = false

async function sendConversations(now) {
  if (convSending) return
  const rows = conversations(now)
  if (DRY) { console.log(JSON.stringify({ conversations: rows })); return }
  const sig = rvOf(JSON.stringify(rows))
  if (sig === convSent && now - convSentAt < CONV_RESEND_MS) return
  convSending = true
  try {
    const r = await post('/api/agents/conversations', { machine: cfg.machine, v: 2, rows }, 8000)
    // A dashboard that predates this list answers 404: ask it again in half an hour, not every minute.
    if (r.ok || r.status === 404) { convSent = sig; convSentAt = now }
    else logOnce('conversations-post', `the dashboard did not take the list of conversations (HTTP ${r.status})`)
  } catch { /* unreachable: the next round tries again */ } finally { convSending = false }
}

// ── where Claude Code is ────────────────────────────────────────────────────
//
// On many computers the only Claude Code is the one inside the Claude app, in a
// folder that changes with every app update, so a fixed list of places is not
// enough: this looks, proves what it found by asking it for its version, and
// tells the dashboard, so a computer that cannot run a chat says so before one
// is sent to it.

function childEnv(extra) {
  const env = { ...process.env }
  // Started from inside a Claude Code session (a terminal it opened), this
  // process carries that session's variables; a chat started here is its own.
  if (env.CLAUDECODE) {
    const keep = new Set(['CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_GIT_BASH_PATH'])
    for (const k of Object.keys(env)) {
      if (keep.has(k)) continue
      if (k.startsWith('CLAUDE_CODE_') || k === 'CLAUDECODE' || k === 'CLAUDE_PID' || k === 'CLAUDE_EFFORT') delete env[k]
    }
  }
  return Object.assign(env, extra)
}

/**
 * Start Claude Code. A .cmd can only be started through cmd.exe: its path is
 * then quoted (it may hold spaces) and every argument must be plain letters,
 * digits and a little punctuation, so nothing typed by anyone reaches a shell.
 * The prompt always goes in on stdin.
 */
function spawnClaude(bin, args, opts) {
  const o = { windowsHide: true, detached: !WIN, env: childEnv(opts && opts.env), cwd: opts && opts.cwd, stdio: (opts && opts.stdio) || ['ignore', 'pipe', 'pipe'] }
  if (WIN && /\.(cmd|bat)$/i.test(bin)) {
    const plain = args.map(a => {
      if (/^[A-Za-z0-9._:=\/\\-]+$/.test(a)) return a
      if (/^[A-Za-z0-9 .,_:=\/\\-]*$/.test(a) && !/\\$/.test(a)) return `"${a}"`
      throw new Error('an argument that cannot be passed through cmd.exe')
    })
    return cp.spawn(`"${bin}" ${plain.join(' ')}`, { ...o, shell: true })
  }
  return cp.spawn(bin, args, o)
}

/** Stop a process and everything it started. */
function killTree(child) {
  if (!child || !child.pid) return
  if (WIN) {
    try { cp.spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => { try { child.kill() } catch { /* gone */ } }) }
    catch { try { child.kill() } catch { /* gone */ } }
    return
  }
  const pid = child.pid
  // It was started as the leader of its own process group, so the group is the tree.
  try { process.kill(-pid, 'SIGTERM') } catch { try { child.kill('SIGTERM') } catch { /* gone */ } }
  setTimeout(() => { try { process.kill(-pid, 'SIGKILL') } catch { /* all gone */ } }, 5000).unref()
}

/** Run Claude Code for an answer of a line or two. */
function runQuick(bin, args, ms) {
  return new Promise(resolve => {
    let child, out = '', errText = '', done = false
    const finish = v => { if (done) return; done = true; clearTimeout(timer); resolve(v) }
    try { child = spawnClaude(bin, args) } catch (err) { resolve({ err }); return }
    const timer = setTimeout(() => { killTree(child); finish({ timeout: true, stdout: out, stderr: errText }) }, ms)
    child.on('error', err => finish({ err }))
    child.stdout.on('data', d => { if (out.length < 65536) out += d })
    child.stderr.on('data', d => { if (errText.length < 65536) errText += d })
    child.on('close', code => finish({ code, stdout: out, stderr: errText }))
  })
}

const versionIn = s => { const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(s)); return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0] }
const cmpVer = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
const isFile = p => { try { return fs.statSync(p).isFile() } catch { return false } }
const pathDirs = () => String(process.env.PATH || '').split(path.delimiter).map(d => d.replace(/^"|"$/g, '')).filter(Boolean)

/** The copies of Claude Code inside the Claude app's data folders, newest version first. */
function bundledClaudes() {
  const want = WIN ? 'claude.exe' : 'claude'
  const found = []
  for (const dir of appDirs()) {
    const root = path.join(dir, 'claude-code')              // …\claude-code\<version>\<build>\claude.exe
    const walk = (d, depth) => {
      let entries = []
      try { entries = fs.readdirSync(d, { withFileTypes: true }) } catch { return }
      for (const e of entries) {
        const p = path.join(d, e.name)
        let file = e.isFile(), folder = e.isDirectory()
        if (e.isSymbolicLink()) { try { const st = fs.statSync(p); file = st.isFile(); folder = st.isDirectory() } catch { continue } }
        if (file && (WIN ? e.name.toLowerCase() : e.name) === want) {
          let mtime = 0
          try { mtime = fs.statSync(p).mtimeMs } catch { /* keep 0 */ }
          found.push({ path: p, ver: versionIn(path.relative(root, p)), mtime })
        } else if (folder && depth < 3) walk(p, depth + 1)
      }
    }
    walk(root, 1)
  }
  return found.sort((a, b) => cmpVer(b.ver, a.ver) || b.mtime - a.mtime).map(f => f.path)
}

/** true / false from `claude auth status`, null when it does not say. */
async function askSignedIn(bin, version) {
  // Only a Claude Code known to have the command is asked: an older one could take the two words for a prompt.
  if (cmpVer(versionIn(version), [2, 1, 259]) < 0) return null
  const r = await runQuick(bin, ['auth', 'status'], 15000)
  const text = String(r.stdout || '')
  let j = null
  try { j = JSON.parse(text) } catch { const m = /\{[\s\S]*\}/.exec(text); if (m) { try { j = JSON.parse(m[0]) } catch { /* not JSON */ } } }
  return j && typeof j.loggedIn === 'boolean' ? j.loggedIn : null
}

const signInHelp = bin => `Claude Code is not signed in for background use on ${cfg.machine}. On that computer run: "${bin}" auth login`
let provenPath = ''            // a chat that worked proves the sign-in, whatever `auth status` says

async function locateClaude() {
  const home = os.homedir()
  const seen = new Set()
  const wrong = []             // files that were there and did not answer as Claude Code
  const check = async (p, where) => {
    if (!p || seen.has(p)) return null
    seen.add(p)
    if (!isFile(p)) return null
    const v = await runQuick(p, ['--version'], 15000)
    const m = /(\d+\.\d+\.\d+[^\s(]*)\s*\(Claude Code\)/.exec(String(v.stdout || ''))
    if (!m) { wrong.push(p); return null }
    const info = { found: true, path: p, version: m[1], where, signedIn: await askSignedIn(p, m[1]) }
    if (info.signedIn === false && provenPath === p) info.signedIn = true
    if (info.signedIn === false) info.error = signInHelp(p)
    return info
  }
  const first = async (list, where) => { for (const p of list) { const r = await check(p, where); if (r) return r } return null }
  const onPath = list => pathDirs()
    .filter(d => !(WIN && /[\\/]WindowsApps([\\/]|$)/i.test(d)))       // the Claude app's own alias lives there, and it is not Claude Code
    .flatMap(d => list.map(n => path.join(d, n)))
  const exe = WIN ? ['claude.exe', 'claude.cmd', 'claude'] : ['claude']

  // (a) the path somebody wrote down
  if (cfg.claude) {
    const named = path.isAbsolute(cfg.claude) ? [cfg.claude]
      : onPath(WIN && !path.extname(cfg.claude) ? [cfg.claude + '.exe', cfg.claude + '.cmd', cfg.claude] : [cfg.claude])
    const r = await first(named, 'config')
    if (r) return r
  }
  // (b) the PATH, (c) the places its installers use
  let r = await first(onPath(exe), 'path')
  if (r) return r
  r = await first(WIN
    ? [path.join(home, '.local', 'bin', 'claude.exe'), path.join(home, '.local', 'bin', 'claude.cmd'),
      path.join(home, '.claude', 'local', 'claude.exe'), path.join(home, '.claude', 'local', 'claude.cmd'),
      process.env.APPDATA ? path.join(process.env.APPDATA, 'npm', 'claude.cmd') : '']
    : [path.join(home, '.local', 'bin', 'claude'), path.join(home, '.claude', 'local', 'claude'), '/usr/local/bin/claude', '/opt/homebrew/bin/claude'], 'home')
  if (r) return r
  // (d) the copy inside the Claude app
  r = await first(bundledClaudes().slice(0, 4), 'desktop')
  if (r) return r
  // (e) Windows, last: a Claude Code that is running right now says where it lives
  if (WIN) {
    const out = await new Promise(resolve => {
      try {
        cp.execFile('powershell', ['-NoProfile', '-Command', 'Get-CimInstance Win32_Process -Filter "Name=\'claude.exe\'" | Select-Object -ExpandProperty ExecutablePath'],
          { timeout: 15000, windowsHide: true, encoding: 'utf8' }, (err, stdout) => resolve(String(stdout || '')))
      } catch { resolve('') }
    })
    // The Claude app's own Claude.exe (under WindowsApps) is the app, not Claude Code.
    r = await first([...new Set(out.split(/\r?\n/).map(s => s.trim()).filter(s => /claude-code/i.test(s)))], 'process')
    if (r) return r
  }
  const places = [cfg.claude ? `at "${cfg.claude}" (the "claude" path in ~/.touchsphere/agents.json)` : '', 'on the PATH', 'in ~/.local/bin and ~/.claude/local',
    WIN ? 'in %APPDATA%\\npm' : 'in /usr/local/bin and /opt/homebrew/bin', "in the Claude app's own folder", WIN ? 'among the programs now running' : ''].filter(Boolean)
  const error = `It was looked for ${places.slice(0, -1).join(', ')} and ${places[places.length - 1]}`
    + (wrong.length ? `; ${wrong.slice(0, 2).join(' and ')} did not answer --version as Claude Code` : '')
    + '. Install Claude Code or the Claude app there, or set "claude" in ~/.touchsphere/agents.json to its full path.'
  return { found: false, signedIn: null, error }
}

let claudeInfo = null
let claudeAt = 0
let claudeBusy = null
/** Where Claude Code is, remembered for ten minutes. Never rejects. */
function findClaude(force) {
  if (claudeBusy) return claudeBusy
  if (!force && claudeInfo && Date.now() - claudeAt < 600_000) return Promise.resolve(claudeInfo)
  claudeBusy = locateClaude()
    .catch(err => ({ found: false, signedIn: null, error: `Looking for Claude Code failed: ${err.message}.` }))
    .then(info => { claudeInfo = info; claudeAt = Date.now(); claudeBusy = null; return info })
  return claudeBusy
}
const claudeView = () => (claudeInfo
  ? { found: claudeInfo.found, version: claudeInfo.version, where: claudeInfo.where, path: claudeInfo.path, signedIn: claudeInfo.signedIn === undefined ? null : claudeInfo.signedIn, error: claudeInfo.error }
  : { found: false, signedIn: null, error: 'Not looked for yet.' })

async function statusLine() {
  // Just started, it may still be looking for Claude Code and saying hello: wait a little for both.
  await Promise.race([Promise.all([findClaude(), firstContact]), sleep(8000)])
  return JSON.stringify({
    pid: process.pid, rv: RV, machine: cfg.machine, url: cfg.url, run: cfg.run, prompts: cfg.prompts, autoUpdate: cfg.autoUpdate,
    dashboard: dash, claude: claudeView(), job: running ? running.id : null, startedAt: STARTED,
  })
}

// ── chats the dashboard sends to this computer ──────────────────────────────
//
// Every few seconds this asks the dashboard for work (which also tells it this
// computer is listening, what it runs and whether Claude Code is here). A chat
// runs as `claude -p` in the folder it names, in the configured permission mode
// with nobody to answer a prompt (anything that would ask is refused, not
// waited on), with its words on stdin so no shell ever sees them. One at a
// time. While it runs the dashboard hears which step it is on and the last
// thing Claude wrote; when it ends, the answer.

const POLL_MS = 5000
const IDLE_POLL_MS = 30_000             // with "run": false: only so the dashboard knows this computer
const JOB_TIMEOUT_MS = Number(process.env.TS_AGENTS_JOB_TIMEOUT_MS) || 90 * 60_000   // the env is for tests
const PROGRESS_GAP_MS = 1500
const NOT_SIGNED_IN = /not (signed|logged) in|authentication error|\/login|invalid api key/i
const VALUED = new Set(['--output-format', '--permission-mode', '--permission-prompts', '--name', '--session-id', '--resume'])
const resultsDir = path.join(HOME, 'results')
let running = null                      // { id, child, stop, progress }
const folders = new Set()

/** A chat's title as a session name: nothing a command line could trip over. */
const safeTitle = t => String(t || '').replace(/[^A-Za-z0-9 .,_-]/g, ' ').replace(/\s+/g, ' ').replace(/^[^A-Za-z0-9]+/, '').slice(0, 60).trim()

function jobArgs(job) {
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', cfg.runMode, '--permission-prompts', 'none']
  const name = safeTitle(job.title)
  if (name) args.push('--name', name)
  const id = v => (typeof v === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(v) ? v : '')
  if (id(job.resume)) args.push('--resume', id(job.resume))
  else if (id(job.sessionId)) args.push('--session-id', id(job.sessionId))
  return args
}

function dropOption(args, opt) {
  const i = args.indexOf(opt)
  if (i < 0) return null
  const out = args.slice()
  out.splice(i, VALUED.has(opt) ? 2 : 1)
  return out
}

// What the dashboard hears while a chat runs.

function touch(run, first) {
  const p = run.progress
  p.dirty = true
  if (first) p.started = true
  if (!p.started || p.timer || p.busy || p.closed) return    // nothing is said before Claude Code's own first line
  p.timer = setTimeout(() => { p.timer = null; postProgress(run) }, Math.max(0, PROGRESS_GAP_MS - (Date.now() - p.at)))
}

function postProgress(run) {
  const p = run.progress
  if (!p.dirty || p.busy) return p.busy || Promise.resolve()
  p.dirty = false
  p.at = Date.now()
  p.busy = (async () => {
    await null                                                // so `busy` is set before anything below can clear it
    try {
      const r = await post(`/api/agents/jobs/${encodeURIComponent(run.id)}/progress`, {
        machine: cfg.machine, session_id: p.session_id, mode: p.mode, model: p.model, claude_version: p.claude_version,
        title: p.title, step: p.step, steps: p.steps, text: p.text,
      }, 8000)
      if (r.status === 404) stopJob(run, 'gone')              // the chat was removed: nobody wants the answer
      else if (r.ok) { const j = await r.json().catch(() => null); if (j && j.cancel === true) stopJob(run, 'cancel') }
      else await r.text().catch(() => '')
    } catch { /* the dashboard is away: the next one says the same and more */ }
    p.busy = null
    if (p.dirty) touch(run)
  })()
  return p.busy
}

/** Once more, just before the answer, so the last step is not lost to the 1.5 s gap. */
async function lastProgress(run) {
  const p = run.progress
  p.closed = true
  clearTimeout(p.timer); p.timer = null
  if (p.busy) await p.busy
  if (p.dirty && p.started && !run.stop) await postProgress(run)
}

/** One line of Claude Code's stream-json output (the `result` line is handled by the caller). */
function onStreamLine(run, line) {
  const p = run.progress
  if (line.type === 'system') {
    if (line.subtype === 'init') {
      p.session_id = str(line.session_id, 80); p.model = str(line.model, 60)
      p.mode = str(line.permissionMode, 30); p.claude_version = str(line.claude_code_version, 30)
      touch(run, true)
    } else if (line.subtype === 'session_title_changed') { p.title = str(line.title, 120); touch(run) }
    return
  }
  if (line.type !== 'assistant' || !line.message || !Array.isArray(line.message.content)) return
  let changed = false
  for (const b of line.message.content) {
    if (!b) continue
    if (b.type === 'tool_use') {
      const name = str(b.name, 80) || 'tool'
      const label = toolLabel(b.name, b.input)
      p.steps++
      p.step = label ? `${name} · ${label}` : name
      changed = true
    } else if (b.type === 'text' && !line.parent_tool_use_id && typeof b.text === 'string' && b.text.trim()) {   // not a subagent's chatter
      p.text = b.text.trim().slice(0, 500)
      changed = true
    }
  }
  if (changed) touch(run)
}

function runOnce(bin, args, cwd, job, run) {
  return new Promise(resolve => {
    let child, cap = null, stderr = '', rest = '', sawStdout = false, result = null, done = false
    const finish = v => { if (done) return; done = true; clearTimeout(cap); run.child = null; run.abandon = null; resolve(v) }
    try { child = spawnClaude(bin, args, { cwd, env: { TS_AGENTS_JOB: String(job.id) }, stdio: ['pipe', 'pipe', 'pipe'] }) }
    catch (err) { resolve({ spawnError: err }); return }
    run.child = child
    run.abandon = () => finish({ code: null, stderr, sawStdout, result })
    cap = setTimeout(() => stopJob(run, 'cap'), JOB_TIMEOUT_MS)
    child.on('error', err => finish({ spawnError: err }))
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', d => {
      sawStdout = true
      rest += d
      let i
      while ((i = rest.indexOf('\n')) >= 0) {
        const raw = rest.slice(0, i)
        rest = rest.slice(i + 1)
        if (!raw.trim()) continue
        let line
        try { line = JSON.parse(raw) } catch { continue }
        if (!line || typeof line !== 'object') continue
        if (line.type === 'result') result = line
        else { try { onStreamLine(run, line) } catch { /* a line in a shape nobody expected */ } }
      }
      if (rest.length > 64 * 1024 * 1024) rest = ''          // not a line of Claude Code's
    })
    child.stderr.on('data', d => { stderr = (stderr + d).slice(-20000) })
    child.on('close', code => {
      if (rest.trim()) { try { const line = JSON.parse(rest); if (line && line.type === 'result') result = line } catch { /* cut short */ } }
      finish({ code, stderr, sawStdout, result })
    })
    child.stdin.on('error', () => { /* closed early */ })
    child.stdin.end(String(job.prompt || ''))
  })
}

function stoppedResult(run) {
  const base = { session_id: run.progress.session_id, claude_version: run.progress.claude_version }
  if (run.stop === 'cap') return { ok: false, error: `Stopped: it had run for ${Math.round(JOB_TIMEOUT_MS / 60_000)} minutes, the longest a chat sent from the dashboard may run.`, ...base }
  if (run.stop === 'quit') return { ok: false, error: `Stopped: the helper on ${cfg.machine} was restarted while it ran.`, ...base }
  return { ok: false, cancelled: true, error: 'Stopped.', ...base }
}

/** Stop the running chat: cancel (asked to), gone (the chat was removed), cap (too long), quit (this watcher is leaving). */
function stopJob(run, why) {
  if (!run || run.stop) return
  run.stop = why
  log(`job ${run.id}: stopping (${why})`)
  if (why === 'quit') saveResult(run.id, stoppedResult(run))
  if (run.child) killTree(run.child)
  // A process that will not die must not hold the queue for ever.
  setTimeout(() => { if (run.abandon) run.abandon() }, 15000).unref()
}

function buildResult(out, run, info) {
  const p = run.progress
  const r = out.result
  const stderrTail = String(out.stderr || '').trim().slice(-500)
  const exited = `Claude Code exited with code ${out.code}`
  const notSignedIn = text => {
    if (!NOT_SIGNED_IN.test(text)) return false
    provenPath = ''
    if (claudeInfo && claudeInfo.path === info.path) { claudeInfo.signedIn = false; claudeInfo.error = signInHelp(info.path) }
    return true
  }
  if (!r) {
    // It ended without its closing line: all there is to go on is what it wrote to stderr.
    return { ok: false, error: (notSignedIn(String(out.stderr || '')) ? signInHelp(info.path) : stderrTail || exited).slice(0, 600),
      session_id: p.session_id, claude_version: p.claude_version || info.version }
  }
  const text = typeof r.result === 'string' ? r.result : ''
  const ok = out.code === 0 && r.is_error !== true && r.subtype === 'success'
  const res = {
    ok, result: text ? text.slice(0, 20000) : undefined,
    session_id: str(r.session_id, 80) || p.session_id, cost_usd: num(r.total_cost_usd), turns: num(r.num_turns), duration_ms: num(r.duration_ms),
    denials: Array.isArray(r.permission_denials) ? r.permission_denials.length : undefined,
    claude_version: p.claude_version || info.version,
  }
  if (ok) {
    provenPath = info.path
    if (claudeInfo && claudeInfo.path === info.path && claudeInfo.signedIn === false) { claudeInfo.signedIn = true; delete claudeInfo.error }
  } else {
    const errors = Array.isArray(r.errors) ? r.errors.filter(e => typeof e === 'string' && e).join('; ') : ''
    res.error = (notSignedIn(text + '\n' + String(out.stderr || '')) ? signInHelp(info.path) : text || errors || stderrTail || exited).slice(0, 600)
  }
  return res
}

async function execJob(job, run) {
  const home = os.homedir()
  const cwd = job.cwd ? String(job.cwd).replace(/^~(?=$|[\\/])/, home) : home
  if (!fs.existsSync(cwd)) return { ok: false, error: `The folder ${job.cwd} does not exist on ${cfg.machine}.` }
  const notFound = info => ({ ok: false, error: `Claude Code was not found on ${cfg.machine}. ${info.error || ''}`.trim().slice(0, 600) })
  const fresh = Date.now() - claudeAt <= 60_000
  let info = await findClaude(!fresh)
  if (!info.found && fresh) info = await findClaude(true)      // installed a moment ago? a chat is worth one more look
  if (!info.found) return notFound(info)
  let args = jobArgs(job)
  let dropped = 0, respawned = false
  log(`job ${job.id}: running "${safeTitle(job.title)}" in ${cwd} with ${info.path}`)
  for (;;) {
    if (run.stop) return stoppedResult(run)
    const out = await runOnce(info.path, args, cwd, job, run)
    if (run.stop) return stoppedResult(run)
    if (out.spawnError) {
      // The file went away (the Claude app updated itself) or cannot be started: look again, once.
      const before = info.path
      info = await findClaude(true)
      if (!info.found) return notFound(info)
      if (respawned || info.path === before) return { ok: false, error: `Claude Code could not be started on ${cfg.machine}: ${out.spawnError.message}`.slice(0, 600) }
      respawned = true
      continue
    }
    if (out.code !== 0 && !out.sawStdout && dropped < 3) {
      // An older Claude Code that does not know one of the options: go without it.
      const m = /unknown option:? ['"`]?(--?[A-Za-z][\w-]*)/i.exec(String(out.stderr || ''))
      const fewer = m ? dropOption(args, m[1]) : null
      if (fewer) { dropped++; args = fewer; log(`job ${job.id}: this Claude Code does not know ${m[1]}; trying without it`); continue }
    }
    log(`job ${job.id}: finished (exit ${out.code})`)
    return buildResult(out, run, info)
  }
}

// The answer is written down before it is sent, so a dashboard that is away
// (or this computer going to sleep) does not lose it.

const resultFile = id => path.join(resultsDir, String(id).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) + '.json')
const delivering = new Set()

function saveResult(id, body) {
  try {
    fs.mkdirSync(resultsDir, { recursive: true })
    fs.writeFileSync(resultFile(id), JSON.stringify({ id, body: { machine: cfg.machine, ...body } }))
  } catch (err) { log(`job ${id}: could not keep its result on disk (${err.message})`) }
}

/** POST one kept result; true when the dashboard has taken it (or no longer knows the chat). */
async function sendResult(file) {
  if (delivering.has(file)) return false
  delivering.add(file)
  try {
    const kept = JSON.parse(fs.readFileSync(file, 'utf8'))
    const r = await post(`/api/agents/jobs/${encodeURIComponent(kept.id)}/result`, kept.body, 15000)
    await r.text().catch(() => '')
    if (r.ok || r.status === 404) { try { fs.unlinkSync(file) } catch { /* already gone */ } return true }
    log(`job ${kept.id}: the dashboard answered ${r.status} to its result; kept to send again`)
  } catch (err) {
    if (err instanceof SyntaxError) { try { fs.unlinkSync(file) } catch { /* already gone */ } }      // not a result of ours
    else log(`job result not sent (${err && err.cause ? err.cause.code || err.cause.message : err.message}); kept to send again`)
  } finally { delivering.delete(file) }
  return false
}

async function deliver(id, body) {
  saveResult(id, body)
  await sendResult(resultFile(id))
}

let flushing = false
async function flushResults() {
  if (flushing) return
  flushing = true
  try {
    for (const n of names(resultsDir)) {
      if (!n.endsWith('.json')) continue
      const file = path.join(resultsDir, n)
      try { if (Date.now() - fs.statSync(file).mtimeMs > 7 * 24 * 3_600_000) { fs.unlinkSync(file); continue } } catch { continue }
      await sendResult(file)
    }
  } finally { flushing = false }
}

function startJob(job) {
  const run = { id: String(job.id), child: null, stop: null, abandon: null,
    progress: { steps: 0, dirty: false, started: false, closed: false, at: 0, timer: null, busy: null } }
  running = run
  ;(async () => {
    let result
    try { result = await execJob(job, run) } catch (err) { result = { ok: false, error: `The helper on ${cfg.machine} failed: ${err.message}`.slice(0, 600) } }
    try { await lastProgress(run) } catch { /* the answer matters more */ }
    await deliver(run.id, result)
  })().catch(err => log(`job ${run.id}: ${err && err.message}`)).finally(() => { if (running === run) running = null })
}

// ── the screen, for "I'm stuck" ─────────────────────────────────────────────
//
// The dashboard's guide can ask where the player is in a game: the claim's
// answer then carries `shot: {id}`, and this grabs the monitor the focused
// window is on, shrinks it to a JPEG (1600 px on the long side) and posts it
// with the focused window's title and program, which is how the dashboard
// tells the game from a browser. Only when asked, never on a timer, and
// never with "screenshots": false in agents.json. Nothing is kept here.

const SHOT_PS1 = String.raw`param([string]$out)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type @"
using System; using System.Runtime.InteropServices; using System.Text;
public static class TsShot {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  public struct RECT { public int Left, Top, Right, Bottom; }
}
"@
[void][TsShot]::SetProcessDPIAware()
$h = [TsShot]::GetForegroundWindow()
$sb = New-Object System.Text.StringBuilder 512
[void][TsShot]::GetWindowText($h, $sb, 512)
$r = New-Object TsShot+RECT
[void][TsShot]::GetWindowRect($h, [ref]$r)
$procId = [uint32]0
[void][TsShot]::GetWindowThreadProcessId($h, [ref]$procId)
$app = ''
try { $app = (Get-Process -Id $procId).ProcessName } catch {}
$scr = [System.Windows.Forms.Screen]::FromHandle($h).Bounds
$full = ($r.Left -le $scr.Left -and $r.Top -le $scr.Top -and $r.Right -ge $scr.Right -and $r.Bottom -ge $scr.Bottom)
$bmp = New-Object System.Drawing.Bitmap $scr.Width, $scr.Height
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($scr.Left, $scr.Top, 0, 0, $bmp.Size)
$k = [Math]::Min(1.0, 1600.0 / [Math]::Max($scr.Width, $scr.Height))
$w = [int]($scr.Width * $k); $hh = [int]($scr.Height * $k)
$small = New-Object System.Drawing.Bitmap $w, $hh
$g2 = [System.Drawing.Graphics]::FromImage($small)
$g2.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$g2.DrawImage($bmp, 0, 0, $w, $hh)
$codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }
$ep = New-Object System.Drawing.Imaging.EncoderParameters 1
$ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter ([System.Drawing.Imaging.Encoder]::Quality), ([long]82)
$small.Save($out, $codec, $ep)
@{ title = $sb.ToString(); app = $app; fullscreen = [bool]$full } | ConvertTo-Json -Compress`

function runCapture(bin, args, ms) {
  return new Promise(resolve => {
    cp.execFile(bin, args, { timeout: ms, windowsHide: true, encoding: 'utf8', maxBuffer: 1024 * 1024 }, (err, stdout, stderr) =>
      resolve({ ok: !err, out: String(stdout || ''), err: err ? String(stderr || err.message || err).trim().split('\n').pop() : '' }))
  })
}

/** Takes the screen into `file`. Resolves to {title, app, fullscreen} or throws a sentence. */
async function captureScreen(file) {
  const tmp = path.join(os.tmpdir(), 'touchsphere-shot')
  fs.mkdirSync(tmp, { recursive: true })
  if (process.env.TS_AGENTS_SHOT_CMD) {                       // tests, and anyone with a better tool: a command that writes the file
    const r = await runCapture(process.execPath, [process.env.TS_AGENTS_SHOT_CMD, file], 20_000)
    if (!r.ok) throw new Error(r.err || 'the capture command failed')
    try { return JSON.parse(r.out.trim().split('\n').pop() || '{}') } catch { return {} }
  }
  if (WIN) {
    const ps1 = path.join(tmp, 'shot.ps1')
    fs.writeFileSync(ps1, SHOT_PS1)
    const r = await runCapture('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ps1, file], 30_000)
    if (!r.ok) throw new Error(/handle is invalid/i.test(r.err) ? 'the screen is locked or asleep' : r.err || 'PowerShell could not take the screen')
    try { return JSON.parse(r.out.trim().split('\n').pop() || '{}') } catch { return {} }
  }
  if (process.platform === 'darwin') {
    const r = await runCapture('screencapture', ['-x', '-t', 'jpg', file], 20_000)
    if (!r.ok) throw new Error(r.err || 'screencapture failed (Screen Recording permission for node?)')
    await runCapture('sips', ['-Z', '1600', file], 20_000)
    const a = await runCapture('osascript', ['-e', 'tell application "System Events" to get name of first application process whose frontmost is true'], 5000)
    return a.ok ? { app: a.out.trim(), title: a.out.trim() } : {}
  }
  const png = file.replace(/\.jpg$/, '.png')
  const tries = [['grim', ['-t', 'jpeg', file]], ['gnome-screenshot', ['-f', png]], ['scrot', ['-o', file]], ['import', ['-window', 'root', file]]]
  for (const [bin, args] of tries) {
    const r = await runCapture(bin, args, 20_000)
    if (r.ok && (fs.existsSync(file) || fs.existsSync(png))) {
      const t = await runCapture('xdotool', ['getactivewindow', 'getwindowname'], 3000)
      return { ...(t.ok ? { title: t.out.trim() } : {}), ...(fs.existsSync(png) && !fs.existsSync(file) ? { png } : {}) }
    }
  }
  throw new Error('no screenshot tool found (grim, gnome-screenshot, scrot or ImageMagick)')
}

let shooting = false
async function sendShot(id) {
  if (shooting) return
  shooting = true
  const file = path.join(os.tmpdir(), 'touchsphere-shot', `${id.replace(/[^\w-]/g, '')}.jpg`)
  const url = `${cfg.url}/api/agents/shots/${encodeURIComponent(id)}`
  const headers = { 'x-agents-token': cfg.token, 'x-machine': cfg.machine }
  try {
    const info = await captureScreen(file)
    const real = info && info.png ? info.png : file
    const bytes = fs.readFileSync(real)
    const enc = v => encodeURIComponent(String(v || '').slice(0, 200))
    await fetch(url, {
      method: 'POST',
      headers: { ...headers, 'content-type': real.endsWith('.png') ? 'image/png' : 'image/jpeg',
        'x-shot-title': enc(info && info.title), 'x-shot-app': enc(info && info.app),
        ...(info && typeof info.fullscreen === 'boolean' ? { 'x-shot-fullscreen': info.fullscreen ? '1' : '0' } : {}) },
      body: bytes, signal: AbortSignal.timeout(30_000),
    })
    log(`screen sent for "I'm stuck" (${Math.round(bytes.length / 1024)} KB, "${(info && info.title) || ''}")`)
  } catch (err) {
    const error = String(err && err.message || err).slice(0, 300)
    log(`screen not sent: ${error}`)
    await fetch(url, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ machine: cfg.machine, error }), signal: AbortSignal.timeout(10_000) }).catch(() => {})
  } finally {
    for (const f of [file, file.replace(/\.jpg$/, '.png')]) { try { fs.unlinkSync(f) } catch { /* not there */ } }
    shooting = false
  }
}

let claiming = false
let pausedUntil = 0

async function claim() {
  if (claiming || closing || Date.now() < pausedUntil) return
  claiming = true
  try {
    // The first time, wait for the look for Claude Code so the dashboard is not told "unknown".
    if (!claudeInfo) await Promise.race([findClaude(), sleep(20_000)])
    else findClaude()                                         // looks again in the background when what it knows is old
    const r = await post('/api/agents/jobs/claim', {
      machine: cfg.machine, v: 2, rv: RV, reportRv: reportRv(), platform: process.platform, node: process.version,
      caps: { prompts: cfg.prompts, run: cfg.run, autoUpdate: cfg.autoUpdate, runMode: cfg.runMode, screenshots: cfg.screenshots, claude: claudeInfo ? claudeView() : undefined },
      folders: [...folders].slice(-30),
      running: running ? running.id : undefined,
    }, 8000)
    if (r.status === 401) { heard('refused'); logOnce('token', 'the dashboard refused the token; fix ~/.touchsphere/agents.json'); return }
    heard('ok')
    if (!r.ok) return
    const a = await r.json().catch(() => null)
    if (!a || typeof a !== 'object') return
    if (a.cancel && running && String(a.cancel) === running.id) stopJob(running, 'cancel')
    if (a.shot && a.shot.id) sendShot(String(a.shot.id))
    if (a.job && a.job.id) {
      if (!cfg.run) deliver(a.job.id, { ok: false, error: `Starting chats from the dashboard is turned off on ${cfg.machine} ("run" in ~/.touchsphere/agents.json).` })
      else if (running) deliver(a.job.id, { ok: false, error: `${cfg.machine} was already busy with another chat.` })
      else startJob(a.job)
    } else if (a.latest) maybeUpdate(a.latest)
    flushResults()
  } catch { heard('unreachable') } finally { claiming = false }
}

// ── keeping these scripts current ───────────────────────────────────────────
//
// The dashboard says which versions it serves with every answer. When this
// watcher or the hook reporter is a different one, the installer is fetched
// from the dashboard and run with --update: it replaces the files and
// restarts the watcher. Never while a chat runs, and not twice for the same
// set of versions inside half an hour, so a bad update cannot loop.

const updateDir = path.join(HOME, 'update')

async function maybeUpdate(latest) {
  if (!latest || typeof latest !== 'object' || !cfg.autoUpdate || running || closing) return
  const differs = (name, mine) => typeof latest[name] === 'string' && latest[name] && latest[name] !== mine
  if (!differs('agents-watch.cjs', RV) && !differs('agents-report.cjs', reportRv())) return
  const key = ['install.cjs', 'agents-report.cjs', 'agents-watch.cjs'].map(n => latest[n] || '').join(' ')
  const triedFile = path.join(updateDir, 'tried.json')
  try { const t = JSON.parse(fs.readFileSync(triedFile, 'utf8')); if (t.key === key && Date.now() - t.at < 30 * 60_000) return } catch { /* not tried */ }
  pausedUntil = Date.now() + 30_000                            // take no chat while the installer is about to restart this
  try {
    fs.mkdirSync(updateDir, { recursive: true })
    fs.writeFileSync(triedFile, JSON.stringify({ key, at: Date.now() }))
    const r = await fetch(cfg.url + '/api/agents/install.cjs', { signal: AbortSignal.timeout(20_000) })
    if (!r.ok) throw new Error(`the dashboard answered ${r.status} for install.cjs`)
    const bytes = Buffer.from(await r.arrayBuffer())
    if (!latest['install.cjs'] || rvOf(bytes) !== latest['install.cjs']) {
      throw new Error(`the installer the dashboard served is ${rvOf(bytes)}, not the ${latest['install.cjs'] || '(none)'} it announced`)
    }
    if (running) throw new Error('a chat started meanwhile')
    const file = path.join(updateDir, 'install.cjs')
    fs.writeFileSync(file, bytes)
    // The installer's own account of each update, newest last; started over when it has grown.
    const logFile = path.join(updateDir, 'update.log')
    let keep = false
    try { keep = fs.statSync(logFile).size < 64 * 1024 } catch { /* the first one */ }
    const out = fs.openSync(logFile, keep ? 'a' : 'w')
    fs.writeSync(out, `${keep ? '\n' : ''}${new Date().toISOString()} update to watcher ${latest['agents-watch.cjs'] || '?'}, reporter ${latest['agents-report.cjs'] || '?'}\n`)
    const child = cp.spawn(process.execPath, [file, '--update'], { detached: true, stdio: ['ignore', out, out], windowsHide: true })
    child.on('error', err => log(`update: the installer did not start (${err.message})`))
    child.unref()
    fs.closeSync(out)
    log(`update: the dashboard serves other scripts (watcher ${RV} → ${latest['agents-watch.cjs'] || '?'}); running its installer, see ${path.join(updateDir, 'update.log')}`)
  } catch (err) {
    pausedUntil = 0
    log(`update: not done (${err.message}); trying again in 30 minutes`)
  }
}

// ── main ────────────────────────────────────────────────────────────────────

async function main() {
  if (ARGS.includes('--status')) {
    const s = await ask('status', 12_000)
    if (!s) { console.error('No watcher is running for this user.'); process.exit(1) }
    console.log(s)
    process.exit(0)
  }
  if (ARGS.includes('--find-claude')) { console.log(JSON.stringify(await findClaude(true), null, 2)); process.exit(0) }
  if (DRY) { scan(); process.exit(0) }
  if (!cfg.url) { log('no dashboard url in ~/.touchsphere/agents.json; exiting'); process.exit(0) }
  if (typeof fetch !== 'function') { log('this Node has no fetch (needs Node 18 or newer); exiting'); process.exit(0) }
  const endpoint = await takeEndpoint()
  if (endpoint === 'served') { log('a watcher is already running for this user; this one exits'); process.exit(0) }
  ipcServer = endpoint
  try { fs.writeFileSync(pidFile, String(process.pid)) } catch { /* older installers read it; nothing here does */ }
  log(`watching ${projectsDir} for ${cfg.machine} → ${cfg.url} (watcher ${RV}, pid ${process.pid}, ${cfg.run ? 'runs chats from the dashboard' : 'run is off'})`)
  process.on('uncaughtException', err => log(`error: ${err && err.stack || err}`))
  process.on('unhandledRejection', err => log(`error: ${err && err.stack || err}`))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
  process.on('SIGINT', () => shutdown('SIGINT'))
  send({ session_id: 'watcher', hook_event_name: 'Connected' })
  findClaude()
  flushResults()
  scan()
  setInterval(scan, SCAN_MS)
  claim()
  setInterval(claim, cfg.run || cfg.screenshots ? POLL_MS : IDLE_POLL_MS)
}

main().catch(err => { log(`error: ${err && err.stack || err}`); process.exit(1) })
