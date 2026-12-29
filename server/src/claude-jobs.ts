// Chats with Claude: prompts the dashboard sends to Claude Code on one of the
// user's computers, which runs them and reports back. A chat is one or more
// jobs: the first message, and each reply, which continues Claude's session.
//
// The dashboard cannot reach into a computer, and should not: the computer's
// watcher (scripts/agents/agents-watch.cjs, already running at sign-in for the
// Claude corner) asks for work every few seconds with the agents token, runs
// `claude -p` with the prompt on stdin in the folder the job names, says how
// it is going while it runs, and posts the answer back. A computer runs jobs
// only when its ~/.touchsphere/agents.json says "run": true, which the
// installer writes unless TS_AGENTS_NO_RUN=1, and claude runs there in Auto
// mode with nobody to answer a prompt, so anything Auto mode would ask about
// is refused rather than waited on.
//
// Which computers there are, and whether one can take a chat, is agents.ts's
// record of each machine (what its scripts say when they ask for work): this
// file keeps the chats and nothing about the computers, so a restart forgets
// neither.
//
// Three ways in, one queue: the Ask Claude sheet in the Claude corner, a preset
// button ("Have Claude look at it" on a download), and the voice assistant's
// ask_claude tool. A request can be written up by the local language model
// first (never failing: its own words are kept when the model is not there).
//
// claude-jobs.json in $CACHE_DIR, newest first, capped; every change goes out
// as an `agents-jobs` SSE frame carrying the job without its long texts.

import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { ollamaUrlSettled } from './ai-devices'
import { llamaFor, llamaModel, llmChatDetailed, llmTimeoutMs, modelFor } from './llm-backend'
import { chosenModel } from './model-choices'
import { readOverrides, fillTemplate } from './prompt-overrides'
import { broadcast } from './routes/system'
import { boardChanged, linkJobSession, machineInfo, machineInfos, noteClaim, noteRunner, registerJobs, releaseRunner, type MachineInfo } from './agents'
import { ago, cleanTitle, type ClaimBody, type JobsBrief } from './agents-core'

const MAX_JOBS = 80
const MAX_REQUEST = 6000
export const MAX_PROMPT = 20000
const MAX_RESULT = 20000
/** How much of an answer a list carries; the whole of it is one job's GET. */
const LIST_RESULT = 1200
const UNSEEN_ON_BOARD = 12

/** A timing rule's length, from the env when the test wants to see it happen in seconds. */
function envMs(name: string, fallback: number): number {
  const raw = process.env[name]
  const n = Number(raw)
  return raw && Number.isFinite(n) && n > 0 ? n : fallback
}
/** The first watcher says nothing while a chat runs: no answer this long and the chat has been lost. */
const RUN_LIMIT_MS = envMs('CLAUDE_JOB_LIMIT_MS', 2 * 3_600_000)
/** A current watcher names the chat it runs each time it asks for work. One that asks without naming it, this long after taking it, has lost it. */
const LOST_GRACE_MS = envMs('CLAUDE_JOB_LOST_GRACE_MS', 20_000)
/** …and one that says nothing at all for this long has gone to sleep. */
const SILENT_MS = envMs('CLAUDE_JOB_SILENT_MS', 3 * 60_000)
/** A chat nobody picked up. */
const QUEUE_MS = envMs('CLAUDE_JOB_QUEUE_MS', 60 * 60_000)
/** A computer told to stop a chat that never confirms. */
const STOP_MS = envMs('CLAUDE_JOB_STOP_MS', 60_000)
const WRITE_TIMEOUT_MS = envMs('CLAUDE_PROMPT_TIMEOUT_MS', 60_000)
/** Progress arrives every second or two; it reaches the screens each time and the disk this often. */
const PROGRESS_SAVE_MS = 10_000
const SWEEP_MS = 5000

export type JobState = 'writing' | 'queued' | 'running' | 'done' | 'failed' | 'cancelled'
export type JobSource = 'tap' | 'voice' | 'preset' | 'reply'
export interface JobProgress { step?: string; steps: number; text?: string; at: number }

