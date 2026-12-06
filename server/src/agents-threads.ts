// Project threads: the pieces of work in a Claude project (claude.ai), each
// one a conversation that stays open until somebody resolves it. The Claude
// corner lists every one that is NOT resolved, so the wall answers "what is
// still open, and which of them are waiting for me".
//
// Nothing here can ask Claude for that list: the threads live in Anthropic's
// cloud and there is no public API for them. It arrives two ways, both pushed
// from a cloud session with the agents token:
//
//   the list   POST /api/agents/threads with what a thread's own `list_threads`
//              tool returned. A complete list is the truth at that moment: a
//              thread it does not name is resolved or gone.
//   live       a thread whose session runs the reporter hook says which thread
//              it is (the id is in the wake that starts each of its turns), so
//              between two lists its row follows what the session is doing:
//              working, asking with a decision card, finished its turn,
//              resolved.
//
// Kept in agents-threads.json. A thread stays until a list or the thread itself
// says it is resolved, or somebody removes it by hand: an open thread does not
// expire, because being left open for weeks is exactly what the list is for.

import fs from 'fs'
import path from 'path'
import { broadcast } from './routes/system'
import { cleanLine } from './agents-core'

/** `idle` = it finished a turn and nobody has said more; a list never says it. */
export type ThreadState = 'working' | 'blocked' | 'review_ready' | 'idle' | 'failed' | 'stopped'

export interface ProjectThread {
  /** The thread's id in its project (cmsg_…). */
  id: string
  /** Its cloud session (cse_…), which is also how its page is addressed. */
  session?: string
  project?: string
  title: string
  state: ThreadState
  /** What it is asking, in its own words (a decision card's question). Live only. */
  want?: string
  createdAt?: number
  /** When something last happened in it. */
  lastAt: number
  /** When this server was last told about it. */
  heardAt: number
  /** Where its state came from last. */
  from: 'list' | 'live'
  /** The board row of its session, when that session reports here. */
  sessionKey?: string
}

export interface ThreadsView {
  threads: ProjectThread[]
  /** When a complete list last arrived; absent when none ever has. */
  listAt?: number
  /** When anything about a thread last arrived. */
  heardAt?: number
}
export interface ThreadsBrief { open: number; needYou: number; listAt?: number }

const MAX_THREADS = 200
const MAX_TOMBSTONES = 300
const SAVE_MS = 3000
/** A list wins over what a thread's session said before it, unless that was this recent (the list was on its way). */
const LIVE_RACE_MS = (() => { const n = Number(process.env['THREADS_LIVE_RACE_MS']); return Number.isFinite(n) && n >= 0 && process.env['THREADS_LIVE_RACE_MS'] ? n : 15_000 })()
const ID = /^[\w-]{6,90}$/
const OPEN: Record<string, ThreadState> = {
  working: 'working', blocked: 'blocked', review_ready: 'review_ready', idle: 'idle', failed: 'failed', stopped: 'stopped',
}
/** Which of them want the person, most pressing first; `working` wants nobody. */
const NEEDS: ThreadState[] = ['blocked', 'failed', 'review_ready', 'stopped', 'idle']

interface Saved { threads: ProjectThread[]; resolved: [string, number][]; listAt?: number; heardAt?: number }

const threads = new Map<string, ProjectThread>()
/** Threads a session said it resolved: its own later events must not bring the row back. */
const resolved = new Map<string, number>()
let listAt: number | undefined
let heardAt: number | undefined
let loaded = false
let saveTimer: NodeJS.Timeout | null = null

function file(): string {
  const dir = process.env['CACHE_DIR'] ?? '/tmp/touchsphere-cache'
  try { fs.mkdirSync(dir, { recursive: true }) } catch { /* exists */ }
  return path.join(dir, 'agents-threads.json')
}

function load(): void {
  if (loaded) return
  loaded = true
  try {
    const raw = JSON.parse(fs.readFileSync(file(), 'utf8')) as Partial<Saved>
    for (const t of raw.threads ?? []) {
      if (t && typeof t.id === 'string' && ID.test(t.id) && typeof t.title === 'string' && OPEN[t.state] && typeof t.lastAt === 'number') threads.set(t.id, t)
    }
    for (const r of raw.resolved ?? []) if (Array.isArray(r) && typeof r[0] === 'string' && typeof r[1] === 'number') resolved.set(r[0], r[1])
    if (typeof raw.listAt === 'number') listAt = raw.listAt
    if (typeof raw.heardAt === 'number') heardAt = raw.heardAt
  } catch { /* none yet */ }
}

