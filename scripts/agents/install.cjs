#!/usr/bin/env node
'use strict'
// Install the TouchSphere agents reporter for this user, on Windows or Linux.
//
//   node install.cjs https://lokloserver.taileefe4.ts.net <AGENTS_TOKEN> [machine name]
//
// Copies agents-report.cjs to ~/.touchsphere/, writes ~/.touchsphere/agents.json
// and MERGES the hooks into ~/.claude/settings.json (a backup is kept beside it).
// Safe to run again: its own earlier entries are replaced, nobody else's are touched.

const fs = require('fs'), os = require('os'), path = require('path')
const [url, token, machine] = process.argv.slice(2)
if (!url) { console.error('usage: node install.cjs <dashboard url> [token] [machine name]'); process.exit(64) }

const dir = path.join(os.homedir(), '.touchsphere')
const script = path.join(dir, 'agents-report.cjs')
fs.mkdirSync(dir, { recursive: true })
fs.copyFileSync(path.join(__dirname, 'agents-report.cjs'), script)
fs.writeFileSync(path.join(dir, 'agents.json'),
  JSON.stringify({ url, token: token || '', machine: machine || os.hostname(), promptChars: 0 }, null, 2), { mode: 0o600 })

const settingsPath = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'settings.json')
let settings = {}
if (fs.existsSync(settingsPath)) {
  const raw = fs.readFileSync(settingsPath, 'utf8')
  try { settings = JSON.parse(raw) } catch { console.error(`${settingsPath} is not valid JSON; fix it and run this again.`); process.exit(65) }
  fs.writeFileSync(settingsPath + '.before-touchsphere', raw)
}
fs.mkdirSync(path.dirname(settingsPath), { recursive: true })

// Exec form (command + args): no shell on any platform, so no Git Bash /
// PowerShell difference and nothing to quote. process.execPath is this node.
const hook = (extra) => ({ type: 'command', command: process.execPath, args: [script], onFailure: 'continue', ...extra })
const ASYNC = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PermissionRequest', 'PermissionDenied', 'PostToolUse',
  'PostToolUseFailure', 'Notification', 'SubagentStart', 'SubagentStop', 'Stop', 'StopFailure']
const mine = (h) => h && h.type === 'command' && Array.isArray(h.args) && h.args.some(a => /agents-report\.cjs$/.test(String(a)))

settings.hooks = settings.hooks || {}
for (const ev of [...ASYNC, 'SessionEnd']) {
  const groups = (settings.hooks[ev] || [])
    .map(g => ({ ...g, hooks: (g.hooks || []).filter(h => !mine(h)) }))
    .filter(g => g.hooks.length > 0)
  // SessionEnd runs while the session is being torn down: synchronous, inside its 1.5 s budget.
  groups.push({ hooks: [ev === 'SessionEnd' ? hook({}) : hook({ async: true })] })
  settings.hooks[ev] = groups
}
const tmp = settingsPath + '.tmp'
fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + '\n')
fs.renameSync(tmp, settingsPath)
const name = machine || os.hostname()
console.log(`reporter: ${script}\nhooks:    ${settingsPath}\nmachine:  ${name}`)

// Say hello, so the computer appears on the dashboard now and a wrong address
// or token shows up here rather than as an empty corner later.
const done = (ok, msg) => {
  console.log(msg)
  console.log(ok
    ? 'Claude Code sessions you open from now on report. One already open keeps running without reporting: close it and start a new one.'
    : 'The hooks are installed, but this computer could not reach the dashboard, so its sessions will not appear until it can.')
}
if (typeof fetch !== 'function') done(true, 'dashboard: not checked (this Node has no fetch)')
else {
  fetch(url.replace(/\/+$/, '') + '/api/agents/event', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-agents-token': token || '' },
    body: JSON.stringify({ v: 1, machine: name, ts: Date.now(), hook_event_name: 'Connected', session_id: 'install' }),
    signal: AbortSignal.timeout(10000),
  }).then(async r => {
    if (r.ok) done(true, `dashboard: connected, "${name}" is listed in the Claude corner`)
    else if (r.status === 401) done(false, 'dashboard: refused the token (401). Copy the command again from "Connect a computer".')
    else done(false, `dashboard: answered ${r.status} ${(await r.text().catch(() => '')).slice(0, 120)}`)
  }).catch(err => done(false, `dashboard: unreachable at ${url} (${err && err.cause ? err.cause.code || err.cause.message : err.message}). Is Tailscale on?`))
}