/** One message of a chat and what came of it, as the screens get it. */
export interface ClaudeJob {
  id: string
  /** The id of the first job of the conversation: a reply shares it. */
  chat: string
  /** A few words for the list: the preset's name, Claude Code's own title, or the request's first line. */
  title: string
  /** What was typed or said. */
  request: string
  /** What Claude was sent. Only on one job's GET. */
  prompt?: string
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
  /** When its computer last said it was still on it. */
  heartbeatAt?: number
  progress?: JobProgress
  /** Claude's final answer; in a list, its beginning. */
  result?: string
  resultLength?: number
  error?: string
  why?: string
  writtenBy?: string
  sessionId?: string
  sessionKey?: string
  costUsd?: number
  turns?: number
  denials?: number
  mode?: string
  model?: string
  claudeVersion?: string
  /** The job this one replies to. */
  resumeOf?: string
  /** Stop was asked for and its computer has not confirmed yet. */
  stopping?: boolean
  seen?: boolean
  canReply: boolean
}

/** …and as it is kept: the whole prompt and answer, and what only this file needs. */
interface StoredJob extends Omit<ClaudeJob, 'prompt' | 'resultLength' | 'sessionKey' | 'canReply'> {
  prompt: string
  /** 'request' = the title is just the request's first line, which Claude Code's own title replaces. */
  titleFrom?: 'request' | 'given' | 'claude'
  /** Continue this Claude session instead of starting one. */
  resume?: string
  /** Claude Code said the session exists (it reported its id, a hook fired in it, or it answered). */
  sessionSeen?: boolean
  handedAt?: number
  /** Which watcher took it: 2 reports while it runs, 1 is silent until the answer. */
  runnerV?: 1 | 2
  stoppingAt?: number
  /** Given up on because its computer went silent: a sign of life from it brings the chat back. */
  lost?: boolean
}

// ── store ───────────────────────────────────────────────────────────────────

let jobs: StoredJob[] | null = null
let saveTimer: NodeJS.Timeout | null = null

function storePath(): string {
  const dir = process.env['CACHE_DIR'] ?? '/tmp/touchsphere-cache'
  try { fs.mkdirSync(dir, { recursive: true }) } catch { /* exists */ }
  return path.join(dir, 'claude-jobs.json')
}

function all(): StoredJob[] {
  if (jobs) return jobs
  try {
    const raw = JSON.parse(fs.readFileSync(storePath(), 'utf8')) as unknown
    jobs = Array.isArray(raw) ? (raw as StoredJob[]).filter(j => j && typeof j.id === 'string' && typeof j.prompt === 'string') : []
  } catch { jobs = [] }
  for (const j of jobs) {
    // A job being written when the server stopped will never finish writing.
    if (j.state === 'writing') { j.state = 'queued'; j.prompt ||= j.request }
    // Saved before chats: each job is its own conversation, and what was
    // already on screen then is not news now.
    if (!j.chat) { j.chat = j.id; if (j.state !== 'running' && j.state !== 'queued') j.seen = true }
  }
  // Chats go wrong with nothing arriving to say so (a computer falls asleep),
  // so the rules below need a clock of their own.
  setInterval(() => sweep(Date.now()), SWEEP_MS).unref()
  return jobs
}

const find = (id: string): StoredJob | undefined => all().find(j => j.id === id)
const active = (j: StoredJob) => j.state === 'writing' || j.state === 'queued' || j.state === 'running'
const sameMachine = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()
/** A chat's jobs, newest first. */
const chatJobs = (chat: string) => all().filter(j => j.chat === chat).sort((a, b) => b.createdAt - a.createdAt)

function persist(): void {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null }
  const p = storePath()
  const tmp = `${p}.tmp-${process.pid}`
  try { fs.writeFileSync(tmp, JSON.stringify(all(), null, 2), { mode: 0o600 }); fs.renameSync(tmp, p) }
  catch (err) { try { fs.unlinkSync(tmp) } catch { /* nothing */ } console.error('[claude-jobs] write failed:', err) }
}

/** One job changed: every screen gets it, the board's summary follows, and it is written (`soft`: soon, not now). */
function touched(j: StoredJob, soft = false): void {
  broadcast('agents-jobs', { job: wire(j, false) })
  boardChanged()
  if (!soft) persist()
  else if (!saveTimer) saveTimer = setTimeout(persist, PROGRESS_SAVE_MS)
}

