// The Animate sheet's Settings: AniSora's sampling knobs, saved per style
// (image-params.json, the same store as Draw → Advanced), so the voice tool's
// clips and the next tap use them too. Collapsed by default, with the closed
// header listing what is changed: the defaults are the measured ones (8 steps,
// cfg 1, shift 5, the switch after step 3, 768×1152, 5 s shots), and a
// collapsed panel's failure mode is forgetting what you left inside it.
//
// Every knob has an Auto that names the graph's own number, and everything
// heavier than the default says so before anyone waits half an hour for it.

import { useState } from 'react'
import { ChevronDown, RotateCcw } from 'lucide-react'
import { NumberField } from './AdvancedPanel'
import { LIMITS, type SeedMode } from '../../../hooks/useImages'
import { ANIM_RESET, effectiveAnim, type AnimParams } from '../../../hooks/useAnimParams'

const CHIP = 'shrink-0 h-12 px-3.5 rounded-xl border text-[14px] font-semibold whitespace-nowrap active:scale-95 transition'
const ON   = 'bg-pink-500/25 border-pink-400/45 text-white'
const OFF  = 'bg-white/5 border-transparent text-white/65'
const LABEL = 'text-[14px] text-white/80 font-semibold flex items-center gap-2'

/** Short side of a 2:3 frame. 768 is the measured default; above it may not fit a 24 GB card. */
const SIZES = [480, 576, 640, 720, 768, 896, 1024]
const SHOTS = [2, 3, 4, 5]

