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
// Keep what was set by hand (the path to claude, the run mode) across a re-install.
let before = {}
try { before = JSON.parse(fs.readFileSync(path.join(dir, 'agents.json'), 'utf8')) } catch { /* first install */ }
// prompts: send each prompt typed into a session, so the Claude corner can show it.
// run: let the dashboard start Claude Code here (Ask Claude, the download button, the voice assistant).
const prompts = process.env.TS_AGENTS_NO_PROMPTS !== '1'
const run = process.env.TS_AGENTS_NO_RUN !== '1' && process.env.CLAUDE_CODE_REMOTE !== 'true'
fs.writeFileSync(path.join(dir, 'agents.json'),
  JSON.stringify({ ...before, url, token: token || '', machine: machine || os.hostname(), promptChars: 0, prompts, run }, null, 2), { mode: 0o600 })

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

// The watcher: reads Claude Code's own session files, so sessions the hooks
// cannot see (open before this install, or started by another app) show too.
// It runs in the background and starts at login. Not in a cloud session,
// which ends with its container.
const watchSrc = path.join(__dirname, 'agents-watch.cjs')
const watchScript = path.join(dir, 'agents-watch.cjs')
let watchNote = ''
async function installWatcher() {
  if (process.env.CLAUDE_CODE_REMOTE === 'true') return 'watcher: skipped in a cloud session'
  if (fs.existsSync(watchSrc)) fs.copyFileSync(watchSrc, watchScript)
  else if (typeof fetch === 'function') {
    try {
      const r = await fetch(url.replace(/\/+$/, '') + '/api/agents/agents-watch.cjs', { signal: AbortSignal.timeout(10000) })
      if (!r.ok) return `watcher: not installed (the dashboard answered ${r.status} for agents-watch.cjs)`
      fs.writeFileSync(watchScript, await r.text())
    } catch (err) { return `watcher: not installed (${err.message})` }
  } else return 'watcher: not installed (agents-watch.cjs missing beside the installer)'
  if (process.env.TS_AGENTS_NO_AUTOSTART === '1') return `watcher: copied to ${watchScript}, not started (TS_AGENTS_NO_AUTOSTART)`
  const cp = require('child_process')
  const node = process.execPath
  // An older watcher still running would keep its old code and settings until
  // the next sign-in; stop it so the one started below takes over now.
  try {
    const old = Number(fs.readFileSync(path.join(dir, 'watch.pid'), 'utf8'))
    // Only if that pid is still a watcher (a pid can be reused by anything).
    const isWatcher = process.platform === 'win32'
      ? /node\.exe/i.test(cp.spawnSync('tasklist', ['/FI', `PID eq ${old}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8' }).stdout || '')
      : /agents-watch/.test(cp.spawnSync('ps', ['-p', String(old), '-o', 'command='], { encoding: 'utf8' }).stdout || '')
    if (old && old !== process.pid && isWatcher) process.kill(old)
  } catch { /* none running */ }
  let how = ''
  try {
    if (process.platform === 'win32') {
      const startup = path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup')
      fs.mkdirSync(startup, { recursive: true })
      // A .vbs starts node with no window; a .cmd would leave a console open.
      fs.writeFileSync(path.join(startup, 'touchsphere-agents.vbs'),
        `CreateObject("WScript.Shell").Run """${node}"" ""${watchScript}""", 0, False\r\n`)
      how = 'starts at sign-in (Startup folder)'
    } else if (process.platform === 'darwin') {
      const agents = path.join(os.homedir(), 'Library', 'LaunchAgents')
      fs.mkdirSync(agents, { recursive: true })
      const plist = path.join(agents, 'com.touchsphere.agents.plist')
      fs.writeFileSync(plist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>Label</key><string>com.touchsphere.agents</string>
<key>ProgramArguments</key><array><string>${node}</string><string>${watchScript}</string></array>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/></dict></plist>
`)
      cp.spawnSync('launchctl', ['unload', plist], { stdio: 'ignore' })
      if (cp.spawnSync('launchctl', ['load', plist], { stdio: 'ignore' }).status === 0) return 'watcher: running, starts at login (launchd)'
      how = 'starts at login (launchd)'
    } else {
      const units = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'systemd', 'user')
      fs.mkdirSync(units, { recursive: true })
      fs.writeFileSync(path.join(units, 'touchsphere-agents.service'),
        `[Unit]\nDescription=TouchSphere Claude agents watcher\n\n[Service]\nExecStart=${node} ${watchScript}\nRestart=always\nRestartSec=10\n\n[Install]\nWantedBy=default.target\n`)
      const sc = (...a) => cp.spawnSync('systemctl', ['--user', ...a], { stdio: 'ignore' }).status === 0
      if (sc('daemon-reload') && sc('enable', '--now', 'touchsphere-agents.service') && sc('restart', 'touchsphere-agents.service')) return 'watcher: running, starts at login (systemd user service)'
      how = 'not set to start at login (no systemd user session)'
    }
  } catch (err) { how = `not set to start at login (${err.message})` }
  // Start it now; a copy already running keeps going and this one exits.
  try { const c = cp.spawn(node, [watchScript], { detached: true, stdio: 'ignore', windowsHide: true }); c.unref() } catch { /* reported below */ }
  return `watcher: running, ${how}`
}
console.log(`reporter: ${script}\nhooks:    ${settingsPath}\nmachine:  ${name}\nprompts:  ${prompts ? 'sent to the dashboard (TS_AGENTS_NO_PROMPTS=1 to keep them here)' : 'kept on this computer'}\nrun:      ${run ? 'the dashboard can start Claude Code here (TS_AGENTS_NO_RUN=1 to turn off)' : 'off'}`)

// Say hello, so the computer appears on the dashboard now and a wrong address
// or token shows up here rather than as an empty corner later.
const done = async (ok, msg) => {
  console.log(msg)
  console.log(await installWatcher())
  console.log(ok
    ? 'Every Claude Code session on this computer shows on the dashboard, including ones already open.'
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