function add(j: StoredJob): void {
  const list = all()
  list.unshift(j)
  // Over the cap, the oldest finished ones go; one still to run never does.
  const removed: string[] = []
  for (let i = list.length - 1; i >= 0 && list.length > MAX_JOBS; i--) {
    if (!active(list[i])) removed.push(...list.splice(i, 1).map(x => x.id))
  }
  if (removed.length) broadcast('agents-jobs', { removed })
  touched(j)
}

/** Can this turn be answered: it ended, Claude's session is known to exist, nothing newer in its chat, and its computer can run and continue one. */
function canReplyTo(j: StoredJob, info: MachineInfo | null = machineInfo(j.machine)): boolean {
  if ((j.state !== 'done' && j.state !== 'failed' && j.state !== 'cancelled') || !j.sessionId || !j.sessionSeen) return false
  if (chatJobs(j.chat)[0]?.id !== j.id) return false
  return !!info && info.status.canRun && info.watcherV === 2
}

/** A job for the wire. `full` is one job's own GET: the whole answer and the prompt. */
function wire(j: StoredJob, full: boolean, info?: MachineInfo | null): ClaudeJob {
  const { prompt, result, titleFrom: _t, resume: _r, sessionSeen: _s, handedAt: _h, runnerV: _v, stoppingAt: _a, lost: _l, ...rest } = j
  const out: ClaudeJob = { ...rest, canReply: canReplyTo(j, info === undefined ? machineInfo(j.machine) : info) }
  if (j.sessionId) out.sessionKey = `${j.machine}:${j.sessionId}`
  if (result !== undefined) { out.result = full ? result : result.slice(0, LIST_RESULT); out.resultLength = result.length }
  if (full) out.prompt = prompt
  return out
}

/** "3 minutes", for a sentence about how long nothing was heard. */
function span(ms: number): string {
  if (ms < 60_000) return `${Math.round(ms / 1000)} seconds`
  const min = Math.round(ms / 60_000)
  return min === 1 ? '1 minute' : `${min} minutes`
}

function fail(j: StoredJob, error: string, lost = false): void {
  j.state = 'failed'
  j.endedAt = Date.now()
  j.error = error
  if (lost) j.lost = true
  else delete j.lost
  delete j.stopping; delete j.stoppingAt; delete j.seen
  releaseRunner(j.machine, j.id)
  touched(j)
}

/** Its computer is still on it after all. */
function revive(j: StoredJob): void {
  j.state = 'running'
  j.heartbeatAt = Date.now()
  delete j.error; delete j.endedAt; delete j.lost
  noteRunner(j.machine, j.id)
  touched(j)
}

function sweep(now: number): void {
  for (const j of all()) {
    if (j.state === 'running') {
      if (j.stopping && now - (j.stoppingAt ?? now) > STOP_MS) {
        // Asked to stop and never confirmed: stopped as far as the person is
        // concerned. If it is still running, its computer is told again each
        // time it names the chat.
        j.state = 'cancelled'; j.endedAt = now
        delete j.stopping; delete j.stoppingAt
        releaseRunner(j.machine, j.id)
        touched(j)
      } else if (j.runnerV === 2) {
        if (now - (j.heartbeatAt ?? j.startedAt ?? now) > SILENT_MS) fail(j, `No word from ${j.machine} for ${span(SILENT_MS)}; it may have gone to sleep. Send it again when it is back.`, true)
      } else if (j.startedAt && now - j.startedAt > RUN_LIMIT_MS) {
        fail(j, `No answer from ${j.machine} after ${span(RUN_LIMIT_MS)}; it may have gone to sleep or restarted.`, true)
      }
    } else if (j.state === 'queued' && now - j.createdAt > QUEUE_MS) {
      const info = machineInfo(j.machine)
      fail(j, `${j.machine} never picked it up (${info ? `last heard ${ago(now - info.heardAt)}` : 'it is no longer connected'}).`)
    }
  }
}

/** Is this session, on this computer, one of the chats sent from the dashboard? (The list of a computer's conversations leaves those to Chats.) */
export function isChatSession(machine: string, sessionId: string): boolean {
  return all().some(j => j.sessionId === sessionId && sameMachine(j.machine, machine))
}

