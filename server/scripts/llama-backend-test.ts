// npm run test:llama — the llama-server backend (llm-backend.ts) against a fake
// OpenAI-compatible server and a fake Ollama, through the real call sites:
// the picture reader (locateBox), the write-up for Claude (writeUp) and the
// raw wrapper. No GPU, no models.
import http from 'http'
import type { AddressInfo } from 'net'

let failures = 0
const check = (ok: boolean, what: string, extra?: unknown) => {
  console.log(`${ok ? '✓' : '✗'} ${what}${ok || extra === undefined ? '' : ` — ${JSON.stringify(extra).slice(0, 300)}`}`)
  if (!ok) failures++
}

interface Seen { path: string; body: Record<string, unknown> }

function server(handler: (seen: Seen) => { status: number; json: unknown }): Promise<{ url: string; seen: Seen[]; close: () => void }> {
  const seen: Seen[] = []
  const s = http.createServer((req, res) => {
    let raw = ''
    req.on('data', c => { raw += c })
    req.on('end', () => {
      let body: Record<string, unknown> = {}
      try { body = JSON.parse(raw || '{}') } catch { /* */ }
      const one = { path: req.url ?? '', body }
      seen.push(one)
      const out = handler(one)
      res.writeHead(out.status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(out.json))
    })
  })
  return new Promise(r => s.listen(0, '127.0.0.1', () => {
    r({ url: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, seen, close: () => s.close() })
  }))
}

