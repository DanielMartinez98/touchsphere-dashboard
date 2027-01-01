// Compare models: the same prompt drawn by several models, with the same
// seeds, laid out as a board to pick winners from.
//
// Three screens, in the order they are used: the list of boards (and a button
// for a new one), the setup (prompts, models, how many pictures each), and the
// board itself. The board is the sheet that used to be made by hand on the GPU
// box — a letter and a name on every picture — except that it fills in while
// you watch, a tap picks the winner of a row, names can stay hidden until the
// picks are in, a model can be added to a board later with the same seeds,
// and the sheet can still be saved as one picture.
//
// A board can also compare ANIMATORS (kind 'video'): one picture from the
// gallery is the first frame of every clip, each animator gets the same motion,
// length and seed, and the board plays the clips side by side, restarted
// together, with the sound of whichever one is chosen. A board of kind
// 'text-video' compares video models on words alone: no picture, the same
// prompt, shape, length and seed for each.
//
// The three kinds each have their own colour, icon and name (KINDS), on the
// buttons that start them, on every board card and on the board's header, so
// a clip board from a picture is never mistaken for one from words.

import { useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle, ArrowLeft, Check, ChevronRight, Clapperboard, Download, Eye, EyeOff, ImagePlus, Loader2, Pause, Play,
  Plus, RotateCcw, Trash2, Trophy, Volume2, VolumeX, Wand2, X, Columns3, Type, Image as ImageIcon,
} from 'lucide-react'
import { TouchInput } from '../../TouchInput'
import { openImage } from '../../../hooks/useImageOverlay'
import { useKeyboardMode } from '../../../hooks/useKeyboardMode'
import { SIZES, VIDEO_SHAPES, styleUsable, type ImageStyle, type Orientation, type StoredImage, type VideoShape } from '../../../hooks/useImages'
import { clipLengths } from '../../../hooks/useAnimParams'
import {
  boardKind, cellUrl, cellVideoUrl, isVideoBoard, progress, remainingMs, tally, useCompare,
  type BoardKind, type CompareCell, type CompareRequest, type Comparison,
} from '../../../hooks/useCompare'
import { renderSheet } from './boardSheet'
import { styleName } from './styleName'

const MAX_CELLS = 64
/** Mirrors MAX_CLIPS in server/src/image-compare.ts. */
const MAX_CLIPS = 16
const MOTION_IDEAS = ['waves at the camera', 'smiles and blinks', 'hair moves in the wind', 'says "hello" softly in English']
const SHOT_IDEAS = [
  'a red fox trots through fresh snow at dawn, slow tracking shot',
  'anime girl in a cosy café says softly in English: "You came back."',
  'a street drummer plays on a busy corner at night, neon reflections',
]

/** The lengths every one of these models can make, longest choice last. */
function commonLengths(ids: string[]): number[] {
  if (ids.length === 0) return [5]
  const out = ids.map(clipLengths).reduce((a, b) => a.filter(n => b.includes(n)))
  return out.length ? out : [Math.min(...ids.map(id => Math.max(...clipLengths(id))))]
}

/**
 * How each kind of board looks, wherever it appears. Full class strings, so
 * Tailwind sees them. Pink pictures, violet clips from a picture, cyan clips
 * from words.
 */
const KINDS: Record<BoardKind, {
  name: string; start: string; hint: string; icon: typeof Plus
  text: string; button: string; badge: string; chosen: string; letter: string; border: string; card: string; go: string
}> = {
  picture: {
    name: 'Pictures', start: 'Compare pictures', hint: 'Drawing models on the same prompt', icon: ImageIcon,
    text: 'text-pink-300', button: 'bg-pink-500/25 border-pink-400/40', badge: 'bg-pink-500/20 text-pink-200 border-pink-400/35',
    chosen: 'bg-pink-500/20 border-pink-400/45', letter: 'bg-pink-400', border: 'border-pink-400', card: 'border-pink-400/35 border-l-pink-400', go: 'bg-[#4a1a33] border-pink-400/45',
  },
  video: {
    name: 'Picture to video', start: 'Animate a picture', hint: 'Animators on one of your pictures', icon: Clapperboard,
    text: 'text-violet-300', button: 'bg-violet-500/25 border-violet-400/40', badge: 'bg-violet-500/20 text-violet-200 border-violet-400/35',
    chosen: 'bg-violet-500/20 border-violet-400/45', letter: 'bg-violet-400', border: 'border-violet-400', card: 'border-violet-400/35 border-l-violet-400', go: 'bg-[#2e1a4a] border-violet-400/45',
  },
  'text-video': {
    name: 'Words to video', start: 'Video from words', hint: 'Video models on a written scene, no picture', icon: Type,
    text: 'text-cyan-300', button: 'bg-cyan-500/20 border-cyan-400/40', badge: 'bg-cyan-500/20 text-cyan-100 border-cyan-400/35',
    chosen: 'bg-cyan-500/20 border-cyan-400/45', letter: 'bg-cyan-400', border: 'border-cyan-400', card: 'border-cyan-400/35 border-l-cyan-400', go: 'bg-[#123a44] border-cyan-400/45',
  },
}

/** The kind of a board as a labelled chip: its icon and name in its colour. */
function KindBadge({ kind }: { kind: BoardKind }) {
  const k = KINDS[kind]
  const Icon = k.icon
  return (
    <span className={`inline-flex items-center gap-1.5 h-7 px-2.5 rounded-full border text-[13px] font-semibold ${k.badge}`}>
      <Icon size={14} />{k.name}
    </span>
  )
}

function minutes(ms: number): string {
  if (ms <= 0) return 'a moment'
  const m = Math.round(ms / 60_000)
  if (m < 1) return 'under a minute'
  if (m < 60) return `about ${m} min`
  return `about ${Math.floor(m / 60)} h ${m % 60} min`
}