/** Every chat turn, newest first, without the long texts. */
export function jobsView(): { jobs: ClaudeJob[] } {
  sweep(Date.now())
  const infos = new Map<string, MachineInfo | null>()
  const infoOf = (name: string) => {
    const id = name.toLowerCase()
    if (!infos.has(id)) infos.set(id, machineInfo(name))
    return infos.get(id) ?? null
  }
  return { jobs: all().map(j => wire(j, false, infoOf(j.machine))) }
}

/** One job, whole: its prompt and all of its answer. */
export function getJob(id: string): ClaudeJob | null {
  const j = find(id)
  return j ? wire(j, true) : null
}

const oneLine = (text: string, max: number) => {
  const t = text.replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}

/** What the board carries about the chats: how many are going, and the answers nobody has looked at yet. */
function brief(): JobsBrief {
  sweep(Date.now())
  const list = all()
  return {
    running: list.filter(j => j.state === 'running').length,
    queued: list.filter(j => j.state === 'queued' || j.state === 'writing').length,
    unseen: list
      .filter(j => (j.state === 'done' || j.state === 'failed') && !j.seen)
      .sort((a, b) => (b.endedAt ?? b.createdAt) - (a.endedAt ?? a.createdAt))
      .slice(0, UNSEEN_ON_BOARD)
      .map(j => ({
        id: j.id, chat: j.chat, title: j.title, state: j.state as 'done' | 'failed', machine: j.machine, at: j.endedAt ?? j.createdAt,
        line: oneLine((j.state === 'done' ? j.result : j.error ?? j.result) ?? '', 140),
      })),
  }
}

/** A chat's title changed: every turn of it that was not named by hand follows, and so do their sessions' rows. */
function renameChat(chat: string, title: string, from: 'claude'): void {
  for (const j of chatJobs(chat)) {
    if (j.titleFrom === 'given' || j.title === title) continue
    j.title = title
    j.titleFrom = from
    if (j.sessionId) linkJobSession(j.machine, j.sessionId, j.id, title)
    touched(j, true)
  }
}

registerJobs({
  brief,
  chatOf(machine, sessionId, jobId) {
    const list = all()
    const j = jobId ? list.find(x => x.id === jobId && sameMachine(x.machine, machine))
      : list.find(x => x.sessionId === sessionId && sameMachine(x.machine, machine))
    if (!j) return null
    // An event from inside the session: it exists, and under this id (the
    // first watcher lets Claude Code choose it, so the one handed out was a guess).
    if (jobId && j.state === 'running' && j.sessionId !== sessionId) j.sessionId = sessionId
    if (j.sessionId === sessionId) j.sessionSeen = true
    return { id: j.id, title: j.title }
  },
  forgetMachine(machine) {
    // A chat waiting for a computer that was forgotten would wait an hour for nothing.
    const now = Date.now()
    for (const j of all()) {
      if (!sameMachine(j.machine, machine) || (j.state !== 'queued' && j.state !== 'writing')) continue
      j.state = 'cancelled'; j.endedAt = now
      touched(j)
    }
  },
  flush() { if (saveTimer) persist() },
})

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

const ollamaClaudeModel = (): string => process.env['OLLAMA_MODEL'] ?? 'gemma3'
/** The model picked in Settings → Prompts, else llama-server's when it takes write-ups, else OLLAMA_MODEL. */
export function claudeModel(): string { return chosenModel('writeup') || modelFor('writeup', ollamaClaudeModel()) }
/** For the "which model does what" table: the write-up model and its backup. */
export function claudeModels(): { model: string; backup: string } {
  const model = claudeModel()
  // Only llama-server has a backup: a call naming its model falls back to Ollama.
  const viaLlama = llamaFor('writeup') && model === llamaModel()
  return { model, backup: viaLlama && model !== ollamaClaudeModel() ? ollamaClaudeModel() : '' }
}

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
  const budget = llmTimeoutMs('writeup', WRITE_TIMEOUT_MS)
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), budget)
  try {
    const url = (await ollamaUrlSettled('chat')).replace(/\/$/, '')
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    const key = process.env['OLLAMA_API_KEY']
    if (key) headers['authorization'] = `Bearer ${key}`
    const { res, via } = await llmChatDetailed('writeup', url, {
      method: 'POST', headers, signal: ctrl.signal,
      body: JSON.stringify({
        model, stream: false, think: false,
        messages: [{ role: 'system', content: claudeSystemPrompt(project) }, { role: 'user', content: request }],
        // num_ctx: Ollama's 4096 default cuts from the front, where the rules are.
        options: { num_ctx: 8192, temperature: 0.3, num_predict: 1200 },
      }),
    }, ollamaClaudeModel())
    if (!res.ok) return { prompt: request, why: `${model} answered HTTP ${res.status}, so Claude got your words as they were` }
    const json = (await res.json()) as { message?: { content?: string }; response?: string }
    const text = tidy(json.message?.content ?? json.response ?? '')
    if (!text) return { prompt: request, why: `${model} returned nothing, so Claude got your words as they were` }
    if (text.length < Math.min(request.length, 20)) return { prompt: request, why: `${model}'s version was shorter than your request, so Claude got your words as they were` }
    return { prompt: text.slice(0, MAX_PROMPT), by: via === 'llama' || model !== llamaModel() ? model : ollamaClaudeModel() }
  } catch (err) {
    const why = ctrl.signal.aborted ? `${model} took over ${Math.round(budget / 1000)} s`
      : `the language model could not be reached (${err instanceof Error ? err.message : String(err)})`
    return { prompt: request, why: `${why}, so Claude got your words as they were` }
  } finally { clearTimeout(timer) }
}

