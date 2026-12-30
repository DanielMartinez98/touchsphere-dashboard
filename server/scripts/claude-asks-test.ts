// Proves answering Claude from the dashboard (src/agents-asks.ts) end to end:
// the REAL reporter script in answer mode (the PermissionRequest hook Claude
// Code runs), the REAL server, a pretend kiosk, and the chat route.
//
//   npm run test:asks        (from server/)
//
// What it checks: a question Claude asks reaches the board and is read out on
// the kiosk with its options; "the second one" said back answers it without a
// model, and the hook prints Claude Code's own allow-with-answers shape; a tap
// on Don't allow refuses a permission; nobody answering means the hook prints
// nothing (so the computer asks on its own screen); answering at the computer
// ends the question here; off means the hook does not wait at all; a cloud
// session and a chat the dashboard started never wait; the voice tool picks
// by number, by name and by yes/no.

import http from 'http'
import net from 'net'
import os from 'os'
import fs from 'fs'
import path from 'path'
import { spawn, type ChildProcess } from 'child_process'

const SERVER_DIR = path.resolve(__dirname, '..')
const REPORTER = path.resolve(SERVER_DIR, '../scripts/agents/agents-report.cjs')
const TOKEN = 'asks-test-token-0123456789'

let passed = 0
let failed = 0
function check(name: string, ok: boolean, detail: unknown = ''): void {
  if (ok) { passed++; console.log(`  ✓ ${name}`) }
  else    { failed++; console.log(`  ✗ ${name}${detail ? `\n      ${typeof detail === 'string' ? detail : JSON.stringify(detail).slice(0, 600)}` : ''}`) }
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
void http

async function freePort(): Promise<number> {
  const s = net.createServer()
  await new Promise<void>(r => s.listen(0, '127.0.0.1', r))
  const port = (s.address() as net.AddressInfo).port
  await new Promise<void>(r => s.close(() => r()))
  return port
}

async function boot(env: Record<string, string>) {
  const port = await freePort()
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-asks-'))
  let out = ''
  const child: ChildProcess = spawn(process.execPath, [
    '-r', path.join(SERVER_DIR, 'node_modules/ts-node/register/transpile-only'),
    path.join(SERVER_DIR, 'src/index.ts'),
  ], {
    cwd: tmp,
    env: {
      PATH: process.env['PATH'] ?? '', HOME: tmp,
      TS_NODE_PROJECT: path.join(SERVER_DIR, 'tsconfig.json'),
      NODE_ENV: 'development', PORT: String(port), CACHE_DIR: path.join(tmp, 'cache'),
      AUDIO_DIR: path.join(tmp, 'audio'), AVATAR_DIR: path.join(tmp, 'avatar'),
      OPENWEATHER_API_KEY: 'test-key-not-real',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout?.on('data', (d: Buffer) => { out += d.toString() })
  child.stderr?.on('data', (d: Buffer) => { out += d.toString() })
  const deadline = Date.now() + 90_000
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`server exited early (${child.exitCode}):\n${out.slice(-2000)}`)
    try { if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) break } catch { /* not up yet */ }
    await sleep(250)
  }
  return {
    base: `http://127.0.0.1:${port}`,
    log: () => out,
    stop: () => new Promise<void>(resolve => {
      child.once('exit', () => { fs.rmSync(tmp, { recursive: true, force: true }); resolve() })
      child.kill('SIGTERM')
      setTimeout(() => child.kill('SIGKILL'), 5000).unref()
    }),
  }
}

/** A pretend kiosk: one SSE connection, recording every `nudge` frame. */
async function kiosk(base: string) {
  const frames: ({ id: string; source: string; text: string } | null)[] = []
  let seen = 0
  const ctrl = new AbortController()
  const res = await fetch(`${base}/api/system/events?role=kiosk`, { signal: ctrl.signal })
  void (async () => {
    const reader = res.body!.getReader()
    const dec = new TextDecoder()
    let buf = '', event = ''
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        buf += dec.decode(value, { stream: true })
        let i: number
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1)
          if (line.startsWith('event:')) event = line.slice(6).trim()
          else if (line.startsWith('data:') && event === 'nudge') frames.push(JSON.parse(line.slice(5)).nudge)
          else if (!line) event = ''
        }
      }
    } catch { /* aborted */ }
  })()
  return {
    /** The next offer not handed out yet, waiting up to timeoutMs for one. */
    async next(timeoutMs: number) {
      const until = Date.now() + timeoutMs
      while (Date.now() < until) {
        while (seen < frames.length) { const f = frames[seen++]; if (f) return f }
        await sleep(100)
      }
      return null
    },
    close: () => ctrl.abort(),
  }
}

