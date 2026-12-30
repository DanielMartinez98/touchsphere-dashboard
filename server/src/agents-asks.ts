// Answering Claude from the dashboard: the questions and permission requests
// that Claude Code on one of the user's computers is waiting on, and the
// answers given here (a tap in the Claude corner, or a spoken choice).
//
// How an answer reaches Claude: agents-report.cjs also runs as a SYNCHRONOUS
// hook ("answer" mode) on PreToolUse(AskUserQuestion) and PermissionRequest.
// It posts the question here, then asks again and again (long polls) whether an
// answer came, for as long as this server says to wait. Claude Code's own hook
// contract does the rest: a PreToolUse hook that returns "allow" with
// `updatedInput.answers` answers an AskUserQuestion, and a PermissionRequest
// hook that returns `decision.behavior` allows or denies the call
// (code.claude.com/docs/en/hooks). When nobody answers in time the hook prints
// nothing and the computer shows its own prompt, so nothing can be answered
// that the person did not choose.
//
// Project threads in Claude's cloud cannot be answered from here: a thread's
// decision card takes only the person's own tap or message in Claude, and no
// API lets anything else post one. This file is for computers only.
//
// Kept in memory only: a question lives for at most a few minutes, and the hook
// that waits for it is gone after a restart anyway.

import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { broadcast } from './routes/system'

export type AskKind = 'question' | 'permission' | 'plan'
export interface AskOption { label: string; description?: string }
export interface AskQuestion { question: string; header?: string; options: AskOption[]; multiSelect?: boolean }

export interface ClaudeAsk {
  id: string
  machine: string
  sessionId: string
  /** The session's folder, base name only: "touchsphere-dashboard". */
  project?: string
  kind: AskKind
  /** For a permission: the tool and Claude's own few words for the call. */
  tool?: string
  label?: string
  questions: AskQuestion[]
  createdAt: number
  /** The hook gives up then and the computer shows its own prompt. */
  expiresAt: number
  state: 'waiting' | 'answered' | 'gone'
  answer?: AskAnswer
  /** How it ended when it was not answered here. */
  goneWhy?: string
}

export interface AskAnswer {
  /** question text → chosen label(s), or free text. AskUserQuestion's own shape. */
  answers?: Record<string, string>
  /** For a permission or a plan. */
  allow?: boolean
  by: 'tap' | 'voice'
  at: number
}

export interface AskSettings {
  /** Off: the hook is told not to wait, and the computers ask as they always did. */
  on: boolean
  /** How long a computer waits for an answer from here before it shows its own prompt. */
  waitSec: number
  /** Miku reads a new question out on the kiosk. */
  speak: boolean
  /** Permission requests too, not only Claude's questions. */
  permissions: boolean
}

export const DEFAULT_ASK_SETTINGS: AskSettings = { on: true, waitSec: 45, speak: true, permissions: true }
const MAX_WAIT_SEC = 300
const MAX_ASKS = 40
/** An answered or gone one is kept this long so the screens can show how it ended. */
const KEEP_DONE_MS = 2 * 60_000

function cacheDir(): string {
  const dir = process.env['CACHE_DIR'] ?? '/tmp/touchsphere-cache'
  try { fs.mkdirSync(dir, { recursive: true }) } catch { /* exists */ }
  return dir
}
const settingsFile = () => path.join(cacheDir(), 'agents-asks.json')

export function cleanAskSettings(raw: Partial<AskSettings> | null | undefined, d: AskSettings = DEFAULT_ASK_SETTINGS): AskSettings {
  const r = raw ?? {}
  const n = Number(r.waitSec)
  return {
    on: typeof r.on === 'boolean' ? r.on : d.on,
    waitSec: Number.isFinite(n) ? Math.max(10, Math.min(MAX_WAIT_SEC, Math.round(n))) : d.waitSec,
    speak: typeof r.speak === 'boolean' ? r.speak : d.speak,
    permissions: typeof r.permissions === 'boolean' ? r.permissions : d.permissions,
  }
}

