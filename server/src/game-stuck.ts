// "I'm stuck": look at the game on screen and find the place in its guide.
//
// Two halves, and they live on different machines. The game runs on a PC, and
// the only thing of ours on that PC is the agents watcher (scripts/agents/
// agents-watch.cjs), which already asks this server for work every few seconds.
// So a screenshot is asked for the same way a chat is: the next claim's answer
// carries `shot: {id}`, the watcher grabs the screen (the monitor the focused
// window is on), shrinks it to a JPEG and posts it to /api/agents/shots/:id with
// the focused window's title. Nothing is captured unless somebody asked here,
// and a computer whose agents.json says `"screenshots": false` is never asked.
//
// The other half is a local vision model (the "picture reading" job's model,
// the same one that reads pictures for Draw) shown the screenshot and the guide,
// in two short calls rather than one long one: first which chapter, from the
// chapter list, then which step, from that chapter's own steps. A whole guide's
// steps in one prompt is a few hundred lines, and a small model asked to pick a
// line out of that picks one near the top.
//
// It never fails outright when there is a guide: no computer, no screenshot or
// no model answer falls back to the first step not ticked yet, which is what
// read_guide_step would have said, and says that it is a guess.

import crypto from 'crypto'
import { ollamaUrlSettled } from './ai-devices'
import { answeredBy, llmChat, llmTimeoutMs } from './llm-backend'
import { ollamaVisionModel, visionModel } from './image-prompt'
import { screenMachines } from './agents'
import type { Guide, GuideSection } from './guides'

const OLLAMA_API_KEY = process.env['OLLAMA_API_KEY'] ?? ''
/** How long the computers get to send their screen. Their claim comes every 5 s, the capture takes 1-3 s. */
const SHOT_WAIT_MS = Number(process.env['STUCK_SHOT_WAIT_MS'] ?? 20_000)
const MODEL_TIMEOUT_MS = Number(process.env['STUCK_MODEL_TIMEOUT_MS'] ?? 90_000)
const MAX_SHOT_BYTES = 8 * 1024 * 1024

// ── screenshots from the computers ───────────────────────────────────────────

export interface Shot {
  id:          string
  machine:     string
  image:       Buffer
  mime:        string
  /** The focused window's title, and its program. */
  title?:      string
  app?:        string
  /** The focused window covers its whole monitor: games nearly always do. */
  fullscreen?: boolean
  at:          number
}

interface ShotRequest {
  id:       string
  wanted:   Set<string>      // lower-case machine names still to answer
  handed:   Set<string>
  shots:    Shot[]
  errors:   string[]
  done:     () => void
  at:       number
}

const requests = new Map<string, ShotRequest>()
/** The last few screenshots, so the screen can show the one it was read from. */
const kept: Shot[] = []

/** The claim of `machine` asks for work: a screenshot, if one is wanted from it. */
export function shotFor(machine: string): { id: string } | undefined {
  const m = machine.toLowerCase()
  for (const r of requests.values()) {
    if (r.wanted.has(m) && !r.handed.has(m)) { r.handed.add(m); return { id: r.id } }
  }
  return undefined
}

/** A computer answered: a picture, or a sentence saying why not. */
export function receiveShot(id: string, machine: string, body: { image?: Buffer; mime?: string; title?: string; app?: string; fullscreen?: boolean; error?: string }): boolean {
  const r = requests.get(id)
  const m = machine.toLowerCase()
  if (!r || !r.wanted.has(m)) return false
  r.wanted.delete(m)
  if (body.image && body.image.length > 0 && body.image.length <= MAX_SHOT_BYTES) {
    const shot: Shot = {
      id: crypto.randomBytes(8).toString('hex'), machine, image: body.image, mime: body.mime || 'image/jpeg',
      ...(body.title ? { title: body.title.slice(0, 200) } : {}),
      ...(body.app ? { app: body.app.slice(0, 80) } : {}),
      ...(typeof body.fullscreen === 'boolean' ? { fullscreen: body.fullscreen } : {}),
      at: Date.now(),
    }
    r.shots.push(shot)
    console.log(`[stuck] screenshot from ${machine}: ${Math.round(body.image.length / 1024)} KB, "${shot.title ?? ''}"${shot.fullscreen ? ' (full screen)' : ''}`)
  } else {
    r.errors.push(`${machine}: ${body.error || 'sent no picture'}`)
    console.log(`[stuck] no screenshot from ${machine}: ${body.error || 'empty'}`)
  }
  if (r.wanted.size === 0) r.done()
  return true
}

