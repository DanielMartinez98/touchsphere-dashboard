// Project threads: the pieces of work in a Claude project (claude.ai), each
// one a conversation that stays open until somebody resolves it. The Claude
// corner lists every one that is NOT resolved, so the wall answers "what is
// still open, and which of them are waiting for me". "Not resolved" is meant
// literally: a thread that finished its work but was never resolved is still
// on the person's list in Claude, so it is on this one too, as `done`.
//
// The same store keeps the claude.ai/code sessions that belong to no project
// (`kind: 'cloud'`): they are the same kind of thing to the person, a
// conversation with Claude that lives in the cloud, and they arrive the same
// way. There "put away" is archived, not resolved.
//
// Nothing here can ask Claude for that list: the threads live in Anthropic's
// cloud and there is no public API for them. It arrives two ways, both pushed
// from a cloud session with the agents token:
//
//   the list   POST /api/agents/threads with what a thread's own `list_threads`
//              tool returned (or, for claude.ai/code, what `list_sessions`
//              returned). A complete list is the truth at that moment: a
//              thread it does not name is resolved or gone.
//   live       a thread whose session runs the reporter hook says which thread
//              it is (the id is in the wake that starts each of its turns), so
//              between two lists its row follows what the session is doing:
//              working, asking with a decision card, finished its turn,
//              resolved.
//
// Kept in agents-threads.json. A thread stays until a list or the thread itself
// says it is resolved, or somebody takes it off by hand: an open thread does not
// expire, because being left open for weeks is exactly what the list is for.
// One taken off by hand stays off until something happens in it again.

import fs from 'fs'
import path from 'path'
import { broadcast } from './routes/system'
import { cleanLine } from './agents-core'

/**
 * `idle` = it finished a turn and nobody has said more; a list of threads never
 * says it. `done` = it finished its work and nobody has resolved it (a cloud
 * session: finished and not archived).
 */
export type ThreadState = 'working' | 'blocked' | 'review_ready' | 'idle' | 'failed' | 'stopped' | 'done'

export interface ProjectThread {
  /** The thread's id in its project (cmsg_…); a cloud session's own id (session_…). */
  id: string
  /** `cloud` = a claude.ai/code session that belongs to no project. Absent = a project thread. */
  kind?: 'cloud'
  /** Its cloud session (cse_…), which is also how its page is addressed. */
  session?: string
  project?: string
  title: string
  state: ThreadState
  /** What it is asking, in its own words (a decision card's question, a cloud session's "needs you" line). */
  want?: string
  /** What it last did, in its own words (a cloud session's summary of its last turn). */
  did?: string
  /** Its cloud session was put away for being idle; the thread itself is still not resolved. */
  archived?: boolean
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
  /** When a complete list of project threads last arrived; absent when none ever has. */
  listAt?: number
  /** The same for the claude.ai/code sessions. */
  cloudAt?: number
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
  working: 'working', blocked: 'blocked', review_ready: 'review_ready', idle: 'idle', failed: 'failed', stopped: 'stopped', done: 'done',
}
/** A claude.ai/code session's `status_bucket`, in a thread's terms. */
const BUCKET: Record<string, ThreadState> = {
  working: 'working', blocked: 'blocked', review_ready: 'review_ready', failed: 'failed', completed: 'done',
}
/** The order they are listed in: what wants the person, most pressing first, then what is working, then what is finished. */
const ORDER: ThreadState[] = ['blocked', 'failed', 'review_ready', 'stopped', 'idle', 'working', 'done']
/** Wants nothing from anybody right now. */
const quiet = (s: ThreadState) => s === 'working' || s === 'done'

interface Saved { threads: ProjectThread[]; resolved: [string, number][]; dismissed?: [string, number][]; listAt?: number; cloudAt?: number; heardAt?: number }

const threads = new Map<string, ProjectThread>()
/** Threads a session said it resolved: its own later events must not bring the row back. */
const resolved = new Map<string, number>()
/** Taken off by hand, with when something had last happened in it: a list brings it back only with later news. */
const dismissed = new Map<string, number>()
let listAt: number | undefined
let cloudAt: number | undefined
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
    for (const r of raw.dismissed ?? []) if (Array.isArray(r) && typeof r[0] === 'string' && typeof r[1] === 'number') dismissed.set(r[0], r[1])
    if (typeof raw.listAt === 'number') listAt = raw.listAt
    if (typeof raw.cloudAt === 'number') cloudAt = raw.cloudAt
    if (typeof raw.heardAt === 'number') heardAt = raw.heardAt
  } catch { /* none yet */ }
}

