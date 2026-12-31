// "Animate" in the viewer: what should move, how long, and go.
//
// Always mounted by the viewer and drawn only while open, so a motion typed
// and then set aside is still there when the sheet is opened again.
//
// It shows in the viewer's own panel, beside or under the picture that becomes
// the first frame. The steps scroll and the button does not: with Settings open
// the sheet is taller than any screen this runs on, and the button says how
// long the clip will take, which is the thing to know before a ten-minute wait.

import { useState } from 'react'
import { Clapperboard, Loader2, Wand2, X } from 'lucide-react'
import { TouchInput } from '../../TouchInput'
import { animateImage, makeVideo, VIDEO_SHAPES, type VideoShape } from '../../../hooks/useImages'
import { animMinutes, animatorLabel, clipLengths, effectiveAnim, isH3, isKandinsky, isOnePass, snapLength, useAnimParams } from '../../../hooks/useAnimParams'
import AnimateSettings from './AnimateSettings'
import { Choices, StepHead, SwitchRow } from './parts'

// Motions the model does well: gestures and expressions, never big moves.
const IDEAS = ['waves at the camera', 'smiles and blinks', 'hair moves in the wind', 'looks to the side']
// Starters for a video from words: one shot, one action, something to hear.
const VIDEO_IDEAS = [
  'a ginger cat plays a tiny piano on a stage, the crowd claps',
  'rain on a neon city street at night, a girl with an umbrella walks past',
  'waves roll onto a beach at sunset, seagulls call',
  'an anime girl turns to the camera and says "good morning!"',
]
export default function AnimateSheet({ open, sourceId, animators, onClose, onStarted }: {
  open: boolean
  /** The first frame, a gallery id. '' makes the video from words alone (only offered with a text-to-video model). */
  sourceId: string
  animators: string[]
  /** Absent where the sheet is a page of its own (Draw's Video tab). */
  onClose?: () => void
  /** The clip's job is queued. */
  onStarted: (jobId: string, motion: string) => void
}) {
  // A chip row appears only if more than one animator is ever installed.
  const [picked, setPicked] = useState('')
  const animator = animators.includes(picked) ? picked : (animators[0] ?? '')
  const [motion, setMotion] = useState('')
  const [seconds, setSeconds] = useState(3)
  const fromText = !sourceId
  const [shape, setShapeState] = useState<VideoShape>(() => {
    try { const v = localStorage.getItem('video.shape'); return v && v in VIDEO_SHAPES ? v as VideoShape : 'landscape' } catch { return 'landscape' }
  })
  const setShape = (v: VideoShape) => { setShapeState(v); try { localStorage.setItem('video.shape', v) } catch { /* per-device nicety only */ } }
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  // On unless turned off on this device, because the motion that works best is
  // not what anyone types first.
  const [improve, setImprove] = useState(() => {
    try { return localStorage.getItem('animate.improve') !== '0' } catch { return true }
  })
  const anim = useAnimParams(open ? animator : '')
  if (!open || !animator) return null

  const h3 = isH3(animator)
  const k6 = isKandinsky(animator)
  const sound = isOnePass(animator)
  const lengths = clipLengths(animator)
  // A length the other model offered snaps to the nearest this one has.
  const secs = snapLength(animator, seconds)
  const e = effectiveAnim(anim.p, anim.d)
  const minutes = animMinutes(e, secs, animator)
  const heavy = e.cfg > 1 || e.res > (k6 ? 528 : 768) || e.steps > (h3 ? 20 : k6 ? 10 : 12)

  const go = async () => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      if (fromText && !motion.trim()) throw new Error('Say what the video should show first.')
      const id = fromText
        ? await makeVideo(motion, animator, secs, shape, improve)
        : await animateImage(sourceId, motion, animator, secs, improve)
      const said = motion.trim() || 'gentle natural motion'
      setMotion('')
      onStarted(id, said)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally { setBusy(false) }
  }

  return (
    <div className="min-h-0 flex-1 flex flex-col" data-keyboard-keep>
      <div className="flex items-center gap-2 px-4 pb-2 shrink-0">
        <Clapperboard size={18} className="text-pink-300" />
        <h3 className="flex-1 text-[17px] font-semibold text-white">{fromText ? 'Make a video from words' : 'Animate this picture'}</h3>
        {onClose && (
          <button type="button" onClick={onClose} aria-label="Close Animate"
            className="w-11 h-11 rounded-full bg-white/10 flex items-center justify-center text-white/70 active:scale-90">
            <X size={18} />
          </button>
        )}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-3 flex flex-col gap-4">
        <div className="flex flex-col gap-2">
          <StepHead n={1}>{fromText ? 'What should the video show?' : 'What should move?'}</StepHead>
          <TouchInput
            value={motion}
            onChange={setMotion}
            multiline
            rows={2}
            placeholder={fromText
              ? (improve ? 'a fox runs through snow' : 'A red fox runs across a snowy field toward the camera, kicking up snow. Low tracking shot. Audio: crunching snow, wind.')
              : (improve ? 'she waves' : 'she raises her right hand and waves it several times, smiling. Static camera.')}
            ariaLabel={fromText ? 'What should the video show' : 'What should move'}
            className="w-full px-4 py-3 rounded-2xl bg-white/10 border border-hairline text-white text-[15px] leading-relaxed placeholder:text-white/40"
          />
          {motion.trim() === '' && (
            <div className="flex gap-2 overflow-x-auto no-scrollbar -mx-4 px-4">
              {(fromText ? VIDEO_IDEAS : IDEAS).map(i => (
                <button key={i} type="button" onClick={() => setMotion(i)}
                  className="shrink-0 h-11 px-3.5 rounded-xl bg-white/5 text-[14px] text-white/70 whitespace-nowrap active:bg-white/15">
                  {i}
                </button>
              ))}
            </div>
          )}
          <span className="text-[13px] text-white/55 leading-snug">
            {fromText
              ? 'Describe one shot: who or what, the one thing that happens, where, and what is heard. Spoken words go in quotes.'
              : k6
              ? 'It makes the sound too: end with "Audio:" and what should be heard, and put spoken words in quotes.'
              : h3
              ? 'Bigger moves and camera moves work, and it makes the sound too: say what should be heard.'
              : 'Gestures and expressions work best. Jumping, walking and camera moves come out weak.'}
          </span>
        </div>

        <div className="flex flex-col gap-2">
          <StepHead n={2}>How long?</StepHead>
          <Choices label="Clip length" value={secs} onChange={setSeconds}
            options={lengths.map(n => ({ id: n, label: `${n} s` }))} />
        </div>

        {fromText && (
          <div className="flex flex-col gap-2">
            <StepHead>Shape</StepHead>
            <Choices label="Video shape" value={shape} onChange={setShape}
              options={(Object.keys(VIDEO_SHAPES) as VideoShape[]).map(id => ({ id, label: VIDEO_SHAPES[id].label }))} />
          </div>
        )}

        {animators.length > 1 && (
          <div className="flex flex-col gap-2">
            <StepHead>Model</StepHead>
            <Choices label="Animator" value={animator} onChange={setPicked}
              options={animators.map(id => ({ id, label: animatorLabel(id) }))} />
          </div>
        )}

        <div className="rounded-2xl bg-white/[0.03] border border-hairline px-4 py-2">
          <SwitchRow
            on={improve}
            onChange={on => {
              setImprove(on)
              try { localStorage.setItem('animate.improve', on ? '1' : '0') } catch { /* per-device nicety only */ }
            }}
            icon={<Wand2 size={15} className={improve ? 'text-pink-300' : 'text-white/45'} />}
            title="Improve my prompt"
            hint={improve
              ? (fromText ? 'Type it simply. It writes the shot out in full, sound included.' : 'Type it simply. It looks at the picture and writes the motion out step by step.')
              : 'Your words are used exactly as typed.'}
          />
        </div>

        <AnimateSettings anim={anim} h3={sound} k6={k6} />
      </div>

      <div className="shrink-0 px-4 pt-2 pb-4 flex flex-col gap-2">
        {error && <div role="alert" className="text-[14px] text-amber-300 leading-snug">{error}</div>}
        <button
          type="button"
          onClick={() => { void go() }}
          disabled={busy}
          className="w-full h-16 rounded-2xl flex flex-col items-center justify-center leading-tight text-white
                     bg-[#4a1a33] border border-pink-400/45 active:scale-[0.98] active:bg-[#5c2040] transition disabled:opacity-50"
        >
          <span className="flex items-center gap-2 text-base font-semibold">
            {busy ? <Loader2 size={20} className="animate-spin" /> : <Clapperboard size={20} />}
            {busy ? 'Adding it…' : fromText ? 'Make the video' : 'Animate it'}
          </span>
          <span className={`text-[13px] mt-0.5 ${heavy ? 'text-amber-300' : 'text-white/65'}`}>
            {secs} seconds, {sound ? 'with sound' : 'no sound'} · takes about {minutes} min
          </span>
        </button>
      </div>
    </div>
  )
}