async function main(): Promise<void> {
  let llamaAnswer = '{"left":100,"top":200,"right":300,"bottom":400}'
  let llamaStatus = 200
  const llama = await server(() => llamaStatus === 200
    ? { status: 200, json: { choices: [{ message: { role: 'assistant', content: llamaAnswer } }] } }
    : { status: llamaStatus, json: { error: 'model failed to load' } })
  const ollama = await server(seen => ({
    status: 200,
    json: { message: { role: 'assistant', content: seen.body['format'] ? '{"left":0,"top":0,"right":500,"bottom":500}' : `Written up by ${String(seen.body['model'])}: fix the thing, then check it works.` } },
  }))

  process.env['OLLAMA_URL'] = ollama.url
  process.env['OLLAMA_MODEL'] = 'gemma4'
  process.env['OLLAMA_VISION_MODEL'] = 'gemma4'
  process.env['CACHE_DIR'] = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'llama-test-'))

  const be = await import('../src/llm-backend')
  const { locateBox, visionModel, composeRedrawPrompt } = await import('../src/image-prompt')
  const { lastUse } = await import('../src/ai-usage')
  const { writeUp, claudeModel } = await import('../src/claude-jobs')
  const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex')

  // 1. Not configured: nothing changes.
  delete process.env['LLAMA_URL']
  check(visionModel() === 'gemma4' && claudeModel() === 'gemma4', 'without LLAMA_URL the models are the Ollama ones')
  await locateBox(png, 'the hat')
  check(llama.seen.length === 0 && ollama.seen.length === 1 && ollama.seen[0]!.body['model'] === 'gemma4', 'without LLAMA_URL the picture reader goes to Ollama')

  // 2. Configured: the three jobs go to llama-server.
  process.env['LLAMA_URL'] = llama.url
  check(visionModel() === 'qwen4' && claudeModel() === 'qwen4', 'with LLAMA_URL the jobs report qwen4')
  let freed = 0
  be.setVramHooks({ busy: async () => false, free: async () => { freed++ } })
  const box = await locateBox(png, 'the hat')
  const sent = llama.seen.at(-1)!
  check(sent.path === '/v1/chat/completions', 'llama-server is asked on the OpenAI path', sent.path)
  const msgs = sent.body['messages'] as Array<{ role: string; content: unknown }>
  const user = msgs.find(m => m.role === 'user')!
  const parts = user.content as Array<{ type: string; image_url?: { url: string } }>
  check(Array.isArray(parts) && parts.some(p => p.type === 'image_url' && p.image_url!.url.startsWith('data:image/png;base64,')), 'the picture rides as an image_url data URL', user.content)
  check((sent.body['response_format'] as { type?: string })?.type === 'json_object', "format:'json' becomes response_format json_object", sent.body['response_format'])
  check((sent.body['chat_template_kwargs'] as { enable_thinking?: boolean })?.enable_thinking === false, 'think:false switches thinking off', sent.body['chat_template_kwargs'])
  check(sent.body['model'] === 'qwen4' && sent.body['temperature'] === 0 && sent.body['max_tokens'] === 120, 'model, temperature and max_tokens carry over', sent.body)
  check(!!box && Math.abs(box.left - 0.1) < 1e-6 && Math.abs(box.bottom - 0.4) < 1e-6, "llama's answer reaches the caller as Ollama's", box)
  check(freed === 1, 'an idle ComfyUI is asked to let go first')

  be.setVramHooks({ busy: async () => true, free: async () => { freed++ } })
  await locateBox(png, 'the hat')
  check(freed === 1, 'a busy ComfyUI is left alone')

  const w = await writeUp('the plex thing is broken again pls look')
  check(w.by === 'qwen4' && llama.seen.at(-1)!.body['messages'] !== undefined && w.prompt === llamaAnswer, 'the write-up for Claude comes from llama-server', w)
  const u1 = lastUse('writeup')
  check(!!u1 && u1.model === 'qwen4' && !u1.backup && u1.ok, 'the AI models table records qwen4 writing it up', u1)

  // 3. llama-server fails: the same request goes to Ollama's old model.
  llamaStatus = 503
  const before = ollama.seen.length
  const w2 = await writeUp('the plex thing is broken again pls look')
  check(ollama.seen.length === before + 1 && ollama.seen.at(-1)!.body['model'] === 'gemma4', 'a failed llama call falls back to Ollama with gemma4', ollama.seen.at(-1)?.body['model'])
  check(w2.by === 'gemma4' && w2.prompt.startsWith('Written up by gemma4'), 'and the write-up says gemma4 wrote it', w2)
  const box2 = await locateBox(png, 'the hat')
  check(!!box2 && box2.right === 0.5, 'the picture reader falls back too', box2)
  const u2 = lastUse('vision')
  check(!!u2 && u2.model === 'gemma4' && u2.backup && u2.wanted === 'qwen4' && !!u2.why, 'the AI models table says the backup gemma4 stood in for qwen4, and why', u2)
  const redraw = await composeRedrawPrompt(png, 'make it night', { label: 'Test' })
  check(redraw.model === 'gemma4' && redraw.conversation?.model === 'gemma4' && redraw.conversation?.backupFor === 'qwen4' && !!redraw.conversation?.backupWhy,
    "a picture's conversation names gemma4 as the backup for qwen4, not qwen4", { model: redraw.model, conv: { ...redraw.conversation, turns: undefined } })
  const { aiModelRows } = await import('../src/routes/ai-models')
  const rows = aiModelRows()
  const vis = rows.find(r => r.id === 'vision'), imp = rows.find(r => r.id === 'improver')
  check(vis?.model === 'qwen4' && vis?.backup === 'gemma4' && !!vis?.last?.backup, 'GET /api/ai-models: reading pictures is qwen4 with gemma4 as backup, last answered by the backup', vis)
  check(!!imp && imp.backup === '' && imp.note.includes('on purpose'), 'and the improver says it stays on its own model on purpose', imp)

  // 4. llama-server down entirely.
  llamaStatus = 200
  process.env['LLAMA_URL'] = 'http://127.0.0.1:1'
  const w3 = await writeUp('the plex thing is broken again pls look')
  check(w3.by === 'gemma4', 'an unreachable llama-server falls back', w3)

  // 5. LLAMA_JOBS narrows it.
  process.env['LLAMA_URL'] = llama.url
  process.env['LLAMA_JOBS'] = 'guide'
  check(visionModel() === 'gemma4' && claudeModel() === 'gemma4', 'LLAMA_JOBS=guide keeps vision and write-ups on Ollama')
  const n = llama.seen.length
  await writeUp('the plex thing is broken again pls look')
  check(llama.seen.length === n, 'and the write-up does not touch llama-server')

  // 6. A JSON schema becomes json_schema.
  delete process.env['LLAMA_JOBS']
  const schema = { type: 'object', properties: { steps: { type: 'array' } } }
  const oa = be.toOpenAi({ model: 'qwen4', messages: [{ role: 'user', content: 'x' }], format: schema, options: { num_predict: -1 } })
  check((oa['response_format'] as { json_schema?: { schema?: unknown } })?.json_schema?.schema === schema && !('max_tokens' in oa), 'a schema becomes json_schema, num_predict -1 sets no limit', oa)

  // 7. A render asks llama-swap to unload the model first, once.
  const unloadsBefore = llama.seen.filter(x => x.path.startsWith('/api/models/unload')).length
  await be.freeLlama()
  const unloads = llama.seen.filter(x => x.path.startsWith('/api/models/unload'))
  check(unloads.length === unloadsBefore + 1 && unloads.at(-1)!.path === '/api/models/unload/qwen4', 'before a render, llama-swap is asked to unload qwen4', unloads.map(x => x.path))
  await be.freeLlama()
  check(llama.seen.filter(x => x.path.startsWith('/api/models/unload')).length === unloadsBefore + 1, 'and not again while nothing has loaded it since')

  // 8. The caller's deadline holds: a stuck llama-server is given up on when
  // the caller stops waiting, and Ollama is not sent an aborted request.
  const stuck = http.createServer(() => { /* never answers */ })
  await new Promise<void>(r => stuck.listen(0, '127.0.0.1', () => r()))
  process.env['LLAMA_URL'] = `http://127.0.0.1:${(stuck.address() as AddressInfo).port}`
  const ollamaBefore = ollama.seen.length
  const t0 = Date.now()
  let threw: unknown = null
  try {
    await be.llmChat('writeup', ollama.url, {
      method: 'POST', signal: AbortSignal.timeout(300),
      body: JSON.stringify({ model: 'qwen4', stream: false, messages: [{ role: 'user', content: 'x' }] }),
    }, 'gemma4')
  } catch (err) { threw = err }
  const took = Date.now() - t0
  check(!!threw && (threw as { name?: string }).name !== undefined && took < 3000, "a stuck llama call ends at the caller's deadline", { took, threw: String(threw) })
  check(ollama.seen.length === ollamaBefore, 'and no aborted request goes to Ollama')
  stuck.closeAllConnections(); stuck.close()

  // 9. A caller with a long budget still gets the Ollama fallback after llama fails.
  process.env['LLAMA_URL'] = llama.url
  llamaStatus = 503
  const fb = await be.llmChatDetailed('writeup', ollama.url, {
    method: 'POST', signal: AbortSignal.timeout(10_000),
    body: JSON.stringify({ model: 'qwen4', stream: false, messages: [{ role: 'user', content: 'x' }] }),
  }, 'gemma4')
  check(fb.via === 'ollama' && fb.res.ok, "a failed llama call falls back inside the caller's deadline", fb.via)
  llamaStatus = 200
  check(be.llmTimeoutMs('vision', 45_000) === 225_000 && be.llmTimeoutMs('chat' as never, 45_000) === 45_000, 'a routed job gets its Ollama budget plus llama-server\'s')

  // 10. A render waits for a running llama call before it unloads, and a call
  // that starts during the unload waits for it rather than being cut off.
  const order: string[] = []
  const slow = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      const p = req.url ?? ''
      order.push(`start ${p}`)
      setTimeout(() => {
        order.push(`end ${p}`)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(p.startsWith('/v1') ? { choices: [{ message: { role: 'assistant', content: 'ok' } }] } : {}))
      }, p.startsWith('/v1') ? 400 : 300)
    })
  })
  await new Promise<void>(r => slow.listen(0, '127.0.0.1', () => r()))
  process.env['LLAMA_URL'] = `http://127.0.0.1:${(slow.address() as AddressInfo).port}`
  const ask = () => be.llmChatDetailed('guide', ollama.url, {
    method: 'POST', signal: AbortSignal.timeout(10_000),
    body: JSON.stringify({ model: 'qwen4', stream: false, messages: [{ role: 'user', content: 'x' }] }),
  }, 'gemma4')
  const running = ask()
  await new Promise(r => setTimeout(r, 100))
  await be.freeLlama()
  check((await running).via === 'llama' && order.indexOf('start /api/models/unload/qwen4') > order.indexOf('end /v1/chat/completions'),
    'a render waits for the running llama call, then unloads', order)
  await ask(); order.length = 0
  const handoff = be.freeLlama()
  await new Promise(r => setTimeout(r, 50))
  const during = ask()
  await handoff
  check((await during).via === 'llama' && order.indexOf('start /v1/chat/completions') > order.indexOf('end /api/models/unload/qwen4'),
    'a call that starts during the unload goes out after it', order)
  slow.close()

  // 11. A call that gets no answer is recorded as a failure on the AI models
  // card, not left showing the last success, and a backup that also failed
  // is not marked as having answered.
  process.env['LLAMA_URL'] = llama.url
  const ask11 = (job: 'guide' | 'vision', url: string, model: string) => be.llmChatDetailed(job, url, {
    method: 'POST', signal: AbortSignal.timeout(5_000),
    body: JSON.stringify({ model, stream: false, messages: [{ role: 'user', content: 'x' }] }),
  }, 'gemma4')
  await ask11('guide', ollama.url, 'gemma4')
  check(lastUse('guide')?.ok === true, 'a guide answered by Ollama is recorded as answered', lastUse('guide'))
  let threw11 = false
  try { await ask11('guide', 'http://127.0.0.1:1', 'gemma4') } catch { threw11 = true }
  const u11 = lastUse('guide')
  check(threw11 && u11?.ok === false && u11.model === 'gemma4' && !!u11.why?.includes('could not be reached'),
    'an unreachable Ollama still throws, and the card shows the failure instead of the earlier success', u11)

  const broken = await server(() => ({ status: 500, json: { error: 'out of memory' } }))
  llamaStatus = 503
  const fb11 = await ask11('vision', broken.url, 'qwen4')
  const a11 = be.answeredBy(fb11.res), v11 = lastUse('vision')
  check(fb11.via === 'ollama' && !fb11.res.ok && a11?.backup === false, 'a backup that answered HTTP 500 is not marked as the backup answering', a11)
  check(v11?.ok === false && !v11.backup && !!v11.why?.includes('HTTP 503') && !!v11.why?.includes('HTTP 500'),
    'and the card says both the main model and its backup failed', v11)
  const { backupOf } = await import('../src/image-prompt')
  check(backupOf(a11).backupFor === undefined, "so a picture's AI details do not say the backup wrote its prompt", backupOf(a11))

  let threw11b = false
  try { await ask11('vision', 'http://127.0.0.1:1', 'qwen4') } catch { threw11b = true }
  const v11b = lastUse('vision')
  check(threw11b && v11b?.ok === false && !!v11b.why?.includes('HTTP 503') && !!v11b.why?.includes('could not be reached'),
    'a backup that could not be reached is recorded as a failure too, with both reasons', v11b)
  llamaStatus = 200
  broken.close()

  llama.close(); ollama.close()
  console.log(failures ? `\n${failures} failed` : '\nall passed')
  process.exit(failures ? 1 : 0)
}

void main()