function save(): void {
  saveTimer = null
  const p = file()
  const tmp = `${p}.tmp-${process.pid}`
  const body: Saved = { threads: [...threads.values()], resolved: [...resolved], dismissed: [...dismissed], listAt, cloudAt, heardAt }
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

const rank = (t: ProjectThread) => ORDER.indexOf(t.state)

export function threadsView(): ThreadsView {
  load()
  return {
    // What wants the person first, then what is working, then what is finished; newest first within each.
    threads: [...threads.values()].sort((a, b) => rank(a) - rank(b) || b.lastAt - a.lastAt),
    listAt, cloudAt, heardAt,
  }
}

/** For the pill: the conversations in the cloud that are not finished, and how many of those are waiting for the person. */
export function threadsBrief(): ThreadsBrief {
  load()
  let open = 0, needYou = 0
  for (const t of threads.values()) {
    if (t.state === 'done') continue
    open++
    if (!quiet(t.state)) needYou++
  }
  return { open, needYou, listAt: listAt ?? cloudAt }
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
  while (dismissed.size > MAX_TOMBSTONES) dismissed.delete(dismissed.keys().next().value as string)
}

/** `open` = kept and not finished; `finished` = kept, finished and never put away. Both of the kind the list was. */
export interface ListResult { ok: true; open: number; finished: number; added: number; removed: number; complete: boolean }

const obj = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : undefined)

/** What one row of a list says, whichever of the two lists it came from. `null` = not a row; `gone` = it is put away. */
interface Row {
  id: string; gone: boolean; state?: ThreadState; title?: string; session?: string; project?: string
  createdAt?: number; lastAt?: number; want?: string; did?: string; archived?: boolean
}

/** A row of `list_threads` ({ thread_id, session_id, title, state, resolved, status, created_at, last_activity_at }). */
function threadRow(o: Record<string, unknown>, now: number): Row | null {
  const id = text(o['id'] ?? o['thread_id'], 90)
  if (!id || !ID.test(id)) return null
  const session = text(o['session'] ?? o['session_id'], 90)
  return {
    id,
    // Only resolving puts a thread away. `done` is finished and still on the person's list.
    gone: o['resolved'] === true || o['state'] === 'resolved',
    state: OPEN[String(o['state'] ?? '')],
    title: titleOf(o['title']),
    session: session && ID.test(session) ? session : undefined,
    project: text(o['project'], 80),
    createdAt: when(o['createdAt'] ?? o['created_at'], now),
    lastAt: when(o['lastAt'] ?? o['last_activity_at'], now),
    archived: o['archived'] === true || o['status'] === 'archived',
  }
}

/**
 * A row of `list_sessions` ({ id, title, session_status, status_bucket,
 * environment_kind, created_at, updated_at, post_turn_summary }). A `bridge`
 * session runs on a computer, whose own list carries it: not a row here.
 */
function cloudRow(o: Record<string, unknown>, now: number): Row | null {
  const id = text(o['id'] ?? o['session_id'], 90)
  if (!id || !ID.test(id)) return null
  if (o['environment_kind'] === 'bridge') return null
  const status = String(o['session_status'] ?? o['status'] ?? '').replace(/^SESSION_STATUS_/i, '').toLowerCase()
  const bucket = String(o['status_bucket'] ?? o['state'] ?? '').replace(/^SESSION_STATUS_BUCKET_/i, '').toLowerCase()
  const sum = obj(o['post_turn_summary'])
  return {
    id,
    gone: status === 'archived' || o['archived'] === true,
    state: BUCKET[bucket] ?? OPEN[bucket] ?? (status === 'running' ? 'working' : undefined),
    title: titleOf(o['title']),
    session: id,
    createdAt: when(o['createdAt'] ?? o['created_at'], now),
    lastAt: when(o['lastAt'] ?? o['updated_at'] ?? o['last_activity_at'], now),
    want: text(o['want'] ?? sum?.['needs_action'], 300),
    did: text(o['did'] ?? sum?.['recent_action'], 300),
  }
}

/**
 * Take a list of conversations in Claude's cloud. Two kinds, told apart by
 * shape (or by `kind: 'cloud'`):
 *
 *   a project's threads, as a thread's `list_threads` tool answers
 *   ({ sessions: [{ thread_id, session_id, title, state, resolved, status,
 *   created_at, last_activity_at }], total }), or the same under `threads`
 *   with `id`. A RESOLVED thread is taken off; a `done` one that nobody
 *   resolved stays, as finished.
 *
 *   the claude.ai/code sessions, as `list_sessions` answers ({ data: [{ id,
 *   title, session_status, status_bucket, environment_kind, updated_at,
 *   post_turn_summary }] }, also when still wrapped in `ccr`). An ARCHIVED one
 *   is taken off.
 *
 * The list is COMPLETE when it says so (`complete: true`) or when its `total`
 * is the number of rows it carries, and then every row of the same kind it
 * does not name goes too (of the same project, when a thread list names one).
 * A row somebody took off by hand comes back only when something has happened
 * in it since. Throws a sentence when the body is not a list at all.
 */
