// Claude jobs: prompts the dashboard sends to Claude Code on one of the user's
// computers, which runs them and reports back.
//
// The dashboard cannot reach into a computer, and should not: the computer's
// watcher (scripts/agents/agents-watch.cjs, already running at sign-in for the
// Claude corner) asks for work every few seconds with the agents token, runs
// `claude -p` with the prompt on stdin in the folder the job names, and posts
// the answer back. A computer runs jobs only when its ~/.touchsphere/agents.json
// says "run": true, which the installer writes unless TS_AGENTS_NO_RUN=1, and
// claude runs there in Auto mode with nobody to answer a prompt, so anything
// Auto mode would ask about is refused rather than waited on.
//
// Three ways in, one queue: the Ask Claude sheet in the Claude corner, a preset
// button ("Have Claude look at it" on a download), and the voice assistant's
// ask_claude tool. A request can be written up by the local language model
// first (never failing: its own words are kept when the model is not there).
//
// claude-jobs.json in $CACHE_DIR, newest first, capped; every change goes out
// as an `agents-jobs` SSE frame.

import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { ollamaUrlSettled } from './ai-devices'
import { readOverrides, fillTemplate } from './prompt-overrides'
import { broadcast } from './routes/system'

const MAX_JOBS = 40
const MAX_REQUEST = 6000
export const MAX_PROMPT = 20000
const MAX_RESULT = 20000
/** A computer that has not asked for work this long is not listening. */
export const RUNNER_ONLINE_MS = 45_000
/** A running job with no answer this long has been lost (the computer slept or restarted). */
const RUN_LIMIT_MS = Number(process.env['CLAUDE_JOB_LIMIT_MS'] ?? 2 * 3_600_000)
const WRITE_TIMEOUT_MS = Number(process.env['CLAUDE_PROMPT_TIMEOUT_MS'] ?? 60_000)

export type JobState = 'writing' | 'queued' | 'running' | 'done' | 'failed' | 'cancelled'
export type JobSource = 'tap' | 'voice' | 'preset'

export interface ClaudeJob {
  id: string
  /** A few words for the list: the preset's name or the request's first line. */
  title: string
  /** What was typed or said. */
  request: string
  /** What Claude is sent. */
  prompt: string
  machine: string
  /** The folder claude runs in; empty is the computer's home folder. */
  cwd?: string
  project?: string
  preset?: string
  source: JobSource
  state: JobState
  createdAt: number
  startedAt?: number
  endedAt?: number
  /** Claude's final answer. */
  result?: string
  error?: string
  sessionId?: string
  costUsd?: number
  writtenBy?: string
  why?: string
}

export interface Runner { machine: string; lastPoll: number; folders: string[] }

// ── store ───────────────────────────────────────────────────────────────────

let jobs: ClaudeJob[] | null = null
const runners = new Map<string, Runner>()

function storePath(): string {
  const dir = process.env['CACHE_DIR'] ?? '/tmp/touchsphere-cache'
  try { fs.mkdirSync(dir, { recursive: true }) } catch { /* exists */ }
  return path.join(dir, 'claude-jobs.json')
}

function all(): ClaudeJob[] {
  if (jobs) return jobs
  try {
    const raw = JSON.parse(fs.readFileSync(storePath(), 'utf8')) as unknown
    jobs = Array.isArray(raw) ? (raw as ClaudeJob[]).filter(j => j && typeof j.id === 'string' && typeof j.prompt === 'string') : []
  } catch { jobs = [] }
  // A job being written when the server stopped will never finish writing.
  for (const j of jobs) if (j.state === 'writing') { j.state = 'queued'; j.prompt ||= j.request }
  return jobs
}

function save(): void {
  const list = all().slice(0, MAX_JOBS)
  jobs = list
  const p = storePath()
  const tmp = `${p}.tmp-${process.pid}`
  try { fs.writeFileSync(tmp, JSON.stringify(list, null, 2), { mode: 0o600 }); fs.renameSync(tmp, p) }
  catch (err) { try { fs.unlinkSync(tmp) } catch { /* nothing */ } console.error('[claude-jobs] write failed:', err) }
  broadcast('agents-jobs', {})
}

