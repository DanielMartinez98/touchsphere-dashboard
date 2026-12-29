// The Clock tab: what time it is, what is counting down, a way to start one
// more, and the other cities.
//
// It used to be three layers of tabs deep — the panel's Clock tab, then
// "World Clock | Timers & Stopwatch", then "Timer | Alarm | Stopwatch" — and
// it opened on eight city cards, the first of them a copy of the hub's own
// clock. A running timer was only visible two taps in, under the form that
// makes a new one. Now it is one page, ordered by what someone opening it
// wants: the time, then whatever is running (with a progress bar and a big
// cancel), then the one tool switch, then the cities, which can be chosen.
//
// On a wide screen it is two columns — the clock and the tools on the left,
// the cities on the right — the Draw tab's rule.

import { useMemo, useState } from 'react'
import {
  AlarmClock, Hourglass, Timer as TimerIcon, Globe2, Pencil, X, Plus, Minus, Check, Volume2, BellOff, Sun, Moon,
} from 'lucide-react'
import { useClock } from '../../../hooks/useClock'
import { formatRemaining, formatClock, formatRepeatDays, type TimersApi, type Timer } from '../../../hooks/useTimers'
import { formatStopwatch, type StopwatchApi } from '../../../hooks/useStopwatch'
import { TouchInput } from '../../TouchInput'
import { playStartupSound } from '../../../utils/sound'
import { Card, GhostButton, Section, Segmented } from './parts'
import { loadPref, savePref } from './prefs'

// ── Cities ───────────────────────────────────────────────────────────────────

/** Every city on offer. The list is a choice, so it is short and familiar. */
const CITIES: { label: string; tz: string }[] = [
  { label: 'Los Angeles',  tz: 'America/Los_Angeles' },
  { label: 'Denver',       tz: 'America/Denver' },
  { label: 'Chicago',      tz: 'America/Chicago' },
  { label: 'Mexico City',  tz: 'America/Mexico_City' },
  { label: 'New York',     tz: 'America/New_York' },
  { label: 'Bogotá',       tz: 'America/Bogota' },
  { label: 'São Paulo',    tz: 'America/Sao_Paulo' },
  { label: 'Buenos Aires', tz: 'America/Argentina/Buenos_Aires' },
  { label: 'London',       tz: 'Europe/London' },
  { label: 'Madrid',       tz: 'Europe/Madrid' },
  { label: 'Paris',        tz: 'Europe/Paris' },
  { label: 'Berlin',       tz: 'Europe/Berlin' },
  { label: 'Istanbul',     tz: 'Europe/Istanbul' },
  { label: 'Moscow',       tz: 'Europe/Moscow' },
  { label: 'Cairo',        tz: 'Africa/Cairo' },
  { label: 'Lagos',        tz: 'Africa/Lagos' },
  { label: 'Dubai',        tz: 'Asia/Dubai' },
  { label: 'Mumbai',       tz: 'Asia/Kolkata' },
  { label: 'Bangkok',      tz: 'Asia/Bangkok' },
  { label: 'Singapore',    tz: 'Asia/Singapore' },
  { label: 'Hong Kong',    tz: 'Asia/Hong_Kong' },
  { label: 'Seoul',        tz: 'Asia/Seoul' },
  { label: 'Tokyo',        tz: 'Asia/Tokyo' },
  { label: 'Sydney',       tz: 'Australia/Sydney' },
  { label: 'Auckland',     tz: 'Pacific/Auckland' },
  { label: 'Honolulu',     tz: 'Pacific/Honolulu' },
]
/** The cities the old fixed list showed, so nothing moves for anyone. */
const DEFAULT_ZONES = ['America/New_York', 'Europe/London', 'Europe/Paris', 'Asia/Dubai', 'Asia/Tokyo', 'Australia/Sydney', 'America/Los_Angeles']
const ZONES_KEY = 'time.zones'

function loadZones(): string[] {
  try {
    const raw = localStorage.getItem(ZONES_KEY)
    if (!raw) return DEFAULT_ZONES
    const list = JSON.parse(raw)
    return Array.isArray(list) ? list.filter((z: unknown) => typeof z === 'string' && CITIES.some(c => c.tz === z)) : DEFAULT_ZONES
  } catch { return DEFAULT_ZONES }
}

