// Proves the per-job model choice (Settings → Prompts) and the models list
// (Settings → AI models) — with no GPU and no language model.
//
//   npm run test:model-choices        (from server/)
//   npm run test:model-choices -- --serve   …and keep it running on :3001 to look at
//
// The REAL server is booted with an Ollama stood in for by a small HTTP server
// that lists three models (one that sees pictures, one that does not) and
// writes down which model every chat request named, which is the one thing
// that says a pick actually reached the job.

import http from 'http'
import net from 'net'
import os from 'os'
import fs from 'fs'
import path from 'path'
import { spawn, type ChildProcess } from 'child_process'

const SERVER_DIR = path.resolve(__dirname, '..')
const SERVE = process.argv.includes('--serve')

let passed = 0
let failed = 0
function check(name: string, ok: boolean, detail: unknown = ''): void {
  if (ok) { passed++; console.log(`  ✓ ${name}`) }
  else    { failed++; console.log(`  ✗ ${name}${detail ? `\n      ${typeof detail === 'string' ? detail : JSON.stringify(detail).slice(0, 600)}` : ''}`) }
}

async function listen(handler: http.RequestListener): Promise<{ url: string; close(): Promise<void> }> {
  const server = http.createServer(handler)
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as net.AddressInfo).port
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise<void>(r => server.close(() => r())) }
}

function body(req: http.IncomingMessage): Promise<string> {
  return new Promise(resolve => {
    const parts: Buffer[] = []
    req.on('data', (c: Buffer) => parts.push(c))
    req.on('end', () => resolve(Buffer.concat(parts).toString('utf8')))
  })
}

const MODELS = [
  { name: 'gemma4:latest', size: 9_600_000_000, details: { parameter_size: '8.0B', quantization_level: 'Q4_K_M' }, caps: ['completion', 'vision', 'tools'] },
  { name: 'qwen3.5:9b',    size: 6_600_000_000, details: { parameter_size: '9.0B', quantization_level: 'Q4_K_M' }, caps: ['completion', 'tools'] },
  { name: 'tiny-text',     size: 700_000_000,   details: { parameter_size: '1B' }, caps: ['completion'] },
]

async function fakeOllama(asked: string[]) {
  return listen(async (req, res) => {
    const text = await body(req)
    res.setHeader('content-type', 'application/json')
    if (req.url === '/api/tags') { res.end(JSON.stringify({ models: MODELS.map(({ caps: _c, ...m }) => m) })); return }
    if (req.url === '/api/show') {
      const name = (JSON.parse(text) as { model: string }).model
      const m = MODELS.find(x => x.name === name)
      if (!m) { res.statusCode = 404; res.end('{}'); return }
      res.end(JSON.stringify({ capabilities: m.caps })); return
    }
    if (req.url === '/api/chat') {
      const j = JSON.parse(text) as { model: string }
      asked.push(j.model)
      res.end(JSON.stringify({ model: j.model, message: { role: 'assistant', content: 'Hello there.' }, done: true }))
      return
    }
    res.statusCode = 404; res.end('{}')
  })
}

async function freePort(): Promise<number> {
  const s = net.createServer()
  await new Promise<void>(r => s.listen(0, '127.0.0.1', r))
  const port = (s.address() as net.AddressInfo).port
  await new Promise<void>(r => s.close(() => r()))
  return port
}