export function readAskSettings(): AskSettings {
  try { return cleanAskSettings(JSON.parse(fs.readFileSync(settingsFile(), 'utf8'))) } catch { return { ...DEFAULT_ASK_SETTINGS } }
}

export function writeAskSettings(patch: Partial<AskSettings>): AskSettings {
  const next = cleanAskSettings({ ...readAskSettings(), ...patch })
  const tmp = `${settingsFile()}.tmp-${process.pid}`
  try { fs.writeFileSync(tmp, JSON.stringify(next, null, 2)); fs.renameSync(tmp, settingsFile()) } catch (err) { console.error('[asks] settings write failed:', err) }
  pushView()
  return next
}

// ── the store ───────────────────────────────────────────────────────────────

const asks = new Map<string, ClaudeAsk>()
const waiters = new Map<string, Set<() => void>>()
let onNew: ((a: ClaudeAsk) => void) | null = null
let onEnd: ((a: ClaudeAsk) => void) | null = null
/** nudges.ts reads a new question out; registered rather than imported to keep the two apart. */
export function onAskEvents(hooks: { added: (a: ClaudeAsk) => void; ended: (a: ClaudeAsk) => void }): void { onNew = hooks.added; onEnd = hooks.ended }

const str = (v: unknown, max: number): string | undefined => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined)

function wake(id: string): void {
  const set = waiters.get(id)
  if (!set) return
  waiters.delete(id)
  for (const f of set) f()
}

function prune(now = Date.now()): void {
  for (const a of asks.values()) {
    if (a.state === 'waiting' && now > a.expiresAt + 5000) endAsk(a, 'gone', 'nobody answered in time, so the computer asked on its own screen')
    if (a.state !== 'waiting' && now - Math.max(a.expiresAt, a.answer?.at ?? 0) > KEEP_DONE_MS) asks.delete(a.id)
  }
  if (asks.size > MAX_ASKS) {
    const old = [...asks.values()].sort((x, y) => x.createdAt - y.createdAt).slice(0, asks.size - MAX_ASKS)
    for (const a of old) { if (a.state === 'waiting') endAsk(a, 'gone', 'too many questions at once'); asks.delete(a.id) }
  }
}

function endAsk(a: ClaudeAsk, state: 'answered' | 'gone', why?: string): void {
  a.state = state
  if (why) a.goneWhy = why
  wake(a.id)
  onEnd?.(a)
  pushView()
}

/** The questions the hook sends, cleaned: at most four, each with at most eight options. */
export function cleanQuestions(raw: unknown): AskQuestion[] {
  if (!Array.isArray(raw)) return []
  const out: AskQuestion[] = []
  for (const q of raw.slice(0, 4)) {
    if (!q || typeof q !== 'object') continue
    const r = q as Record<string, unknown>
    const question = str(r['question'], 400)
    if (!question) continue
    const options = (Array.isArray(r['options']) ? r['options'] : []).slice(0, 8)
      .map(o => (o && typeof o === 'object' ? { label: str((o as Record<string, unknown>)['label'], 120), description: str((o as Record<string, unknown>)['description'], 240) } : { label: str(o, 120) }))
      .filter((o): o is AskOption => !!o.label)
      .map(o => (o.description ? o : { label: o.label }))
    out.push({ question, header: str(r['header'], 40), options, multiSelect: r['multiSelect'] === true || undefined })
  }
  return out
}

export interface NewAsk { machine: string; sessionId: string; cwd?: string; kind: AskKind; tool?: string; label?: string; questions?: unknown }