export function keptShot(id: string): Shot | undefined { return kept.find(s => s.id === id) }

function keep(s: Shot): void {
  kept.unshift(s)
  kept.splice(4)
}

/** Ask every computer that can send its screen, and wait for them (or the deadline). */
export async function collectShots(named?: string): Promise<{ shots: Shot[]; errors: string[]; asked: string[] }> {
  let machines = screenMachines()
  if (named) machines = machines.filter(m => m.toLowerCase() === named.toLowerCase())
  if (machines.length === 0) return { shots: [], errors: [], asked: [] }
  const id = crypto.randomBytes(8).toString('hex')
  let done!: () => void
  const finished = new Promise<void>(r => { done = r })
  const req: ShotRequest = { id, wanted: new Set(machines.map(m => m.toLowerCase())), handed: new Set(), shots: [], errors: [], done, at: Date.now() }
  requests.set(id, req)
  const timer = setTimeout(done, SHOT_WAIT_MS)
  try { await finished } finally { clearTimeout(timer); requests.delete(id) }
  for (const m of req.wanted) req.errors.push(`${m}: did not answer in ${Math.round(SHOT_WAIT_MS / 1000)} s`)
  return { shots: req.shots, errors: req.errors, asked: machines }
}

const loose = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]/g, '')

/** Does a window title name this game? "Hollow Knight" in "Hollow Knight", "The Legend of Zelda: Majora's Mask" in "Majora's Mask - Project64". */
export function titleNames(windowTitle: string | undefined, game: string): boolean {
  if (!windowTitle) return false
  const w = loose(windowTitle), g = loose(game)
  if (!w || !g) return false
  if (w.includes(g) || (w.length >= 5 && g.includes(w))) return true
  // The subtitle alone ("Majora's Mask") is how emulators and launchers name a game.
  const sub = game.split(/[:\-–—]/).map(loose).filter(p => p.length >= 5)
  return sub.some(p => w.includes(p))
}

const NOT_GAMES = /^(explorer|chrome|msedge|firefox|claude|code|windowsterminal|powershell|cmd|discord|slack|finder|terminal|iterm2|safari|teams|outlook|spotify|obs64|obs)$/i

/** The screenshot most likely to be the game: its window names the game, then full screen, then not a known non-game program. */
export function pickShot(shots: Shot[], games: string[]): Shot | undefined {
  const score = (s: Shot) =>
    (games.some(g => titleNames(s.title, g)) ? 4 : 0) + (s.fullscreen ? 2 : 0) + (s.app && !NOT_GAMES.test(s.app) ? 1 : 0)
  return [...shots].sort((a, b) => score(b) - score(a) || b.at - a.at)[0]
}

// ── reading the screen ───────────────────────────────────────────────────────

export interface StuckPlace {
  /** The model's sentence on what is on screen. */
  seen?:       string
  sectionId:   string
  stepId:      string
  chapterIndex: number
  stepIndex:   number
  confidence:  'high' | 'medium' | 'low'
  /** Why it is not read from the screen, when it is not (no computer, no answer). */
  guessed?:    string
  /** The model said this is not a game screen (a desktop, a menu of another program). */
  notGame?:    boolean
  shotId?:     string
  machine?:    string
  windowTitle?: string
  model?:      string
}

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

function parseJson(text: string): Record<string, unknown> | null {
  const t = text.replace(/<think>[\s\S]*?<\/think>/gi, '')
  const a = t.indexOf('{'), b = t.lastIndexOf('}')
  if (a < 0 || b <= a) return null
  try { return JSON.parse(t.slice(a, b + 1)) as Record<string, unknown> } catch { return null }
}

async function ask(system: string, user: string, image: Buffer): Promise<{ json: Record<string, unknown> | null; model: string }> {
  let model = visionModel()
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), llmTimeoutMs('vision', MODEL_TIMEOUT_MS))
  try {
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (OLLAMA_API_KEY) headers['authorization'] = `Bearer ${OLLAMA_API_KEY}`
    const res = await llmChat('vision', (await ollamaUrlSettled('image')).replace(/\/$/, ''), {
      method: 'POST', headers, signal: ctrl.signal,
      body: JSON.stringify({
        model, stream: false, think: false, format: 'json', keep_alive: 0,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user, images: [image.toString('base64')] },
        ],
        options: { num_ctx: 16384, temperature: 0, num_predict: 300 },
      }),
    }, ollamaVisionModel())
    const used = answeredBy(res)
    if (used) model = used.model
    if (!res.ok) { console.warn(`[stuck] vision model answered ${res.status}`); return { json: null, model } }
    const body = (await res.json()) as { message?: { content?: string }; response?: string }
    return { json: parseJson(body.message?.content ?? body.response ?? ''), model }
  } catch (err) {
    console.warn(`[stuck] vision model failed: ${err instanceof Error ? err.message : String(err)}`)
    return { json: null, model }
  } finally {
    clearTimeout(timer)
  }
}

