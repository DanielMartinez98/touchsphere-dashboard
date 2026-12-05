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
console.log(`reporter: ${script}\nhooks:    ${settingsPath}\nmachine:  ${machine || os.hostname()}\nNew Claude Code sessions report from now on; run /hooks in one to see them.`)
