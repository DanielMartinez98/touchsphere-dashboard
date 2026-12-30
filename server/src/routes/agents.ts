// /api/agents — the Agents corner: Claude Code sessions and their subagents,
// reported by scripts/agents/agents-report.cjs and agents-watch.cjs on each
// machine, the conversation log, and the chats sent from here to Claude Code
// on a computer.
//
// Two kinds of caller. The computers' scripts post events, ask for work and
// report on it, each with the agents token. The screens read the board and
// send chats with no token, like every other corner, which is why those
// routes sit behind the browser guard below.

import os from 'os'
import fs from 'fs'
import path from 'path'
import { Router, type NextFunction, type Request, type Response } from 'express'
import { addAsk, answerAsk, asksView, closeAsk, getAsk, waitForAnswer, writeAskSettings, AskError, type AskKind } from '../agents-asks'
import { canonicalMachine, agentsToken, agentsSeen, agentsView, dismissSession, forgetMachine, ingest, knownMachineName, scriptRvs, tokenOk, SCRIPTS_DIR, SCRIPT_NAMES } from '../agents'
import { conversationsView, putConversations, setChatSessionCheck } from '../agents-conversations'
import type { AgentEvent, ClaimBody, MachineCaps } from '../agents-core'
import { conversationLog, conversationLogs, forgetLog, MAX_PROMPT_CHARS, MAX_SAID_CHARS } from '../agents-prompts'
import { putThreadList, removeThread, threadsView } from '../agents-threads'
import { cancelJob, claimJob, createJob, deleteJob, downloadPrompt, finishJob, getJob, isChatSession, jobsView, progressJob, replyJob, retryJob, seenJob, NoSuchJob, type NewJob } from '../claude-jobs'
import { arrQueue, qbitEnabled, stackDownloadHealth, torrents, torrentTrackers, torrentProperties } from '../media-stack'
import { diagnose } from '../downloads'
import { receiveShot, shotFor } from '../game-stuck'
import express from 'express'

const router = Router()

// ── the browser guard ───────────────────────────────────────────────────────
//
// CORS is open on this server (a kiosk can live on another origin and post
// audio here), so without this any web page open in a browser on the network
// could post a chat, and a chat runs Claude Code on a computer. A browser
// says where a request comes from, and a page cannot make it lie: `Origin`,
// and on every current browser `Sec-Fetch-Site`. A request from another site
// is refused; one with neither header (curl, the voice assistant, a script)
// is not a browser's and passes, as before.
//
// The Origin's host is compared with the Host this request was sent to, port
// ignored, and with the address the operator configured. Not with
// X-Forwarded-Host: a page can send that header itself.

const OPEN_PATHS = new Set(['/event', '/ask', '/jobs/claim', '/manifest', ...SCRIPT_NAMES.map(n => `/${n}`)])
const TOKEN_JOB_PATH = /^\/(jobs\/[^/]+\/(progress|result)|shots\/[\w-]+|ask\/[^/]+\/(wait|close))$/

function hostnameOf(v: string | undefined): string {
  if (!v) return ''
  try { return new URL(v.includes('://') ? v : `http://${v}`).hostname.toLowerCase() } catch { return '' }
}

function browserGuard(req: Request, res: Response, next: NextFunction): void {
  // The token routes prove themselves, and the scripts are public by design.
  if (OPEN_PATHS.has(req.path) || TOKEN_JOB_PATH.test(req.path) || (req.method === 'POST' && (req.path === '/threads' || req.path === '/conversations'))) { next(); return }
  const site = (req.header('sec-fetch-site') ?? '').toLowerCase()
  const origin = req.header('origin')
  const own = new Set([req.header('host'), process.env['AGENTS_PUBLIC_URL'], process.env['PUBLIC_URL']].map(hostnameOf).filter(Boolean))
  const foreign = origin !== undefined && !own.has(hostnameOf(origin))     // "null" (a sandboxed frame, a file) has no host: foreign
  if (foreign || site === 'cross-site' || site === 'same-site') {
    res.status(403).json({ error: 'The Claude corner only answers the dashboard it belongs to, not another site.' })
    return
  }
  next()
}
router.use(browserGuard)

const str = (v: unknown, max: number): string | undefined =>
  typeof v === 'string' && v ? v.slice(0, max) : undefined
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
const base = (p: unknown): string | undefined =>
  typeof p === 'string' && p ? p.split(/[\\/]/).filter(Boolean).pop()?.slice(0, 120) : undefined

