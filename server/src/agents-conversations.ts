// Every conversation on a computer, not only the ones open right now.
//
// The board (agents.ts) knows a session while it runs, and for a few hours
// after. The person's own list is longer: every conversation in the Claude
// app's sidebar on that computer, and the ones started in a terminal. "Show
// all my threads from all machines" means that list, so each computer's
// watcher (agents-watch.cjs) reads it, from the app's own records and from
// Claude Code's session files, and posts it here when it changes.
//
// Names and times, nothing else: the title the app shows, the folder, when it
// was last used, and whether Claude ended its last turn asking for something
// (its own one-line "needs you"). The first thing typed comes only from a
// computer that sends prompts, and only to name a conversation the app never
// named.
//
// Kept apart from the board, which goes to every screen once a second: this
// is a few dozen rows per computer that change a few times an hour.
// agents-conversations.json on the volume.

import fs from 'fs'
import path from 'path'
import { broadcast } from './routes/system'
import { cleanLine, cleanTitle, project } from './agents-core'

export interface Conversation {
  /** Claude Code's session id: the id the board knows the same session by while it runs. */
  id: string
  title: string
  /** Where the title is from: the app's sidebar, the first thing typed, or (nothing better) its folder. */
  titleFrom: 'app' | 'prompt' | 'folder'
  cwd?: string
  /** The last part of its folder. */
  project: string
  /** `app` = in the Claude app's sidebar; `terminal` = started some other way. */
  source: 'app' | 'terminal'
  /** Started by a project thread or another device steering this computer (Remote Control), not by the person at it. */
  helper?: boolean
  /** How its last turn ended, when the app says: finished, or waiting for the person. */
  state?: 'done' | 'blocked' | 'review_ready'
  /** What it is waiting for, in Claude's own words. */
  want?: string
  turns?: number
  createdAt?: number
  lastAt: number
}
export interface MachineConversations { machine: string; at: number; rows: Conversation[] }
export interface ConversationsView { machines: MachineConversations[] }

const MAX_ROWS = 120
const MAX_MACHINES = 40
const SAVE_MS = 3000
/** A computer that has not sent its list for this long is not listed any more (the board forgets it at 30 days too). */
const FORGET_MS = 30 * 24 * 3_600_000
const ID = /^[\w-]{6,90}$/
const PLACEHOLDER = /^(?:local session\b|untitled\b|new (?:chat|session|conversation)$)/i
const STATE: Record<string, Conversation['state']> = {
  completed: 'done', done: 'done', blocked: 'blocked', need_input: 'blocked', needs_input: 'blocked', review_ready: 'review_ready',
}

const lists = new Map<string, MachineConversations>()   // lower-cased machine name → its list
let loaded = false
let saveTimer: NodeJS.Timeout | null = null

function file(): string {
  const dir = process.env['CACHE_DIR'] ?? '/tmp/touchsphere-cache'
  try { fs.mkdirSync(dir, { recursive: true }) } catch { /* exists */ }
  return path.join(dir, 'agents-conversations.json')
}

function load(): void {
  if (loaded) return
  loaded = true
  try {
    const raw = JSON.parse(fs.readFileSync(file(), 'utf8')) as { machines?: MachineConversations[] }
    for (const m of raw.machines ?? []) {
      if (m && typeof m.machine === 'string' && typeof m.at === 'number' && Array.isArray(m.rows)) {
        lists.set(m.machine.toLowerCase(), { machine: m.machine, at: m.at, rows: m.rows.filter(r => r && typeof r.id === 'string' && typeof r.title === 'string' && typeof r.lastAt === 'number') })
      }
    }
  } catch { /* none yet */ }
}

function save(): void {
  saveTimer = null
  const p = file()
  const tmp = `${p}.tmp-${process.pid}`
  try { fs.writeFileSync(tmp, JSON.stringify({ machines: [...lists.values()] })); fs.renameSync(tmp, p) }
  catch (err) { try { fs.unlinkSync(tmp) } catch { /* nothing */ } console.error('[agents] conversations write failed:', err) }
}
const dirty = () => { if (!saveTimer) saveTimer = setTimeout(save, SAVE_MS) }

export function flushConversations(): void {
  if (saveTimer) { clearTimeout(saveTimer); save() }
}