function sweep(now: number): void {
  let changed = false
  for (const j of all()) {
    if (j.state === 'running' && j.startedAt && now - j.startedAt > RUN_LIMIT_MS) {
      j.state = 'failed'; j.endedAt = now
      j.error = `No answer from ${j.machine} after ${Math.round(RUN_LIMIT_MS / 60_000)} minutes; it may have gone to sleep or restarted.`
      changed = true
    }
  }
  if (changed) save()
}

export function jobsView(): { jobs: ClaudeJob[]; runners: (Runner & { online: boolean })[] } {
  const now = Date.now()
  sweep(now)
  return {
    jobs: all(),
    runners: [...runners.values()]
      .sort((a, b) => b.lastPoll - a.lastPoll)
      .map(r => ({ ...r, online: now - r.lastPoll < RUNNER_ONLINE_MS })),
  }
}

export function getJob(id: string): ClaudeJob | null { return all().find(j => j.id === id) ?? null }

export function onlineRunners(): string[] {
  const now = Date.now()
  return [...runners.values()].filter(r => now - r.lastPoll < RUNNER_ONLINE_MS).sort((a, b) => b.lastPoll - a.lastPoll).map(r => r.machine)
}

// ── writing a request up ────────────────────────────────────────────────────

export const DEFAULT_CLAUDE_TEMPLATE = `You write prompts for Claude Code, an AI agent that will do the work on the user's computer. The user is at a wall screen and has typed or said a short request, often in a few rough words. Turn it into a clear prompt to send to Claude as it is.

Rules:
- Write in the first person, as the user talking to Claude ("Please…", "I want…"). Never mention that you rewrote anything.
- Keep everything the user asked for, every name, number and detail, exactly. Never invent requirements, files, facts or deadlines they did not give.
- State the goal first, in one sentence. Then the details they gave, as short points if there are several. End with what they want back (a fix, a pull request, an answer) when they said so.
- Nobody can answer Claude's questions while it works. If something important is missing, tell Claude to make the most sensible choice and say which one it made.
- Plain words, no headings, no markdown tables. Under 200 words unless the request itself is longer.
{{project}}
Reply with the prompt only, nothing before or after it.`

export function claudeTemplate(): string { return readOverrides().claude ?? DEFAULT_CLAUDE_TEMPLATE }

export function claudeSystemPrompt(project?: string): string {
  return fillTemplate(claudeTemplate(), { project: project ? `- The work is in the project "${project}".` : '' }, '\n')
}

export function claudeModel(): string { return process.env['OLLAMA_MODEL'] ?? 'gemma3' }