// ── choosing the computer ───────────────────────────────────────────────────

const str = (v: unknown, max: number): string | undefined =>
  typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined

function titleOf(text: string): string {
  const line = text.split('\n').map(l => l.trim()).find(Boolean) ?? 'Prompt'
  return line.length > 70 ? `${line.slice(0, 69)}…` : line
}

/** Why a chat cannot go to this computer, as one message naming it. */
const cannot = (info: MachineInfo) => `${info.machine} cannot take a chat. ${info.status.why ?? info.status.problem ?? 'It has not asked for work.'}`

/**
 * The computer a chat goes to. Named: that one, or a sentence saying why not.
 * Not named: one that can run, is listening and has nothing to do; else one
 * that can run and is listening; else the one heard most recently that can
 * run, where the chat waits until it is back on. Throws the sentence to show.
 */
export function chooseMachine(named?: string): MachineInfo {
  if (named) {
    const info = machineInfo(named)
    if (!info) throw new Error(`No computer called ${named} is connected. Open Connect a computer on it first.`)
    if (!info.status.canRun) throw new Error(cannot(info))
    return info
  }
  const real = machineInfos().filter(i => !i.cloud).sort((a, b) => b.heardAt - a.heardAt)
  if (real.length === 0) throw new Error('No computer is connected yet. Open Connect a computer in the Claude corner on the one that should do the work.')
  const able = real.filter(i => i.status.canRun)
  const waiting = new Set(all().filter(j => j.state === 'queued' || j.state === 'running').map(j => j.machine.toLowerCase()))
  const free = (i: MachineInfo) => !i.status.busy && !waiting.has(i.machine.toLowerCase())
  const pick = able.find(i => i.status.listening && free(i)) ?? able.find(i => i.status.listening) ?? able[0]
  if (!pick) throw new Error(cannot(real[0]))
  return pick
}

// ── creating ────────────────────────────────────────────────────────────────

export interface NewJob {
  request?: unknown
  machine?: unknown
  cwd?: unknown
  project?: unknown
  /** Have the language model write the request up first. Off unless asked for. */
  write?: unknown
  /** A preset's ready prompt; skips the write-up. */
  prompt?: string
  preset?: string
  title?: string
  source?: JobSource
}

const newId = () => crypto.randomBytes(8).toString('hex')

