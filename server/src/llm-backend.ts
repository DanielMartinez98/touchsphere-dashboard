// A second language-model backend beside Ollama: an OpenAI-compatible server
// (llama.cpp's llama-server, usually behind llama-swap) for the jobs where a
// model Ollama cannot run well is the better pick.
//
// Why it exists: Qwen4-35B-A3B (2026-12) beat gemma4 at reading pictures,
// writing guides and writing up requests for Claude in a test on the GPU box,
// but its ~20B-parameter n-gram lookup table only stays off the graphics card
// in llama.cpp (`-ot per_layer_token_embd=CPU --load-mode mmap`). Ollama loads
// all ~37 GB. So those jobs go to llama-server, and Ollama stays for the rest.
//
// The shape is deliberately a drop-in for the fetch to Ollama's /api/chat that
// every call site already makes: llmChat() takes the same request body, sends
// an OpenAI chat completion when the job is routed here, and hands back a
// Response whose JSON is Ollama's ({ message: { content } }). So each call site
// keeps its own parsing, timeouts and never-fail fallbacks untouched.
//
// It never makes a job worse than before: when llama-server fails (box off,
// model not loaded in time, an error), the same request goes to Ollama with
// the model the job used before this existed.
//
//   LLAMA_URL      base URL of the OpenAI-compatible server, e.g.
//                  http://<gpu-box>:8090 (re-pointed per call through AI_BOXES)
//   LLAMA_MODEL    the model name that server knows, default "qwen4"
//   LLAMA_JOBS     which jobs go there: vision, guide, writeup (default all three)
//   LLAMA_TIMEOUT_MS  how long one call may take, load included (default 180 s)
//   LLAMA_FREE_COMFY  1 (default): llama-server and ComfyUI take turns with the
//                  card, since both want most of 24 GB: an idle ComfyUI is asked
//                  to unload before a llama call, and llama-swap is asked to
//                  unload the model before a render. 0: neither unloads the other

import { boxNameFor, boxUrlSettled } from './ai-box'
import { noteUse, placeOf, type AiPurpose } from './ai-usage'

export type LlmJob = 'vision' | 'guide' | 'writeup'
const ALL_JOBS: LlmJob[] = ['vision', 'guide', 'writeup']

const env = (k: string) => (process.env[k] ?? '').trim()

export function llamaUrl(): string { return env('LLAMA_URL').replace(/\/+$/, '') }
export function llamaModel(): string { return env('LLAMA_MODEL') || 'qwen4' }

function llamaJobs(): LlmJob[] {
  const raw = env('LLAMA_JOBS')
  if (!raw) return ALL_JOBS
  const want = raw.toLowerCase().split(/[\s,]+/)
  return ALL_JOBS.filter(j => want.includes(j))
}

/** Whether a job goes to llama-server first. */
export function llamaFor(job: LlmJob): boolean {
  return !!llamaUrl() && llamaJobs().includes(job)
}

/** The model name a job reports: llama's when routed there, else the Ollama one it always used. */
export function modelFor(job: LlmJob, ollamaModel: string): string {
  return llamaFor(job) ? llamaModel() : ollamaModel
}

const TIMEOUT_MS = Number(env('LLAMA_TIMEOUT_MS') || 180_000)

/**
 * The whole budget a call site should give one job: its Ollama budget, plus
 * llama-server's when the job goes there first. The caller's signal is the
 * deadline for both tries, so it has to leave room for a cold load (~60 s
 * after a render) and still give the Ollama fallback its usual time.
 */
export function llmTimeoutMs(job: LlmJob, ollamaMs: number): number {
  return llamaFor(job) ? ollamaMs + TIMEOUT_MS : ollamaMs
}

function llamaHeaders(): Record<string, string> {
  const h: Record<string, string> = { 'content-type': 'application/json' }
  const key = env('LLAMA_API_KEY')
  if (key) h['authorization'] = `Bearer ${key}`
  return h
}

// ── VRAM: taking turns with ComfyUI ─────────────────────────────────────────

interface VramHooks { busy: () => Promise<boolean>; free: () => Promise<void> }
let hooks: VramHooks | null = null

/** image.ts registers these; importing image.ts here would be a cycle. */
export function setVramHooks(h: VramHooks): void { hooks = h }

