// Model comparisons: one request, every chosen style, the same seeds, a board.
//
// What this automates is the test that used to be done by hand on the GPU box:
// one prompt (or a few), each drawing style asked for the same picture with the
// same seed, and the results laid out as a labelled sheet — a letter and a name
// per picture — so the person can look and pick winners themselves. A board is
// a small state machine over the ordinary render queue, the same shape as an
// edit plan (image-plan.ts): every cell is a startImage() job, so nothing about
// rendering is duplicated and each picture is drawn exactly as the Draw panel
// would draw it with that style selected (its own saved settings, its own
// prompt rewrite when Improve is on).
//
// Four choices are deliberate:
//
//  - Cells are drawn MODEL BY MODEL, not prompt by prompt. Switching styles
//    costs 20–40 s of checkpoint load before a step is drawn; drawing every
//    picture of one style before moving on pays that once per style rather
//    than once per picture.
//  - At most TWO of a board's renders wait in the queue at a time. A 40-picture
//    board would otherwise fill the queue's eight slots and lock everyone out
//    of the Draw button for an hour; this leaves room for an ordinary picture
//    to slip in between.
//  - Each row has ONE seed shared by every style. Different seeds per model
//    would make the comparison partly a comparison of luck.
//  - The board is kept on the volume. It is the record of a decision, and a
//    restart mid-run pauses it rather than losing it; Resume draws what is left.

import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import {
  forgetImage, getJob, listImages, listWorkflowStyles, missingFiles, queueSpace, startImage, styleAnimates, styleLabel, styleTextVideo,
  styleNeeds, cancelJob, type ImageJob,
} from './image'
import { usableDrawStyles } from './image-plan'
import { loadSamples } from './image-timing'
import { broadcast } from './routes/system'

export type CellStatus = 'pending' | 'queued' | 'running' | 'ready' | 'failed' | 'cancelled'
export type CompareStatus = 'running' | 'paused' | 'done' | 'cancelled'

export interface CompareStyle {
  id: string
  label: string
  /** A, B, C… in column order. Shuffled against the style list when the board is blind. */
  letter: string
}

export interface CompareRow {
  /** Which prompt (index into `prompts`). */
  prompt: number
  seed: number
}

export interface CompareCell {
  id: string
  row: number
  style: string
  status: CellStatus
  jobId?: string
  imageId?: string
  /** A clip's video file (beside the poster `imageId`), on a video board. */
  video?: string
  /** The prompt as drawn — the improver's rewrite when it ran. */
  drawn?: string
  error?: string
  /** How long the render took, queue wait excluded. */
  ms?: number
}

export interface Comparison {
  id: string
  /**
   * 'video' compares animators: every cell animates the same picture (`source`)
   * with the same motion, length and seed. Absent on every board made before
   * videos could be compared, which were all pictures.
   */
  kind?: BoardKind
  /** A video board's first frame: a gallery id. */
  source?: string
  /** A video board's clip length. */
  seconds?: number
  name: string
  createdAt: number
  updatedAt: number
  prompts: string[]
  rows: CompareRow[]
  styles: CompareStyle[]
  cells: CompareCell[]
  orientation: 'portrait' | 'landscape' | 'square'
  width: number
  height: number
  improve: boolean
  promptOption?: string
  /** Names hidden behind the letters until revealed. */
  blind: boolean
  revealed: boolean
  /** The winner of each row, by style id. */
  picks: Record<string, string>
  status: CompareStatus
  /** Rough length of the whole board when it was asked for, for the panel's "about 12 min". */
  estimateMs: number
}

const MAX_BOARDS = 30
const MAX_CELLS = 64
/** A clip takes minutes, not seconds: 16 is already over an hour of the GPU. */
const MAX_CLIPS = 16

/**
 * 'picture' draws, 'video' animates one picture, 'text-video' makes clips from
 * words alone (every model gets the same prompt, length, shape and seed).
 */
export type BoardKind = 'picture' | 'video' | 'text-video'
/** A board of clips, from a picture or from words. */
export const isClipBoard = (b: { kind?: BoardKind }): boolean => b.kind === 'video' || b.kind === 'text-video'
/** A clip's length when the board does not say. */
const VIDEO_SECONDS = 5
/** What a clip takes before there is any history for its animator: H3's ~5 min for 5 s. */
const CLIP_MS = 300_000
const MAX_PROMPTS = 6
const MAX_SEEDS = 4
/** How many of a board's renders may wait in the queue at once. */
const IN_QUEUE = 2
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'

