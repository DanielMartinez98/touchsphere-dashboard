// Proves the Agents corner end to end, with no Claude Code anywhere.
//
//   npm run test:agents                (from server/)
//   npm run test:agents -- --serve     …and keep a fake fleet running on :3001 to look at
//
// The REAL server is booted (src/index.ts, as `npm run dev` runs it). The
// installer the setup view hands out is run against a throwaway home folder,
// and must leave a settings.json whose hooks call the reporter. Then hook
// inputs shaped like Claude Code's are piped through that installed reporter,
// exactly as Claude Code would, and the corner's view must follow: a session
// working, a subagent started and finished, a permission prompt that puts the
// session on "needs you", a session ending. A wrong token is refused, and the
// reporter must never fail or hang whatever the dashboard does.

import net from 'net'
import os from 'os'
import fs from 'fs'
import path from 'path'
import { spawn, spawnSync, type ChildProcess } from 'child_process'

const SERVER_DIR = path.resolve(__dirname, '..')
const SCRIPTS = path.resolve(SERVER_DIR, '../scripts/agents')
const SERVE = process.argv.includes('--serve')

let passed = 0
let failed = 0
function check(name: string, ok: boolean, detail = ''): void {
  if (ok) { passed++; console.log(`  ✓ ${name}`) } else { failed++; console.log(`  ✗ ${name}${detail ? `\n      ${detail}` : ''}`) }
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
    await new Promise(r => setTimeout(r, 500))
  }
  child.kill()
  throw new Error(`the server did not come up:\n${lines.join('').slice(-2000)}`)
}

interface View {
  totals: { sessions: number; working: number; waiting: number; yourTurn?: number; subagents: number }
  machines: { machine: string; sessions: {
    key: string; state: string; project: string; title?: string; quiet: boolean
    waiting?: { kind: string; tool?: string; label?: string }
    activity?: { tool: string; label?: string }
    subagents: { id: string; type: string; label?: string; state: string }[]
  }[] }[]
  seen?: boolean
}