// Calls to llama-server in progress, and whether one may have left the model
// loaded. llama-swap keeps it for its `ttl` (300 s) after the last call, and
// Ollama's keep_alive:0, which the picture callers send so the card is free
// for the render that follows, has no OpenAI-side equivalent.
let inFlight = 0
let mayHoldVram = false
// Waiters for inFlight to reach 0, and the handoff to a render while it runs.
let idleWaiters: Array<() => void> = []
let unloading: Promise<void> | null = null

/** Resolves when no llama call is in progress, or after `ms` either way. */
function whenIdle(ms: number): Promise<boolean> {
  if (inFlight === 0) return Promise.resolve(true)
  return new Promise(resolve => {
    const done = (idle: boolean) => { clearTimeout(t); idleWaiters = idleWaiters.filter(w => w !== wake); resolve(idle) }
    const wake = () => done(true)
    const t = setTimeout(() => done(false), ms)
    idleWaiters.push(wake)
  })
}

function callEnded(): void {
  inFlight--
  if (inFlight === 0) for (const w of idleWaiters.splice(0)) w()
}

/**
 * A new llama call waits here while a render is taking the card, so it cannot
 * start between the render's wait and its unload and be cut off by it. The
 * caller's signal still ends the wait.
 */
async function waitForHandoff(signal?: AbortSignal | null): Promise<void> {
  while (unloading) {
    if (signal?.aborted) return
    const gate = unloading
    await new Promise<void>(resolve => {
      const stop = () => resolve()
      signal?.addEventListener('abort', stop, { once: true })
      void gate.finally(() => { signal?.removeEventListener('abort', stop); resolve() })
    })
  }
}

/**
 * Hand the card to a ComfyUI render: what keep_alive:0 did when Ollama read the
 * picture. image.ts calls it before it queues a render. It waits for llama
 * calls already running to finish (each is bounded by its own deadline), holds
 * new ones back, asks llama-swap to unload the model, then lets them go.
 * Unloading here rather than after every llama call keeps the model warm across
 * the picture reader's back-to-back calls (planner, boxes, prompt) and frees it
 * only when a render actually needs the memory.
 *
 * Two renders at once share one handoff. Plain llama-server (no llama-swap) has
 * no unload; the render then runs as it did before. Never throws.
 */
export function freeLlama(): Promise<void> {
  if (!llamaUrl() || env('LLAMA_FREE_COMFY') === '0') return Promise.resolve()
  if (unloading) return unloading
  if (!mayHoldVram && inFlight === 0) return Promise.resolve()
  unloading = (async () => {
    try {
      // A call that outlives its own deadline is stuck; unloading then is
      // what ends it, and it falls back to Ollama as on any failure.
      await whenIdle(TIMEOUT_MS + 5_000)
      if (!mayHoldVram) return
      const base = await boxUrlSettled(llamaUrl())
      const h = llamaHeaders()
      let r = await fetch(`${base}/api/models/unload/${encodeURIComponent(llamaModel())}`, {
        method: 'POST', headers: h, signal: AbortSignal.timeout(15_000),
      })
      // Older llama-swap builds only have GET /unload (every model).
      if (r.status === 404 || r.status === 405) r = await fetch(`${base}/unload`, { headers: h, signal: AbortSignal.timeout(15_000) })
      if (r.ok) {
        mayHoldVram = false
        console.log(`[llm] asked llama-swap at ${base} to unload ${llamaModel()} before a render`)
      }
    } catch { /* best effort */ } finally { unloading = null }
  })()
  return unloading
}

async function makeRoom(): Promise<void> {
  if (env('LLAMA_FREE_COMFY') === '0' || !hooks) return
  try {
    // A render in progress keeps its memory: aborting it would waste work
    // already paid for, and llama-server then loads partly into RAM or fails
    // over to Ollama, which is what happened before this existed.
    if (await hooks.busy()) return
    await hooks.free()
  } catch { /* best effort */ }
}

// ── Translating Ollama's request into OpenAI's ──────────────────────────────

interface OllamaMessage { role: string; content: string; images?: string[] }
interface OllamaBody {
  model?: string
  messages?: OllamaMessage[]
  format?: unknown
  think?: boolean
  options?: { temperature?: number; num_predict?: number; num_ctx?: number }
  [k: string]: unknown
}

function mimeOf(b64: string): string {
  if (b64.startsWith('/9j/')) return 'image/jpeg'
  if (b64.startsWith('UklGR')) return 'image/webp'
  if (b64.startsWith('R0lGOD')) return 'image/gif'
  return 'image/png'
}