function ago(t: number): string {
  const d = Date.now() - t
  if (d < 60_000) return 'just now'
  if (d < 3_600_000) return `${Math.round(d / 60_000)} min ago`
  if (d < 86_400_000) return `${Math.round(d / 3_600_000)} h ago`
  return new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

const chip = (on: boolean) =>
  `shrink-0 min-h-[48px] px-4 rounded-2xl text-[14px] font-semibold flex items-center justify-center gap-2 border transition-colors active:scale-95 ${
    on ? 'bg-pink-500/25 text-white border-pink-400/45' : 'bg-white/5 text-white/60 border-transparent'}`

interface Props {
  styles: ImageStyle[]
  images: StoredImage[]
  /** What is in Draw's prompt field, offered as the first prompt. */
  draft: string
  improveDefault: boolean | null
  promptChoices: { id: string; name: string }[]
  activePrompt: string
  onUpload: (file: File) => Promise<{ id: string; prompt: string; file: string } | null>
}

export default function CompareView(props: Props) {
  const store = useCompare(true)
  const [screen, setScreen] = useState<{ kind: 'list' } | { kind: 'new'; board: BoardKind; from?: Comparison } | { kind: 'board'; id: string }>({ kind: 'list' })
  const board = screen.kind === 'board' ? store.boards.find(b => b.id === screen.id) : undefined

  if (screen.kind === 'new') {
    const Form = screen.board === 'picture' ? Setup : VideoSetup
    return (
      <Form
        {...props}
        words={screen.board === 'text-video'}
        from={screen.from}
        onCancel={() => setScreen({ kind: 'list' })}
        onStart={async req => {
          const b = await store.create(req)
          setScreen({ kind: 'board', id: b.id })
        }}
        estimate={store.estimate}
      />
    )
  }
  if (screen.kind === 'board' && board) {
    return (
      <Board
        board={board}
        styles={props.styles}
        store={store}
        onUpload={props.onUpload}
        onBack={() => setScreen({ kind: 'list' })}
        onAgain={() => setScreen({ kind: 'new', board: boardKind(board), from: board })}
      />
    )
  }
  return (
    <div className="flex flex-col gap-3">
      <p className="text-[14px] text-white/60 leading-relaxed">
        Draw the same prompt with several models — same seeds, same size — and pick the winners yourself.
        Each model draws all of its pictures in one go, so it only loads once. Videos come two ways:
        animate one of your pictures, or make the clip from words alone.
      </p>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
        {(['picture', 'video', 'text-video'] as const).map(kind => {
          const k = KINDS[kind]
          const Icon = k.icon
          return (
            <button key={kind} type="button" onClick={() => setScreen({ kind: 'new', board: kind })}
              className={`min-h-16 rounded-2xl px-3 py-2.5 flex items-center gap-3 text-left border text-white active:scale-[0.98] ${k.button}`}>
              <span className={`w-10 h-10 shrink-0 rounded-xl bg-black/25 flex items-center justify-center ${k.text}`}><Icon size={20} /></span>
              <span className="min-w-0">
                <span className="block text-[16px] font-semibold leading-tight">{k.start}</span>
                <span className="block text-[13px] text-white/60 leading-snug">{k.hint}</span>
              </span>
            </button>
          )
        })}
      </div>
      {store.loaded && store.boards.length === 0 && (
        <p className="text-[14px] text-white/40 text-center py-6">No comparisons yet.</p>
      )}
      {store.boards.map(b => <BoardCard key={b.id} board={b} onOpen={() => setScreen({ kind: 'board', id: b.id })} />)}
    </div>
  )
}

function BoardCard({ board, onOpen }: { board: Comparison; onOpen: () => void }) {
  const p = progress(board)
  const lead = tally(board).filter(t => t.wins > 0)
  const thumbs = board.cells.filter(c => c.row === 0)
  const names = board.revealed
  const video = isVideoBoard(board)
  const kind = boardKind(board)
  const status = board.status === 'running'
    ? `${video ? 'Animating' : 'Drawing'} ${p.done} of ${p.total} · ${minutes(remainingMs(board))} left`
    : board.status === 'paused' ? `Paused at ${p.done} of ${p.total}`
    : `${p.total} ${video ? 'clips' : 'pictures'}${p.failed ? ` · ${p.failed} failed` : ''}`
  return (
    <button type="button" onClick={onOpen}
      className={`w-full rounded-2xl bg-white/5 border border-l-4 ${KINDS[kind].card} p-3 flex flex-col gap-2.5 text-left active:bg-white/10`}>
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="mb-1.5"><KindBadge kind={kind} /></div>
          <div className="text-[15px] font-semibold text-white line-clamp-2">{board.name}</div>
          <div className="text-[13px] text-white/50 mt-0.5 flex items-center gap-1.5">
            {board.status === 'running' && <Loader2 size={13} className={`animate-spin ${KINDS[kind].text}`} />}
            {status} · {board.styles.length} {board.kind === 'text-video' ? 'video models' : video ? 'animators' : 'models'} · {ago(board.createdAt)}
          </div>
        </div>
        <ChevronRight size={18} className="text-white/35 shrink-0 mt-1" />
      </div>
      <div className="flex gap-1.5 overflow-hidden">
        {thumbs.map(c => {
          const u = cellUrl(c)
          const st = board.styles.find(s => s.id === c.style)
          return (
            <div key={c.id} className="relative w-14 shrink-0 rounded-lg overflow-hidden bg-white/5" style={{ aspectRatio: `${board.width} / ${board.height}` }}>
              {u && <img src={u} alt="" className="absolute inset-0 w-full h-full object-cover" loading="lazy" />}
              <span className="absolute left-0.5 top-0.5 text-[11px] font-bold bg-black/70 text-white rounded px-1">{st?.letter}</span>
              {c.video && <span className="absolute right-0.5 bottom-0.5 text-[10px] bg-black/70 text-white rounded px-1">▶</span>}
            </div>
          )
        })}
      </div>
      {lead.length > 0 && (
        <div className="text-[13px] text-pink-200/90 flex items-center gap-1.5">
          <Trophy size={14} />
          {lead.slice(0, 3).map(t => `${t.style.letter}${names ? ` ${t.style.label}` : ''} ${t.wins}`).join(' · ')}
          <span className="text-white/40">· {Object.keys(board.picks).length} of {board.rows.length} rows picked</span>
        </div>
      )}
    </button>
  )
}

// ── Setup ────────────────────────────────────────────────────────────────

function Setup({ styles, images, draft, improveDefault, promptChoices, activePrompt, from, onCancel, onStart, estimate }: Props & {
  from?: Comparison
  words?: boolean
  onCancel: () => void
  onStart: (req: CompareRequest) => Promise<void>
  estimate: (styles: string[], pictures: number, improve: boolean) => Promise<number>
}) {
  const painters = styles.filter(s => !s.edits && !s.upscales && !s.animates && styleUsable(s))
  const [text, setText] = useState(() => from ? from.prompts.join('\n') : draft)
  const [chosen, setChosen] = useState<string[]>(() => from ? from.styles.map(s => s.id).filter(id => painters.some(p => p.id === id)) : [])
  const [seeds, setSeeds] = useState(() => from ? Math.max(1, Math.round(from.rows.length / Math.max(1, from.prompts.length))) : 1)
  const [orientation, setOrientation] = useState<Orientation>(from?.orientation ?? 'portrait')
  const [improve, setImprove] = useState<boolean>(from?.improve ?? improveDefault ?? true)
  const [option, setOption] = useState(from?.promptOption ?? activePrompt)
  const [blind, setBlind] = useState(from?.blind ?? false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [eta, setEta] = useState(0)

  const prompts = text.split('\n').map(s => s.trim()).filter(Boolean).slice(0, 6)
  const total = prompts.length * seeds * chosen.length
  const recent = useMemo(() => {
    const seen = new Set<string>(); const out: string[] = []
    for (const img of images) {
      if (img.origin === 'upload' || img.compare) continue
      const p = img.prompt.trim()
      if (!p || seen.has(p.toLowerCase())) continue
      seen.add(p.toLowerCase()); out.push(p)
      if (out.length >= 5) break
    }
    return out
  }, [images])

  useEffect(() => {
    if (chosen.length === 0 || prompts.length === 0) return
    let cancelled = false
    const t = setTimeout(() => {
      estimate(chosen, prompts.length * seeds, improve).then(ms => { if (!cancelled) setEta(ms) }).catch(() => undefined)
    }, 250)
    return () => { cancelled = true; clearTimeout(t) }
  }, [chosen, prompts.length, seeds, improve, estimate])

  const toggle = (id: string) => setChosen(c => c.includes(id) ? c.filter(x => x !== id) : [...c, id])
  const ready = prompts.length > 0 && chosen.length >= 2 && total <= MAX_CELLS && !busy
  const why = prompts.length === 0 ? 'Write a prompt first.'
    : chosen.length < 2 ? 'Pick at least two models.'
    : total > MAX_CELLS ? `That is ${total} pictures; a board holds ${MAX_CELLS}.` : ''

  async function start() {
    if (!ready) return
    setBusy(true); setError('')
    const size = SIZES[orientation]
    try {
      await onStart({
        prompts, styles: chosen, seeds, orientation, width: size.width, height: size.height,
        improve, ...(improve && option ? { promptOption: option } : {}), blind,
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : 'could not start the comparison')
      setBusy(false)
    }
  }

  return (
    <div className="flex flex-col gap-5">
      <div className="flex items-center gap-2">
        <button type="button" onClick={onCancel} className="h-11 pl-2 pr-3 rounded-xl bg-white/5 text-white/70 text-[14px] font-semibold flex items-center gap-1.5 active:scale-95">
          <ArrowLeft size={16} />Comparisons
        </button>
        <h3 className="text-[17px] font-semibold text-white">{from ? 'Run it again' : 'New comparison'}</h3>
      </div>

      <section className="flex flex-col gap-2">
        <Label n={1} text="What to draw" hint="One prompt per line, up to six. Every model draws every prompt." />
        <TouchInput value={text} onChange={setText} multiline rows={3}
          placeholder={'sakura haruno from naruto on a beach\nnezuko kamado in a cafe'}
          ariaLabel="Prompts to compare, one per line"
          className="w-full bg-white/10 text-white rounded-2xl px-4 py-3 text-[15px] leading-relaxed placeholder:text-white/30 border border-hairline" />
        {recent.length > 0 && (
          <div className="flex gap-2 overflow-x-auto pb-1 -mx-1 px-1">
            {recent.map(p => (
              <button key={p} type="button" onClick={() => setText(t => (t.trim() ? `${t.trim()}\n${p}` : p))}
                className="shrink-0 max-w-[260px] h-11 px-3 rounded-xl bg-white/5 border border-hairline text-[13px] text-white/65 truncate active:bg-white/15">
                + {p}
              </button>
            ))}
          </div>
        )}
      </section>

      <section className="flex flex-col gap-2">
        <div className="flex items-center gap-2">
          <Label n={2} text={`Models · ${chosen.length} picked`} />
          <span className="ml-auto flex gap-2">
            <button type="button" onClick={() => setChosen(painters.map(p => p.id))} className="h-10 px-3 rounded-xl bg-white/5 text-[13px] font-semibold text-white/70 active:scale-95">All</button>
            <button type="button" onClick={() => setChosen([])} className="h-10 px-3 rounded-xl bg-white/5 text-[13px] font-semibold text-white/70 active:scale-95">None</button>
          </span>
        </div>
        <div className="grid gap-2" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(170px, 1fr))' }}>
          {painters.map(st => {
            const on = chosen.includes(st.id)
            const letter = on ? String.fromCharCode(65 + chosen.indexOf(st.id)) : ''
            return (
              <button key={st.id} type="button" onClick={() => toggle(st.id)} aria-pressed={on}
                className={`min-h-[52px] rounded-xl px-3 flex items-center gap-2.5 text-left border active:scale-[0.98] ${
                  on ? 'bg-pink-500/20 border-pink-400/45 text-white' : 'bg-white/5 border-transparent text-white/65'}`}>
                <span className={`w-7 h-7 shrink-0 rounded-lg flex items-center justify-center text-[13px] font-bold ${
                  on ? 'bg-pink-400 text-black' : 'border border-white/20'}`}>{on ? (blind ? <Check size={15} /> : letter) : ''}</span>
                <span className="min-w-0 text-[14px] font-semibold leading-tight">{styleName(st)}</span>
              </button>
            )
          })}
        </div>
      </section>

      <section className="flex flex-col gap-2">
        <Label n={3} text="Pictures per model" hint="Each extra picture is another seed, the same seed for every model." />
        <div className="flex gap-2">
          {[1, 2, 3, 4].map(n => (
            <button key={n} type="button" onClick={() => setSeeds(n)} className={`${chip(seeds === n)} flex-1`}>{n}</button>
          ))}
        </div>
        <div className="flex gap-2">
          {(['portrait', 'square', 'landscape'] as const).map(o => (
            <button key={o} type="button" onClick={() => setOrientation(o)} className={`${chip(orientation === o)} flex-1`}>
              {o === 'portrait' ? 'Portrait' : o === 'square' ? 'Square' : 'Landscape'}
            </button>
          ))}
        </div>
      </section>

      <section className="flex flex-col gap-2">
        <Label n={4} text="How" />
        <Toggle on={improve} onChange={setImprove} icon={<Wand2 size={15} />} title="Improve the prompt for each model"
          hint={improve ? 'Each model gets its own rewrite, in the way that model asks to be prompted — what Draw does with Improve on.' : 'Every model draws exactly the words above.'} />
        {improve && promptChoices.length > 1 && (
          <div className="flex gap-2 overflow-x-auto pb-1 -mx-1 px-1">
            {promptChoices.map(c => (
              <button key={c.id} type="button" onClick={() => setOption(c.id)} className={chip(option === c.id)}>
                {option === c.id && <Check size={15} />}{c.name}
              </button>
            ))}
          </div>
        )}
        <Toggle on={blind} onChange={setBlind} icon={<EyeOff size={15} />} title="Hide the model names"
          hint={blind ? 'Pictures show only a shuffled letter until you reveal them — pick without knowing which model is which.' : 'Each picture shows its letter and model name.'} />
      </section>

      <div className="sticky z-10 flex flex-col gap-2 rounded-2xl bg-[#0d0d12] border border-hairline p-3 shadow-[0_-8px_24px_rgba(0,0,0,0.7)]"
        style={{ bottom: 'calc(var(--ts-keyboard-h, 0px) + 8px)' }}>
        <div className="text-[14px] text-white/75">
          {prompts.length > 0 && chosen.length > 0
            ? <>{chosen.length} models × {prompts.length} prompt{prompts.length > 1 ? 's' : ''} × {seeds} = <b className="text-white">{total} pictures</b>{eta > 0 && ` · ${minutes(eta)}`}</>
            : 'Pick prompts and models'}
        </div>
        {why && <div className="text-[13px] text-amber-300/90">{why}</div>}
        {error && <div className="text-[13px] text-red-300">{error}</div>}
        <button type="button" onClick={() => void start()} disabled={!ready}
          className={`h-14 rounded-2xl flex items-center justify-center gap-2 text-[16px] font-semibold ${
            ready ? 'bg-[#4a1a33] border border-pink-400/45 text-white active:scale-[0.98]' : 'bg-[#18181d] border border-hairline text-white/30'}`}>
          {busy ? <Loader2 size={18} className="animate-spin" /> : <Columns3 size={18} />}
          Start the comparison
        </button>
      </div>
    </div>
  )
}

/**
 * A video board: one picture, the motion, which animators, how long. Every
 * animator animates the same picture with the same motion, length and seed,
 * so what differs between the clips is the animator.
 */
function VideoSetup({ styles, images, from, words = false, onCancel, onStart, estimate }: Props & {
  from?: Comparison
  /** Clips from words alone: no picture, a shape to pick, and only the
   *  models that can start without a first frame. */
  words?: boolean
  onCancel: () => void
  onStart: (req: CompareRequest) => Promise<void>
  estimate: (styles: string[], pictures: number, improve: boolean) => Promise<number>
}) {
  const k = KINDS[words ? 'text-video' : 'video']
  const clipChip = (on: boolean) =>
    `shrink-0 min-h-[48px] px-4 rounded-2xl text-[14px] font-semibold flex items-center justify-center gap-2 border transition-colors active:scale-95 ${
      on ? `${k.chosen} text-white` : 'bg-white/5 text-white/60 border-transparent'}`
  const animators = styles.filter(s => s.animates && styleUsable(s) && (!words || s.textVideo))
  // Pictures only: a clip's poster is its own first frame, and a comparison's
  // pictures belong to their board.
  const pictures = useMemo(() => images.filter(i => !i.video && !i.compare).slice(0, 40), [images])
  const [source, setSource] = useState(() => from?.source ?? pictures[0]?.id ?? '')
  const [text, setText] = useState(() => from ? from.prompts.join('\n') : '')
  const [chosen, setChosen] = useState<string[]>(() => from ? from.styles.map(s => s.id).filter(id => animators.some(a => a.id === id)) : animators.map(a => a.id))
  const [seeds, setSeeds] = useState(() => from ? Math.max(1, Math.round(from.rows.length / Math.max(1, from.prompts.length))) : 1)
  const [wantSeconds, setSeconds] = useState(from?.seconds ?? 5)
  const [shape, setShape] = useState<VideoShape>(() => {
    if (!from) return 'landscape'
    return from.width > from.height ? 'landscape' : from.width === from.height ? 'square' : 'portrait'
  })
  // Only lengths every chosen model makes, so no clip is quietly cut or
  // stretched to another length than its neighbours.
  const lengths = useMemo(() => commonLengths(chosen), [chosen])
  const seconds = lengths.includes(wantSeconds)
    ? wantSeconds
    : lengths.reduce((x, y) => (Math.abs(y - wantSeconds) < Math.abs(x - wantSeconds) ? y : x))
  const [improve, setImprove] = useState<boolean>(() => {
    if (from) return from.improve
    try { return localStorage.getItem('animate.improve') !== '0' } catch { return true }
  })
  const [blind, setBlind] = useState(from?.blind ?? false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [eta, setEta] = useState(0)

  const motions = text.split('\n').map(s => s.trim()).filter(Boolean).slice(0, 6)
  const rows = Math.max(1, motions.length) * seeds
  const total = rows * chosen.length
  const picture = words ? undefined : images.find(i => i.id === source)
  const hasStart = words ? motions.length > 0 : !!picture

  useEffect(() => {
    if (chosen.length === 0) return
    let cancelled = false
    const t = setTimeout(() => {
      // The estimate is per 5 s clip; a longer clip takes longer in proportion.
      estimate(chosen, rows, improve).then(ms => { if (!cancelled) setEta(Math.round(ms * Math.max(4, seconds) / 5)) }).catch(() => undefined)
    }, 250)
    return () => { cancelled = true; clearTimeout(t) }
  }, [chosen, rows, improve, seconds, estimate])

  const toggle = (id: string) => setChosen(c => c.includes(id) ? c.filter(x => x !== id) : [...c, id])
  const ready = hasStart && chosen.length >= 2 && total <= MAX_CLIPS && !busy
  const why = !hasStart ? (words ? 'Say what the video should show.' : 'Pick the picture to animate.')
    : animators.length < 2 ? (words
      ? 'Fewer than two installed video models work from words alone, so there is nothing to compare.'
      : 'Only one animator is installed on the GPU box, so there is nothing to compare it with.')
    : chosen.length < 2 ? `Pick at least two ${words ? 'video models' : 'animators'}.`
    : total > MAX_CLIPS ? `That is ${total} clips; a video board holds ${MAX_CLIPS}.` : ''

  async function start() {
    if (!ready) return
    setBusy(true); setError('')
    try {
      if (words) {
        const { width, height } = VIDEO_SHAPES[shape]
        await onStart({ kind: 'text-video', seconds, prompts: motions, styles: chosen, seeds, orientation: shape, width, height, improve, blind })
        return
      }
      if (!picture) return
      await onStart({
        kind: 'video', source: picture.id, seconds, prompts: motions, styles: chosen, seeds,
        orientation: picture.width > picture.height ? 'landscape' : picture.width === picture.height ? 'square' : 'portrait',
        width: picture.width, height: picture.height, improve, blind,
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : 'could not start the comparison')
      setBusy(false)
    }
  }

  return (
    <div className="flex flex-col gap-5">
      <div className="flex items-center gap-2">
        <button type="button" onClick={onCancel} className="h-11 pl-2 pr-3 rounded-xl bg-white/5 text-white/70 text-[14px] font-semibold flex items-center gap-1.5 active:scale-95">
          <ArrowLeft size={16} />Comparisons
        </button>
        <h3 className="text-[17px] font-semibold text-white flex-1">{from ? 'Run it again' : k.start}</h3>
        <KindBadge kind={words ? 'text-video' : 'video'} />
      </div>

      {words ? (
        <section className="flex flex-col gap-2">
          <Label n={1} text="Shape" hint="There is no picture to take it from, so every clip is made this shape." />
          <div className="flex gap-2">
            {(Object.keys(VIDEO_SHAPES) as VideoShape[]).map(sh => (
              <button key={sh} type="button" onClick={() => setShape(sh)} aria-pressed={shape === sh}
                className={`flex-1 min-h-[48px] rounded-2xl text-[14px] font-semibold border active:scale-95 ${
                  shape === sh ? `${k.chosen} text-white` : 'bg-white/5 text-white/60 border-transparent'}`}>
                {VIDEO_SHAPES[sh].label}
              </button>
            ))}
          </div>
        </section>
      ) : (
      <section className="flex flex-col gap-2">
        <Label n={1} text="Picture to animate" hint="It is the first frame of every clip." />
        {pictures.length === 0 ? (
          <span className="text-[14px] text-white/45">Draw or add a picture first.</span>
        ) : (
          <div className="flex gap-2 overflow-x-auto pb-1 -mx-1 px-1">
            {pictures.map(img => (
              <button key={img.id} type="button" onClick={() => setSource(img.id)} aria-pressed={source === img.id}
                aria-label={img.prompt || 'Picture'}
                className={`relative shrink-0 w-24 rounded-xl overflow-hidden border-2 active:scale-95 ${source === img.id ? 'border-violet-400' : 'border-transparent opacity-70'}`}
                style={{ aspectRatio: `${img.width} / ${img.height}` }}>
                <img src={img.url} alt="" className="absolute inset-0 w-full h-full object-cover" loading="lazy" />
                {source === img.id && <span className="absolute right-1 top-1 w-6 h-6 rounded-full bg-violet-400 text-black flex items-center justify-center"><Check size={14} /></span>}
              </button>
            ))}
          </div>
        )}
      </section>
      )}

      <section className="flex flex-col gap-2">
        {words
          ? <Label n={2} text="What the video shows" hint="One scene per line, up to six. Every model makes every line. Say who speaks and what, in quotes, for sound with dialogue." />
          : <Label n={2} text="What should move" hint="One motion per line, up to six. Every animator animates every line. Empty means gentle natural motion." />}
        <TouchInput value={text} onChange={setText} multiline rows={3}
          placeholder={words
            ? 'a red fox trots through fresh snow at dawn\nanime girl in a café says softly in English: "You came back."'
            : 'she waves at the camera\nshe says softly in English: "Want to stay a little longer?"'}
          ariaLabel={words ? 'Scenes to compare, one per line' : 'Motions to compare, one per line'}
          className="w-full bg-white/10 text-white rounded-2xl px-4 py-3 text-[15px] leading-relaxed placeholder:text-white/30 border border-hairline" />
        {text.trim() === '' && (
          <div className="flex gap-2 overflow-x-auto pb-1 -mx-1 px-1">
            {(words ? SHOT_IDEAS : MOTION_IDEAS).map(m => (
              <button key={m} type="button" onClick={() => setText(m)}
                className="shrink-0 h-11 px-3 rounded-xl bg-white/5 border border-hairline text-[13px] text-white/65 whitespace-nowrap active:bg-white/15">
                + {m}
              </button>
            ))}
          </div>
        )}
      </section>

      <section className="flex flex-col gap-2">
        <Label n={3} text={`${words ? 'Video models' : 'Animators'} · ${chosen.length} picked`}
          hint={words ? 'Only the models that can start from words alone.' : undefined} />
        <div className="grid gap-2" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(170px, 1fr))' }}>
          {animators.map(st => {
            const on = chosen.includes(st.id)
            const letter = on ? String.fromCharCode(65 + chosen.indexOf(st.id)) : ''
            return (
              <button key={st.id} type="button" onClick={() => toggle(st.id)} aria-pressed={on}
                className={`min-h-[52px] rounded-xl px-3 flex items-center gap-2.5 text-left border active:scale-[0.98] ${
                  on ? `${k.chosen} text-white` : 'bg-white/5 border-transparent text-white/65'}`}>
                <span className={`w-7 h-7 shrink-0 rounded-lg flex items-center justify-center text-[13px] font-bold ${
                  on ? `${k.letter} text-black` : 'border border-white/20'}`}>{on ? (blind ? <Check size={15} /> : letter) : ''}</span>
                <span className="min-w-0 text-[14px] font-semibold leading-tight">{styleName(st)}</span>
              </button>
            )
          })}
        </div>
      </section>

      <section className="flex flex-col gap-2">
        <Label n={4} text="How long, and how many" hint={`Only lengths every chosen model makes. Each extra clip is another seed, the same seed for every ${words ? 'model' : 'animator'}.`} />
        <div className="flex gap-2">
          {lengths.map(n => (
            <button key={n} type="button" onClick={() => setSeconds(n)} className={`${clipChip(seconds === n)} flex-1`}>{n} s</button>
          ))}
        </div>
        <div className="flex gap-2">
          {[1, 2, 3, 4].map(n => (
            <button key={n} type="button" onClick={() => setSeeds(n)} className={`${clipChip(seeds === n)} flex-1`}>{n} clip{n > 1 ? 's' : ''}</button>
          ))}
        </div>
      </section>

      <section className="flex flex-col gap-2">
        <Label n={5} text="How" />
        <Toggle on={improve} onChange={setImprove} icon={<Wand2 size={15} />} title="Improve my prompt"
          hint={improve
            ? (words ? 'For each model it writes the scene out as a shot the way that model follows best, as the Video tab does.'
              : 'For each animator it looks at the picture and writes the motion out the way that animator follows best, as Animate does.')
            : `Every ${words ? 'model' : 'animator'} gets exactly the words above.`} />
        <Toggle on={blind} onChange={setBlind} icon={<EyeOff size={15} />} title={`Hide the ${words ? 'model' : 'animator'} names`}
          hint={blind ? 'Clips show only a shuffled letter until you reveal them.' : `Each clip shows its letter and ${words ? 'model' : 'animator'} name.`} />
      </section>

      <div className="sticky z-10 flex flex-col gap-2 rounded-2xl bg-[#0d0d12] border border-hairline p-3 shadow-[0_-8px_24px_rgba(0,0,0,0.7)]"
        style={{ bottom: 'calc(var(--ts-keyboard-h, 0px) + 8px)' }}>
        <div className="text-[14px] text-white/75">
          {chosen.length > 0
            ? <>{chosen.length} {words ? 'models' : 'animators'} × {Math.max(1, motions.length)} {words ? 'scene' : 'motion'}{motions.length > 1 ? 's' : ''} × {seeds} = <b className="text-white">{total} clips</b> of {seconds} s{eta > 0 && ` · ${minutes(eta)}`}</>
            : `Pick the ${words ? 'video models' : 'animators'}`}
        </div>
        {why && <div className="text-[13px] text-amber-300/90">{why}</div>}
        {error && <div className="text-[13px] text-red-300">{error}</div>}
        <button type="button" onClick={() => void start()} disabled={!ready}
          className={`h-14 rounded-2xl flex items-center justify-center gap-2 text-[16px] font-semibold ${
            ready ? `${k.go} border text-white active:scale-[0.98]` : 'bg-[#18181d] border border-hairline text-white/30'}`}>
          {busy ? <Loader2 size={18} className="animate-spin" /> : <k.icon size={18} />}
          Start the comparison
        </button>
      </div>
    </div>
  )
}

function Label({ n, text, hint }: { n: number; text: string; hint?: string }) {
  return (
    <div className="flex flex-col gap-0.5">
      <span className="text-[13px] uppercase tracking-widest text-white/55 font-semibold flex items-center gap-2">
        <span className="w-5 h-5 rounded-full bg-white/10 text-[11px] flex items-center justify-center text-white/70">{n}</span>{text}
      </span>
      {hint && <span className="text-[13px] text-white/45 leading-snug">{hint}</span>}
    </div>
  )
}

function Toggle({ on, onChange, icon, title, hint }: { on: boolean; onChange: (v: boolean) => void; icon: React.ReactNode; title: string; hint: string }) {
  return (
    <button type="button" role="switch" aria-checked={on} onClick={() => onChange(!on)}
      className={`flex items-center gap-3 rounded-2xl px-3 py-3 border text-left active:scale-[0.99] ${on ? 'bg-violet-500/15 border-violet-400/40' : 'bg-white/5 border-hairline'}`}>
      <span className={`w-11 h-6 shrink-0 rounded-full p-0.5 flex ${on ? 'bg-violet-400/80 justify-end' : 'bg-white/15 justify-start'}`}>
        <span className="w-5 h-5 rounded-full bg-white shadow" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5 text-[14px] font-semibold text-white/90">{icon}{title}</span>
        <span className="block text-[13px] text-white/50 leading-snug mt-0.5">{hint}</span>
      </span>
    </button>
  )
}

// ── The board ────────────────────────────────────────────────────────────

/** How many pictures across. As many as fit at `min` px each, then evened
 *  out so the last line is not one or two orphans: six models on the kiosk
 *  are 3 + 3, not 4 + 2, and every row of a board lines up with the next. */
function useBalancedCols(n: number, min: number, gap = 12) {
  const ref = useRef<HTMLDivElement>(null)
  const [w, setW] = useState(0)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const ro = new ResizeObserver(([e]) => setW(e.contentRect.width))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  const fit = Math.max(1, Math.floor((w + gap) / (min + gap)))
  const lines = Math.ceil(n / fit)
  return { ref, cols: w ? Math.max(1, Math.ceil(n / lines)) : Math.min(n, 2) }
}

function Board({ board, styles, store, onUpload, onBack, onAgain }: {
  board: Comparison
  styles: ImageStyle[]
  store: ReturnType<typeof useCompare>
  onUpload: Props['onUpload']
  onBack: () => void
  onAgain: () => void
}) {
  const p = progress(board)
  const names = board.revealed
  const { ref: grid, cols } = useBalancedCols(board.styles.length, 150)
  const native = useKeyboardMode() === 'native'
  const [adding, setAdding] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [note, setNote] = useState('')
  const scores = tally(board)
  const picked = Object.keys(board.picks).length
  const video = isVideoBoard(board)
  const unit = video ? 'clip' : 'picture'
  // Video: which clip is heard (one at a time; the rest play muted), and every
  // clip's element by row, so a row can be restarted together.
  const [listening, setListening] = useState<string | null>(null)
  const players = useRef(new Map<string, HTMLVideoElement>())
  const together = (ri: number) => {
    const els = board.cells.filter(c => c.row === ri).map(c => players.current.get(c.id)).filter((v): v is HTMLVideoElement => !!v)
    for (const v of els) { v.pause(); v.currentTime = 0 }
    for (const v of els) void v.play().catch(() => undefined)
  }
  const act = async (f: () => Promise<unknown>) => { setNote(''); try { await f() } catch (err) { setNote(err instanceof Error ? err.message : 'that did not work') } }

  async function sheet(to: 'download' | 'gallery') {
    setNote('Making the sheet…')
    try {
      const blob = await renderSheet(board, names)
      const name = `${board.name.replace(/[^\w -]+/g, '').slice(0, 40).trim() || 'comparison'}.png`
      if (to === 'download') {
        const file = new File([blob], name, { type: 'image/png' })
        const nav = navigator as Navigator & { canShare?: (d: unknown) => boolean }
        if (nav.canShare?.({ files: [file] })) { await navigator.share({ files: [file], title: board.name }); setNote(''); return }
        const a = document.createElement('a')
        a.href = URL.createObjectURL(blob); a.download = name; a.click()
        setTimeout(() => URL.revokeObjectURL(a.href), 5000)
        setNote('')
      } else {
        const added = await onUpload(new File([blob], `Comparison: ${board.name}.png`, { type: 'image/png' }))
        setNote(added ? 'The sheet is in the gallery.' : 'Could not add the sheet to the gallery.')
      }
    } catch (err) {
      setNote(err instanceof Error ? err.message : 'could not make the sheet')
    }
  }

  const rowsByPrompt = board.prompts.map((text, pi) => ({ text, pi, rows: board.rows.map((r, ri) => ({ r, ri })).filter(x => x.r.prompt === pi) }))

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-start gap-2">
        <button type="button" onClick={onBack} className="h-11 pl-2 pr-3 shrink-0 rounded-xl bg-white/5 text-white/70 text-[14px] font-semibold flex items-center gap-1.5 active:scale-95">
          <ArrowLeft size={16} />Comparisons
        </button>
        <div className="min-w-0 flex-1 pt-0.5">
          <div className="mb-1 flex items-center gap-2">
            <KindBadge kind={boardKind(board)} />
            {board.kind === 'video' && board.source && (
              <img src={`/api/image/file/${board.source}.png`} alt="First frame" title="The picture every clip starts from"
                className="h-9 rounded-md border border-violet-400/50 object-cover" style={{ aspectRatio: `${board.width} / ${board.height}` }} />
            )}
          </div>
          <h3 className="text-[17px] font-semibold text-white leading-snug line-clamp-2">{board.name}</h3>
          <div className="text-[13px] text-white/50">
            {board.styles.length} {board.kind === 'text-video' ? 'video models' : video ? 'animators' : 'models'} · {board.rows.length} row{board.rows.length > 1 ? 's' : ''}{video && board.seconds ? ` · ${board.seconds} s clips` : ''} · {ago(board.createdAt)}{board.improve ? ' · improved per model' : ' · prompt as typed'}
          </div>
        </div>
      </div>

      {/* Where it is. Always one line with the one thing to do about it. */}
      {(board.status === 'running' || board.status === 'paused' || p.failed > 0) && (
        <div className="rounded-2xl bg-white/5 border border-hairline p-3 flex flex-col gap-2">
          <div className="flex items-center gap-2 text-[14px] text-white/80">
            {board.status === 'running' ? <Loader2 size={16} className="animate-spin text-pink-300" /> : board.status === 'paused' ? <Pause size={16} className="text-amber-300" /> : <AlertTriangle size={16} className="text-amber-300" />}
            <span className="flex-1">
              {board.status === 'running' ? `${video ? 'Animating' : 'Drawing'} ${p.done} of ${p.total} · ${minutes(remainingMs(board))} left`
                : board.status === 'paused' ? `Paused at ${p.done} of ${p.total}`
                : `${p.failed} ${unit}${p.failed > 1 ? 's' : ''} failed`}
            </span>
            {board.status === 'running'
              ? <button type="button" onClick={() => void act(() => store.stop(board.id))} className="h-10 px-3 rounded-xl bg-white/10 text-[13px] font-semibold text-white/80 flex items-center gap-1.5 active:scale-95"><Pause size={14} />Stop</button>
              : <button type="button" onClick={() => void act(() => store.resume(board.id))} className="h-10 px-3 rounded-xl bg-pink-500/25 border border-pink-400/40 text-[13px] font-semibold text-white flex items-center gap-1.5 active:scale-95"><Play size={14} />{board.status === 'paused' ? 'Resume' : 'Try again'}</button>}
          </div>
          <div className="h-1.5 rounded-full bg-white/10 overflow-hidden">
            <div className="h-full bg-pink-400/80 transition-all" style={{ width: `${Math.round(100 * (p.done / Math.max(1, p.total)))}%` }} />
          </div>
          {board.status === 'running' && <span className="text-[12px] text-white/40">Model by model, two at a time in the queue, so your own {video ? 'clips and pictures' : 'pictures'} can still slip in.</span>}
        </div>
      )}

      {/* The score, and the switch that hides or shows the names. */}
      <div className="flex flex-col gap-2">
        <div className="flex items-center gap-2">
          <span className="text-[13px] uppercase tracking-widest text-white/55 font-semibold flex items-center gap-1.5"><Trophy size={14} />Picks · {picked} of {board.rows.length}</span>
          <button type="button" onClick={() => void act(() => store.reveal(board.id, !names))}
            className={`ml-auto h-10 px-3 rounded-xl text-[13px] font-semibold flex items-center gap-1.5 active:scale-95 ${names ? 'bg-white/5 text-white/70' : 'bg-violet-500/25 border border-violet-400/40 text-white'}`}>
            {names ? <><EyeOff size={14} />Hide names</> : <><Eye size={14} />Show names</>}
          </button>
        </div>
        <div className="flex gap-2 flex-wrap">
          {scores.map(({ style, wins }) => (
            <span key={style.id} className={`h-9 px-3 rounded-xl text-[13px] flex items-center gap-1.5 ${wins > 0 ? 'bg-pink-500/20 text-white' : 'bg-white/5 text-white/50'}`}>
              <b>{style.letter}</b>{names && <span className="truncate max-w-[180px]">{style.label}</span>}
              <span className="tabular-nums">{wins > 0 ? `★ ${wins}` : '–'}</span>
            </span>
          ))}
        </div>
        {!names && picked === board.rows.length && picked > 0 && (
          <span className="text-[13px] text-violet-200">Every row has a pick — tap Show names to see which models won.</span>
        )}
      </div>

      <div ref={grid} className="flex flex-col gap-4">
      {rowsByPrompt.map(({ text, pi, rows }) => (
        <section key={pi} className="flex flex-col gap-3">
          <p className="selectable-text text-[15px] text-white/85 leading-relaxed rounded-xl bg-white/[0.04] border border-hairline px-3 py-2.5">
            {board.prompts.length > 1 && <b className="text-pink-300 mr-1.5">{pi + 1}.</b>}{text}
          </p>
          {rows.map(({ r, ri }, k) => (
            <div key={ri} className="flex flex-col gap-2">
              {(rows.length > 1 || video) && (
                <div className="flex items-center gap-2">
                  {rows.length > 1 && <span className="text-[12px] text-white/40">{video ? 'Clip' : 'Picture'} {k + 1} · seed {r.seed}</span>}
                  {video && board.cells.some(c => c.row === ri && c.video) && (
                    <button type="button" onClick={() => together(ri)}
                      className="ml-auto h-10 px-3 rounded-xl bg-violet-500/20 border border-violet-400/35 text-[13px] font-semibold text-white flex items-center gap-1.5 active:scale-95">
                      <RotateCcw size={14} />Play together
                    </button>
                  )}
                </div>
              )}
              <div className="grid gap-3" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}>
                {board.styles.map(st => {
                  const c = board.cells.find(x => x.row === ri && x.style === st.id)
                  return c ? (
                    <Cell key={c.id} board={board} cell={c} letter={st.letter} name={names ? st.label : ''}
                      picked={board.picks[String(ri)] === st.id}
                      heard={listening === c.id}
                      onHear={() => setListening(l => (l === c.id ? null : c.id))}
                      onPlayer={el => { if (el) players.current.set(c.id, el); else players.current.delete(c.id) }}
                      onPick={() => void act(() => store.pick(board.id, ri, board.picks[String(ri)] === st.id ? null : st.id))} />
                  ) : null
                })}
              </div>
            </div>
          ))}
        </section>
      ))}
      </div>

      {note && <div className="text-[13px] text-white/70">{note}</div>}

      {/* Everything else that can be done with a board. */}
      <div className="grid gap-2" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(200px, 1fr))' }}>
        <button type="button" onClick={() => setAdding(true)} className={chip(false)}><Plus size={16} />{video ? 'Add an animator' : 'Add a model'}</button>
        <button type="button" onClick={onAgain} className={chip(false)}><RotateCcw size={16} />Run it again</button>
        {native && !video && <button type="button" onClick={() => void sheet('download')} className={chip(false)}><Download size={16} />Save the sheet</button>}
        {!video && <button type="button" onClick={() => void sheet('gallery')} className={chip(false)}><ImagePlus size={16} />Sheet to the gallery</button>}
        {deleting ? (
          <button type="button" onClick={() => { void store.remove(board.id); onBack() }} onBlur={() => setDeleting(false)}
            className="min-h-[48px] rounded-2xl bg-red-600/85 text-white text-[14px] font-semibold active:scale-95">
            Delete it and its {p.done} {unit}s?
          </button>
        ) : (
          <button type="button" onClick={() => { setDeleting(true); setTimeout(() => setDeleting(false), 4000) }} className={chip(false)}><Trash2 size={16} />Delete</button>
        )}
      </div>

      {adding && (
        <AddModels styles={styles} board={board} onClose={() => setAdding(false)}
          onAdd={async ids => { await store.addStyles(board.id, ids); setAdding(false) }} />
      )}
    </div>
  )
}