/** The hook asks. Returns the record and how long the hook should wait (0 = do not). */
export function addAsk(n: NewAsk): { ask: ClaudeAsk | null; waitMs: number; why?: string } {
  prune()
  const s = readAskSettings()
  if (!s.on) return { ask: null, waitMs: 0, why: 'answering from the dashboard is off' }
  if (n.kind === 'permission' && !s.permissions) return { ask: null, waitMs: 0, why: 'permission requests are answered on the computer' }
  const questions = n.kind === 'question' ? cleanQuestions(n.questions) : []
  if (n.kind === 'question' && questions.length === 0) return { ask: null, waitMs: 0, why: 'no question to ask' }
  // The same session asking again (a retry of the hook) replaces its earlier one.
  for (const a of asks.values()) if (a.state === 'waiting' && a.machine === n.machine && a.sessionId === n.sessionId) endAsk(a, 'gone', 'asked again')
  const now = Date.now()
  const waitMs = s.waitSec * 1000
  const a: ClaudeAsk = {
    id: crypto.randomBytes(8).toString('hex'),
    machine: n.machine, sessionId: n.sessionId,
    project: n.cwd ? n.cwd.split(/[\\/]/).filter(Boolean).pop()?.slice(0, 80) : undefined,
    kind: n.kind, tool: str(n.tool, 80), label: str(n.label, 200), questions,
    createdAt: now, expiresAt: now + waitMs, state: 'waiting',
  }
  asks.set(a.id, a)
  console.log(`[asks] ${a.machine} asks (${a.kind}): ${askSummary(a).slice(0, 140)}`)
  onNew?.(a)
  pushView()
  return { ask: a, waitMs }
}

/** The hook waits for the answer: resolves when one comes, when it is gone, or after maxMs. */
export function waitForAnswer(id: string, maxMs: number): Promise<ClaudeAsk | null> {
  const a = asks.get(id)
  if (!a || a.state !== 'waiting') return Promise.resolve(a ?? null)
  return new Promise(resolve => {
    let done = false
    const finish = () => { if (done) return; done = true; clearTimeout(t); waiters.get(id)?.delete(finish); resolve(asks.get(id) ?? null) }
    const t = setTimeout(finish, Math.max(0, Math.min(maxMs, a.expiresAt - Date.now() + 2000)))
    if (!waiters.has(id)) waiters.set(id, new Set())
    waiters.get(id)!.add(finish)
  })
}

/** The hook gave up (its own deadline, or the person answered on the computer). */
export function closeAsk(id: string, why: string): boolean {
  const a = asks.get(id)
  if (!a || a.state !== 'waiting') return false
  endAsk(a, 'gone', why)
  return true
}

/** Anything a session was waiting on ends when the session moves on: it was answered on the computer. */
export function sessionMovedOn(machine: string, sessionId: string): void {
  for (const a of asks.values()) {
    if (a.state === 'waiting' && a.machine === machine && a.sessionId === sessionId && Date.now() - a.createdAt > 1500) {
      endAsk(a, 'gone', 'answered on the computer')
    }
  }
}

export class AskError extends Error {}

const norm = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim()
const ORDINALS: Record<string, number> = {
  first: 1, one: 1, '1': 1, '1st': 1, second: 2, two: 2, '2': 2, '2nd': 2, third: 3, three: 3, '3': 3, '3rd': 3,
  fourth: 4, four: 4, '4': 4, '4th': 4, fifth: 5, five: 5, '5': 5, '5th': 5, sixth: 6, six: 6, '6': 6, last: -1,
}
const YES = /^(yes|yeah|yep|sure|ok|okay|allow|approve|approved|go|go ahead|do it|accept|fine|let it|let him|let her)\b/
const NO = /^(no|nope|nah|deny|don t|do not|stop|reject|refuse|decline|cancel|block)\b/

/**
 * What a spoken or tapped choice means for one question: an option's label,
 * a number ("the first one", "2"), or, when nothing matches, the words
 * themselves as an "Other" answer, which AskUserQuestion takes as free text.
 */