const conf = (v: unknown): StuckPlace['confidence'] => (v === 'high' || v === 'medium' || v === 'low' ? v : 'low')
const intOf = (v: unknown): number => { const n = Number(v); return Number.isInteger(n) ? n : NaN }

/** Chapter list for the first call: each with a line of what happens in it. */
function chapterList(guide: Guide): string {
  return guide.sections.map((s, i) => {
    const done = s.steps.filter(x => x.done).length
    const peek = s.steps.slice(0, 3).map(x => cut(x.text, 70)).join(' / ')
    return `${i + 1}. ${s.title} [${s.kind}, ${done}/${s.steps.length} ticked]${s.summary ? ` — ${cut(s.summary, 140)}` : ''}${peek ? ` (starts: ${peek})` : ''}`
  }).join('\n').slice(0, 9000)
}

function stepList(section: GuideSection): string {
  let group = ''
  const lines: string[] = []
  section.steps.forEach((s, i) => {
    if (s.group && s.group !== group) { group = s.group; lines.push(`— ${group} —`) }
    lines.push(`${i + 1}. ${s.done ? '[ticked] ' : ''}${cut(s.text, 150)}${s.note ? ` (${cut(s.note, 90)})` : ''}`)
  })
  return lines.join('\n').slice(0, 10000)
}

/** Where the player is without the screen: the first unticked step (read_guide_step's answer). */
export function firstOpen(guide: Guide): { chapterIndex: number; stepIndex: number } | null {
  for (let c = 0; c < guide.sections.length; c++) {
    const s = guide.sections[c]!.steps.findIndex(x => !x.done)
    if (s >= 0) return { chapterIndex: c, stepIndex: s }
  }
  return null
}

function placeAt(guide: Guide, c: number, s: number, extra: Partial<StuckPlace>): StuckPlace | null {
  const section = guide.sections[c]
  const step = section?.steps[s]
  if (!section || !step) return null
  return { sectionId: section.id, stepId: step.id, chapterIndex: c, stepIndex: s, confidence: 'low', ...extra }
}

/** Read the screenshot against the guide. */
export async function placeFromShot(guide: Guide, shot: Shot): Promise<StuckPlace | null> {
  const base: Partial<StuckPlace> = { shotId: shot.id, machine: shot.machine, ...(shot.title ? { windowTitle: shot.title } : {}) }
  const open = firstOpen(guide)
  const where = open ? `The first chapter with steps not ticked yet is ${open.chapterIndex + 1}.` : 'Every step is ticked.'

  const one = await ask(
    'You help a player who is stuck in a video game find where they are in their guide. You are shown a screenshot ' +
    'of their screen and the guide\'s chapter list. Look at the place, the area name on screen, the map, the boss, ' +
    'the items and the quest text. Answer ONLY JSON: {"game_screen":true|false,"seen":"one short sentence on what is ' +
    'on screen: the area, what the player is doing","chapter":N,"confidence":"high"|"medium"|"low"}. "chapter" is the ' +
    'number of the chapter the player is playing now, from the list. If the screen does not show the game, answer ' +
    '"game_screen":false and chapter 0. If you cannot tell from the picture, pick the most likely chapter given ' +
    'what is ticked and say "low".',
    `Game: ${guide.title}\nWindow title: ${shot.title ?? '(unknown)'}\n${where}\n\nChapters:\n${chapterList(guide)}`,
    shot.image,
  )
  if (!one.json) return null
  const seen = typeof one.json['seen'] === 'string' ? cut(one.json['seen'], 240) : undefined
  if (one.json['game_screen'] === false) {
    const fall = open ? placeAt(guide, open.chapterIndex, open.stepIndex, { ...base, model: one.model, notGame: true, ...(seen ? { seen } : {}), guessed: 'the screen did not show the game' }) : null
    return fall
  }
  let c = intOf(one.json['chapter']) - 1
  if (!(c >= 0 && c < guide.sections.length) || guide.sections[c]!.steps.length === 0) {
    if (!open) return null
    c = open.chapterIndex
  }
  const section = guide.sections[c]!

  const two = await ask(
    'You help a player who is stuck in a video game. You are shown a screenshot of their game and the steps of the ' +
    'guide chapter they are in. Pick the step they are on NOW: the next thing they have to do from what the screen ' +
    'shows. Steps marked [ticked] they already did, but they may have played past steps they never ticked. Answer ' +
    'ONLY JSON: {"step":N,"why":"half a sentence","confidence":"high"|"medium"|"low"}.',
    `Game: ${guide.title}\nChapter: ${section.title}\nOn screen: ${seen ?? '(not described)'}\n\nSteps:\n${stepList(section)}`,
    shot.image,
  )
  let s = two.json ? intOf(two.json['step']) - 1 : NaN
  if (!(s >= 0 && s < section.steps.length)) {
    s = section.steps.findIndex(x => !x.done)
    if (s < 0) s = section.steps.length - 1
  }
  const c1 = conf(one.json['confidence']), c2 = two.json ? conf(two.json['confidence']) : 'low'
  const order = ['low', 'medium', 'high'] as const
  const confidence = order[Math.min(order.indexOf(c1), order.indexOf(c2))]!
  return placeAt(guide, c, s, { ...base, model: two.model || one.model, confidence, ...(seen ? { seen } : {}) })
}