async function boot(env: Record<string, string>, cache: string) {
  const port = SERVE ? 3001 : await freePort()
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-model-choices-'))
  let out = ''
  // cwd in a temp dir so dotenv cannot read a developer's real .env.
  const child: ChildProcess = spawn(process.execPath, [
    '-r', path.join(SERVER_DIR, 'node_modules/ts-node/register/transpile-only'),
    path.join(SERVER_DIR, 'src/index.ts'),
  ], {
    cwd: tmp,
    env: {
      PATH: process.env['PATH'] ?? '', HOME: tmp,
      TS_NODE_PROJECT: path.join(SERVER_DIR, 'tsconfig.json'),
      NODE_ENV: 'development', PORT: String(port), CACHE_DIR: cache,
      AUDIO_DIR: path.join(tmp, 'audio'), AVATAR_DIR: path.join(tmp, 'avatar'),
      OPENWEATHER_API_KEY: 'test-key-not-real', DEFAULT_LAT: '0', DEFAULT_LON: '0',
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
    await new Promise(r => setTimeout(r, 250))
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


interface Choice { task: string; model: string; setting: string; defaultModel: string; defaultFrom: string; vision: boolean; options: { name: string; usable: boolean; vision?: boolean; backend: string }[]; last: unknown }
interface Prompt { id: string; group: string; modelChoice?: Choice; modelOnly?: boolean }

async function main(): Promise<void> {
  const asked: string[] = []
  const ollama = await fakeOllama(asked)
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-model-choices-cache-'))
  const s = await boot({ OLLAMA_URL: ollama.url, OLLAMA_MODEL: 'gemma4', OLLAMA_THINK: 'false' }, cache)
  const call = async (method: string, p: string, b?: unknown) => {
    const res = await fetch(`${s.base}${p}`, {
      method, headers: b === undefined ? {} : { 'content-type': 'application/json' },
      body: b === undefined ? undefined : JSON.stringify(b),
    })
    return { status: res.status, j: await res.json().catch(() => ({})) as Record<string, unknown> }
  }
  const prompts = async () => ((await call('GET', '/api/prompts')).j['prompts'] ?? []) as Prompt[]
  const card = (ps: Prompt[], id: string) => ps.find(p => p.id === id)

  try {
    console.log('\nEvery job has the same model control')
    let ps = await prompts()
    const jobs = ['assistant', 'summary', 'claude', 'guide', 'prepare', 'improver', 'vision', 'edit', 'animate']
    for (const id of jobs) {
      const c = card(ps, id)?.modelChoice
      check(`${id} has a model picker listing the three installed models`, !!c && c.options.length === 3, c)
    }
    check('Claude Code itself (the download prompt) has no picker', !card(ps, 'claudeDownload')?.modelChoice)
    check('guides and conversation notes are model-only cards', !!card(ps, 'guide')?.modelOnly && !!card(ps, 'summary')?.modelOnly)
    const chat = card(ps, 'assistant')!.modelChoice!
    check('the conversation defaults to OLLAMA_MODEL, nothing picked', chat.model === 'gemma4' && chat.setting === '' && chat.defaultFrom === 'OLLAMA_MODEL', chat)
    const vis = card(ps, 'vision')!.modelChoice!
    check('a job shown pictures cannot be given a model that cannot see',
      vis.vision && vis.options.find(o => o.name === 'tiny-text')?.usable === false && vis.options.find(o => o.name === 'gemma4:latest')?.usable === true, vis.options)
    check('a text job may use any of them', chat.options.every(o => o.usable))

    console.log('\nPicking a model reaches the job')
    let r = await call('POST', '/api/prompts/assistant', { model: 'qwen3.5:9b' })
    check('saving a pick answers 200', r.status === 200, r)
    ps = await prompts()
    check('the card now says qwen3.5:9b, picked here', card(ps, 'assistant')!.modelChoice!.model === 'qwen3.5:9b' && card(ps, 'assistant')!.modelChoice!.setting === 'qwen3.5:9b')
    check('the conversation note follows the assistant by default', card(ps, 'summary')!.modelChoice!.model === 'qwen3.5:9b')
    check('the improver did not move', card(ps, 'improver')!.modelChoice!.model === 'gemma4')
    asked.length = 0
    const reply = await call('POST', '/api/chat', { prompt: 'hello' })
    check('a conversation turn is sent to qwen3.5:9b', asked[0] === 'qwen3.5:9b' && reply.j['model'] === 'qwen3.5:9b', { asked, reply: reply.j })
    ps = await prompts()
    const last = card(ps, 'assistant')!.modelChoice!.last as { model?: string } | null
    check('its card says qwen3.5:9b answered last', last?.model === 'qwen3.5:9b', last)

    r = await call('POST', '/api/prompts/improver', { model: 'tiny-text' })
    r = await call('POST', '/api/prompts/animate', { model: 'gemma4:latest' })
    ps = await prompts()
    check('the improver keeps its pick where it always lived', card(ps, 'improver')!.modelChoice!.setting === 'tiny-text')
    const prompter = (await call('GET', '/api/image/prompter')).j
    check('…the same store Drawing reads', JSON.stringify(prompter).includes('tiny-text'), prompter)
    check('the brief follows the improver by default', card(ps, 'prepare')!.modelChoice!.model === 'tiny-text')
    check('animate has a pick of its own', card(ps, 'animate')!.modelChoice!.model === 'gemma4:latest' && card(ps, 'edit')!.modelChoice!.setting === '')

    r = await call('POST', '/api/prompts/claudeDownload', { model: 'x' })
    check('a card with no model refuses one', r.status === 400, r)

    console.log('\nThe AI models list')
    const list = (await call('GET', '/api/ai-models')).j as { servers: { models: { name: string; vision?: boolean; usedBy: { id: string }[] }[] }[]; missing: unknown[] }
    const models = list.servers.flatMap(x => x.models)
    check('it lists the three installed models', models.length === 3, list)
    check('qwen3.5:9b is used for the conversation', !!models.find(m => m.name === 'qwen3.5:9b')?.usedBy.some(u => u.id === 'chat'), models)
    check('gemma4 is marked as seeing pictures', models.find(m => m.name === 'gemma4:latest')?.vision === true)
    check('nothing is missing', list.missing.length === 0, list.missing)

    r = await call('POST', '/api/prompts/assistant', { model: 'not-installed' })
    const l2 = (await call('GET', '/api/ai-models')).j as { missing: { id: string }[] }
    check('a pick the server does not have is named as missing', l2.missing.some(m => m.id === 'chat'), l2)

    r = await call('POST', '/api/prompts/assistant', { model: '' })
    ps = await prompts()
    check('an empty pick goes back to the default', card(ps, 'assistant')!.modelChoice!.model === 'gemma4' && card(ps, 'assistant')!.modelChoice!.setting === '')
    check('the choices are on the volume', fs.existsSync(path.join(cache, 'ai-model-choices.json')))

    if (SERVE) {
      await call('POST', '/api/prompts/improver', { model: '' })
      await call('POST', '/api/prompts/animate', { model: '' })
      await call('POST', '/api/prompts/guide', { model: 'qwen3.5:9b' })
      await call('POST', '/api/chat', { prompt: 'hello' })
      console.log(`\n${passed} passed, ${failed} failed. Serving on ${s.base} (Ctrl-C to stop)`)
      await new Promise(() => { /* forever */ })
    }
  } finally {
    await s.stop()
    await ollama.close()
    fs.rmSync(cache, { recursive: true, force: true })
  }
  console.log(`\n${passed} passed, ${failed} failed`)
  if (failed) { console.log(s.log().slice(-3000)); process.exit(1) }
}

main().catch(err => { console.error(err); process.exit(1) })
