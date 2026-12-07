#!/usr/bin/env node
'use strict'
// TouchSphere agents reporter. A Claude Code hook: reads the hook's JSON on
// stdin, keeps a few fields, POSTs them to the dashboard, exits 0. Always 0:
// a status light must never block, slow or fail a tool call.
//
// What leaves the computer, on every event: the session's id, folder, permission
// mode and title, which hook fired, how the session was started (CLAUDE_CODE_ENTRYPOINT),
// the dashboard job it was started for (TS_AGENTS_JOB), this script's version
// (rv: the first 12 hex of its own sha256) and the platform. For a tool call: the
// tool's name and a few words on what it is (Bash's own description, a file's
// base name, a URL's host, the question Claude is asking the person). For a
// notification: its type, title and message. For a project thread in the cloud:
// the thread's id, and whether it resolved itself. Never a command, a file's
// contents or a tool's result.
//
// Only with "prompts": true does text leave it: each prompt typed into a session
// (up to 8,000 characters) and Claude's final message of a turn (up to 4,000), so
// the Claude corner can show what was asked and what came back.
//
// Config: ~/.touchsphere/agents.json  { "url": "...", "token": "...", "machine": "...", "prompts": true }
// or env TS_AGENTS_URL / TS_AGENTS_TOKEN / TS_AGENTS_MACHINE / TS_AGENTS_PROMPTS=1|0 (env wins).
// Debug: TS_AGENTS_DUMP=<dir> also writes each raw hook input there (local only).

const fs = require('fs')
const os = require('os')
const path = require('path')

const HTTP_TIMEOUT_MS = 1200      // under SessionEnd's 1.5 s budget
const HARD_EXIT_MS    = 1400      // whatever happens, be gone by then
const MAX_STDIN       = 16 * 1024 * 1024

const bye = () => process.exit(0)
process.on('uncaughtException', bye)
process.on('unhandledRejection', bye)
setTimeout(bye, HARD_EXIT_MS)

/** Which copy of this script is installed: the dashboard compares it with the one it serves. */
function ownRv() {
  try { return require('crypto').createHash('sha256').update(fs.readFileSync(__filename)).digest('hex').slice(0, 12) } catch { return undefined }
}

