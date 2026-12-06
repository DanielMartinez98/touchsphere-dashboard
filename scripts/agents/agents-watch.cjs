#!/usr/bin/env node
'use strict'
// TouchSphere agents watcher. Runs in the background on a computer and reads
// the session files Claude Code writes as it works (~/.claude/projects/**.jsonl),
// so every session shows on the dashboard: ones opened before the hooks were
// installed, the Desktop app's, Remote Control's, the SDK's. A session that
// also reports through the hooks is left to them (the server ignores this
// watcher's events for it), because the hooks also know about permission
// prompts, which no file records.
//
// What leaves the computer is the same as the hook reporter's: tool names,
// Bash's own description, a file's base name, a URL's host. Never a prompt
// (unless promptChars is set), a command or file contents.
//
//   node agents-watch.cjs            run (one instance per user; a second exits)
//   node agents-watch.cjs --dry-run  print what would be sent, send nothing, exit after one scan
//
// Config: ~/.touchsphere/agents.json, as the hook reporter's. Log: ~/.touchsphere/watch.log

const fs = require('fs')
const os = require('os')
const path = require('path')

const SCAN_MS = 2000
const TAIL_BYTES = 512 * 1024          // first sight of a file: replay this much of its end
const RECENT_MS = 6 * 3_600_000        // a file untouched this long is not an open session
const FORGET_MS = 24 * 3_600_000
const DRY = process.argv.includes('--dry-run')
const HOME = path.join(os.homedir(), '.touchsphere')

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
    claude: env.TS_AGENTS_CLAUDE || file.claude || '',
    runMode: file.runMode || 'auto',
  }
}
const cfg = config()
const projectsDir = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects')

// ── log and single instance ─────────────────────────────────────────────────

const logFile = path.join(HOME, 'watch.log')
function log(msg) {
  const line = `${new Date().toISOString()} ${msg}\n`
  if (DRY) { process.stderr.write(line); return }
  try {
    if (fs.existsSync(logFile) && fs.statSync(logFile).size > 256 * 1024) fs.renameSync(logFile, logFile + '.1')
    fs.appendFileSync(logFile, line)
  } catch { /* nowhere to write */ }
}

function alive(pid) { try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' } }
function takeLock() {
  const lock = path.join(HOME, 'watch.pid')
  try {
    const old = Number(fs.readFileSync(lock, 'utf8'))
    if (old && old !== process.pid && alive(old)) return false
  } catch { /* no lock */ }
  fs.mkdirSync(HOME, { recursive: true })
  fs.writeFileSync(lock, String(process.pid))
  return true
}

// ── sending ─────────────────────────────────────────────────────────────────

let clock = 0
const queue = []
let sending = false
let failing = false

function send(ev) {
  const body = { v: 1, machine: cfg.machine, ts: Math.max(Date.now(), ++clock), via: 'transcript', ...ev }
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
      const r = await fetch(cfg.url + '/api/agents/event', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-agents-token': cfg.token },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(5000),
      })
      if (r.status === 401) { log('the dashboard refused the token; fix ~/.touchsphere/agents.json'); queue.length = 0; break }
      queue.shift()
      if (failing) { failing = false; log('dashboard reachable again') }
    } catch (err) {
      if (!failing) { failing = true; log(`dashboard unreachable (${err && err.cause ? err.cause.code || err.cause.message : err.message}); retrying`) }
      await new Promise(r => setTimeout(r, 10_000))
    }
  }
  sending = false
}

// ── reading a transcript ────────────────────────────────────────────────────