function save(): void {
  saveTimer = null
  const p = file()
  const tmp = `${p}.tmp-${process.pid}`
  const body: Saved = { threads: [...threads.values()], resolved: [...resolved], listAt, heardAt }
  try { fs.writeFileSync(tmp, JSON.stringify(body)); fs.renameSync(tmp, p) }
  catch (err) { try { fs.unlinkSync(tmp) } catch { /* nothing */ } console.error('[agents] threads write failed:', err) }
}

/** Set by agents.ts: the board carries a count of these, so it is sent again. */
let onChange: () => void = () => {}
export function onThreadsChange(fn: () => void): void { onChange = fn }

function changed(): void {
  if (!saveTimer) saveTimer = setTimeout(save, SAVE_MS)
  broadcast('agents-threads', threadsView())
  onChange()
}

export function flushThreads(): void {
  if (saveTimer) { clearTimeout(saveTimer); save() }
}

const rank = (t: ProjectThread) => { const i = NEEDS.indexOf(t.state); return i < 0 ? NEEDS.length : i }

export function threadsView(): ThreadsView {
  load()
  return {
    // What wants the person first, then what is working; newest first within each.
    threads: [...threads.values()].sort((a, b) => rank(a) - rank(b) || b.lastAt - a.lastAt),
    listAt, heardAt,
  }
}

export function threadsBrief(): ThreadsBrief {
  load()
  let needYou = 0
  for (const t of threads.values()) if (t.state !== 'working') needYou++
  return { open: threads.size, needYou, listAt }
}

const text = (v: unknown, max: number): string | undefined => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined)
/** A time as milliseconds, from milliseconds or an ISO string; never in the future. */
function when(v: unknown, now: number): number | undefined {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) : NaN
  return Number.isFinite(n) && n > 0 ? Math.min(n, now) : undefined
}
const titleOf = (v: unknown): string | undefined => { const t = text(v, 300); return t ? cleanLine(t, 120, 1, false) : undefined }

function cap(): void {
  if (threads.size > MAX_THREADS) {
    const oldest = [...threads.values()].sort((a, b) => a.lastAt - b.lastAt)
    for (const t of oldest) { if (threads.size <= MAX_THREADS) break; threads.delete(t.id) }
  }
  while (resolved.size > MAX_TOMBSTONES) resolved.delete(resolved.keys().next().value as string)
}

export interface ListResult { ok: true; open: number; added: number; removed: number; complete: boolean }

/**
 * Take a list of a project's threads, in the shape a thread's `list_threads`
 * tool answers with ({ sessions: [{ thread_id, session_id, title, state,
 * resolved, created_at, last_activity_at }], total }), or the same under
 * `threads` with `id`. Resolved and done threads are taken off. The list is
 * COMPLETE when it says so (`complete: true`) or when its `total` is the
 * number of threads it carries, and then every thread it does not name goes
 * too (of the same project, when the list names one). Throws a sentence when
 * the body is not a list at all.
 */
