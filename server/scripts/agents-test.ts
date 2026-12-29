// Proves the Claude corner end to end, with no Claude Code anywhere.
//
//   npm run test:agents                (from server/)
//   npm run test:agents -- --serve     …and keep a fake fleet running on :3001 to look at
//
// The REAL server is booted (src/index.ts, as `npm run dev` runs it). Two kinds
// of proof follow.
//
// The computers' real scripts: the installer the setup view hands out is run
// against a throwaway home folder and must leave a settings.json whose hooks
// call the reporter; hook inputs shaped like Claude Code's are piped through
// that installed reporter, exactly as Claude Code would; the real watcher reads
// session files and runs chats through a stand-in `claude`.
//
// The server's own rules, driven by plain HTTP in the two shapes a computer can
// speak (the current scripts' and the first ones', which send far less): what a
// computer's helper says about it and the one sentence the screen shows for
// it, how a session is named, what is known about it and whose turn it is, the
// session file against the hooks, the conversation log, a chat from this
// screen to a computer and back (reply, stop, lost work), and the guard that
// keeps other web sites out.

import net from 'net'
import os from 'os'
import fs from 'fs'
import http from 'http'
import path from 'path'
import crypto from 'crypto'
import { spawn, spawnSync, type ChildProcess } from 'child_process'

const SERVER_DIR = path.resolve(__dirname, '..')
const SERVE = process.argv.includes('--serve')
const WIN = process.platform === 'win32'

// The rules that wait for something NOT to happen, shortened so a test can
// watch them. Not with --serve: the fleet it leaves running should behave as
// a real one does (a chat waits an hour for its computer, not fourteen seconds).
const LOST_HOOK_MS = 4000
const HELLO_GRACE_MS = 1500
const LISTENING_MS = 6000
const LOST_GRACE_MS = 2000
const SILENT_MS = 8000
const QUEUE_MS = 14_000
const STOP_MS = 3000
/** A list of threads wins over what a session said before it, unless that was seconds ago (THREADS_LIVE_RACE_MS). */
const LIVE_RACE_MS = 700
const LIVE_RACE_WAIT = LIVE_RACE_MS + 300

let passed = 0
let failed = 0
const failures: string[] = []
function check(name: string, ok: boolean, detail = ''): void {
  if (ok) { passed++; console.log(`  ✓ ${name}`) } else { failed++; failures.push(name); console.log(`  ✗ ${name}${detail ? `\n      ${detail.slice(0, 1500)}` : ''}`) }
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
async function until(ok: () => Promise<boolean>, ms = 8000, every = 250): Promise<boolean> {
  const end = Date.now() + ms
  for (;;) {
    try { if (await ok()) return true } catch { /* the server was busy: ask again */ }
    if (Date.now() >= end) return false
    await sleep(every)
  }
}

function freePort(): Promise<number> {
  return new Promise(resolve => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const port = (s.address() as net.AddressInfo).port
      s.close(() => resolve(port))
    })
  })
}

