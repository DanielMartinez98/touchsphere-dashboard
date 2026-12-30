// TouchSphere Wrapped — the year, one slide at a time, told by the assistant.
//
// Stories-style: bars at the top, tap the right side for the next slide and the
// left for the one before, hold to pause. On the wall the middle of each slide
// is see-through so Miku stays on screen and acts out each one (a cue per
// slide; the finale is her dance with the party lights), and she reads each
// slide out unless the voice is switched off. A slide moves on once she has
// finished speaking, or after a few seconds when she is not speaking.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Pause, Play, RotateCcw, Volume2, VolumeX, X } from 'lucide-react'
import { closeWrapped, useWrappedData, useWrappedTarget } from '../../hooks/useWrapped'
import { dispatchCue } from '../../utils/avatarCues'
import { getMuted } from '../../hooks/useMuted'
import { buildSlides, money, MON, type Slide, type Stat } from './slides'

const SILENT_MS = 7000
const AFTER_SPEECH_MS = 1400
const MAX_SLIDE_MS = 30_000
const VOICE_KEY = 'wrapped.voice'

export interface WrappedVoice {
  speak: (text: string) => Promise<boolean>
  stop: () => void
  speaking: boolean
}

export function WrappedOverlay({ voice, companion }: { voice: WrappedVoice; companion: boolean }) {
  const target = useWrappedTarget()
  if (!target) return null
  return createPortal(<Player key={target.seq} year={target.year} voice={voice} companion={companion} />, document.body)
}

