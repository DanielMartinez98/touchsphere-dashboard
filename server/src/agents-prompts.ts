// What was asked of each Claude session: the prompts typed into it (or, for a
// project thread, the message that woke it), kept so the Claude corner can
// show them for a session that is open or ended in the last day.
//
// A computer sends prompts only when its ~/.touchsphere/agents.json says
// "prompts": true, which the installer writes unless TS_AGENTS_NO_PROMPTS=1.
// They are kept apart from the board (agents.ts) because the board goes to
// every screen once a second and a prompt can be pages long: the board carries
// a count, this file the text, fetched when somebody opens a session.
//
// agents-prompts.json in $CACHE_DIR, written a few seconds after a change.
// A session's prompts go 24 hours after its last one.

import fs from 'fs'
import path from 'path'
import { broadcast } from './routes/system'

export const MAX_PROMPT_CHARS = 8000
const PER_SESSION = 30
const MAX_SESSIONS = 120
const KEEP_MS = 24 * 3_600_000
const SAVE_MS = 3000

export interface PromptEntry { at: number; text: string }
export interface PromptLog {
  key: string
  machine: string
  project: string
  title?: string
  lastAt: number
  prompts: PromptEntry[]
}

const logs = new Map<string, PromptLog>()
let loaded = false
let saveTimer: NodeJS.Timeout | null = null

function file(): string {
  const dir = process.env['CACHE_DIR'] ?? '/tmp/touchsphere-cache'
  try { fs.mkdirSync(dir, { recursive: true }) } catch { /* exists */ }
  return path.join(dir, 'agents-prompts.json')
}

function load(): void {
  if (loaded) return
  loaded = true
  try {
    const raw = JSON.parse(fs.readFileSync(file(), 'utf8')) as PromptLog[]
    for (const l of Array.isArray(raw) ? raw : []) {
      if (l && typeof l.key === 'string' && Array.isArray(l.prompts)) logs.set(l.key, l)
    }
  } catch { /* first boot */ }
}

function prune(now: number): void {
  for (const [k, l] of logs) if (now - l.lastAt > KEEP_MS) logs.delete(k)
  if (logs.size > MAX_SESSIONS) {
    for (const l of [...logs.values()].sort((a, b) => a.lastAt - b.lastAt).slice(0, logs.size - MAX_SESSIONS)) logs.delete(l.key)
  }
}

function save(): void {
  saveTimer = null
  const p = file()
  const tmp = `${p}.tmp-${process.pid}`
  try { fs.writeFileSync(tmp, JSON.stringify([...logs.values()]), { mode: 0o600 }); fs.renameSync(tmp, p) }
  catch (err) { try { fs.unlinkSync(tmp) } catch { /* nothing */ } console.error('[agents] prompt log write failed:', err) }
}

/** Record one prompt. Called from ingest for a UserPromptSubmit that carries text. */
export function notePrompt(key: string, machine: string, project: string, title: string | undefined, text: string, typedAt?: number): void {
  load()
  const now = Date.now()
  let l = logs.get(key)
  if (!l) { l = { key, machine, project, lastAt: 0, prompts: [] }; logs.set(key, l) }
  if (project) l.project = project
  if (title) l.title = title
  const body = text.slice(0, MAX_PROMPT_CHARS)
  // A hook and a transcript line can both carry the same prompt, and a
  // restarted watcher re-reads a file's last few: the text decides.
  if (l.prompts.some(p => p.text === body)) return
  const at = typedAt && typedAt <= now && now - typedAt < KEEP_MS ? typedAt : now
  l.prompts.push({ at, text: body })
  l.prompts.sort((a, b) => a.at - b.at)
  if (l.prompts.length > PER_SESSION) l.prompts.splice(0, l.prompts.length - PER_SESSION)
  l.lastAt = Math.max(l.lastAt, at)
  prune(now)
  broadcast('agents-prompts', { key })
  if (!saveTimer) saveTimer = setTimeout(save, SAVE_MS)
}

/** Keep a log's title in step with the board's (a project thread names itself later). */
export function noteTitle(key: string, title: string | undefined): void {
  load()
  const l = logs.get(key)
  if (l && title && l.title !== title) { l.title = title; if (!saveTimer) saveTimer = setTimeout(save, SAVE_MS) }
}

/** Every session with prompts in the last day, newest first, each with only its latest prompt. */
export function promptLogs(): (Omit<PromptLog, 'prompts'> & { count: number; latest: PromptEntry })[] {
  load()
  prune(Date.now())
  return [...logs.values()]
    .filter(l => l.prompts.length > 0)
    .sort((a, b) => b.lastAt - a.lastAt)
    .map(({ prompts, ...rest }) => ({ ...rest, count: prompts.length, latest: prompts[prompts.length - 1] }))
}

export function promptLog(key: string): PromptLog | null {
  load()
  return logs.get(key) ?? null
}

export function forgetPrompts(key: string): boolean {
  load()
  const had = logs.delete(key)
  if (had && !saveTimer) saveTimer = setTimeout(save, SAVE_MS)
  return had
}

export function forgetMachinePrompts(machine: string): void {
  load()
  for (const [k, l] of logs) if (l.machine === machine) logs.delete(k)
  if (!saveTimer) saveTimer = setTimeout(save, SAVE_MS)
}

export function flushPrompts(): void {
  if (saveTimer) { clearTimeout(saveTimer); save() }
}