/** Queue the first message of a chat. Returns at once; a write-up, when asked for, finishes in the background. */
export async function createJob(body: NewJob): Promise<ClaudeJob> {
  const request = str(body.request, MAX_REQUEST) ?? (body.prompt ? titleOf(body.prompt) : undefined)
  if (!request) throw new Error('Say or type what Claude should do.')
  const target = chooseMachine(str(body.machine, 40))
  const cwd = str(body.cwd, 400)
  if (cwd && (/(^|[\\/])\.\.([\\/]|$)/.test(cwd) || !/^([a-zA-Z]:[\\/]|\/|~)/.test(cwd))) throw new Error('The folder must be a full path.')
  const id = newId()
  const writeUpWanted = !body.prompt && body.write === true
  const job: StoredJob = {
    id, chat: id,
    title: body.title ?? cleanTitle(request) ?? titleOf(request),
    titleFrom: body.title ? 'given' : 'request',
    request, prompt: body.prompt ? body.prompt.slice(0, MAX_PROMPT) : writeUpWanted ? '' : request,
    machine: target.machine, cwd,
    project: str(body.project, 120) ?? cwd?.split(/[\\/]/).filter(Boolean).pop(),
    preset: body.preset,
    source: body.source ?? 'tap', state: writeUpWanted ? 'writing' : 'queued', createdAt: Date.now(),
    // Chosen here and handed to Claude Code as --session-id, so the session's
    // row on the board is this chat's from its first event.
    sessionId: crypto.randomUUID(),
  }
  add(job)
  // The write-up takes seconds to a minute; the job is on screen ("writing")
  // meanwhile, and a computer only picks it up once it is queued.
  if (writeUpWanted) {
    void (async () => {
      const out = await writeUp(request, job.project)
      job.prompt = out.prompt
      if (out.by) job.writtenBy = out.by
      if (out.why) job.why = out.why
      // Cancelled while it was being written stays cancelled.
      if (job.state === 'writing') job.state = 'queued'
      touched(job)
    })()
  }
  return wire(job, true)
}

/** A sentence for a route to show with 404 rather than 400. */
export class NoSuchJob extends Error { constructor() { super('That chat is no longer here.') } }

/** Say more in a chat: a new job that continues Claude's session, on the same computer and folder. */
export function replyJob(id: string, requestRaw: unknown): ClaudeJob {
  const j = find(id)
  if (!j) throw new NoSuchJob()
  const request = str(requestRaw, MAX_REQUEST)
  if (!request) throw new Error('Say or type what to tell Claude.')
  const turns = chatJobs(j.chat)
  if (active(turns[0])) throw new Error('Claude is still working on the last message in this chat. Wait for its answer, or stop it first.')
  // The newest turn whose session Claude Code confirmed: a turn that failed
  // before it started (no Claude Code, a folder that is not there) left none.
  const from = turns.find(x => x.sessionId && x.sessionSeen)
  if (!from?.sessionId) throw new Error('This chat never started on its computer, so there is nothing to continue. Send it again instead.')
  const info = machineInfo(from.machine)
  if (!info) throw new Error(`${from.machine} is no longer connected. Open Connect a computer on it first.`)
  if (!info.status.canRun) throw new Error(cannot(info))
  if (info.watcherV !== 2) throw new Error(`${info.machine} cannot continue a chat yet. ${info.status.problem ?? 'Run Connect a computer on it once more.'}`)
  const job: StoredJob = {
    id: newId(), chat: j.chat, title: turns[0].title, titleFrom: turns[0].titleFrom,
    request, prompt: request, machine: info.machine, cwd: from.cwd, project: from.project,
    source: 'reply', state: 'queued', createdAt: Date.now(),
    sessionId: from.sessionId, sessionSeen: true, resume: from.sessionId, resumeOf: from.id,
  }
  add(job)
  return wire(job, true)
}

/** Send the same request again, in the same chat. */
export function retryJob(id: string): ClaudeJob {
  const j = find(id)
  if (!j) throw new NoSuchJob()
  if (active(j)) throw new Error('It has not finished yet.')
  const info = chooseMachine(j.machine)
  const job: StoredJob = {
    id: newId(), chat: j.chat, title: j.title, titleFrom: j.titleFrom,
    request: j.request, prompt: j.prompt || j.request, machine: info.machine, cwd: j.cwd, project: j.project, preset: j.preset,
    source: j.source, state: 'queued', createdAt: Date.now(),
    // A reply is retried into the session it replied in; a first message starts a new one.
    ...(j.resume ? { sessionId: j.resume, sessionSeen: true, resume: j.resume, resumeOf: j.resumeOf } : { sessionId: crypto.randomUUID() }),
  }
  add(job)
  return wire(job, true)
}

/**
 * Stop a job. One nobody has picked up is cancelled at once. One that is
 * running is marked `stopping`: its computer is told the next time it asks
 * for work or reports progress, and confirms with its result.
 */