function Player({ year, voice, companion }: { year: number; voice: WrappedVoice; companion: boolean }) {
  const { data, error } = useWrappedData(year)
  const slides = useMemo(() => (data ? buildSlides(data) : []), [data])
  const [i, setI] = useState(0)
  const [paused, setPaused] = useState(false)
  const [narrate, setNarrate] = useState<boolean>(() => {
    const saved = localStorage.getItem(VOICE_KEY)
    return saved === null ? !companion : saved === '1'
  })
  const [portrait, setPortrait] = useState(() => window.innerHeight > window.innerWidth)
  useEffect(() => {
    const on = () => setPortrait(window.innerHeight > window.innerWidth)
    window.addEventListener('resize', on)
    return () => window.removeEventListener('resize', on)
  }, [])
  // On the wall, Miku (or the sphere) is in the middle of the screen: leave her room.
  const seeThrough = !companion && portrait && window.innerWidth >= 600

  const slide = slides[i]
  const voiceRef = useRef(voice)
  useEffect(() => { voiceRef.current = voice })
  const spokeRef = useRef(false)
  const heardRef = useRef(false)

  const go = useCallback((to: number) => {
    voiceRef.current.stop()
    setI(Math.max(0, Math.min(slides.length - 1, to)))
  }, [slides.length])
  const close = useCallback(() => { voiceRef.current.stop(); closeWrapped() }, [])

  // A slide comes up: Miku acts it, and says it.
  useEffect(() => {
    if (!slide) return
    spokeRef.current = false
    heardRef.current = false
    slide.cue.forEach((c, k) => setTimeout(() => dispatchCue(c), 250 + k * 900))
    if (narrate && !getMuted()) {
      const text = slide.say.replace(/\[[a-z ]+\]\s*/gi, '')
      // Starting a line while the last one is still being cut off can be
      // refused; one short retry covers that.
      const t = setTimeout(() => {
        voiceRef.current.speak(text).then(ok => {
          if (ok) { spokeRef.current = true; return }
          setTimeout(() => voiceRef.current.speak(text).then(again => { spokeRef.current = again }), 600)
        })
      }, 350)
      return () => clearTimeout(t)
    }
  }, [slide, narrate])

  // When she started speaking and then stopped, the slide has been said.
  useEffect(() => { if (voice.speaking) heardRef.current = true }, [voice.speaking])

  // Moving on.
  useEffect(() => {
    if (!slide || paused || slide.finale) return
    const started = Date.now()
    const id = setInterval(() => {
      const age = Date.now() - started
      const speaking = narrate && !getMuted()
      const done = speaking
        ? (heardRef.current && !voiceRef.current.speaking && age > 2500) || age > MAX_SLIDE_MS || (!spokeRef.current && age > SILENT_MS + 2000)
        : age > SILENT_MS
      if (done) { clearInterval(id); setTimeout(() => setI(n => Math.min(slides.length - 1, n + 1)), speaking && heardRef.current ? AFTER_SPEECH_MS : 0) }
    }, 250)
    return () => clearInterval(id)
  }, [slide, paused, narrate, slides.length])

  // Keys on a computer.
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (e.key === 'ArrowRight' || e.key === ' ') { e.preventDefault(); go(i + 1) }
      else if (e.key === 'ArrowLeft') go(i - 1)
      else if (e.key === 'Escape') close()
    }
    window.addEventListener('keydown', on)
    return () => window.removeEventListener('keydown', on)
  }, [i, go, close])

  useEffect(() => () => voiceRef.current.stop(), [])

  const toggleVoice = () => {
    const next = !narrate
    setNarrate(next)
    localStorage.setItem(VOICE_KEY, next ? '1' : '0')
    if (!next) voiceRef.current.stop()
  }

  const [c1, c2] = slide?.colors ?? ['#7c3aed', '#ec4899']
  const background = seeThrough
    ? `linear-gradient(180deg, ${c1} 0%, ${c1} 30%, ${c1}cc 36%, ${c1}33 44%, #00000000 50%, #00000000 60%, ${c2}40 66%, ${c2}e6 72%, ${c2} 77%, ${c2} 100%)`
    : `radial-gradient(120% 80% at 0% 0%, ${c1} 0%, transparent 60%), radial-gradient(120% 80% at 100% 100%, ${c2} 0%, transparent 60%), #0b0716`

  // Hold to pause, tap a side to move.
  const press = useRef<{ t: number; x: number } | null>(null)
  const onDown = (e: React.PointerEvent) => { press.current = { t: Date.now(), x: e.clientX } }
  const onUp = (e: React.PointerEvent) => {
    const p = press.current
    press.current = null
    if (!p || slide?.finale) return
    if (Date.now() - p.t > 500) return   // that was a hold
    if (e.clientX < window.innerWidth * 0.3) go(i - 1)
    else go(i + 1)
  }

  return (
    <div className="fixed inset-0 z-[9350] text-white select-none overflow-hidden transition-[background] duration-700"
         style={{ background, paddingTop: 'env(safe-area-inset-top)', paddingBottom: 'env(safe-area-inset-bottom)' }}
         role="dialog" aria-label={`Your ${year} Wrapped`}>
      {/* Progress bars and the controls */}
      <div className="absolute top-0 inset-x-0 z-20 px-4 pt-[calc(0.75rem+env(safe-area-inset-top))] flex flex-col gap-3">
        <div className="flex gap-1">
          {slides.map((s, k) => (
            <div key={s.id} className="h-1 flex-1 rounded-full bg-white/25 overflow-hidden">
              <div className={`h-full bg-white ${k < i ? 'w-full' : k === i ? 'wrap-bar' : 'w-0'}`}
                   style={k === i ? { animationDuration: `${narrate ? 14 : SILENT_MS / 1000}s`, animationPlayState: paused ? 'paused' : 'running' } : undefined} />
            </div>
          ))}
        </div>
        <div className="flex items-center gap-2">
          <span className="text-[14px] font-semibold tracking-wide text-white/80">Wrapped {year}</span>
          <span className="ml-auto" />
          <RoundButton label={narrate ? 'Voice on' : 'Voice off'} onClick={toggleVoice}>{narrate ? <Volume2 size={20} /> : <VolumeX size={20} />}</RoundButton>
          <RoundButton label={paused ? 'Play' : 'Pause'} onClick={() => setPaused(p => !p)}>{paused ? <Play size={20} /> : <Pause size={20} />}</RoundButton>
          <RoundButton label="Close" onClick={close}><X size={22} /></RoundButton>
        </div>
      </div>

      {!data && !error && <Centered><div className="wrap-pulse text-[22px] font-semibold">Putting your year together…</div></Centered>}
      {error && (
        <Centered>
          <div className="max-w-md text-center px-6">
            <div className="text-[22px] font-semibold">Could not put the year together</div>
            <div className="mt-2 text-[16px] text-white/70">{error}</div>
            <button type="button" onClick={close} className="mt-6 h-12 px-6 rounded-full bg-white text-black font-semibold">Close</button>
          </div>
        </Centered>
      )}

      {slide && (
        <div className="absolute inset-0" onPointerDown={onDown} onPointerUp={onUp} onPointerCancel={() => { press.current = null }}
             onPointerLeave={() => { press.current = null }}>
          <SlideView key={slide.id} slide={slide} seeThrough={seeThrough}
                     onReplay={() => go(0)} onClose={close} />
        </div>
      )}
    </div>
  )
}

