#!/usr/bin/env node
'use strict'
// Install the TouchSphere agents helper for this user, on Windows, macOS or Linux.
//
//   node install.cjs <dashboard url> [token] [machine name]   install, or install again
//   node install.cjs --update                                  replace the scripts with the dashboard's current ones;
//                                                              the address, token and name come from
//                                                              ~/.touchsphere/agents.json and no setting in it changes
//
// Puts agents-report.cjs (the Claude Code hook) and agents-watch.cjs (the
// background watcher) in ~/.touchsphere/, writes ~/.touchsphere/agents.json,
// MERGES the hooks into ~/.claude/settings.json (the first run keeps a backup
// beside it), starts the watcher and has it start at sign-in, then says what is
// true: whether the watcher runs, whether the dashboard was reached, whether
// Claude Code was found and is signed in.
// Safe to run again: its own earlier entries are replaced, nobody else's are touched.
//
// The two scripts are the ones beside this file when both are there and are the
// dashboard's current ones (or the dashboard cannot say); otherwise they are
// downloaded from the dashboard. Each is checked with `node --check` before it
// replaces the one in use, so a bad download changes nothing.
//
// Env: TS_AGENTS_NO_PROMPTS=1 (prompts stay on this computer), TS_AGENTS_NO_RUN=1 (the dashboard
// may not start Claude Code here), TS_AGENTS_NO_AUTOSTART=1 (copy the watcher, do not start it),
// TS_AGENTS_NO_LOGIN_START=1 (start it now, register nothing to start it at sign-in).

const fs = require('fs'), os = require('os'), path = require('path')
const net = require('net'), cp = require('child_process'), crypto = require('crypto')

const WIN = process.platform === 'win32'
const CLOUD = process.env.CLAUDE_CODE_REMOTE === 'true'
const argv = process.argv.slice(2)
const UPDATE = argv[0] === '--update'
const dir = path.join(os.homedir(), '.touchsphere')
const cfgPath = path.join(dir, 'agents.json')
const pidFile = path.join(dir, 'watch.pid')
const node = process.execPath

const sleep = ms => new Promise(r => setTimeout(r, ms))
const rvOf = buf => crypto.createHash('sha256').update(buf).digest('hex').slice(0, 12)
const say = msg => console.log(msg)
const why = err => (err && err.cause ? err.cause.code || err.cause.message : err && err.message) || 'no reason given'
function fail(code, msg) { console.error(msg); process.exit(code) }

// ── the running watcher's local endpoint (the same one agents-watch.cjs serves) ──