export function putThreadList(body: Record<string, unknown>): ListResult {
  load()
  const now = Date.now()
  const rows = Array.isArray(body['threads']) ? body['threads'] : Array.isArray(body['sessions']) ? body['sessions'] : null
  if (!rows) throw new Error('Send { threads: [...] } or what list_threads answered ({ sessions: [...] }).')
  const project = text(body['project'], 80)
  const complete = body['complete'] === true || (body['complete'] !== false && typeof body['total'] === 'number' && body['total'] === rows.length)
  const named = new Set<string>()
  let added = 0, removed = 0
  for (const r of rows.slice(0, 500)) {
    if (!r || typeof r !== 'object') continue
    const o = r as Record<string, unknown>
    const id = text(o['id'] ?? o['thread_id'], 90)
    if (!id || !ID.test(id)) continue
    named.add(id)
    const state = OPEN[String(o['state'] ?? '')]
    const gone = o['resolved'] === true || o['state'] === 'done' || o['state'] === 'resolved' || o['status'] === 'archived'
    if (gone) {
      if (threads.delete(id)) removed++
      continue
    }
    const had = threads.get(id)
    const lastAt = when(o['lastAt'] ?? o['last_activity_at'], now) ?? had?.lastAt ?? now
    // A list is made the moment it is sent, so it knows everything a session
    // said before it. Only a session that reported in the last few seconds
    // (while the list was on its way) may know better.
    const liveIsNewer = had?.from === 'live' && now - had.heardAt < LIVE_RACE_MS
    const title = titleOf(o['title']) ?? had?.title ?? 'Untitled thread'
    const session = text(o['session'] ?? o['session_id'], 90)
    const t: ProjectThread = {
      ...(had ?? {}),
      id, title,
      state: liveIsNewer ? had.state : state ?? had?.state ?? 'idle',
      session: session && ID.test(session) ? session : had?.session,
      project: text(o['project'], 80) ?? project ?? had?.project,
      createdAt: when(o['createdAt'] ?? o['created_at'], now) ?? had?.createdAt,
      lastAt: liveIsNewer ? had.lastAt : lastAt,
      heardAt: now,
      from: liveIsNewer ? 'live' : 'list',
    }
    if (!liveIsNewer) delete t.want
    if (!had) added++
    threads.set(id, t)
    resolved.delete(id)
  }
  if (complete) {
    for (const [id, t] of threads) {
      if (named.has(id)) continue
      if (project && t.project && t.project !== project) continue
      threads.delete(id); removed++
    }
    listAt = now
  }
  heardAt = now
  cap()
  changed()
  return { ok: true, open: threads.size, added, removed, complete }
}

export interface LivePatch {
  /** What its session is doing, in the thread's terms. `idle` only ever ends a `working`. */
  state: ThreadState
  title?: string
  want?: string
  sessionKey?: string
  /** This event is a new message from the person: a resolved thread is open again. */
  reopens?: boolean
}

/** A thread's own session reported (agents.ts, from an event that names its thread). */
export function noteThreadLive(id: string, patch: LivePatch): void {
  load()
  if (!ID.test(id)) return
  const now = Date.now()
  if (resolved.has(id)) {
    // The rest of the turn that resolved it (its last tool calls, its Stop) is not news.
    if (!patch.reopens) return
    resolved.delete(id)
  }
  const had = threads.get(id)
  // A session that only woke up and went idle says nothing a list did not say
  // better: "ready for you to look at" must not become a plain "your turn".
  const state = patch.state === 'idle' && had && had.state !== 'working' ? had.state : patch.state
  const next: ProjectThread = {
    ...(had ?? { id, title: 'Project thread', lastAt: now }),
    id,
    title: titleOf(patch.title) ?? had?.title ?? 'Project thread',
    state,
    lastAt: now,
    heardAt: now,
    from: 'live',
    sessionKey: patch.sessionKey ?? had?.sessionKey,
  }
  const want = state === 'blocked' ? text(patch.want, 160) ?? (had?.state === 'blocked' ? had.want : undefined) : undefined
  if (want) next.want = want; else delete next.want
  const same = had && had.state === next.state && had.title === next.title && had.want === next.want && had.sessionKey === next.sessionKey
  threads.set(id, next)
  heardAt = now
  cap()
  // Every tool call of a working thread lands here: only a change is a frame.
  if (same) { if (!saveTimer) saveTimer = setTimeout(save, SAVE_MS) } else changed()
}

/** A thread's session resolved it (or, with `false`, reopened it). */
export function noteThreadResolved(id: string, isResolved: boolean): void {
  load()
  if (!ID.test(id)) return
  if (!isResolved) { if (resolved.delete(id)) changed(); return }
  resolved.set(id, Date.now())
  threads.delete(id)
  heardAt = Date.now()
  cap()
  changed()
}

/** Take one off by hand. It comes back with the next list that still has it open. */
export function removeThread(id: string): boolean {
  load()
  const had = threads.delete(id)
  if (had) changed()
  return had
}