function SlideView({ slide, seeThrough, onReplay, onClose }: { slide: Slide; seeThrough: boolean; onReplay: () => void; onClose: () => void }) {
  const hero = (
    <div className="wrap-in flex flex-col gap-3">
      <div className="text-[15px] sm:text-[17px] font-semibold uppercase tracking-[0.18em] text-white/75">{slide.eyebrow}</div>
      <div className="flex items-end gap-5">
        <div className="min-w-0 flex-1">
          {slide.big && (
            <>
              <div className="text-[76px] sm:text-[104px] font-black leading-[0.9] tracking-tight tabular-nums"><CountUp to={slide.big.value} money={slide.big.money} /></div>
              <div className="mt-1 text-[22px] sm:text-[26px] font-bold leading-tight">{slide.big.label}</div>
            </>
          )}
          {slide.headline && <div className={`font-black leading-[0.95] tracking-tight ${slide.headline.length > 18 ? 'text-[44px] sm:text-[60px]' : 'text-[64px] sm:text-[92px]'}`}>{slide.headline}</div>}
        </div>
        {slide.image && <img src={slide.image} alt="" className="wrap-pop shrink-0 w-[120px] sm:w-[160px] aspect-[2/3] object-cover rounded-2xl shadow-2xl shadow-black/50 rotate-3" />}
      </div>
      <div className="text-[19px] sm:text-[22px] leading-snug text-white/90 max-w-[34ch]">{slide.line}</div>
    </div>
  )

  const details = (
    <div className="wrap-in-late flex flex-col gap-3">
      {slide.stats && slide.stats.length > 0 && (
        <div className={`grid gap-2 ${slide.finale ? 'grid-cols-2 sm:grid-cols-3' : slide.stats.length >= 3 ? 'grid-cols-3' : 'grid-cols-2'}`}>
          {slide.stats.map(s => <StatTile key={s.label} stat={s} big={!!slide.finale} />)}
        </div>
      )}
      {slide.months && <Months values={slide.months} label={slide.monthsLabel} />}
      {slide.posters && slide.posters.length > 0 && (
        <div className="flex gap-2 overflow-hidden">
          {slide.posters.map((p, k) => <img key={p} src={p} alt="" className="wrap-pop w-[64px] sm:w-[80px] aspect-[2/3] object-cover rounded-lg shadow-lg" style={{ animationDelay: `${0.4 + k * 0.08}s` }} />)}
        </div>
      )}
      {slide.rows && slide.rows.length > 0 && (
        <div className="rounded-3xl bg-black/30 backdrop-blur-md border border-white/10 divide-y divide-white/10">
          {slide.rows.map(r => (
            <div key={r.name} className="flex items-center gap-3 px-4 py-2.5">
              {r.thumb && <img src={r.thumb} alt="" className="w-8 h-12 rounded object-cover" />}
              <span className="min-w-[40%] flex-1 truncate text-[17px] font-semibold">{r.name}</span>
              <span className="min-w-0 max-w-[60%] truncate text-right text-[16px] text-white/75 tabular-nums">{r.value}</span>
            </div>
          ))}
        </div>
      )}
      {slide.finale && (
        <div className="flex gap-3 pt-1">
          <button type="button" onPointerDown={e => e.stopPropagation()} onPointerUp={e => e.stopPropagation()} onClick={onReplay}
            className="h-14 px-6 rounded-full bg-white/15 border border-white/25 text-[17px] font-semibold flex items-center gap-2 active:scale-95">
            <RotateCcw size={20} />Play again
          </button>
          <button type="button" onPointerDown={e => e.stopPropagation()} onPointerUp={e => e.stopPropagation()} onClick={onClose}
            className="h-14 px-7 rounded-full bg-white text-black text-[17px] font-bold active:scale-95">Done</button>
        </div>
      )}
    </div>
  )

  if (seeThrough) {
    return (
      <div className="absolute inset-0 flex flex-col justify-between px-8 pt-[110px] pb-10">
        <div>{hero}</div>
        <div>{details}</div>
      </div>
    )
  }
  return (
    <div className="absolute inset-0 overflow-y-auto">
      <div className="min-h-full mx-auto max-w-[620px] flex flex-col justify-center gap-8 px-6 pt-[110px] pb-10">
        {hero}
        {details}
      </div>
    </div>
  )
}