/** A Date whose local fields read as the wall clock in `tz`. */
function wallClock(now: Date, tz: string): Date {
  return new Date(now.toLocaleString('en-US', { timeZone: tz }))
}

/** "+7 h", "−1 h 30", "Same time". */
function offsetText(minutes: number): string {
  if (minutes === 0) return 'Same time'
  const sign = minutes > 0 ? '+' : '−'
  const a = Math.abs(minutes)
  const h = Math.floor(a / 60), m = a % 60
  return `${sign}${h} h${m ? ` ${m}` : ''}`
}

// ── Steppers ─────────────────────────────────────────────────────────────────

/** − value + for a fingertip. Wraps within [min, max]. */
function Stepper({ value, onChange, min = 0, max, unit }: {
  value: number; onChange: (v: number) => void; min?: number; max: number; unit: string
}) {
  const span = max - min + 1
  const wrap = (v: number) => (((v - min) % span) + span) % span + min
  const btn = 'w-14 h-12 rounded-xl bg-white/10 active:scale-90 active:bg-white/20 text-white flex items-center justify-center transition-transform'
  return (
    <div className="flex flex-col items-center gap-1.5">
      <button type="button" onClick={() => onChange(wrap(value + 1))} aria-label={`More ${unit}`} className={btn}><Plus size={22} /></button>
      <div className="w-16 text-center">
        <span className="text-white font-display text-4xl font-semibold tabular-nums leading-none">{String(value).padStart(2, '0')}</span>
        <div className="text-white/50 text-[13px] mt-1">{unit}</div>
      </div>
      <button type="button" onClick={() => onChange(wrap(value - 1))} aria-label={`Less ${unit}`} className={btn}><Minus size={22} /></button>
    </div>
  )
}

const Colon = () => <span className="text-white/30 text-3xl font-light pb-7">:</span>

// ── Running ──────────────────────────────────────────────────────────────────

function RunningRow({ t, now, onCancel }: { t: Timer; now: number; onCancel: () => void }) {
  const isAlarm = t.kind === 'alarm'
  const remaining = t.fireAt - now
  const done = t.durationMs > 0 ? Math.min(1, Math.max(0, 1 - remaining / t.durationMs)) : 0
  return (
    <div className="flex items-center gap-3 px-4 py-3">
      <span className={`w-10 h-10 shrink-0 rounded-full flex items-center justify-center ${isAlarm ? 'bg-violet-500/20 text-violet-200' : 'bg-yellow-400/15 text-yellow-200'}`}>
        {isAlarm ? <AlarmClock size={19} /> : <Hourglass size={19} />}
      </span>
      <div className="flex-1 min-w-0">
        <div className="flex items-baseline gap-x-2 flex-wrap min-w-0">
          <span className="text-white font-display text-2xl font-semibold tabular-nums whitespace-nowrap">
            {isAlarm ? formatClock(t.fireAt) : formatRemaining(remaining)}
          </span>
          <span className="text-[14px] text-white/55 truncate max-w-full">
            {t.label || (isAlarm ? 'Alarm' : `${formatRemaining(t.durationMs)} timer`)}
            {isAlarm && t.repeatDays?.length > 0 && ` · ${formatRepeatDays(t.repeatDays)}`}
          </span>
        </div>
        {!isAlarm && (
          <div className="mt-1.5 h-1.5 rounded-full bg-white/10 overflow-hidden">
            <div className="h-full rounded-full bg-yellow-300/80 transition-[width] duration-1000 ease-linear" style={{ width: `${done * 100}%` }} />
          </div>
        )}
        {isAlarm && (
          <div className="text-[13px] text-white/45 mt-0.5">in {formatRemaining(remaining)}</div>
        )}
      </div>
      <button
        type="button"
        onClick={onCancel}
        aria-label={isAlarm ? 'Delete alarm' : 'Cancel timer'}
        className="w-12 h-12 shrink-0 rounded-full bg-white/5 border border-hairline flex items-center justify-center text-white/70 active:scale-90 active:bg-white/15"
      >
        <X size={20} />
      </button>
    </div>
  )
}

// ── Tools ────────────────────────────────────────────────────────────────────