const boards = new Map<string, Comparison>()
const running = new Set<string>()

function storePath(): string {
  return path.join(process.env['CACHE_DIR'] ?? '/tmp/touchsphere-cache', 'image-compare.json')
}

function save(): void {
  const p = storePath()
  const tmp = `${p}.tmp-${process.pid}`
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true })
    const list = [...boards.values()].sort((a, b) => b.createdAt - a.createdAt).slice(0, MAX_BOARDS)
    fs.writeFileSync(tmp, JSON.stringify(list, null, 2), 'utf8')
    fs.renameSync(tmp, p)
  } catch (err) {
    try { fs.unlinkSync(tmp) } catch { /* nothing to clean up */ }
    console.error('[compare] failed to save boards:', err)
  }
}

function push(b: Comparison): void {
  b.updatedAt = Date.now()
  save()
  broadcast('image-compare', b)
}

/**
 * Read the boards back at boot. A board that was drawing when the server went
 * down is paused, and a cell whose job no longer exists goes back to pending,
 * so Resume draws exactly what is missing.
 */
export function loadBoards(): void {
  try {
    const parsed = JSON.parse(fs.readFileSync(storePath(), 'utf8')) as unknown
    if (!Array.isArray(parsed)) return
    for (const raw of parsed as Comparison[]) {
      if (!raw || typeof raw.id !== 'string' || !Array.isArray(raw.cells) || !Array.isArray(raw.styles)) continue
      for (const c of raw.cells) {
        if (c.status === 'queued' || c.status === 'running') { c.status = 'pending'; delete c.jobId }
      }
      if (raw.status === 'running') raw.status = 'paused'
      boards.set(raw.id, raw)
    }
  } catch { /* no boards yet */ }
}

export function listBoards(): Comparison[] {
  return [...boards.values()].sort((a, b) => b.createdAt - a.createdAt)
}

export function getBoard(id: string): Comparison | undefined { return boards.get(id) }

function shuffle<T>(xs: T[]): T[] {
  const out = [...xs]
  for (let i = out.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1)
    ;[out[i], out[j]] = [out[j]!, out[i]!]
  }
  return out
}

/** A typical render time for a style, from the timing history. */
function typicalMs(style: string): number {
  const all = loadSamples()
  const med = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)] ?? 0 }
  const own = all.filter(s => s.style === style).map(s => s.ms)
  if (own.length) return med(own)
  // A clip is minutes where a picture is seconds, so a new animator borrows
  // the other animators' times, never the painters'.
  if (styleAnimates(style)) {
    const clips = all.filter(s => styleAnimates(s.style)).map(s => s.ms)
    return clips.length ? med(clips) : CLIP_MS
  }
  if (all.length) return med(all.map(s => s.ms))
  return 45_000
}

export interface CompareRequest {
  kind?: BoardKind
  /** For a video board: the picture every animator starts from. */
  source?: string
  seconds?: number
  prompts: string[]
  styles: string[]
  seeds: number
  orientation?: 'portrait' | 'landscape' | 'square'
  width?: number
  height?: number
  improve?: boolean
  promptOption?: string
  blind?: boolean
  name?: string
}

/**
 * How long a board would take. Exported so the panel can say "about 9 min"
 * before anything is queued: a test of eight models is a real commitment of
 * the GPU and should be priced before it is bought.
 */
export function estimateBoard(styles: string[], pictures: number, improve: boolean): number {
  // A model switch is paid once per style, and the improver runs once a picture.
  const LOAD = 25_000
  const IMPROVE = 15_000
  return styles.reduce((t, st) => t + LOAD + pictures * (typicalMs(st) + (improve ? IMPROVE : 0)), 0)
}

/** The animating styles whose files are all on the GPU box. */
export async function usableAnimateStyles(): Promise<{ id: string; label: string }[]> {
  const animators = listWorkflowStyles().filter(w => styleAnimates(w.id))
  const allNeeds = [...new Set(animators.flatMap(w => styleNeeds(w.id)))]
  const absent = new Set(await missingFiles(allNeeds).catch(() => allNeeds))
  return animators.filter(w => styleNeeds(w.id).every(n => !absent.has(n)))
}