function tidy(text: string): string {
  let t = text.trim()
  t = t.replace(/^```[a-z]*\n([\s\S]*?)\n```$/i, '$1').trim()
  t = t.replace(/^(here(?:'s| is) (?:the |your |a )?(?:prompt|rewritten prompt)[^\n]*:)\s*/i, '').trim()
  if (/^["“][\s\S]*["”]$/.test(t)) t = t.slice(1, -1).trim()
  return t
}

/** Never throws: a failure keeps the request as it was and says why. */
export async function writeUp(request: string, project?: string): Promise<{ prompt: string; by?: string; why?: string }> {
  const model = claudeModel()
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), WRITE_TIMEOUT_MS)
  try {
    const url = (await ollamaUrlSettled('chat')).replace(/\/$/, '')
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    const key = process.env['OLLAMA_API_KEY']
    if (key) headers['authorization'] = `Bearer ${key}`
    const res = await fetch(`${url}/api/chat`, {
      method: 'POST', headers, signal: ctrl.signal,
      body: JSON.stringify({
        model, stream: false, think: false,
        messages: [{ role: 'system', content: claudeSystemPrompt(project) }, { role: 'user', content: request }],
        // num_ctx: Ollama's 4096 default cuts from the front, where the rules are.
        options: { num_ctx: 8192, temperature: 0.3, num_predict: 1200 },
      }),
    })
    if (!res.ok) return { prompt: request, why: `${model} answered HTTP ${res.status}, so Claude got your words as they were` }
    const json = (await res.json()) as { message?: { content?: string }; response?: string }
    const text = tidy(json.message?.content ?? json.response ?? '')
    if (!text) return { prompt: request, why: `${model} returned nothing, so Claude got your words as they were` }
    if (text.length < Math.min(request.length, 20)) return { prompt: request, why: `${model}'s version was shorter than your request, so Claude got your words as they were` }
    return { prompt: text.slice(0, MAX_PROMPT), by: model }
  } catch (err) {
    const why = ctrl.signal.aborted ? `${model} took over ${Math.round(WRITE_TIMEOUT_MS / 1000)} s`
      : `the language model could not be reached (${err instanceof Error ? err.message : String(err)})`
    return { prompt: request, why: `${why}, so Claude got your words as they were` }
  } finally { clearTimeout(timer) }
}

// ── creating ────────────────────────────────────────────────────────────────

const str = (v: unknown, max: number): string | undefined =>
  typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined

function titleOf(text: string): string {
  const line = text.split('\n').map(l => l.trim()).find(Boolean) ?? 'Prompt'
  return line.length > 70 ? `${line.slice(0, 69)}…` : line
}

export interface NewJob {
  request?: unknown
  machine?: unknown
  cwd?: unknown
  project?: unknown
  write?: unknown
  /** A preset's ready prompt; skips the write-up. */
  prompt?: string
  preset?: string
  title?: string
  source?: JobSource
}

/** Queue a job. Returns at once; a write-up, when asked for, finishes in the background. */
export async function createJob(body: NewJob): Promise<ClaudeJob> {
  const request = str(body.request, MAX_REQUEST) ?? (body.prompt ? titleOf(body.prompt) : undefined)
  if (!request) throw new Error('say or type what Claude should do')
  const online = onlineRunners()
  const machine = str(body.machine, 40) ?? online[0]
  if (!machine) throw new Error('no computer is listening for Claude jobs. Run "Connect a computer" again on the one that should do the work')
  if (!runners.has(machine)) throw new Error(`${machine} has never asked for Claude jobs. Run "Connect a computer" again on it`)
  const cwd = str(body.cwd, 400)
  if (cwd && (/(^|[\\/])\.\.([\\/]|$)/.test(cwd) || !/^([a-zA-Z]:[\\/]|\/|~)/.test(cwd))) throw new Error('the folder must be a full path')
  const now = Date.now()
  const job: ClaudeJob = {
    id: crypto.randomBytes(8).toString('hex'),
    title: body.title ?? titleOf(request),
    request, prompt: body.prompt ? body.prompt.slice(0, MAX_PROMPT) : '',
    machine, cwd, project: str(body.project, 120), preset: body.preset,
    source: body.source ?? 'tap', state: 'writing', createdAt: now,
  }
  all().unshift(job)
  save()
  // The write-up takes seconds to a minute; the job is on screen ("writing")
  // meanwhile, and a computer only picks it up once it is queued.
  void (async () => {
    if (!job.prompt) {
      if (body.write === false) job.prompt = request
      else {
        const out = await writeUp(request, job.project)
        job.prompt = out.prompt
        if (out.by) job.writtenBy = out.by
        if (out.why) job.why = out.why
      }
    }
    // Cancelled while it was being written stays cancelled.
    if (job.state === 'writing') job.state = 'queued'
    save()
  })()
  return job
}

export function cancelJob(id: string): ClaudeJob | null {
  const j = getJob(id)
  if (!j) return null
  if (j.state === 'writing' || j.state === 'queued') { j.state = 'cancelled'; j.endedAt = Date.now(); save() }
  return j
}

export function deleteJob(id: string): boolean {
  const list = all()
  const i = list.findIndex(j => j.id === id && j.state !== 'running')
  if (i < 0) return false
  list.splice(i, 1)
  save()
  return true
}

// ── the computer's half ─────────────────────────────────────────────────────

/**
 * A computer asks for work. Records that it is listening (and which folders
 * it has run Claude in, for the folder picker), and hands over its oldest
 * queued job, marked running.
 */
export function claimJob(machine: string, folders: unknown): ClaudeJob | null {
  const prev = runners.get(machine)
  const list = Array.isArray(folders) ? folders.filter((f): f is string => typeof f === 'string' && f.length < 400).slice(0, 30) : prev?.folders ?? []
  const wasOnline = !!prev && Date.now() - prev.lastPoll < RUNNER_ONLINE_MS
  runners.set(machine, { machine, lastPoll: Date.now(), folders: list })
  if (!wasOnline) broadcast('agents-jobs', {})
  const next = [...all()].reverse().find(j => j.machine === machine && j.state === 'queued')
  if (!next) return null
  next.state = 'running'
  next.startedAt = Date.now()
  save()
  return next
}

export function finishJob(id: string, machine: string, body: Record<string, unknown>): ClaudeJob | null {
  const j = getJob(id)
  if (!j || j.machine !== machine) return null
  if (body['started'] === true && typeof body['session_id'] === 'string') {
    j.sessionId = body['session_id'].slice(0, 80)
    save()
    return j
  }
  j.state = body['ok'] === true ? 'done' : 'failed'
  j.endedAt = Date.now()
  j.result = str(body['result'], MAX_RESULT)
  j.error = j.state === 'failed' ? (str(body['error'], 600) ?? 'Claude Code stopped without an answer') : undefined
  if (typeof body['session_id'] === 'string') j.sessionId = body['session_id'].slice(0, 80)
  if (typeof body['cost_usd'] === 'number' && Number.isFinite(body['cost_usd'])) j.costUsd = body['cost_usd']
  save()
  return j
}

// ── presets ─────────────────────────────────────────────────────────────────

export const DEFAULT_DOWNLOAD_TEMPLATE = `A download on my media server did not finish or did not import, and I want to know why.

{{download}}

My dashboard is at {{dashboard}}. GET {{dashboard}}/api/plex/torrents/{{hash}} returns everything it knows about this download: qBittorrent's torrent, its trackers and properties, the Sonarr or Radarr queue entry and the dashboard's own diagnosis. GET {{dashboard}}/api/plex/torrents lists every download. Sonarr, Radarr, qBittorrent and Plex run on the media server, lokloserver, reachable with ssh over Tailscale.

Please find the real cause: read Sonarr's or Radarr's history and logs for this release, look at the files it downloaded (names, sizes, lengths) and at what is already in the library for this episode or film.

Do not delete, import, blocklist, move or change anything; only look. My preferences, for the fix you suggest: check that files really are what they say they are before importing (title cards, lengths), and prefer importing onto the correct episode over deleting and downloading again.

Answer in under 250 words: what is wrong, the evidence, and the exact fix (which button in the dashboard, or what to run).`

export function downloadTemplate(): string { return readOverrides().claudeDownload ?? DEFAULT_DOWNLOAD_TEMPLATE }

export interface DownloadFactsForPrompt {
  hash: string
  name: string
  label?: string
  kind?: string
  phase: string
  state: string
  progress: number
  size: number
  seeds: number
  note?: string
  advice?: { headline: string; detail: string; evidence: string[] }
}

export function downloadPrompt(d: DownloadFactsForPrompt, dashboard: string): string {
  const facts = [
    `Download: ${d.name}`,
    d.label ? `Sonarr/Radarr calls it: ${d.label}${d.kind ? ` (${d.kind === 'movie' ? 'film' : 'show'})` : ''}` : '',
    `qBittorrent: ${d.phase} (state ${d.state}), ${Math.round(d.progress * 100)}% of ${(d.size / 1e9).toFixed(2)} GB, ${d.seeds} seeders connected`,
    d.note ? `Sonarr/Radarr says: ${d.note}` : '',
    d.advice ? `The dashboard's diagnosis: ${d.advice.headline}. ${d.advice.detail}` : '',
    d.advice?.evidence.length ? `Its evidence: ${d.advice.evidence.join('; ')}` : '',
    `Hash: ${d.hash}`,
  ].filter(Boolean).join('\n')
  return fillTemplate(downloadTemplate(), { download: facts, dashboard, hash: d.hash })
}