/** The same few words the reporter keeps, for a raw hook body (an `http` hook). */
function toolLabel(name: string | undefined, input: unknown): string | undefined {
  if (!input || typeof input !== 'object') return undefined
  const i = input as Record<string, unknown>
  switch (name) {
    case 'Bash': case 'PowerShell': case 'Agent': return str(i['description'], 80)
    case 'Read': case 'Edit': case 'Write': case 'NotebookEdit': return base(i['file_path'] ?? i['notebook_path'])
    case 'WebFetch': try { return new URL(String(i['url'])).hostname } catch { return undefined }
    case 'AskUserQuestion': {
      const q = Array.isArray(i['questions']) ? (i['questions'][0] as Record<string, unknown> | undefined) : undefined
      return str(q?.['question'], 160)
    }
    default:
      if (name && /(^|__)rename_thread$/.test(name)) return str(i['title'], 80)
      if (name && /(^|__)request_decision$/.test(name)) return str(i['question'], 120)
      return undefined
  }
}

/** A script's version: hex, as the first characters of a sha256 are. */
const rvOf = (v: unknown): string | undefined => (typeof v === 'string' && /^[0-9a-f]{6,64}$/i.test(v) ? v.toLowerCase() : undefined)
const trimmed = (v: unknown, max: number): string | undefined => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined)

/**
 * Whatever a reporter claims, only these fields, at these lengths, reach the
 * store. Accepts the reporter's trimmed body and a raw hook body alike.
 */
function sanitize(b: Record<string, unknown>, machineQ: unknown): AgentEvent | null {
  const session = str(b['session_id'], 80)
  const event = str(b['hook_event_name'], 40)
  if (!session || !event) return null
  const ti = b['tool_input'] as Record<string, unknown> | undefined
  const toolName = str(b['tool_name'], 80)
  const ar = (b['agent_result'] ?? null) as Record<string, unknown> | null
  const rawResp = (b['tool_response'] ?? null) as Record<string, unknown> | null
  const res = ar ?? (event === 'PostToolUse' && toolName === 'Agent' && rawResp && typeof rawResp === 'object' ? rawResp : null)
  const bt = Array.isArray(b['background_tasks']) ? (b['background_tasks'] as unknown[]).slice(0, 20) : undefined
  return {
    v: 1,
    machine: (str(b['machine'], 40) ?? str(machineQ, 40) ?? 'unknown').replace(/[^\w .@-]/g, ''),
    ts: num(b['ts']) ?? Date.now(),
    hook_event_name: event,
    session_id: session,
    cwd: str(b['cwd'], 300),
    permission_mode: str(b['permission_mode'], 30),
    agent_id: str(b['agent_id'], 80),
    agent_type: str(b['agent_type'], 80),
    session_title: str(b['session_title'], 120),
    remote: b['remote'] === true || undefined,
    source: str(b['source'], 20),
    model: str(b['model'], 60),
    prompt_preview: str(b['prompt_preview'], 200),
    prompt: event === 'UserPromptSubmit' ? str(b['prompt'], MAX_PROMPT_CHARS) : undefined,
    prompt_at: event === 'UserPromptSubmit' ? num(b['prompt_at']) : undefined,
    prompt_replay: event === 'UserPromptSubmit' && b['prompt_replay'] === true ? true : undefined,
    tool_name: toolName,
    tool_use_id: str(b['tool_use_id'], 80),
    tool_label: str(b['tool_label'], 160) ?? toolLabel(toolName, ti),
    subagent_type: str(b['subagent_type'], 80) ?? (toolName === 'Agent' ? str(ti?.['subagent_type'], 80) : undefined),
    run_in_background: b['run_in_background'] === true || (toolName === 'Agent' && ti?.['run_in_background'] === true) || undefined,
    agent_result: res ? {
      status: str(res['status'], 30), agentId: str(res['agentId'], 80),
      totalDurationMs: num(res['totalDurationMs']), totalToolUseCount: num(res['totalToolUseCount']),
    } : undefined,
    is_interrupt: b['is_interrupt'] === true || undefined,
    notification_type: str(b['notification_type'], 40),
    message: str(b['message'], 160),
    stop_hook_active: b['stop_hook_active'] === true || undefined,
    background_tasks: bt?.map(t => {
      const o = (t ?? {}) as Record<string, unknown>
      return { type: str(o['type'], 30), status: str(o['status'], 30), agent_type: str(o['agent_type'], 80) }
    }),
    error: typeof b['error'] === 'string' ? str(b['error'], 40) : undefined,
    reason: str(b['reason'], 40),
    via: b['via'] === 'transcript' ? 'transcript' : undefined,
    // Protocol v2: the scripts installed before it send none of these.
    rv: rvOf(b['rv']),
    platform: str(b['platform'], 20),
    entrypoint: str(b['entrypoint'], 30),
    job: typeof b['job'] === 'string' && /^[\w-]{4,40}$/.test(b['job']) ? b['job'] : undefined,
    said: event === 'Stop' ? trimmed(b['said'], MAX_SAID_CHARS) : undefined,
    said_at: event === 'Stop' ? num(b['said_at']) : undefined,
    note: event === 'AssistantText' ? trimmed(b['note'], 300) : undefined,
    title: event === 'Notification' ? trimmed(b['title'], 80) : undefined,
    title_from: b['title_from'] === 'app' ? 'app' : undefined,
    thread: typeof b['thread'] === 'string' && /^cmsg_[A-Za-z0-9]{8,80}$/.test(b['thread']) ? b['thread'] : undefined,
    thread_resolved: toolName && /(^|__)set_thread_resolved$/.test(toolName)
      ? bool(b['thread_resolved']) ?? bool(ti?.['resolved']) : undefined,
  }
}