async function main(): Promise<void> {
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-agents-cache-'))
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-agents-home-'))
  const port = SERVE ? 3001 : await freePort()
  const pubPort = await freePort()
  const base = `http://127.0.0.1:${port}`
  const pub = `http://127.0.0.1:${pubPort}`
  const server = await boot({ CACHE_DIR: cache, OPENWEATHER_API_KEY: 'x', OLLAMA_URL: 'http://127.0.0.1:9', AGENTS_PUBLIC_URL: base, AGENTS_FUNNEL_PORT: String(pubPort) }, port)

  const view = async () => (await (await fetch(`${base}/api/agents`)).json()) as View
  const session = async (id: string, machine = 'test-box') =>
    (await view()).machines.find(m => m.machine === machine)?.sessions.find(s => s.key.endsWith(id))

  // What Claude Code does for every hook: run the command with the JSON on stdin.
  let reporter = ''
  const hook = (input: Record<string, unknown>, env: Record<string, string> = {}) => {
    const t = Date.now()
    const r = spawnSync(process.execPath, [reporter], {
      input: JSON.stringify(input), env: { ...process.env, HOME: home, USERPROFILE: home, ...env }, timeout: 5000,
    })
    return { status: r.status, ms: Date.now() - t }
  }
  const S = 'sess-aaaa-1111'
  const common = { session_id: S, cwd: '/home/daniel/touchsphere-dashboard', permission_mode: 'auto', transcript_path: '/x' }

  try {
    console.log('\nSetting a machine up')
    const setup = await (await fetch(`${base}/api/agents/setup`)).json() as { unix: string; windows: string; url: string }
    const token = /node ts-agents-install\.cjs \S+ (\S+)/.exec(setup.unix)?.[1] ?? ''
    check('the setup view hands out a command with a token', token.length >= 32 && setup.unix.includes(base), setup.unix)
    check('…and a Windows one', setup.windows.includes('iwr') && setup.windows.includes(token))
    for (const f of ['install.cjs', 'agents-report.cjs', 'agents-watch.cjs']) {
      const res = await fetch(`${base}/api/agents/${f}`)
      const body = await res.text()
      check(`GET /api/agents/${f} serves the script`, res.ok && body.includes('use strict'), `${res.status} ${body.slice(0, 80)}`)
      fs.writeFileSync(path.join(home, f === 'install.cjs' ? 'ts-agents-install.cjs' : f), body)
    }
    const pre = path.join(home, '.claude')
    fs.mkdirSync(pre, { recursive: true })
    fs.writeFileSync(path.join(pre, 'settings.json'), JSON.stringify({ model: 'opus', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] } }))
    const inst = spawnSync(process.execPath, [path.join(home, 'ts-agents-install.cjs'), base, token, 'test-box'], { env: { ...process.env, HOME: home, USERPROFILE: home, TS_AGENTS_NO_AUTOSTART: '1', TS_AGENTS_NO_PROMPTS: '1', CLAUDE_CODE_REMOTE: '' }, encoding: 'utf8' })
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
    const again = spawnSync(process.execPath, [path.join(home, 'ts-agents-install.cjs'), base, token, 'test-box'], { env: { ...process.env, HOME: home, USERPROFILE: home, TS_AGENTS_NO_AUTOSTART: '1', TS_AGENTS_NO_PROMPTS: '1', CLAUDE_CODE_REMOTE: '' } })
    const twice = JSON.parse(fs.readFileSync(path.join(pre, 'settings.json'), 'utf8'))
    const wrong = spawnSync(process.execPath, [path.join(home, 'ts-agents-install.cjs'), base, 'not-the-token', 'test-box'], { env: { ...process.env, HOME: path.join(home, 'other'), USERPROFILE: path.join(home, 'other'), TS_AGENTS_NO_AUTOSTART: '1', CLAUDE_CODE_REMOTE: '' }, encoding: 'utf8' })
    check('an install with a wrong token says so', wrong.stdout.includes('refused the token'), wrong.stdout)
    check('running it twice does not add the hooks twice', again.status === 0 && JSON.stringify(twice.hooks.PreToolUse).split('agents-report').length === 2)

    console.log('\nOne session, through the reporter')
    hook({ ...common, hook_event_name: 'SessionStart', source: 'startup', model: 'claude-opus-5-5' })
    hook({ ...common, hook_event_name: 'UserPromptSubmit', prompt: 'a secret prompt that must not leave the machine' })
    hook({ ...common, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 't1', tool_input: { command: 'rm -rf secret', description: 'Run the tests' } })
    await new Promise(r => setTimeout(r, 1300))
    let s = await session(S)
    check('the session is working', s?.state === 'working', JSON.stringify(s))
    check('…on the project named by its folder', s?.project === 'touchsphere-dashboard')
    check('…showing the tool\'s description, never the command', s?.activity?.label === 'Run the tests' && !JSON.stringify(await view()).includes('rm -rf'))
    check('the prompt never reaches the dashboard', !JSON.stringify(await view()).includes('secret prompt'))

    hook({ ...common, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 't1', tool_input: {}, tool_response: {} })
    hook({ ...common, hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_use_id: 't2', tool_input: { description: 'Survey the hooks docs', subagent_type: 'Explore' } })
    hook({ ...common, hook_event_name: 'SubagentStart', agent_id: 'ag-1', agent_type: 'Explore' })
    hook({ ...common, hook_event_name: 'PreToolUse', agent_id: 'ag-1', agent_type: 'Explore', tool_name: 'Read', tool_use_id: 't3', tool_input: { file_path: '/repo/docs/hooks.md' } })
    await new Promise(r => setTimeout(r, 1300))
    s = await session(S)
    const sub = s?.subagents[0]
    check('a subagent appears under its session', s?.subagents.length === 1 && sub?.state === 'running', JSON.stringify(s?.subagents))
    check('…labelled with the Agent call\'s description', sub?.label === 'Survey the hooks docs' && sub?.type === 'Explore')
    check('the totals count it', (await view()).totals.subagents === 1)

    hook({ ...common, hook_event_name: 'SubagentStop', agent_id: 'ag-1', agent_type: 'Explore' })
    hook({ ...common, hook_event_name: 'PostToolUse', tool_name: 'Agent', tool_use_id: 't2', tool_input: {}, tool_response: { status: 'completed', agentId: 'ag-1', totalToolUseCount: 7 } })
    await new Promise(r => setTimeout(r, 1300))
    s = await session(S)
    check('the subagent finishes', s?.subagents[0]?.state === 'done' && (await view()).totals.subagents === 0, JSON.stringify(s?.subagents))

    console.log('\nWaiting on the user')
    hook({ ...common, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 't4', tool_input: { description: 'Push the branch' } })
    hook({ ...common, hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { description: 'Push the branch' } })
    await new Promise(r => setTimeout(r, 1300))
    s = await session(S)
    let v = await view()
    check('a permission prompt puts the session on "needs you"', s?.state === 'waiting' && s?.waiting?.kind === 'permission' && v.totals.waiting === 1, JSON.stringify(s))
    check('…naming what it wants to do', s?.waiting?.label === 'Push the branch')
    hook({ ...common, hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_use_id: 't4', tool_input: {}, tool_response: {} })
    await new Promise(r => setTimeout(r, 1300))
    check('answering it puts the session back to work', (await session(S))?.state === 'working')
    hook({ ...common, hook_event_name: 'Stop' })
    await new Promise(r => setTimeout(r, 1300))
    check('Stop leaves it idle, waiting for the next prompt', (await session(S))?.state === 'idle')

    console.log('\nThe token and the reporter\'s manners')
    const forged = await fetch(`${base}/api/agents/event`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-agents-token': 'nope' }, body: JSON.stringify({ v: 1, machine: 'evil', ts: 1, hook_event_name: 'SessionStart', session_id: 'x' }) })
    check('a wrong token is refused', forged.status === 401)
    check('…and nothing appears', !(await view()).machines.some(m => m.machine === 'evil'))
    const bad = hook({ ...common, session_id: 'sess-bad', hook_event_name: 'SessionStart' }, { TS_AGENTS_TOKEN: 'nope' })
    check('the reporter still exits 0 when refused', bad.status === 0)
    const down = hook({ ...common, hook_event_name: 'PreToolUse', tool_name: 'Read' }, { TS_AGENTS_URL: 'http://10.255.255.1:9' })
    check('…and when the dashboard is unreachable, within its budget', down.status === 0 && down.ms < 2500, `${down.ms} ms`)
    const junk = spawnSync(process.execPath, [reporter], { input: 'not json', env: { ...process.env, HOME: home } })
    check('…and on input it cannot read', junk.status === 0)

    console.log('\nSessions read from their files (the watcher)')
    check('the installer copies the watcher', fs.existsSync(path.join(home, '.touchsphere', 'agents-watch.cjs')) && inst.stdout.includes('watcher:'), inst.stdout)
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
    const dry = spawnSync(process.execPath, [path.join(home, '.touchsphere', 'agents-watch.cjs'), '--dry-run'], { env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CODE_REMOTE: '' }, encoding: 'utf8' })
    check('a dry run says what it would send, and no prompt or command is in it', dry.stdout.includes('"PreToolUse"') && !dry.stdout.includes('secret'), dry.stdout + dry.stderr)
    const watcher = spawn(process.execPath, [path.join(home, '.touchsphere', 'agents-watch.cjs')], { env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CODE_REMOTE: '' }, stdio: 'ignore' })
    try {
      const until = async (ok: () => Promise<boolean>, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await ok()) return true; await new Promise(r => setTimeout(r, 250)) } return false }
      await until(async () => !!(await session(W)))
      let w = await session(W)
      check('a session opened before the install shows, from its file', w?.state === 'working' && w?.activity?.label === 'Build the game', JSON.stringify(w))
      check('…on its project', w?.project === 'canicas')
      check('a file untouched for hours is not shown as a session', !(await session('old-3333')))
      fs.appendFileSync(wfile,
        line({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'ok' }] } }) +
        line({ type: 'assistant', message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] } }))
      check('it follows the file: the turn ends and the session is idle', await until(async () => (await session(W))?.state === 'idle'), JSON.stringify(await session(W)))
      hook({ session_id: W, cwd: '/home/daniel/canicas', hook_event_name: 'UserPromptSubmit', prompt: 'x' })
      await until(async () => (await session(W))?.state === 'working')
      const turns = (await session(W) as unknown as { turns: number }).turns
      fs.appendFileSync(wfile, line({ type: 'user', message: { role: 'user', content: 'another prompt' } }) + line({ type: 'assistant', message: { role: 'assistant', stop_reason: 'end_turn', content: [] } }))
      await new Promise(r => setTimeout(r, 3500))
      w = await session(W)
      check('once the hooks report a session, its file is ignored', w?.state === 'working' && (w as unknown as { turns: number }).turns === turns, JSON.stringify(w))
      const second = spawnSync(process.execPath, [path.join(home, '.touchsphere', 'agents-watch.cjs')], { env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CODE_REMOTE: '' }, timeout: 5000 })
      check('a second watcher exits at once', second.status === 0)
    } finally { watcher.kill() }
    await fetch(`${base}/api/agents/sessions/${encodeURIComponent('test-box:' + W)}`, { method: 'DELETE' })

    console.log('\nA project thread')
    const T = { session_id: 'thread-1', cwd: '/home/user/smart-calendar', transcript_path: '/x' }
    hook({ ...T, hook_event_name: 'SessionStart', source: 'startup' }, { CLAUDE_CODE_REMOTE: '' })
    hook({ ...T, hook_event_name: 'UserPromptSubmit', prompt: 'x' })
    hook({ ...T, hook_event_name: 'PreToolUse', tool_name: 'mcp__hearthbot__rename_thread', tool_use_id: 'r1', tool_input: { title: 'Fix the weather card' } })
    await new Promise(r => setTimeout(r, 300))
    check('its title comes from rename_thread', (await session('thread-1'))?.title === 'Fix the weather card', JSON.stringify(await session('thread-1')))
    hook({ ...T, hook_event_name: 'PreToolUse', tool_name: 'mcp__hearthbot__request_decision', tool_use_id: 'd1', tool_input: { question: 'Merge PR 52 now?' } })
    hook({ ...T, hook_event_name: 'PostToolUse', tool_name: 'mcp__hearthbot__request_decision', tool_use_id: 'd1', tool_input: {} })
    hook({ ...T, hook_event_name: 'Stop' })
    await new Promise(r => setTimeout(r, 300))
    const asked = await session('thread-1')
    check('a decision card holds it at waiting through the Stop', asked?.state === 'waiting' && asked.waiting?.kind === 'decision' && asked.waiting.label === 'Merge PR 52 now?', JSON.stringify(asked))
    hook({ ...T, hook_event_name: 'UserPromptSubmit', prompt: 'yes' })
    hook({ ...T, hook_event_name: 'Stop' })
    await new Promise(r => setTimeout(r, 300))
    const v2 = await view()
    check('the answer clears it, and a finished turn counts as your turn', (await session('thread-1'))?.state === 'idle' && (v2.totals.yourTurn ?? 0) >= 1, JSON.stringify(v2.totals))
    await fetch(`${base}/api/agents/sessions/${encodeURIComponent('test-box:thread-1')}`, { method: 'DELETE' })

    console.log('\nWhat was asked: the prompt log')
    const cfgFile = path.join(home, '.touchsphere', 'agents.json')
    const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'))
    check('the installer turned prompts off when asked, and running jobs on', cfg.prompts === false && cfg.run === true, JSON.stringify(cfg))
    fs.writeFileSync(cfgFile, JSON.stringify({ ...cfg, prompts: true }))
    const P = { session_id: 'prompted-1', cwd: '/home/daniel/canicas', transcript_path: '/x' }
    hook({ ...P, hook_event_name: 'SessionStart', source: 'startup' }, { CLAUDE_CODE_REMOTE: '' })
    hook({ ...P, hook_event_name: 'UserPromptSubmit', prompt: 'Fix the login page\nand add a test for it' }, { CLAUDE_CODE_REMOTE: '' })
    await new Promise(r => setTimeout(r, 1300))
    const ps = await session('prompted-1') as unknown as { title?: string; prompts?: number; state: string; turns: number; key: string }
    check('a session from a computer that sends prompts counts them, and is named by its first line', ps?.prompts === 1 && ps.title === 'Fix the login page', JSON.stringify(ps))
    check('…but the board never carries the text', !JSON.stringify(await view()).includes('add a test for it'))
    const logs = await (await fetch(`${base}/api/agents/prompts`)).json() as { sessions: { key: string; count: number; latest: { text: string } }[] }
    check('the prompt list has it', logs.sessions.some(l => l.key === ps.key && l.latest.text.includes('add a test for it')), JSON.stringify(logs))
    const one = await (await fetch(`${base}/api/agents/prompts/${encodeURIComponent(ps.key)}`)).json() as { prompts: { text: string }[] }
    check('…and so does the session\'s own log', one.prompts?.length === 1, JSON.stringify(one))
    await fetch(`${base}/api/agents/event`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-agents-token': token },
      body: JSON.stringify({ v: 1, ts: Date.now(), machine: 'test-box', ...P, hook_event_name: 'UserPromptSubmit', prompt: 'Fix the login page\nand add a test for it', prompt_replay: true, via: 'transcript' }) })
    const again2 = await (await fetch(`${base}/api/agents/prompts/${encodeURIComponent(ps.key)}`)).json() as { prompts: unknown[] }
    check('a prompt seen again (a watcher re-reading a file) is not stored twice', again2.prompts.length === 1)
    hook({ ...P, hook_event_name: 'SessionEnd', reason: 'other' }, { CLAUDE_CODE_REMOTE: '' })
    await fetch(`${base}/api/agents/sessions/${encodeURIComponent(ps.key)}`, { method: 'DELETE' })
    const after = await (await fetch(`${base}/api/agents/prompts`)).json() as { sessions: { key: string }[] }
    check('an ended, dismissed session\'s prompts are still there to read', after.sessions.some(l => l.key === ps.key))

    console.log('\nClaude jobs: a prompt sent from the dashboard to a computer')
    const jobsGet = async () => await (await fetch(`${base}/api/agents/jobs`)).json() as { jobs: { id: string; state: string; result?: string; error?: string; why?: string; prompt: string; sessionId?: string; costUsd?: number }[]; runners: { machine: string; online: boolean }[] }
    const newJob = (b: Record<string, unknown>) => fetch(`${base}/api/agents/jobs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })
    const noPc = await newJob({ request: 'hello', machine: 'nobody-pc' })
    check('a job for a computer that never asked for work is refused with a sentence', noPc.status === 400 && /never asked/i.test(((await noPc.json()) as { error: string }).error))
    const claimNoToken = await fetch(`${base}/api/agents/jobs/claim`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ machine: 'test-box' }) })
    check('a computer asking for work without the token is refused', claimNoToken.status === 401)
    // A stand-in for Claude Code: reads the prompt on stdin, answers in -p's JSON shape.
    const fake = path.join(home, 'fake-claude')
    fs.writeFileSync(fake, `#!${process.execPath}\nlet t='';process.stdin.on('data',d=>t+=d).on('end',()=>{const a=process.argv.slice(2).join(' ');const ok=a.includes('-p')&&a.includes('--permission-mode auto')&&a.includes('--output-format json');process.stdout.write(JSON.stringify({type:'result',is_error:!ok,result:ok?('Looked at: '+t.split('\\n')[0]+' in '+process.cwd()):('bad args '+a),session_id:'fake-sess',total_cost_usd:0.02})+'\\n')})\n`)
    fs.chmodSync(fake, 0o755)
    // The earlier section's session files would come back as rows with a new watcher.
    fs.rmSync(path.join(home, '.claude', 'projects'), { recursive: true, force: true })
    const runnerProc = spawn(process.execPath, [path.join(home, '.touchsphere', 'agents-watch.cjs')], { env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CODE_REMOTE: '', TS_AGENTS_CLAUDE: fake }, stdio: 'ignore' })
    try {
      const until = async (ok: () => Promise<boolean>, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await ok()) return true; await new Promise(r => setTimeout(r, 300)) } return false }
      check('the watcher asks for work, so the computer is listed as listening', await until(async () => (await jobsGet()).runners.some(r => r.machine === 'test-box' && r.online)))
      const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-job-cwd-'))
      const j1 = await (await newJob({ request: 'Check the build', machine: 'test-box', cwd: work, write: false })).json() as { id: string; state: string }
      check('a job is queued for that computer', !!j1.id, JSON.stringify(j1))
      check('the computer runs it in Claude Code and the answer comes back', await until(async () => (await jobsGet()).jobs.find(j => j.id === j1.id)?.state === 'done'), JSON.stringify((await jobsGet()).jobs[0]))
      const d1 = (await jobsGet()).jobs.find(j => j.id === j1.id)!
      check('…with the prompt sent on stdin, in the folder asked for', d1.result === `Looked at: Check the build in ${fs.realpathSync(work)}` || d1.result === `Looked at: Check the build in ${work}`, d1.result ?? d1.error)
      check('…and its session and cost recorded', d1.sessionId === 'fake-sess' && d1.costUsd === 0.02, JSON.stringify(d1))
      const j2 = await (await newJob({ request: 'make the corner orange', machine: 'test-box', write: true })).json() as { id: string }
      check('a write-up with no language model still sends the words as they were, and says why', await until(async () => { const j = (await jobsGet()).jobs.find(x => x.id === j2.id); return j?.state === 'done' && j.prompt === 'make the corner orange' && !!j.why }), JSON.stringify((await jobsGet()).jobs.find(x => x.id === j2.id)))
      const j3 = await (await newJob({ request: 'x', machine: 'test-box', cwd: '/no/such/folder', write: false })).json() as { id: string }
      check('a folder the computer does not have fails the job with a sentence', await until(async () => { const j = (await jobsGet()).jobs.find(x => x.id === j3.id); return j?.state === 'failed' && /does not exist/.test(j.error ?? '') }))
      const dl = await fetch(`${base}/api/agents/jobs/download/${'a'.repeat(40)}`, { method: 'POST' })
      check('the download button says when qBittorrent is not set up', dl.status === 404)
    } finally { runnerProc.kill() }
    await new Promise(r => setTimeout(r, 300))
    const j4 = await (await newJob({ request: 'later', machine: 'test-box', write: false })).json() as { id: string }
    const c4 = await (await fetch(`${base}/api/agents/jobs/${j4.id}/cancel`, { method: 'POST' })).json() as { state: string }
    check('a job nobody has picked up can be cancelled', c4.state === 'cancelled', JSON.stringify(c4))
    check('…and removed', (await fetch(`${base}/api/agents/jobs/${j4.id}`, { method: 'DELETE' })).ok && !(await jobsGet()).jobs.some(j => j.id === j4.id))
    const relPub = await fetch(`${pub}/api/agents/jobs`)
    check('jobs are not on the public listener', relPub.status === 404)

    console.log('\nEnding')
    hook({ ...common, hook_event_name: 'SessionEnd', reason: 'prompt_input_exit' })
    await new Promise(r => setTimeout(r, 1300))
    v = await view()
    check('the session ends and leaves the counts', (await session(S))?.state === 'ended' && v.totals.sessions === 0, JSON.stringify(v.machines.flatMap(m => m.sessions.map(x => `${x.key} ${x.state}`))))
    const key = (await session(S))!.key
    const del = await fetch(`${base}/api/agents/sessions/${encodeURIComponent(key)}`, { method: 'DELETE' })
    check('it can be dismissed', del.ok && !(await session(S)))
    check('…leaving the computer listed', (await view()).machines.some(m => m.machine === 'test-box'))
    const gone = await fetch(`${base}/api/agents/machines/test-box`, { method: 'DELETE' })
    check('a computer can be forgotten', gone.ok && !(await view()).machines.some(m => m.machine === 'test-box'))

    console.log('\nThe public, events-only listener (for Tailscale Funnel)')
    const pubPost = (t: string) => fetch(`${pub}/api/agents/event`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-agents-token': t },
      body: JSON.stringify({ v: 1, ts: Date.now(), machine: 'cloud', session_id: 'C1', hook_event_name: 'SessionStart', cwd: '/home/user/x', remote: true }),
    })
    check('takes an event with the token', (await pubPost(token)).ok && !!(await session('C1', 'cloud')))
    check('refuses an event without it', (await pubPost('nope')).status === 401)
    check('serves the reporter', (await fetch(`${pub}/api/agents/agents-report.cjs`)).ok)
    for (const p of ['/api/agents', '/api/agents/setup', '/api/agents/prompts', '/api/agents/sessions/x', '/api/weather', '/', '/api/system/version']) {
      const r = await fetch(`${pub}${p}`, { method: p.includes('sessions') ? 'DELETE' : 'GET' })
      check(`answers nothing else (${p} → ${r.status})`, r.status === 404)
    }
    await fetch(`${base}/api/agents/machines/cloud`, { method: 'DELETE' })

    if (SERVE) {
      fleet(token, base)
      console.log(`\nA fake fleet is reporting to ${base} (Ctrl-C to stop).`)
      await new Promise(() => { /* until killed */ })
    }
  } finally {
    server.kill()
  }
  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}

