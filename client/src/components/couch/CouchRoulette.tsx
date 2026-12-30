// "Pick for us": a reel of posters that spins and lands on one.
//
// The server says what may come up (couchPool): the unfinished films and
// shows on the Watch/Play list and, with Seerr, what is trending this week.
// The pick itself is made here with Math.random, unless the assistant already
// made it (`land`), in which case the reel lands on that one so the screen and
// what she said agree.
//
// The reel is one long strip of the pool repeated, moved with a single CSS
// transform transition that decelerates. A transform is the one thing a Pi's
// GPU animates for free; anything that re-renders per frame would stutter
// there. Reduced motion skips straight to the answer.

import { useEffect, useMemo, useRef, useState } from 'react'
import { Dices, Loader2 } from 'lucide-react'
import { couchApi, posterFor, type CouchPick, type PickFrom } from '../../hooks/useCouch'
import { PickCard, type PlayTarget } from './PickCard'

const CARD_W = 132
const GAP = 12
const STEP = CARD_W + GAP
const LAPS = 5
const SPIN_MS = 3600

function Poster({ p }: { p: CouchPick }) {
  const [broken, setBroken] = useState(false)
  const src = broken ? null : posterFor(p)
  return (
    <div
      className="shrink-0 rounded-2xl overflow-hidden bg-white/5 border border-white/10 flex items-center justify-center text-center"
      style={{ width: CARD_W, height: CARD_W * 1.5 }}
    >
      {src
        ? <img src={src} alt="" className="w-full h-full object-cover" draggable={false} onError={() => setBroken(true)} />
        : <span className="px-2 text-[15px] text-white/70 leading-tight">{p.title}</span>}
    </div>
  )
}

const FROM: { id: PickFrom; label: string }[] = [
  { id: 'both', label: 'Everything' },
  { id: 'list', label: 'Our list' },
  { id: 'trending', label: 'Trending' },
]