const obj = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined)
const bool = (v: unknown): boolean | undefined => (typeof v === 'boolean' ? v : undefined)

/**
 * What a watcher says about its computer when it asks for work (contract A2),
 * cut to these fields at these lengths. The first watcher sends only its name
 * and its folders, and everything else here is then undefined.
 */
function claimBody(b: Record<string, unknown>): ClaimBody {
  const c = obj(b['caps'])
  const cl = obj(c?.['claude'])
  const caps: MachineCaps | undefined = c ? {
    prompts: bool(c['prompts']), run: bool(c['run']), autoUpdate: bool(c['autoUpdate']), runMode: str(c['runMode'], 30), screenshots: bool(c['screenshots']),
    claude: cl && typeof cl['found'] === 'boolean' ? {
      found: cl['found'], version: str(cl['version'], 30), where: str(cl['where'], 20), path: str(cl['path'], 400),
      signedIn: typeof cl['signedIn'] === 'boolean' ? cl['signedIn'] : null, error: str(cl['error'], 300),
    } : undefined,
  } : undefined
  return {
    v: num(b['v']),
    rv: rvOf(b['rv']),
    reportRv: typeof b['reportRv'] === 'string' ? rvOf(b['reportRv']) ?? '' : undefined,
    platform: str(b['platform'], 20),
    node: str(b['node'], 20),
    caps,
    // Most recent last, so the last thirty are the ones to keep.
    folders: Array.isArray(b['folders']) ? b['folders'].filter((f): f is string => typeof f === 'string' && f.length > 0 && f.length < 400).slice(-30) : undefined,
    running: typeof b['running'] === 'string' && /^[\w-]{4,40}$/.test(b['running']) ? b['running'] : undefined,
  }
}

/** The agents token, from x-agents-token or a Bearer header. */
function authorized(req: Request, res: Response): boolean {
  const auth = req.header('authorization')
  const given = req.header('x-agents-token') ?? (auth?.startsWith('Bearer ') ? auth.slice(7) : undefined)
  if (!tokenOk(given)) { res.status(401).json({ error: 'bad agents token' }); return false }
  return true
}

// POST /api/agents/event — from a reporter (or an http hook). Token required.
function postEvent(req: Request, res: Response): void {
  if (!authorized(req, res)) return
  const ev = sanitize((req.body ?? {}) as Record<string, unknown>, req.query['machine'])
  if (!ev) { res.status(400).json({ error: 'session_id and hook_event_name are required' }); return }
  ingest(ev)
  res.json({ ok: true, machine: ev.machine })
}
router.post('/event', postEvent)

// GET /api/agents → the board.
router.get('/', (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store')
  res.json({ ...agentsView(), seen: agentsSeen() })
})

// DELETE /api/agents/sessions/:key — take a row off the board by hand, in any state.
router.delete('/sessions/:key', (req: Request, res: Response) => {
  res.json({ ok: dismissSession(String(req.params['key'] ?? '')) })
})