async function boot(env: Record<string, string>, port: number): Promise<ChildProcess> {
  const child = spawn(process.execPath, [require.resolve('ts-node/dist/bin.js'), '--transpile-only', 'src/index.ts'], {
    cwd: SERVER_DIR, env: { ...process.env, ...env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  const lines: string[] = []
  child.stdout!.on('data', (c: Buffer) => { lines.push(c.toString()); if (process.env['VERBOSE']) process.stdout.write(c) })
  child.stderr!.on('data', (c: Buffer) => { lines.push(c.toString()); if (process.env['VERBOSE']) process.stderr.write(c) })
  for (let i = 0; i < 120; i++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/api/agents`)).ok) return child } catch { /* not up yet */ }
    await sleep(500)
  }
  child.kill()
  throw new Error(`the server did not come up:\n${lines.join('').slice(-2000)}`)
}

/**
 * This test is often run from inside a Claude Code session, whose environment
 * says so (CLAUDE_CODE_REMOTE, CLAUDE_CODE_ENTRYPOINT, CLAUDECODE…). The
 * scripts read those, so what they are handed here has none of them.
 */
const CLEAN: Record<string, string> = Object.fromEntries(
  Object.entries(process.env).filter(([k, v]) => v !== undefined && !/^(CLAUDE_CODE_|CLAUDECODE$|CLAUDE_PID$|CLAUDE_EFFORT$|CLAUDE_CONFIG_DIR$|TS_AGENTS_)/.test(k)) as [string, string][])
const envFor = (home: string, extra: Record<string, string> = {}): Record<string, string> => ({ ...CLEAN, HOME: home, USERPROFILE: home, ...extra })
/** A watcher must only ever find the stand-in claude: a real one on the PATH would be started for real. */
const NO_REAL_CLAUDE: Record<string, string> = WIN ? {} : { PATH: '/usr/bin:/bin' }

interface Said { text: string; at: number }
interface Activity { tool: string; label?: string; since: number; endedAt?: number }
interface Row {
  key: string; machine: string; sessionId: string; state: string; project: string; quiet: boolean; known: boolean
  title?: string; titleFrom?: string; source?: string; jobId?: string; thread?: string
  waiting?: { kind: string; tool?: string; label?: string; message?: string }
  activity?: Activity; lastActivity?: Activity
  note?: Said; lastPrompt?: Said; lastSaid?: Said
  log: number; turns: number; tools: number; endedAt?: number
  subagents: { id: string; type: string; label?: string; state: string }[]
}
interface Status {
  platform?: string; reporter: boolean; watcher: boolean; prompts?: boolean; run?: boolean; autoUpdate?: boolean
  listening: boolean; busy?: string
  claude?: { found: boolean; version?: string; where?: string; path?: string; signedIn?: boolean | null; error?: string }
  update: string; folders: string[]; canRun: boolean; why?: string; problem?: string; fix?: string
}
interface View {
  totals: { sessions: number; working: number; waiting: number; yourTurn: number; subagents: number }
  machines: { machine: string; sessions: Row[]; status: Status }[]
  jobs: { running: number; queued: number; unseen: { id: string; chat: string; title: string; state: string; machine: string; at: number; line: string }[] }
  seen?: boolean
}
interface Job {
  id: string; chat: string; title: string; request: string; prompt?: string; machine: string; cwd?: string; source: string; state: string
  progress?: { step?: string; steps: number; text?: string; at: number }
  result?: string; resultLength?: number; error?: string; why?: string
  sessionId?: string; sessionKey?: string; costUsd?: number; turns?: number; mode?: string; claudeVersion?: string
  resumeOf?: string; stopping?: boolean; seen?: boolean; canReply: boolean
}
interface Claim { job: null | { id: string; prompt: string; cwd: string; title: string; sessionId?: string; resume?: string }; cancel?: string; latest?: Record<string, string> }
interface Log { key: string; machine: string; project: string; title?: string; lastAt: number; entries: { at: number; role: string; text: string }[] }

// The sentences the screen shows for a computer (server/src/agents-core.ts), word for word.
const P_NO_WATCHER = 'It shows its sessions, but cannot take chats or show what was said. Run Connect a computer on it once more.'
const P_OLD = 'Its helper is an older version. Run Connect a computer on it once more; after that it keeps itself up to date.'
const P_NO_CLAUDE = 'Claude Code was not found on it, so a chat cannot start there. Install the Claude app or Claude Code on it, or set "claude" in .touchsphere/agents.json to its full path.'
const P_SIGN_IN = (p: string) => `Claude Code is not signed in for background use on it. On that computer run: "${p}" auth login`
const W_RUN_OFF = 'Chats from this screen are turned off on it ("run": false in .touchsphere/agents.json).'

async function main(): Promise<void> {
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-agents-cache-'))
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-agents-home-'))
  const port = SERVE ? 3001 : await freePort()
  const pubPort = await freePort()
  const base = `http://127.0.0.1:${port}`
  const pub = `http://127.0.0.1:${pubPort}`
  const server = await boot({
    CACHE_DIR: cache, OPENWEATHER_API_KEY: 'x', OLLAMA_URL: 'http://127.0.0.1:9', AGENTS_PUBLIC_URL: base, AGENTS_FUNNEL_PORT: String(pubPort),
    AGENTS_LOST_HOOK_MS: String(LOST_HOOK_MS), AGENTS_HELLO_GRACE_MS: String(HELLO_GRACE_MS), THREADS_LIVE_RACE_MS: String(LIVE_RACE_MS),
    ...(SERVE ? {} : {
      AGENTS_LISTENING_MS: String(LISTENING_MS), CLAUDE_JOB_LOST_GRACE_MS: String(LOST_GRACE_MS), CLAUDE_JOB_SILENT_MS: String(SILENT_MS),
      CLAUDE_JOB_QUEUE_MS: String(QUEUE_MS), CLAUDE_JOB_STOP_MS: String(STOP_MS),
    }),
  }, port)

  const J = { 'content-type': 'application/json' }
  const getJson = async <T>(p: string) => (await (await fetch(`${base}${p}`)).json()) as T
  const view = () => getJson<View>('/api/agents')
  const mach = async (name: string) => (await view()).machines.find(m => m.machine.toLowerCase() === name.toLowerCase())
  const statusOf = async (name: string) => (await mach(name))?.status
  const session = async (id: string, machine = 'test-box') =>
    (await view()).machines.find(m => m.machine === machine)?.sessions.find(s => s.key.endsWith(id))
  const jobs = async () => (await getJson<{ jobs: Job[] }>('/api/agents/jobs')).jobs
  const job = async (id: string) => (await jobs()).find(j => j.id === id)
  const fullJob = (id: string) => getJson<Job>(`/api/agents/jobs/${id}`)
  const newJob = (b: Record<string, unknown>) => fetch(`${base}/api/agents/jobs`, { method: 'POST', headers: J, body: JSON.stringify(b) })
  const act = async (id: string, what: string, body: Record<string, unknown> = {}) => {
    const r = await fetch(`${base}/api/agents/jobs/${id}/${what}`, { method: 'POST', headers: J, body: JSON.stringify(body) })
    return { status: r.status, body: (await r.json()) as Job & { error?: string; ok?: boolean } }
  }
  const logOf = async (key: string) => {
    const r = await fetch(`${base}/api/agents/log/${encodeURIComponent(key)}`)
    return { status: r.status, log: (await r.json()) as Log }
  }
  /** A request with exactly these headers, Host included: what a browser on some page would send. */
  const raw = (method: string, p: string, headers: Record<string, string> = {}, body?: unknown) =>
    new Promise<{ status: number; json: Record<string, unknown> | null }>((resolve, reject) => {
      const data = body === undefined ? undefined : JSON.stringify(body)
      const req = http.request({ host: '127.0.0.1', port, method, path: p,
        headers: { ...(data ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(data)) } : {}), ...headers } }, res => {
        let text = ''
        res.setEncoding('utf8')
        res.on('data', (d: string) => { text += d })
        res.on('end', () => { let json: Record<string, unknown> | null = null; try { json = JSON.parse(text) as Record<string, unknown> } catch { /* not JSON */ } resolve({ status: res.statusCode ?? 0, json }) })
      })
      req.on('error', reject)
      req.end(data)
    })

  // What Claude Code does for every hook: run the command with the JSON on stdin.
  let reporter = ''
  const hook = (input: Record<string, unknown>, env: Record<string, string> = {}) => {
    const t = Date.now()
    const r = spawnSync(process.execPath, [reporter], { input: JSON.stringify(input), env: envFor(home, { CLAUDE_CODE_ENTRYPOINT: 'cli', ...env }), timeout: 5000 })
    return { status: r.status, ms: Date.now() - t }
  }
  const S = 'sess-aaaa-1111'
  const common = { session_id: S, cwd: '/home/daniel/touchsphere-dashboard', permission_mode: 'auto', transcript_path: '/x' }

  // A stand-in for Claude Code, for the watcher: it says which version it is and
  // that it is signed in, and answers a chat in -p's stream-json shape (or, for a
  // watcher that asks for it, the older single JSON), with the prompt read on
  // stdin. A prompt that starts with "sleep" keeps it running until it is stopped.
  const fake = path.join(home, 'fake-claude')
  fs.writeFileSync(fake, `#!${process.execPath}
const a = process.argv.slice(2)
if (a[0] === '--version') { console.log('2.1.335 (Claude Code)'); process.exit(0) }
if (a[0] === 'auth') { console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' })); process.exit(0) }
const val = n => { const i = a.indexOf(n); return i >= 0 ? a[i + 1] : undefined }
const out = o => process.stdout.write(JSON.stringify(o) + '\\n')
let t = ''
process.stdin.on('data', d => { t += d }).on('end', () => {
  const s = a.join(' ')
  const stream = val('--output-format') === 'stream-json'
  const ok = a.includes('-p') && s.includes('--permission-mode auto') && (stream ? a.includes('--verbose') : val('--output-format') === 'json')
  const sid = val('--session-id') || val('--resume') || 'fake-sess'
  if (stream) {
    out({ type: 'system', subtype: 'init', session_id: sid, model: 'claude-opus-5-5', permissionMode: 'auto', claude_code_version: '2.1.335', cwd: process.cwd() })
    out({ type: 'assistant', parent_tool_use_id: null, message: { stop_reason: 'tool_use', content: [{ type: 'text', text: 'Let me look.' }, { type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'cat secret-file', description: 'List the build logs' } }] } })
  }
  const end = () => {
    if (stream) out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', is_error: false }] } })
    out({ type: 'result', subtype: ok ? 'success' : 'error_during_execution', is_error: !ok, session_id: sid, total_cost_usd: 0.02, num_turns: 2, duration_ms: 400, permission_denials: [],
      result: ok ? ('Looked at: ' + t.split('\\n')[0] + ' in ' + process.cwd() + (val('--resume') ? ' (continued)' : '')) : ('bad args ' + s) })
    process.exit(ok ? 0 : 1)
  }
  setTimeout(end, /^sleep/.test(t) ? 120000 : 400)
})
`)
  fs.chmodSync(fake, 0o755)
  const watchScript = path.join(home, '.touchsphere', 'agents-watch.cjs')
  const watchEnv = (extra: Record<string, string> = {}) => envFor(home, { ...NO_REAL_CLAUDE, TS_AGENTS_CLAUDE: fake, ...extra })

  try {
    console.log('\nSetting a machine up')
    const setup = await getJson<{ url: string; command: string; warn?: string }>('/api/agents/setup')
    const token = /\[f,'[^']*','([^']+)'\]/.exec(setup.command)?.[1] ?? ''
    check('the setup view hands out ONE command, for every system and shell, with the token in it',
      token.length >= 32 && setup.url === base && setup.command.startsWith(`node -e "fetch('${base}/api/agents/install.cjs')`) && !('unix' in setup) && !('windows' in setup), JSON.stringify(setup))
    check('…and says when the address in it only works on this computer', /only works on this computer/.test(setup.warn ?? ''), JSON.stringify(setup.warn))
    const H = { 'content-type': 'application/json', 'x-agents-token': token }
    let manifest = (await getJson<{ files: Record<string, string> }>('/api/agents/manifest')).files
    for (const f of ['install.cjs', 'agents-report.cjs', 'agents-watch.cjs']) {
      const res = await fetch(`${base}/api/agents/${f}`)
      const bytes = Buffer.from(await res.arrayBuffer())
      const body = bytes.toString('utf8')
      check(`GET /api/agents/${f} serves the script`, res.ok && body.includes('use strict'), `${res.status} ${body.slice(0, 80)}`)
      check(`…and the manifest lists it by the first 12 hex of its sha256`, manifest[f] === crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 12), JSON.stringify(manifest))
      fs.writeFileSync(path.join(home, f === 'install.cjs' ? 'ts-agents-install.cjs' : f), bytes)
    }
    let WATCH_RV = manifest['agents-watch.cjs'] ?? '', REPORT_RV = manifest['agents-report.cjs'] ?? ''
    const pre = path.join(home, '.claude')
    fs.mkdirSync(pre, { recursive: true })
    fs.writeFileSync(path.join(pre, 'settings.json'), JSON.stringify({ model: 'opus', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] } }))
    const instEnv = envFor(home, { TS_AGENTS_NO_AUTOSTART: '1', TS_AGENTS_NO_PROMPTS: '1' })
    const inst = spawnSync(process.execPath, [path.join(home, 'ts-agents-install.cjs'), base, token, 'test-box'], { env: instEnv, encoding: 'utf8' })
    check('the installer runs', inst.status === 0, inst.stderr || inst.stdout)
    check('…and says the dashboard took its hello', inst.stdout.includes('dashboard: connected'), inst.stdout)
    const listed = (await view()).machines.find(m => m.machine === 'test-box')
    check('the computer is listed at once, with no session yet', !!listed && listed.sessions.length === 0, JSON.stringify((await view()).machines))
    check('…and counts nothing', (await view()).totals.sessions === 0)
    const settings = JSON.parse(fs.readFileSync(path.join(pre, 'settings.json'), 'utf8'))
    reporter = path.join(home, '.touchsphere', 'agents-report.cjs')
    const events = ['SessionStart', 'SessionEnd', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PermissionRequest', 'Notification', 'SubagentStart', 'SubagentStop', 'Stop']
    check('every hook is in settings.json', events.every(e => JSON.stringify(settings.hooks?.[e] ?? '').includes('agents-report')))
    check('the user\'s own settings and hooks are kept', settings.model === 'opus' && JSON.stringify(settings.hooks.Stop).includes('echo mine'))
    check('only SessionEnd is synchronous', settings.hooks.SessionEnd[0].hooks[0].async !== true && settings.hooks.PreToolUse.at(-1).hooks[0].async === true)
    check('a backup was kept', fs.existsSync(path.join(pre, 'settings.json.before-touchsphere')))
    const again = spawnSync(process.execPath, [path.join(home, 'ts-agents-install.cjs'), base, token, 'test-box'], { env: instEnv })
    const twice = JSON.parse(fs.readFileSync(path.join(pre, 'settings.json'), 'utf8'))
    const wrong = spawnSync(process.execPath, [path.join(home, 'ts-agents-install.cjs'), base, 'not-the-token', 'test-box'], { env: envFor(path.join(home, 'other'), { TS_AGENTS_NO_AUTOSTART: '1' }), encoding: 'utf8' })
    check('an install with a wrong token says so', wrong.stdout.includes('refused the token'), wrong.stdout)
    check('running it twice does not add the hooks twice', again.status === 0 && JSON.stringify(twice.hooks.PreToolUse).split('agents-report').length === 2)
    // The command as somebody would paste it, in whatever shell this system has.
    const home2 = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-agents-home2-'))
    const pasted = spawnSync(setup.command, { shell: true, env: envFor(home2, { TS_AGENTS_NO_AUTOSTART: '1', COMPUTERNAME: 'pasted-box' }), encoding: 'utf8', timeout: 60_000 })
    check('the command works as pasted into a shell: the computer is connected', pasted.status === 0 && pasted.stdout.includes('dashboard: connected') && !!(await mach('pasted-box')), (pasted.stderr || pasted.stdout || String(pasted.error)).slice(-600))

    console.log('\nOne session, through the reporter')
    hook({ ...common, hook_event_name: 'SessionStart', source: 'startup', model: 'claude-opus-5-5' })
    hook({ ...common, hook_event_name: 'UserPromptSubmit', prompt: 'a secret prompt that must not leave the machine' })
    hook({ ...common, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 't1', tool_input: { command: 'rm -rf secret', description: 'Run the tests' } })
    await sleep(1300)
    let s = await session(S)
    check('the session is working', s?.state === 'working', JSON.stringify(s))
    check('…on the project named by its folder', s?.project === 'touchsphere-dashboard')
    check('…showing the tool\'s description, never the command', s?.activity?.label === 'Run the tests' && !JSON.stringify(await view()).includes('rm -rf'))
    check('the prompt never reaches the dashboard', !JSON.stringify(await view()).includes('secret prompt'))
    check('…and it says what it was started from (a terminal)', s?.source === 'terminal', JSON.stringify(s?.source))
    await sleep(Math.max(0, HELLO_GRACE_MS - 1000))
    let st = await statusOf('test-box')
    check('a computer with the hooks but no helper running says what to do about it', st?.reporter === true && st.watcher === false && st.canRun === false && st.problem === P_NO_WATCHER && st.fix === 'connect', JSON.stringify(st))

    hook({ ...common, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 't1', tool_input: {}, tool_response: {} })
    hook({ ...common, hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_use_id: 't2', tool_input: { description: 'Survey the hooks docs', subagent_type: 'Explore' } })
    hook({ ...common, hook_event_name: 'SubagentStart', agent_id: 'ag-1', agent_type: 'Explore' })
    hook({ ...common, hook_event_name: 'PreToolUse', agent_id: 'ag-1', agent_type: 'Explore', tool_name: 'Read', tool_use_id: 't3', tool_input: { file_path: '/repo/docs/hooks.md' } })
    await sleep(1300)
    s = await session(S)
    const sub = s?.subagents[0]
    check('a subagent appears under its session', s?.subagents.length === 1 && sub?.state === 'running', JSON.stringify(s?.subagents))
    check('…labelled with the Agent call\'s description', sub?.label === 'Survey the hooks docs' && sub?.type === 'Explore')
    check('the totals count it', (await view()).totals.subagents === 1)
    check('the tool that finished is kept as the last thing it did', s?.lastActivity?.label === 'Run the tests' && !!s.lastActivity.endedAt, JSON.stringify(s?.lastActivity))

    hook({ ...common, hook_event_name: 'SubagentStop', agent_id: 'ag-1', agent_type: 'Explore' })
    hook({ ...common, hook_event_name: 'PostToolUse', tool_name: 'Agent', tool_use_id: 't2', tool_input: {}, tool_response: { status: 'completed', agentId: 'ag-1', totalToolUseCount: 7 } })
    await sleep(1300)
    s = await session(S)
    check('the subagent finishes', s?.subagents[0]?.state === 'done' && (await view()).totals.subagents === 0, JSON.stringify(s?.subagents))

    console.log('\nWaiting on the user')
    hook({ ...common, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 't4', tool_input: { description: 'Push the branch' } })
    hook({ ...common, hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { description: 'Push the branch' } })
    await sleep(1300)
    s = await session(S)
    let v = await view()
    check('a permission prompt puts the session on "needs you"', s?.state === 'waiting' && s?.waiting?.kind === 'permission' && v.totals.waiting === 1, JSON.stringify(s))
    check('…naming what it wants to do', s?.waiting?.label === 'Push the branch')
    hook({ ...common, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 't4', tool_input: {}, tool_response: {} })
    await sleep(1300)
    check('answering it puts the session back to work', (await session(S))?.state === 'working')
    hook({ ...common, hook_event_name: 'Stop' })
    await sleep(1300)
    check('Stop leaves it idle, waiting for the next prompt', (await session(S))?.state === 'idle')

    console.log('\nThe token and the reporter\'s manners')
    const forged = await fetch(`${base}/api/agents/event`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-agents-token': 'nope' }, body: JSON.stringify({ v: 1, machine: 'evil', ts: 1, hook_event_name: 'SessionStart', session_id: 'x' }) })
    check('a wrong token is refused', forged.status === 401)
    check('…and nothing appears', !(await view()).machines.some(m => m.machine === 'evil'))
    const bad = hook({ ...common, session_id: 'sess-bad', hook_event_name: 'SessionStart' }, { TS_AGENTS_TOKEN: 'nope' })
    check('the reporter still exits 0 when refused', bad.status === 0)
    const down = hook({ ...common, hook_event_name: 'PreToolUse', tool_name: 'Read' }, { TS_AGENTS_URL: 'http://10.255.255.1:9' })
    check('…and when the dashboard is unreachable, within its budget', down.status === 0 && down.ms < 2500, `${down.ms} ms`)
    const junk = spawnSync(process.execPath, [reporter], { input: 'not json', env: envFor(home) })
    check('…and on input it cannot read', junk.status === 0)

    console.log('\nSessions read from their files (the watcher)')
    check('the installer copies the watcher', fs.existsSync(watchScript) && inst.stdout.includes('watcher:'), inst.stdout)
    const projects = path.join(home, '.claude', 'projects', '-home-daniel-canicas')
    fs.mkdirSync(projects, { recursive: true })
    const W = 'file-only-2222'
    const wfile = path.join(projects, `${W}.jsonl`)
    const at = () => new Date().toISOString()
    const line = (o: Record<string, unknown>) => JSON.stringify({ sessionId: W, cwd: '/home/daniel/canicas', timestamp: at(), isSidechain: false, ...o }) + '\n'
    fs.writeFileSync(wfile,
      line({ type: 'user', message: { role: 'user', content: 'a secret prompt from an old session' } }) +
      line({ type: 'assistant', message: { role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'rm -rf secret', description: 'Build the game' } }] } }))
    const old = path.join(projects, 'old-3333.jsonl')
    fs.writeFileSync(old, line({ sessionId: 'old-3333', type: 'user', message: { role: 'user', content: 'hi' } }))
    fs.utimesSync(old, new Date(Date.now() - 8 * 3_600_000), new Date(Date.now() - 8 * 3_600_000))
    // The Claude app's own records, as it keeps them on a computer: one per
    // conversation in its sidebar, whether or not that conversation is open.
    const appDir = path.join(home, 'claude-app')
    const recDir = path.join(appDir, 'claude-code-sessions', 'aaaa-1', 'bbbb-2')
    fs.mkdirSync(recDir, { recursive: true })
    const HOUR = 3_600_000, DAY = 24 * HOUR
    const appRec = (name: string, o: Record<string, unknown>) => fs.writeFileSync(path.join(recDir, `local_${name}.json`), JSON.stringify({ sessionId: `local_${name}`, isArchived: false, ...o }))
    appRec('marbles', { cliSessionId: W, cwd: '/home/daniel/canicas/.wt', originCwd: '/home/daniel/canicas', title: 'Build the marble game', createdAt: Date.now() - 3 * DAY, lastActivityAt: Date.now() - 60_000,
      completedTurns: 4, postTurnSummary: { status_category: 'blocked', needs_action: 'Pick the art style for the marbles' } })
    appRec('shaders', { cliSessionId: 'old-3333', cwd: '/home/daniel/canicas', title: 'Old chat about shaders', createdAt: Date.now() - 9 * HOUR, lastActivityAt: Date.now() - 8 * HOUR, completedTurns: 2, postTurnSummary: { status_category: 'completed' } })
    appRec('helper', { cliSessionId: 'helper-4444', cwd: '/home/daniel', title: 'Local session (from a project)', lastActivityAt: Date.now() - 2 * HOUR, remoteControlSpawn: { ccrSessionId: 'cse_01XXXXXXXXXXXXXXXXXXXXXX', projectThreadChild: true } })
    appRec('away', { cliSessionId: 'archived-5555', cwd: '/home/daniel/canicas', title: 'Put away in the app', lastActivityAt: Date.now() - HOUR, isArchived: true })
    const sessFile = (id: string, ageMs: number, first: string) => {
      const f = path.join(projects, `${id}.jsonl`)
      fs.writeFileSync(f, JSON.stringify({ sessionId: id, cwd: '/home/daniel/canicas', timestamp: new Date(Date.now() - ageMs).toISOString(), isSidechain: false, type: 'user', message: { role: 'user', content: first } }) + '\n')
      fs.utimesSync(f, new Date(Date.now() - ageMs), new Date(Date.now() - ageMs))
    }
    sessFile('term-6666', 3 * DAY, 'a secret question typed in a terminal')
    sessFile('archived-5555', HOUR, 'hi')
    sessFile('ancient-7777', 70 * DAY, 'hi')
    const APP = { TS_AGENTS_APP_DIRS: appDir, TS_AGENTS_CONV_MS: '1500' }
    interface Conv { id: string; title: string; titleFrom: string; cwd?: string; project: string; source: string; helper?: boolean; state?: string; want?: string; turns?: number; createdAt?: number; lastAt: number }
    interface Convs { machines: { machine: string; at: number; rows: Conv[] }[] }
    const convs = () => getJson<Convs>('/api/agents/conversations')
    const convOf = async (machine: string) => (await convs()).machines.find(m => m.machine === machine)
    const dry = spawnSync(process.execPath, [watchScript, '--dry-run'], { env: watchEnv(APP), encoding: 'utf8' })
    check('a dry run says what it would send, and no prompt or command is in it', dry.stdout.includes('"PreToolUse"') && !dry.stdout.includes('secret'), dry.stdout + dry.stderr)
    check('…including the list of every conversation on the computer, by name', dry.stdout.includes('{"conversations":[') && dry.stdout.includes('Build the marble game') && dry.stdout.includes('old-3333'), dry.stdout.slice(-1500))
    check('before a computer has sent its list there is none', (await convs()).machines.length === 0)
    // "run" off for this one: it reads the files and says what it is, and may be handed no chat.
    const watcher = spawn(process.execPath, [watchScript], { env: watchEnv({ TS_AGENTS_RUN: '0', ...APP }), stdio: 'ignore' })
    try {
      await until(async () => !!(await session(W)))
      let w = await session(W)
      check('a session opened before the install shows, from its file', w?.state === 'working' && w?.activity?.label === 'Build the game', JSON.stringify(w))
      check('…on its project', w?.project === 'canicas')
      check('a file untouched for hours is not shown as a session', !(await session('old-3333')))
      await until(async () => (await statusOf('test-box'))?.update === 'current', 25_000)
      st = await statusOf('test-box')
      check('the helper says what it is: this server\'s own version, with Claude Code found and signed in',
        st?.watcher === true && st.update === 'current' && st.claude?.found === true && st.claude.version === '2.1.335' && st.claude.where === 'config' && st.claude.signedIn === true && st.problem === undefined, JSON.stringify(st))
      check('…and with "run" off it is known but takes no chat, and the screen says why', st?.run === false && st.canRun === false && st.why === W_RUN_OFF && st.fix === 'turn-on-run', JSON.stringify(st))
      fs.appendFileSync(wfile,
        line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'ok' }] } }) +
        line({ type: 'assistant', message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] } }))
      check('it follows the file: the turn ends and the session is idle', await until(async () => (await session(W))?.state === 'idle'), JSON.stringify(await session(W)))
      hook({ session_id: W, cwd: '/home/daniel/canicas', hook_event_name: 'UserPromptSubmit', prompt: 'x' })
      await until(async () => (await session(W))?.state === 'working')
      const turns = (await session(W))?.turns
      fs.appendFileSync(wfile, line({ type: 'user', message: { role: 'user', content: 'another prompt' } }) + line({ type: 'assistant', message: { role: 'assistant', stop_reason: 'end_turn', content: [] } }))
      await sleep(2600)
      w = await session(W)
      // The hooks are quicker and know more, so while they talk the file moves nothing…
      check('once the hooks report a session, its file neither counts a turn nor ends one', w?.state === 'working' && w.turns === turns, JSON.stringify(w))
      // …but a Stop hook is sometimes lost, and then the file is the only thing that knows the turn ended.
      check('…until the hooks have stayed silent: then the turn the file saw end is over', await until(async () => (await session(W))?.state === 'idle', LOST_HOOK_MS + 6000) && (await session(W))?.turns === turns, JSON.stringify(await session(W)))
      // Every conversation on the computer, not only the open one.
      check('the helper sends the list of every conversation on its computer', await until(async () => ((await convOf('test-box'))?.rows.length ?? 0) >= 4, 20_000), JSON.stringify(await convs()))
      const cl = (await convOf('test-box'))?.rows ?? []
      const cv = (id: string) => cl.find(c => c.id === id)
      check('…the open one under the name the Claude app\'s sidebar shows, in its own folder, with how its last turn ended',
        cv(W)?.title === 'Build the marble game' && cv(W)?.titleFrom === 'app' && cv(W)?.source === 'app' && cv(W)?.project === 'canicas' && cv(W)?.turns === 4 && cv(W)?.state === 'blocked' && cv(W)?.want === 'Pick the art style for the marbles', JSON.stringify(cv(W)))
      check('…one that was last used hours ago and is no open session', cv('old-3333')?.title === 'Old chat about shaders' && cv('old-3333')?.state === 'done' && !(await session('old-3333')), JSON.stringify(cv('old-3333')))
      check('…one a project thread started on this computer, marked as such and named by its folder, never by the app\'s placeholder',
        cv('helper-4444')?.helper === true && cv('helper-4444')?.title === 'daniel' && cv('helper-4444')?.titleFrom === 'folder', JSON.stringify(cv('helper-4444')))
      check('…and one started in a terminal, which the app has no record of', cv('term-6666')?.source === 'terminal' && cv('term-6666')?.project === 'canicas' && Math.abs(Date.now() - 3 * DAY - (cv('term-6666')?.lastAt ?? 0)) < 60_000, JSON.stringify(cv('term-6666')))
      check('a computer that sends no prompts names that one by its folder: what was typed stays on it', cv('term-6666')?.title === 'canicas' && cv('term-6666')?.titleFrom === 'folder' && !JSON.stringify(await convs()).includes('secret'), JSON.stringify(cv('term-6666')))
      check('one archived in the app is not on the list, and neither is one untouched for months', !cv('archived-5555') && !cv('ancient-7777'), JSON.stringify(cl.map(c => c.id)))
      check('the list is newest first', cl.map(c => c.lastAt).every((t, i, a) => i === 0 || a[i - 1]! >= t) && cl[0]?.id === W, JSON.stringify(cl.map(c => [c.id, c.lastAt])))
      sessFile('fresh-8888', 5000, 'x')
      check('a new conversation joins the list by itself', await until(async () => !!(await convOf('test-box'))?.rows.some(c => c.id === 'fresh-8888'), 25_000), JSON.stringify((await convOf('test-box'))?.rows.map(c => c.id)))
      const second = spawnSync(process.execPath, [watchScript], { env: watchEnv(), timeout: 5000 })
      check('a second watcher exits at once', second.status === 0)
    } finally { watcher.kill() }
    // The session files written for the list were recent enough to be read as open sessions too.
    for (const id of [W, 'fresh-8888', 'archived-5555']) await fetch(`${base}/api/agents/sessions/${encodeURIComponent('test-box:' + id)}`, { method: 'DELETE' })

    console.log('\nA project thread')
    const T = { session_id: 'thread-1', cwd: '/home/user/smart-calendar', transcript_path: '/x' }
    hook({ ...T, hook_event_name: 'SessionStart', source: 'startup' })
    hook({ ...T, hook_event_name: 'UserPromptSubmit', prompt: 'x' })
    hook({ ...T, hook_event_name: 'PreToolUse', tool_name: 'mcp__hearthbot__rename_thread', tool_use_id: 'r1', tool_input: { title: 'Fix the weather card' } })
    await sleep(300)
    const th = await session('thread-1')
    check('its title comes from rename_thread', th?.title === 'Fix the weather card' && th.titleFrom === 'thread', JSON.stringify(th))
    hook({ ...T, hook_event_name: 'PreToolUse', tool_name: 'mcp__hearthbot__request_decision', tool_use_id: 'd1', tool_input: { question: 'Merge PR 52 now?' } })
    hook({ ...T, hook_event_name: 'PostToolUse', tool_name: 'mcp__hearthbot__request_decision', tool_use_id: 'd1', tool_input: {} })
    hook({ ...T, hook_event_name: 'Stop' })
    await sleep(300)
    const asked = await session('thread-1')
    check('a decision card holds it at waiting through the Stop', asked?.state === 'waiting' && asked.waiting?.kind === 'decision' && asked.waiting.label === 'Merge PR 52 now?', JSON.stringify(asked))
    hook({ ...T, hook_event_name: 'UserPromptSubmit', prompt: 'yes' })
    hook({ ...T, hook_event_name: 'Stop' })
    await sleep(300)
    const v2 = await view()
    check('the answer clears it, and a finished turn counts as your turn', (await session('thread-1'))?.state === 'idle' && v2.totals.yourTurn >= 1, JSON.stringify(v2.totals))
    await fetch(`${base}/api/agents/sessions/${encodeURIComponent('test-box:thread-1')}`, { method: 'DELETE' })

    console.log('\nWhat was asked and what Claude answered: the conversation log, through the reporter')
    const cfgFile = path.join(home, '.touchsphere', 'agents.json')
    const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'))
    check('the installer turned prompts off when asked, and running chats on', cfg.prompts === false && cfg.run === true, JSON.stringify(cfg))
    // autoUpdate off: were a script edited while this runs, the watcher would fetch the installer and restart itself.
    fs.writeFileSync(cfgFile, JSON.stringify({ ...cfg, prompts: true, autoUpdate: false }))
    const P = { session_id: 'prompted-1', cwd: '/home/daniel/canicas', transcript_path: '/x' }
    hook({ ...P, hook_event_name: 'SessionStart', source: 'startup' })
    hook({ ...P, hook_event_name: 'UserPromptSubmit', prompt: 'Fix the login page\nand add a test for it' })
    await sleep(1300)
    const ps = await session('prompted-1')
    check('a session from a computer that sends text counts what is kept, and is named by its first line', ps?.log === 1 && ps.title === 'Fix the login page' && ps.titleFrom === 'prompt', JSON.stringify(ps))
    check('…and the board carries the first line of what was last asked, never the rest', ps?.lastPrompt?.text === 'Fix the login page' && !JSON.stringify(await view()).includes('add a test for it'))
    const pkey = ps?.key ?? 'test-box:prompted-1'
    const logs = await getJson<{ sessions: { key: string; count: number; latest: { role: string; text: string } }[] }>('/api/agents/log')
    check('the log list has it', logs.sessions.some(l => l.key === pkey && l.latest.role === 'you' && l.latest.text.includes('add a test for it')), JSON.stringify(logs))
    check('…and so does the session\'s own log', (await logOf(pkey)).log.entries?.length === 1, JSON.stringify(await logOf(pkey)))
    await fetch(`${base}/api/agents/event`, { method: 'POST', headers: H,
      body: JSON.stringify({ v: 1, ts: Date.now(), machine: 'test-box', ...P, hook_event_name: 'UserPromptSubmit', prompt: 'Fix the login page\nand add a test for it', prompt_replay: true, via: 'transcript' }) })
    check('a prompt seen again (a watcher re-reading a file) is not stored twice', (await logOf(pkey)).log.entries.length === 1)
    hook({ ...P, hook_event_name: 'Stop', last_assistant_message: 'The login page is fixed.\n\nI added a test that signs in with a wrong password.' })
    await sleep(1300)
    const pl = (await logOf(pkey)).log
    check('Claude\'s final message of the turn is kept after it, as Claude\'s', pl.entries.length === 2 && pl.entries[0]?.role === 'you' && pl.entries[1]?.role === 'claude' && pl.entries[1].text.includes('wrong password'), JSON.stringify(pl))
    check('…and its start is on the board', (await session('prompted-1'))?.lastSaid?.text.startsWith('The login page is fixed.') === true)
    hook({ ...P, hook_event_name: 'SessionEnd', reason: 'other' })
    await fetch(`${base}/api/agents/sessions/${encodeURIComponent(pkey)}`, { method: 'DELETE' })
    const after = await getJson<{ sessions: { key: string }[] }>('/api/agents/log')
    check('an ended, dismissed session\'s log is still there to read', after.sessions.some(l => l.key === pkey))

    console.log('\nChats, through the watcher: a prompt sent from the dashboard to a computer')
    const noPc = await newJob({ request: 'hello', machine: 'nobody-pc' })
    check('a chat for a computer that is not connected is refused with a sentence', noPc.status === 400 && /No computer called nobody-pc is connected/.test(((await noPc.json()) as { error: string }).error))
    const claimNoToken = await fetch(`${base}/api/agents/jobs/claim`, { method: 'POST', headers: J, body: JSON.stringify({ machine: 'test-box' }) })
    check('a computer asking for work without the token is refused', claimNoToken.status === 401)
    // The earlier section's session files would come back as rows with a new watcher.
    fs.rmSync(path.join(home, '.claude', 'projects'), { recursive: true, force: true })
    const runnerProc = spawn(process.execPath, [watchScript], { env: watchEnv(), stdio: 'ignore' })
    try {
      check('the watcher asks for work, so the computer is listed as listening and able to take a chat',
        await until(async () => { const x = await statusOf('test-box'); return !!x && x.listening && x.canRun && x.run === true && x.prompts === true }, 30_000), JSON.stringify(await statusOf('test-box')))
      st = await statusOf('test-box')
      // Only the stand-in may ever be started: with any other Claude Code found, no chat is sent.
      const safe = st?.claude?.found === true && fs.existsSync(st.claude.path ?? '') && fs.realpathSync(st.claude.path ?? '') === fs.realpathSync(fake)
      check('…and the Claude Code it found is the one it was told about', safe, JSON.stringify(st?.claude))
      if (safe) {
        const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-job-cwd-'))
        const j1 = await (await newJob({ request: 'Check the build', machine: 'test-box', cwd: work })).json() as Job
        check('a chat is queued for that computer, as typed', !!j1.id && j1.state === 'queued', JSON.stringify(j1))
        check('the computer runs it in Claude Code and the answer comes back', await until(async () => (await job(j1.id))?.state === 'done', 20_000), JSON.stringify(await job(j1.id)))
        const d1 = (await fullJob(j1.id))
        check('…with the prompt sent on stdin, in the folder asked for', d1.result === `Looked at: Check the build in ${fs.realpathSync(work)}` || d1.result === `Looked at: Check the build in ${work}`, d1.result ?? d1.error)
        check('…in the session the dashboard chose for it, with its cost', !!j1.sessionId && d1.sessionId === j1.sessionId && d1.costUsd === 0.02, JSON.stringify(d1))
        check('…and what it did on the way was reported: the tool\'s description, never the command',
          d1.progress?.step === 'Bash · List the build logs' && d1.progress.steps === 1 && d1.claudeVersion === '2.1.335' && !JSON.stringify(d1).includes('secret-file'), JSON.stringify(d1.progress))
        const r1 = await act(j1.id, 'reply', { request: 'And the tests?' })
        check('a reply continues Claude\'s session on that computer', r1.status === 200 &&
          await until(async () => (await job(r1.body.id))?.state === 'done', 20_000) && /^Looked at: And the tests\? in .* \(continued\)$/.test((await fullJob(r1.body.id)).result ?? ''), JSON.stringify(await job(r1.body.id ?? '')))
        const j2 = await (await newJob({ request: 'make the corner orange', machine: 'test-box', write: true })).json() as Job
        check('a write-up with no language model still sends the words as they were, and says why', await until(async () => { const j = await fullJob(j2.id); return j.state === 'done' && j.prompt === 'make the corner orange' && !!j.why }, 30_000), JSON.stringify(await fullJob(j2.id)))
        const j3 = await (await newJob({ request: 'x', machine: 'test-box', cwd: '/no/such/folder' })).json() as Job
        check('a folder the computer does not have fails the chat with a sentence', await until(async () => { const j = await job(j3.id); return j?.state === 'failed' && /does not exist/.test(j.error ?? '') }, 20_000), JSON.stringify(await job(j3.id)))
        const j5 = await (await newJob({ request: 'sleep until stopped', machine: 'test-box' })).json() as Job
        check('a long chat shows as running, with its computer busy', await until(async () => (await job(j5.id))?.state === 'running' && (await statusOf('test-box'))?.busy === j5.id, 20_000), JSON.stringify(await job(j5.id)))
        await sleep(1200)
        const stop = await act(j5.id, 'cancel')
        check('stopping it is passed on, the computer stops Claude Code and says so', stop.body.stopping === true &&
          await until(async () => (await job(j5.id))?.state === 'cancelled', 25_000) && (await statusOf('test-box'))?.busy === undefined, JSON.stringify(await job(j5.id)))
      }
      const dl = await fetch(`${base}/api/agents/jobs/download/${'a'.repeat(40)}`, { method: 'POST' })
      check('the download button says when qBittorrent is not set up', dl.status === 404)
    } finally { runnerProc.kill() }
    await sleep(300)
    const j4 = await (await newJob({ request: 'later', machine: 'test-box' })).json() as Job
    const c4 = (await act(j4.id, 'cancel')).body
    check('a chat nobody has picked up can be cancelled', c4.state === 'cancelled', JSON.stringify(c4))
    check('…and removed', (await fetch(`${base}/api/agents/jobs/${j4.id}`, { method: 'DELETE' })).ok && !(await jobs()).some(j => j.id === j4.id))
    const relPub = await fetch(`${pub}/api/agents/jobs`)
    check('chats are not on the public listener', relPub.status === 404)

    console.log('\nEnding')
    hook({ ...common, hook_event_name: 'SessionEnd', reason: 'prompt_input_exit' })
    await sleep(1300)
    v = await view()
    check('the session ends and leaves the counts', (await session(S))?.state === 'ended' && v.totals.sessions === 0, JSON.stringify(v.machines.flatMap(m => m.sessions.map(x => `${x.key} ${x.state}`))))
    const key = (await session(S))?.key ?? `test-box:${S}`
    const del = await fetch(`${base}/api/agents/sessions/${encodeURIComponent(key)}`, { method: 'DELETE' })
    check('it can be dismissed', del.ok && !(await session(S)))
    check('…leaving the computer listed', (await view()).machines.some(m => m.machine === 'test-box'))
    const gone = await fetch(`${base}/api/agents/machines/TEST-BOX`, { method: 'DELETE' })
    check('a computer can be forgotten, whatever case its name is typed in', gone.ok && !(await view()).machines.some(m => m.machine === 'test-box'))

    console.log('\nThe public, events-only listener (for Tailscale Funnel)')
    const pubPost = (t: string) => fetch(`${pub}/api/agents/event`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-agents-token': t },
      body: JSON.stringify({ v: 1, ts: Date.now(), machine: 'cloud', session_id: 'C1', hook_event_name: 'SessionStart', cwd: '/home/user/x', remote: true, rv: REPORT_RV, platform: 'linux', entrypoint: 'remote_projects' }),
    })
    check('takes an event with the token, in the current shape', (await pubPost(token)).ok && (await session('C1', 'cloud'))?.source === 'cloud')
    check('refuses an event without it', (await pubPost('nope')).status === 401)
    check('serves the reporter', (await fetch(`${pub}/api/agents/agents-report.cjs`)).ok)
    const cloud = await statusOf('cloud')
    check('where cloud sessions report from is never a place to send a chat, and the screen says so', cloud?.canRun === false && /needs one of your computers/.test(cloud.why ?? '') && cloud.problem === undefined, JSON.stringify(cloud))
    for (const p of ['/api/agents', '/api/agents/setup', '/api/agents/log', '/api/agents/jobs', '/api/agents/manifest', '/api/agents/agents-watch.cjs', '/api/agents/sessions/x', '/api/weather', '/', '/api/system/version']) {
      const r = await fetch(`${pub}${p}`, { method: p.includes('sessions') ? 'DELETE' : 'GET' })
      check(`answers nothing else (${p} → ${r.status})`, r.status === 404)
    }
    for (const p of ['/api/agents/jobs/claim', '/api/agents/jobs/0123456789abcdef/progress', '/api/agents/jobs/0123456789abcdef/result', '/api/agents/jobs']) {
      const r = await fetch(`${pub}${p}`, { method: 'POST', headers: H, body: JSON.stringify({ machine: 'cloud', request: 'x' }) })
      check(`…and nothing can ask for work or answer for a computer there, even with the token (POST ${p} → ${r.status})`, r.status === 404)
    }
    await fetch(`${base}/api/agents/machines/cloud`, { method: 'DELETE' })

    // ── from here on: the server's rules, by plain HTTP ──────────────────────
    //
    // The two shapes a computer speaks. v2 is what the scripts this server
    // serves send; v1 is what the first ones send (three PCs still run them):
    // no versions, no word of Claude Code, a claim that is a name and folders.

    const send = async (machine: string, e: Record<string, unknown>) =>
      (await fetch(`${base}/api/agents/event`, { method: 'POST', headers: H, body: JSON.stringify({ v: 1, ts: Date.now(), machine, ...e }) })).status
    const claim = async (b: Record<string, unknown>) =>
      (await (await fetch(`${base}/api/agents/jobs/claim`, { method: 'POST', headers: H, body: JSON.stringify(b) })).json()) as Claim
    const APP_CLAUDE = 'C:\\Users\\me\\AppData\\Local\\Claude-Data\\claude_x\\claude-code\\2.1.335\\abc\\claude.exe'
    /** A current watcher's claim. `claude` and `caps` are merged over a healthy computer's. */
    const claimV2 = (machine: string, over: { caps?: Record<string, unknown>; claude?: Record<string, unknown>; [k: string]: unknown } = {}) => {
      const { caps, claude, ...top } = over
      return claim({
        machine, v: 2, rv: WATCH_RV, reportRv: REPORT_RV, platform: 'win32', node: 'v24.18.0',
        caps: { prompts: true, run: true, autoUpdate: true, runMode: 'auto', ...caps,
          claude: { found: true, version: '2.1.335', where: 'desktop', path: APP_CLAUDE, signedIn: true, ...claude } },
        folders: ['C:\\Users\\me\\proj'], ...top,
      })
    }
    const progress = (id: string, b: Record<string, unknown>) => fetch(`${base}/api/agents/jobs/${id}/progress`, { method: 'POST', headers: H, body: JSON.stringify(b) })
    const result = (id: string, b: Record<string, unknown>) => fetch(`${base}/api/agents/jobs/${id}/result`, { method: 'POST', headers: H, body: JSON.stringify(b) })
    const PC = 'pc-current'
    const CWD = 'C:\\Users\\me\\proj'
    /** An event from the hooks of a current install, and one from its watcher reading the session file. */
    const E = (id: string, e: Record<string, unknown>, machine = PC) => send(machine, { session_id: id, cwd: CWD, rv: REPORT_RV, platform: 'win32', ...e })
    const F = (id: string, e: Record<string, unknown>, machine = PC) => send(machine, { session_id: id, cwd: CWD, rv: WATCH_RV, platform: 'win32', via: 'transcript', ...e })
    const row = (id: string, machine = PC) => session(id, machine)

    console.log('\nComputers: what each one\'s helper says about it')
    // The scripts are files in this checkout and may have been saved since the
    // test began, so "this server's version" is asked for again here: the checks
    // below are about what a current and an older helper are told, not about
    // which bytes were on disk a minute ago.
    manifest = (await getJson<{ files: Record<string, string> }>('/api/agents/manifest')).files
    WATCH_RV = manifest['agents-watch.cjs'] ?? ''
    REPORT_RV = manifest['agents-report.cjs'] ?? ''
    await claimV2('pc-off')                                 // heard once, then nothing: checked at the end of this section
    const offAt = Date.now()
    await send('pc-hello', { hook_event_name: 'Connected', session_id: 'install', rv: manifest['install.cjs'], platform: 'win32' })
    const helloAt = Date.now()
    st = await statusOf('pc-hello')
    check('a computer that has only just been connected is listed, with nothing to do about it yet',
      !!st && st.canRun === false && st.problem === undefined && st.why === 'Just connected. Its helper has not said hello yet.' && st.update === 'unknown' && st.platform === 'win32', JSON.stringify(st))

    await send('pc-hooks', { hook_event_name: 'SessionStart', session_id: 'h1', cwd: CWD })                 // the first reporter: no version
    st = await statusOf('pc-hooks')
    check('hooks but no helper: it shows sessions and cannot take a chat, with the sentence that says what to do',
      st?.reporter === true && st.watcher === false && st.listening === false && st.canRun === false && st.problem === P_NO_WATCHER && st.why === P_NO_WATCHER && st.fix === 'connect', JSON.stringify(st))
    check('…and a session from a computer that sends no text keeps no log', (await session('h1', 'pc-hooks'))?.log === 0 && (await session('h1', 'pc-hooks'))?.source === undefined)

    await send('LOKLO_V1', { hook_event_name: 'Connected', session_id: 'install', via: 'transcript' })       // the first watcher's hello
    const cv1 = await claim({ machine: 'LOKLO_V1', folders: ['C:\\Users\\me\\old-proj'] })
    check('the first watcher\'s claim (a name and folders) is answered as before, plus the versions this server serves',
      cv1.job === null && cv1.cancel === undefined && cv1.latest?.['agents-watch.cjs'] === WATCH_RV && cv1.latest['agents-report.cjs'] === REPORT_RV && cv1.latest['install.cjs'] === manifest['install.cjs'], JSON.stringify(cv1))
    st = await statusOf('LOKLO_V1')
    check('…and its computer can take a chat, and is marked as an older version with the sentence for it',
      st?.watcher === true && st.listening === true && st.canRun === true && st.update === 'old' && st.problem === P_OLD && st.fix === 'connect' && st.folders[0] === 'C:\\Users\\me\\old-proj', JSON.stringify(st))

    await claimV2(PC)
    st = await statusOf(PC)
    check('a current helper with Claude Code in the Claude app, signed in: current, can run, nothing to do',
      st?.update === 'current' && st.canRun === true && st.listening === true && st.watcher === true && st.problem === undefined && st.why === undefined && st.fix === undefined &&
      st.claude?.version === '2.1.335' && st.claude.where === 'desktop' && st.claude.signedIn === true && st.claude.path === APP_CLAUDE &&
      st.prompts === true && st.run === true && st.autoUpdate === true && st.platform === 'win32' && st.folders[0] === CWD, JSON.stringify(st))
    await claimV2('PC-CURRENT')
    const same = (await view()).machines.filter(m => m.machine.toLowerCase() === PC)
    check('a computer is one computer however its name is cased, shown as it first reported', same.length === 1 && same[0].machine === PC, JSON.stringify(same.map(m => m.machine)))

    await claimV2('pc-stale', { rv: 'aaaaaaaaaaaa' })
    st = await statusOf('pc-stale')
    check('a helper that is not this server\'s version, but updates itself, is "updating" for a while: no problem yet', st?.update === 'updating' && st.problem === undefined && st.canRun === true, JSON.stringify(st))
    await claimV2('pc-stale', { rv: 'aaaaaaaaaaaa', caps: { autoUpdate: false } })
    st = await statusOf('pc-stale')
    check('…and one that will not update itself is an older version (it can still run)', st?.update === 'old' && st.problem === P_OLD && st.fix === 'connect' && st.canRun === true && st.autoUpdate === false, JSON.stringify(st))

    await claimV2('pc-noclaude', { claude: { found: false, version: undefined, where: undefined, path: undefined, signedIn: null, error: 'It was looked for on the PATH and in the Claude app\'s own folder.' } })
    st = await statusOf('pc-noclaude')
    check('no Claude Code on it: cannot run, with the sentence that says what to install', st?.canRun === false && st.problem === P_NO_CLAUDE && st.why === P_NO_CLAUDE && st.fix === 'install-claude' && st.claude?.found === false, JSON.stringify(st))

    await claimV2('pc-signin', { claude: { signedIn: false, path: 'C:\\x\\claude.exe', where: 'path' } })
    st = await statusOf('pc-signin')
    check('Claude Code not signed in: cannot run, with the exact command to run there', st?.canRun === false && st.problem === P_SIGN_IN('C:\\x\\claude.exe') && st.why === st.problem && st.fix === 'signin', JSON.stringify(st))

    await claimV2('pc-runoff', { caps: { run: false } })
    st = await statusOf('pc-runoff')
    check('"run" off: cannot run and the screen says why, but nothing is wrong with it', st?.canRun === false && st.why === W_RUN_OFF && st.problem === undefined && st.fix === 'turn-on-run' && st.update === 'current', JSON.stringify(st))

    await sleep(Math.max(0, HELLO_GRACE_MS + 200 - (Date.now() - helloAt)))
    st = await statusOf('pc-hello')
    check('a computer whose helper never said hello after the install is told to connect again', st?.problem === P_NO_WATCHER && st.fix === 'connect' && st.canRun === false, JSON.stringify(st))
    if (!SERVE) {
      await sleep(Math.max(0, LISTENING_MS + 300 - (Date.now() - offAt)))
      st = await statusOf('pc-off')
      check('a computer that has stopped asking is off or asleep: nothing to do, and a chat sent now waits',
        st?.listening === false && st.canRun === true && st.problem === undefined && st.why === 'Off or asleep: last heard a moment ago. A chat sent now waits until it is back.', JSON.stringify(st))
    }

    console.log('\nSessions: what they are called')
    const WAKE = '<wake reason="mention" current-time="2026-12-06T10:00:00Z"><message from="Daniel" id="cmsg_1">Fix the stuck Sonarr imports. They have been failing since Monday.</message></wake>'
    await E('t-wake', { hook_event_name: 'UserPromptSubmit', prompt: WAKE, entrypoint: 'claude-desktop' })
    let r = await row('t-wake')
    check('a prompt wrapped by the Claude app is named by the words inside it', r?.title === 'Fix the stuck Sonarr imports' && r.titleFrom === 'prompt', JSON.stringify(r?.title))
    check('…and "last asked" is its first line, wrapper off', r?.lastPrompt?.text === 'Fix the stuck Sonarr imports. They have been failing since Monday.', JSON.stringify(r?.lastPrompt))
    await E('t-rem', { hook_event_name: 'UserPromptSubmit', prompt: '<system-reminder>\nCodebase and user instructions are shown below.\n</system-reminder>\nMake the weather card show the hourly forecast' })
    check('a reminder riding in front of a prompt is not its name', (await row('t-rem'))?.title === 'Make the weather card show the hourly forecast', JSON.stringify((await row('t-rem'))?.title))
    await E('t-md', { hook_event_name: 'UserPromptSubmit', prompt: '## **Plan** for the `agents` corner\n- first the server' })
    check('markdown marks come off', (await row('t-md'))?.title === 'Plan for the agents corner', JSON.stringify((await row('t-md'))?.title))
    const LONG = 'Please go through every route in the server and make sure that each one of them answers with a plain sentence when something goes wrong instead of a stack trace or an empty reply'
    await E('t-long', { hook_event_name: 'UserPromptSubmit', prompt: LONG })
    const lt = (await row('t-long'))?.title ?? ''
    check('a long line is cut at a word, with an ellipsis', lt.length <= 80 && lt.length > 40 && lt.endsWith('…') && LONG.startsWith(lt.slice(0, -1)) && LONG[lt.length - 1] === ' ', JSON.stringify(lt))
    await E('t-bare', { hook_event_name: 'UserPromptSubmit', prompt: '<wake reason="timer" current-time="2026-12-06T10:00:00Z"></wake>' })
    r = await row('t-bare')
    check('a prompt that is only a wrapper names nothing: no title rather than a useless one', !!r && r.title === undefined && r.titleFrom === undefined && r.lastPrompt === undefined, JSON.stringify(r))

    await E('t-rank', { hook_event_name: 'UserPromptSubmit', prompt: 'Tidy the settings sheet' })
    await E('t-rank', { hook_event_name: 'UserPromptSubmit', prompt: 'And now the keyboard' })
    r = await row('t-rank')
    check('the first prompt names a session; later ones only move "last asked"', r?.title === 'Tidy the settings sheet' && r.titleFrom === 'prompt' && r.lastPrompt?.text === 'And now the keyboard', JSON.stringify(r))
    await E('t-rank', { hook_event_name: 'PreToolUse', tool_name: 'mcp__hearthbot__rename_thread', tool_use_id: 'r1', tool_label: 'Settings sheet cleanup' })
    r = await row('t-rank')
    check('a thread\'s own rename beats the prompt', r?.title === 'Settings sheet cleanup' && r.titleFrom === 'thread', JSON.stringify(r?.title))
    await F('t-rank', { hook_event_name: 'TitleChanged', session_title: 'Clean up the settings sheet', title_from: 'app' })
    r = await row('t-rank')
    check('the Claude app\'s sidebar title beats that', r?.title === 'Clean up the settings sheet' && r.titleFrom === 'app', JSON.stringify(r?.title))
    await F('t-rank', { hook_event_name: 'TitleChanged', session_title: 'Local session (from a project)', title_from: 'app' })
    check('…but never its placeholder', (await row('t-rank'))?.title === 'Clean up the settings sheet')
    await E('t-rank', { hook_event_name: 'PostToolUse', tool_name: 'mcp__hearthbot__rename_thread', tool_use_id: 'r1', session_title: 'settings-cleanup' })
    r = await row('t-rank')
    check('the name the session was given beats everything', r?.title === 'settings-cleanup' && r.titleFrom === 'name', JSON.stringify(r?.title))
    await F('t-rank', { hook_event_name: 'TitleChanged', session_title: 'Something else', title_from: 'app' })
    await E('t-rank', { hook_event_name: 'PreToolUse', tool_name: 'mcp__hearthbot__rename_thread', tool_use_id: 'r2', tool_label: 'Another rename' })
    check('…and a lesser source never replaces a better one', (await row('t-rank'))?.title === 'settings-cleanup')

    await F('t-parked', { hook_event_name: 'TitleChanged', session_title: 'Fix stuck Sonarr and Radarr imports', title_from: 'app' })
    check('a title alone is not a session: no row', !(await row('t-parked')))
    await E('t-parked', { hook_event_name: 'SessionStart', entrypoint: 'claude-desktop' })
    r = await row('t-parked')
    check('…but it is kept for the row that session\'s first event makes', r?.title === 'Fix stuck Sonarr and Radarr imports' && r.titleFrom === 'app', JSON.stringify(r))

    await E('s-cli', { hook_event_name: 'SessionStart', entrypoint: 'cli' })
    await E('s-vsc', { hook_event_name: 'SessionStart', entrypoint: 'claude-vscode' })
    await E('s-sdk', { hook_event_name: 'SessionStart', entrypoint: 'sdk-cli' })
    await send(PC, { session_id: 's-v1', cwd: CWD, hook_event_name: 'SessionStart' })
    check('what a session was started from is on its row: the Claude app, a terminal, VS Code, a script',
      (await row('t-wake'))?.source === 'app' && (await row('s-cli'))?.source === 'terminal' && (await row('s-vsc'))?.source === 'vscode' && (await row('s-sdk'))?.source === 'script' && (await row('s-v1'))?.source === undefined)

    console.log('\nSessions: what is known about them, and whose turn it is')
    const before = (await view()).totals
    await E('k-1', { hook_event_name: 'SessionStart', entrypoint: 'cli' })
    r = await row('k-1'); v = await view()
    check('a session that has only been opened is listed as "nothing heard yet", and is nobody\'s turn',
      r?.state === 'idle' && r.known === false && v.totals.sessions === before.sessions + 1 && v.totals.yourTurn === before.yourTurn, JSON.stringify({ r, t: v.totals, before }))
    await E('k-1', { hook_event_name: 'UserPromptSubmit', prompt: 'Why is the build red?' })
    await E('k-1', { hook_event_name: 'Stop', said: 'The lint step fails.' })
    r = await row('k-1'); v = await view()
    check('once it has answered a prompt it is known, and it is your turn', r?.state === 'idle' && r.known === true && v.totals.yourTurn === before.yourTurn + 1, JSON.stringify({ r, t: v.totals }))

    await E('a-1', { hook_event_name: 'UserPromptSubmit', prompt: 'Find out why the import fails' })
    await E('a-1', { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'b1', tool_label: 'Query the Sonarr queue' })
    await F('a-1', { hook_event_name: 'AssistantText', note: 'Let me check the queue first.' })
    r = await row('a-1')
    check('a working session shows the tool in flight and what Claude wrote beside it', r?.state === 'working' && r.activity?.label === 'Query the Sonarr queue' && r.note?.text === 'Let me check the queue first.', JSON.stringify(r))
    await E('a-1', { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 'b1' })
    r = await row('a-1')
    check('a finished tool stays as the last thing it did', r?.activity === undefined && r?.lastActivity?.label === 'Query the Sonarr queue' && (r.lastActivity.endedAt ?? 0) > 0, JSON.stringify(r))
    await E('a-1', { hook_event_name: 'Stop', said: `The import fails because the file is mislabelled. ${'x'.repeat(600)}`, said_at: Date.now() })
    r = await row('a-1')
    check('when the turn ends the board has the start of what Claude concluded, and the note is gone',
      r?.state === 'idle' && r.note === undefined && (r.lastSaid?.text.length ?? 999) <= 400 && r.lastSaid?.text.startsWith('The import fails because') === true && r.lastSaid.text.endsWith('…') && r.lastActivity?.label === 'Query the Sonarr queue', JSON.stringify(r))

    await E('q-1', { hook_event_name: 'UserPromptSubmit' })
    await E('q-1', { hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', tool_use_id: 'q', tool_input: { questions: [{ question: 'Which database should the importer write to?' }] } })
    r = await row('q-1')
    check('a question Claude asks is what the row waits on, in its own words', r?.state === 'waiting' && r.waiting?.kind === 'question' && r.waiting.label === 'Which database should the importer write to?', JSON.stringify(r?.waiting))
    await E('n-1', { hook_event_name: 'UserPromptSubmit' })
    await E('n-1', { hook_event_name: 'Notification', notification_type: 'permission_prompt', title: 'Claude needs your permission to use Bash' })
    r = await row('n-1')
    check('a notification\'s title is shown when it has no message', r?.state === 'waiting' && r.waiting?.kind === 'permission' && r.waiting.message === 'Claude needs your permission to use Bash', JSON.stringify(r?.waiting))

    console.log('\nThe session file against the hooks')
    await F('f-1', { hook_event_name: 'UserPromptSubmit', entrypoint: 'claude-desktop' })
    await F('f-1', { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_use_id: 'x', tool_label: 'App.tsx' })
    const f1 = await row('f-1')
    await F('f-1', { hook_event_name: 'Stop' })
    check('a session known only from its file follows the file, at once', f1?.state === 'working' && f1.activity?.label === 'App.tsx' && (await row('f-1'))?.state === 'idle', JSON.stringify(f1))
    await E('x-1', { hook_event_name: 'SessionStart' })
    await E('x-1', { hook_event_name: 'UserPromptSubmit', prompt: 'Refactor the queue' })
    await F('x-1', { hook_event_name: 'UserPromptSubmit', prompt: 'Refactor the queue' })
    await F('x-1', { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'f1', tool_label: 'from the file' })
    r = await row('x-1')
    check('the file of a session the hooks report counts nothing and moves nothing', r?.state === 'working' && r.turns === 1 && r.tools === 0 && r.activity === undefined, JSON.stringify(r))
    await F('x-1', { hook_event_name: 'UserPromptSubmit', prompt: 'An earlier prompt, typed before this server knew the session', prompt_replay: true, prompt_at: Date.now() - 600_000 })
    r = await row('x-1')
    const xl = (await logOf(`${PC}:x-1`)).log
    check('…except for what only the file knows: a prompt from before, into the log', r?.turns === 1 && r.lastPrompt?.text === 'Refactor the queue' && xl.entries?.[0]?.text.startsWith('An earlier prompt') === true && xl.entries.length === 2, JSON.stringify(xl))
    await F('x-1', { hook_event_name: 'Stop', said: 'Done: the queue is refactored.' })
    r = await row('x-1')
    check('…and what Claude said. The turn\'s end is not taken while the hooks are talking', r?.state === 'working' && r.lastSaid?.text === 'Done: the queue is refactored.', JSON.stringify(r))
    await E('x-1', { hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_use_id: 'e1', tool_label: 'queue.ts' })
    await sleep(LOST_HOOK_MS + 700)
    r = await row('x-1')
    check('…and is forgotten when the hooks spoke after it: the session is still working', r?.state === 'working' && r.activity?.label === 'queue.ts', JSON.stringify(r))
    await F('x-1', { hook_event_name: 'Stop', said: 'All done now.' })
    r = await row('x-1')
    check('a turn the file saw end, with the hooks silent meanwhile, is over (a lost Stop hook)', r?.state === 'idle' && r.lastSaid?.text === 'All done now.', JSON.stringify(r))
    await E('x-1', { hook_event_name: 'UserPromptSubmit', prompt: 'One more thing' })
    await F('x-1', { hook_event_name: 'Stop', said: 'That is done too.' })
    const parked = await row('x-1')
    check('one read while the hooks were still talking waits, and counts once they have stayed silent',
      parked?.state === 'working' && await until(async () => (await row('x-1'))?.state === 'idle', LOST_HOOK_MS + 3000), JSON.stringify(await row('x-1')))

    console.log('\nAn ended session stays ended; clocks')
    await E('e-1', { hook_event_name: 'SessionStart' })
    await E('e-1', { hook_event_name: 'UserPromptSubmit', prompt: 'Ship it' })
    await E('e-1', { hook_event_name: 'SessionEnd', reason: 'prompt_input_exit' })
    await E('e-1', { hook_event_name: 'Stop', said: 'Shipped.' })                 // lost the race with its own SessionEnd
    await E('e-1', { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 'z' })
    await F('e-1', { hook_event_name: 'UserPromptSubmit', prompt: 'Ship it', prompt_replay: true })
    await F('e-1', { hook_event_name: 'TitleChanged', session_title: 'Ship the release', title_from: 'app' })
    r = await row('e-1')
    check('a Stop, a tool result, a re-read prompt and a title after the end do not bring it back', r?.state === 'ended' && !!r.endedAt, JSON.stringify(r))
    check('…though what they say is kept', r?.lastSaid?.text === 'Shipped.' && r.title === 'Ship the release', JSON.stringify(r))
    await E('e-1', { hook_event_name: 'UserPromptSubmit', prompt: 'Actually, one more change' })
    r = await row('e-1')
    check('a new prompt does', r?.state === 'working' && r.endedAt === undefined, JSON.stringify(r))
    await E('never-seen', { hook_event_name: 'SessionEnd' })
    check('the end of a session never seen is not a row', !(await row('never-seen')))
    await E('c-1', { hook_event_name: 'UserPromptSubmit', ts: Date.now() + 3_600_000 })
    await E('c-1', { hook_event_name: 'Stop' })
    check('a computer whose clock runs an hour ahead does not freeze its sessions', (await row('c-1'))?.state === 'idle', JSON.stringify(await row('c-1')))
    const t0 = Date.now()
    await E('c-2', { hook_event_name: 'UserPromptSubmit', ts: t0 })
    await E('c-2', { hook_event_name: 'Stop', ts: t0 })
    await E('c-2', { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_use_id: 'l', ts: t0 - 500 })
    r = await row('c-2')
    check('an event that arrives after a newer one is counted but moves nothing', r?.state === 'idle' && r.tools === 1, JSON.stringify(r))
    await sleep(3100)
    await E('c-2', { hook_event_name: 'UserPromptSubmit', ts: t0 - 60_000 })
    check('…but only for a moment: a clock that was set back is believed again', (await row('c-2'))?.state === 'working', JSON.stringify(await row('c-2')))

    console.log('\nThe conversation log')
    const ASKED = 'Why is the build red?\nLook at CI first.'
    const ANSWERED = 'The build is red because the lint step fails.\n\nFix: run the formatter.'
    await E('l-1', { hook_event_name: 'UserPromptSubmit', prompt: ASKED })
    await E('l-1', { hook_event_name: 'Stop', said: ANSWERED })
    const lkey = `${PC}:l-1`
    let lg = await logOf(lkey)
    check('what was asked and what Claude answered are kept in order, each under who said it',
      lg.status === 200 && lg.log.entries.length === 2 && lg.log.entries[0].role === 'you' && lg.log.entries[0].text === ASKED && lg.log.entries[1].role === 'claude' && lg.log.entries[1].text === ANSWERED &&
      lg.log.machine === PC && lg.log.project === 'proj' && lg.log.key === lkey, JSON.stringify(lg))
    const ll = (await getJson<{ sessions: { key: string; count: number; latest: { role: string; text: string } }[] }>('/api/agents/log')).sessions.find(x => x.key === lkey)
    check('the list carries each session\'s latest entry and how many there are', ll?.count === 2 && ll.latest.role === 'claude' && ll.latest.text === ANSWERED, JSON.stringify(ll))
    check('…and the board says how long the log is', (await row('l-1'))?.log === 2)
    await F('l-1', { hook_event_name: 'Stop', said: ANSWERED })                   // the watcher reading the same answer in the file
    await F('l-1', { hook_event_name: 'UserPromptSubmit', prompt: ASKED, prompt_replay: true })
    await E('l-1', { hook_event_name: 'Stop', said: ANSWERED })
    check('the same words heard again from the other source are kept once', (await logOf(lkey)).log.entries.length === 2, JSON.stringify((await logOf(lkey)).log.entries))
    const ldel = await fetch(`${base}/api/agents/log/${encodeURIComponent(lkey)}`, { method: 'DELETE' })
    lg = await logOf(lkey)
    check('a log can be deleted', ldel.ok && lg.status === 404 && (await row('l-1'))?.log === 0, JSON.stringify(lg))

    console.log('\nChats: from this screen to a computer and back')
    await claimV2(PC)
    const q0 = (await view()).jobs
    const r0 = await newJob({ request: 'Check why the nightly build fails\nLook at CI first.', machine: 'PC-CURRENT', cwd: CWD })
    const a = (await r0.json()) as Job
    check('a chat is queued as it was typed (written up only when asked), for the computer under its own name',
      r0.ok && a.state === 'queued' && a.chat === a.id && a.machine === PC && a.title === 'Check why the nightly build fails' && a.source === 'tap' &&
      a.prompt === 'Check why the nightly build fails\nLook at CI first.' && /^[0-9a-f]{8}-[0-9a-f-]{27}$/.test(a.sessionId ?? '') && a.canReply === false, JSON.stringify(a))
    const listed1 = await job(a.id)
    check('the list is light: no prompt in it', !!listed1 && !('prompt' in listed1) && (await view()).jobs.queued === q0.queued + 1, JSON.stringify(listed1))
    const c1 = await claimV2(PC)
    check('the computer that asks is handed it, with the session id to start Claude Code under',
      c1.job?.id === a.id && c1.job.sessionId === a.sessionId && c1.job.resume === undefined && c1.job.prompt === a.prompt && c1.job.cwd === CWD && c1.job.title === a.title && !!c1.latest, JSON.stringify(c1))
    let j = await job(a.id)
    check('…and it is running, its computer busy with it', j?.state === 'running' && (await statusOf(PC))?.busy === a.id && (await view()).jobs.running === q0.running + 1, JSON.stringify(j))
    const c2 = await claimV2(PC, { running: a.id })
    check('while it runs the computer keeps asking, naming it, and is handed nothing else', c2.job === null && c2.cancel === undefined, JSON.stringify(c2))
    const sessionsBefore = (await view()).totals.sessions
    await send(PC, { session_id: a.sessionId, cwd: CWD, hook_event_name: 'SessionStart', entrypoint: 'sdk-cli', job: a.id, rv: REPORT_RV })
    await send(PC, { session_id: a.sessionId, cwd: CWD, hook_event_name: 'UserPromptSubmit', prompt: a.prompt, entrypoint: 'sdk-cli', job: a.id, rv: REPORT_RV })
    let cr = await session(a.sessionId ?? '-', PC)
    check('the session Claude Code starts for it is the chat\'s: named after it, marked as from this screen, not counted with the others',
      cr?.jobId === a.id && cr.source === 'chat' && cr.title === a.title && cr.titleFrom === 'job' && (await view()).totals.sessions === sessionsBefore, JSON.stringify(cr))
    const p1 = await progress(a.id, { machine: PC, session_id: a.sessionId, mode: 'auto', model: 'claude-opus-5-5', claude_version: '2.1.335', title: 'Diagnose the nightly build failure', step: 'Bash · Query the CI runs', steps: 3, text: 'Let me check the last runs.' })
    j = await job(a.id)
    check('progress shows on the chat: the step, how many so far, the last thing Claude wrote',
      p1.status === 200 && ((await p1.json()) as { ok: boolean; cancel?: boolean }).cancel === undefined && j?.progress?.step === 'Bash · Query the CI runs' && j.progress.steps === 3 && j.progress.text === 'Let me check the last runs.' &&
      j.mode === 'auto' && j.claudeVersion === '2.1.335' && j.sessionKey === `${PC}:${a.sessionId}`, JSON.stringify(j))
    cr = await session(a.sessionId ?? '-', PC)
    check('…and Claude Code\'s own title for it replaces the first line of the request, on the chat and on its session', j?.title === 'Diagnose the nightly build failure' && cr?.title === 'Diagnose the nightly build failure', JSON.stringify({ j: j?.title, s: cr?.title }))
    check('progress for a chat that is not there is answered 404, so its computer stops it', (await progress('0123456789abcdef', { machine: PC })).status === 404)
    check('…and progress needs the token', (await fetch(`${base}/api/agents/jobs/${a.id}/progress`, { method: 'POST', headers: J, body: '{}' })).status === 401)
    const ANSWER = `The nightly build fails in the lint step.\n\nWhat I found:\n- eslint 9 was installed on Monday.\n- Its flat config ignores .eslintrc.\n\nFix: add eslint.config.js.\n${'x'.repeat(3000)}`
    const res1 = await result(a.id, { machine: PC, ok: true, result: ANSWER, session_id: a.sessionId, cost_usd: 0.42, turns: 7, denials: 0, duration_ms: 61_000, claude_version: '2.1.335' })
    j = await job(a.id)
    check('its answer ends it, and frees the computer', res1.ok && j?.state === 'done' && j.costUsd === 0.42 && j.turns === 7 && (await statusOf(PC))?.busy === undefined, JSON.stringify(j).slice(0, 400))
    check('in the list an answer is cut to its beginning and says how long it really is', j?.result?.length === 1200 && j.resultLength === ANSWER.length)
    const fa = await fullJob(a.id)
    check('the chat\'s own GET has all of it, and the prompt', fa.result === ANSWER && fa.prompt === a.prompt)
    const un = (await view()).jobs.unseen.find(u => u.id === a.id)
    check('the board says an answer is waiting to be read, with its first line',
      un?.state === 'done' && un.chat === a.id && un.machine === PC && un.title === 'Diagnose the nightly build failure' && un.line.startsWith('The nightly build fails in the lint step.') && un.line.length <= 140, JSON.stringify(un))
    check('it can be answered', j?.canReply === true)
    const seen = await act(a.id, 'seen')
    check('opening it takes it off the board', seen.body.ok === true && !(await view()).jobs.unseen.some(u => u.id === a.id) && (await job(a.id))?.seen === true)

    const rp = await act(a.id, 'reply', { request: 'Also fix it, please.' })
    const b = rp.body
    check('a reply is a new turn of the same chat, for the same computer and folder',
      rp.status === 200 && b.chat === a.id && b.id !== a.id && b.source === 'reply' && b.resumeOf === a.id && b.state === 'queued' && b.machine === PC && b.cwd === CWD && b.title === 'Diagnose the nightly build failure', JSON.stringify(b))
    check('…and only the newest turn can be answered', (await job(a.id))?.canReply === false)
    const rp2 = await act(a.id, 'reply', { request: 'And one more thing' })
    check('a second reply while Claude is still on the first is refused with a sentence', rp2.status === 400 && /still working on the last message/.test(rp2.body.error ?? ''), JSON.stringify(rp2.body))
    const c3 = await claimV2(PC)
    check('the computer is told to continue Claude\'s session, not to start one', c3.job?.id === b.id && c3.job.resume === a.sessionId && c3.job.sessionId === undefined && c3.job.prompt === 'Also fix it, please.', JSON.stringify(c3))
    const cn = await act(b.id, 'cancel')
    check('stopping a running chat marks it as stopping until its computer confirms', cn.body.state === 'running' && cn.body.stopping === true, JSON.stringify(cn.body))
    const c4b = await claimV2(PC, { running: b.id })
    check('…the computer is told the next time it asks for work', c4b.cancel === b.id && c4b.job === null, JSON.stringify(c4b))
    const p2 = (await (await progress(b.id, { machine: PC, step: 'Edit · eslint.config.js', steps: 1 })).json()) as { ok: boolean; cancel?: boolean }
    check('…and when it reports progress', p2.ok === true && p2.cancel === true, JSON.stringify(p2))
    await result(b.id, { machine: PC, ok: false, cancelled: true, error: 'Stopped.', session_id: a.sessionId })
    j = await job(b.id)
    check('…and its confirmation ends the chat as stopped, not as failed', j?.state === 'cancelled' && j.stopping === undefined && j.error === undefined, JSON.stringify(j))
    const rt = await act(b.id, 'retry')
    const d = rt.body
    check('sending it again is a new turn with the same words, in the same chat', rt.status === 200 && d.chat === a.id && d.id !== b.id && d.request === 'Also fix it, please.' && d.state === 'queued', JSON.stringify(d))
    const c5 = await claimV2(PC)
    check('…which continues the same session', c5.job?.id === d.id && c5.job.resume === a.sessionId, JSON.stringify(c5))
    await result(d.id, { machine: PC, ok: true, result: 'Fixed.', session_id: a.sessionId })

    const e1 = (await (await newJob({ request: 'First of two', machine: PC })).json()) as Job
    const e2 = (await (await newJob({ request: 'Second of two', machine: PC })).json()) as Job
    const c6 = await claimV2(PC)
    const c7 = await claimV2(PC, { running: e1.id })
    check('one chat at a time per computer, oldest first', c6.job?.id === e1.id && c7.job === null && (await job(e2.id))?.state === 'queued', JSON.stringify({ c6, c7 }))
    await result(e1.id, { machine: PC, ok: true, result: 'One.', session_id: e1.sessionId })
    const c8 = await claimV2(PC)
    check('…and the next one when the first has answered', c8.job?.id === e2.id, JSON.stringify(c8))
    const delRun = await fetch(`${base}/api/agents/jobs/${e2.id}`, { method: 'DELETE' })
    check('a running chat that is removed is stopped on its computer: its progress is answered 404', delRun.ok && (await progress(e2.id, { machine: PC, steps: 1 })).status === 404)
    const c9 = await claimV2(PC, { running: e2.id })
    check('…its next ask for work "cancel"', c9.cancel === e2.id && c9.job === null, JSON.stringify(c9))
    check('…and its answer 404, so the computer drops it', (await result(e2.id, { machine: PC, ok: true, result: 'x' })).status === 404)
    const delChat = await fetch(`${base}/api/agents/jobs/${d.id}?chat=1`, { method: 'DELETE' })
    check('removing a chat removes every turn of it', delChat.ok && !(await jobs()).some(x => x.chat === a.id), JSON.stringify((await jobs()).map(x => x.chat)))

    const refused = async (body: Record<string, unknown>, re: RegExp) => {
      const res = await newJob(body)
      const err = ((await res.json()) as { error?: string }).error ?? ''
      return { ok: res.status === 400 && re.test(err), err }
    }
    let rf = await refused({ request: '   ', machine: PC }, /^Say or type what Claude should do\.$/)
    check('nothing typed is refused with a sentence', rf.ok, rf.err)
    rf = await refused({ request: 'x', machine: PC, cwd: 'proj/sub' }, /^The folder must be a full path\.$/)
    check('a folder that is not a full path is refused', rf.ok, rf.err)
    rf = await refused({ request: 'x', machine: 'pc-signin' }, /^pc-signin cannot take a chat\. Claude Code is not signed in for background use on it\./)
    check('a computer that is not signed in is refused before anything is sent, with the reason', rf.ok, rf.err)
    rf = await refused({ request: 'x', machine: 'pc-noclaude' }, /^pc-noclaude cannot take a chat\. Claude Code was not found on it/)
    check('…so is one with no Claude Code', rf.ok, rf.err)
    rf = await refused({ request: 'x', machine: 'pc-hooks' }, /^pc-hooks cannot take a chat\. It shows its sessions, but cannot take chats/)
    check('…and one with no helper running', rf.ok, rf.err)
    rf = await refused({ request: 'x', machine: 'pc-runoff' }, /^pc-runoff cannot take a chat\. Chats from this screen are turned off on it/)
    check('…and one whose "run" is off', rf.ok, rf.err)
    await claimV2('pc-runoff')                               // "run" back on, long enough to queue one
    const ro = (await (await newJob({ request: 'For later', machine: 'pc-runoff' })).json()) as Job
    const cro = await claimV2('pc-runoff', { caps: { run: false } })
    check('a computer whose "run" is off still asks (so its version is known) and is handed nothing', cro.job === null && !!cro.latest && (await job(ro.id))?.state === 'queued', JSON.stringify(cro))
    await fetch(`${base}/api/agents/machines/pc-runoff`, { method: 'DELETE' })
    check('forgetting a computer cancels the chats still waiting for it', (await job(ro.id))?.state === 'cancelled', JSON.stringify(await job(ro.id)))

    await claimV2(PC)
    const g1 = (await (await newJob({ request: 'Anyone?' })).json()) as Job
    check('with no computer named, a chat goes to one that is listening and has nothing to do', g1.machine === PC, JSON.stringify(g1))
    await claim({ machine: 'LOKLO_V1', folders: ['C:\\Users\\me\\old-proj'] })
    const g2 = (await (await newJob({ request: 'Anyone else?' })).json()) as Job
    check('…and to another when that one already has one waiting', g2.machine === 'LOKLO_V1', JSON.stringify(g2))
    const cg = await claimV2(PC)
    const SIGNED_OUT = `Claude Code is not signed in for background use on ${PC}. On that computer run: "${APP_CLAUDE}" auth login`
    await result(g1.id, { machine: PC, ok: false, error: SIGNED_OUT })
    j = await job(g1.id)
    const unf = (await view()).jobs.unseen.find(u => u.id === g1.id)
    check('a chat that fails says why, and the board carries that as news too', cg.job?.id === g1.id && j?.state === 'failed' && j.error === SIGNED_OUT && unf?.state === 'failed' && unf.line.startsWith('Claude Code is not signed in'), JSON.stringify({ j, unf }))
    const rnf = await act(g1.id, 'reply', { request: 'again' })
    check('…and one that never started cannot be continued, only sent again', j?.canReply === false && rnf.status === 400 && /never started on its computer/.test(rnf.body.error ?? ''), JSON.stringify(rnf.body))

    console.log('\nChats with the first watcher (v1 bodies)')
    const cv = await claim({ machine: 'loklo_v1', folders: ['C:\\Users\\me\\old-proj'] })
    check('it is handed a chat in the shape it knows: no session id', cv.job?.id === g2.id && cv.job.sessionId === undefined && cv.job.resume === undefined && cv.job.prompt === 'Anyone else?' && !!cv.latest, JSON.stringify(cv))
    st = await statusOf('LOKLO_V1')
    check('…and counts as busy and listening while it says nothing', st?.busy === g2.id && st.listening === true, JSON.stringify(st))
    const started = await result(g2.id, { machine: 'LOKLO_V1', started: true, session_id: 'v1-sess-1' })
    check('a "started" note ahead of the answer is taken and ends nothing', started.ok && (await job(g2.id))?.state === 'running')
    await send('LOKLO_V1', { session_id: 'v1-sess-1', cwd: 'C:\\Users\\me\\old-proj', hook_event_name: 'Stop', job: '1' })
    const vr = await session('v1-sess-1', 'LOKLO_V1')
    check('its session is matched to the chat by its id (its "job" is only ever "1")', vr?.jobId === g2.id && vr.source === 'chat', JSON.stringify(vr))
    await result(g2.id, { machine: 'LOKLO_V1', ok: true, result: 'Here.', session_id: 'v1-sess-1', cost_usd: 0.1 })
    const jv = await job(g2.id)
    check('its answer, in its own shape, ends the chat', jv?.state === 'done' && jv.result === 'Here.' && jv.sessionId === 'v1-sess-1' && jv.costUsd === 0.1 && (await statusOf('LOKLO_V1'))?.busy === undefined, JSON.stringify(jv))
    const rv1 = await act(g2.id, 'reply', { request: 'more' })
    check('…which cannot be continued until that computer is updated, and says so', jv?.canReply === false && rv1.status === 400 && /^LOKLO_V1 cannot continue a chat yet\. Its helper is an older version\./.test(rv1.body.error ?? ''), JSON.stringify(rv1.body))

    if (SERVE) console.log('\n(Chats on a computer that goes away: not run with --serve, where the waits are an hour, not seconds.)')
    else {
      console.log('\nChats: a computer that goes away')
      await claimV2('pc-off')
      const q = (await (await newJob({ request: 'Wake up', machine: 'pc-off' })).json()) as Job
      await claimV2('pc-sleepy')
      const s1 = (await (await newJob({ request: 'A long one', machine: 'pc-sleepy' })).json()) as Job
      const cs = await claimV2('pc-sleepy')                   // takes it, and is then never heard again
      const silentAt = Date.now()
      await claimV2(PC)
      const l1 = (await (await newJob({ request: 'A lost one', machine: PC })).json()) as Job
      const cl = await claimV2(PC)
      const cl2 = await claimV2(PC)                           // an ask that was already on its way when it took the chat
      check('an ask that does not name the chat it has just taken is forgiven for a moment', cs.job?.id === s1.id && cl.job?.id === l1.id && cl2.job === null && (await job(l1.id))?.state === 'running', JSON.stringify({ cl, cl2 }))
      await sleep(LOST_GRACE_MS + 300)
      await claimV2(PC)
      let lj = await job(l1.id)
      check('a helper that asks again without naming it has lost it: the chat fails, with a sentence', lj?.state === 'failed' && lj.error === `${PC}'s helper restarted and lost this chat. Send it again.` && (await statusOf(PC))?.busy === undefined, JSON.stringify(lj))
      await claimV2(PC, { running: l1.id })
      check('…unless it names it after all: then the chat is running again', (await job(l1.id))?.state === 'running' && (await job(l1.id))?.error === undefined, JSON.stringify(await job(l1.id)))
      await act(l1.id, 'cancel')
      check('a stop its computer never confirms still ends the chat as stopped', await until(async () => (await job(l1.id))?.state === 'cancelled', STOP_MS + 4000), JSON.stringify(await job(l1.id)))
      check('…and frees the computer', (await statusOf(PC))?.busy === undefined)
      const late = await result(l1.id, { machine: PC, ok: true, result: 'Finished anyway.' })
      lj = await fullJob(l1.id)
      check('an answer that arrives after that is kept to read, and the chat stays stopped', late.ok && lj.state === 'cancelled' && lj.result === 'Finished anyway.', JSON.stringify(lj))
      check('a computer that says nothing at all while its chat runs is given up on',
        await until(async () => (await job(s1.id))?.state === 'failed', Math.max(1000, SILENT_MS + 4000 - (Date.now() - silentAt))), JSON.stringify(await job(s1.id)))
      check('…with a sentence that says what happened and what to do', (await job(s1.id))?.error === `No word from pc-sleepy for ${SILENT_MS / 1000} seconds; it may have gone to sleep. Send it again when it is back.`, JSON.stringify((await job(s1.id))?.error))
      const back = await result(s1.id, { machine: 'pc-sleepy', ok: true, result: 'Back.', session_id: s1.sessionId })
      check('its answer, when it comes after all, still counts', back.ok && (await job(s1.id))?.state === 'done' && (await job(s1.id))?.error === undefined, JSON.stringify(await job(s1.id)))
      check('a chat nobody picks up fails after a while', await until(async () => (await job(q.id))?.state === 'failed', QUEUE_MS + 6000), JSON.stringify(await job(q.id)))
      check('…saying when its computer was last heard', (await job(q.id))?.error === 'pc-off never picked it up (last heard a moment ago).', JSON.stringify((await job(q.id))?.error))
    }

    console.log('\nProject threads that are not resolved')
    {
    interface Thread { id: string; kind?: string; session?: string; project?: string; title: string; state: string; want?: string; did?: string; archived?: boolean; lastAt: number; heardAt: number; from: string; sessionKey?: string; createdAt?: number }
    interface Threads { threads: Thread[]; listAt?: number; cloudAt?: number; heardAt?: number }
    const threads = () => getJson<Threads>('/api/agents/threads')
    const thread = async (id: string) => (await threads()).threads.find(t => t.id === id)
    const putList = (b: unknown, headers: Record<string, string> = H, at = base) => fetch(`${at}/api/agents/threads`, { method: 'POST', headers, body: JSON.stringify(b) })
    const TA = 'cmsg_threadAAAAAAAA', TB = 'cmsg_threadBBBBBBBB', TC = 'cmsg_threadCCCCCCCC', TD = 'cmsg_threadDDDDDDDD', TE = 'cmsg_threadEEEEEEEE', TF = 'cmsg_threadFFFFFFFF'
    const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString()
    const th0 = await threads()
    check('before any list has arrived there are none, and the answer says no list ever came', th0.threads.length === 0 && th0.listAt === undefined && (await view() as View & { threads?: { open: number } }).threads?.open === 0, JSON.stringify(th0))
    check('a list without the token is refused', (await putList({ sessions: [] }, J)).status === 401)
    const notList = await putList({ hello: 1 })
    check('…and something that is not a list is refused with a sentence', notList.status === 400 && /list_threads/.test(String(((await notList.json()) as { error?: string }).error)))
    // Exactly what a thread's list_threads tool answers with.
    const listed = {
      sessions: [
        { thread_id: TA, session_id: 'cse_01AAAAAAAAAAAAAAAAAAAAAA', title: 'Move the clock to the top bar', state: 'working', status: 'active', created_at: iso(26 * 3600_000), last_activity_at: iso(60_000) },
        { thread_id: TB, session_id: 'cse_01BBBBBBBBBBBBBBBBBBBBBB', title: 'Set up automatic subtitles', state: 'blocked', status_category: 'need_input', created_at: iso(3600_000), last_activity_at: iso(25 * 60_000) },
        { thread_id: TC, session_id: 'cse_01CCCCCCCCCCCCCCCCCCCCCC', title: '<b>Fix the laptop as an AI service</b>', state: 'review_ready', created_at: iso(21 * 86400_000), last_activity_at: iso(21 * 86400_000) },
        { thread_id: TD, session_id: 'cse_01DDDDDDDDDDDDDDDDDDDDDD', title: 'Fix slow Plex playback', state: 'done', resolved: true, resolved_at: iso(86400_000), last_activity_at: iso(86400_000) },
        { thread_id: TE, session_id: 'cse_01EEEEEEEEEEEEEEEEEEEEEE', title: 'Minecraft shaders', state: 'done', status: 'archived', last_activity_at: iso(40 * 86400_000) },
      ],
      total: 5,
    }
    const put = (await (await putList({ ...listed, project: 'Home lab' })).json()) as { ok?: boolean; open?: number; finished?: number; complete?: boolean }
    check('a list in the shape list_threads answers with is taken, and counts as complete when its total is all of it', put.ok === true && put.open === 3 && put.finished === 1 && put.complete === true, JSON.stringify(put))
    const t1v = await threads()
    check('every thread that is NOT RESOLVED is kept, and only a resolved one is not', t1v.threads.length === 4 && !t1v.threads.some(t => t.id === TD), JSON.stringify(t1v.threads.map(t => t.title)))
    const te = t1v.threads.find(t => t.id === TE)
    check('…so one that finished its work and was never resolved is still listed, as finished, though its session was archived long ago', te?.state === 'done' && te.archived === true && te.title === 'Minecraft shaders', JSON.stringify(te))
    check('…what wants the person first (waiting for an answer, ready to look at), then what is working, what is finished last', t1v.threads.map(t => t.id).join() === [TB, TC, TA, TE].join(), JSON.stringify(t1v.threads.map(t => t.state)))
    const tb = t1v.threads[0]
    check('each carries its name, state, project, session and when it was last active', tb.title === 'Set up automatic subtitles' && tb.state === 'blocked' && tb.project === 'Home lab' && tb.session === 'cse_01BBBBBBBBBBBBBBBBBBBBBB' && Math.abs(Date.now() - 25 * 60_000 - tb.lastAt) < 5000 && tb.from === 'list', JSON.stringify(tb))
    check('…a name is only ever text: markup in it is taken off', t1v.threads[1].title === 'Fix the laptop as an AI service', t1v.threads[1].title)
    check('…and the answer says when the whole list arrived', Math.abs(Date.now() - (t1v.listAt ?? 0)) < 5000)
    const brief = (await view() as View & { threads: { open: number; needYou: number; listAt?: number } }).threads
    check('the board counts them: how many are open, and how many are not working (a finished one is neither)', brief.open === 3 && brief.needYou === 2 && !!brief.listAt, JSON.stringify(brief))
    await putList({ threads: [{ id: TF, title: 'A thread from one page of a longer list', state: 'working' }], total: 9 })
    check('a list that is only part of the whole adds to what is known and takes nothing off', (await threads()).threads.length === 5 && !!(await thread(TF)))
    await putList({ sessions: listed.sessions.filter(x => x.thread_id !== TC), total: 4 })
    check('a complete list is the truth: a thread it no longer names is gone', !(await thread(TC)) && !(await thread(TF)) && (await threads()).threads.length === 3, JSON.stringify((await threads()).threads.map(t => t.title)))
    check('the public listener takes a list with the token', (await putList({ sessions: listed.sessions, total: 5 }, H, pub)).ok && (await threads()).threads.length === 4)
    check('…refuses one without it', (await putList({ sessions: [], total: 0 }, J, pub)).status === 401 && (await threads()).threads.length === 4)
    check('…and does not hand the list out', (await fetch(`${pub}/api/agents/threads`)).status === 404)
    check('a page on another site cannot read the list', (await raw('GET', '/api/agents/threads', { Origin: 'http://evil.example' })).status === 403)

    // A thread whose own session reports: the real reporter, with the wake a
    // project thread's turn starts with. Only the thread's id may leave it.
    const TH = { session_id: 'thread-live-1', cwd: '/home/user/touchsphere-dashboard', transcript_path: '/x' }
    const cloudEnv = { TS_AGENTS_MACHINE: 'cloud', CLAUDE_CODE_REMOTE: 'true', CLAUDE_CODE_ENTRYPOINT: 'remote_projects' }
    const wake = (id: string, words: string) => `<wake reason="mention" current-time="2026-12-06T11:30:00Z">\n  <project id="chan_x" type="project">\n    <thread ts="${id}">\n      <message trigger="true" from="human" trust="principal" author="Daniel" id="cmsg_m1">${words}</message>\n    </thread>\n  </project>\n</wake>`
    await sleep(LIVE_RACE_WAIT)
    // A session ON A COMPUTER that is handed a thread's message (a thread working
    // on that computer starts one, and its first prompt is the thread's own wake)
    // is not the thread: it used to be taken for it, and when it finished its
    // errand the thread read "your turn" while it was still working.
    const HJ = { session_id: 'helper-on-pc-1', cwd: '/home/daniel', transcript_path: '/x' }
    const pcEnv = { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', CLAUDE_CODE_CHILD_SESSION: '1' }
    hook({ ...HJ, hook_event_name: 'SessionStart', source: 'startup' }, pcEnv)
    hook({ ...HJ, hook_event_name: 'UserPromptSubmit', prompt: wake(TA, 'Read the dashboard and report what it lists.') }, pcEnv)
    hook({ ...HJ, hook_event_name: 'PreToolUse', tool_name: 'mcp__hearthbot__set_thread_resolved', tool_use_id: 'h1', tool_input: { resolved: true } }, pcEnv)
    hook({ ...HJ, hook_event_name: 'PostToolUse', tool_name: 'mcp__hearthbot__set_thread_resolved', tool_use_id: 'h1', tool_input: { resolved: true } }, pcEnv)
    hook({ ...HJ, hook_event_name: 'Stop' }, pcEnv)
    await until(async () => (await session('helper-on-pc-1'))?.state === 'idle')
    const hj = await session('helper-on-pc-1')
    const taKept = await thread(TA)
    check('a session on a computer that was handed a thread\'s message is a session of its own, never the thread',
      !!hj && hj.thread === undefined && hj.title === 'Read the dashboard and report what it lists', JSON.stringify(hj && { thread: hj.thread, title: hj.title, state: hj.state }))
    check('…so the thread\'s row is what the list said: still working, linked to no session, and nothing that session does resolves it',
      taKept?.state === 'working' && taKept.sessionKey === undefined && taKept.from === 'list', JSON.stringify(taKept))
    // An older reporter on a computer still names the thread: the server knows better.
    await send('pc-old-reporter', { session_id: 'helper-on-pc-2', cwd: CWD, hook_event_name: 'UserPromptSubmit', prompt: 'x', thread: TA })
    await send('pc-old-reporter', { session_id: 'helper-on-pc-2', cwd: CWD, hook_event_name: 'PostToolUse', tool_name: 'mcp__hearthbot__set_thread_resolved', tool_use_id: 'h2', thread_resolved: true })
    await send('pc-old-reporter', { session_id: 'helper-on-pc-2', cwd: CWD, hook_event_name: 'Stop' })
    check('…also when its reporter is an older one that still names the thread',
      (await session('helper-on-pc-2', 'pc-old-reporter'))?.thread === undefined && (await thread(TA))?.state === 'working' && (await thread(TA))?.sessionKey === undefined, JSON.stringify({ s: await session('helper-on-pc-2', 'pc-old-reporter'), t: await thread(TA) }))
    // What such a session is handed starts with the harness's own sentences.
    await send('pc-old-reporter', { session_id: 'helper-on-pc-3', cwd: CWD, hook_event_name: 'UserPromptSubmit',
      prompt: 'A message from this project\'s coordinator session.\nThe messages below are the user\'s own, copied by the server.\n\nRead the token file and post the thread list.' })
    await send('pc-old-reporter', { session_id: 'helper-on-pc-4', cwd: CWD, hook_event_name: 'UserPromptSubmit',
      prompt: '<coordinator-relay>\n  <relay from="coordinator" session="x">\n    <cited author="user">*</cited>\n    <cited author="user">Show all threads from all machines</cited>\n    <note>Daniel wants every thread listed.</note>\n  </relay>\n</coordinator-relay>' })
    check('a session is never named by the sentences the harness puts in front of a passed-on message',
      (await session('helper-on-pc-3', 'pc-old-reporter'))?.title === 'Read the token file and post the thread list', JSON.stringify((await session('helper-on-pc-3', 'pc-old-reporter'))?.title))
    check('…and a message passed on by a coordinator is named by the person\'s own words in it',
      (await session('helper-on-pc-4', 'pc-old-reporter'))?.title === 'Show all threads from all machines', JSON.stringify((await session('helper-on-pc-4', 'pc-old-reporter'))?.title))
    for (const id of ['helper-on-pc-2', 'helper-on-pc-3', 'helper-on-pc-4']) await fetch(`${base}/api/agents/sessions/${encodeURIComponent(`pc-old-reporter:${id}`)}`, { method: 'DELETE' })
    await fetch(`${base}/api/agents/sessions/${encodeURIComponent(hj?.key ?? 'test-box:helper-on-pc-1')}`, { method: 'DELETE' })
    hook({ ...TH, hook_event_name: 'SessionStart', source: 'startup' }, cloudEnv)
    hook({ ...TH, hook_event_name: 'UserPromptSubmit', prompt: wake(TB, 'Use the free sources only.') }, cloudEnv)
    check('a thread\'s session says which thread it is: its row follows the session', await until(async () => (await thread(TB))?.state === 'working'), JSON.stringify(await thread(TB)))
    const liveRow = await session('thread-live-1', 'cloud')
    const tbLive = await thread(TB)
    check('…linked to the session\'s row on the board, under the name the list gave it', liveRow?.thread === TB && tbLive?.sessionKey === 'cloud:thread-live-1' && tbLive.from === 'live' && tbLive.title === 'Set up automatic subtitles', JSON.stringify({ liveRow: liveRow && { thread: liveRow.thread, key: liveRow.key }, tbLive }))
    check('…and what the board keeps of the wake is the words the person wrote, never the wrapping', liveRow?.lastPrompt?.text === 'Use the free sources only.' && liveRow.title === 'Use the free sources only' && !/wake|cmsg_|<|trust=/.test(JSON.stringify({ t: liveRow.title, p: liveRow.lastPrompt })), JSON.stringify(liveRow))
    hook({ ...TH, hook_event_name: 'PreToolUse', tool_name: 'mcp__hearthbot__request_decision', tool_use_id: 'q1', tool_input: { question: 'Pay for OpenSubtitles VIP, or stay on the free sources?' } }, cloudEnv)
    hook({ ...TH, hook_event_name: 'PostToolUse', tool_name: 'mcp__hearthbot__request_decision', tool_use_id: 'q1', tool_input: {} }, cloudEnv)
    hook({ ...TH, hook_event_name: 'Stop' }, cloudEnv)
    check('a decision card makes it "waiting for your answer", with the question, through the end of its turn',
      await until(async () => { const t = await thread(TB); return t?.state === 'blocked' && t.want === 'Pay for OpenSubtitles VIP, or stay on the free sources?' }), JSON.stringify(await thread(TB)))
    hook({ ...TH, hook_event_name: 'UserPromptSubmit', prompt: wake(TB, 'Free only.') }, cloudEnv)
    check('the answer sets it working again, and the question is gone', await until(async () => { const t = await thread(TB); return t?.state === 'working' && t.want === undefined }), JSON.stringify(await thread(TB)))
    hook({ ...TH, hook_event_name: 'Stop' }, cloudEnv)
    check('a turn that ends with nothing asked is "it replied, your turn"', await until(async () => (await thread(TB))?.state === 'idle'), JSON.stringify(await thread(TB)))
    check('…and it is first in the list no more than any other that wants the person', (await threads()).threads.filter(t => t.state !== 'working' && t.state !== 'done').length === 2)
    const turnsBefore = (await view()).totals.yourTurn
    // Resolving itself.
    hook({ ...TH, hook_event_name: 'UserPromptSubmit', prompt: wake(TB, 'Looks good, thanks.') }, cloudEnv)
    hook({ ...TH, hook_event_name: 'PreToolUse', tool_name: 'mcp__hearthbot__set_thread_resolved', tool_use_id: 'z1', tool_input: { resolved: true } }, cloudEnv)
    hook({ ...TH, hook_event_name: 'PostToolUse', tool_name: 'mcp__hearthbot__set_thread_resolved', tool_use_id: 'z1', tool_input: { resolved: true } }, cloudEnv)
    check('a thread that resolves itself leaves the list at once', await until(async () => !(await thread(TB))), JSON.stringify(await thread(TB)))
    hook({ ...TH, hook_event_name: 'PreToolUse', tool_name: 'mcp__hearthbot__post_message', tool_use_id: 'z2', tool_input: {} }, cloudEnv)
    hook({ ...TH, hook_event_name: 'PostToolUse', tool_name: 'mcp__hearthbot__post_message', tool_use_id: 'z2', tool_input: {} }, cloudEnv)
    hook({ ...TH, hook_event_name: 'Stop' }, cloudEnv)
    await sleep(600)
    const afterResolve = await view()
    check('…and what its turn still does after that does not bring it back, as a thread or as a session whose turn it is',
      !(await thread(TB)) && !(await session('thread-live-1', 'cloud')) && afterResolve.totals.yourTurn === turnsBefore - 1, JSON.stringify({ t: await thread(TB), turnsBefore, totals: afterResolve.totals }))
    hook({ ...TH, hook_event_name: 'UserPromptSubmit', prompt: wake(TB, 'One more thing.') }, cloudEnv)
    check('the person\'s next message opens it again', await until(async () => (await thread(TB))?.state === 'working' && !!(await session('thread-live-1', 'cloud'))), JSON.stringify(await thread(TB)))
    // A thread no list has named yet.
    const TN = 'cmsg_threadNEWNEWNEW'
    const NEW = { session_id: 'thread-live-2', cwd: '/home/user/smart-calendar', transcript_path: '/x' }
    hook({ ...NEW, hook_event_name: 'UserPromptSubmit', prompt: wake(TN, 'The weather card is blank.') }, cloudEnv)
    hook({ ...NEW, hook_event_name: 'PreToolUse', tool_name: 'mcp__hearthbot__rename_thread', tool_use_id: 'n1', tool_input: { title: 'Fix the blank weather card' } }, cloudEnv)
    check('a thread no list has named is listed from its own session, under the name it gives itself',
      await until(async () => { const t = await thread(TN); return t?.state === 'working' && t.title === 'Fix the blank weather card' }), JSON.stringify(await thread(TN)))
    await sleep(LIVE_RACE_WAIT)
    const tnRow = { thread_id: TN, session_id: 'cse_01NNNNNNNNNNNNNNNNNNNNNN', title: 'Fix the blank weather card', state: 'review_ready', last_activity_at: iso(1000) }
    await putList({ sessions: [...listed.sessions, tnRow], total: 6 })
    const tn = await thread(TN)
    check('the next list knows better than what a session said before it: its state stands, and it adds what only a list knows', tn?.state === 'review_ready' && tn.from === 'list' && tn.session === 'cse_01NNNNNNNNNNNNNNNNNNNNNN' && tn.sessionKey === 'cloud:thread-live-2', JSON.stringify(tn))
    hook({ ...NEW, hook_event_name: 'SessionStart', source: 'resume' }, cloudEnv)
    await sleep(500)
    check('…and a session that only wakes up does not turn "ready to look at" into a plain "your turn"', (await thread(TN))?.state === 'review_ready', JSON.stringify(await thread(TN)))
    const rm = await fetch(`${base}/api/agents/threads/${TN}`, { method: 'DELETE' })
    check('one can be taken off by hand', rm.ok && !(await thread(TN)))
    await putList({ sessions: [...listed.sessions, tnRow], total: 6 })
    check('…and it stays off while the lists that follow have nothing new about it', !(await thread(TN)), JSON.stringify(await thread(TN)))
    await sleep(30)
    await putList({ sessions: [...listed.sessions, { ...tnRow, state: 'blocked', last_activity_at: iso(0) }], total: 6 })
    check('…until something happens in it: then it is back', (await thread(TN))?.state === 'blocked', JSON.stringify(await thread(TN)))
    // The conversation log shows what the person wrote, not the wrapping.
    await send('cloud', { session_id: 'thread-live-3', cwd: '/home/user/x', remote: true, hook_event_name: 'UserPromptSubmit', prompt: wake('cmsg_threadLOGLOGLOG', 'Why is 3 &lt; 2 here?\nSecond line.') })
    await send('cloud', { session_id: 'thread-live-3', cwd: '/home/user/x', remote: true, hook_event_name: 'UserPromptSubmit', prompt: 'Make the <div class="x"> wider.' })
    const wl = (await logOf('cloud:thread-live-3')).log
    check('a wrapped prompt is kept in the log as the words in it', wl.entries?.[0]?.text === 'Why is 3 < 2 here?\nSecond line.', JSON.stringify(wl.entries))
    check('…and one nobody wrapped is kept as typed', wl.entries?.[1]?.text === 'Make the <div class="x"> wider.', JSON.stringify(wl.entries))

    // The claude.ai/code sessions that belong to no project, exactly as the
    // session's own list_sessions tool answers.
    const CA = 'session_01AAAAAAAAAAAAAAAAAAAAAA', CB = 'session_01BBBBBBBBBBBBBBBBBBBBBB', CC = 'session_01CCCCCCCCCCCCCCCCCCCCCC', CD = 'session_01DDDDDDDDDDDDDDDDDDDDDD', CE = 'session_01EEEEEEEEEEEEEEEEEEEEEE', CF = 'session_01FFFFFFFFFFFFFFFFFFFFFF'
    const cloudRows = [
      { id: CA, title: 'Wake up the PC', session_status: 'SESSION_STATUS_IDLE', status_bucket: 'SESSION_STATUS_BUCKET_BLOCKED', environment_kind: 'anthropic_cloud', origin: 'web', created_at: iso(41 * 86400_000), updated_at: iso(40 * 86400_000),
        post_turn_summary: { recent_action: 'Wrote the wake-on-LAN script', needs_action: 'Say which network card the PC uses' }, unread: true },
      { id: CB, title: 'Calendar light and dark modes', session_status: 'SESSION_STATUS_IDLE', status_bucket: 'SESSION_STATUS_BUCKET_COMPLETED', environment_kind: 'anthropic_cloud', created_at: iso(60 * 86400_000), updated_at: iso(59 * 86400_000), post_turn_summary: { recent_action: 'Merged the theme switch' } },
      { id: CC, title: 'Archived long ago', session_status: 'SESSION_STATUS_ARCHIVED', status_bucket: 'SESSION_STATUS_BUCKET_COMPLETED', environment_kind: 'anthropic_cloud', updated_at: iso(90 * 86400_000) },
      { id: CD, title: 'A session on a computer, steered from the web', session_status: 'SESSION_STATUS_IDLE', status_bucket: 'SESSION_STATUS_BUCKET_COMPLETED', environment_kind: 'bridge', updated_at: iso(3600_000) },
      { id: CE, title: 'Still going', session_status: 'SESSION_STATUS_RUNNING', status_bucket: 'SESSION_STATUS_BUCKET_WORKING', environment_kind: 'anthropic_cloud', updated_at: iso(5000) },
    ]
    const before = await threads()
    const putCloud = (await (await putList({ ccr: { data: cloudRows, first_id: CA, last_id: CE }, complete: true })).json()) as { ok?: boolean; open?: number; finished?: number; complete?: boolean }
    const tc = await threads()
    const cloudOnes = tc.threads.filter(t => t.kind === 'cloud')
    const cr1 = (id: string) => cloudOnes.find(t => t.id === id)
    check('what list_sessions answers is taken as it is: the claude.ai/code sessions that are not archived', putCloud.ok === true && putCloud.open === 2 && putCloud.finished === 1 && putCloud.complete === true && cloudOnes.length === 3, JSON.stringify({ putCloud, ids: cloudOnes.map(t => t.title) }))
    check('…one waiting for the person says what it is waiting for and what it last did, in Claude\'s words',
      cr1(CA)?.state === 'blocked' && cr1(CA)?.want === 'Say which network card the PC uses' && cr1(CA)?.did === 'Wrote the wake-on-LAN script' && cr1(CA)?.session === CA && Math.abs(Date.now() - 40 * 86400_000 - (cr1(CA)?.lastAt ?? 0)) < 5000, JSON.stringify(cr1(CA)))
    check('…a finished one that was never archived is listed as finished, a running one as working', cr1(CB)?.state === 'done' && cr1(CB)?.did === 'Merged the theme switch' && cr1(CE)?.state === 'working', JSON.stringify([cr1(CB), cr1(CE)]))
    check('…an archived one is not listed, and neither is one that runs on a computer (that computer\'s own list has it)', !cr1(CC) && !cr1(CD))
    check('the two lists are kept apart: a complete list of one takes nothing off the other, and each says when it arrived',
      tc.threads.filter(t => !t.kind).length === before.threads.length && tc.listAt === before.listAt && Math.abs(Date.now() - (tc.cloudAt ?? 0)) < 5000, JSON.stringify({ n: tc.threads.length, was: before.threads.length, listAt: tc.listAt, cloudAt: tc.cloudAt }))
    const briefC = (await view() as View & { threads: { open: number; needYou: number } }).threads
    check('the board counts both kinds together', briefC.open === (await threads()).threads.filter(t => t.state !== 'done').length && briefC.needYou === (await threads()).threads.filter(t => t.state !== 'done' && t.state !== 'working').length, JSON.stringify(briefC))
    await putList({ data: [{ id: CF, title: 'From one page of the list', session_status: 'SESSION_STATUS_IDLE', status_bucket: 'SESSION_STATUS_BUCKET_REVIEW_READY', environment_kind: 'anthropic_cloud', updated_at: iso(1000) }] })
    check('one page of that list adds to it and takes nothing off', (await threads()).threads.filter(t => t.kind === 'cloud').length === 4 && (await thread(CF))?.state === 'review_ready')
    await putList({ data: cloudRows.map(r => (r.id === CA ? { ...r, session_status: 'SESSION_STATUS_ARCHIVED' } : r)), complete: true })
    check('archiving one in Claude takes it off with the next list, and a complete list drops what it no longer names', !(await thread(CA)) && !(await thread(CF)) && (await threads()).threads.filter(t => t.kind === 'cloud').length === 2)
    await putList({ sessions: [], total: 0 })
    check('an empty complete list of threads clears the threads, and leaves the cloud sessions', (await threads()).threads.filter(t => !t.kind).length === 0 && (await threads()).threads.filter(t => t.kind === 'cloud').length === 2 && (await view() as View & { threads: { open: number } }).threads.open === 1)
    await putList({ data: [], complete: true })
    check('…and an empty complete list of those clears the rest', (await threads()).threads.length === 0 && (await view() as View & { threads: { open: number } }).threads.open === 0)

    }

    console.log('\nEvery conversation on a computer')
    {
    interface Conv { id: string; title: string; titleFrom: string; cwd?: string; project: string; source: string; helper?: boolean; state?: string; want?: string; turns?: number; createdAt?: number; lastAt: number }
    interface Convs { machines: { machine: string; at: number; rows: Conv[] }[] }
    const convs = () => getJson<Convs>('/api/agents/conversations')
    const convOf = async (machine: string) => (await convs()).machines.find(m => m.machine === machine)
    const putConv = (b: unknown, headers: Record<string, string> = H, at = base) => fetch(`${at}/api/agents/conversations`, { method: 'POST', headers, body: JSON.stringify(b) })
    const ago = (ms: number) => Date.now() - ms
    await claimV2(PC)
    const chat = (await jobs()).find(j => j.machine === PC && !!j.sessionId)
    check('a list without the token is refused', (await putConv({ machine: PC, rows: [] }, J)).status === 401)
    check('…and so is one that is not a list, or names no computer', (await putConv({ machine: PC })).status === 400 && (await putConv({ rows: [] })).status === 400)
    const sent = await putConv({ machine: PC.toUpperCase(), v: 2, rows: [
      { id: 'conv-typed-1', lastAt: ago(3 * 86400_000), cwd: 'C:\\Users\\me\\proj', first: 'Why does the build fail on Windows? It worked yesterday.\nHere is the log.' },
      { id: 'conv-named-2', app: true, title: '<b>Plan the garden</b>', cwd: 'C:\\Users\\me\\garden', createdAt: ago(9 * 86400_000), lastAt: ago(3600_000), turns: 12, status: 'completed', want: 'nothing' },
      { id: 'conv-asks-3', app: true, title: 'Sort the photo library', cwd: 'C:\\Users\\me\\photos', lastAt: ago(60_000), status: 'blocked', want: 'Say whether duplicates may be deleted' },
      { id: 'conv-helper-4', app: true, title: 'Local session (from a project)', helper: true, cwd: 'C:\\Users\\me', lastAt: ago(7200_000),
        first: '<wake reason="mention"><project id="chan_x" type="project"><thread ts="cmsg_threadAAAAAAAA"><message trigger="true" from="human" trust="principal" author="Daniel" id="cmsg_m9">Check the Plex queue</message></thread></project></wake>' },
      { id: 'conv-named-2', app: true, title: 'The same one again', lastAt: ago(1000) },
      { id: 'bad id!', lastAt: ago(1000) }, { id: 'conv-no-time-5' }, 'not a row',
      ...(chat ? [{ id: chat.sessionId, app: false, lastAt: ago(500), first: 'a chat this screen sent' }] : []),
    ] })
    const pcList = await convOf(PC)
    const row1 = (id: string) => pcList?.rows.find(c => c.id === id)
    check('a computer\'s list is taken under the name the board knows it by, newest first, without what is not a row',
      sent.ok && !!pcList && pcList.rows.map(c => c.id).join() === ['conv-asks-3', 'conv-named-2', 'conv-helper-4', 'conv-typed-1'].join(), JSON.stringify((await convs()).machines.map(m => [m.machine, m.rows.map(c => c.id)])))
    check('…one the app named carries that name (only ever as text), its folder, turns and how its last turn ended',
      row1('conv-named-2')?.title === 'Plan the garden' && row1('conv-named-2')?.titleFrom === 'app' && row1('conv-named-2')?.source === 'app' && row1('conv-named-2')?.project === 'garden' && row1('conv-named-2')?.turns === 12 && row1('conv-named-2')?.state === 'done' && row1('conv-named-2')?.want === undefined, JSON.stringify(row1('conv-named-2')))
    check('…one that ended its turn asking says what it asked', row1('conv-asks-3')?.state === 'blocked' && row1('conv-asks-3')?.want === 'Say whether duplicates may be deleted', JSON.stringify(row1('conv-asks-3')))
    check('…one nobody named is called by the first thing typed, cut to a few words', row1('conv-typed-1')?.title === 'Why does the build fail on Windows?' && row1('conv-typed-1')?.titleFrom === 'prompt' && row1('conv-typed-1')?.source === 'terminal' && !JSON.stringify(pcList).includes('Here is the log'), JSON.stringify(row1('conv-typed-1')))
    check('…and one a project thread started is marked, and named by what the person wrote, never by the app\'s placeholder or the wrapping',
      row1('conv-helper-4')?.helper === true && row1('conv-helper-4')?.title === 'Check the Plex queue' && !/Local session|wake|cmsg_/.test(JSON.stringify(row1('conv-helper-4'))), JSON.stringify(row1('conv-helper-4')))
    check('a chat this screen sent is not listed a second time: the Chats list has it', !!chat && !row1(chat.sessionId ?? '-'), JSON.stringify({ chat: chat?.sessionId, ids: pcList?.rows.map(c => c.id) }))
    await putConv({ machine: PC, v: 2, rows: [{ id: 'conv-asks-3', app: true, title: 'Sort the photo library', lastAt: ago(1000) }] })
    check('the next list replaces it: a conversation deleted on the computer leaves the screen', (await convOf(PC))?.rows.map(c => c.id).join() === 'conv-asks-3' && (await convOf(PC))?.rows[0]?.state === undefined)
    await putConv({ machine: 'pc-other', v: 2, rows: [{ id: 'conv-other-1', title: 'Another computer', app: true, lastAt: ago(1000) }] })
    check('each computer has its own list', (await convOf('pc-other'))?.rows[0]?.title === 'Another computer' && (await convOf(PC))?.rows.map(c => c.id).join() === 'conv-asks-3', JSON.stringify((await convs()).machines.map(m => [m.machine, m.rows.length])))
    check('a page on another site cannot read the lists', (await raw('GET', '/api/agents/conversations', { Origin: 'http://evil.example' })).status === 403)
    check('…and the public listener neither takes one nor hands them out', (await putConv({ machine: PC, rows: [] }, H, pub)).status === 404 && (await fetch(`${pub}/api/agents/conversations`)).status === 404)
    const forgot = await fetch(`${base}/api/agents/machines/pc-other`, { method: 'DELETE' })
    check('forgetting a computer forgets its list', forgot.ok && !(await convOf('pc-other')), JSON.stringify((await convs()).machines.map(m => m.machine)))
    }

    console.log('\nThe browser guard: other web sites are kept out')
    const EVIL = 'http://evil.example'
    const g = await raw('GET', '/api/agents', { Origin: EVIL })
    check('a page on another site cannot read the board', g.status === 403 && /only answers the dashboard it belongs to/.test(String(g.json?.['error'])), JSON.stringify(g))
    const gp = await raw('POST', '/api/agents/jobs', { Origin: EVIL }, { request: 'pwned from another site', machine: PC })
    check('…nor send a chat (which would run Claude Code on a computer)', gp.status === 403 && !(await jobs()).some(x => x.request.includes('pwned')))
    check('…nor read the setup, which holds the token', (await raw('GET', '/api/agents/setup', { Origin: EVIL })).status === 403)
    check('…nor the conversation log', (await raw('GET', '/api/agents/log', { Origin: EVIL })).status === 403)
    check('…nor forget a computer', (await raw('DELETE', `/api/agents/machines/${PC}`, { Origin: EVIL })).status === 403 && !!(await mach(PC)))
    check('a browser that says the request is cross-site is refused even with no Origin', (await raw('GET', '/api/agents', { 'Sec-Fetch-Site': 'cross-site' })).status === 403)
    check('…and so is one from another site on the same domain', (await raw('GET', '/api/agents', { 'Sec-Fetch-Site': 'same-site' })).status === 403)
    check('an Origin of "null" (a sandboxed frame, a file) is refused', (await raw('GET', '/api/agents', { Origin: 'null' })).status === 403)
    check('the dashboard\'s own page passes: same host name, whatever the port', (await raw('GET', '/api/agents', { Origin: 'http://127.0.0.1:5173', 'Sec-Fetch-Site': 'same-origin' })).status === 200)
    check('…judged by the Host the request was sent to', (await raw('GET', '/api/agents', { Host: 'dash.tailnet.example:3001', Origin: 'https://dash.tailnet.example' })).status === 200 &&
      (await raw('GET', '/api/agents', { Host: 'dash.tailnet.example:3001', Origin: 'https://other.tailnet.example' })).status === 403)
    check('a request with neither header (a script, the assistant) passes as before', (await raw('GET', '/api/agents')).status === 200 && (await raw('GET', '/api/agents/jobs')).status === 200)
    const ge = await raw('POST', '/api/agents/event', { Origin: EVIL, 'x-agents-token': token }, { v: 1, ts: Date.now(), machine: PC, session_id: 'g-1', hook_event_name: 'SessionStart' })
    const gc = await raw('POST', '/api/agents/jobs/claim', { Origin: EVIL, 'x-agents-token': token }, { machine: PC, folders: [] })
    check('what a computer posts is let through on its token, whatever else the request says', ge.status === 200 && gc.status === 200)
    check('…and the scripts and their versions are public', (await raw('GET', '/api/agents/agents-report.cjs', { Origin: EVIL })).status === 200 && (await raw('GET', '/api/agents/manifest', { Origin: EVIL })).status === 200)

    // Leave nothing behind (with --serve the fleet starts from an empty board).
    for (const x of await jobs()) await fetch(`${base}/api/agents/jobs/${x.id}`, { method: 'DELETE' })
    for (const m of (await view()).machines) await fetch(`${base}/api/agents/machines/${encodeURIComponent(m.machine)}`, { method: 'DELETE' })
    v = await view()
    check('everything can be cleared away', v.machines.length === 0 && (await jobs()).length === 0 && v.jobs.unseen.length === 0, JSON.stringify(v.machines.map(m => m.machine)))

    if (SERVE) {
      console.log(`\n${passed} passed, ${failed} failed${failed ? `:\n  ${failures.join('\n  ')}` : ''}`)
      // Ctrl-C reaches the server too (same terminal); a plain kill of this
      // script would not, and would leave it holding :3001.
      for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => { server.kill(); process.exit(0) })
      await fleet(token, base)
      console.log(`\nA fake fleet is reporting to ${base} (Ctrl-C to stop). LOKLO_PC reads as off once it has been silent for 45 seconds.`)
      await new Promise(() => { /* until killed */ })
    }
  } finally {
    server.kill()
  }
  console.log(`\n${passed} passed, ${failed} failed${failed ? `:\n  ${failures.join('\n  ')}` : ''}`)
  process.exit(failed ? 1 : 0)
}