export function cancelJob(id: string): ClaudeJob | null {
  const j = find(id)
  if (!j) return null
  const now = Date.now()
  if (j.state === 'writing' || j.state === 'queued') { j.state = 'cancelled'; j.endedAt = now; touched(j) }
  else if (j.state === 'running' && !j.stopping) { j.stopping = true; j.stoppingAt = now; touched(j) }
  return wire(j, true)
}

/**
 * The person has opened a chat: its answers are no longer news on the board.
 * The whole chat, whichever of its jobs is named, since opening one shows all of it.
 */
export function seenJob(id: string): boolean {
  const j = find(id)
  if (!j) return false
  for (const x of chatJobs(j.chat)) {
    if (x.seen || active(x)) continue
    x.seen = true
    touched(x, true)
  }
  return true
}

/**
 * Remove a job, or its whole chat. One that is running is stopped on its
 * computer: the job is gone here, so its next progress report is answered
 * "no such job" and its next ask for work "cancel", either of which stops it.
 */
export function deleteJob(id: string, wholeChat = false): boolean {
  const j = find(id)
  if (!j) return false
  const list = all()
  const gone = wholeChat ? list.filter(x => x.chat === j.chat) : [j]
  for (const x of gone) {
    if (x.state === 'running') releaseRunner(x.machine, x.id)
    list.splice(list.indexOf(x), 1)
  }
  // A chat is known by its first job's id: when only that one goes, the rest
  // must not be left under an id nobody has.
  const rest = chatJobs(j.chat)
  const rekey = rest.length > 0 && j.chat === j.id
  if (rekey) { const first = rest[rest.length - 1].id; for (const x of rest) x.chat = first }
  persist()
  broadcast('agents-jobs', { removed: gone.map(x => x.id) })
  if (rekey) broadcast('agents-jobs', {})      // the rest of its chat changed id: fetch again
  boardChanged()
  return true
}

/** The newest chat that can be answered now, for "also tell Claude…" said out loud. */
export function newestReplyable(): ClaudeJob | null {
  const j = all().find(x => canReplyTo(x))
  return j ? wire(j, true) : null
}

// ── the computer's half ─────────────────────────────────────────────────────

export interface Handed { id: string; prompt: string; cwd: string; title: string; sessionId?: string; resume?: string }
export interface Claimed { job: Handed | null; cancel?: string }

/**
 * A computer asks for work. agents.ts records what it says about itself (that
 * it is listening, which folders it has run Claude in, whether it found Claude
 * Code); here it is handed its oldest queued job, marked running, and told to
 * stop the one it is running when that was asked for.
 *
 * A current watcher (v 2) asks while a chat runs too, naming it, which is the
 * chat's heartbeat and what tells a lost chat from a long one. The first
 * watcher sends only its name and folders and asks only between chats.
 */
export function claimJob(machine: string, body: ClaimBody): Claimed {
  const name = noteClaim(machine, body).name
  const now = Date.now()
  const v2 = (body.v ?? 1) >= 2
  const mine = (j: StoredJob) => sameMachine(j.machine, name)
  let cancel: string | undefined
  if (v2) {
    for (const j of all()) {
      if (!mine(j) || j.state !== 'running') continue
      if (j.id === body.running) { j.heartbeatAt = now; j.runnerV = 2; if (j.stopping) cancel = j.id; continue }
      // It asks without naming this chat: it is not running it any more. The
      // grace covers the ask that was already on its way when it took the chat.
      if (j.runnerV === 2 && now - (j.handedAt ?? 0) > LOST_GRACE_MS) fail(j, `${name}'s helper restarted and lost this chat. Send it again.`, true)
    }
    if (body.running) {
      const j = find(body.running)
      // Removed here while it ran, or never known here: nothing wants its answer.
      if (!j || !mine(j)) cancel = body.running
      else if (j.state === 'cancelled') cancel = j.id
      else if (j.state === 'failed' && j.lost) revive(j)
    }
  }
  // One chat at a time per computer, and never to one whose "run" is off (it
  // still asks, so the dashboard knows its version).
  if ((v2 && (body.running || body.caps?.run === false))) return { job: null, cancel }
  for (const next of [...all()].reverse()) {
    if (!mine(next) || next.state !== 'queued') continue
    if (!v2 && next.resume) {
      // The first watcher cannot continue a session: it would start a new one with the reply alone.
      fail(next, `${name}'s helper is an older version and cannot continue a chat. Run Connect a computer on it once more.`)
      continue
    }
    next.state = 'running'
    next.startedAt = now
    next.handedAt = now
    next.heartbeatAt = now
    next.runnerV = v2 ? 2 : 1
    // The first watcher lets Claude Code choose the session id and reports it with the answer.
    if (!v2) delete next.sessionId
    noteRunner(name, next.id)
    if (next.sessionId) linkJobSession(name, next.sessionId, next.id, next.title)
    touched(next)
    const handed: Handed = { id: next.id, prompt: next.prompt, cwd: next.cwd ?? '', title: next.title }
    if (next.resume) handed.resume = next.resume
    else if (next.sessionId) handed.sessionId = next.sessionId
    return { job: handed, cancel }
  }
  return { job: null, cancel }
}

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined)