// The conversation log (agents-prompts.ts): what was asked of each session and
// what Claude answered, from computers whose "prompts" is on. Never on the
// public listener. The list carries each session's latest entry; one session's
// whole log is fetched when it is opened.
router.get('/log', (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store')
  res.json({ sessions: conversationLogs() })
})
router.get('/log/:key', (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store')
  const log = conversationLog(String(req.params['key'] ?? ''))
  if (!log) { res.status(404).json({ error: 'Nothing is kept for that session.' }); return }
  res.json(log)
})
router.delete('/log/:key', (req: Request, res: Response) => {
  res.json({ ok: forgetLog(String(req.params['key'] ?? '')) })
})

// Project threads that are not resolved (agents-threads.ts). The list is
// pushed by a cloud session, with the token, in the shape its own list_threads
// tool answers with; the screens read it.
function postThreads(req: Request, res: Response): void {
  if (!authorized(req, res)) return
  try { res.json(putThreadList((req.body ?? {}) as Record<string, unknown>)) }
  catch (err) { res.status(400).json({ error: err instanceof Error ? err.message : String(err) }) }
}
router.post('/threads', postThreads)
router.get('/threads', (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store')
  res.json(threadsView())
})
// DELETE /api/agents/threads/:id — take one off by hand (it comes back when something happens in it).
router.delete('/threads/:id', (req: Request, res: Response) => {
  res.json({ ok: removeThread(String(req.params['id'] ?? '')) })
})

// Every conversation on a computer, not only the ones open now
// (agents-conversations.ts). Its watcher posts the whole list with the token
// when it changes; the screens read it.
setChatSessionCheck(isChatSession)
router.post('/conversations', (req: Request, res: Response) => {
  if (!authorized(req, res)) return
  const b = (req.body ?? {}) as Record<string, unknown>
  const machine = machineName(b['machine'])
  if (!machine) { res.status(400).json({ error: 'machine is required' }); return }
  try { res.json(putConversations(knownMachineName(machine) ?? machine, b)) }
  catch (err) { res.status(400).json({ error: err instanceof Error ? err.message : String(err) }) }
})
router.get('/conversations', (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store')
  res.json(conversationsView())
})

// Chats (claude-jobs.ts): prompts the dashboard sends to Claude Code on a
// computer. The screen's half needs no token, like the rest of the board (the
// browser guard keeps other sites out); the computer's half (claim, progress,
// result) does, since it is what runs them.
const machineName = (v: unknown) => (typeof v === 'string' ? v.slice(0, 40).replace(/[^\w .@-]/g, '') : '')
const failed = (res: Response, err: unknown) =>
  res.status(err instanceof NoSuchJob ? 404 : 400).json({ error: err instanceof Error ? err.message : String(err) })
const idOf = (req: Request) => String(req.params['id'] ?? '')