export function resolveChoice(q: AskQuestion, said: string): { label: string; matched: boolean } {
  const s = norm(said).replace(/^(the |go with |pick |choose |option |number |i want |let s go with |use )+/, '').replace(/( one| option| please)+$/, '').trim()
  if (!s) throw new AskError('No choice was given.')
  const labels = q.options.map(o => o.label)
  const exact = labels.find(l => norm(l) === s)
  if (exact) return { label: exact, matched: true }
  const n = ORDINALS[s] ?? (/^\d+$/.test(s) ? Number(s) : undefined)
  if (n !== undefined && labels.length) {
    const i = n === -1 ? labels.length - 1 : n - 1
    if (i >= 0 && i < labels.length) return { label: labels[i]!, matched: true }
  }
  const part = labels.filter(l => norm(l).includes(s) || s.includes(norm(l)))
  if (part.length === 1) return { label: part[0]!, matched: true }
  // Most shared words, when one option clearly wins.
  const words = new Set(s.split(' ').filter(w => w.length > 2))
  const scored = labels.map(l => ({ l, n: norm(l).split(' ').filter(w => words.has(w)).length })).sort((a, b) => b.n - a.n)
  if (scored[0] && scored[0].n > 0 && (!scored[1] || scored[0].n > scored[1].n)) return { label: scored[0].l, matched: true }
  return { label: said.trim().slice(0, 400), matched: false }
}

/** Yes or no from words, for a permission or a plan; null when it is neither. */
export function yesNo(said: string): boolean | null {
  const s = norm(said)
  if (NO.test(s)) return false
  if (YES.test(s)) return true
  return null
}

/**
 * Answer one: `choices` in the order of its questions (a tap sends labels; a
 * voice sends what was said), or `allow` for a permission or a plan.
 */
export function answerAsk(id: string, input: { choices?: string[]; allow?: boolean; by: 'tap' | 'voice' }): ClaudeAsk {
  prune()
  const a = asks.get(id)
  if (!a) throw new AskError('That question is no longer waiting.')
  if (a.state !== 'waiting') throw new AskError(a.state === 'answered' ? 'That question was already answered.' : `That question is gone: ${a.goneWhy ?? 'it ended'}.`)
  if (a.kind === 'question') {
    const choices = (input.choices ?? []).map(c => String(c ?? ''))
    if (choices.length < a.questions.length || choices.some(c => !c.trim())) {
      throw new AskError(a.questions.length > 1 ? `It asks ${a.questions.length} things; give an answer for each.` : 'No choice was given.')
    }
    const answers: Record<string, string> = {}
    a.questions.forEach((q, i) => {
      // A multi-select answer is labels joined with commas, the tool's own shape.
      const parts = q.multiSelect ? choices[i]!.split(/\s*(?:,|\band\b)\s*/).filter(Boolean) : [choices[i]!]
      answers[q.question] = parts.map(p => resolveChoice(q, p).label).join(', ')
    })
    a.answer = { answers, by: input.by, at: Date.now() }
  } else {
    if (typeof input.allow !== 'boolean') throw new AskError('Say yes or no.')
    a.answer = { allow: input.allow, by: input.by, at: Date.now() }
  }
  console.log(`[asks] answered by ${input.by}: ${a.machine} ${a.kind} → ${a.answer.answers ? JSON.stringify(a.answer.answers).slice(0, 140) : a.answer.allow ? 'allow' : 'deny'}`)
  endAsk(a, 'answered')
  return a
}

export function getAsk(id: string): ClaudeAsk | null { return asks.get(id) ?? null }

export function waitingAsks(): ClaudeAsk[] {
  prune()
  return [...asks.values()].filter(a => a.state === 'waiting').sort((x, y) => x.createdAt - y.createdAt)
}

export function asksView() {
  prune()
  return {
    settings: readAskSettings(),
    asks: [...asks.values()].sort((x, y) => y.createdAt - x.createdAt),
  }
}

let pushTimer: NodeJS.Timeout | null = null
function pushView(): void {
  if (pushTimer) return
  pushTimer = setTimeout(() => { pushTimer = null; broadcast('agents-asks', asksView()) }, 150)
  pushTimer.unref?.()
}
setInterval(() => { const before = asks.size; const w = waitingAsks().length; prune(); if (asks.size !== before || waitingAsks().length !== w) pushView() }, 5000).unref()

// ── words ───────────────────────────────────────────────────────────────────