/** The whole answer: ask the computers, read the best screenshot, and fall back to the first open step. */
export async function findPlace(guide: Guide, opts: { machine?: string; shot?: Shot } = {}): Promise<StuckPlace | null> {
  let shot = opts.shot
  let why = ''
  if (!shot) {
    const got = await collectShots(opts.machine)
    shot = pickShot(got.shots, [guide.title])
    if (!shot) why = got.asked.length === 0
      ? 'no computer can send its screen (none connected, or "screenshots": false)'
      : `no screenshot came back (${got.errors.join('; ') || 'no answer'})`
  }
  if (shot) {
    keep(shot)
    const place = await placeFromShot(guide, shot)
    if (place) return place
    why = 'the vision model did not answer'
  }
  const open = firstOpen(guide)
  return open ? placeAt(guide, open.chapterIndex, open.stepIndex, { guessed: why, ...(shot ? { shotId: shot.id, machine: shot.machine } : {}) }) : null
}

/** The window titles on screen right now, for working out which game's guide is meant. */
export async function shotsForChoice(): Promise<Shot[]> {
  return (await collectShots()).shots
}

// ── the last answer, so "next" carries on from the step it found ─────────────

let last: { itemId: string; sectionId: string; stepId: string; at: number } | null = null
const LAST_MS = 60 * 60_000

export function rememberPlace(itemId: string, p: StuckPlace): void {
  last = { itemId, sectionId: p.sectionId, stepId: p.stepId, at: Date.now() }
}

export function lastPlace(itemId: string): { sectionId: string; stepId: string } | null {
  return last && last.itemId === itemId && Date.now() - last.at < LAST_MS ? last : null
}

// ── what the screen and the assistant are told ───────────────────────────────

export interface StuckView extends StuckPlace {
  chapterTitle: string
  chapterCount: number
  stepCount:    number
  stepText:     string
  note?:        string
  subs?:        string[]
  /** Unticked steps before the one found, in the same chapter. */
  earlierOpen:  number
  /** Where the screenshot it was read from is served, while it is kept. */
  shotUrl?:     string
}

export function viewOf(guide: Guide, p: StuckPlace): StuckView {
  const section = guide.sections[p.chapterIndex]!
  const step = section.steps[p.stepIndex]!
  const subs = step.subs?.filter(x => !x.done).map(x => x.text) ?? []
  return {
    ...p,
    chapterTitle: section.title,
    chapterCount: guide.sections.length,
    stepCount: section.steps.length,
    stepText: step.text,
    ...(step.note ? { note: step.note } : {}),
    ...(subs.length ? { subs } : {}),
    earlierOpen: section.steps.slice(0, p.stepIndex).filter(x => !x.done).length,
    ...(p.shotId && keptShot(p.shotId) ? { shotUrl: `/api/guides/stuck/shot/${p.shotId}` } : {}),
  }
}