/** --serve: three machines' worth of sessions, kept alive, for screenshots. */
function fleet(token: string, base: string): void {
  const post = (e: Record<string, unknown>) => fetch(`${base}/api/agents/event`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-agents-token': token }, body: JSON.stringify({ v: 1, ts: Date.now(), ...e }),
  }).catch(() => { /* keep going */ })
  const run = async () => {
    const S = (machine: string, id: string, cwd: string, title?: string) => ({ machine, session_id: id, cwd, session_title: title })
    const a = S('lokloComputer', 'f-1', 'C:\\Users\\mmdan\\touchsphere-dashboard', 'Agents corner')
    await post({ ...a, hook_event_name: 'SessionStart', model: 'claude-opus-5-5' })
    await post({ ...a, hook_event_name: 'UserPromptSubmit', prompt: 'Add a "Have Claude look at it" button to stuck downloads.\nIt should send the diagnosis to Claude Code on my PC and show the answer in the Claude corner.' })
    await post({ ...a, hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_use_id: 'x1', tool_label: 'Review the corner layout', subagent_type: 'Explore' })
    await post({ ...a, hook_event_name: 'SubagentStart', agent_id: 'a1', agent_type: 'Explore' })
    await post({ ...a, hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_use_id: 'x2', tool_label: 'Write the server test', subagent_type: 'general-purpose' })
    await post({ ...a, hook_event_name: 'SubagentStart', agent_id: 'a2', agent_type: 'general-purpose' })
    await post({ ...a, hook_event_name: 'PreToolUse', agent_id: 'a2', agent_type: 'general-purpose', tool_name: 'Edit', tool_use_id: 'x3', tool_label: 'agents-test.ts' })
    await post({ ...a, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_use_id: 'x4', tool_label: 'Build the client' })
    const b = S('Loklo-Laptop', 'f-2', '/home/daniel/smart-calendar', 'Weather card')
    await post({ ...b, hook_event_name: 'SessionStart' })
    await post({ ...b, hook_event_name: 'UserPromptSubmit' })
    await post({ ...b, hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_label: 'Push the branch' })
    const c = S('cloud', 'f-3', '/home/user/touchsphere-dashboard', 'Fix Safari export', )
    await post({ ...c, remote: true, hook_event_name: 'SessionStart' })
    await post({ ...c, remote: true, hook_event_name: 'UserPromptSubmit' })
    await post({ ...c, remote: true, hook_event_name: 'PreToolUse', tool_name: 'Read', tool_use_id: 'y1', tool_label: 'Widget.tsx' })
    const d = S('Loklo-Laptop', 'f-4', '/home/daniel/ai-fleet')
    await post({ ...d, hook_event_name: 'SessionStart' })
    await post({ ...d, hook_event_name: 'UserPromptSubmit' })
    await post({ ...d, hook_event_name: 'Stop' })
  }
  const jobs = async () => {
    const h = { 'content-type': 'application/json', 'x-agents-token': token }
    const claim = () => fetch(`${base}/api/agents/jobs/claim`, { method: 'POST', headers: h, body: JSON.stringify({ machine: 'lokloComputer', folders: ['C:\\Users\\mmdan\\touchsphere-dashboard', 'C:\\Users\\mmdan\\smart-calendar'] }) }).then(r => r.json()) as Promise<{ job: { id: string } | null }>
    await claim()
    await fetch(`${base}/api/agents/jobs/claim`, { method: 'POST', headers: h, body: JSON.stringify({ machine: 'LOKLO_PC', folders: [] }) })
    await fetch(`${base}/api/agents/jobs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ request: 'Why did Frieren S02E05 not import?', machine: 'lokloComputer', write: false }) })
    const c = await claim()
    if (c.job) await fetch(`${base}/api/agents/jobs/${c.job.id}/result`, { method: 'POST', headers: h, body: JSON.stringify({ machine: 'lokloComputer', ok: true, session_id: 's', cost_usd: 0.41,
      result: 'Sonarr refused the import: the file is 23 minutes long but its title card says episode 4, which is already in the library.\n\nThe release is mislabelled. Fix: in Plex → Downloads, use "Pick another release" and grab the SubsPlease one.' }) })
    setInterval(() => { void claim() }, 20_000)
  }
  void run()
  void jobs()
  setInterval(() => { void run() }, 60_000)
}

main().catch(err => { console.error(err); process.exit(1) })
