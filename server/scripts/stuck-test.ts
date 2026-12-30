// Proves "I'm stuck" (src/game-stuck.ts) end to end against the REAL server
// and the REAL agents watcher, with a fake screenshot command and a fake
// vision model.
//
//   npm run test:stuck        (from server/)
//
// What it checks: the watcher is asked for its screen on its next claim and
// posts it with the window title; the vision model is shown that picture with
// the chapter list, then with the chosen chapter's steps; the answer names the
// right chapter and step and serves the screenshot back; "tick the ones
// before" ticks exactly those; a computer that cannot take its screen, or a
// named computer that is not there, falls back to the first unticked step and
// says why; "screenshots": false means the computer is never asked.

import http from 'http'
import net from 'net'
import os from 'os'
import fs from 'fs'
import path from 'path'
import { spawn, type ChildProcess } from 'child_process'

const SERVER_DIR = path.resolve(__dirname, '..')
const WATCHER = path.resolve(SERVER_DIR, '../scripts/agents/agents-watch.cjs')
const TOKEN = 'stuck-test-token-0123456789abcdef'
/** `-- --serve`: seed, connect the pretend PC and stay up on :3001 to look at (needs client/dist). */
const SERVE = process.argv.includes('--serve')

let passed = 0
let failed = 0
function check(name: string, ok: boolean, detail: unknown = ''): void {
  if (ok) { passed++; console.log(`  ✓ ${name}`) }
  else    { failed++; console.log(`  ✗ ${name}${detail ? `\n      ${typeof detail === 'string' ? detail : JSON.stringify(detail).slice(0, 800)}` : ''}`) }
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

async function freePort(): Promise<number> {
  const s = net.createServer()
  await new Promise<void>(r => s.listen(0, '127.0.0.1', r))
  const port = (s.address() as net.AddressInfo).port
  await new Promise<void>(r => s.close(() => r()))
  return port
}

// ── the fake vision model ────────────────────────────────────────────────────

interface Seen { system: string; user: string; images: number; model: string }
const asked: Seen[] = []
const chatTools: string[] = []
let visionMode: 'ok' | 'not-game' = 'ok'

async function fakeOllama(): Promise<{ url: string; close(): void }> {
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', d => { body += d })
    req.on('end', () => {
      if (req.url === '/api/chat') {
        const j = JSON.parse(body) as { model: string; tools?: Array<{ function: { name: string } }>; messages: Array<{ role: string; content: string; images?: string[]; tool_name?: string }> }
        // The conversation: call im_stuck once, then say what the tool gave.
        if (j.tools) {
          const tool = j.messages.filter(m => m.role === 'tool').pop()
          const msg = tool
            ? { role: 'assistant', content: `Here: ${tool.content.slice(0, 300)}` }
            : { role: 'assistant', content: '', tool_calls: [{ function: { name: 'im_stuck', arguments: {} } }] }
          chatTools.push(tool ? `tool:${tool.content}` : 'call')
          res.setHeader('content-type', 'application/json')
          res.end(JSON.stringify({ model: j.model, message: msg, done: true }))
          return
        }
        const sys = j.messages.find(m => m.role === 'system')?.content ?? ''
        const user = j.messages.find(m => m.role === 'user')
        asked.push({ system: sys, user: user?.content ?? '', images: user?.images?.length ?? 0, model: j.model })
        const answer = /chapter list/.test(sys)
          ? (visionMode === 'ok'
              ? { game_screen: true, seen: 'Link in the poisoned swamp outside Woodfall Temple', chapter: 2, confidence: 'high' }
              : { game_screen: false, seen: 'A web browser', chapter: 0, confidence: 'high' })
          : { step: 3, why: 'the swamp is poisoned', confidence: 'medium' }
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ model: j.model, message: { role: 'assistant', content: JSON.stringify(answer) }, done: true }))
        return
      }
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ models: [] }))
    })
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  return { url: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`, close: () => server.close() }
}

// ── seed data ────────────────────────────────────────────────────────────────

const ITEM = 'mm-item-1'
function seed(cache: string): void {
  fs.mkdirSync(cache, { recursive: true })
  fs.writeFileSync(path.join(cache, 'media.json'), JSON.stringify([
    { id: ITEM, title: "The Legend of Zelda: Majora's Mask", type: 'game', status: 'in_progress', createdAt: new Date().toISOString() },
  ]))
  const step = (id: string, text: string, done = false) => ({ id, text, done })
  const now = new Date().toISOString()
  fs.writeFileSync(path.join(cache, 'guides.json'), JSON.stringify({
    [ITEM]: {
      itemId: ITEM, title: "The Legend of Zelda: Majora's Mask", organization: 'By dungeon', status: 'ready',
      createdAt: now, updatedAt: now, sources: [],
      sections: [
        { id: 'sec-clock', title: 'Clock Town', kind: 'progression', counts: true, state: 'ready',
          steps: [step('c1', 'Get the Deku Mask', true), step('c2', 'Meet the Great Fairy', true)] },
        { id: 'sec-woodfall', title: 'Woodfall Temple', kind: 'progression', counts: true, state: 'ready',
          steps: [step('w1', 'Go to the Southern Swamp'), step('w2', 'Buy the Pictograph Box'), step('w3', 'Find Koume in the woods'), step('w4', 'Enter Woodfall')] },
        { id: 'sec-snow', title: 'Snowhead Temple', kind: 'progression', counts: true, state: 'ready',
          steps: [step('s1', 'Go north to Mountain Village')] },
      ],
    },
  }))
}

// ── the server and the watcher ───────────────────────────────────────────────

async function boot(tmp: string, ollama: string) {
  const port = SERVE ? 3001 : await freePort()
  let out = ''
  const child: ChildProcess = spawn(process.execPath, [
    '-r', path.join(SERVER_DIR, 'node_modules/ts-node/register/transpile-only'),
    path.join(SERVER_DIR, 'src/index.ts'),
  ], {
    cwd: tmp,
    env: {
      PATH: process.env['PATH'] ?? '', HOME: tmp,
      TS_NODE_PROJECT: path.join(SERVER_DIR, 'tsconfig.json'),
      NODE_ENV: SERVE ? 'production' : 'development', PORT: String(port), CACHE_DIR: path.join(tmp, 'cache'),
      AUDIO_DIR: path.join(tmp, 'audio'), AVATAR_DIR: path.join(tmp, 'avatar'),
      OPENWEATHER_API_KEY: 'test-key-not-real', AGENTS_TOKEN: TOKEN, AGENTS_FUNNEL_PORT: '0',
      OLLAMA_URL: ollama, OLLAMA_MODEL: 'fake-chat', OLLAMA_VISION_MODEL: 'fake-vision',
      STUCK_SHOT_WAIT_MS: '15000',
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
  return { base: `http://127.0.0.1:${port}`, log: () => out, child }
}