/** Runs the reporter as Claude Code runs it: hook JSON on stdin, decision on stdout. */
function runHook(base: string, input: unknown, env: Record<string, string> = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-asks-home-'))
  const started = Date.now()
  const child = spawn(process.execPath, [REPORTER, 'answer'], {
    env: { PATH: process.env['PATH'] ?? '', HOME: home, USERPROFILE: home, TS_AGENTS_URL: base, TS_AGENTS_TOKEN: TOKEN, TS_AGENTS_MACHINE: 'LOKLO_PC', ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let out = ''
  child.stdout.on('data', d => { out += d })
  child.stdin.end(JSON.stringify(input))
  return new Promise<{ out: string; code: number | null; ms: number }>(resolve => child.on('exit', code => resolve({ out, code, ms: Date.now() - started })))
}

const QUESTION = {
  session_id: 'sess-q1', hook_event_name: 'PermissionRequest', cwd: 'C:\\Users\\mmdan\\touchsphere-dashboard', permission_mode: 'default',
  tool_name: 'AskUserQuestion',
  tool_input: { questions: [{ question: 'Which framework?', header: 'Framework', multiSelect: false,
    options: [{ label: 'React', description: 'Component library' }, { label: 'Vue', description: 'Progressive framework' }] }] },
}
const PERMISSION = {
  session_id: 'sess-p1', hook_event_name: 'PermissionRequest', cwd: '/home/d/smart-calendar', permission_mode: 'default',
  tool_name: 'Bash', tool_input: { command: 'rm -rf node_modules', description: 'Remove node_modules directory' },
}

async function main(): Promise<void> {
  const s = await boot({ AGENTS_TOKEN: TOKEN })
  const call = async (method: string, p: string, b?: unknown) => {
    const res = await fetch(`${s.base}${p}`, { method, headers: b === undefined ? {} : { 'content-type': 'application/json' }, body: b === undefined ? undefined : JSON.stringify(b) })
    return { status: res.status, json: await res.json().catch(() => null) as any }
  }
  const waiting = async () => ((await call('GET', '/api/agents/asks')).json.asks as any[]).filter(a => a.state === 'waiting')
  const until = async (f: () => Promise<boolean>, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await f()) return true; await sleep(100) } return false }

  try {
    await call('POST', '/api/nudges/settings', { quietFrom: '00:00', quietTo: '00:00' })
    const k = await kiosk(s.base)
    await call('POST', '/api/nudges/activity')

    console.log('A question, answered out loud')
    const hook1 = runHook(s.base, QUESTION)
    check('the question reaches the board', await until(async () => (await waiting()).length === 1))
    const a1 = (await waiting())[0]
    check('…with its options, its computer and its folder', a1?.machine === 'LOKLO_PC' && a1?.project === 'touchsphere-dashboard' && a1?.questions?.[0]?.options?.length === 2, a1)
    const said = await k.next(5000)
    check('the kiosk is asked to read it out', !!said && said.source === 'claude', said ?? s.log().slice(-1200))
    check('…question and numbered options', !!said && /Which framework\?/.test(said.text) && /Option 1, React/.test(said.text) && /Option 2, Vue/.test(said.text), said?.text)
    const chat = await call('POST', '/api/chat', { messages: [{ role: 'assistant', content: said?.text ?? '' }, { role: 'user', content: 'the second one' }] })
    check('"the second one" is answered without a model', chat.status === 200 && /Vue/.test(chat.json?.reply ?? '') && chat.json?.model === 'direct', chat.json)
    const r1 = await hook1
    let d1: any = null; try { d1 = JSON.parse(r1.out) } catch { /* printed nothing */ }
    check('the hook prints Claude Code\'s PermissionRequest allow with the answer', d1?.hookSpecificOutput?.hookEventName === 'PermissionRequest'
      && d1?.hookSpecificOutput?.decision?.behavior === 'allow'
      && d1?.hookSpecificOutput?.decision?.updatedInput?.answers?.['Which framework?'] === 'Vue'
      && Array.isArray(d1?.hookSpecificOutput?.decision?.updatedInput?.questions), r1.out)
    check('…and exits 0 at once', r1.code === 0 && r1.ms < 6000, r1)

    console.log('A permission, refused with a tap')
    const hook2 = runHook(s.base, PERMISSION)
    await until(async () => (await waiting()).length === 1)
    const a2 = (await waiting())[0]
    check('the permission reaches the board with Claude\'s words, not the command', a2?.kind === 'permission' && a2?.label === 'Remove node_modules directory' && !JSON.stringify(a2).includes('rm -rf'), a2)
    const tap = await call('POST', `/api/agents/asks/${a2?.id}/answer`, { allow: false })
    check('the tap is taken', tap.status === 200, tap.json)
    const again = await call('POST', `/api/agents/asks/${a2?.id}/answer`, { allow: true })
    check('a second answer is refused with a sentence', again.status === 409 && /already answered/.test(again.json?.error), again.json)
    const r2 = await hook2
    let d2: any = null; try { d2 = JSON.parse(r2.out) } catch { /* nothing */ }
    check('the hook prints deny', d2?.hookSpecificOutput?.decision?.behavior === 'deny', r2.out)

    console.log('Answered at the computer instead')
    const hook3 = runHook(s.base, { ...PERMISSION, session_id: 'sess-p2' })
    await until(async () => (await waiting()).length === 1)
    await sleep(1700)
    await fetch(`${s.base}/api/agents/event`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-agents-token': TOKEN },
      body: JSON.stringify({ v: 1, machine: 'LOKLO_PC', ts: Date.now(), hook_event_name: 'PostToolUse', session_id: 'sess-p2', tool_name: 'Bash' }) })
    const r3 = await hook3
    check('the session moving on ends the question here, and the hook prints nothing', r3.out === '' && (await waiting()).length === 0, r3)
    const ended = ((await call('GET', '/api/agents/asks')).json.asks as any[]).find(a => a.sessionId === 'sess-p2')
    check('…and the board says it was answered on the computer', /on the computer/.test(ended?.goneWhy ?? ''), ended)

    console.log('Nobody answers')
    await call('POST', '/api/agents/asks/settings', { waitSec: 10 })
    const r4 = await runHook(s.base, { ...QUESTION, session_id: 'sess-q2' })
    check('after the wait the hook prints nothing (the computer asks itself)', r4.out === '' && r4.code === 0 && r4.ms >= 9000 && r4.ms < 16_000, r4)
    check('…and the question is gone from the board', (await waiting()).length === 0)

    console.log('When it must not wait')
    await call('POST', '/api/agents/asks/settings', { on: false })
    const r5 = await runHook(s.base, { ...QUESTION, session_id: 'sess-q3' })
    check('off: the hook returns at once with nothing', r5.out === '' && r5.ms < 3000, r5)
    await call('POST', '/api/agents/asks/settings', { on: true, permissions: false })
    const r6 = await runHook(s.base, { ...PERMISSION, session_id: 'sess-p3' })
    check('permissions off: a permission does not wait', r6.out === '' && r6.ms < 3000, r6)
    await call('POST', '/api/agents/asks/settings', { permissions: true, waitSec: 45 })
    const r7 = await runHook(s.base, { ...QUESTION, session_id: 'sess-q4' }, { CLAUDE_CODE_REMOTE: 'true' })
    check('a cloud session never waits', r7.out === '' && r7.ms < 3000, r7)
    const r8 = await runHook(s.base, { ...QUESTION, session_id: 'sess-q5' }, { TS_AGENTS_JOB: 'job1' })
    check('a chat the dashboard started never waits', r8.out === '' && r8.ms < 3000, r8)
    const r9 = await runHook(s.base, { ...QUESTION, session_id: 'sess-q6', tool_name: 'ExitPlanMode' })
    check('a plan is left to the computer', r9.out === '' && r9.ms < 3000, r9)
    const r10 = await runHook('http://127.0.0.1:9', { ...QUESTION, session_id: 'sess-q7' })
    check('no dashboard: the hook returns at once with nothing', r10.out === '' && r10.code === 0 && r10.ms < 7000, r10)

    console.log('The voice tool and the words')
    const hook11 = runHook(s.base, { ...QUESTION, session_id: 'sess-q8', tool_input: { questions: [{ question: 'Which colour?', options: [{ label: 'Teal' }, { label: 'Pink' }, { label: 'Gold' }] }] } })
    await until(async () => (await waiting()).length === 1)
    const chat2 = await call('POST', '/api/chat', { messages: [{ role: 'assistant', content: 'something else' }, { role: 'user', content: 'the last one' }] })
    check('a reply not to her question is left to the model', chat2.json?.model !== 'direct', chat2.json)
    const sp = (await call('GET', '/api/agents/asks')).json.asks.find((a: any) => a.sessionId === 'sess-q8')
    const t = await call('POST', `/api/agents/asks/${sp.id}/answer`, { choices: ['gold'] })
    check('a tap or word matching a label in any case picks it', t.json?.ask?.answer?.answers?.['Which colour?'] === 'Gold', t.json)
    await hook11
  } finally {
    await s.stop()
  }

  console.log('Choices (in-process)')
  process.env['CACHE_DIR'] = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-asks-unit-'))
  const { resolveChoice, yesNo } = await import('../src/agents-asks')
  const q = { question: 'Which?', options: [{ label: 'Keep the old file' }, { label: 'Replace it' }, { label: 'Ask me later' }] }
  const pick = (w: string) => resolveChoice(q, w)
  check('"the first one" → 1', pick('the first one').label === 'Keep the old file')
  check('"number 2" → 2', pick('number 2').label === 'Replace it')
  check('"the last one" → last', pick('the last one').label === 'Ask me later')
  check('"replace" → by name', pick('replace').label === 'Replace it')
  check('"go with keep the old file please" → by name', pick('go with keep the old file please').label === 'Keep the old file')
  check('unrelated words are free text, not a guess', !pick('make it blue instead').matched)
  check('yes / no', yesNo('yes, allow it') === true && yesNo("no, don't") === false && yesNo('maybe') === null)

  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}

main().catch(err => { console.error(err); process.exit(1) })
