// Settings → Check-ins: when the assistant may speak first, about what, and a
// log of everything she said on her own and why.

import { useCallback, useEffect, useState } from 'react'
import { onServerEvent } from '../hooks/useServerEvents'
import { Card, Hint, PageIntro, Section, SwitchRow } from './settings/ui'
import { DoorbellSettings } from './DoorbellSettings'

type Level = 'off' | 'important' | 'helpful'
interface Settings {
  level: Level; quietFrom: string; quietTo: string; sayNames: boolean
  minGapMin: number; arrivalAfterMin: number; breakAfterMin: number; meetingLeadMin: number
  sources: { calendar: boolean; tasks: boolean; mail: boolean; claude: boolean; weather: boolean; breaks: boolean }
  snoozeUntil: string | null
  timeZone?: string
}
interface LogEntry { at: number; source: string; text: string; why: string; outcome: string; note?: string }
interface View {
  settings: Settings
  status: { ok: boolean; why: string }
  urgentStatus: { ok: boolean; why: string }
  there: { there: boolean; how: string }
  timeZone?: string
  localTime?: string
  log: LogEntry[]
}

const LEVELS: { id: Level; label: string; about: string }[] = [
  { id: 'off',       label: 'Off',       about: 'She only speaks when spoken to.' },
  { id: 'important', label: 'Important', about: 'Welcome back with what is new (in rest mode too), meeting heads-ups, Claude waiting on you.' },
  { id: 'helpful',   label: 'Helpful',   about: 'Also break suggestions, rain warnings, and "anything I can do?" when there is nothing to report.' },
]

const OUTCOME_WORDS: Record<string, string> = {
  said: 'said', shown: 'shown silently', expired: 'expired', busy: 'skipped, screen in use', dropped: 'dropped',
}

const deviceTz = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone } catch { return '' } })()
const hhmm = (h: number) => `${String(((h % 24) + 24) % 24).padStart(2, '0')}:00`
const hourOf = (s: string) => Number(s.slice(0, 2))
/** A reply that is a view, not an error body (a 429 from the rate limiter is JSON too). */
const isView = (v: unknown): v is View => !!v && typeof v === 'object' && 'settings' in v && 'status' in v
const asView = (r: Response) => r.json().then((v: unknown) => { if (!r.ok || !isView(v)) throw new Error(`HTTP ${r.status}`); return v })

const time = (t: number) => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
const day = (t: number) => new Date(t).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })

function Stepper({ label, value, unit, step, min, max, onChange }: {
  label: string; value: number; unit: string; step: number; min: number; max: number; onChange: (v: number) => void
}) {
  const b = 'w-11 h-11 rounded-xl bg-white/10 text-white text-xl active:bg-white/20 disabled:opacity-30'
  return (
    <div className="flex items-center justify-between gap-3 py-2">
      <span className="text-white/85 text-[15px]">{label}</span>
      <span className="flex items-center gap-2">
        <button type="button" className={b} disabled={value <= min} onClick={() => onChange(Math.max(min, value - step))}>−</button>
        <span className="w-24 text-center text-white text-[15px] tabular-nums">{unit === ':00' ? hhmm(value) : value === 0 && min === 0 ? 'Never' : `${value} ${unit}`}</span>
        <button type="button" className={b} disabled={value >= max} onClick={() => onChange(Math.min(max, value + step))}>+</button>
      </span>
    </div>
  )
}