function Cell({ board, cell, letter, name, picked, onPick, heard, onHear, onPlayer }: {
  board: Comparison; cell: CompareCell; letter: string; name: string; picked: boolean; onPick: () => void
  heard?: boolean; onHear?: () => void; onPlayer?: (el: HTMLVideoElement | null) => void
}) {
  const u = cellUrl(cell)
  const v = cellVideoUrl(cell)
  return (
    <div className={`flex flex-col rounded-2xl overflow-hidden border ${picked ? 'border-pink-400 ring-2 ring-pink-400/60' : 'border-hairline'} bg-white/[0.03]`}>
      <button type="button" disabled={!u}
        onClick={() => u && openImage(cell.imageId!, cell.drawn ?? board.prompts[board.rows[cell.row]!.prompt]!, u)}
        className="relative w-full bg-white/5" style={{ aspectRatio: `${board.width} / ${board.height}` }}>
        {v ? (
          // Plays on its own, looped and muted unless it is the one being
          // heard; a tap still opens it in the viewer.
          <video ref={onPlayer} src={v} poster={u ?? undefined} muted={!heard} autoPlay loop playsInline preload="metadata"
            aria-label={`Clip ${letter}`} className="absolute inset-0 w-full h-full object-cover" />
        ) : u && <img src={u} alt={`Model ${letter}`} className="absolute inset-0 w-full h-full object-cover" loading="lazy" />}
        {!u && (
          <span className="absolute inset-0 flex flex-col items-center justify-center gap-1.5 text-[13px] text-white/45 p-2 text-center">
            {cell.status === 'running' ? <><Loader2 size={20} className="animate-spin text-pink-300" />{isVideoBoard(board) ? 'Animating…' : 'Drawing…'}</>
              : cell.status === 'queued' ? <><Loader2 size={18} className="animate-spin text-white/40" />Next up</>
              : cell.status === 'failed' || cell.status === 'cancelled' ? <><X size={18} className="text-red-300" /><span className="line-clamp-4">{cell.error ?? 'Failed'}</span></>
              : 'Waiting'}
          </span>
        )}
        <span className="absolute left-2 top-2 min-w-8 h-8 px-2 rounded-lg bg-black/75 text-white text-[16px] font-bold flex items-center justify-center">{letter}</span>
        {picked && <span className="absolute right-2 top-2 w-8 h-8 rounded-full bg-pink-500 text-white flex items-center justify-center"><Trophy size={16} /></span>}
      </button>
      <div className="flex items-center gap-1 p-1.5">
        <span className="min-w-0 flex-1 px-1 text-[13px] text-white/80 font-semibold leading-tight line-clamp-2">{name || `Model ${letter}`}</span>
        {v && onHear && (
          <button type="button" onClick={onHear} aria-pressed={heard} aria-label={heard ? `Mute clip ${letter}` : `Hear clip ${letter}`}
            className={`w-11 h-11 shrink-0 rounded-xl flex items-center justify-center active:scale-95 ${heard ? 'bg-violet-500 text-white' : 'bg-white/10 text-white/70'}`}>
            {heard ? <Volume2 size={17} /> : <VolumeX size={17} />}
          </button>
        )}
        {u && (
          <button type="button" onClick={onPick} aria-pressed={picked} aria-label={picked ? 'Take back the pick' : `Pick model ${letter} for this row`}
            className={`h-11 px-3 shrink-0 rounded-xl text-[13px] font-semibold flex items-center gap-1 active:scale-95 ${picked ? 'bg-pink-500 text-white' : 'bg-white/10 text-white/75'}`}>
            {picked ? <><Check size={15} />Picked</> : 'Pick'}
          </button>
        )}
      </div>
    </div>
  )
}