/** A fake capture command: writes a small JPEG-ish file and prints the window, or fails when told to. */
function shotScript(dir: string): string {
  const file = path.join(dir, 'fake-shot.cjs')
  fs.writeFileSync(file, `
const fs = require('fs'), path = require('path')
if (fs.existsSync(path.join(${JSON.stringify(dir)}, 'fail'))) { console.error('the screen is locked or asleep'); process.exit(1) }
const real = ${JSON.stringify(process.env['FAKE_SHOT_JPG'] ?? '')}
if (real) fs.copyFileSync(real, process.argv[2]); else fs.writeFileSync(process.argv[2], Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('fake game frame'), Buffer.from([0xff, 0xd9])]))
console.log(JSON.stringify({ title: "Majora's Mask - Project64 3.0", app: 'Project64', fullscreen: true }))
`)
  return file
}

function watcher(home: string, base: string, extra: Record<string, string> = {}, file: object = {}) {
  fs.mkdirSync(path.join(home, '.touchsphere'), { recursive: true })
  // No self-update in a test: the hook reporter is not installed here, which would read as an old one.
  fs.writeFileSync(path.join(home, '.touchsphere', 'agents.json'), JSON.stringify({ autoUpdate: false, ...file }))
  let out = ''
  const child = spawn(process.execPath, [WATCHER], {
    env: { PATH: process.env['PATH'] ?? '', HOME: home, USERPROFILE: home, TS_AGENTS_URL: base, TS_AGENTS_TOKEN: TOKEN, TS_AGENTS_MACHINE: 'GAMEPC', TS_AGENTS_CLAUDE: '/nonexistent/claude', ...extra },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout?.on('data', (d: Buffer) => { out += d.toString() })
  child.stderr?.on('data', (d: Buffer) => { out += d.toString() })
  return { child, log: () => { try { return out + fs.readFileSync(path.join(home, '.touchsphere', 'watch.log'), 'utf8') } catch { return out } } }
}

async function waitFor(what: () => Promise<boolean>, ms: number): Promise<boolean> {
  const end = Date.now() + ms
  while (Date.now() < end) { if (await what()) return true; await sleep(300) }
  return false
}

async function main(): Promise<void> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-stuck-'))
  const ollama = await fakeOllama()
  seed(path.join(tmp, 'cache'))
  const srv = await boot(tmp, ollama.url)
  const shotCmd = shotScript(tmp)
  const w = watcher(path.join(tmp, 'pc'), srv.base, { TS_AGENTS_SHOT_CMD: shotCmd })
  const stuck = (body: object = {}) => fetch(`${srv.base}/api/guides/${ITEM}/stuck`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  if (SERVE) {
    console.log(`Serving on ${srv.base} with a pretend PC (GAMEPC) and a fake vision model. Ctrl-C to stop.`)
    await new Promise(() => {})
  }
  try {
    console.log('The computer says it can send its screen')
    const listed = await waitFor(async () => {
      const r = await (await fetch(`${srv.base}/api/agents`)).json() as { machines?: Array<{ machine?: string; name?: string }> }
      return JSON.stringify(r).includes('GAMEPC')
    }, 30_000)
    check('the watcher reached the dashboard', listed, w.log().slice(-800))

    console.log('I\'m stuck, read from the screen')
    const t0 = Date.now()
    const r1 = await stuck()
    const v1 = await r1.json() as Record<string, unknown>
    check('answers 200', r1.ok, v1)
    check('within the claim interval plus the capture', Date.now() - t0 < 15_000, `${Date.now() - t0} ms`)
    check('read from GAMEPC, not guessed', v1['machine'] === 'GAMEPC' && !v1['guessed'], v1)
    check('the window title came with it', v1['windowTitle'] === "Majora's Mask - Project64 3.0", v1['windowTitle'])
    check('chapter 2, Woodfall Temple', v1['chapterIndex'] === 1 && v1['sectionId'] === 'sec-woodfall', v1)
    check('step 3, Find Koume', v1['stepIndex'] === 2 && v1['stepId'] === 'w3' && v1['stepText'] === 'Find Koume in the woods', v1)
    check('says what is on screen', typeof v1['seen'] === 'string' && /swamp/i.test(String(v1['seen'])), v1['seen'])
    check('confidence is the lower of the two', v1['confidence'] === 'medium', v1['confidence'])
    check('two earlier steps are open', v1['earlierOpen'] === 2, v1['earlierOpen'])
    const first = asked[0], second = asked[1]
    check('the vision model was asked twice', asked.length === 2, asked.length)
    check('both calls carried the picture', !!first && !!second && first.images === 1 && second.images === 1)
    check('the vision model named in the env did it', first?.model === 'fake-vision', first?.model)
    check('call one listed every chapter', !!first && /1\. Clock Town/.test(first.user) && /2\. Woodfall Temple/.test(first.user) && /3\. Snowhead Temple/.test(first.user), first?.user)
    check('call one carried the window title', !!first && first.user.includes('Project64'))
    check('call two listed only Woodfall\'s steps', !!second && /3\. Find Koume/.test(second.user) && !/Mountain Village/.test(second.user), second?.user)
    const shot = typeof v1['shotUrl'] === 'string' ? await fetch(srv.base + String(v1['shotUrl'])) : null
    const bytes = shot && shot.ok ? Buffer.from(await shot.arrayBuffer()) : Buffer.alloc(0)
    check('the screenshot is served back', !!shot?.ok && bytes.includes(Buffer.from('fake game frame')) && /jpeg/.test(shot?.headers.get('content-type') ?? ''), shot?.status)
    check('the watcher kept no copy', !fs.existsSync(path.join(os.tmpdir(), 'touchsphere-shot')) || fs.readdirSync(path.join(os.tmpdir(), 'touchsphere-shot')).filter(f => f.endsWith('.jpg')).length === 0)

    console.log('Tick the steps before it')
    const rb = await fetch(`${srv.base}/api/guides/${ITEM}/steps/sec-woodfall/w3/before`, { method: 'POST' })
    const jb = await rb.json() as { ticked?: number; guide?: { sections: Array<{ id: string; steps: Array<{ id: string; done: boolean }> }> } }
    const wood = jb.guide?.sections.find(s => s.id === 'sec-woodfall')
    check('ticked two', jb.ticked === 2, jb.ticked)
    check('w1 and w2 done, w3 and w4 not', !!wood && wood.steps.map(s => s.done).join() === 'true,true,false,false', wood?.steps)

    console.log('By voice: "I\'m stuck"')
    asked.length = 0
    const rc = await fetch(`${srv.base}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: "I'm stuck", newConversation: true }) })
    const jc = await rc.json() as { reply?: string; display?: Record<string, unknown>; tools?: unknown }
    const toolText = chatTools.find(t => t.startsWith('tool:')) ?? ''
    check('the assistant called im_stuck', JSON.stringify(jc.tools ?? '').includes('im_stuck'), jc)
    check('the guide opens on the found step', jc.display?.['kind'] === 'guide' && jc.display?.['chapter'] === 'sec-woodfall' && jc.display?.['step'] === 'w3', jc.display)
    check('the tool gave the step to read', /Find Koume in the woods/.test(toolText) && /swamp/i.test(toolText), toolText.slice(0, 400))
    check('the vision model looked at the screen', asked.filter(a => a.images > 0).length === 2, asked.length)

    console.log('The screen did not show the game')
    visionMode = 'not-game'
    asked.length = 0
    const v2 = await (await stuck()).json() as Record<string, unknown>
    check('falls back to the first open step', v2['notGame'] === true && v2['stepId'] === 'w3', v2)
    check('and asks only once', asked.filter(a => a.images > 0).length === 1, asked.map(a => a.system.slice(0, 60)))
    visionMode = 'ok'

    console.log('The computer cannot take its screen')
    fs.writeFileSync(path.join(tmp, 'fail'), '1')
    const v3 = await (await stuck()).json() as Record<string, unknown>
    check('guessed, saying why', typeof v3['guessed'] === 'string' && /locked or asleep/.test(String(v3['guessed'])), v3['guessed'])
    check('still the first open step', v3['stepId'] === 'w3', v3['stepId'])
    fs.rmSync(path.join(tmp, 'fail'))

    console.log('A named computer that is not there')
    const t4 = Date.now()
    const v4 = await (await stuck({ machine: 'NOPE' })).json() as Record<string, unknown>
    check('guessed at once', typeof v4['guessed'] === 'string' && /no computer can send/.test(String(v4['guessed'])) && Date.now() - t4 < 3000, v4)

    console.log('"screenshots": false')
    w.child.kill('SIGTERM')
    await sleep(800)
    const home2 = path.join(tmp, 'pc2')
    const w2 = watcher(home2, srv.base, { TS_AGENTS_SHOT_CMD: shotCmd, TS_AGENTS_MACHINE: 'OFFPC' }, { screenshots: false })
    await waitFor(async () => JSON.stringify(await (await fetch(`${srv.base}/api/agents`)).json()).includes('OFFPC'), 30_000)
    const t5 = Date.now()
    const v5 = await (await stuck({ machine: 'OFFPC' })).json() as Record<string, unknown>
    check('never asked, guessed at once', typeof v5['guessed'] === 'string' && Date.now() - t5 < 3000, v5)
    check('and the watcher took no screenshot', !/screen sent/.test(w2.log()), w2.log().slice(-400))
    w2.child.kill('SIGTERM')
  } finally {
    w.child.kill('SIGTERM')
    srv.child.kill('SIGTERM')
    ollama.close()
    await sleep(500)
    if (failed) console.log(w.log().slice(-1500)); if (failed) console.log(srv.log().split('\n').filter(l => /stuck|agents/i.test(l)).slice(-30).join('\n'))
    fs.rmSync(tmp, { recursive: true, force: true })
  }
  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}

main().catch(err => { console.error(err); process.exit(1) })