// GET /api/agents/jobs → { jobs } newest first, light: no prompt, the start of each answer.
router.get('/jobs', (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store')
  res.json(jobsView())
})
// POST /api/agents/jobs { request, machine?, cwd?, write? } → the job. 400 { error: a sentence }.
router.post('/jobs', async (req: Request, res: Response) => {
  const b = (req.body ?? {}) as NewJob
  try { res.json(await createJob({ request: b.request, machine: machineName(b.machine) || undefined, cwd: b.cwd, project: b.project, write: b.write === true, source: 'tap' })) }
  catch (err) { failed(res, err) }
})
// POST /api/agents/jobs/download/:hash { machine? } — "Have Claude look at it".
router.post('/jobs/download/:hash', async (req: Request, res: Response) => {
  const hash = String(req.params['hash'] ?? '').toLowerCase()
  if (!/^[0-9a-f]{40}$/.test(hash)) { res.status(400).json({ error: 'bad hash' }); return }
  if (!qbitEnabled()) { res.status(404).json({ error: 'qBittorrent is not set up' }); return }
  try {
    const [list, arr, health] = await Promise.all([torrents(), arrQueue(), stackDownloadHealth()])
    const torrent = list.find(t => t.hash === hash)
    if (!torrent) { res.status(404).json({ error: 'qBittorrent has no torrent with that hash' }); return }
    const [trackers, props] = await Promise.all([torrentTrackers(hash).catch(() => undefined), torrentProperties(hash).catch(() => undefined)])
    const item = arr.get(hash)
    const advice = diagnose({ torrent, arr: item, trackers, props: props ?? undefined, stack: health })
    const label = item?.title ?? torrent.label
    const prompt = downloadPrompt({ ...torrent, label, kind: item?.kind ?? torrent.kind, note: item?.note ?? torrent.note, advice }, dashboardUrl(req))
    const b = (req.body ?? {}) as { machine?: unknown }
    res.json(await createJob({ prompt, request: `Why is ${label ?? torrent.name} stuck?`, title: `Look at the download: ${label ?? torrent.name}`.slice(0, 90), preset: 'download', machine: machineName(b.machine) || undefined, source: 'preset' }))
  } catch (err) { failed(res, err) }
})
// POST /api/agents/jobs/claim — a computer asks for work, every few seconds, and
// says what it is (contract A2). Token required. The answer also carries the
// versions of the scripts this server serves, which is how a computer learns
// that its own are older.
router.post('/jobs/claim', (req: Request, res: Response) => {
  if (!authorized(req, res)) return
  const b = (req.body ?? {}) as Record<string, unknown>
  const machine = machineName(b['machine'])
  if (!machine) { res.status(400).json({ error: 'machine is required' }); return }
  const body = claimBody(b)
  const claimed = claimJob(machine, body)
  // "I'm stuck" wants this computer's screen: asked here, like a chat, since the dashboard never reaches into a computer.
  const shot = body.caps?.screenshots === true ? shotFor(machine) : undefined
  res.json({ ...claimed, ...(shot ? { shot } : {}), latest: scriptRvs() })
})

// POST /api/agents/shots/:id — a computer's screenshot for "I'm stuck". Token
// required. The body is the JPEG (or PNG) itself, so it is not held to the JSON
// parser's 100 KB; what goes with it rides in headers. A computer that could
// not take one posts JSON {error} instead.
const rawShot = express.raw({ type: ['image/jpeg', 'image/png'], limit: '8mb' })
router.post('/shots/:id', rawShot, (req: Request, res: Response) => {
  if (!authorized(req, res)) return
  const machine = machineName(req.header('x-machine') ?? (req.body as Record<string, unknown> | undefined)?.['machine'])
  if (!machine) { res.status(400).json({ error: 'machine is required' }); return }
  const dec = (v: string | undefined) => { if (!v) return undefined; try { return decodeURIComponent(v) } catch { return v } }
  const ok = Buffer.isBuffer(req.body)
    ? receiveShot(idOf(req), machine, {
        image: req.body, mime: req.header('content-type') ?? 'image/jpeg',
        title: dec(req.header('x-shot-title')), app: dec(req.header('x-shot-app')),
        fullscreen: req.header('x-shot-fullscreen') === '1' ? true : req.header('x-shot-fullscreen') === '0' ? false : undefined,
      })
    : receiveShot(idOf(req), machine, { error: str((req.body as Record<string, unknown> | undefined)?.['error'], 300) ?? 'no picture' })
  res.json({ ok })
})
// GET /api/agents/jobs/:id → the whole job: its prompt and all of its answer.
router.get('/jobs/:id', (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store')
  const j = getJob(idOf(req))
  if (!j) { res.status(404).json({ error: 'That chat is no longer here.' }); return }
  res.json(j)
})
// POST /api/agents/jobs/:id/reply { request } → a new job in the same chat, continuing Claude's session.
router.post('/jobs/:id/reply', (req: Request, res: Response) => {
  try { res.json(replyJob(idOf(req), ((req.body ?? {}) as { request?: unknown }).request)) }
  catch (err) { failed(res, err) }
})
// POST /api/agents/jobs/:id/retry → a new job with the same request, in the same chat.
router.post('/jobs/:id/retry', (req: Request, res: Response) => {
  try { res.json(retryJob(idOf(req))) }
  catch (err) { failed(res, err) }
})
// POST /api/agents/jobs/:id/cancel → the job: cancelled at once, or `stopping` until its computer confirms.
router.post('/jobs/:id/cancel', (req: Request, res: Response) => {
  const j = cancelJob(idOf(req))
  if (!j) { res.status(404).json({ error: 'That chat is no longer here.' }); return }
  res.json(j)
})
// POST /api/agents/jobs/:id/seen — the person opened its chat.
router.post('/jobs/:id/seen', (req: Request, res: Response) => {
  res.json({ ok: seenJob(idOf(req)) })
})
// DELETE /api/agents/jobs/:id (?chat=1 removes its whole chat).
router.delete('/jobs/:id', (req: Request, res: Response) => {
  res.json({ ok: deleteJob(idOf(req), req.query['chat'] === '1') })
})
// POST /api/agents/jobs/:id/progress — how a running job is going (contract A3).
// Token required. 404 = the job is gone, and the computer stops it.
router.post('/jobs/:id/progress', (req: Request, res: Response) => {
  if (!authorized(req, res)) return
  const b = (req.body ?? {}) as Record<string, unknown>
  const out = progressJob(idOf(req), machineName(b['machine']), b)
  if (!out) { res.status(404).json({ error: 'no such job on that machine' }); return }
  res.json(out)
})
// POST /api/agents/jobs/:id/result — its answer (contract A4). Token required.
router.post('/jobs/:id/result', (req: Request, res: Response) => {
  if (!authorized(req, res)) return
  const b = (req.body ?? {}) as Record<string, unknown>
  if (!finishJob(idOf(req), machineName(b['machine']), b)) { res.status(404).json({ error: 'no such job on that machine' }); return }
  res.json({ ok: true })
})