const PRESETS: { label: string; ms: number }[] = [
  { label: '1 min',  ms: 1 * 60_000 },
  { label: '3 min',  ms: 3 * 60_000 },
  { label: '5 min',  ms: 5 * 60_000 },
  { label: '10 min', ms: 10 * 60_000 },
  { label: '15 min', ms: 15 * 60_000 },
  { label: '30 min', ms: 30 * 60_000 },
]
const DOW_LABELS = ['S', 'M', 'T', 'W', 'T', 'F', 'S']
const DOW_NAMES  = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const REPEAT_PRESETS: { label: string; days: number[]; match: string }[] = [
  { label: 'Once',     days: [],                    match: '' },
  { label: 'Daily',    days: [0, 1, 2, 3, 4, 5, 6], match: 'Every day' },
  { label: 'Weekdays', days: [1, 2, 3, 4, 5],       match: 'Weekdays' },
  { label: 'Weekends', days: [0, 6],                match: 'Weekends' },
]

type Tool = 'timer' | 'alarm' | 'stopwatch'
const TOOLS = ['timer', 'alarm', 'stopwatch'] as const

const primary = 'h-14 w-full rounded-2xl bg-yellow-400/25 border border-yellow-300/40 text-white text-[15px] font-semibold active:scale-[0.98] disabled:opacity-35 disabled:active:scale-100 transition-transform'

