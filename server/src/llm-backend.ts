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
//   LLAMA_FREE_COMFY  1 (default): ask an idle ComfyUI to unload first, since both
//                  want most of a 24 GB card; 0: leave VRAM to the server

import { boxUrlSettled } from './ai-box'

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

// ── VRAM: taking turns with ComfyUI ─────────────────────────────────────────

interface VramHooks { busy: () => Promise<boolean>; free: () => Promise<void> }
let hooks: VramHooks | null = null

/** image.ts registers these; importing image.ts here would be a cycle. */
export function setVramHooks(h: VramHooks): void { hooks = h }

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

async function tryLlama(body: OllamaBody): Promise<{ res?: Response; why?: string }> {
  const base = await boxUrlSettled(llamaUrl())
  await makeRoom()
  const ctrl = new AbortController()
  // Its own deadline, not the caller's: the caller's is sized for a model that
  // is already loaded, and the first call after a render pays ~60 s of load.
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS)
  const started = Date.now()
  try {
    const h: Record<string, string> = { 'content-type': 'application/json' }
    const key = env('LLAMA_API_KEY')
    if (key) h['authorization'] = `Bearer ${key}`
    const r = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST', headers: h, signal: ctrl.signal, body: JSON.stringify(toOpenAi(body)),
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
  } finally { clearTimeout(timer) }
}

/**
 * Ollama's /api/chat for one job, through llama-server when the job is routed
 * there and the request names llama's model. `init.body` must be the JSON
 * string the call site would have sent Ollama; `fallbackModel` is the Ollama
 * model it used before this existed. Throws exactly where fetch would.
 */
export async function llmChat(job: LlmJob, ollamaUrl: string, init: RequestInit, fallbackModel: string): Promise<Response> {
  return (await llmChatDetailed(job, ollamaUrl, init, fallbackModel)).res
}

export async function llmChatDetailed(job: LlmJob, ollamaUrl: string, init: RequestInit, fallbackModel: string): Promise<LlmResult> {
  const endpoint = `${ollamaUrl.replace(/\/$/, '')}/api/chat`
  let body: OllamaBody | null = null
  try { body = JSON.parse(String(init.body ?? '')) as OllamaBody } catch { body = null }
  if (!body || !llamaFor(job) || body.model !== llamaModel()) {
    return { res: await fetch(endpoint, init), via: 'ollama' }
  }
  const tried = await tryLlama(body)
  if (tried.res) return { res: tried.res, via: 'llama' }
  console.warn(`[llm] ${job}: ${tried.why}; asking ${fallbackModel} on Ollama instead`)
  const again = JSON.stringify({ ...body, model: fallbackModel })
  return { res: await fetch(endpoint, { ...init, body: again }), via: 'ollama', why: tried.why }
}