const str = (v, max) => (typeof v === 'string' && v ? v.slice(0, max) : undefined)
const base = p => (typeof p === 'string' && p ? p.split(/[\\/]/).filter(Boolean).pop() : undefined)
function toolLabel(name, input) {
  if (!input || typeof input !== 'object') return undefined
  switch (name) {
    case 'Bash': case 'PowerShell': case 'Agent': case 'Task': return str(input.description, 80)
    case 'Read': case 'Edit': case 'Write': case 'NotebookEdit': return base(input.file_path || input.notebook_path)
    case 'WebFetch': try { return new URL(input.url).hostname } catch { return undefined }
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

const files = new Map()      // path → { offset, rest, session, agentId, pending: Map, seenAt, announced }
const sessions = new Map()   // sessionId → { started, cwd }

function events(f, line, replay) {
  const out = []
  const sid = line.sessionId || f.session
  if (!sid) return out
  f.session = sid
  const agent = f.agentId || (line.isSidechain && line.agentId) || undefined
  const common = { session_id: sid, cwd: str(line.cwd, 300), agent_id: agent }
  if (line.cwd && !agent && typeof line.cwd === 'string') { folders.delete(line.cwd); folders.add(line.cwd) }

  if (line.type === 'summary' || line.type === 'custom-title' || line.type === 'ai-title') {
    const t = str(line.summary || line.customTitle || line.aiTitle || line.title, 120)
    if (t && !agent) out.push({ ...common, hook_event_name: 'TitleChanged', session_title: t })
    return out
  }
  if (line.type === 'system' && (line.subtype === 'turn_duration' || line.subtype === 'stop_hook_summary') && !agent) { out.push({ ...common, hook_event_name: 'Stop' }); return out }

  if (line.type === 'assistant' && line.message) {
    const blocks = Array.isArray(line.message.content) ? line.message.content : []
    let tool = false
    for (const b of blocks) {
      if (!b || b.type !== 'tool_use') continue
      tool = true
      const name = b.name === 'Task' ? 'Agent' : str(b.name, 80)
      f.pending.set(b.id, name)
      const ev = { ...common, hook_event_name: 'PreToolUse', tool_name: name, tool_use_id: str(b.id, 80), tool_label: toolLabel(b.name, b.input) }
      if (name === 'Agent' && b.input) { ev.subagent_type = str(b.input.subagent_type, 80) || 'general-purpose'; ev.run_in_background = b.input.run_in_background === true || undefined }
      out.push(ev)
    }
    if (!tool && (line.message.stop_reason === 'end_turn' || line.message.stop_reason === 'stop_sequence')) {
      out.push({ ...common, hook_event_name: agent ? 'SubagentStop' : 'Stop' })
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
 * stands now (started, mid-turn with these tools open, or finished), not the
 * hundreds of events that got it there.
 */
function settle(f, evs) {
  if (!f.session) return
  const agent = f.agentId
  let working = false, title, cwd
  const open = new Map()
  for (const e of evs) {
    if (e.cwd) cwd = e.cwd
    if (e.hook_event_name === 'TitleChanged') title = e.session_title
    if (e.hook_event_name === 'UserPromptSubmit' || e.hook_event_name === 'SubagentStart') { working = true; open.clear() }
    if (e.hook_event_name === 'PreToolUse') { working = true; open.set(e.tool_use_id, e) }
    if (e.hook_event_name === 'PostToolUse' || e.hook_event_name === 'PostToolUseFailure') { open.delete(e.tool_use_id); if (e.is_interrupt) working = false }
    if (e.hook_event_name === 'Stop' || e.hook_event_name === 'SubagentStop') { working = false; open.clear() }
  }
  const common = { session_id: f.session, cwd, agent_id: agent }
  if (agent) {
    if (working) { send({ ...common, hook_event_name: 'SubagentStart', agent_type: f.agentType }); for (const e of open.values()) send(e) }
    return
  }
  send({ ...common, hook_event_name: 'SessionStart', source: 'resume', model: f.model, session_title: title })
  // The last few prompts, so a session already open shows what was asked of it.
  // Already-known ones are not stored twice (the server matches the text).
  for (const e of evs.filter(e => e.hook_event_name === 'UserPromptSubmit' && e.prompt).slice(-5)) send({ ...e, prompt_replay: true })
  if (working) { send({ ...common, hook_event_name: 'UserPromptSubmit' }); for (const e of open.values()) send(e) }
  else send({ ...common, hook_event_name: 'Stop' })
}

function readNew(file, f) {
  let st
  try { st = fs.statSync(file) } catch { files.delete(file); return }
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
    const replay = !f.announced
    const evs = []
    for (const raw of lines) {
      if (f.skipFirst) { f.skipFirst = false; continue }
      if (!raw.trim()) continue
      let line
      try { line = JSON.parse(raw) } catch { continue }
      if (!line || typeof line !== 'object') continue
      for (const e of events(f, line, replay)) evs.push(e)
    }
    if (replay) { f.announced = true; settle(f, evs) }
    else for (const e of evs) send(e)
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

function scan() {
  const now = Date.now()
  for (const file of listFiles()) {
    let st
    try { st = fs.statSync(file) } catch { continue }
    let f = files.get(file)
    if (!f) {
      if (now - st.mtimeMs > RECENT_MS) continue
      const meta = agentMeta(file)
      f = { offset: Math.max(0, st.size - TAIL_BYTES), rest: '', skipFirst: st.size > TAIL_BYTES, pending: new Map(), announced: false,
        session: meta ? meta.session : path.basename(file, '.jsonl'), agentId: meta ? meta.agentId : undefined, agentType: meta ? meta.agentType : undefined }
      // A subagent's file is read after its session's, so the session row exists first.
      files.set(file, f)
    }
    f.seenAt = now
    try { readNew(file, f) } catch (err) { log(`could not read ${path.basename(file)}: ${err.message}`) }
  }
  for (const [file, f] of files) if (now - f.seenAt > FORGET_MS) files.delete(file)
}


// ── Claude jobs: prompts the dashboard sends to this computer ─────────────────
//
// Only with "run": true in ~/.touchsphere/agents.json (the installer writes it
// unless TS_AGENTS_NO_RUN=1). Every few seconds this asks the dashboard for
// work; a job runs as `claude -p` in the folder it names, in Auto mode with
// nobody to answer a prompt (anything Auto mode would ask about is refused,
// not waited on), with the prompt on stdin so no shell ever sees it. One job
// at a time. The session reports to the Claude corner through the hooks like
// any other; the answer goes back to the job.

const POLL_MS = 5000
const JOB_TIMEOUT_MS = 90 * 60_000
let running = null
const folders = new Set()

function claudeCandidates() {
  if (cfg.claude) return [cfg.claude]
  const home = os.homedir()
  const win = process.platform === 'win32'
  return [
    'claude',
    path.join(home, '.local', 'bin', win ? 'claude.exe' : 'claude'),
    path.join(home, '.claude', 'local', win ? 'claude.exe' : 'claude'),
    ...(win ? [path.join(process.env.APPDATA || '', 'npm', 'claude.cmd')] : ['/usr/local/bin/claude', '/opt/homebrew/bin/claude']),
  ]
}

function report(id, body) {
  return fetch(`${cfg.url}/api/agents/jobs/${id}/result`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-agents-token': cfg.token },
    body: JSON.stringify({ machine: cfg.machine, ...body }),
    signal: AbortSignal.timeout(15000),
  }).catch(err => log(`could not report job ${id}: ${err.message}`))
}

function spawnClaude(bin, args, cwd) {
  const cp = require('child_process')
  // A .cmd needs a shell on Windows. The arguments are fixed and the prompt is
  // on stdin, so nothing from the job reaches that shell.
  return cp.spawn(bin, args, { cwd, windowsHide: true, shell: process.platform === 'win32' && /\.cmd$/i.test(bin), env: { ...process.env, TS_AGENTS_JOB: '1' } })
}

async function runJob(job) {
  const home = os.homedir()
  let cwd = job.cwd ? job.cwd.replace(/^~(?=$|[\\/])/, home) : home
  if (!fs.existsSync(cwd)) { await report(job.id, { ok: false, error: `The folder ${job.cwd} does not exist on ${cfg.machine}.` }); return }
  const baseArgs = ['-p', '--output-format', 'json', '--permission-mode', cfg.runMode]
  const tries = []
  for (const bin of claudeCandidates()) { tries.push([bin, [...baseArgs, '--permission-prompts', 'none']]); tries.push([bin, baseArgs]) }
  log(`job ${job.id}: running "${job.title}" in ${cwd}`)
  for (const [bin, args] of tries) {
    const out = await new Promise(resolve => {
      let child
      try { child = spawnClaude(bin, args, cwd) } catch (err) { resolve({ missing: true, err }); return }
      let stdout = '', stderr = ''
      const timer = setTimeout(() => { try { child.kill('SIGINT') } catch { /* gone */ } }, JOB_TIMEOUT_MS)
      child.on('error', err => { clearTimeout(timer); resolve({ missing: err.code === 'ENOENT', err }) })
      child.stdout.on('data', d => { if (stdout.length < 4e6) stdout += d })
      child.stderr.on('data', d => { if (stderr.length < 1e5) stderr += d })
      child.on('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr }) })
      child.stdin.on('error', () => { /* closed early */ })
      child.stdin.end(job.prompt)
    })
    if (out.missing) continue
    if (out.code !== 0 && /unknown option.*permission-prompts/i.test(out.stderr)) continue   // an older Claude Code
    let json = null
    try { json = JSON.parse(out.stdout.trim().split('\n').pop() || '') } catch { /* not json */ }
    if (json && typeof json === 'object') {
      const ok = out.code === 0 && json.is_error !== true
      await report(job.id, {
        ok, result: typeof json.result === 'string' ? json.result : '',
        error: ok ? undefined : (typeof json.result === 'string' && json.result) || out.stderr.trim().slice(-500) || `claude exited ${out.code}`,
        session_id: json.session_id, cost_usd: json.total_cost_usd,
      })
    } else {
      await report(job.id, { ok: false, error: (out.stderr.trim() || out.stdout.trim() || `claude exited ${out.code}`).slice(-600) })
    }
    log(`job ${job.id}: finished (exit ${out.code})`)
    return
  }
  await report(job.id, { ok: false, error: `Claude Code was not found on ${cfg.machine}. Set "claude" in ~/.touchsphere/agents.json to its full path.` })
}

async function pollJobs() {
  if (running) return
  try {
    const r = await fetch(`${cfg.url}/api/agents/jobs/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-agents-token': cfg.token },
      body: JSON.stringify({ machine: cfg.machine, folders: [...folders].slice(-30) }),
      signal: AbortSignal.timeout(8000),
    })
    if (!r.ok) return
    const { job } = await r.json()
    if (!job) return
    running = job.id
    try { await runJob(job) } catch (err) { await report(job.id, { ok: false, error: `the watcher failed: ${err.message}` }) }
    finally { running = null }
  } catch { /* the dashboard is away; the next poll tries again */ }
}

// ── main ────────────────────────────────────────────────────────────────────

if (!cfg.url && !DRY) { log('no dashboard url in ~/.touchsphere/agents.json; exiting'); process.exit(0) }
if (typeof fetch !== 'function' && !DRY) { log('this Node has no fetch (needs Node 18 or newer); exiting'); process.exit(0) }
if (DRY) { scan(); process.exit(0) }
if (!takeLock()) process.exit(0)
log(`watching ${projectsDir} for ${cfg.machine} → ${cfg.url}`)
process.on('uncaughtException', err => log(`error: ${err && err.stack || err}`))
send({ session_id: 'install', hook_event_name: 'Connected' })
scan()
setInterval(scan, SCAN_MS)
if (cfg.run) { log('running Claude jobs from the dashboard (run: true)'); pollJobs(); setInterval(pollJobs, POLL_MS) }
