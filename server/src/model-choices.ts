// Which language model each job uses, chosen by hand in Settings → Prompts,
// and the list of models there are to choose from.
//
// Daniel asked for it in one breath (2026-12-26): Settings → AI models should
// only show the models that exist, and the model for each job should be picked
// in Prompts, beside that job's instructions, the same way for every job.
// Before this, three jobs had a free-text model box (the improver, its brief,
// the edit rewriter), the rest followed an environment variable, and a typo in
// a box failed the job a minute later with Ollama's "model not found".
//
// So every job is a TASK here, with one stored choice ('' = the job's own
// default, which is what it used before this file existed), and the picker
// offers what the job can actually reach: the models on the Ollama server that
// job talks to (asked with /api/tags, so a name can never be a typo), plus
// llama-server's model for the jobs that route through llama-server first.
//
// The improver, its brief and the edit rewriter keep their choice where it was
// always stored, in image-prompter.json, so nothing already saved is lost;
// every other job's choice is in ai-model-choices.json. Both are read per
// call, so a pick takes effect on the next request.

import fs from 'fs'
import path from 'path'
import { ollamaUrlFor } from './ai-devices'
import { boxNameFor } from './ai-box'
import { placeOf } from './ai-usage'
import { llamaFor, llamaModel, llamaUrl, type LlmJob } from './llm-backend'

export type ModelTask =
  | 'chat' | 'summary' | 'writeup' | 'guide'
  | 'prepare' | 'improver' | 'vision' | 'edit' | 'animate' | 'planner'

/** The jobs whose choice lives in this file (the other three are in image-prompter.json). */
export type StoredTask = Exclude<ModelTask, 'prepare' | 'improver' | 'edit'>

export interface TaskInfo {
  /** Which Ollama server the job talks to. */
  server:  'chat' | 'guide' | 'image'
  /** The llama-server job it routes through, when it does. */
  llama?:  LlmJob
  /** Shown a picture, so the model must be able to see. */
  vision?: boolean
}

export const TASKS: Record<ModelTask, TaskInfo> = {
  chat:     { server: 'chat' },
  summary:  { server: 'chat' },
  writeup:  { server: 'chat', llama: 'writeup' },
  guide:    { server: 'guide', llama: 'guide' },
  prepare:  { server: 'image' },
  improver: { server: 'image' },
  vision:   { server: 'image', llama: 'vision', vision: true },
  edit:     { server: 'image', llama: 'vision', vision: true },
  animate:  { server: 'image', llama: 'vision', vision: true },
  planner:  { server: 'image', llama: 'vision', vision: true },
}

const STORED: StoredTask[] = ['chat', 'summary', 'writeup', 'guide', 'vision', 'animate', 'planner']

function storePath(): string {
  const dir = process.env['CACHE_DIR'] ?? '/tmp/touchsphere-cache'
  try { fs.mkdirSync(dir, { recursive: true }) } catch { /* already there */ }
  return path.join(dir, 'ai-model-choices.json')
}

const clean = (v: unknown): string => typeof v === 'string' ? v.trim().slice(0, 120) : ''

export function readChoices(): Record<StoredTask, string> {
  const out = Object.fromEntries(STORED.map(t => [t, ''])) as Record<StoredTask, string>
  try {
    const raw = JSON.parse(fs.readFileSync(storePath(), 'utf8')) as Record<string, unknown>
    for (const t of STORED) out[t] = clean(raw[t])
  } catch { /* nothing chosen yet */ }
  return out
}

/** The model picked by hand for a job, '' when it follows its default. */
export function chosenModel(task: StoredTask): string {
  return readChoices()[task]
}

export function isStoredTask(t: string): t is StoredTask {
  return (STORED as string[]).includes(t)
}

export function writeChoice(task: StoredTask, model: string): void {
  const next = { ...readChoices(), [task]: clean(model) }
  const file = storePath()
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2))
  fs.renameSync(tmp, file)
}

/** Ollama answers "gemma4" and "gemma4:latest" alike, so a name is compared without ":latest". */
export function sameModel(a: string, b: string): boolean {
  const n = (x: string) => x.trim().toLowerCase().replace(/:latest$/, '')
  return !!a && n(a) === n(b)
}

// ── What there is to choose from ─────────────────────────────────────────────

export interface CatalogModel {
  name:     string
  backend:  'ollama' | 'llama'
  /** Where it runs, as the AI box tab names it. */
  where:    string
  /** Bytes on disk, when the server says. */
  size?:    number
  /** e.g. "8.2B", when the server says. */
  params?:  string
  /** e.g. "Q4_K_M", when the server says. */
  quant?:   string
  /** true / false when the server says whether it can see pictures; absent when unknown. */
  vision?:  boolean
  /** A cloud model served through Ollama (name ends in -cloud or :cloud). */
  cloud?:   boolean
}

export interface CatalogServer {
  /** Which kinds of job go to this server. */
  serves:  Array<'chat' | 'guide' | 'image' | 'llama'>
  backend: 'ollama' | 'llama'
  where:   string
  ok:      boolean
  error?:  string
  models:  CatalogModel[]
}

const CACHE_MS = 60_000
const cache = new Map<string, { at: number; value: Promise<CatalogServer> }>()

function authHeaders(): Record<string, string> {
  const key = process.env['OLLAMA_API_KEY']
  return key ? { authorization: `Bearer ${key}` } : {}
}