// DELETE /api/agents/machines/:name — forget a connected computer.
router.delete('/machines/:name', (req: Request, res: Response) => {
  res.json({ ok: forgetMachine(String(req.params['name'] ?? '')) })
})

/** This dashboard's address as the computers reach it. */
function dashboardUrl(req: Request): string {
  const proto = (req.header('x-forwarded-proto') ?? req.protocol).split(',')[0]
  const host = req.header('x-forwarded-host') ?? req.header('host') ?? os.hostname()
  return (process.env['AGENTS_PUBLIC_URL'] ?? process.env['PUBLIC_URL'] ?? `${proto}://${host}`).replace(/\/+$/, '')
}

// GET /api/agents/setup → how to connect a machine: { url, command, warn? }.
// The dashboard is only reachable on the tailnet, so the command carries the
// token: setting a machine up is one paste. ONE command for every system and
// shell (PowerShell, cmd, bash, zsh), because the only thing it needs is the
// node that Claude Code's scripts need anyway: node fetches the installer and
// runs it. The first version was a line per system, built on iwr and curl,
// and the wrong one pasted into the wrong shell was the usual failure.
router.get('/setup', (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store')
  // The address and the token sit inside quotes inside quotes: nothing that
  // could end either, or that a shell expands, may be in them.
  const url = dashboardUrl(req).replace(/[^\w.:\/\[\]~%-]/g, '')
  const token = agentsToken()
  const command = `node -e "fetch('${url}/api/agents/install.cjs').then(r=>r.text()).then(s=>{const f=require('path').join(require('os').tmpdir(),'ts-agents-install-'+Date.now()+'.cjs');require('fs').writeFileSync(f,s);require('child_process').spawnSync(process.execPath,[f,'${url}','${token}'],{stdio:'inherit'})})"`
  const host = hostnameOf(url)
  const warn = /^(localhost$|127\.|\[?::1\]?$|0\.0\.0\.0$)/.test(host)
    ? 'This address only works on this computer. Open the dashboard by its network name on the computer you want to connect, and copy the command there.'
    : /^[\w.-]+$/.test(token) ? undefined
      : 'The token has characters a command line may change. Set AGENTS_TOKEN to letters, digits, - and _ only, then copy the command again.'
  res.json({ url, command, ...(warn ? { warn } : {}) })
})

// ── answering Claude from here (agents-asks.ts) ─────────────────────────────
//
// The computer's half (token): its hook posts what Claude asks, then waits for
// the answer in long polls. The screens' half (browser guard): the list, the
// settings and the answer itself.

const ASK_KINDS: AskKind[] = ['question', 'permission', 'plan']