export function putThreadList(body: Record<string, unknown>): ListResult {
  load()
  const now = Date.now()
  const data = Array.isArray(body['data']) ? body['data'] : Array.isArray(obj(body['ccr'])?.['data']) ? obj(body['ccr'])?.['data'] as unknown[] : null
  const rows = Array.isArray(body['threads']) ? body['threads'] : Array.isArray(body['sessions']) ? body['sessions'] : data
  if (!rows) throw new Error('Send { threads: [...] }, what list_threads answered ({ sessions: [...] }) or what list_sessions answered ({ data: [...] }).')
  const cloud = body['kind'] === 'cloud' || (body['kind'] === undefined && rows === data)
  const project = cloud ? undefined : text(body['project'], 80)
  const complete = body['complete'] === true || (body['complete'] !== false && typeof body['total'] === 'number' && body['total'] === rows.length)
  const named = new Set<string>()
  let added = 0, removed = 0
  for (const r of rows.slice(0, 1000)) {
    const o = obj(r)
    const row = o && (cloud ? cloudRow(o, now) : threadRow(o, now))
    if (!row) continue
    const { id } = row
    named.add(id)
    if (row.gone) {
      if (threads.delete(id)) removed++
      dismissed.delete(id)
      continue
    }
    const had = threads.get(id)
    const lastAt = row.lastAt ?? had?.lastAt ?? now
    const off = dismissed.get(id)
    if (off !== undefined) {
      // Taken off by hand: only news brings it back.
      if (lastAt <= off) continue
      dismissed.delete(id)
    }
    // A list is made the moment it is sent, so it knows everything a session
    // said before it. Only a session that reported in the last few seconds
    // (while the list was on its way) may know better.
    const liveIsNewer = had?.from === 'live' && now - had.heardAt < LIVE_RACE_MS
    const t: ProjectThread = {
      ...(had ?? {}),
      id,
      title: row.title ?? had?.title ?? (cloud ? 'Untitled session' : 'Untitled thread'),
      state: liveIsNewer ? had.state : row.state ?? had?.state ?? 'idle',
      session: row.session ?? had?.session,
      project: row.project ?? project ?? had?.project,
      createdAt: row.createdAt ?? had?.createdAt,
      lastAt: liveIsNewer ? had.lastAt : lastAt,
      heardAt: now,
      from: liveIsNewer ? 'live' : 'list',
    }
    if (cloud) t.kind = 'cloud'; else delete t.kind
    if (!liveIsNewer) { if (row.want) t.want = row.want; else delete t.want }
    if (row.did) t.did = row.did; else delete t.did
    if (row.archived) t.archived = true; else delete t.archived
    if (!had) added++
    threads.set(id, t)
    resolved.delete(id)
  }
  if (complete) {
    for (const [id, t] of threads) {
      if (named.has(id)) continue
      if ((t.kind === 'cloud') !== cloud) continue
      if (project && t.project && t.project !== project) continue
      threads.delete(id); removed++
    }
    if (cloud) cloudAt = now; else listAt = now
  }
  heardAt = now
  cap()
  changed()
  let open = 0, finished = 0
  for (const t of threads.values()) if ((t.kind === 'cloud') === cloud) { if (t.state === 'done') finished++; else open++ }
  return { ok: true, open, finished, added, removed, complete }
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
  dismissed.delete(id)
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

/** Take one off by hand. It comes back when something happens in it: a list with later news, or its own session. */
export function removeThread(id: string): boolean {
  load()
  const t = threads.get(id)
  if (!t) return false
  threads.delete(id)
  dismissed.set(id, t.lastAt)
  cap()
  changed()
  return true
}

/**
 * Check every thread's link to a board session (agents.ts, at start). `wrong`
 * = the session is one on a computer: such a session, handed a thread's
 * message, used to be taken for the thread itself, and its row would go on
 * being drawn as that session. `missing` = the session is no longer on the
 * board, so the link leads nowhere.
 */
export function dropSessionLinks(verdict: (sessionKey: string) => 'keep' | 'wrong' | 'missing'): void {
  load()
  let any = false
  for (const t of threads.values()) {
    if (!t.sessionKey) continue
    const v = verdict(t.sessionKey)
    if (v === 'keep') continue
    delete t.sessionKey
    // What that session said about the thread was about itself.
    if (v === 'wrong' && t.from === 'live') { t.from = 'list'; delete t.want }
    any = true
  }
  if (any) changed()
}