export function toOpenAi(body: OllamaBody): Record<string, unknown> {
  const messages = (body.messages ?? []).map(m => {
    if (!m.images?.length) return { role: m.role, content: m.content }
    return {
      role: m.role,
      content: [
        { type: 'text', text: m.content },
        ...m.images.map(b64 => ({ type: 'image_url', image_url: { url: `data:${mimeOf(b64)};base64,${b64}` } })),
      ],
    }
  })
  const out: Record<string, unknown> = { model: llamaModel(), messages, stream: false }
  const o = body.options ?? {}
  if (typeof o.temperature === 'number') out['temperature'] = o.temperature
  if (typeof o.num_predict === 'number' && o.num_predict > 0) out['max_tokens'] = o.num_predict
  if (body.format === 'json') out['response_format'] = { type: 'json_object' }
  else if (body.format && typeof body.format === 'object') {
    out['response_format'] = { type: 'json_schema', json_schema: { name: 'answer', schema: body.format } }
  }
  // Ollama's think:false. llama-server passes these to the chat template; a
  // thinking model left on puts its answer in reasoning_content and leaves
  // content short, the same trap think:false avoids on Ollama.
  if (body.think === false) out['chat_template_kwargs'] = { enable_thinking: false }
  return out
}

/** An OpenAI chat completion's text, wrapped as Ollama's /api/chat answer. */
export function fromOpenAi(json: unknown): { message: { role: string; content: string }; done: true } | null {
  const c = (json as { choices?: Array<{ message?: { content?: unknown } }> })?.choices?.[0]?.message?.content
  const text = typeof c === 'string' ? c
    : Array.isArray(c) ? c.map(p => (p as { text?: string })?.text ?? '').join('') : ''
  return text.trim() ? { message: { role: 'assistant', content: text }, done: true } : null
}

// ── The call ────────────────────────────────────────────────────────────────

export interface LlmResult { res: Response; via: 'llama' | 'ollama'; why?: string }

/** Which model answered a response llmChat() handed back, and whether it was the backup. */
export interface Answered { model: string; backup: boolean; wanted?: string; why?: string; where?: string }
const answered = new WeakMap<Response, Answered>()

/**
 * Which model answered this response. Every call site records the model it
 * asked for; when Qwen4 was down and gemma4 stepped in, that record would be
 * wrong without this, and the picture would say qwen4 wrote a prompt it never
 * saw.
 */
export function answeredBy(res: Response): Answered | undefined { return answered.get(res) }

function mark(res: Response, a: Answered, purpose: AiPurpose): Response {
  answered.set(res, a)
  // A non-2xx answer is no answer: say which model refused and how, so the
  // AI models card shows the failure rather than a bare "nothing answered".
  const why = a.why ?? (res.ok ? undefined : `${a.model} answered HTTP ${res.status}`)
  noteUse(purpose, { model: a.model, backup: a.backup, ok: res.ok, ...(a.wanted ? { wanted: a.wanted } : {}), ...(why ? { why } : {}), ...(a.where ? { where: a.where } : {}) })
  return res
}

/**
 * fetch() to Ollama that notes a call which never got an answer (box
 * unreachable, timed out, caller gave up) before throwing exactly as fetch
 * did. Without this the card kept showing the last success, because every
 * caller catches the error and moves on without recording anything.
 */
async function askOllama(endpoint: string, init: RequestInit, purpose: AiPurpose, model: string, where: string, before?: string): Promise<Response> {
  try {
    return await fetch(endpoint, init)
  } catch (err) {
    const what = init.signal?.aborted ? `${model} did not answer before the caller stopped waiting`
      : `${model} could not be reached${where ? ` on ${where}` : ''} (${err instanceof Error ? err.message : String(err)})`
    noteUse(purpose, { model, backup: false, ok: false, why: before ? `${before}; then ${what}` : what, ...(where ? { where } : {}) })
    throw err
  }
}

