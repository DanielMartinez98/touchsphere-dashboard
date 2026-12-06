// The conversation log: what was asked of each Claude session (the prompts
// typed into it, or, for a project thread, the message that woke it) and what
// Claude answered at the end of each turn, kept so the Claude corner can show
// both for a session that is open or ended in the last day.
//
// A computer sends this text only when its ~/.touchsphere/agents.json says
// "prompts": true, which the installer writes unless TS_AGENTS_NO_PROMPTS=1.
// It is kept apart from the board (agents.ts) because the board goes to every
// screen once a second and a prompt can be pages long: the board carries a
// count and the first line of the latest of each, this file the text, fetched
// when somebody opens a session.
//
// agents-prompts.json in $CACHE_DIR (the name is from when it held prompts
// only; such a file is read as entries the person wrote), written a few
// seconds after a change. A session's log goes 24 hours after it was last
// added to.

import fs from 'fs'
import path from 'path'
import { broadcast } from './routes/system'

export const MAX_PROMPT_CHARS = 8000
export const MAX_SAID_CHARS = 4000
const PER_SESSION = 60
const MAX_SESSIONS = 120
const KEEP_MS = 24 * 3_600_000
const SAVE_MS = 3000
/** How far back a repeat is still the same message arriving twice. */
const DEDUP_LAST = 6
const SAME_MOMENT_MS = 2 * 60_000

export type LogRole = 'you' | 'claude'
export interface LogEntry { at: number; role: LogRole; text: string }
export interface ConversationLog {
  key: string
  machine: string
  project: string
  title?: string
  /** When its newest entry was written or said. */
  lastAt: number
  /** When this server last heard anything for it, which is what keeps it. */
  heardAt?: number
  entries: LogEntry[]
}

const logs = new Map<string, ConversationLog>()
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
    const raw = JSON.parse(fs.readFileSync(file(), 'utf8')) as (Partial<ConversationLog> & { prompts?: { at: number; text: string }[] })[]
    for (const l of Array.isArray(raw) ? raw : []) {
      if (!l || typeof l.key !== 'string') continue
      // Before Claude's answers were kept, a log was `prompts`: all of them the person's.
      const entries: LogEntry[] = Array.isArray(l.entries) ? l.entries
        : Array.isArray(l.prompts) ? l.prompts.map(p => ({ at: p.at, role: 'you' as const, text: p.text })) : []
      const clean = entries.filter(e => e && typeof e.text === 'string' && typeof e.at === 'number' && (e.role === 'you' || e.role === 'claude'))
      logs.set(l.key, { key: l.key, machine: String(l.machine ?? ''), project: String(l.project ?? ''), title: l.title, lastAt: Number(l.lastAt) || 0, heardAt: l.heardAt, entries: clean })
    }
  } catch { /* first boot */ }
}

const keptUntil = (l: ConversationLog) => Math.max(l.lastAt, l.heardAt ?? 0) + KEEP_MS

function prune(now: number): void {
  for (const [k, l] of logs) if (now > keptUntil(l)) logs.delete(k)
  if (logs.size > MAX_SESSIONS) {
    for (const l of [...logs.values()].sort((a, b) => keptUntil(a) - keptUntil(b)).slice(0, logs.size - MAX_SESSIONS)) logs.delete(l.key)
  }
}

function save(): void {
  saveTimer = null
  const p = file()
  const tmp = `${p}.tmp-${process.pid}`
  try { fs.writeFileSync(tmp, JSON.stringify([...logs.values()]), { mode: 0o600 }); fs.renameSync(tmp, p) }
  catch (err) { try { fs.unlinkSync(tmp) } catch { /* nothing */ } console.error('[agents] conversation log write failed:', err) }
}
const scheduleSave = () => { if (!saveTimer) saveTimer = setTimeout(save, SAVE_MS) }

/**
 * Record one message: a prompt (`you`) or Claude's final message of a turn
 * (`claude`). Called from ingest. `at` is when it was written, when the
 * computer knows (a line in a session file); otherwise it is now.
 */
export function noteEntry(key: string, machine: string, project: string, title: string | undefined, role: LogRole, text: string, at?: number): void {
  load()
  const now = Date.now()
  const body = text.trim().slice(0, role === 'you' ? MAX_PROMPT_CHARS : MAX_SAID_CHARS)
  if (!body) return
  let l = logs.get(key)
  if (!l) { l = { key, machine, project, lastAt: 0, entries: [] }; logs.set(key, l) }
  if (project) l.project = project
  if (title) l.title = title
  // A replayed entry (a watcher reading a file for the first time) keeps the
  // time it was written, however long ago that was.
  const when = at && at > 0 && at <= now ? at : now
  l.heardAt = now
  // A hook and a session file can both carry the same message, and a
  // restarted watcher re-reads a file's last few. Only the recent entries are
  // compared, so "yes" typed again an hour later is its own entry, plus any
  // entry from the same moment, which is how a re-read reaches further back
  // than the recent ones without doubling. A repeat still moves lastAt, since
  // something was said just now.
  const same = (e: LogEntry) => e.role === role && e.text === body
  const dup = l.entries.slice(-DEDUP_LAST).some(same) || l.entries.some(e => same(e) && Math.abs(e.at - when) < SAME_MOMENT_MS)
  if (!dup) {
    l.entries.push({ at: when, role, text: body })
    l.entries.sort((a, b) => a.at - b.at)
    if (l.entries.length > PER_SESSION) l.entries.splice(0, l.entries.length - PER_SESSION)
  }
  l.lastAt = Math.max(l.lastAt, when)
  prune(now)
  if (!dup) broadcast('agents-log', { key })
  scheduleSave()
}

/** Keep a log's title in step with the board's (a project thread names itself later). */
export function noteTitle(key: string, title: string | undefined): void {
  load()
  const l = logs.get(key)
  if (l && title && l.title !== title) { l.title = title; scheduleSave() }
}

/** How many entries a session's log holds: the board's `log`. */
export function logCount(key: string): number {
  load()
  return logs.get(key)?.entries.length ?? 0
}

export type LogSummary = Pick<ConversationLog, 'key' | 'machine' | 'project' | 'title' | 'lastAt'> & { count: number; latest: LogEntry }

/** Every session with something said in the last day, newest first, each with only its latest entry. */
export function conversationLogs(): LogSummary[] {
  load()
  const now = Date.now()
  prune(now)
  return [...logs.values()]
    .filter(l => l.entries.length > 0 && now - l.lastAt < KEEP_MS)
    .sort((a, b) => b.lastAt - a.lastAt)
    .map(l => ({ key: l.key, machine: l.machine, project: l.project, title: l.title, lastAt: l.lastAt, count: l.entries.length, latest: l.entries[l.entries.length - 1] }))
}

export function conversationLog(key: string): Omit<ConversationLog, 'heardAt'> | null {
  load()
  const l = logs.get(key)
  return l ? { key: l.key, machine: l.machine, project: l.project, title: l.title, lastAt: l.lastAt, entries: l.entries } : null
}

export function forgetLog(key: string): boolean {
  load()
  const had = logs.delete(key)
  if (had) { broadcast('agents-log', { key }); scheduleSave() }
  return had
}

export function forgetMachineLogs(machine: string): void {
  load()
  const name = machine.toLowerCase()
  for (const [k, l] of logs) if (l.machine.toLowerCase() === name) logs.delete(k)
  scheduleSave()
}

export function flushLog(): void {
  if (saveTimer) { clearTimeout(saveTimer); save() }
}
