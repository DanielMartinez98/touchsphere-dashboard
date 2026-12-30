// Settings → Drawing → Picture of the day. What the overnight painter does
// (server/src/daily-picture.ts), which models it may use, and what the Keep /
// Skip taps have said about them so far.

import { useState } from 'react'
import { Card, Hint, Section, SwitchRow } from './settings/ui'
import { btn } from './settings/buttons'
import { dailyActions, useDailyPicture, type DailyEntry } from '../hooks/useDailyPicture'
import type { ImageStyle } from '../hooks/useImages'

const HOURS = [1, 2, 3, 4, 5, 6]
const DIMS: { v: number; label: string }[] = [
  { v: 0.25, label: 'Light' }, { v: 0.45, label: 'Medium' }, { v: 0.65, label: 'Dark' },
]

const hourText = (h: number) => `${h % 12 === 0 ? 12 : h % 12} ${h < 12 ? 'AM' : 'PM'}`

function statusLine(t: DailyEntry | null, waiting: string): string {
  if (!t) return waiting ? `Waiting: ${waiting}.` : 'Nothing painted today yet.'
  if (t.status === 'drawing') return `Drawing today’s with ${t.styleLabel}…`
  if (t.status === 'failed') return `Today’s did not work: ${t.error ?? 'failed'}.`
  if (t.verdict === 'kept') return `Today’s (${t.styleLabel}) was kept.`
  if (t.verdict === 'skipped') return `Today’s (${t.styleLabel}) was skipped; the last kept one is showing.`
  return `Today’s is up, by ${t.styleLabel}. Keep or skip it on the rest screen.`
}