async function getJson(url: string, init: RequestInit = {}, ms = 6000): Promise<unknown> {
  const ctrl = new AbortController()
  const t = setTimeout(() => ctrl.abort(), ms)
  try {
    const r = await fetch(url, { ...init, signal: ctrl.signal })
    if (!r.ok) throw new Error(`answered ${r.status}`)
    return await r.json()
  } finally { clearTimeout(t) }
}

const errText = (e: unknown) => e instanceof Error ? (e.name === 'AbortError' ? 'no answer' : e.message) : String(e)

async function readOllama(url: string): Promise<CatalogServer> {
  const base = url.replace(/\/+$/, '')
  const where = placeOf(base, boxNameFor)
  try {
    const tags = await getJson(`${base}/api/tags`, { headers: authHeaders() }) as {
      models?: Array<{ name?: string; model?: string; size?: number; details?: { parameter_size?: string; quantization_level?: string } }>
    }
    const list = (tags.models ?? []).filter(m => m.name || m.model)
    const models = await Promise.all(list.slice(0, 60).map(async (m): Promise<CatalogModel> => {
      const name = (m.name || m.model)!
      const out: CatalogModel = {
        name, backend: 'ollama', where,
        ...(m.size ? { size: m.size } : {}),
        ...(m.details?.parameter_size ? { params: m.details.parameter_size } : {}),
        ...(m.details?.quantization_level ? { quant: m.details.quantization_level } : {}),
        ...(/[-:]cloud$/.test(name) ? { cloud: true } : {}),
      }
      // Whether it can see: /api/show's capabilities list (Ollama 0.6+). Best
      // effort, since a hosted server may not answer it.
      try {
        const show = await getJson(`${base}/api/show`, {
          method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders() },
          body: JSON.stringify({ model: name }),
        }, 4000) as { capabilities?: unknown }
        if (Array.isArray(show.capabilities)) out.vision = show.capabilities.includes('vision')
      } catch { /* unknown */ }
      return out
    }))
    models.sort((a, b) => a.name.localeCompare(b.name))
    return { serves: [], backend: 'ollama', where, ok: true, models }
  } catch (e) {
    return { serves: [], backend: 'ollama', where, ok: false, error: errText(e), models: [] }
  }
}

async function readLlama(url: string): Promise<CatalogServer> {
  const where = `${placeOf(url, boxNameFor)} (llama-server)`
  // Only LLAMA_MODEL is offered: llmChat() routes a request to llama-server
  // when it names that model, and any other name would go to Ollama instead.
  const model: CatalogModel = { name: llamaModel(), backend: 'llama', where, vision: true }
  try {
    await getJson(`${url}/v1/models`, {}, 5000)
    return { serves: ['llama'], backend: 'llama', where, ok: true, models: [model] }
  } catch (e) {
    // Listed anyway: llama-swap loads on demand and may simply be asleep, and
    // every job that uses it falls back to Ollama on its own.
    return { serves: ['llama'], backend: 'llama', where, ok: false, error: errText(e), models: [model] }
  }
}

function cached(key: string, make: () => Promise<CatalogServer>, fresh: boolean): Promise<CatalogServer> {
  const hit = cache.get(key)
  if (!fresh && hit && Date.now() - hit.at < CACHE_MS) return hit.value
  const value = make()
  cache.set(key, { at: Date.now(), value })
  return value
}

/**
 * Every server a job can reach, with what is installed on it. One entry per
 * distinct Ollama URL (chat, guides and pictures often share one), plus
 * llama-server when it is set up.
 */
export async function catalog(fresh = false): Promise<CatalogServer[]> {
  const byUrl = new Map<string, Array<'chat' | 'guide' | 'image'>>()
  for (const kind of ['chat', 'guide', 'image'] as const) {
    const url = ollamaUrlFor(kind).replace(/\/+$/, '')
    if (!url) continue
    byUrl.set(url, [...(byUrl.get(url) ?? []), kind])
  }
  const servers: CatalogServer[] = await Promise.all([...byUrl].map(async ([url, serves]): Promise<CatalogServer> => ({
    ...(await cached(`ollama ${url}`, () => readOllama(url), fresh)), serves,
  })))
  const ll = llamaUrl()
  if (ll) servers.push(await cached(`llama ${ll}`, () => readLlama(ll), fresh))
  return servers
}

export interface TaskOption extends CatalogModel {
  /** False for a model that cannot see, offered to a job that is shown pictures. */
  usable: boolean
}

/** What one job may be given: the models on its server, plus llama's when it routes there. */
export async function optionsFor(task: ModelTask, servers?: CatalogServer[]): Promise<{ options: TaskOption[]; error?: string }> {
  const info = TASKS[task]
  const all = servers ?? await catalog()
  const ollama = all.find(s => s.backend === 'ollama' && s.serves.includes(info.server))
  const llama = info.llama && llamaFor(info.llama) ? all.find(s => s.backend === 'llama') : undefined
  const models = [...(llama?.models ?? []), ...(ollama?.models ?? [])]
  const options = models.map(m => ({ ...m, usable: !(info.vision && m.vision === false) }))
  return { options, ...(ollama && !ollama.ok ? { error: `${ollama.where} ${ollama.error ?? 'did not answer'}` } : {}) }
}
