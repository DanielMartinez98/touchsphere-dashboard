// /api/agents — the Agents corner: Claude Code sessions and their subagents,
// reported by scripts/agents/agents-report.cjs on each machine.

import os from 'os'
import fs from 'fs'
import path from 'path'
import { Router, type Request, type Response } from 'express'
import { agentsToken, agentsSeen, agentsView, dismissSession, forgetMachine, ingest, tokenOk } from '../agents'
import type { AgentEvent } from '../agents-core'

const router = Router()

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
    default:
      if (name && /(^|__)rename_thread$/.test(name)) return str(i['title'], 80)
      if (name && /(^|__)request_decision$/.test(name)) return str(i['question'], 120)
      return undefined
  }
}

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
    tool_name: toolName,
    tool_use_id: str(b['tool_use_id'], 80),
    tool_label: str(b['tool_label'], 120) ?? toolLabel(toolName, ti),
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
  }
}

// POST /api/agents/event — from a reporter (or an http hook). Token required.
function postEvent(req: Request, res: Response): void {
  const auth = req.header('authorization')
  const given = req.header('x-agents-token') ?? (auth?.startsWith('Bearer ') ? auth.slice(7) : undefined)
  if (!tokenOk(given)) { res.status(401).json({ error: 'bad agents token' }); return }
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

// DELETE /api/agents/sessions/:key — dismiss a row by hand.
router.delete('/sessions/:key', (req: Request, res: Response) => {
  res.json({ ok: dismissSession(String(req.params['key'] ?? '')) })
})

// DELETE /api/agents/machines/:name — forget a connected computer.
router.delete('/machines/:name', (req: Request, res: Response) => {
  res.json({ ok: forgetMachine(String(req.params['name'] ?? '')) })
})

// GET /api/agents/setup → how to connect a machine. The dashboard is only
// reachable on the tailnet, so the command carries the token: setting a
// machine up is one paste.
router.get('/setup', (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store')
  const proto = (req.header('x-forwarded-proto') ?? req.protocol).split(',')[0]
  const host = req.header('x-forwarded-host') ?? req.header('host') ?? os.hostname()
  const url = (process.env['AGENTS_PUBLIC_URL'] ?? `${proto}://${host}`).replace(/\/+$/, '')
  const token = agentsToken()
  res.json({
    url,
    script: `${url}/api/agents/install.cjs`,
    windows: `cd $env:TEMP; iwr ${url}/api/agents/install.cjs -OutFile ts-agents-install.cjs; iwr ${url}/api/agents/agents-report.cjs -OutFile agents-report.cjs; iwr ${url}/api/agents/agents-watch.cjs -OutFile agents-watch.cjs; node ts-agents-install.cjs ${url} ${token} $env:COMPUTERNAME`,
    unix: `cd /tmp && curl -fsSLo ts-agents-install.cjs ${url}/api/agents/install.cjs && curl -fsSLo agents-report.cjs ${url}/api/agents/agents-report.cjs && curl -fsSLo agents-watch.cjs ${url}/api/agents/agents-watch.cjs && node ts-agents-install.cjs ${url} ${token} "$(hostname)"`,
  })
})

// The two files the setup commands download. Same relative place in the repo
// (src/routes → ../../../scripts) and in the image (dist/routes → /app/scripts).
const SCRIPTS_DIR = path.resolve(__dirname, '../../../scripts/agents')
function serveScript(name: string) {
  return (_req: Request, res: Response): void => {
    const file = path.join(SCRIPTS_DIR, name)
    if (!fs.existsSync(file)) { res.status(404).json({ error: `${name} is not in this build` }); return }
    res.setHeader('Cache-Control', 'no-store')
    res.type('application/javascript').sendFile(file)
  }
}
for (const name of ['install.cjs', 'agents-report.cjs', 'agents-watch.cjs']) router.get(`/${name}`, serveScript(name))

/**
 * The PUBLIC half, for AGENTS_FUNNEL_PORT: a listener that Tailscale Funnel
 * publishes to the internet so Claude Code sessions in Anthropic's cloud
 * (claude.ai/code, project threads), which cannot reach the tailnet, can still
 * report. It carries the token-checked event post and the two scripts a cloud
 * setup downloads, and nothing else: no board, no setup (which prints the
 * token), no dismiss or forget.
 */
export const agentsPublicRouter = Router()
agentsPublicRouter.post('/event', postEvent)
for (const name of ['install.cjs', 'agents-report.cjs']) agentsPublicRouter.get(`/${name}`, serveScript(name))

export default router