/** Set by the routes: is this session a chat this dashboard sent (the Chats list shows those)? */
let isChat: (machine: string, id: string) => boolean = () => false
export function setChatSessionCheck(fn: (machine: string, id: string) => boolean): void { isChat = fn }

const shown = (m: MachineConversations): MachineConversations => ({ ...m, rows: m.rows.filter(r => !isChat(m.machine, r.id)) })

export function conversationsView(): ConversationsView {
  load()
  const now = Date.now()
  for (const [k, m] of lists) if (now - m.at > FORGET_MS) { lists.delete(k); dirty() }
  return { machines: [...lists.values()].map(shown).sort((a, b) => a.machine.localeCompare(b.machine)) }
}

const text = (v: unknown, max: number): string | undefined => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined)
function when(v: unknown, now: number): number | undefined {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) : NaN
  return Number.isFinite(n) && n > 0 ? Math.min(n, now) : undefined
}

function rowOf(o: Record<string, unknown>, now: number): Conversation | null {
  const id = text(o['id'], 90)
  const lastAt = when(o['lastAt'], now)
  if (!id || !ID.test(id) || !lastAt) return null
  const cwd = text(o['cwd'], 300)
  const folder = cwd ? project(cwd) : ''
  const given = text(o['title'], 300)
  const named = given && !PLACEHOLDER.test(given) ? cleanLine(given, 120, 1, false) : undefined
  // The first thing typed, when its computer sends prompts: the same few words the board would call it by.
  const first = named ? undefined : cleanTitle(text(o['first'], 2000) ?? '')
  const row: Conversation = {
    id,
    title: named ?? first ?? (folder || 'Untitled'),
    titleFrom: named ? 'app' : first ? 'prompt' : 'folder',
    project: folder,
    source: o['app'] === true || o['source'] === 'app' ? 'app' : 'terminal',
    lastAt,
  }
  if (cwd) row.cwd = cwd
  if (o['helper'] === true) row.helper = true
  const state = STATE[String(o['status'] ?? o['state'] ?? '').toLowerCase()]
  if (state) row.state = state
  const want = state === 'blocked' ? cleanLine(text(o['want'], 600) ?? '', 200) : undefined
  if (want) row.want = want
  if (typeof o['turns'] === 'number' && o['turns'] >= 0) row.turns = Math.min(Math.floor(o['turns']), 100_000)
  const createdAt = when(o['createdAt'], now)
  if (createdAt) row.createdAt = createdAt
  return row
}

/**
 * A computer's whole list of conversations, newest first. It replaces the
 * list that computer sent before: a conversation it no longer names was
 * deleted or archived there. Throws a sentence when the body is not a list.
 */
export function putConversations(machine: string, body: Record<string, unknown>): { ok: true; kept: number } {
  load()
  if (!machine) throw new Error('Say which computer this is ("machine").')
  if (!Array.isArray(body['rows'])) throw new Error('Send { machine, rows: [...] }.')
  const now = Date.now()
  const seen = new Set<string>()
  const rows: Conversation[] = []
  for (const r of body['rows'].slice(0, 500)) {
    if (!r || typeof r !== 'object' || Array.isArray(r)) continue
    const row = rowOf(r as Record<string, unknown>, now)
    if (!row || seen.has(row.id)) continue
    seen.add(row.id)
    rows.push(row)
  }
  rows.sort((a, b) => b.lastAt - a.lastAt)
  if (rows.length > MAX_ROWS) rows.length = MAX_ROWS
  const key = machine.toLowerCase()
  const had = lists.get(key)
  const next: MachineConversations = { machine, at: now, rows }
  if (!had && lists.size >= MAX_MACHINES) {
    const oldest = [...lists.entries()].sort((a, b) => a[1].at - b[1].at)[0]
    if (oldest) lists.delete(oldest[0])
  }
  lists.set(key, next)
  dirty()
  // The same list again (a computer repeats itself now and then) is not news for a screen.
  if (!had || had.machine !== machine || JSON.stringify(had.rows) !== JSON.stringify(rows)) broadcast('agents-conversations', shown(next))
  return { ok: true, kept: rows.length }
}

/** A computer was forgotten (or its list should go). */
export function forgetConversations(machine: string): boolean {
  load()
  const had = lists.delete(machine.toLowerCase())
  if (had) { dirty(); broadcast('agents-conversations', { machine, at: Date.now(), rows: [], gone: true }) }
  return had
}
