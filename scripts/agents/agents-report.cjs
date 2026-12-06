#!/usr/bin/env node
'use strict'
// TouchSphere agents reporter. A Claude Code hook: reads the hook's JSON on
// stdin, keeps a few fields, POSTs them to the dashboard, exits 0. Always 0:
// a status light must never block, slow or fail a tool call.
//
// Config: ~/.touchsphere/agents.json  { "url": "...", "token": "...", "machine": "...", "prompts": true }
// or env TS_AGENTS_URL / TS_AGENTS_TOKEN / TS_AGENTS_MACHINE / TS_AGENTS_PROMPTS=1|0 (env wins).
// "prompts": true sends each prompt typed into a session (up to 8,000 characters),
// so the Claude corner can show what was asked; without it no prompt leaves the computer.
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

const str = (v, max) => (typeof v === 'string' && v ? v.slice(0, max) : undefined)
const base = p => (typeof p === 'string' && p ? p.split(/[\\/]/).filter(Boolean).pop() : undefined)

/** A few words on what a tool call is, never its content. */
function toolLabel(name, input) {
  if (!input || typeof input !== 'object') return undefined
  switch (name) {
    case 'Bash': case 'PowerShell': return str(input.description, 80)       // the model's own summary, not the command
    case 'Read': case 'Edit': case 'Write': case 'NotebookEdit': return base(input.file_path || input.notebook_path)
    case 'Agent': return str(input.description, 80)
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

function trim(h, cfg) {
  const ev = h.hook_event_name
  const out = {
    v: 1,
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
  }
  switch (ev) {
    case 'SessionStart':
      out.source = str(h.source, 20); out.model = str(h.model, 60); break
    case 'UserPromptSubmit':
      if (cfg.promptChars && typeof h.prompt === 'string') out.prompt_preview = h.prompt.replace(/\s+/g, ' ').trim().slice(0, cfg.promptChars)
      if (cfg.prompts && typeof h.prompt === 'string' && h.prompt.trim()) out.prompt = h.prompt.trim().slice(0, 8000)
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
      break
    }
    case 'Notification':
      out.notification_type = str(h.notification_type, 40); out.message = str(h.message, 160); break
    case 'SubagentStop': case 'Stop':
      out.stop_hook_active = h.stop_hook_active === true || undefined
      if (Array.isArray(h.background_tasks)) {
        out.background_tasks = h.background_tasks.slice(0, 20).map(t => ({ type: str(t && t.type, 30), status: str(t && t.status, 30), agent_type: str(t && t.agent_type, 80) }))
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