export default function AnimateSettings({ anim, h3 = false, k6 = false }: { anim: AnimParams; h3?: boolean; k6?: boolean }) {
  const { p, d, samplers, schedulers, save } = anim
  const [open, setOpen] = useState(false)
  const e = effectiveAnim(p, d)
  const changed: string[] = []
  if ((p.steps ?? 0) > 0) changed.push(`${e.steps} steps`)
  if ((p.highSteps ?? 0) > 0) changed.push(`switch at ${e.highSteps}`)
  if ((p.cfg ?? 0) > 0) changed.push(`cfg ${e.cfg}`)
  if ((p.shift ?? 0) > 0) changed.push(`shift ${e.shift}`)
  if (p.sampler) changed.push(p.sampler)
  if (p.scheduler) changed.push(p.scheduler)
  if ((p.videoRes ?? 0) > 0) changed.push(`${e.res}p`)
  if ((p.shotSeconds ?? 0) > 0) changed.push(`${e.shot} s shots`)
  if (p.seedMode !== 'random') changed.push(p.seedMode === 'fixed' ? `seed ${p.seed}` : 'seed +1')

  const chooser = (list: string[], value: string, auto: string, key: 'sampler' | 'scheduler') => (
    <div className="flex gap-2 overflow-x-auto pb-1 -mx-1 px-1">
      <button type="button" onClick={() => void save(key === 'sampler' ? { sampler: '' } : { scheduler: '' })} className={`${CHIP} ${value ? OFF : ON}`}>
        Auto ({auto})
      </button>
      {list.filter(n => n !== auto).map(n => (
        <button key={n} type="button" onClick={() => void save(key === 'sampler' ? { sampler: n } : { scheduler: n })} className={`${CHIP} ${value === n ? ON : OFF}`}>
          {n}
        </button>
      ))}
    </div>
  )

  return (
    <div className="rounded-2xl bg-white/[0.03] border border-hairline">
      <button
        type="button"
        onClick={() => setOpen(o => !o)}
        aria-expanded={open}
        className="w-full min-h-14 px-4 py-2 flex items-center gap-2 text-left active:scale-[0.99] transition"
      >
        <span className="text-[15px] text-white/80 font-semibold">Settings</span>
        <span className="flex-1 min-w-0 text-[13px] text-white/45 truncate">
          {changed.length ? changed.join(' · ') : 'the tested defaults'}
        </span>
        <ChevronDown size={18} className={`text-white/50 transition ${open ? 'rotate-180' : ''}`} />
      </button>

      {open && (
        <div className="px-4 pb-4 flex flex-col gap-5">
          <div className="flex flex-col gap-1.5">
            <div className={LABEL}>Size</div>
            <div className="flex gap-2 overflow-x-auto pb-1 -mx-1 px-1">
              <button type="button" onClick={() => void save({ videoRes: 0 })} className={`${CHIP} ${(p.videoRes ?? 0) > 0 ? OFF : ON}`}>
                Auto ({d.res}p)
              </button>
              {SIZES.filter(n => n !== d.res).map(n => (
                <button key={n} type="button" onClick={() => void save({ videoRes: n })}
                  className={`${CHIP} ${p.videoRes === n ? ON : OFF}`}>{n}p</button>
              ))}
            </div>
            <div className={`text-[13px] ${e.res > 768 ? 'text-amber-300/90' : 'text-white/55'}`}>
              The short side; a portrait at {e.res}p is {e.res}×{Math.round(e.res * 1.5 / 16) * 16}, other shapes keep the same area.
              {e.res > 768 ? ' Bigger than tested: a 5-second shot may not fit in memory, so shorter shots are safer.' : ' Smaller is faster and softer.'}
            </div>
          </div>

          {!h3 && <div className="flex flex-col gap-1.5">
            <div className={LABEL}>Shot length</div>
            <div className="flex flex-wrap gap-2">
              <button type="button" onClick={() => void save({ shotSeconds: 0 })} className={`${CHIP} ${(p.shotSeconds ?? 0) > 0 ? OFF : ON}`}>
                Auto ({d.shotSeconds} s)
              </button>
              {SHOTS.filter(n => n !== d.shotSeconds).map(n => (
                <button key={n} type="button" onClick={() => void save({ shotSeconds: n })}
                  className={`${CHIP} ${p.shotSeconds === n ? ON : OFF}`}>{n} s</button>
              ))}
            </div>
            <div className="text-[13px] text-white/55">
              A longer clip is drawn in pieces of this length, each starting from the last frame of the one before.
              Shorter pieces use less memory but drift more.
            </div>
          </div>}

          <div className="flex flex-col gap-1.5">
            <div className={LABEL}>Seed</div>
            <div className="flex flex-wrap gap-2">
              {(['random', 'fixed', 'increment'] as SeedMode[]).map(m => (
                <button key={m} type="button" onClick={() => void save({ seedMode: m })}
                  className={`${CHIP} ${p.seedMode === m ? ON : OFF}`}>
                  {m === 'random' ? 'New each time' : m === 'fixed' ? 'Keep this one' : 'Count up'}
                </button>
              ))}
            </div>
            {p.seedMode !== 'random' && (
              <NumberField value={p.seed} onChange={v => void save({ seed: v })}
                min={0} max={LIMITS.seed.max} step={1} ariaLabel="Seed" />
            )}
            <div className="text-[13px] text-white/55">Keep one to try a different setting on the same motion.</div>
          </div>

          <div className="flex flex-col gap-1.5">
            <div className={LABEL}>Steps <span className="ml-auto text-[13px] font-normal text-white/45">2–{LIMITS.steps.max}</span></div>
            <NumberField value={p.steps} onChange={v => void save({ steps: v })}
              min={2} max={LIMITS.steps.max} step={1} auto={`Auto (${d.steps})`} ariaLabel="Steps" />
            <div className="text-[13px] text-white/55">{k6
              ? 'Time grows with steps. Kandinsky\'s distilled model is tuned for 10.'
              : h3
              ? 'Time grows with steps. H3 is tuned for 20; the Turbo model for 8.'
              : 'Time grows with steps. 12 measured 42% slower than 8 for no visible gain.'}</div>
          </div>

          {!h3 && <>
          <div className="flex flex-col gap-1.5">
            <div className={LABEL}>Motion steps <span className="ml-auto text-[13px] font-normal text-white/45">1–{e.steps - 1}</span></div>
            <NumberField value={p.highSteps ?? 0} onChange={v => void save({ highSteps: v })}
              min={1} max={Math.max(1, e.steps - 1)} step={1} auto={`Auto (${e.highSteps} of ${e.steps})`} ariaLabel="Motion steps" />
            <div className="text-[13px] text-white/55">
              The steps that lay out the movement, before the rest draw the detail.
              More can mean bigger movement; fewer, a cleaner picture.
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            <div className={LABEL}>Guidance (cfg) <span className="ml-auto text-[13px] font-normal text-white/45">1–{LIMITS.cfg.max}</span></div>
            <NumberField value={p.cfg} onChange={v => void save({ cfg: v })}
              min={1} max={LIMITS.cfg.max} step={0.5} decimals={1} auto={`Auto (${d.cfg})`} ariaLabel="Guidance" />
            <div className={`text-[13px] ${e.cfg > 1 ? 'text-amber-300/90' : 'text-white/55'}`}>
              {e.cfg > 1
                ? 'Above 1 the negative prompt is used too, which doubles every step and the memory. A 5-second shot may not fit; try 3-second shots.'
                : 'AniSora is tuned for 1, where the negative prompt is not used.'}
            </div>
          </div>

          <div className="flex flex-col gap-1.5">
            <div className={LABEL}>Shift <span className="ml-auto text-[13px] font-normal text-white/45">0.5–20</span></div>
            <NumberField value={p.shift ?? 0} onChange={v => void save({ shift: v })}
              min={0.5} max={20} step={0.5} decimals={1} auto={`Auto (${d.shift})`} ariaLabel="Shift" />
            <div className="text-[13px] text-white/55">Higher spends more of the steps on the big shapes, i.e. the movement; lower, on the fine detail.</div>
          </div>
          </>}

          <div className="flex flex-col gap-1.5">
            <div className={LABEL}>Sampler</div>
            {chooser(samplers, p.sampler ?? '', d.sampler, 'sampler')}
          </div>
          <div className="flex flex-col gap-1.5">
            <div className={LABEL}>Scheduler</div>
            {chooser(schedulers, p.scheduler ?? '', d.scheduler, 'scheduler')}
          </div>

          {changed.length > 0 && (
            <button type="button" onClick={() => void save(ANIM_RESET)}
              className={`${CHIP} ${OFF} flex items-center justify-center gap-2`}>
              <RotateCcw size={15} /> Back to the tested defaults
            </button>
          )}
        </div>
      )}
    </div>
  )
}