function config() {
  let file = {}
  try { file = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.touchsphere', 'agents.json'), 'utf8')) } catch { /* none */ }
  const env = process.env
  return {
    url:         (env.TS_AGENTS_URL || file.url || '').replace(/\/+$/, ''),
    token:       env.TS_AGENTS_TOKEN || file.token || '',
    machine:     env.TS_AGENTS_MACHINE || file.machine || (env.CLAUDE_CODE_REMOTE === 'true' ? 'cloud' : os.hostname()),
    promptChars: Number(file.promptChars) > 0 ? Math.min(Number(file.promptChars), 200) : 0,
    prompts:     env.TS_AGENTS_PROMPTS ? env.TS_AGENTS_PROMPTS === '1' : file.prompts === true,
  }
}

/** This session runs in Claude's cloud (claude.ai/code, a project thread), not on a computer. */
const CLOUD = process.env.CLAUDE_CODE_REMOTE === 'true'

const str = (v, max) => (typeof v === 'string' && v ? v.slice(0, max) : undefined)
const base = p => (typeof p === 'string' && p ? p.split(/[\\/]/).filter(Boolean).pop() : undefined)

/** A few words on what a tool call is, never its content. Kept the same as agents-watch.cjs's. */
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

function trim(h, cfg) {
  const ev = h.hook_event_name
  const out = {
    v: 1,
    rv: ownRv(),
    platform: process.platform,
    machine: cfg.machine,
    ts: Date.now(),
    hook_event_name: ev,
    session_id: h.session_id,
    cwd: str(h.cwd, 300),
    permission_mode: str(h.permission_mode, 30),
    agent_id: str(h.agent_id, 80),
    agent_type: typeof h.agent_type === 'string' ? h.agent_type.slice(0, 80) : undefined,
    session_title: str(h.session_title, 120),
    remote: process.env.CLAUDE_CODE_REMOTE === 'true' || undefined,
    entrypoint: str(process.env.CLAUDE_CODE_ENTRYPOINT, 30),   // cli, claude-desktop, sdk-cli, claude-vscode…
    job: str(process.env.TS_AGENTS_JOB, 80),                   // set by agents-watch.cjs on a chat the dashboard sent
  }
  switch (ev) {
    case 'SessionStart':
      out.source = str(h.source, 20); out.model = str(h.model, 60); break
    case 'UserPromptSubmit':
      if (cfg.promptChars && typeof h.prompt === 'string') out.prompt_preview = h.prompt.replace(/\s+/g, ' ').trim().slice(0, cfg.promptChars)
      if (cfg.prompts && typeof h.prompt === 'string' && h.prompt.trim()) out.prompt = h.prompt.trim().slice(0, 8000)
      // A project thread's turn starts with a wake that names the thread: its id
      // (never the wake's text) lets the dashboard list this session as that thread.
      // Only in the cloud: a session on a computer that a thread handed work to
      // (Remote Control) is given the same wake, and it is not the thread.
      if (CLOUD && typeof h.prompt === 'string') { const t = /<thread\s+ts="(cmsg_[A-Za-z0-9]{8,80})"/.exec(h.prompt.slice(0, 20000)); if (t) out.thread = t[1] }
      break
    case 'PreToolUse': case 'PostToolUse': case 'PostToolUseFailure': case 'PermissionRequest': case 'PermissionDenied': {
      out.tool_name = str(h.tool_name, 80)
      out.tool_use_id = str(h.tool_use_id, 80)
      out.tool_label = toolLabel(h.tool_name, h.tool_input)
      if (h.tool_name === 'Agent' && h.tool_input) {
        out.subagent_type = str(h.tool_input.subagent_type, 80)
        out.run_in_background = h.tool_input.run_in_background === true || undefined
      }
      const r = h.tool_response
      if (ev === 'PostToolUse' && h.tool_name === 'Agent' && r && typeof r === 'object') {
        out.agent_result = {
          status: str(r.status, 30), agentId: str(r.agentId, 80),
          totalDurationMs: Number.isFinite(r.totalDurationMs) ? r.totalDurationMs : undefined,
          totalToolUseCount: Number.isFinite(r.totalToolUseCount) ? r.totalToolUseCount : undefined,
        }
      }
      if (ev === 'PostToolUseFailure') out.is_interrupt = h.is_interrupt === true || undefined
      // A project thread resolving (or reopening) itself: which way, so its row leaves the list of open threads.
      if (CLOUD && /(^|__)set_thread_resolved$/.test(h.tool_name || '') && h.tool_input && typeof h.tool_input.resolved === 'boolean') out.thread_resolved = h.tool_input.resolved
      break
    }
    case 'Notification':
      out.notification_type = str(h.notification_type, 40); out.title = str(h.title, 80); out.message = str(h.message, 160); break
    case 'SubagentStop': case 'Stop':
      out.stop_hook_active = h.stop_hook_active === true || undefined
      if (Array.isArray(h.background_tasks)) {
        out.background_tasks = h.background_tasks.slice(0, 20).map(t => ({ type: str(t && t.type, 30), status: str(t && t.status, 30), agent_type: str(t && t.agent_type, 80) }))
      }
      // Claude's final message of the turn: text, so only from a computer that sends prompts.
      if (ev === 'Stop' && cfg.prompts && typeof h.last_assistant_message === 'string' && h.last_assistant_message.trim()) {
        out.said = h.last_assistant_message.trim().slice(0, 4000)
      }
      break
    case 'StopFailure': out.error = str(h.error, 40); break
    case 'SessionEnd':  out.reason = str(h.reason, 40); break
    default: break    // SubagentStart and anything newer: the common fields are enough
  }
  return out
}

function post(cfg, body) {
  const data = JSON.stringify(body)
  const target = cfg.url + '/api/agents/event'
  // A cloud session reaches the outside only through its agent proxy, which
  // Node's http does not use: hand the request to curl there.
  if (process.env.CLAUDE_CODE_REMOTE === 'true' || process.env.TS_AGENTS_VIA === 'curl') {
    const args = ['-sS', '-m', '1.2', '-o', os.devNull, '-X', 'POST', '-H', 'content-type: application/json', '--data-binary', '@-', target]
    if (cfg.token) args.splice(-1, 0, '-H', 'x-agents-token: ' + cfg.token)
    const c = require('child_process').spawn('curl', args, { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true })
    c.on('error', bye); c.on('exit', bye)
    c.stdin.on('error', bye); c.stdin.end(data)
    return
  }
  const u = new URL(target)
  const lib = u.protocol === 'http:' ? require('http') : require('https')
  const headers = { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) }
  if (cfg.token) headers['x-agents-token'] = cfg.token
  const req = lib.request(u, { method: 'POST', headers, timeout: HTTP_TIMEOUT_MS }, res => { res.resume(); res.on('end', bye); res.on('error', bye) })
  req.on('timeout', () => { req.destroy(); bye() })
  req.on('error', bye)
  req.end(data)
}

const cfg = config()
if (!cfg.url) bye()

const chunks = []
let size = 0
process.stdin.on('data', c => { size += c.length; if (size > MAX_STDIN) bye(); chunks.push(c) })
process.stdin.on('error', bye)
process.stdin.on('end', () => {
  let hook
  const raw = Buffer.concat(chunks).toString('utf8')
  try { hook = JSON.parse(raw) } catch { return bye() }
  if (!hook || typeof hook.session_id !== 'string' || typeof hook.hook_event_name !== 'string') return bye()
  const dump = process.env.TS_AGENTS_DUMP
  if (dump) { try { fs.mkdirSync(dump, { recursive: true }); fs.appendFileSync(path.join(dump, hook.session_id + '.jsonl'), raw.trim() + '\n') } catch { /* debug only */ } }
  post(cfg, trim(hook, cfg))
})