function Tools({ timers, stopwatch }: { timers: TimersApi; stopwatch?: StopwatchApi }) {
  const [tool, setToolState] = useState<Tool>(() => loadPref('time.tool', TOOLS, 'timer'))
  const setTool = (t: Tool) => { setToolState(t); savePref('time.tool', t) }
  const [label, setLabel] = useState('')
  const [h, setH] = useState(0), [m, setM] = useState(5), [s, setS] = useState(0)
  const [hr, setHr] = useState(7), [min, setMin] = useState(0), [mer, setMer] = useState<'AM' | 'PM'>('AM')
  const [repeatDays, setRepeatDays] = useState<number[]>([])

  const customMs = (h * 3600 + m * 60 + s) * 1000
  const toggleDay = (d: number) =>
    setRepeatDays(prev => prev.includes(d) ? prev.filter(x => x !== d) : [...prev, d].sort((a, b) => a - b))

  const startCustom = () => {
    if (customMs <= 0) return
    void timers.addTimer(customMs, label.trim())
    setLabel('')
  }
  const startAlarm = () => {
    const h24 = (hr % 12) + (mer === 'PM' ? 12 : 0)
    const d = new Date()
    const target = new Date(d.getFullYear(), d.getMonth(), d.getDate(), h24, min, 0, 0)
    if (target.getTime() <= d.getTime()) target.setDate(target.getDate() + 1)
    void timers.addAlarm(target.getTime(), label.trim(), repeatDays)
    setLabel(''); setRepeatDays([])
  }

  return (
    <Card className="p-3 flex flex-col gap-4">
      <Segmented
        label="Timer, alarm or stopwatch"
        value={tool}
        onChange={setTool}
        size="lg"
        options={[
          { id: 'timer',     label: 'Timer',     icon: <Hourglass size={16} /> },
          { id: 'alarm',     label: 'Alarm',     icon: <AlarmClock size={16} /> },
          { id: 'stopwatch', label: 'Stopwatch', icon: <TimerIcon size={16} />, badge: stopwatch?.running ? 1 : undefined },
        ]}
      />

      {tool === 'timer' && (
        <>
          {/* One tap starts one. The common case should never need the steppers. */}
          <div className="grid grid-cols-3 gap-2">
            {PRESETS.map(p => (
              <button
                key={p.label}
                type="button"
                onClick={() => void timers.addTimer(p.ms, label.trim())}
                className="h-12 rounded-xl bg-white/5 border border-hairline text-white/85 text-[15px] font-semibold active:scale-95 active:bg-yellow-400/20"
              >
                {p.label}
              </button>
            ))}
          </div>
          <div className="flex items-center justify-center gap-3">
            <Stepper value={h} onChange={setH} max={23} unit="hours" />
            <Colon />
            <Stepper value={m} onChange={setM} max={59} unit="min" />
            <Colon />
            <Stepper value={s} onChange={setS} max={59} unit="sec" />
          </div>
        </>
      )}

      {tool === 'alarm' && (
        <>
          <div className="flex items-center justify-center gap-3">
            <Stepper value={hr} onChange={setHr} min={1} max={12} unit="hour" />
            <Colon />
            <Stepper value={min} onChange={setMin} max={59} unit="min" />
            <div className="flex flex-col gap-2 pb-7 ml-1">
              {(['AM', 'PM'] as const).map(p => (
                <button
                  key={p}
                  type="button"
                  onClick={() => setMer(p)}
                  aria-pressed={mer === p}
                  className={`w-16 h-12 rounded-xl text-[15px] font-bold transition-colors ${
                    mer === p ? 'bg-yellow-400/20 text-white border border-yellow-300/40' : 'bg-white/5 text-white/50 border border-transparent'
                  }`}
                >
                  {p}
                </button>
              ))}
            </div>
          </div>
          <div className="flex flex-col gap-2">
            <div className="flex gap-1.5 justify-center">
              {DOW_LABELS.map((d, i) => {
                const on = repeatDays.includes(i)
                return (
                  <button
                    key={i}
                    type="button"
                    onClick={() => toggleDay(i)}
                    aria-label={`Repeat on ${DOW_NAMES[i]}`}
                    aria-pressed={on}
                    className={`w-11 h-11 rounded-full text-[14px] font-semibold transition-colors ${
                      on ? 'bg-yellow-400/25 text-white border border-yellow-300/40' : 'bg-white/5 text-white/50 border border-transparent'
                    }`}
                  >
                    {d}
                  </button>
                )
              })}
            </div>
            <div className="flex gap-1.5 justify-center flex-wrap">
              {REPEAT_PRESETS.map(p => (
                <button
                  key={p.label}
                  type="button"
                  onClick={() => setRepeatDays(p.days)}
                  className={`h-10 px-3.5 rounded-xl text-[14px] font-medium transition-colors ${
                    formatRepeatDays(repeatDays) === p.match ? 'bg-white/15 text-white' : 'bg-white/5 text-white/50'
                  }`}
                >
                  {p.label}
                </button>
              ))}
            </div>
          </div>
        </>
      )}

      {tool !== 'stopwatch' && (
        <>
          <TouchInput
            value={label}
            onChange={setLabel}
            placeholder="Name it (optional)"
            ariaLabel={`${tool} name`}
            className="bg-black/30 rounded-xl px-4 h-12 text-white text-[15px] w-full placeholder:text-white/35 border border-hairline outline-none focus:border-yellow-300/40"
          />
          {tool === 'timer' ? (
            <button type="button" onClick={startCustom} disabled={customMs <= 0} className={primary}>
              {customMs > 0 ? `Start ${formatRemaining(customMs)} timer` : 'Set a length'}
            </button>
          ) : (
            <div className="flex gap-2">
              {/* The speaker test lived as a stray 🔊 on the calendar; it belongs
                  where you'd wonder whether an alarm will be heard. */}
              <GhostButton onClick={() => void playStartupSound()} label="Test the speakers" className="h-14 w-14 shrink-0 px-0 rounded-2xl">
                <Volume2 size={20} />
              </GhostButton>
              <button type="button" onClick={startAlarm} className={primary}>
                Set alarm · {hr}:{String(min).padStart(2, '0')} {mer}
                {repeatDays.length > 0 && ` · ${formatRepeatDays(repeatDays)}`}
              </button>
            </div>
          )}
          <p className="text-[13px] text-white/40 text-center -mt-1">Or say “set a {tool} for…”</p>
        </>
      )}

      {tool === 'stopwatch' && stopwatch && (
        <>
          <div className="text-center text-white font-display text-6xl font-semibold tabular-nums py-3">
            {formatStopwatch(stopwatch.elapsed)}
          </div>
          <div className="grid grid-cols-3 gap-2">
            {!stopwatch.running ? (
              <button type="button" onClick={stopwatch.start}
                className="h-14 rounded-2xl bg-green-500/25 border border-green-400/30 text-green-50 text-[15px] font-semibold active:scale-95">
                {stopwatch.elapsed > 0 ? 'Resume' : 'Start'}
              </button>
            ) : (
              <button type="button" onClick={stopwatch.pause}
                className="h-14 rounded-2xl bg-amber-500/25 border border-amber-400/30 text-amber-50 text-[15px] font-semibold active:scale-95">
                Pause
              </button>
            )}
            <GhostButton onClick={stopwatch.lap} disabled={!stopwatch.running} className="h-14 rounded-2xl text-[15px]">Lap</GhostButton>
            <GhostButton onClick={stopwatch.reset} disabled={stopwatch.elapsed === 0} className="h-14 rounded-2xl text-[15px]">Reset</GhostButton>
          </div>
          {stopwatch.laps.length > 0 && (
            <div className="flex flex-col divide-y divide-white/5 rounded-xl bg-black/20">
              {[...stopwatch.laps].map((total, i) => ({ total, i, split: total - (stopwatch.laps[i - 1] ?? 0) })).reverse().map(({ total, i, split }) => (
                <div key={i} className="flex items-center justify-between px-4 h-11 text-[14px]">
                  <span className="text-white/50">Lap {i + 1}</span>
                  <span className="text-white/65 font-mono tabular-nums">+{formatStopwatch(split)}</span>
                  <span className="text-white font-mono tabular-nums">{formatStopwatch(total)}</span>
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </Card>
  )
}

// ── Cities ───────────────────────────────────────────────────────────────────

function Cities({ now }: { now: Date }) {
  const [zones, setZones] = useState<string[]>(loadZones)
  const [editing, setEditing] = useState(false)
  const save = (next: string[]) => { setZones(next); try { localStorage.setItem(ZONES_KEY, JSON.stringify(next)) } catch { /* fine */ } }
  const localWall = wallClock(now, Intl.DateTimeFormat().resolvedOptions().timeZone)

  const rows = (editing ? CITIES.map(c => c.tz) : zones).map(tz => {
    const city = CITIES.find(c => c.tz === tz)!
    const wall = wallClock(now, tz)
    const diffMin = Math.round((wall.getTime() - localWall.getTime()) / 60_000)
    const dayDiff = Math.round((new Date(wall.toDateString()).getTime() - new Date(localWall.toDateString()).getTime()) / 86_400_000)
    const day = dayDiff === 0 ? 'Today' : dayDiff > 0 ? 'Tomorrow' : 'Yesterday'
    const hour = wall.getHours()
    return { tz, label: city.label, wall, diffMin, day, isDay: hour >= 6 && hour < 18 }
  }).sort((a, b) => a.diffMin - b.diffMin)

  return (
    <Section
      title="Other cities"
      icon={<Globe2 size={14} />}
      action={
        <GhostButton onClick={() => setEditing(v => !v)}>
          {editing ? <><Check size={16} />Done</> : <><Pencil size={15} />Choose</>}
        </GhostButton>
      }
    >
      {rows.length === 0 && !editing ? (
        <Card className="p-4 text-[14px] text-white/50">No cities picked. Tap Choose to add some.</Card>
      ) : (
        <Card className="flex flex-col divide-y divide-white/5 overflow-hidden">
          {rows.map(r => {
            const on = zones.includes(r.tz)
            const body = (
              <>
                <span className={`w-9 h-9 shrink-0 rounded-full flex items-center justify-center ${r.isDay ? 'bg-amber-300/15 text-amber-200' : 'bg-indigo-400/15 text-indigo-200'}`}>
                  {r.isDay ? <Sun size={17} /> : <Moon size={17} />}
                </span>
                <span className="flex-1 min-w-0">
                  <span className="block text-[15px] font-semibold text-white truncate">{r.label}</span>
                  <span className="block text-[13px] text-white/50">{r.day} · {offsetText(r.diffMin)}</span>
                </span>
                <span className="font-display text-2xl font-semibold tabular-nums text-white">
                  {r.wall.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}
                </span>
              </>
            )
            return editing ? (
              <button
                key={r.tz}
                type="button"
                onClick={() => save(on ? zones.filter(z => z !== r.tz) : [...zones, r.tz])}
                aria-pressed={on}
                className={`flex items-center gap-3 px-4 py-2.5 text-left active:bg-white/5 ${on ? '' : 'opacity-55'}`}
              >
                <span className={`w-6 h-6 shrink-0 rounded-md border flex items-center justify-center ${on ? 'bg-yellow-400/80 border-yellow-300 text-black' : 'border-white/30'}`}>
                  {on && <Check size={15} strokeWidth={3} />}
                </span>
                {body}
              </button>
            ) : (
              <div key={r.tz} className="flex items-center gap-3 px-4 py-2.5">{body}</div>
            )
          })}
        </Card>
      )}
    </Section>
  )
}

// ── The tab ──────────────────────────────────────────────────────────────────

export default function ClockTab({ timers, stopwatch }: { timers?: TimersApi; stopwatch?: StopwatchApi }) {
  const now = useClock()
  const tz = useMemo(() => Intl.DateTimeFormat().resolvedOptions().timeZone, [])
  const hm = now.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  const sec = String(now.getSeconds()).padStart(2, '0')
  const pending = timers?.timers ?? []
  const ringing = timers?.ringing ?? []

  return (
    <div className="flex flex-col gap-5 lg:grid lg:grid-cols-[minmax(0,1fr)_minmax(340px,440px)] lg:gap-8 lg:items-start">
      <div className="flex flex-col gap-5 min-w-0">
        {/* The time, as large as the page allows. */}
        <Card className="px-5 py-5 flex flex-col items-center text-center">
          <div className="flex items-baseline gap-2">
            <span className="font-display font-bold tabular-nums tracking-tight text-white text-[clamp(3.5rem,14vw,6.5rem)] leading-none">{hm}</span>
            <span className="font-display text-2xl tabular-nums text-white/45">{sec}</span>
          </div>
          <span className="mt-2 text-[17px] text-white/75">
            {now.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })}
          </span>
          <span className="mt-0.5 text-[13px] text-white/40">{tz.replace(/_/g, ' ')}</span>
        </Card>

        {/* What is running. Absent, not empty, when nothing is. */}
        {(pending.length > 0 || ringing.length > 0 || (stopwatch && (stopwatch.running || stopwatch.elapsed > 0))) && (
          <Section title="Running" icon={<Hourglass size={14} />}>
            <Card className="flex flex-col divide-y divide-white/5 overflow-hidden">
              {ringing.map(t => (
                <div key={t.id} className="flex items-center gap-3 px-4 py-3 bg-yellow-400/10">
                  <span className="w-10 h-10 shrink-0 rounded-full bg-yellow-400/30 text-yellow-100 flex items-center justify-center animate-pulse">
                    {t.kind === 'alarm' ? <AlarmClock size={19} /> : <Hourglass size={19} />}
                  </span>
                  <span className="flex-1 min-w-0 text-[15px] font-semibold text-white truncate">
                    {t.label || (t.kind === 'alarm' ? 'Alarm' : 'Timer')} · ringing
                  </span>
                  <GhostButton onClick={() => timers!.snooze(t, 5 * 60_000)}>+5 min</GhostButton>
                  <button type="button" onClick={() => timers!.dismiss(t)}
                    className="h-11 px-4 rounded-xl bg-yellow-400/30 border border-yellow-300/50 text-white text-[14px] font-semibold flex items-center gap-1.5 active:scale-95">
                    <BellOff size={16} />Stop
                  </button>
                </div>
              ))}
              {pending.map(t => (
                <RunningRow key={t.id} t={t} now={now.getTime()} onCancel={() => timers!.cancel(t.id)} />
              ))}
              {stopwatch && (stopwatch.running || stopwatch.elapsed > 0) && (
                <div className="flex items-center gap-3 px-4 py-3">
                  <span className="w-10 h-10 shrink-0 rounded-full bg-green-500/15 text-green-200 flex items-center justify-center"><TimerIcon size={19} /></span>
                  <span className="flex-1 text-white font-display text-2xl font-semibold tabular-nums">{formatStopwatch(stopwatch.elapsed)}</span>
                  <span className="text-[14px] text-white/50 mr-1">{stopwatch.running ? 'Stopwatch' : 'Paused'}</span>
                  <GhostButton onClick={stopwatch.running ? stopwatch.pause : stopwatch.start}>{stopwatch.running ? 'Pause' : 'Resume'}</GhostButton>
                </div>
              )}
            </Card>
          </Section>
        )}

        {timers && (
          <Section title="Start one" icon={<Plus size={14} />}>
            <Tools timers={timers} stopwatch={stopwatch} />
          </Section>
        )}
      </div>

      <Cities now={now} />
    </div>
  )
}