// POST /api/agents/ask { machine, session_id, cwd, kind, tool, label, questions } → { id, waitMs }
router.post('/ask', (req: Request, res: Response) => {
  if (!authorized(req, res)) return
  const b = (req.body ?? {}) as Record<string, unknown>
  const session = typeof b['session_id'] === 'string' ? b['session_id'].slice(0, 80) : ''
  const kind = ASK_KINDS.find(k => k === b['kind'])
  const raw = typeof b['machine'] === 'string' ? b['machine'].slice(0, 40).replace(/[^\w .@-]/g, '') : ''
  if (!session || !kind || !raw) { res.status(400).json({ error: 'machine, session_id and kind are required' }); return }
  const { ask, waitMs, why } = addAsk({
    machine: canonicalMachine(raw), sessionId: session, kind,
    cwd: typeof b['cwd'] === 'string' ? b['cwd'].slice(0, 300) : undefined,
    tool: typeof b['tool'] === 'string' ? b['tool'] : undefined,
    label: typeof b['label'] === 'string' ? b['label'] : undefined,
    questions: b['questions'],
  })
  res.json(ask ? { id: ask.id, waitMs } : { id: null, waitMs: 0, why })
})
// GET /api/agents/ask/:id/wait?ms= → { state, answer? } once answered or gone, or { state: 'waiting' } after ms.
router.get('/ask/:id/wait', async (req: Request, res: Response) => {
  if (!authorized(req, res)) return
  res.setHeader('Cache-Control', 'no-store')
  const ms = Math.max(0, Math.min(Number(req.query['ms']) || 20_000, 25_000))
  const a = await waitForAnswer(idOf(req), ms)
  if (!a) { res.json({ state: 'gone' }); return }
  res.json({ state: a.state, answer: a.state === 'answered' ? a.answer : undefined, expiresAt: a.expiresAt })
})
// POST /api/agents/ask/:id/close { why } — the hook stopped waiting.
router.post('/ask/:id/close', (req: Request, res: Response) => {
  if (!authorized(req, res)) return
  const why = typeof req.body?.why === 'string' ? req.body.why.slice(0, 120) : 'the computer stopped waiting'
  res.json({ ok: closeAsk(idOf(req), why) })
})
// GET /api/agents/asks → { settings, asks }
router.get('/asks', (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store')
  res.json(asksView())
})
// POST /api/agents/asks/settings { on?, waitSec?, speak?, permissions? }
router.post('/asks/settings', (req: Request, res: Response) => {
  res.json({ settings: writeAskSettings((req.body ?? {}) as Record<string, never>) })
})
// POST /api/agents/asks/:id/answer { choices?: string[], allow?: boolean }
router.post('/asks/:id/answer', (req: Request, res: Response) => {
  const b = (req.body ?? {}) as { choices?: unknown; allow?: unknown }
  try {
    const a = answerAsk(idOf(req), {
      choices: Array.isArray(b.choices) ? b.choices.map(c => String(c ?? '').slice(0, 400)) : undefined,
      allow: typeof b.allow === 'boolean' ? b.allow : undefined, by: 'tap',
    })
    res.json({ ok: true, ask: a })
  } catch (err) {
    if (err instanceof AskError) { res.status(409).json({ error: err.message, ask: getAsk(idOf(req)) }); return }
    failed(res, err)
  }
})

// GET /api/agents/manifest → { files: { name: version } }: the scripts this
// server serves, so a computer can tell whether its own are current.
router.get('/manifest', (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store')
  res.json({ files: scriptRvs() })
})

// The files the setup command and a computer keeping itself up to date download.
function serveScript(name: string) {
  return (_req: Request, res: Response): void => {
    const file = path.join(SCRIPTS_DIR, name)
    if (!fs.existsSync(file)) { res.status(404).json({ error: `${name} is not in this build` }); return }
    res.setHeader('Cache-Control', 'no-store')
    res.type('application/javascript').sendFile(file)
  }
}
for (const name of SCRIPT_NAMES) router.get(`/${name}`, serveScript(name))

/**
 * The PUBLIC half, for AGENTS_FUNNEL_PORT: a listener that Tailscale Funnel
 * publishes to the internet so Claude Code sessions in Anthropic's cloud
 * (claude.ai/code, project threads), which cannot reach the tailnet, can still
 * report. It carries the two token-checked posts (an event, the list of open
 * project threads) and the two scripts a cloud setup downloads, and nothing else: no board, no setup (which prints the
 * token), no dismiss or forget, and none of the chats' routes, so nothing on
 * the internet can ask for work or answer for a computer.
 */
export const agentsPublicRouter = Router()
agentsPublicRouter.post('/event', postEvent)
// The list of open project threads comes from the cloud too, so it has to get in here.
agentsPublicRouter.post('/threads', postThreads)
for (const name of ['install.cjs', 'agents-report.cjs']) agentsPublicRouter.get(`/${name}`, serveScript(name))

export default router