function AddModels({ styles, board, onAdd, onClose }: {
  styles: ImageStyle[]; board: Comparison; onAdd: (ids: string[]) => Promise<void>; onClose: () => void
}) {
  const video = isVideoBoard(board)
  const words = board.kind === 'text-video'
  const offer = styles.filter(s => (video ? !!s.animates && (!words || !!s.textVideo) : !s.edits && !s.upscales && !s.animates) && styleUsable(s) && !board.styles.some(b => b.id === s.id))
  const [chosen, setChosen] = useState<string[]>([])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  return (
    <div className="rounded-2xl bg-white/5 border border-pink-400/30 p-3 flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <span className="text-[14px] font-semibold text-white flex-1">Add {words ? 'video models' : video ? 'animators' : 'models'} to this board</span>
        <button type="button" onClick={onClose} aria-label="Close" className="w-10 h-10 rounded-full bg-white/10 flex items-center justify-center text-white/70"><X size={16} /></button>
      </div>
      <span className="text-[13px] text-white/50">They draw the same rows with the same seeds, so they line up with the rest.</span>
      {offer.length === 0 ? <span className="text-[13px] text-white/45">Every installed model is already on this board.</span> : (
        <div className="grid gap-2" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(170px, 1fr))' }}>
          {offer.map(st => {
            const on = chosen.includes(st.id)
            return (
              <button key={st.id} type="button" onClick={() => setChosen(c => on ? c.filter(x => x !== st.id) : [...c, st.id])}
                className={`min-h-[48px] rounded-xl px-3 text-left text-[14px] font-semibold border ${on ? 'bg-pink-500/20 border-pink-400/45 text-white' : 'bg-white/5 border-transparent text-white/65'}`}>
                {on && <Check size={14} className="inline mr-1.5" />}{styleName(st)}
              </button>
            )
          })}
        </div>
      )}
      {error && <span className="text-[13px] text-red-300">{error}</span>}
      <button type="button" disabled={chosen.length === 0 || busy}
        onClick={async () => { setBusy(true); try { await onAdd(chosen) } catch (err) { setError(err instanceof Error ? err.message : 'could not add them'); setBusy(false) } }}
        className={`h-12 rounded-xl text-[14px] font-semibold ${chosen.length ? 'bg-pink-500/30 border border-pink-400/45 text-white' : 'bg-white/5 text-white/30'}`}>
        Add {chosen.length || ''} and {video ? 'animate' : 'draw'} {chosen.length * board.rows.length || ''} {video ? 'clips' : 'pictures'}
      </button>
    </div>
  )
}