async function tryLlama(body: OllamaBody, callerSignal?: AbortSignal | null): Promise<{ res?: Response; why?: string }> {
  await waitForHandoff(callerSignal)
  if (callerSignal?.aborted) return { why: `${llamaModel()} waited for a render to take the card until the caller stopped waiting` }
  // Counted from here, before any other await, so a render that asks for the
  // card from now on waits for this call instead of unloading under it.
  inFlight++
  mayHoldVram = true
  // llama's own deadline AND the caller's, whichever comes first. A caller
  // that stops waiting stops this call too; llmTimeoutMs() is how a caller
  // leaves room for the first call after a render, which pays ~60 s of load.
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS)
  const signal = callerSignal ? AbortSignal.any([callerSignal, ctrl.signal]) : ctrl.signal
  let base = llamaUrl()
  try {
    base = await boxUrlSettled(llamaUrl())
    await makeRoom()
    const started = Date.now()
    const r = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST', headers: llamaHeaders(), signal, body: JSON.stringify(toOpenAi(body)),
    })
    if (!r.ok) return { why: `${llamaModel()} answered HTTP ${r.status}: ${(await r.text().catch(() => '')).slice(0, 160)}` }
    const wrapped = fromOpenAi(await r.json().catch(() => null))
    if (!wrapped) return { why: `${llamaModel()} returned nothing` }
    console.log(`[llm] ${llamaModel()} at ${base} answered in ${((Date.now() - started) / 1000).toFixed(1)} s`)
    return { res: new Response(JSON.stringify(wrapped), { status: 200, headers: { 'content-type': 'application/json' } }) }
  } catch (err) {
    return {
      why: ctrl.signal.aborted ? `${llamaModel()} took over ${Math.round(TIMEOUT_MS / 1000)} s`
        : `${llamaModel()} could not be reached at ${base} (${err instanceof Error ? err.message : String(err)})`,
    }
  } finally { clearTimeout(timer); callEnded() }
}

/**
 * Ollama's /api/chat for one job, through llama-server when the job is routed
 * there and the request names llama's model. `init.body` must be the JSON
 * string the call site would have sent Ollama; `fallbackModel` is the Ollama
 * model it used before this existed. Throws exactly where fetch would.
 */
export async function llmChat(job: LlmJob, ollamaUrl: string, init: RequestInit, fallbackModel: string, purpose?: AiPurpose): Promise<Response> {
  return (await llmChatDetailed(job, ollamaUrl, init, fallbackModel, purpose)).res
}

export async function llmChatDetailed(job: LlmJob, ollamaUrl: string, init: RequestInit, fallbackModel: string, purpose: AiPurpose = job): Promise<LlmResult> {
  const endpoint = `${ollamaUrl.replace(/\/$/, '')}/api/chat`
  const ollamaPlace = placeOf(ollamaUrl, boxNameFor)
  let body: OllamaBody | null = null
  try { body = JSON.parse(String(init.body ?? '')) as OllamaBody } catch { body = null }
  if (!body || !llamaFor(job) || body.model !== llamaModel()) {
    const model = body?.model ?? fallbackModel
    const res = await askOllama(endpoint, init, purpose, model, ollamaPlace)
    return { res: mark(res, { model, backup: false, where: ollamaPlace }, purpose), via: 'ollama' }
  }
  const tried = await tryLlama(body, init.signal)
  if (tried.res) return { res: mark(tried.res, { model: llamaModel(), backup: false, where: placeOf(llamaUrl(), boxNameFor) }, purpose), via: 'llama' }
  // The caller stopped waiting: throw as fetch would have, rather than send
  // Ollama a request with a signal that is already aborted.
  if (init.signal?.aborted) {
    noteUse(purpose, { model: llamaModel(), backup: false, ok: false, why: tried.why ?? `${llamaModel()} did not answer before the caller stopped waiting`, where: placeOf(llamaUrl(), boxNameFor) })
    throw init.signal.reason ?? new DOMException('This operation was aborted', 'AbortError')
  }
  console.warn(`[llm] ${job}: ${tried.why}; asking ${fallbackModel} on Ollama instead`)
  const again = JSON.stringify({ ...body, model: fallbackModel })
  const res = await askOllama(endpoint, { ...init, body: again }, purpose, fallbackModel, ollamaPlace, tried.why)
  // Only an answer counts as the backup answering. A backup that refused too
  // is a failure of both, and a picture whose prompt fell back to the user's
  // own words must not say the backup wrote it.
  const a: Answered = res.ok
    ? { model: fallbackModel, backup: true, wanted: llamaModel(), ...(tried.why ? { why: tried.why } : {}), where: ollamaPlace }
    : { model: fallbackModel, backup: false, why: `${tried.why ? `${tried.why}; then ` : ''}the backup ${fallbackModel} answered HTTP ${res.status}`, where: ollamaPlace }
  return { res: mark(res, a, purpose), via: 'ollama', why: tried.why }
}