function StatTile({ stat, big }: { stat: Stat; big: boolean }) {
  return (
    <div className="rounded-3xl bg-black/30 backdrop-blur-md border border-white/10 px-4 py-3">
      <div className={`${big ? 'text-[34px]' : 'text-[28px]'} font-black leading-none tabular-nums`}><CountUp to={stat.value} money={stat.money} /></div>
      <div className="mt-1 text-[14px] text-white/75 leading-tight">{stat.label}</div>
    </div>
  )
}

function Months({ values, label }: { values: number[]; label?: string }) {
  const max = Math.max(1, ...values)
  const best = values.indexOf(max)
  return (
    <div className="rounded-3xl bg-black/30 backdrop-blur-md border border-white/10 px-4 pt-3 pb-2">
      {label && <div className="text-[14px] font-semibold text-white/80 mb-2">{label}</div>}
      <div className="flex items-end gap-1.5 h-[70px]">
        {values.map((v, k) => (
          <div key={k} className="flex-1 flex flex-col items-center justify-end h-full gap-1">
            <div className={`w-full rounded-md wrap-grow ${k === best ? 'bg-white' : 'bg-white/45'}`}
                 style={{ height: `${Math.max(4, (v / max) * 100)}%`, animationDelay: `${0.3 + k * 0.04}s` }} />
          </div>
        ))}
      </div>
      <div className="flex gap-1.5 mt-1">{MON.map((m, k) => <span key={k} className="flex-1 text-center text-[12px] text-white/60">{m}</span>)}</div>
    </div>
  )
}

/** Counts up from zero on entry; whole numbers unless the target has decimals. */
function CountUp({ to, money: currency }: { to: number; money?: string }) {
  const [v, setV] = useState(0)
  useEffect(() => {
    const start = performance.now(), dur = 1100
    let raf = 0
    const step = (t: number) => {
      const p = Math.min(1, (t - start) / dur)
      setV(to * (1 - Math.pow(1 - p, 3)))
      if (p < 1) raf = requestAnimationFrame(step)
    }
    raf = requestAnimationFrame(step)
    return () => cancelAnimationFrame(raf)
  }, [to])
  if (currency) return <>{money(v, currency)}</>
  const decimals = Number.isInteger(to) ? 0 : 1
  return <>{v.toLocaleString(undefined, { minimumFractionDigits: decimals, maximumFractionDigits: decimals })}</>
}

function RoundButton({ label, onClick, children }: { label: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <button type="button" aria-label={label} onClick={onClick}
      className="w-11 h-11 rounded-full bg-black/30 backdrop-blur-md border border-white/15 flex items-center justify-center active:scale-90">
      {children}
    </button>
  )
}

function Centered({ children }: { children: React.ReactNode }) {
  return <div className="absolute inset-0 flex items-center justify-center">{children}</div>
}