export function CheckInsTab() {
  const [view, setView] = useState<View | null>(null)
  const [error, setError] = useState('')
  const [trying, setTrying] = useState(false)

  const load = useCallback(() => {
    fetch('/api/nudges').then(asView).then(v => { setView(v); setError('') })
      .catch(() => setError('Could not reach the dashboard server.'))
  }, [])
  useEffect(() => { load(); return onServerEvent('nudges', raw => { if (isView(raw)) setView(raw) }) }, [load])
  // The "right now" line moves with the clock and the sensor, not only with changes.
  useEffect(() => { const t = setInterval(load, 30_000); return () => clearInterval(t) }, [load])

  const save = (patch: Partial<Settings>) => {
    if (view) setView({ ...view, settings: { ...view.settings, ...patch, sources: { ...view.settings.sources, ...(patch.sources ?? {}) } } })
    fetch('/api/nudges/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) })
      .then(asView).then(v => setView(v)).catch(() => setError('Could not save.'))
  }
  const snooze = (minutes: number) =>
    fetch('/api/nudges/snooze', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ minutes }) })
      .then(asView).then(v => setView(v)).catch(() => setError('Could not save.'))
  const tryOne = () => {
    setTrying(true)
    fetch('/api/nudges/test', { method: 'POST' }).catch(() => setError('Could not start one.')).finally(() => setTimeout(() => setTrying(false), 3000))
  }

  if (!view) return <p className="text-white/40 text-sm text-center py-10">{error || 'Loading…'}</p>
  const s = view.settings
  const src = (k: keyof Settings['sources'], on: boolean) => save({ sources: { ...s.sources, [k]: on } })

  return (
    <div className="space-y-6 max-w-lg mx-auto pb-4">
      <PageIntro>
        When the assistant may speak first. She only does when the desk sensor sees you (or the screen was just touched),
        waits while you are using the screen, and says counts rather than contents: never who an email is from or what it says.
      </PageIntro>
      {error && <Hint tone="error">{error}</Hint>}

      <Section title="How often">
        <Card className="p-2">
          <div className="grid grid-cols-3 gap-1.5">
            {LEVELS.map(l => (
              <button key={l.id} type="button" onClick={() => save({ level: l.id })}
                className={`min-h-12 rounded-xl text-[15px] font-medium ${s.level === l.id ? 'bg-cyan-500/75 text-white' : 'bg-white/[0.06] text-white/75 active:bg-white/15'}`}>
                {l.label}
              </button>
            ))}
          </div>
          <p className="text-white/55 text-[13.5px] px-2 pt-2.5 pb-1 leading-relaxed">{LEVELS.find(l => l.id === s.level)?.about}</p>
        </Card>
      </Section>

      <Section title="Right now">
        <Card className="p-4 space-y-3">
          <p className={`text-[15px] ${view.status.ok ? 'text-emerald-300' : 'text-white/80'}`}>
            {view.status.ok ? 'She can check in.' : view.status.why}
          </p>
          {!view.status.ok && view.urgentStatus.ok && <Hint>Urgent ones (a meeting about to start) can still come through.</Hint>}
          <Hint>Presence: {view.there.how}.</Hint>
          {view.timeZone && <Hint>Her clock: {view.localTime} ({view.timeZone.replace(/_/g, ' ')}), which is what quiet hours go by.</Hint>}
          <div className="flex flex-wrap gap-2">
            {s.snoozeUntil
              ? <button type="button" onClick={() => void snooze(0)} className="min-h-11 px-4 rounded-xl bg-white/10 text-white text-[14px] active:bg-white/20">Lift the snooze (until {time(Date.parse(s.snoozeUntil))})</button>
              : [30, 60, 180].map(m => (
                  <button key={m} type="button" onClick={() => void snooze(m)} className="min-h-11 px-4 rounded-xl bg-white/10 text-white text-[14px] active:bg-white/20">
                    Quiet for {m < 60 ? `${m} min` : `${m / 60} h`}
                  </button>
                ))}
            <button type="button" disabled={trying} onClick={tryOne} className="min-h-11 px-4 rounded-xl bg-cyan-500/30 text-cyan-50 text-[14px] active:bg-cyan-500/45 disabled:opacity-50">
              {trying ? 'Speaking on the kiosk…' : 'Try one now'}
            </button>
          </div>
          <Hint>Or say "not now", "be quiet for an hour" or "stop checking in".</Hint>
        </Card>
      </Section>

      <Section title="What she brings up">
        <div className="space-y-2">
          <SwitchRow title="Calendar" description="The next event when you come back, and a heads-up before it starts." on={s.sources.calendar} onChange={v => src('calendar', v)} />
          <SwitchRow title="Tasks" description="How many of your Notion tasks are overdue or due today." on={s.sources.tasks} onChange={v => src('tasks', v)} />
          <SwitchRow title="Mail" description="How many unread emails are in Primary. Only the number." on={s.sources.mail} onChange={v => src('mail', v)} />
          <SwitchRow title="Claude" description="Which computer has a Claude session waiting for your answer." on={s.sources.claude} onChange={v => src('claude', v)} />
          <SwitchRow title="Rain" description="Rain likely in the next three hours (Helpful only)." on={s.sources.weather} onChange={v => src('weather', v)} />
          <SwitchRow title="Breaks" description="A break suggestion after a long stretch at the desk, in work mode (Helpful only). Skipped while the focus timer runs." on={s.sources.breaks} onChange={v => src('breaks', v)} />
        </div>
      </Section>

      <Section title="Privacy">
        <SwitchRow title="Say event names out loud"
          description={'Off: "something on your calendar at 3 PM" instead of the title, for when others are in the room.'}
          on={s.sayNames} onChange={v => save({ sayNames: v })} />
      </Section>

      <Section title="Time zone" description="Quiet hours, good morning and meeting times go by this clock.">
        <Card className="p-4 space-y-3">
          <div className="flex flex-wrap gap-2">
            {[
              { id: '', label: `Auto${!s.timeZone && view.timeZone ? ` (${view.timeZone.replace(/_/g, ' ')})` : ''}` },
              ...[deviceTz, 'America/Mexico_City', 'America/New_York', 'America/Los_Angeles', 'Europe/Madrid']
                .filter((z, i, all): z is string => !!z && all.indexOf(z) === i)
                .map(z => ({ id: z, label: z === deviceTz ? `This device (${z.replace(/_/g, ' ')})` : z.replace(/_/g, ' ') })),
            ].map(o => {
              const on = (s.timeZone ?? '') === o.id
              return (
                <button key={o.id || 'auto'} type="button" onClick={() => save({ timeZone: o.id })}
                  className={`min-h-11 px-4 rounded-xl text-[14px] ${on ? 'bg-cyan-500/35 text-cyan-50' : 'bg-white/10 text-white active:bg-white/20'}`}>
                  {o.label}
                </button>
              )
            })}
          </div>
          <Hint>Auto uses the zone the screens report. Pick one if the kiosk's own clock is on UTC.</Hint>
        </Card>
      </Section>

      <Section title="Timing">
        <Card className="px-4 py-2">
          <Stepper label="Quiet from" value={hourOf(s.quietFrom)} unit=":00" step={1} min={0} max={23} onChange={h => save({ quietFrom: hhmm(h) })} />
          <Stepper label="Quiet until" value={hourOf(s.quietTo)} unit=":00" step={1} min={0} max={23} onChange={h => save({ quietTo: hhmm(h) })} />
          <Stepper label="Between check-ins" value={s.minGapMin} unit="min" step={5} min={5} max={240} onChange={v => save({ minGapMin: v })} />
          <Stepper label="Welcome back after" value={s.arrivalAfterMin} unit="min" step={5} min={5} max={720} onChange={v => save({ arrivalAfterMin: v })} />
          <Stepper label="Meeting heads-up" value={s.meetingLeadMin} unit="min" step={5} min={0} max={60} onChange={v => save({ meetingLeadMin: v })} />
          <Stepper label="Break after" value={s.breakAfterMin} unit="min" step={15} min={0} max={480} onChange={v => save({ breakAfterMin: v })} />
        </Card>
      </Section>

      <DoorbellSettings />

      <Section title="What she said" description="Every check-in, and why it came up. Kept on the server only, the last 60.">
        <Card className="divide-y divide-white/5">
          {view.log.length === 0 && <p className="text-white/45 text-[14px] p-4">Nothing yet.</p>}
          {view.log.map((e, i) => (
            <div key={i} className="p-4">
              <p className="text-white/85 text-[14.5px] leading-snug">{e.text}</p>
              <p className="text-white/40 text-[12.5px] mt-1.5">
                {day(e.at)} {time(e.at)} · {OUTCOME_WORDS[e.outcome] ?? e.outcome}{e.note ? ` (${e.note})` : ''} · {e.why}
              </p>
            </div>
          ))}
        </Card>
      </Section>
    </div>
  )
}