/** One line of what is being asked, for the log and the board. */
export function askSummary(a: ClaudeAsk): string {
  if (a.kind === 'question') return a.questions.map(q => q.question).join(' / ')
  if (a.kind === 'plan') return 'approve its plan'
  return `use ${a.tool ?? 'a tool'}${a.label ? `: ${a.label}` : ''}`
}

/** What Miku says: the question and its options, then what to say back. */
export function askSpeech(a: ClaudeAsk): string {
  const where = a.project ? `Claude on ${a.machine}, working on ${a.project},` : `Claude on ${a.machine}`
  if (a.kind === 'permission') {
    return `${where} wants to ${a.tool === 'Bash' || a.tool === 'PowerShell' ? 'run a command' : `use ${a.tool ?? 'a tool'}`}${a.label ? `: ${a.label}` : ''}. Should I let it?`
  }
  if (a.kind === 'plan') return `${where} has a plan ready and wants your go-ahead. Should it go ahead?`
  const parts = a.questions.map((q, i) => {
    // Numbered, one sentence each: "the second one" has to mean something when it is heard, not read.
    const opts = q.options.length > 1 ? q.options.map((o, j) => `Option ${j + 1}, ${o.label}.`).join(' ') : q.options[0] ? `${q.options[0].label}?` : ''
    const lead = a.questions.length > 1 ? `Question ${i + 1}: ` : ''
    return `${lead}${q.question}${opts ? ` ${opts}` : ''}${q.multiSelect ? ' You can pick more than one.' : ''}`
  })
  return `${where} asks. ${parts.join(' ')} Which one?`
}

/** The system prompt's line: what is waiting, so "the first one" goes to answer_claude. */
export function asksForPrompt(): string {
  const w = waitingAsks()
  if (w.length === 0) return ''
  const lines = w.slice(0, 4).map(a => {
    const what = a.kind === 'question'
      ? a.questions.map(q => `"${q.question}" options: ${q.options.map((o, i) => `${i + 1}) ${o.label}`).join('; ') || 'free answer'}`).join(' | ')
      : a.kind === 'plan' ? 'approve its plan (yes/no)' : `permission to ${askSummary(a)} (yes/no)`
    return `- id ${a.id} on ${a.machine}${a.project ? ` (${a.project})` : ''}: ${what}`
  })
  return ' CLAUDE IS WAITING for an answer on the user\'s computer. When the user picks an option ("the first one", "go with React", ' +
    '"yes, allow it"), call answer_claude with that id and their choice in their own words; never pick for them, and if their ' +
    `answer is unclear, ask again. Waiting now:\n${lines.join('\n')}\n`
}

/**
 * The reply to a question Miku just read out, answered without the language
 * model when the words are plain: "the second one", "React", "yes, allow it".
 * A small local model asked to call a tool for "the first one" sometimes just
 * says "Got it!", and here a missed call means Claude waits for nothing. Only
 * for the first reply to the line she said, and only when it is unambiguous;
 * anything else goes to the model, which has answer_claude.
 */
export function directAnswer(history: { role: string; content: string }[]): string | null {
  if (history.length !== 2 || history[0]?.role !== 'assistant' || history[1]?.role !== 'user') return null
  const said = history[0].content.replace(/\s+/g, ' ').trim()
  const a = waitingAsks().find(w => askSpeech(w).replace(/\s+/g, ' ').trim() === said)
  if (!a) return null
  const reply = history[1].content.trim()
  try {
    if (a.kind === 'question') {
      if (a.questions.length !== 1 || a.questions[0]!.multiSelect) return null
      const r = resolveChoice(a.questions[0]!, reply)
      if (!r.matched) return null
      answerAsk(a.id, { choices: [r.label], by: 'voice' })
      return `Okay, I told Claude: ${r.label}.`
    }
    const yn = yesNo(reply)
    if (yn === null) return null
    answerAsk(a.id, { allow: yn, by: 'voice' })
    return yn ? `Okay, I let it go ahead.` : `Okay, I told it no.`
  } catch { return null }
}