export function DailyPictureSettings({ styles }: { styles: ImageStyle[] }) {
  const { view, error } = useDailyPicture()
  const [note, setNote] = useState('')
  const [painting, setPainting] = useState(false)
  if (!view) {
    return (
      <Section title="Picture of the day">
        <Hint tone={error ? 'error' : 'plain'}>{error ? `Could not load it: ${error}` : 'Loading…'}</Hint>
      </Section>
    )
  }
  const s = view.settings
  const drawing = styles.filter(st => !st.edits && !st.upscales && !st.animates && !(st.missing?.length))
  const allowed = (id: string) => s.models.length === 0 || s.models.includes(id)
  const toggleModel = (id: string) => {
    const base = s.models.length ? s.models : drawing.map(d => d.id)
    const next = base.includes(id) ? base.filter(x => x !== id) : [...base, id]
    // Every model ticked is the same as "any": store it as empty so new models join by themselves.
    void dailyActions.save({ models: next.length === drawing.length ? [] : next })
  }
  const likeOf = (id: string) => view.likes.find(l => l.style === id)

  return (
    <Section
      title="Picture of the day"
      description={<>Each night from {hourText(s.hour)} ({view.timeZone}), while the picture machine has nothing
        else to do, Draw paints a new backdrop for the rest screen from the day’s weather, the season and
        something you are watching. Keep or skip it on the rest screen; models whose pictures you keep are
        picked more often. Skip also deletes the picture. It goes through your prompt improver like any
        other picture.</>}
    >
      <SwitchRow title="Paint one every night" on={s.on} onChange={on => { void dailyActions.save({ on }) }} />

      <Card className="p-4 space-y-3">
        <p className="text-[14px] text-white/75">{statusLine(view.today, view.waiting)}</p>
        {view.today?.request && <Hint>Asked for: {view.today.request}</Hint>}
        <div className="flex gap-2">
          <button
            type="button"
            disabled={painting}
            onClick={async () => {
              setPainting(true); setNote('')
              const r = await dailyActions.now()
              setPainting(false)
              setNote(r.ok ? 'Started. It shows on the rest screen when it is done.' : `Not started: ${r.why ?? 'unknown'}`)
            }}
            className={`flex-1 ${btn.primary}`}
          >
            {painting ? 'Starting…' : view.today ? 'Paint today’s again' : 'Paint one now'}
          </button>
        </div>
        {note && <Hint>{note}</Hint>}
      </Card>

      <Card className="p-4 space-y-3">
        <p className="text-white/90 text-[15px] font-medium">When</p>
        <div className="flex flex-wrap gap-2">
          {HOURS.map(h => (
            <button key={h} type="button" onClick={() => { void dailyActions.save({ hour: h }) }} className={btn.chip(s.hour === h)}>{hourText(h)}</button>
          ))}
        </div>
        <p className="text-white/90 text-[15px] font-medium pt-1">Shape</p>
        <div className="flex gap-2">
          {(['portrait', 'landscape'] as const).map(sh => (
            <button key={sh} type="button" onClick={() => { void dailyActions.save({ shape: sh }) }} className={btn.chip(s.shape === sh)}>
              {sh === 'portrait' ? 'Upright (the wall)' : 'Wide (a computer)'}
            </button>
          ))}
        </div>
        <p className="text-white/90 text-[15px] font-medium pt-1">How dark behind the cards</p>
        <div className="flex gap-2">
          {DIMS.map(d => (
            <button key={d.v} type="button" onClick={() => { void dailyActions.save({ dim: d.v }) }} className={btn.chip(Math.abs(s.dim - d.v) < 0.01)}>{d.label}</button>
          ))}
        </div>
      </Card>

      <SwitchRow title="The weather" description="Rain, snow, fog or sun, from today’s forecast." on={s.weather} onChange={weather => { void dailyActions.save({ weather }) }} />
      <SwitchRow title="The season" description="And holidays, like New Year’s Eve." on={s.season} onChange={season => { void dailyActions.save({ season }) }} />
      <SwitchRow title="What you are watching" description="A place from the world of something in progress on your Watch/Play list, starred ones first." on={s.watching} onChange={watching => { void dailyActions.save({ watching }) }} />

      <Card className="p-4 space-y-2">
        <p className="text-white/90 text-[15px] font-medium">Models it may use</p>
        <Hint>Ticked models take turns, the ones you keep more often. The numbers are your keeps and skips.</Hint>
        {drawing.length === 0 && <Hint tone="warn">No drawing model is installed on the picture machine.</Hint>}
        {drawing.map(st => {
          const l = likeOf(st.id)
          const on = allowed(st.id)
          return (
            <button
              key={st.id}
              type="button"
              onClick={() => toggleModel(st.id)}
              className="w-full flex items-center gap-3 min-h-[48px] px-2 rounded-xl active:bg-white/5 text-left"
            >
              <span className={`w-6 h-6 rounded-md border flex items-center justify-center text-[14px] ${on ? 'bg-violet-500/80 border-violet-300/60 text-white' : 'border-white/25 text-transparent'}`}>✓</span>
              <span className="flex-1 min-w-0 text-[15px] text-white/85 truncate">{st.label}</span>
              <span className="text-[14px] text-white/55 tabular-nums">
                {l ? `${l.kept} kept · ${l.skipped} skipped` : 'not shown yet'}
              </span>
            </button>
          )
        })}
      </Card>

      {view.history.some(h => h.status === 'ready' && h.verdict !== 'skipped' && h.file) && (
        <Card className="p-4 space-y-2">
          <p className="text-white/90 text-[15px] font-medium">Recent nights</p>
          <div className="grid grid-cols-4 gap-2">
            {view.history.filter(h => h.status === 'ready' && h.verdict !== 'skipped' && h.file).slice(0, 8).map(h => (
              <div key={h.day} className="space-y-1">
                <img src={`/api/image/file/${h.file}`} alt="" className="w-full aspect-[2/3] object-cover rounded-lg bg-white/5" />
                <p className="text-[12px] text-white/55 truncate">{h.day.slice(5)} · {h.verdict === 'kept' ? 'kept' : 'no answer'}</p>
              </div>
            ))}
          </div>
        </Card>
      )}
    </Section>
  )
}