/** What a job's computer says about the session it runs in. */
function noteSession(j: StoredJob, body: Record<string, unknown>): void {
  const sid = str(body['session_id'], 80)
  if (sid) {
    j.sessionId = sid
    j.sessionSeen = true
    linkJobSession(j.machine, sid, j.id, j.title)
  }
  const version = str(body['claude_version'], 30)
  if (version) j.claudeVersion = version
}

/**
 * How a running job is going (contract A3). Returns null when the job is gone,
 * which the route answers with 404 and the computer takes as "stop".
 */
export function progressJob(id: string, machine: string, body: Record<string, unknown>): { ok: true; cancel?: true } | null {
  const j = find(id)
  if (!j || !sameMachine(j.machine, machine)) return null
  noteRunner(j.machine)
  if (j.state === 'cancelled') return { ok: true, cancel: true }
  if (j.state === 'failed' && j.lost) revive(j)
  if (j.state !== 'running') return { ok: true }
  const now = Date.now()
  j.heartbeatAt = now
  noteSession(j, body)
  const mode = str(body['mode'], 30)
  if (mode) j.mode = mode
  const model = str(body['model'], 60)
  if (model) j.model = model
  // Claude Code names the session itself a moment in: better than the first
  // line of the request, but never than a name the dashboard gave on purpose.
  const title = str(body['title'], 90)
  if (title && j.titleFrom !== 'given') renameChat(j.chat, title, 'claude')
  const step = str(body['step'], 120), text = str(body['text'], 500), steps = num(body['steps'])
  if (step !== undefined || text !== undefined || steps !== undefined || !j.progress) {
    j.progress = { step: step ?? j.progress?.step, steps: steps ?? j.progress?.steps ?? 0, text: text ?? j.progress?.text, at: now }
  }
  touched(j, true)
  return j.stopping ? { ok: true, cancel: true } : { ok: true }
}

/** A job's answer (contract A4). A late one still counts: it overrides "lost" and "no word". */
export function finishJob(id: string, machine: string, body: Record<string, unknown>): boolean {
  const j = find(id)
  if (!j || !sameMachine(j.machine, machine)) return false
  noteSession(j, body)
  const cost = num(body['cost_usd'])
  if (cost !== undefined) j.costUsd = cost
  const turns = num(body['turns'])
  if (turns !== undefined) j.turns = turns
  const denials = num(body['denials'])
  if (denials !== undefined) j.denials = denials
  // A session id sent ahead of the answer, by a watcher from between the two protocols.
  if (body['started'] === true) { j.heartbeatAt = Date.now(); noteRunner(j.machine); touched(j, true); return true }
  noteRunner(j.machine, null)
  // Given up on as stopped: it stays stopped, whatever arrives now (an answer that did get written is kept to read).
  if (j.state === 'cancelled') { j.result = str(body['result'], MAX_RESULT) ?? j.result; touched(j); return true }
  const ok = body['ok'] === true
  j.state = body['cancelled'] === true || (j.stopping && !ok) ? 'cancelled' : ok ? 'done' : 'failed'
  j.endedAt = Date.now()
  j.result = str(body['result'], MAX_RESULT)
  j.error = j.state === 'failed' ? (str(body['error'], 600) ?? 'Claude Code stopped without an answer.') : undefined
  delete j.stopping; delete j.stoppingAt; delete j.lost; delete j.seen
  touched(j)
  return true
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