/** The styles a board of this kind may hold, by id. */
async function usableFor(kind: BoardKind): Promise<Map<string, { id: string; label: string }>> {
  const list = kind === 'video' ? await usableAnimateStyles()
    : kind === 'text-video' ? (await usableAnimateStyles()).filter(s => styleTextVideo(s.id))
    : await usableDrawStyles()
  return new Map(list.map(s => [s.id, s]))
}

export async function createBoard(req: CompareRequest): Promise<Comparison> {
  const kind: BoardKind = req.kind === 'video' || req.kind === 'text-video' ? req.kind : 'picture'
  const video = kind === 'video'
  const fromWords = kind === 'text-video'
  const clips = video || fromWords
  const prompts = req.prompts.map(p => p.trim()).filter(Boolean).slice(0, MAX_PROMPTS)
  // A clip's motion may be left empty, as in the Animate sheet: the animator
  // then gets the same gentle default every time.
  if (prompts.length === 0) {
    if (video) prompts.push('gentle natural motion')
    else throw new Error(fromWords ? 'say what the video should show' : 'write at least one prompt')
  }
  const seeds = Math.max(1, Math.min(MAX_SEEDS, Math.round(req.seeds || 1)))
  let source: { id: string; width: number; height: number } | undefined
  if (video) {
    const img = listImages().find(e => e.id === req.source)
    if (!img) throw new Error('pick the picture to animate first')
    if (img.video) throw new Error('that is a clip; pick a picture to start from')
    source = { id: img.id, width: img.width, height: img.height }
  }
  // Only styles that can run right now. A model whose files are missing would
  // fail every one of its cells, and an editor has nothing to edit.
  const byId = await usableFor(kind)
  const chosen = [...new Set(req.styles)].filter(id => byId.has(id))
  if (chosen.length < 2) {
    throw new Error(video ? 'pick at least two animators to compare'
      : fromWords ? 'pick at least two video models that work from words'
      : 'pick at least two drawing styles to compare')
  }
  if (chosen.length > LETTERS.length) throw new Error(`at most ${LETTERS.length} styles at once`)
  const total = prompts.length * seeds * chosen.length
  const cap = clips ? MAX_CLIPS : MAX_CELLS
  if (total > cap) {
    throw new Error(clips
      ? `that is ${total} clips; a video board holds ${cap}, which is already over an hour of the GPU`
      : `that is ${total} pictures; a board holds ${cap} — fewer models, prompts or pictures each`)
  }
  const blind = req.blind === true
  // Blind boards shuffle which style gets which letter, so A is not always the
  // first style in the list and the order gives nothing away.
  const order = blind ? shuffle(chosen) : chosen
  const styles: CompareStyle[] = order.map((id, i) => ({
    id, label: byId.get(id)?.label || styleLabel(id) || id, letter: LETTERS[i]!,
  }))
  const rows: CompareRow[] = []
  prompts.forEach((_p, pi) => {
    for (let k = 0; k < seeds; k++) rows.push({ prompt: pi, seed: crypto.randomInt(1, 2 ** 31) })
  })
  const cells: CompareCell[] = []
  rows.forEach((_r, ri) => {
    for (const st of styles) cells.push({ id: crypto.randomBytes(6).toString('hex'), row: ri, style: st.id, status: 'pending' })
  })
  const improve = req.improve !== false
  const b: Comparison = {
    id: crypto.randomBytes(8).toString('hex'),
    ...(source ? { kind: 'video' as const, source: source.id } : fromWords ? { kind: 'text-video' as const } : {}),
    ...(clips ? { seconds: Math.max(1, Math.min(20, Math.round(req.seconds ?? VIDEO_SECONDS))) } : {}),
    name: (req.name ?? '').trim().slice(0, 80) || prompts[0]!.slice(0, 80),
    createdAt: Date.now(),
    updatedAt: Date.now(),
    prompts,
    rows,
    styles,
    cells,
    orientation: req.orientation ?? 'portrait',
    // A clip is the shape of its first frame, so a video board is too.
    // A clip from words has no picture to take a shape from; 1152x768 is the
    // Video tab's "Wide".
    width: source?.width ?? req.width ?? (fromWords ? 1152 : 832),
    height: source?.height ?? req.height ?? (fromWords ? 768 : 1216),
    improve,
    ...(req.promptOption && !clips ? { promptOption: req.promptOption } : {}),
    blind,
    revealed: !blind,
    picks: {},
    status: 'running',
    estimateMs: estimateBoard(chosen, rows.length, improve),
  }
  boards.set(b.id, b)
  trim()
  push(b)
  void execute(b)
  return b
}