export function CouchRoulette({ autoSpin, onTouch, tv }: {
  /** Spin once as soon as the pool is in (opened by "pick something for us"). */
  autoSpin?: { from: PickFrom; land?: CouchPick; seq: number }
  onTouch: () => void
  tv: PlayTarget | null
}) {
  const [from, setFrom] = useState<PickFrom>(autoSpin?.from ?? 'both')
  const [result, setResult] = useState<{ from: PickFrom; pool: CouchPick[]; trending: boolean } | { from: PickFrom; error: string } | null>(null)
  // Where the reel is: the index under the pointer, and whether it is moving there.
  const [reel, setReel] = useState<{ at: number; moving: boolean; landed: CouchPick | null }>({ at: 0, moving: false, landed: null })
  const [landUsed, setLandUsed] = useState(false)
  const [width, setWidth] = useState(600)
  const wrapRef = useRef<HTMLDivElement>(null)
  const spunFor = useRef<number | null>(null)

  useEffect(() => {
    const el = wrapRef.current
    if (!el) return
    const ro = new ResizeObserver(() => setWidth(el.clientWidth))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  useEffect(() => {
    let cancelled = false
    couchApi.pool(from)
      .then(r => { if (!cancelled) setResult({ from, pool: r.pool, trending: r.trending }) })
      .catch(e => { if (!cancelled) setResult({ from, error: e instanceof Error ? e.message : String(e) }) })
    return () => { cancelled = true }
  }, [from])

  const current = result && result.from === from ? result : null
  const pool = current && 'pool' in current ? current.pool : null
  const error = current && 'error' in current ? current.error : null
  const trending = current && 'pool' in current ? current.trending : true
  const land = !landUsed ? autoSpin?.land : undefined

  // A spoken pick lands on what she named, even if the pool here differs a little.
  const reelPool = useMemo(() => {
    if (!pool) return []
    return land && !pool.some(p => p.id === land.id) ? [...pool, land] : pool
  }, [pool, land])
  const strip = useMemo(() => Array.from({ length: LAPS + 2 }, () => reelPool).flat(), [reelPool])
  // Parked on the second lap, so there are posters on both sides of the pointer.
  const at = reelPool.length && reel.at < reelPool.length ? reel.at + reelPool.length : reel.at
  const offset = width / 2 - (at * STEP + CARD_W / 2)

  const spin = () => {
    if (!reelPool.length || reel.moving) return
    onTouch()
    const i = land ? Math.max(0, reelPool.findIndex(p => p.id === land.id)) : Math.floor(Math.random() * reelPool.length)
    if (land) setLandUsed(true)
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    // Back to the first lap without animating, then run LAPS laps forward.
    setReel({ at: reel.at % reelPool.length, moving: false, landed: null })
    requestAnimationFrame(() => requestAnimationFrame(() => {
      setReel({ at: LAPS * reelPool.length + i, moving: !reduce, landed: null })
      window.setTimeout(() => setReel({ at: LAPS * reelPool.length + i, moving: false, landed: reelPool[i]! }), reduce ? 50 : SPIN_MS + 80)
    }))
  }

  // Opened by the voice tool: spin once the pool is here.
  useEffect(() => {
    if (!autoSpin || !reelPool.length || spunFor.current === autoSpin.seq) return
    spunFor.current = autoSpin.seq
    const t = window.setTimeout(spin, 250)
    return () => window.clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoSpin?.seq, reelPool])

  const landed = reel.landed
  const spinning = reel.moving

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center gap-2 flex-wrap">
        {FROM.filter(f => trending || f.id === 'list').map(f => (
          <button
            key={f.id}
            type="button"
            onClick={() => { onTouch(); setFrom(f.id); setReel({ at: 0, moving: false, landed: null }) }}
            className={`h-11 px-4 rounded-full text-[16px] border transition-colors ${from === f.id ? 'bg-[#e5a00d] text-black border-transparent font-semibold' : 'bg-white/5 text-white/80 border-white/10 active:bg-white/15'}`}
          >{f.label}</button>
        ))}
      </div>

      <div ref={wrapRef} className="relative overflow-hidden rounded-3xl bg-black/30 border border-white/10 py-4" style={{ height: CARD_W * 1.5 + 32 }}>
        {pool === null && !error && (
          <div className="absolute inset-0 flex items-center justify-center text-white/60 text-[16px] gap-2"><Loader2 className="animate-spin" size={18} /> Gathering ideas…</div>
        )}
        {error && <div className="absolute inset-0 flex items-center justify-center text-[16px] text-red-300 px-6 text-center">{error}</div>}
        {pool && !reelPool.length && (
          <div className="absolute inset-0 flex items-center justify-center text-[16px] text-white/60 px-6 text-center">
            {from === 'trending' ? 'Nothing trending came back.' : 'Nothing unfinished on the Watch/Play list to pick from.'}
          </div>
        )}
        <div
          className="flex absolute top-4 left-0 will-change-transform"
          style={{
            gap: GAP,
            transform: `translate3d(${offset}px,0,0)`,
            transition: spinning ? `transform ${SPIN_MS}ms cubic-bezier(0.12, 0.8, 0.18, 1)` : 'none',
          }}
        >
          {strip.map((p, i) => <Poster key={`${p.id}-${i}`} p={p} />)}
        </div>
        {/* The pointer: the poster under it is the pick. */}
        {reelPool.length > 0 && (
          <div className="pointer-events-none absolute inset-y-2 left-1/2 -translate-x-1/2 rounded-[20px] border-[3px] border-[#e5a00d] shadow-[0_0_30px_#e5a00d66]" style={{ width: CARD_W + 10 }} />
        )}
        <div className="pointer-events-none absolute inset-y-0 left-0 w-16 bg-gradient-to-r from-black/70 to-transparent" />
        <div className="pointer-events-none absolute inset-y-0 right-0 w-16 bg-gradient-to-l from-black/70 to-transparent" />
      </div>

      {!landed && (
        <button
          type="button"
          onClick={spin}
          disabled={!reelPool.length || spinning}
          className="h-14 rounded-2xl bg-[#e5a00d] text-black text-[18px] font-semibold flex items-center justify-center gap-2 active:scale-[0.98] disabled:opacity-50"
        >
          <Dices size={22} /> {spinning ? 'Spinning…' : reelPool.length ? `Spin · ${reelPool.length} ideas` : 'Spin'}
        </button>
      )}

      {landed && <PickCard key={landed.id} pick={landed} tv={tv} onTouch={onTouch} onAgain={spin} />}
    </div>
  )
}