/**
 * --serve: a home's worth of computers, sessions and chats, kept alive, to look
 * at. Three computers and the cloud:
 *
 *   lokloComputer   current helper, Claude Code 2.1.335 inside the Claude app, signed in; a chat is running on it
 *   Loklo-Laptop    current helper, Claude Code not signed in (a chat sent to it failed saying so)
 *   LOKLO_PC        the first helper ("older version"), heard once and then off; a chat waits for it
 *   cloud           a project thread waiting on a decision, and one working, both
 *                   on the list of the project's open threads, beside three more
 *                   that only the list knows
 *
 * Sessions in every state, named from every source, started from every place;
 * chats in every state. Everything goes in the way a computer would send it.
 */
async function fleet(token: string, base: string): Promise<void> {
  const H = { 'content-type': 'application/json', 'x-agents-token': token }
  const J = { 'content-type': 'application/json' }
  const call = async (p: string, body: unknown = {}, headers: Record<string, string> = H): Promise<Record<string, unknown>> => {
    try { return (await (await fetch(`${base}${p}`, { method: 'POST', headers, body: JSON.stringify(body) })).json()) as Record<string, unknown> } catch { return {} }
  }
  const files = ((await (await fetch(`${base}/api/agents/manifest`)).json()) as { files: Record<string, string> }).files
  const WATCH = files['agents-watch.cjs'], REPORT = files['agents-report.cjs']
  const PC = 'lokloComputer', LAP = 'Loklo-Laptop', OLD = 'LOKLO_PC'
  const DASH = 'C:\\Users\\mmdan\\touchsphere-dashboard', CAL = 'C:\\Users\\mmdan\\smart-calendar', GAME = 'C:\\Users\\mmdan\\canicas'
  const MIN = 60_000

  // The three voices: a current install's hooks, its watcher reading the session file, and the first scripts.
  const hookEv = (machine: string, id: string, cwd: string, e: Record<string, unknown>) =>
    call('/api/agents/event', { v: 1, ts: Date.now(), machine, session_id: id, cwd, rv: REPORT, platform: machine === 'cloud' ? 'linux' : 'win32', ...e })
  const fileEv = (machine: string, id: string, cwd: string, e: Record<string, unknown>) =>
    call('/api/agents/event', { v: 1, ts: Date.now(), machine, session_id: id, cwd, rv: WATCH, platform: 'win32', via: 'transcript', ...e })
  const oldEv = (id: string, cwd: string, e: Record<string, unknown>) => call('/api/agents/event', { v: 1, ts: Date.now(), machine: OLD, session_id: id, cwd, ...e })

  const APP_CLAUDE = 'C:\\Users\\mmdan\\AppData\\Local\\Claude-Data\\claude_pzs8sxrjxfjjc\\claude-code\\2.1.335\\8f3a1c\\claude.exe'
  const LAP_CLAUDE = 'C:\\Users\\daniel\\.local\\bin\\claude.exe'
  const SIGN_IN = `Claude Code is not signed in for background use on ${LAP}. On that computer run: "${LAP_CLAUDE}" auth login`
  const claimPc = (running?: string) => call('/api/agents/jobs/claim', {
    machine: PC, v: 2, rv: WATCH, reportRv: REPORT, platform: 'win32', node: 'v24.18.0',
    caps: { prompts: true, run: true, autoUpdate: true, runMode: 'auto', claude: { found: true, version: '2.1.335', where: 'desktop', path: APP_CLAUDE, signedIn: true } },
    folders: [GAME, CAL, DASH], running,
  }) as Promise<{ job?: { id: string } | null }>
  const claimLap = (signedIn: boolean | null) => call('/api/agents/jobs/claim', {
    machine: LAP, v: 2, rv: WATCH, reportRv: REPORT, platform: 'win32', node: 'v22.14.0',
    caps: { prompts: true, run: true, autoUpdate: true, runMode: 'auto', claude: { found: true, version: '2.1.335', where: 'home', path: LAP_CLAUDE, signedIn, ...(signedIn === false ? { error: SIGN_IN } : {}) } },
    folders: ['C:\\Users\\daniel\\smart-calendar'],
  })
  const claimOld = () => call('/api/agents/jobs/claim', { machine: OLD, folders: ['D:\\Projects\\ai-fleet', 'D:\\Projects\\touchsphere-dashboard'] })
  const chat = (b: Record<string, unknown>) => call('/api/agents/jobs', b, J) as Promise<{ id?: string; sessionId?: string }>
  const progress = (id: string, machine: string, b: Record<string, unknown>) => call(`/api/agents/jobs/${id}/progress`, { machine, ...b })
  const answer = (id: string, machine: string, b: Record<string, unknown>) => call(`/api/agents/jobs/${id}/result`, { machine, ...b })
  const MODEL = 'claude-opus-5-5'

  // ── the computers say hello ──
  await claimPc(); await claimLap(null); await claimOld()

  // ── chats, one after another on lokloComputer; the one still running goes last ──

  // Answered, with a reply turn that was answered too; both read.
  const c = await chat({ request: 'Why does the kiosk dim while I am sitting at the desk?', machine: PC, cwd: DASH })
  if (c.id) {
    await claimPc()
    await progress(c.id, PC, { session_id: c.sessionId, mode: 'auto', model: MODEL, claude_version: '2.1.335', title: 'Kiosk dims while someone is at the desk', step: 'Read · presence.ts', steps: 6, text: 'The reader counts you as away below 1.5 s of near readings.' })
    await answer(c.id, PC, { ok: true, session_id: c.sessionId, cost_usd: 0.31, turns: 9, denials: 0, duration_ms: 74_000, claude_version: '2.1.335',
      result: 'The sensor is aimed at the chair back, so when you lean forward it reads the wall behind you (about 140 cm) and the kiosk decides you have left.\n\nThe threshold is 90 cm. Either tilt the sensor down a little, or raise the threshold to 110 cm in Settings → Hardware. I changed nothing.' })
    const r = await call(`/api/agents/jobs/${c.id}/reply`, { request: 'Raise the threshold to 110 cm and open a pull request.' }, J) as { id?: string }
    if (r.id) {
      await claimPc()
      await progress(r.id, PC, { session_id: c.sessionId, mode: 'auto', model: MODEL, claude_version: '2.1.335', step: 'Bash · Open the pull request', steps: 4, text: 'The change is one line in presence.py and one in the Settings card.' })
      await answer(r.id, PC, { ok: true, session_id: c.sessionId, cost_usd: 0.18, turns: 6, denials: 0, duration_ms: 52_000, claude_version: '2.1.335',
        result: 'Done. PR 214 raises the threshold to 110 cm and says so on the Settings card.\n\nThe reader on the Pi picks it up on its next heartbeat; nothing needs restarting.' })
    }
    await call(`/api/agents/jobs/${c.id}/seen`, {}, J)
  }

  // Answered and not read yet: several paragraphs.
  const b = await chat({ request: 'Why did Frieren S02E05 not import?', machine: PC, cwd: DASH })
  if (b.id) {
    await claimPc()
    await progress(b.id, PC, { session_id: b.sessionId, mode: 'auto', model: MODEL, claude_version: '2.1.335', title: 'Frieren S02E05 import failure', step: 'Bash · Read Sonarr\'s history for the release', steps: 11, text: 'Sonarr grabbed it twice and refused both imports.' })
    await answer(b.id, PC, { ok: true, session_id: b.sessionId, cost_usd: 0.41, turns: 14, denials: 1, duration_ms: 138_000, claude_version: '2.1.335',
      result: 'Sonarr refused the import: the file is 23 minutes long, but its title card says episode 4, which is already in the library.\n\nWhat I checked:\n- Sonarr\'s history shows two grabs of the same release group, both rejected with "episode file already imported".\n- The file\'s own title card (at 01:32) reads "Episode 4".\n- Episode 5 aired on the 29th and has no file.\n\nThe release is mislabelled, so searching again will fetch the same wrong file.\n\nFix: in Plex → Downloads, open the row, use "Pick another release" and grab the SubsPlease one (1.4 GB, 212 seeders). I did not change anything.' })
  }

  // Stopped before any computer took it.
  const f = await chat({ request: 'Rename every screenshot in Downloads by its date', machine: PC })
  if (f.id) await call(`/api/agents/jobs/${f.id}/cancel`, {}, J)

  // Failed: the laptop's Claude Code is not signed in for background use, which it only found out by trying.
  const d = await chat({ request: 'Update the weather card to show the hourly forecast', machine: LAP, cwd: 'C:\\Users\\daniel\\smart-calendar' })
  if (d.id) { await claimLap(null); await answer(d.id, LAP, { ok: false, error: SIGN_IN, claude_version: '2.1.335' }) }
  await claimLap(false)

  // Waiting for a computer that is off.
  await chat({ request: 'Pull the latest ai-fleet and run its tests', machine: OLD, cwd: 'D:\\Projects\\ai-fleet' })

  // Running now, with progress.
  const STEPS: [string, string][] = [
    ['Bash · Time each stage of the Docker build', 'Timing each stage first, so the slow one is not a guess.'],
    ['Read · Dockerfile', 'The arm64 image runs npm ci under emulation; that is most of the forty minutes.'],
    ['Read · docker-publish.yml', 'The workflow builds both platforms in one job, with no cache between runs.'],
    ['Bash · List the image layers and their sizes', 'Checking which layers are rebuilt on every push.'],
    ['Edit · Dockerfile', 'Moving the dependency install to the build platform, so only the last stage is emulated.'],
    ['Bash · Build the arm64 image once to compare', 'Building once more to measure the change.'],
  ]
  const a = await chat({ request: 'Find out why the nightly Docker build takes 40 minutes and cut it down', machine: PC, cwd: DASH })
  let step = 0
  const tick = async () => {
    if (!a.id) return
    const [s, text] = STEPS[step % STEPS.length]
    step++
    await progress(a.id, PC, { session_id: a.sessionId, mode: 'auto', model: MODEL, claude_version: '2.1.335', title: 'Cut the nightly Docker build time', step: s, steps: step, text })
    const [tool, label] = s.split(' · ')
    await hookEv(PC, a.sessionId ?? 'chat', DASH, { hook_event_name: 'PreToolUse', tool_name: tool, tool_use_id: `c${step}`, tool_label: label, entrypoint: 'sdk-cli', job: a.id })
  }
  if (a.id) {
    await claimPc()
    await hookEv(PC, a.sessionId ?? 'chat', DASH, { hook_event_name: 'SessionStart', model: MODEL, entrypoint: 'sdk-cli', job: a.id, permission_mode: 'auto' })
    await hookEv(PC, a.sessionId ?? 'chat', DASH, { hook_event_name: 'UserPromptSubmit', prompt: 'Find out why the nightly Docker build takes 40 minutes and cut it down', entrypoint: 'sdk-cli', job: a.id })
    await tick(); await tick()
  }

  // ── sessions ──

  // lokloComputer · Claude app · named by the app · working, with a tool in flight, a note and two subagents.
  const s1 = (e: Record<string, unknown>) => hookEv(PC, 'f-app-1', DASH, { entrypoint: 'claude-desktop', permission_mode: 'auto', ...e })
  await s1({ hook_event_name: 'SessionStart', model: MODEL, source: 'startup' })
  await fileEv(PC, 'f-app-1', DASH, { hook_event_name: 'TitleChanged', session_title: 'Fix stuck Sonarr and Radarr imports', title_from: 'app' })
  await fileEv(PC, 'f-app-1', DASH, { hook_event_name: 'UserPromptSubmit', prompt_replay: true, prompt_at: Date.now() - 42 * MIN, prompt: '<wake reason="mention" current-time="2026-12-06T09:12:00Z"><message from="Daniel">Three downloads have been sitting at "import pending" since last night. Find out why.</message></wake>' })
  await s1({ hook_event_name: 'UserPromptSubmit', prompt: 'Good. Now fix the two that are mislabelled, and tell me what to do about the third.\nDo not delete anything.' })
  await s1({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_use_id: 'p1', tool_input: { file_path: `${DASH}\\server\\src\\downloads.ts` } })
  await s1({ hook_event_name: 'PostToolUse', tool_name: 'Read', tool_use_id: 'p1' })
  await s1({ hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_use_id: 'p2', tool_label: 'Check each file\'s title card and length', subagent_type: 'general-purpose' })
  await s1({ hook_event_name: 'SubagentStart', agent_id: 'sa-1', agent_type: 'general-purpose' })
  await s1({ hook_event_name: 'PreToolUse', agent_id: 'sa-1', agent_type: 'general-purpose', tool_name: 'Bash', tool_use_id: 'p3', tool_label: 'Read the first two minutes of each file' })
  await s1({ hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_use_id: 'p4', tool_label: 'Find what Sonarr\'s history says about each grab', subagent_type: 'Explore' })
  await s1({ hook_event_name: 'SubagentStart', agent_id: 'sa-2', agent_type: 'Explore' })
  await s1({ hook_event_name: 'SubagentStop', agent_id: 'sa-2', agent_type: 'Explore' })
  await s1({ hook_event_name: 'PostToolUse', tool_name: 'Agent', tool_use_id: 'p4', agent_result: { status: 'completed', agentId: 'sa-2', totalToolUseCount: 9 } })
  await s1({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'p5', tool_label: 'Query the Sonarr queue' })
  await fileEv(PC, 'f-app-1', DASH, { hook_event_name: 'AssistantText', note: 'Two of the three are the same mislabelled release. Checking the queue for the third before I touch anything.' })

  // lokloComputer · terminal · named with -n · waiting on a permission prompt.
  const s2 = (e: Record<string, unknown>) => hookEv(PC, 'f-term-1', CAL, { entrypoint: 'cli', session_title: 'grocery-voice-entry', permission_mode: 'default', ...e })
  await s2({ hook_event_name: 'SessionStart', model: MODEL })
  await s2({ hook_event_name: 'UserPromptSubmit', prompt: 'Add voice entry to the grocery list and push it when the build passes.' })
  await s2({ hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_use_id: 'g1', tool_label: 'GroceryScreen.tsx' })
  await s2({ hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_use_id: 'g1' })
  await s2({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'g2', tool_label: 'Push the branch' })
  await s2({ hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_label: 'Push the branch' })

  // lokloComputer · Claude app · named by its first prompt (wrapper off) · finished: your turn, with what Claude concluded.
  const s3 = (e: Record<string, unknown>) => hookEv(PC, 'f-app-2', GAME, { entrypoint: 'claude-desktop', permission_mode: 'auto', ...e })
  await s3({ hook_event_name: 'SessionStart', model: MODEL })
  await s3({ hook_event_name: 'UserPromptSubmit', prompt: '<wake reason="mention" current-time="2026-12-06T08:40:00Z"><message from="Daniel">Add a dark mode toggle to the settings sheet. Keep it per device.</message></wake>' })
  await s3({ hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_use_id: 'm1', tool_label: 'SettingsSheet.tsx' })
  await s3({ hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_use_id: 'm1' })
  await s3({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'm2', tool_label: 'Build the client' })
  await s3({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 'm2' })
  await s3({ hook_event_name: 'Stop', said: 'The settings sheet has a Light / Dark / Auto switch now, kept per device in localStorage like the kiosk flag.\n\nAuto follows sunrise and sunset from the weather poll, and falls back to 07:00–19:00 when the weather has not answered. The build passes; nothing is pushed yet. Do you want a pull request?' })

  // lokloComputer · VS Code · waiting on a question.
  const s4 = (e: Record<string, unknown>) => hookEv(PC, 'f-vsc-1', 'C:\\Users\\mmdan\\ai-fleet', { entrypoint: 'claude-vscode', permission_mode: 'auto', ...e })
  await s4({ hook_event_name: 'SessionStart', model: 'claude-sonnet-5' })
  await s4({ hook_event_name: 'UserPromptSubmit', prompt: 'Write the importer for last year\'s sales reports.' })
  await s4({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_use_id: 'v1', tool_label: 'app-store.ts' })
  await s4({ hook_event_name: 'PostToolUse', tool_name: 'Read', tool_use_id: 'v1' })
  await s4({ hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', tool_use_id: 'v2', tool_label: 'Should a day Apple has since restated replace the stored one, or be kept beside it?' })

  // lokloComputer · a script · paused on background work.
  const s5 = (e: Record<string, unknown>) => hookEv(PC, 'f-sdk-1', DASH, { entrypoint: 'sdk-cli', permission_mode: 'auto', ...e })
  await s5({ hook_event_name: 'SessionStart', model: 'claude-sonnet-5' })
  await s5({ hook_event_name: 'UserPromptSubmit', prompt: 'Run the full test suite on both platforms and report only what fails.' })
  await s5({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'k1', tool_label: 'Start the arm64 test run', run_in_background: true })
  await s5({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 'k1' })
  await s5({ hook_event_name: 'Stop', said: 'Both runs are going in the background. I will report when they finish.', background_tasks: [{ type: 'bash', status: 'running' }, { type: 'bash', status: 'running' }] })

  // lokloComputer · terminal · stopped on an error.
  const s7 = (e: Record<string, unknown>) => hookEv(PC, 'f-term-2', GAME, { entrypoint: 'cli', permission_mode: 'auto', ...e })
  await s7({ hook_event_name: 'SessionStart', model: MODEL })
  await s7({ hook_event_name: 'UserPromptSubmit', prompt: 'Port the marble physics to fixed timesteps.' })
  await s7({ hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_use_id: 'x1', tool_label: 'physics.ts' })
  await s7({ hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_use_id: 'x1' })
  await s7({ hook_event_name: 'StopFailure', error: 'rate_limit' })

  // lokloComputer · working, and never heard from again: after five minutes it reads "no signal".
  const s9 = (e: Record<string, unknown>) => hookEv(PC, 'f-quiet-1', CAL, { entrypoint: 'cli', permission_mode: 'auto', ...e })
  await s9({ hook_event_name: 'SessionStart', model: MODEL })
  await s9({ hook_event_name: 'UserPromptSubmit', prompt: 'Why does the calendar show yesterday\'s events for a minute after midnight?' })
  await s9({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_use_id: 'y1', tool_label: 'dates.ts' })
  await s9({ hook_event_name: 'PostToolUse', tool_name: 'Read', tool_use_id: 'y1' })

  // Loklo-Laptop · terminal · working.
  const l1 = (e: Record<string, unknown>) => hookEv(LAP, 'f-lap-1', 'C:\\Users\\daniel\\smart-calendar', { entrypoint: 'cli', session_title: 'weather-hourly', permission_mode: 'auto', ...e })
  await l1({ hook_event_name: 'SessionStart', model: MODEL })
  await l1({ hook_event_name: 'UserPromptSubmit', prompt: 'Show the next 24 hours on the weather screen, as a row that scrolls.' })
  await l1({ hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_use_id: 'w1', tool_label: 'WeatherScreen.tsx' })
  await fileEv(LAP, 'f-lap-1', 'C:\\Users\\daniel\\smart-calendar', { hook_event_name: 'AssistantText', note: 'The forecast route already returns the next 24 hours; this is only the row and its sizes.' })
  // Loklo-Laptop · Claude app · finished: your turn.
  const l2 = (e: Record<string, unknown>) => hookEv(LAP, 'f-lap-2', 'C:\\Users\\daniel\\notes', { entrypoint: 'claude-desktop', permission_mode: 'auto', ...e })
  await l2({ hook_event_name: 'SessionStart', model: MODEL })
  await fileEv(LAP, 'f-lap-2', 'C:\\Users\\daniel\\notes', { hook_event_name: 'TitleChanged', session_title: 'Plan the App Store report rework', title_from: 'app' })
  await l2({ hook_event_name: 'UserPromptSubmit', prompt: 'Turn my notes on the App Store report into a plan with three steps.' })
  await l2({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_use_id: 'n1', tool_label: 'app-report-notes.md' })
  await l2({ hook_event_name: 'PostToolUse', tool_name: 'Read', tool_use_id: 'n1' })
  await l2({ hook_event_name: 'Stop', said: 'Here is the plan in three steps: store each day per country, answer any range from memory, then rebuild the panel around one chart.\n\nThe first step is the only one that changes stored data, so it should ship alone.' })

  // LOKLO_PC · the first scripts: a session shows, with what was asked and nothing of what was said.
  await oldEv('f-old-1', 'D:\\Projects\\ai-fleet', { hook_event_name: 'SessionStart', model: 'claude-sonnet-5' })
  await oldEv('f-old-1', 'D:\\Projects\\ai-fleet', { hook_event_name: 'UserPromptSubmit', prompt: 'Make the fleet installer pick the biggest disk that is not the system one.' })
  await oldEv('f-old-1', 'D:\\Projects\\ai-fleet', { hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_use_id: 'o1', tool_label: 'install.sh' })
  await oldEv('f-old-1', 'D:\\Projects\\ai-fleet', { hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_use_id: 'o1' })
  await oldEv('f-old-1', 'D:\\Projects\\ai-fleet', { hook_event_name: 'Stop' })

  // The project's open threads, as a thread's list_threads tool answers: the
  // two whose sessions report below, three known only from the list (one of
  // them open for three weeks), one that finished and was never resolved, and
  // two resolved ones that must not show.
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString()
  await call('/api/agents/threads', {
    project: 'Home lab', total: 8,
    sessions: [
      { thread_id: 'cmsg_fleetThread000001', session_id: 'cse_01FLEETAAAAAAAAAAAAAAAA', title: 'Claude corner rework', state: 'working', created_at: ago(25 * 60 * MIN), last_activity_at: ago(MIN) },
      { thread_id: 'cmsg_fleetThread000002', session_id: 'cse_01FLEETBBBBBBBBBBBBBBBB', title: 'Fix the Safari export', state: 'working', created_at: ago(40 * MIN), last_activity_at: ago(MIN) },
      { thread_id: 'cmsg_fleetThread000003', session_id: 'cse_01FLEETCCCCCCCCCCCCCCCC', title: 'Set up automatic subtitles for the Plex library', state: 'blocked', created_at: ago(50 * MIN), last_activity_at: ago(25 * MIN) },
      { thread_id: 'cmsg_fleetThread000004', session_id: 'cse_01FLEETDDDDDDDDDDDDDDDD', title: 'Fix stuck Sonarr and Radarr imports', state: 'review_ready', created_at: ago(90 * MIN), last_activity_at: ago(20 * MIN) },
      { thread_id: 'cmsg_fleetThread000005', session_id: 'cse_01FLEETEEEEEEEEEEEEEEEE', title: 'Fix Loklo-Laptop as AI service', state: 'review_ready', created_at: ago(21 * 24 * 60 * MIN), last_activity_at: ago(21 * 24 * 60 * MIN) },
      { thread_id: 'cmsg_fleetThread000006', title: 'Fix slow Plex playback', state: 'done', resolved: true, last_activity_at: ago(18 * 24 * 60 * MIN) },
      { thread_id: 'cmsg_fleetThread000007', title: 'Add Apple Ads tracking to App Store', state: 'done', resolved: true, last_activity_at: ago(13 * 24 * 60 * MIN) },
      { thread_id: 'cmsg_fleetThread000008', session_id: 'cse_01FLEETHHHHHHHHHHHHHHHH', title: 'Minecraft realistic shaders pack', state: 'done', status: 'archived', created_at: ago(47 * 24 * 60 * MIN), last_activity_at: ago(46 * 24 * 60 * MIN) },
    ],
  })
  // The claude.ai/code sessions that belong to no project, as list_sessions answers.
  await call('/api/agents/threads', {
    complete: true,
    ccr: { data: [
      { id: 'session_01FLEETCLOUDAAAAAAAAAA', title: 'Wake up loklopc computer', session_status: 'SESSION_STATUS_IDLE', status_bucket: 'SESSION_STATUS_BUCKET_BLOCKED', environment_kind: 'anthropic_cloud', created_at: ago(46 * 24 * 60 * MIN), updated_at: ago(45 * 24 * 60 * MIN),
        post_turn_summary: { recent_action: 'Wrote the wake-on-LAN script and tested it against the laptop', needs_action: 'Say which network card loklo_pc uses, so the magic packet goes to the right one' } },
      { id: 'session_01FLEETCLOUDBBBBBBBBBB', title: 'Anima model text limit check', session_status: 'SESSION_STATUS_IDLE', status_bucket: 'SESSION_STATUS_BUCKET_COMPLETED', environment_kind: 'anthropic_cloud', updated_at: ago(53 * 24 * 60 * MIN),
        post_turn_summary: { recent_action: 'Removed the 900-character cap for the Anima styles' } },
      { id: 'session_01FLEETCLOUDCCCCCCCCCC', title: 'Calendar light and dark modes', session_status: 'SESSION_STATUS_IDLE', status_bucket: 'SESSION_STATUS_BUCKET_COMPLETED', environment_kind: 'anthropic_cloud', updated_at: ago(60 * 24 * 60 * MIN) },
      { id: 'session_01FLEETCLOUDDDDDDDDDDD', title: 'An archived one', session_status: 'SESSION_STATUS_ARCHIVED', status_bucket: 'SESSION_STATUS_BUCKET_COMPLETED', environment_kind: 'anthropic_cloud', updated_at: ago(80 * 24 * 60 * MIN) },
      { id: 'session_01FLEETCLOUDEEEEEEEEEE', title: 'A session on a computer', session_status: 'SESSION_STATUS_IDLE', status_bucket: 'SESSION_STATUS_BUCKET_COMPLETED', environment_kind: 'bridge', updated_at: ago(60 * MIN) },
    ] },
  })
  // Every conversation on two of the computers, as their helpers send it: the
  // open ones (the same ids as the sessions above), earlier ones, and the
  // ones project threads started there.
  const at = (ms: number) => Date.now() - ms
  const DAYS = 24 * 60 * MIN
  await call('/api/agents/conversations', { machine: PC, v: 2, rows: [
    { id: 'f-app-1', app: true, title: 'Fix stuck Sonarr and Radarr imports', cwd: DASH, lastAt: at(MIN), turns: 6 },
    { id: 'f-app-2', app: true, title: 'Marble physics', cwd: GAME, lastAt: at(4 * MIN), turns: 9 },
    { id: 'f-term-1', title: '', cwd: CAL, lastAt: at(6 * MIN), first: 'Add voice entry to the grocery list.' },
    { id: 'f-conv-0001', app: true, title: 'Subtitles: which sources are free', cwd: DASH, createdAt: at(2 * DAYS), lastAt: at(26 * 60 * MIN), turns: 14, status: 'blocked', want: 'Say whether to sign up for OpenSubtitles VIP' },
    { id: 'f-conv-0002', app: true, title: 'Move the model folder to D:', cwd: 'C:\\Users\\mmdan\\Desktop\\ai-fleet', createdAt: at(4 * DAYS), lastAt: at(3 * DAYS), turns: 21, status: 'completed' },
    { id: 'f-conv-0003', app: true, title: 'Why Whisper mishears names', cwd: DASH, lastAt: at(6 * DAYS), turns: 8, status: 'completed' },
    { id: 'f-conv-0004', title: '', cwd: GAME, lastAt: at(9 * DAYS), first: 'Make the marbles bounce off the walls with a little spin.' },
    { id: 'f-conv-0005', app: true, title: 'Draw panel: gallery columns', cwd: DASH, lastAt: at(12 * DAYS), turns: 5, status: 'completed' },
    { id: 'f-conv-0006', app: true, title: 'Plex library drive is full', cwd: 'C:\\Users\\mmdan', lastAt: at(19 * DAYS), turns: 11, status: 'review_ready' },
    { id: 'f-conv-0007', app: true, title: 'Tailscale exit node for the kiosk', cwd: 'C:\\Users\\mmdan', lastAt: at(33 * DAYS), turns: 3, status: 'completed' },
    ...Array.from({ length: 6 }, (_, i) => ({ id: `f-help-000${i}`, app: true, helper: true, title: 'Local session (from a project)', cwd: 'C:\\Users\\mmdan', lastAt: at((i + 1) * 5 * 60 * MIN), status: 'completed',
      first: ['Read the dashboard\'s thread list and report it.', 'Run the self-update on the dashboard.', 'Check which Claude Code the helper found.', 'Copy the model list to the laptop.', 'Read the Sonarr queue.', 'Restart the AI containers.'][i] })),
  ] })
  await call('/api/agents/conversations', { machine: LAP, v: 2, rows: [
    { id: 'f-lap-1', title: '', cwd: 'C:\\Users\\daniel\\smart-calendar', lastAt: at(2 * MIN), first: 'Add an hourly row to the weather screen.' },
    { id: 'f-conv-0101', app: true, title: 'Match the laptop\'s AI models', cwd: 'C:\\Users\\daniel\\Desktop\\ai-fleet', lastAt: at(5 * DAYS), turns: 17, status: 'completed' },
    { id: 'f-conv-0102', app: true, title: 'Grocery list voice entry', cwd: 'C:\\Users\\daniel\\smart-calendar', lastAt: at(15 * DAYS), turns: 7, status: 'blocked', want: 'Try it on the kiosk and say whether the mic picks you up' },
  ] })

  // cloud · a project thread, named by its own rename, waiting on a decision card.
  const t1 = (e: Record<string, unknown>) => hookEv('cloud', 'f-cloud-1', '/home/user/touchsphere-dashboard', { remote: true, entrypoint: 'remote_projects', thread: 'cmsg_fleetThread000001', ...e })
  await t1({ hook_event_name: 'SessionStart', model: MODEL })
  await t1({ hook_event_name: 'UserPromptSubmit', prompt: '<wake reason="mention" current-time="2026-12-06T10:02:00Z"><message from="Daniel">Rework the Claude corner so a row says what the session is doing.</message></wake>' })
  await t1({ hook_event_name: 'PreToolUse', tool_name: 'mcp__hearthbot__rename_thread', tool_use_id: 'h1', tool_label: 'Claude corner rework' })
  await t1({ hook_event_name: 'PostToolUse', tool_name: 'mcp__hearthbot__rename_thread', tool_use_id: 'h1' })
  await t1({ hook_event_name: 'PreToolUse', tool_name: 'mcp__hearthbot__request_decision', tool_use_id: 'h2', tool_label: 'Merge the Claude corner rework now, or after you have looked at the screenshots?' })
  await t1({ hook_event_name: 'PostToolUse', tool_name: 'mcp__hearthbot__request_decision', tool_use_id: 'h2' })
  await t1({ hook_event_name: 'Stop', said: 'The rework is ready on its branch. I have asked whether to merge it now.' })
  // cloud · another thread, working.
  const t2 = (e: Record<string, unknown>) => hookEv('cloud', 'f-cloud-2', '/home/user/smart-calendar', { remote: true, entrypoint: 'remote_projects', thread: 'cmsg_fleetThread000002', ...e })
  await t2({ hook_event_name: 'SessionStart', model: MODEL })
  await t2({ hook_event_name: 'UserPromptSubmit', prompt: 'The Safari export of the calendar is blank. Find out why.' })
  await t2({ hook_event_name: 'PreToolUse', tool_name: 'mcp__hearthbot__rename_thread', tool_use_id: 'e1', tool_label: 'Fix the Safari export' })
  await t2({ hook_event_name: 'PostToolUse', tool_name: 'mcp__hearthbot__rename_thread', tool_use_id: 'e1' })
  await t2({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_use_id: 'e2', tool_label: 'TimeGrid.tsx' })

  // What comes and goes: a session just opened with nothing heard from it yet
  // (it would be dropped after half an hour), and one that has just ended
  // (dropped after five minutes). Both are made again every four minutes.
  const passing = async () => {
    await hookEv(PC, 'f-app-3', 'C:\\Users\\mmdan\\notes', { hook_event_name: 'SessionStart', model: MODEL, entrypoint: 'claude-desktop' })
    const s8 = (e: Record<string, unknown>) => hookEv(PC, 'f-term-3', DASH, { entrypoint: 'cli', permission_mode: 'auto', ...e })
    await s8({ hook_event_name: 'SessionStart', model: MODEL })
    await s8({ hook_event_name: 'UserPromptSubmit', prompt: 'Bump the version and tag the release.' })
    await s8({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'z1', tool_label: 'Tag the release' })
    await s8({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 'z1' })
    await s8({ hook_event_name: 'Stop', said: 'Tagged v2.14.0 and pushed the tag. The image is building.' })
    await s8({ hook_event_name: 'SessionEnd', reason: 'prompt_input_exit' })
  }
  await passing()

  // ── keeping it alive ──
  //
  // The computers that are on ask for work every five seconds, as they would
  // (lokloComputer naming the chat it runs); LOKLO_PC never asks again. Once a
  // minute the working sessions move on a step, so nothing but f-quiet-1 goes quiet.
  const MOVES: Record<string, [string, string, string][]> = {
    'f-app-1': [['Bash', 'Query the Sonarr queue', 'Two of the three are the same mislabelled release. Checking the queue for the third before I touch anything.'],
      ['Read', 'media-stack.ts', 'The third one is waiting on a quality cutoff, not on a bad file.'],
      ['Bash', 'Read Radarr\'s history for the film', 'Radarr refused it for being a lower quality than the one already there.']],
    'f-lap-1': [['Edit', 'WeatherScreen.tsx', 'The forecast route already returns the next 24 hours; this is only the row and its sizes.'],
      ['Bash', 'Build the client', 'Building to check the row fits the 1920 by 1080 layout.'],
      ['Read', 'FitToScreen.tsx', 'Sizes stay in design pixels, so the row needs no breakpoint.']],
  }
  let beat = 0
  const move = async () => {
    beat++
    for (const [id, moves] of Object.entries(MOVES)) {
      const machine = id === 'f-lap-1' ? LAP : PC
      const cwd = id === 'f-lap-1' ? 'C:\\Users\\daniel\\smart-calendar' : DASH
      const [tool, label, note] = moves[beat % moves.length]
      const extra = { entrypoint: id === 'f-lap-1' ? 'cli' : 'claude-desktop' }
      await hookEv(machine, id, cwd, { hook_event_name: 'PostToolUse', tool_name: moves[(beat - 1) % moves.length][0], ...extra })
      await hookEv(machine, id, cwd, { hook_event_name: 'PreToolUse', tool_name: tool, tool_use_id: `k${beat}`, tool_label: label, ...extra })
      await fileEv(machine, id, cwd, { hook_event_name: 'AssistantText', note })
    }
    await hookEv(PC, 'f-app-1', DASH, { hook_event_name: 'PreToolUse', agent_id: 'sa-1', agent_type: 'general-purpose', tool_name: 'Bash', tool_use_id: `s${beat}`, tool_label: 'Read the first two minutes of each file', entrypoint: 'claude-desktop' })
    await hookEv('cloud', 'f-cloud-2', '/home/user/smart-calendar', { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_use_id: `r${beat}`, tool_label: beat % 2 ? 'dates.ts' : 'TimeGrid.tsx', remote: true, entrypoint: 'remote_projects' })
    if (beat % 4 === 0) await passing()
  }
  setInterval(() => { void claimPc(a.id); void claimLap(false) }, 5000)
  setInterval(() => { void tick() }, 12_000)
  setInterval(() => { void move() }, MIN)
}

main().catch(err => { console.error(err); process.exit(1) })