/** Keep the newest boards. An old board's pictures go with it. */
function trim(): void {
  const list = listBoards()
  for (const old of list.slice(MAX_BOARDS)) deleteBoard(old.id, true)
}

/** The next cell to draw: model by model, so each style loads once. */
function nextCell(b: Comparison): CompareCell | undefined {
  for (const st of b.styles) {
    const c = b.cells.find(x => x.style === st.id && x.status === 'pending')
    if (c) return c
  }
  return undefined
}

function finished(b: Comparison): boolean {
  return b.cells.every(c => c.status === 'ready' || c.status === 'failed' || c.status === 'cancelled')
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

/** Follow a cell's job until it ends, mirroring the job's state onto the cell. */
function settle(b: Comparison, c: CompareCell, job: ImageJob | undefined): boolean {
  if (!job) {
    c.status = 'failed'; c.error = 'the render disappeared (server restarted?)'
    return true
  }
  if (job.status === 'running' && c.status !== 'running') { c.status = 'running'; push(b) }
  if (job.status === 'ready') {
    c.status = 'ready'
    c.imageId = job.id
    if (job.video) c.video = job.video
    c.drawn = job.prompt
    c.ms = (job.endedAt ?? Date.now()) - job.startedAt
    delete c.error
    return true
  }
  if (job.status === 'failed' || job.status === 'cancelled') {
    c.status = job.status
    c.error = job.error ?? (job.status === 'cancelled' ? 'taken out of the queue' : 'failed')
    return true
  }
  return false
}

async function execute(b: Comparison): Promise<void> {
  if (running.has(b.id)) return
  running.add(b.id)
  try {
    while (b.status === 'running') {
      const live = b.cells.filter(c => c.status === 'queued' || c.status === 'running')
      for (const c of live) {
        if (settle(b, c, c.jobId ? getJob(c.jobId) : undefined)) push(b)
      }
      const waiting = b.cells.filter(c => c.status === 'queued' || c.status === 'running').length
      const next = nextCell(b)
      if (!next && waiting === 0) break
      // Top the board's share of the queue back up, never past IN_QUEUE and
      // never into the queue's last free slot, which is left for the Draw button.
      if (next && waiting < IN_QUEUE && queueSpace() > 1) {
        const row = b.rows[next.row]!
        const job = startImage({
          prompt: b.prompts[row.prompt]!,
          model: next.style,
          seed: row.seed,
          improve: b.improve,
          compare: b.id,
          // A clip: the board's picture is the first frame (its size comes
          // from there), the same length for every animator.
          // A clip from words: no first frame, the board's shape and length.
          ...(b.kind === 'video'
            ? { source: b.source!, seconds: b.seconds ?? VIDEO_SECONDS }
            : b.kind === 'text-video'
              ? { width: b.width, height: b.height, seconds: b.seconds ?? VIDEO_SECONDS }
              : { width: b.width, height: b.height, ...(b.promptOption ? { promptOption: b.promptOption } : {}) }),
        })
        next.jobId = job.id
        next.status = 'queued'
        if (job.status === 'failed') { next.status = 'failed'; next.error = job.error ?? 'could not start' }
        push(b)
        continue
      }
      await sleep(1000)
    }
    if (b.status === 'running' && finished(b)) {
      b.status = 'done'
      push(b)
    }
  } catch (err) {
    console.error('[compare] board stopped:', err)
    b.status = 'paused'
    push(b)
  } finally {
    running.delete(b.id)
  }
}

/** Draw whatever is still missing: a paused board, failed cells, or new columns. */
export function resumeBoard(id: string, retryFailed = true): Comparison | undefined {
  const b = boards.get(id)
  if (!b) return undefined
  if (retryFailed) {
    for (const c of b.cells) if (c.status === 'failed' || c.status === 'cancelled') { c.status = 'pending'; delete c.error; delete c.jobId }
  }
  // A cell whose picture was pruned or deleted is drawn again too.
  const have = new Set(listImages().map(e => e.id))
  for (const c of b.cells) {
    if (c.status === 'ready' && c.imageId && !have.has(c.imageId)) { c.status = 'pending'; delete c.imageId; delete c.video; delete c.jobId }
  }
  if (b.cells.some(c => c.status === 'pending')) {
    b.status = 'running'
    push(b)
    void execute(b)
  } else if (b.status !== 'done' && finished(b)) {
    b.status = 'done'
    push(b)
  }
  return b
}

/** Stop drawing. Waiting renders are dropped; one already on the GPU finishes. */
export function stopBoard(id: string): Comparison | undefined {
  const b = boards.get(id)
  if (!b) return undefined
  if (b.status !== 'running') return b
  b.status = 'paused'
  for (const c of b.cells) {
    if (c.status === 'queued' && c.jobId) {
      const j = getJob(c.jobId)
      if (j?.status === 'queued') { cancelJob(j.id); c.status = 'pending'; delete c.jobId }
    }
  }
  // A render that was already drawing keeps its cell; the next resume (or this
  // follow-up) files its picture when it lands.
  void followStragglers(b)
  push(b)
  return b
}

async function followStragglers(b: Comparison): Promise<void> {
  for (let i = 0; i < 600; i++) {
    const live = b.cells.filter(c => (c.status === 'queued' || c.status === 'running') && c.jobId)
    if (live.length === 0 || running.has(b.id)) return
    let changed = false
    for (const c of live) changed = settle(b, c, getJob(c.jobId!)) || changed
    if (changed) push(b)
    await sleep(2000)
  }
}

/** Add more styles to a board that exists: new columns, the same rows and seeds. */
export async function addStyles(id: string, styleIds: string[]): Promise<Comparison> {
  const b = boards.get(id)
  if (!b) throw new Error('no such comparison')
  const clips = isClipBoard(b)
  const byId = await usableFor(b.kind ?? 'picture')
  const fresh = [...new Set(styleIds)].filter(s => byId.has(s) && !b.styles.some(x => x.id === s))
  if (fresh.length === 0) throw new Error('those styles are already on this board, or cannot draw')
  const cap = clips ? MAX_CLIPS : MAX_CELLS
  if (b.cells.length + fresh.length * b.rows.length > cap) throw new Error(`a board holds ${cap} ${clips ? 'clips' : 'pictures'}`)
  if (b.styles.length + fresh.length > LETTERS.length) throw new Error(`at most ${LETTERS.length} styles on one board`)
  for (const sid of fresh) {
    const letter = LETTERS[b.styles.length]!
    b.styles.push({ id: sid, label: byId.get(sid)?.label || styleLabel(sid) || sid, letter })
    b.rows.forEach((_r, ri) => b.cells.push({ id: crypto.randomBytes(6).toString('hex'), row: ri, style: sid, status: 'pending' }))
  }
  b.estimateMs += estimateBoard(fresh, b.rows.length, b.improve)
  return resumeBoard(b.id, false)!
}

/** The winner of one row, or no winner (`style` null). */
export function pick(id: string, row: number, style: string | null): Comparison | undefined {
  const b = boards.get(id)
  if (!b) return undefined
  if (!Number.isInteger(row) || row < 0 || row >= b.rows.length) throw new Error('no such row')
  if (style === null) delete b.picks[String(row)]
  else {
    if (!b.styles.some(s => s.id === style)) throw new Error('that style is not on this board')
    b.picks[String(row)] = style
  }
  push(b)
  return b
}

export function setRevealed(id: string, revealed: boolean): Comparison | undefined {
  const b = boards.get(id)
  if (!b) return undefined
  b.revealed = revealed
  push(b)
  return b
}

export function renameBoard(id: string, name: string): Comparison | undefined {
  const b = boards.get(id)
  if (!b) return undefined
  b.name = name.trim().slice(0, 80) || b.name
  push(b)
  return b
}

/** Forget a board, and by default its pictures (they exist only for the board). */
export function deleteBoard(id: string, pictures = true): boolean {
  const b = boards.get(id)
  if (!b) return false
  b.status = 'cancelled'
  for (const c of b.cells) if (c.jobId && getJob(c.jobId)?.status === 'queued') cancelJob(c.jobId)
  if (pictures) for (const c of b.cells) if (c.imageId) forgetImage(c.imageId)
  boards.delete(id)
  save()
  broadcast('image-compare', { id, deleted: true })
  return true
}

/** For tests: forget everything held in memory. */
export function _resetBoards(): void { boards.clear(); running.clear() }