function ipcPath() {
  if (process.env.TS_AGENTS_IPC) return process.env.TS_AGENTS_IPC       // tests
  if (WIN) {
    let user = ''
    try { user = os.userInfo().username } catch { user = process.env.USERNAME || '' }
    return '\\\\.\\pipe\\touchsphere-agents-' + (String(user).replace(/[^A-Za-z0-9_-]/g, '_') || 'user')
  }
  return path.join(dir, 'watch.sock')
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

function served() {
  return new Promise(resolve => {
    let done = false
    const c = net.connect(ipcPath())
    const finish = v => { if (done) return; done = true; clearTimeout(timer); try { c.destroy() } catch { /* gone */ } resolve(v) }
    const timer = setTimeout(() => finish(true), 2000)
    c.on('connect', () => finish(true))
    c.on('error', () => finish(false))
  })
}

/** The watcher's own account of itself, asked for until it answers or `ms` have passed. */
async function watcherStatus(ms) {
  const end = Date.now() + ms
  for (;;) {
    const line = await ask('status', 12_000)                // once connected, it may take a few seconds to look for Claude Code
    if (line) { try { const j = JSON.parse(line); if (j && typeof j === 'object' && j.pid) return j } catch { /* not ours */ } }
    if (Date.now() >= end) return null
    await sleep(300)
  }
}

function commandLine(pid) {
  try {
    const r = WIN
      ? cp.spawnSync('powershell', ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`], { encoding: 'utf8', windowsHide: true, timeout: 15_000 })
      : cp.spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout: 5000 })
    return String(r.stdout || '')
  } catch { return '' }
}
const alive = pid => { try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' } }

/**
 * A watcher still running would keep its old code and settings: ask it to
 * leave, so the one started next takes over now.
 */
async function stopOldWatcher() {
  if (await ask('quit', 3000) !== null) {
    const end = Date.now() + 3000
    while (Date.now() < end && await served()) await sleep(150)
  } else {
    // An older watcher has no endpoint, only a pid file; and a pid can be anybody's by now, so only a process that IS a watcher is ended.
    let pid = 0
    try { pid = Number(fs.readFileSync(pidFile, 'utf8')) } catch { /* none running */ }
    if (Number.isInteger(pid) && pid > 1 && pid !== process.pid && alive(pid) && /agents-watch/.test(commandLine(pid))) {
      try { process.kill(pid) } catch { /* gone already */ }
      const end = Date.now() + 3000
      while (Date.now() < end && alive(pid)) await sleep(150)
    }
  }
  try { fs.unlinkSync(pidFile) } catch { /* none */ }
}

/** Have the watcher start at sign-in. `started` when whatever keeps it running has started it already. */
function autostart(watchScript) {
  if (process.env.TS_AGENTS_NO_LOGIN_START === '1') return { text: 'not set to start at sign-in (TS_AGENTS_NO_LOGIN_START)', started: false }
  try {
    if (WIN) {
      // A .vbs starts node with no window; a .cmd would leave a console open.
      const vbs = path.join(dir, 'start-watch.vbs')
      const text = `CreateObject("WScript.Shell").Run """${node}"" ""${watchScript}""", 0, False\r\n`
      // Windows Script Host reads a script as ANSI, or as UTF-16 when it starts with a byte-order mark: a path with other letters needs the second.
      if (/^[\x00-\x7f]*$/.test(text)) fs.writeFileSync(vbs, text)
      else fs.writeFileSync(vbs, '\ufeff' + text, 'utf16le')
      const startup = path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup')
      fs.mkdirSync(startup, { recursive: true })
      fs.copyFileSync(vbs, path.join(startup, 'touchsphere-agents.vbs'))
      // And every ten minutes, so a watcher that died comes back before the next sign-in (one already running makes the new one exit at once).
      let task = false
      try {
        task = cp.spawnSync('schtasks', ['/Create', '/F', '/SC', 'MINUTE', '/MO', '10', '/TN', 'TouchSphere agents', '/TR', `wscript.exe "${vbs}"`],
          { stdio: 'ignore', windowsHide: true, timeout: 20_000 }).status === 0
      } catch { /* the Startup folder alone will do */ }
      return { text: task ? 'starts at sign-in and is looked after every 10 minutes (Startup folder, scheduled task "TouchSphere agents")' : 'starts at sign-in (Startup folder)', started: false }
    }
    if (process.platform === 'darwin') {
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
      const loaded = cp.spawnSync('launchctl', ['load', plist], { stdio: 'ignore' }).status === 0
      return { text: 'starts at login and is kept running (launchd)', started: loaded }
    }
    const units = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'systemd', 'user')
    fs.mkdirSync(units, { recursive: true })
    fs.writeFileSync(path.join(units, 'touchsphere-agents.service'),
      `[Unit]\nDescription=TouchSphere Claude agents watcher\n\n[Service]\nExecStart=${node} ${watchScript}\nRestart=always\nRestartSec=10\n\n[Install]\nWantedBy=default.target\n`)
    const sc = (...a) => cp.spawnSync('systemctl', ['--user', ...a], { stdio: 'ignore', timeout: 30_000 }).status === 0
    if (sc('daemon-reload') && sc('enable', 'touchsphere-agents.service') && sc('restart', 'touchsphere-agents.service')) {
      return { text: 'starts at login and is kept running (systemd user service)', started: true }
    }
    return { text: 'not set to start at login (no systemd user session)', started: false }
  } catch (err) { return { text: `not set to start at login (${err.message})`, started: false } }
}

// ── the two scripts ─────────────────────────────────────────────────────────

async function manifestOf(baseUrl) {
  if (typeof fetch !== 'function') return null
  try {
    const r = await fetch(baseUrl + '/api/agents/manifest', { signal: AbortSignal.timeout(8000) })
    if (!r.ok) return null
    const j = await r.json()
    return j && j.files && typeof j.files === 'object' ? j.files : null
  } catch { return null }
}

async function download(u) {
  if (typeof fetch !== 'function') throw new Error(`This Node (${process.version}) cannot download; Node 18 or newer is needed.`)
  let r
  try { r = await fetch(u, { signal: AbortSignal.timeout(20_000) }) } catch (err) { throw new Error(`${u} could not be reached (${why(err)}). Is Tailscale on?`) }
  if (!r.ok) throw new Error(`The dashboard answered ${r.status} for ${u}.`)
  return Buffer.from(await r.arrayBuffer())
}

/** { name: bytes } for each script needed, and where they came from. Throws a sentence. */
async function getScripts(baseUrl, needed) {
  const manifest = await manifestOf(baseUrl)
  const beside = {}
  for (const n of needed) { try { beside[n] = fs.readFileSync(path.join(__dirname, n)) } catch { /* not beside this file */ } }
  // Copies beside this file are the repo's, a test's, or what an earlier install
  // command left in a temp folder: used when they are what the dashboard serves
  // now, or when it cannot say.
  if (needed.every(n => beside[n]) && (!manifest || needed.every(n => !manifest[n] || manifest[n] === rvOf(beside[n])))) return { files: beside, from: 'beside the installer' }
  const files = {}
  for (const n of needed) {
    files[n] = await download(`${baseUrl}/api/agents/${n}`)
    if (manifest && manifest[n] && rvOf(files[n]) !== manifest[n]) {
      throw new Error(`The dashboard sent a different ${n} (${rvOf(files[n])}) than the one it lists (${manifest[n]}); it may be restarting. Run this again in a minute.`)
    }
  }
  return { files, from: 'the dashboard' }
}

async function replaceFile(tmp, dest) {
  for (let i = 0; ; i++) {
    try { fs.renameSync(tmp, dest); return } catch (err) {
      // On Windows a file somebody is reading this instant cannot be replaced: it is free again a moment later.
      if (i >= 10 || !['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) throw err
      await sleep(200)
    }
  }
}

// ── main ────────────────────────────────────────────────────────────────────

async function main() {
  let before = {}
  try { before = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) } catch { /* first install */ }
  if (!before || typeof before !== 'object' || Array.isArray(before)) before = {}

  let url, token, machine
  if (UPDATE) {
    if (typeof before.url !== 'string' || !before.url) fail(66, `There is no dashboard address in ${cfgPath}, so there is nothing to update. Use the command from "Connect a computer" on the dashboard instead.`)
    url = before.url
    token = before.token || ''
    machine = before.machine || process.env.COMPUTERNAME || os.hostname()
  } else {
    url = argv[0]
    token = argv[1] || ''
    if (!url || url.startsWith('-')) { console.error('usage: node install.cjs <dashboard url> [token] [machine name]\n       node install.cjs --update'); process.exit(64) }
    machine = argv[2] || before.machine || process.env.COMPUTERNAME || os.hostname()
  }
  const baseUrl = url.replace(/\/+$/, '')

  // Everything that can refuse is asked before anything is changed.
  const settingsPath = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'settings.json')
  let settingsRaw = null, settings = {}
  if (fs.existsSync(settingsPath)) {
    settingsRaw = fs.readFileSync(settingsPath, 'utf8')
    try { settings = JSON.parse(settingsRaw.replace(/^\ufeff/, '')) } catch { settings = null }
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) fail(65, `${settingsPath} is not valid JSON; fix it and run this again.`)
  }
  if (UPDATE && !CLOUD) {
    // An update restarts the watcher, which would end a chat it is running.
    const line = await ask('status', 5000)
    let busy = null
    try { busy = line && JSON.parse(line).job } catch { /* an older watcher */ }
    if (busy) { say('A chat sent from the dashboard is running on this computer, so the update waits for a later try.'); process.exit(0) }
  }

  // The scripts: fetched, checked, and only then put in place of the ones in use.
  const needed = CLOUD ? ['agents-report.cjs'] : ['agents-report.cjs', 'agents-watch.cjs']     // a cloud session ends with its container: no watcher there
  let got
  try { got = await getScripts(baseUrl, needed) } catch (err) { fail(69, `${err.message}\nNothing on this computer was changed.`) }
  fs.mkdirSync(dir, { recursive: true })
  const staged = []
  const installed = {}
  try {
    for (const n of needed) {
      const dest = path.join(dir, n)
      installed[n] = rvOf(got.files[n])
      let same = false
      try { same = fs.readFileSync(dest).equals(got.files[n]) } catch { /* not installed yet */ }
      if (same) continue
      const tmp = path.join(dir, n.replace(/\.cjs$/, `.new-${process.pid}.cjs`))
      staged.push([tmp, dest])
      fs.writeFileSync(tmp, got.files[n])
      const c = cp.spawnSync(node, ['--check', tmp], { encoding: 'utf8', windowsHide: true, timeout: 60_000 })
      if (c.status !== 0) throw new Error(`${n} from ${got.from} is not a script this Node (${process.version}) can run: ${String(c.stderr || c.error || '').trim().split('\n').pop() || 'node --check refused it'}.`)
    }
  } catch (err) {
    for (const [tmp] of staged) { try { fs.unlinkSync(tmp) } catch { /* never written */ } }
    fail(70, `${err.message}\nNothing on this computer was changed.`)
  }
  for (const [tmp, dest] of staged) await replaceFile(tmp, dest)
  const script = path.join(dir, 'agents-report.cjs')
  const watchScript = path.join(dir, 'agents-watch.cjs')

  // agents.json. prompts: send each prompt typed into a session and what Claude answered, so the Claude corner can show them.
  // run: let the dashboard start Claude Code here. What was set by hand (the path to claude, the run mode, autoUpdate) is kept.
  let prompts = before.prompts === true, run = before.run === true
  if (!UPDATE) {
    prompts = process.env.TS_AGENTS_NO_PROMPTS !== '1'
    run = process.env.TS_AGENTS_NO_RUN !== '1' && !CLOUD
    const next = { ...before, url, token, machine, prompts, run }
    // "I'm stuck" in a game guide may ask for this computer's screen. On unless set off here or by hand.
    if (process.env.TS_AGENTS_NO_SCREENSHOTS === '1' || CLOUD) next.screenshots = false
    if (next.promptChars === 0) delete next.promptChars          // older installers wrote it; it never meant anything at 0
    fs.writeFileSync(cfgPath, JSON.stringify(next, null, 2), { mode: 0o600 })
  }

  // The hooks. Exec form (command + args): no shell on any platform, so no Git Bash /
  // PowerShell difference and nothing to quote. process.execPath is this node.
  const was = JSON.stringify(settings)
  const hook = (extra) => ({ type: 'command', command: node, args: [script], onFailure: 'continue', ...extra })
  const ASYNC = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PermissionRequest', 'PermissionDenied', 'PostToolUse',
    'PostToolUseFailure', 'Notification', 'SubagentStart', 'SubagentStop', 'Stop', 'StopFailure']
  const mine = (h) => h && h.type === 'command' && Array.isArray(h.args) && h.args.some(a => /agents-report\.cjs$/.test(String(a)))
  if (!settings.hooks || typeof settings.hooks !== 'object' || Array.isArray(settings.hooks)) settings.hooks = {}
  for (const ev of [...ASYNC, 'SessionEnd']) {
    const groups = (Array.isArray(settings.hooks[ev]) ? settings.hooks[ev] : [])
      .map(g => ({ ...g, hooks: (Array.isArray(g && g.hooks) ? g.hooks : []).filter(h => !mine(h)) }))
      .filter(g => g.hooks.length > 0)
    // SessionEnd runs while the session is being torn down: synchronous, inside its 1.5 s budget.
    groups.push({ hooks: [ev === 'SessionEnd' ? hook({}) : hook({ async: true })] })
    // Answering from the dashboard: the same script, synchronous, waiting for the
    // person's answer there (a tap, or out loud). It prints nothing when nobody
    // answers in time, so the computer then asks on its own screen as before.
    // "answer": false in agents.json turns it off on this computer.
    const answer = hook({ args: [script, 'answer'], timeout: 330 })
    if (ev === 'PermissionRequest') groups.push({ hooks: [answer] })
    settings.hooks[ev] = groups
  }
  let hooksNote = 'already in place'
  if (JSON.stringify(settings) !== was) {
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true })
    const backup = settingsPath + '.before-touchsphere'
    if (settingsRaw !== null && !fs.existsSync(backup)) fs.writeFileSync(backup, settingsRaw)   // the file as it was before this was ever installed
    const tmp = settingsPath + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + '\n')
    fs.renameSync(tmp, settingsPath)
    hooksNote = 'written'
  }

  say(`reporter: ${script} (${installed['agents-report.cjs']}, from ${got.from})`)
  say(`hooks:    ${settingsPath} (${hooksNote})`)
  say(`machine:  ${machine}`)
  say(`prompts:  ${prompts ? 'sent to the dashboard (TS_AGENTS_NO_PROMPTS=1 to keep them here)' : 'kept on this computer'}`)
  say(`screen:   ${before.screenshots === false || process.env.TS_AGENTS_NO_SCREENSHOTS === '1' || CLOUD ? 'never sent' : 'sent only when "I\'m stuck" in a game guide asks (TS_AGENTS_NO_SCREENSHOTS=1 or "screenshots": false to turn off)'}`)
  say(`run:      ${run ? 'the dashboard can start Claude Code here (TS_AGENTS_NO_RUN=1 to turn off)' : 'off'}`)

  // Say hello, so the computer appears on the dashboard now and a wrong address
  // or token shows up here rather than as an empty corner later.
  let reached = true
  if (UPDATE) { /* the watcher says how the dashboard is, below */ }
  else if (typeof fetch !== 'function') say('dashboard: not checked (this Node has no fetch)')
  else {
    try {
      const r = await fetch(baseUrl + '/api/agents/event', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-agents-token': token },
        body: JSON.stringify({ v: 1, machine, ts: Date.now(), hook_event_name: 'Connected', session_id: 'install', rv: rvOf(fs.readFileSync(__filename)), platform: process.platform }),
        signal: AbortSignal.timeout(10_000),
      })
      reached = r.ok
      if (r.ok) say(`dashboard: connected, "${machine}" is listed in the Claude corner`)
      else if (r.status === 401) say('dashboard: refused the token (401). Copy the command again from "Connect a computer".')
      else say(`dashboard: answered ${r.status} ${(await r.text().catch(() => '')).slice(0, 120)}`)
    } catch (err) { reached = false; say(`dashboard: unreachable at ${url} (${why(err)}). Is Tailscale on?`) }
  }

  // The watcher: reads Claude Code's own session files, so sessions the hooks
  // cannot see (open before this install, or started by another app) show too,
  // and runs the chats the dashboard sends here. It runs in the background and
  // starts at sign-in. Not in a cloud session, which ends with its container.
  if (CLOUD) say('watcher:  skipped in a cloud session')
  else if (process.env.TS_AGENTS_NO_AUTOSTART === '1') say(`watcher:  copied to ${watchScript}, not started (TS_AGENTS_NO_AUTOSTART)`)
  else {
    await stopOldWatcher()
    const how = autostart(watchScript)
    if (!how.started) {
      try { cp.spawn(node, [watchScript], { detached: true, stdio: 'ignore', windowsHide: true }).on('error', () => { /* said below */ }).unref() } catch { /* said below */ }
    }
    const st = await watcherStatus(10_000)
    const logPath = path.join(dir, 'watch.log')
    if (!st) {
      // No answer is one of two things, and the log says which: a watcher that
      // started but could not open its endpoint, or one that never came up.
      let tail = []
      try { tail = fs.readFileSync(logPath, 'utf8').trim().split('\n').slice(-6).map(l => l.replace(/^\S+ /, '')) } catch { /* no log */ }
      const mute = tail.find(l => l.startsWith('no local endpoint'))
      const pid = Number((() => { try { return fs.readFileSync(pidFile, 'utf8').trim() } catch { return '' } })())
      const last = tail[tail.length - 1] || ''
      if (mute && pid > 0 && alive(pid)) say(`watcher:  running (pid ${pid}) but it cannot be asked how it is: ${mute}. See ${logPath}; ${how.text}`)
      else say(`watcher:  NOT running: it did not answer within 10 seconds${last ? ` (its log ends: "${last.slice(0, 300)}")` : ''}. See ${logPath}; ${how.text}`)
    } else if (st.rv !== installed['agents-watch.cjs']) {
      say(`watcher:  an OLDER copy (${st.rv}) is still running as pid ${st.pid} and did not leave; end that node process and run this again`)
    } else say(`watcher:  running (pid ${st.pid}, ${st.rv}), ${how.text}`)
    if (st) {
      if (UPDATE || (reached && st.dashboard !== 'ok')) {
        say(`dashboard: ${st.dashboard === 'ok' ? 'reached by the watcher' : st.dashboard === 'refused' ? 'refused the watcher\'s token. Copy the command again from "Connect a computer".'
          : st.dashboard === 'unreachable' ? `unreachable for the watcher at ${st.url}. Is Tailscale on?` : 'not heard from yet'}`)
      }
      const c = st.claude || {}
      const where = { config: 'the path in agents.json', path: 'on the PATH', home: 'in your home folder', desktop: 'inside the Claude app', process: 'found running' }[c.where] || 'found'
      if (c.found) {
        say(`Claude Code: found, version ${c.version}, ${where}: ${c.path}`)
        if (c.signedIn === true) say('sign-in:  signed in')
        else if (c.signedIn === false) say(`sign-in:  NOT signed in for background use, so a chat sent from the dashboard would fail. Run: "${c.path}" auth login`)
        else say('sign-in:  unknown (this Claude Code does not say); the first chat sent from the dashboard will tell')
      } else say(`Claude Code: NOT found, so a chat sent from the dashboard cannot start here. ${c.error || ''}`.trim())
      say(st.autoUpdate === false
        ? `updates:  off ("autoUpdate": false in ${cfgPath}); run this installer again to update`
        : `updates:  this computer now keeps its helper up to date from the dashboard ("autoUpdate": false in ${cfgPath} turns that off)`)
    }
  }

  if (UPDATE) say(`The helper on ${machine} was updated.`)
  else say(reached
    ? 'Every Claude Code session on this computer shows on the dashboard, including ones already open.'
    : 'The hooks are installed, but this computer could not reach the dashboard, so its sessions will not appear until it can.')
}

main().catch(err => fail(1, `The install did not finish: ${err && err.message}`))
