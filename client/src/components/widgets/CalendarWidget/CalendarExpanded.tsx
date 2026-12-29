import { useState, useEffect, useMemo, useRef } from 'react'
import { createPortal } from 'react-dom'
import { fetchMonthEvents } from '../../../hooks/useCalendar'
import { TouchInput } from '../../TouchInput'
import type { CalendarEvent } from '../../../types'
import { ChevronLeft, ChevronRight, Plus } from 'lucide-react'

// ── Local-state types ─────────────────────────────────────────────────────────

export type RepeatType = 'none' | 'daily' | 'weekly' | 'monthly' | 'yearly'

interface LocalCalendarEvent extends CalendarEvent {
  repeat?: RepeatType
}

interface EventStatus {
  status: 'accepted' | 'declined' | 'rescheduled'
  newStart?: string
  newEnd?: string
}
type StatusMap = Record<string, EventStatus>

// ── localStorage helpers ──────────────────────────────────────────────────────

const LS_STATUSES = 'ts-event-statuses'
const LS_LOCAL    = 'ts-local-events'

function loadStatuses(): StatusMap {
  try { return JSON.parse(localStorage.getItem(LS_STATUSES) ?? '{}') } catch { return {} }
}
function saveStatuses(m: StatusMap) {
  try { localStorage.setItem(LS_STATUSES, JSON.stringify(m)) } catch { /* quota */ }
}
function loadLocalEvents(): LocalCalendarEvent[] {
  try { return JSON.parse(localStorage.getItem(LS_LOCAL) ?? '[]') } catch { return [] }
}
function saveLocalEvents(evs: LocalCalendarEvent[]) {
  try { localStorage.setItem(LS_LOCAL, JSON.stringify(evs)) } catch { /* quota */ }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function getDaysInMonth(year: number, month: number) {
  return new Date(year, month + 1, 0).getDate()
}
function getFirstDayOfWeek(year: number, month: number) {
  return new Date(year, month, 1).getDay()
}
function localDateKey(iso: string): string {
  if (iso.length === 10) return iso
  const d = new Date(iso)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
function minuteOfDay(iso: string): number {
  if (iso.length === 10) return 0
  const d = new Date(iso)
  return d.getHours() * 60 + d.getMinutes()
}
function endMinuteOfDay(ev: CalendarEvent): number {
  if (ev.end.length === 10) return 24 * 60
  const m = minuteOfDay(ev.end)
  const startM = minuteOfDay(ev.start)
  return m === 0 || m <= startM ? 24 * 60 : m
}
function fmtTime(iso: string): string {
  if (iso.length === 10) return 'All day'
  return new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
}
function fmtFullDate(iso: string): string {
  const d = iso.length === 10 ? new Date(iso + 'T12:00') : new Date(iso)
  return d.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' })
}
/** Format a date string as a datetime-local value (YYYY-MM-DDTHH:MM) */
function toDatetimeLocal(iso: string): string {
  if (iso.length === 10) return `${iso}T00:00`
  const d = new Date(iso)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}T${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

const HOUR_H = 56

/** Strip the -occ-YYYY-MM-DD suffix added to recurring event occurrence IDs */
function occBaseId(id: string): string {
  return id.replace(/-occ-\d{4}-\d{2}-\d{2}$/, '')
}

// ── CalendarDatePicker ────────────────────────────────────────────────────────

interface DatePickerProps {
  value:    string   // YYYY-MM-DD
  onChange: (d: string) => void
  label?:   string
}

function CalendarDatePicker({ value, onChange, label }: DatePickerProps) {
  const parsed = value ? new Date(value + 'T12:00') : new Date()
  const [open,      setOpen]      = useState(false)
  const [pickYear,  setPickYear]  = useState(parsed.getFullYear())
  const [pickMonth, setPickMonth] = useState(parsed.getMonth())

  const selYear  = value ? parseInt(value.slice(0, 4))  : -1
  const selMonth = value ? parseInt(value.slice(5, 7)) - 1 : -1
  const selDay   = value ? parseInt(value.slice(8, 10)) : -1

  const days     = getDaysInMonth(pickYear, pickMonth)
  const firstDay = getFirstDayOfWeek(pickYear, pickMonth)
  const mName    = new Date(pickYear, pickMonth).toLocaleString('default', { month: 'long' })
  const todayNow = new Date()
  const displayLabel = value
    ? new Date(value + 'T12:00').toLocaleDateString([], { weekday: 'short', month: 'long', day: 'numeric', year: 'numeric' })
    : 'Select date'

  function pickDay(day: number) {
    onChange(`${pickYear}-${String(pickMonth + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`)
    setOpen(false)
  }
  function prevM() {
    if (pickMonth === 0) { setPickMonth(11); setPickYear(y => y - 1) } else setPickMonth(m => m - 1)
  }
  function nextM() {
    if (pickMonth === 11) { setPickMonth(0); setPickYear(y => y + 1) } else setPickMonth(m => m + 1)
  }

  return (
    <div className="flex flex-col gap-1.5">
      {label && <span className="text-[13px] text-white/55">{label}</span>}
      <button onClick={() => setOpen(v => !v)}
        className="w-full bg-white/10 text-white rounded-xl px-4 py-4 text-sm text-left flex items-center justify-between active:bg-white/15">
        <span className={value ? 'text-white' : 'text-white/30'}>{displayLabel}</span>
        <span className="text-white/30 text-xs ml-2">{open ? '▲' : '▼'}</span>
      </button>
      {open && (
        <div className="bg-white/[0.07] rounded-2xl p-3 mt-0.5">
          {/* Nav */}
          <div className="flex items-center justify-between mb-2">
            <button onClick={prevM}
              className="w-9 h-9 rounded-full bg-white/10 text-white text-xl flex items-center justify-center active:scale-90">
              ‹
            </button>
            <span className="text-sm font-semibold text-white">{mName} {pickYear}</span>
            <button onClick={nextM}
              className="w-9 h-9 rounded-full bg-white/10 text-white text-xl flex items-center justify-center active:scale-90">
              ›
            </button>
          </div>
          {/* Weekday headers */}
          <div className="grid grid-cols-7 text-center mb-1">
            {['Su','Mo','Tu','We','Th','Fr','Sa'].map(d => (
              <span key={d} className="text-[10px] text-white/25">{d}</span>
            ))}
          </div>
          {/* Day grid */}
          <div className="grid grid-cols-7 gap-0.5">
            {Array.from({ length: firstDay }).map((_, i) => <div key={`p-${i}`} />)}
            {Array.from({ length: days }).map((_, i) => {
              const day   = i + 1
              const isSel = day === selDay && pickMonth === selMonth && pickYear === selYear
              const isT   = day === todayNow.getDate() && pickMonth === todayNow.getMonth() && pickYear === todayNow.getFullYear()
              return (
                <button key={day} onClick={() => pickDay(day)}
                  className={`aspect-square rounded-lg text-[14px] font-medium flex items-center justify-center min-h-[44px]
                    ${isSel ? 'bg-yellow-400 text-black' : isT ? 'bg-white/20 text-white' : 'text-white/70 active:bg-white/20'}`}>
                  {day}
                </button>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}

// ── EventDetailSheet ──────────────────────────────────────────────────────────

interface DetailSheetProps {
  event:          CalendarEvent
  status:         EventStatus | undefined
  isLocal:        boolean
  onClose:        () => void
  onStatusChange: (id: string, s: EventStatus) => void
  onDelete:       (id: string) => void
}

function EventDetailSheet({ event, status, isLocal, onClose, onStatusChange, onDelete }: DetailSheetProps) {
  const [mode, setMode] = useState<'idle' | 'reschedule'>('idle')

  // Split datetime into date (YYYY-MM-DD) + time (HH:MM) for the calendar picker
  const initParts = (iso: string) => {
    const s = toDatetimeLocal(iso)
    return { date: s.slice(0, 10), time: s.slice(11, 16) }
  }
  const [startDate, setStartDate] = useState(() => initParts(event.start).date)
  const [startTime, setStartTime] = useState(() => initParts(event.start).time)
  const [endDate,   setEndDate]   = useState(() => initParts(event.end).date)
  const [endTime,   setEndTime]   = useState(() => initParts(event.end).time)

  function accept()  { onStatusChange(event.id, { status: 'accepted' });  onClose() }
  function decline() { onStatusChange(event.id, { status: 'declined' });  onClose() }
  function saveReschedule() {
    onStatusChange(event.id, {
      status:   'rescheduled',
      newStart: new Date(`${startDate}T${startTime}`).toISOString(),
      newEnd:   new Date(`${endDate}T${endTime}`).toISOString(),
    })
    onClose()
  }

  const cur = status?.status

  return createPortal(
    // FIXED and portalled, not `absolute inset-0`.
    //
    // Absolute positioned it against this panel's own box, and in the merged
    // Time corner that box is a page a thousand pixels taller than the screen —
    // so tapping an event slid a sheet up at the BOTTOM OF THE PAGE, out of
    // sight, and read as the tap doing nothing. The portal also lifts it clear
    // of the widget overlay's stacking context, which is what lets it cover the
    // overlay's own close button.
    //
    // z-9050: just above Widget's expanded overlay (9000) and below the browser
    // window (9200) — see the stack documented in ImageOverlay.tsx.
    <div className="fixed inset-0 z-[9050] flex flex-col justify-end">
      {/* Backdrop */}
      <div className="absolute inset-0 bg-black/60" onClick={onClose} />

      {/* Sheet */}
      <div className="relative bg-[#111827] rounded-t-3xl z-20 overflow-y-auto w-full max-w-xl mx-auto"
           style={{ animation: 'tsSlideUp 0.24s cubic-bezier(0.32,0.72,0,1)', maxHeight: '78vh' }}>
        <div className="px-5 pb-8 pt-3">
          {/* Drag handle */}
          <div className="w-10 h-1 rounded-full bg-white/15 mx-auto mb-5" />

          {/* Event info */}
          <div className="mb-6">
            <h2 className="text-xl font-bold text-white leading-snug">{event.title}</h2>
            <p className="text-[15px] text-white/60 mt-1">{fmtFullDate(event.start)}</p>
            {!event.allDay && (
              <p className="text-[15px] text-yellow-200 mt-0.5">
                {fmtTime(event.start)} – {fmtTime(event.end)}
              </p>
            )}
            {cur && (
              <span className={`inline-flex items-center gap-1 mt-2 px-3 py-1 rounded-full text-xs font-semibold
                ${cur === 'accepted'   ? 'bg-green-500/20 text-green-400'
                : cur === 'declined'   ? 'bg-red-500/20   text-red-400'
                :                        'bg-blue-500/20  text-blue-400'}`}>
                {cur === 'accepted' ? '✓ Accepted' : cur === 'declined' ? '✗ Declined' : '↩ Rescheduled'}
              </span>
            )}
          </div>

          {mode === 'idle' ? (
            <div className="flex flex-col gap-3">
              {/* Accept / Decline */}
              <div className="grid grid-cols-2 gap-3">
                <button onClick={accept}
                  className={`h-14 rounded-2xl text-sm font-bold flex items-center justify-center gap-2 transition-colors
                    ${cur === 'accepted' ? 'bg-green-500 text-white' : 'bg-green-500/15 text-green-400 active:bg-green-500/25'}`}>
                  <span className="text-xl leading-none">✓</span> Accept
                </button>
                <button onClick={decline}
                  className={`h-14 rounded-2xl text-sm font-bold flex items-center justify-center gap-2 transition-colors
                    ${cur === 'declined' ? 'bg-red-500 text-white' : 'bg-red-500/15 text-red-400 active:bg-red-500/25'}`}>
                  <span className="text-xl leading-none">✗</span> Decline
                </button>
              </div>

              {/* Reschedule (timed events only) */}
              {!event.allDay && (
                <button onClick={() => setMode('reschedule')}
                  className={`h-14 w-full rounded-2xl text-sm font-bold flex items-center justify-center gap-2 transition-colors
                    ${cur === 'rescheduled' ? 'bg-blue-500 text-white' : 'bg-blue-500/15 text-blue-400 active:bg-blue-500/25'}`}>
                  ↩ Change the time
                </button>
              )}

              {/* Delete (local events only) */}
              {isLocal && (
                <button onClick={() => { onDelete(event.id); onClose() }}
                  className="h-14 w-full rounded-2xl text-sm font-bold text-red-400/50 active:bg-red-500/10 transition-colors">
                  Delete event
                </button>
              )}
            </div>
          ) : (
            <div className="flex flex-col gap-4">
              <p className="text-[13px] font-semibold text-white/55 uppercase tracking-widest">Change the time</p>

              <CalendarDatePicker label="Start date" value={startDate} onChange={setStartDate} />
              <label className="flex flex-col gap-1.5">
                <span className="text-[13px] text-white/55">Start time</span>
                <input type="time" value={startTime} onChange={e => setStartTime(e.target.value)}
                  className="bg-white/10 text-white rounded-xl px-4 py-4 text-sm outline-none
                             focus:ring-2 focus:ring-blue-400 w-full" />
              </label>

              <CalendarDatePicker label="End date" value={endDate} onChange={setEndDate} />
              <label className="flex flex-col gap-1.5">
                <span className="text-[13px] text-white/55">End time</span>
                <input type="time" value={endTime} onChange={e => setEndTime(e.target.value)}
                  className="bg-white/10 text-white rounded-xl px-4 py-4 text-sm outline-none
                             focus:ring-2 focus:ring-blue-400 w-full" />
              </label>

              <div className="grid grid-cols-2 gap-3">
                <button onClick={() => setMode('idle')}
                  className="h-14 rounded-2xl bg-white/10 text-white/60 text-sm font-bold active:bg-white/15">
                  Back
                </button>
                <button onClick={saveReschedule}
                  className="h-14 rounded-2xl bg-blue-500 text-white text-sm font-bold active:bg-blue-600">
                  Save
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body,
  )
}

// ── NewEventSheet ─────────────────────────────────────────────────────────────

interface NewEventSheetProps {
  defaultDate: string   // YYYY-MM-DD
  onClose:     () => void
  onSave:      (ev: LocalCalendarEvent) => void
}

const REPEAT_LABELS: { value: RepeatType; label: string }[] = [
  { value: 'none',    label: 'Never'   },
  { value: 'daily',   label: 'Daily'   },
  { value: 'weekly',  label: 'Weekly'  },
  { value: 'monthly', label: 'Monthly' },
  { value: 'yearly',  label: 'Yearly'  },
]

function NewEventSheet({ defaultDate, onClose, onSave }: NewEventSheetProps) {
  const [title,  setTitle]  = useState('')
  const [date,   setDate]   = useState(defaultDate)
  const [allDay, setAllDay] = useState(false)
  const [startT, setStartT] = useState('09:00')
  const [endT,   setEndT]   = useState('10:00')
  const [repeat, setRepeat] = useState<RepeatType>('none')

  function save() {
    const trimmed = title.trim()
    if (!trimmed) return
    const id = `local-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    let start: string, end: string
    if (allDay) {
      start = date
      end   = date
    } else {
      start = new Date(`${date}T${startT}`).toISOString()
      end   = new Date(`${date}T${endT}`).toISOString()
    }
    onSave({ id, title: trimmed, start, end, allDay, repeat: repeat === 'none' ? undefined : repeat })
    onClose()
  }

  return createPortal(
    // Fixed and portalled for the same reason as the event sheet above.
    <div className="fixed inset-0 z-[9050] flex flex-col justify-end">
      <div className="absolute inset-0 bg-black/60" onClick={onClose} />

      <div className="relative bg-[#111827] rounded-t-3xl z-20 overflow-y-auto w-full max-w-xl mx-auto"
           style={{ animation: 'tsSlideUp 0.24s cubic-bezier(0.32,0.72,0,1)', maxHeight: '90vh' }}>
        <div className="px-5 pb-8 pt-3">
          <div className="w-10 h-1 rounded-full bg-white/15 mx-auto mb-5" />
          <h2 className="text-xl font-bold text-white mb-5">New event</h2>

          <div className="flex flex-col gap-4">
            {/* Title — triggers keyboard on touchscreen */}
            <label className="flex flex-col gap-1.5">
              <span className="text-[13px] text-white/55">Title</span>
              {/* TouchInput rather than a bare input: on the kiosk this is the
                  only way a keyboard comes up at all, and on a phone it is the
                  phone's own. Saving stays on the button — a commit on blur
                  would fire on the way to the date picker. */}
              <TouchInput
                value={title}
                onChange={setTitle}
                placeholder="Event name…"
                ariaLabel="Event title"
                className="bg-white/10 text-white placeholder-white/20 rounded-xl px-4 py-4
                           text-sm outline-none focus:ring-2 focus:ring-yellow-300 w-full" />
            </label>

            {/* Date — uses in-app calendar picker */}
            <CalendarDatePicker label="Date" value={date} onChange={setDate} />

            {/* All-day toggle */}
            <button
              onClick={() => setAllDay(v => !v)}
              className="flex items-center justify-between bg-white/5 rounded-xl px-4 py-4 w-full">
              <span className="text-[15px] text-white/80">All day</span>
              <span className={`w-12 h-7 rounded-full transition-colors relative flex-shrink-0
                ${allDay ? 'bg-yellow-400' : 'bg-white/15'}`}>
                <span className={`absolute top-0.5 w-6 h-6 rounded-full bg-white shadow-sm transition-transform
                  ${allDay ? 'translate-x-5' : 'translate-x-0.5'}`} />
              </span>
            </button>

            {/* Repeat */}
            <div className="flex flex-col gap-1.5">
              <span className="text-[13px] text-white/55">Repeat</span>
              <div className="flex gap-2 overflow-x-auto pb-0.5 -mx-1 px-1">
                {REPEAT_LABELS.map(({ value: r, label }) => (
                  <button key={r} onClick={() => setRepeat(r)}
                    className={`flex-shrink-0 px-4 py-3 rounded-xl text-sm font-medium transition-colors
                      ${repeat === r ? 'bg-yellow-400 text-black' : 'bg-white/10 text-white/60 active:bg-white/15'}`}>
                    {label}
                  </button>
                ))}
              </div>
            </div>

            {/* Time pickers */}
            {!allDay && (
              <div className="grid grid-cols-2 gap-3">
                <label className="flex flex-col gap-1.5">
                  <span className="text-[13px] text-white/55">Start</span>
                  <input type="time" value={startT} onChange={e => setStartT(e.target.value)}
                    className="bg-white/10 text-white rounded-xl px-4 py-4 text-sm outline-none
                               focus:ring-2 focus:ring-yellow-300 w-full" />
                </label>
                <label className="flex flex-col gap-1.5">
                  <span className="text-[13px] text-white/55">End</span>
                  <input type="time" value={endT} onChange={e => setEndT(e.target.value)}
                    className="bg-white/10 text-white rounded-xl px-4 py-4 text-sm outline-none
                               focus:ring-2 focus:ring-yellow-300 w-full" />
                </label>
              </div>
            )}

            <button onClick={save} disabled={!title.trim()}
              className="h-14 w-full rounded-2xl bg-yellow-400 text-black font-bold text-[15px]
                         disabled:opacity-30 active:bg-yellow-300 transition-colors mt-1">
              Create event
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  )
}

// ── Repeats and reschedules ───────────────────────────────────────────────────

/**
 * The events between `from` and `to` as the screen should show them: fetched
 * and local together, a reschedule applied, and a repeating local event
 * expanded into one occurrence per day it falls on.
 */
function expandEvents(events: CalendarEvent[], statuses: StatusMap, from: Date, to: Date): CalendarEvent[] {
  const result: CalendarEvent[] = []
  for (const ev of events) {
    const s = statuses[ev.id]
    let base: CalendarEvent = ev
    if (s?.status === 'rescheduled' && s.newStart && s.newEnd) {
      base = { ...ev, start: s.newStart, end: s.newEnd }
    }

    const repeat = (ev as LocalCalendarEvent).repeat
    if (!repeat || repeat === 'none') { result.push(base); continue }

    const originDate = base.start.length === 10
      ? new Date(base.start + 'T12:00') : new Date(base.start)
    if (originDate > to) continue

    // Fast-forward to just before `from` to avoid O(n) iteration from origin
    let cur = new Date(originDate)
    if (cur < from) {
      if (repeat === 'daily') {
        const skip = Math.max(0, Math.floor((from.getTime() - cur.getTime()) / 86_400_000) - 1)
        cur = new Date(cur.getTime() + skip * 86_400_000)
      } else if (repeat === 'weekly') {
        const skip = Math.max(0, Math.floor((from.getTime() - cur.getTime()) / (7 * 86_400_000)) - 1)
        cur = new Date(cur.getTime() + skip * 7 * 86_400_000)
      } else if (repeat === 'monthly') {
        const mDiff = (from.getFullYear() - cur.getFullYear()) * 12 + (from.getMonth() - cur.getMonth())
        if (mDiff > 1) cur = new Date(cur.getFullYear(), cur.getMonth() + mDiff - 1, cur.getDate(), cur.getHours(), cur.getMinutes())
      } else if (repeat === 'yearly') {
        const yDiff = from.getFullYear() - cur.getFullYear()
        if (yDiff > 1) cur = new Date(cur.getFullYear() + yDiff - 1, cur.getMonth(), cur.getDate(), cur.getHours(), cur.getMinutes())
      }
    }

    let guard = 0
    while (cur <= to && guard++ < 62) {
      if (cur >= from) {
        const diffMs = cur.getTime() - originDate.getTime()
        const occKey = `${cur.getFullYear()}-${String(cur.getMonth() + 1).padStart(2, '0')}-${String(cur.getDate()).padStart(2, '0')}`
        let occStart: string, occEnd: string
        if (base.start.length === 10) {
          occStart = occKey; occEnd = occKey
        } else {
          occStart = new Date(new Date(base.start).getTime() + diffMs).toISOString()
          occEnd   = new Date(new Date(base.end).getTime()   + diffMs).toISOString()
        }
        result.push({ ...base, id: `${base.id}-occ-${occKey}`, start: occStart, end: occEnd })
      }
      if      (repeat === 'daily')   cur = new Date(cur.getTime() + 86_400_000)
      else if (repeat === 'weekly')  cur = new Date(cur.getTime() + 7 * 86_400_000)
      else if (repeat === 'monthly') cur = new Date(cur.getFullYear(), cur.getMonth() + 1, cur.getDate(), cur.getHours(), cur.getMinutes())
      else                           cur = new Date(cur.getFullYear() + 1, cur.getMonth(), cur.getDate(), cur.getHours(), cur.getMinutes())
    }
  }
  return result
}

const dateKey = (y: number, m: number, d: number) =>
  `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`

/** How an event's status colours it, in one place for the grid, the day and the list. */
function tone(s: EventStatus | undefined, allDay: boolean) {
  if (s?.status === 'declined') return { box: 'bg-white/5 border-white/20 opacity-55', text: 'line-through text-white/45', dot: 'bg-white/30' }
  if (s?.status === 'accepted') return { box: 'bg-green-500/15 border-green-400', text: 'text-green-100', dot: 'bg-green-400' }
  return allDay
    ? { box: 'bg-violet-500/15 border-violet-400', text: 'text-violet-100', dot: 'bg-violet-400' }
    : { box: 'bg-cyan-500/15 border-cyan-400', text: 'text-cyan-50', dot: 'bg-cyan-400' }
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

// ── CalendarExpanded ──────────────────────────────────────────────────────────
//
// The month on top, the day you tapped under it, and what is coming up this
// week; on a wide screen the month and the week sit left and the day right.
//
// What changed, and why. The page had no way back to today once you paged a
// month away. Tapping the 31st and moving to a 30-day month selected a day
// that did not exist and showed an empty timeline under no highlighted cell.
// "Add event" and a speaker test (🔊, on a calendar) floated over the bottom
// of the timeline. Weekday letters were 10px, the hours 10px, the event times
// 10px. And on a computer the month grid stretched to 1900px of dots. Now
// there is a Today button and a labelled New event in the header, the day is
// clamped to the month, nothing is under 13px, the speaker test lives with the
// alarms, and a wide month cell shows its events' titles instead of dots.

// `nested` — the Time panel's own header already clears the widget chrome.
export default function CalendarExpanded({ nested = false }: { nested?: boolean } = {}) {
  const now = new Date()
  const [viewYear,    setViewYear]    = useState(now.getFullYear())
  const [viewMonth,   setViewMonth]   = useState(now.getMonth())
  const [selectedDay, setSelectedDay] = useState(now.getDate())

  const [fetchedEvents, setFetchedEvents] = useState<CalendarEvent[]>([])
  const [weekEvents,    setWeekEvents]    = useState<CalendarEvent[]>([])
  const [localEvents,   setLocalEvents]   = useState<LocalCalendarEvent[]>(loadLocalEvents)
  const [statuses,      setStatuses]      = useState<StatusMap>(loadStatuses)
  const [loadingMonth,  setLoadingMonth]  = useState(false)
  const [monthError,    setMonthError]    = useState(false)

  const [selectedEvent, setSelectedEvent] = useState<CalendarEvent | null>(null)
  const [showNewEvent,  setShowNewEvent]  = useState(false)

  const timelineRef = useRef<HTMLDivElement>(null)

  // ── Fetch the month on screen ─────────────────────────────────────────────
  useEffect(() => {
    let cancelled = false
    setLoadingMonth(true)
    fetchMonthEvents(viewYear, viewMonth)
      .then(data  => { if (!cancelled) { setFetchedEvents(data); setMonthError(false) } })
      .catch(()   => { if (!cancelled) { setFetchedEvents([]); setMonthError(true) } })
      .finally(() => { if (!cancelled) setLoadingMonth(false) })
    return () => { cancelled = true }
  }, [viewYear, viewMonth])

  // ── And the week ahead, which can run into next month ─────────────────────
  // Fetched on its own so "Coming up" stays put while the month is paged.
  const todayKey = dateKey(now.getFullYear(), now.getMonth(), now.getDate())
  useEffect(() => {
    let cancelled = false
    const y = now.getFullYear(), m = now.getMonth()
    const months = [[y, m], m === 11 ? [y + 1, 0] : [y, m + 1]]
    Promise.all(months.map(([yy, mm]) => fetchMonthEvents(yy, mm).catch(() => [] as CalendarEvent[])))
      .then(lists => {
        if (cancelled) return
        const seen = new Set<string>()
        setWeekEvents(lists.flat().filter(e => (seen.has(e.id) ? false : (seen.add(e.id), true))))
      })
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [todayKey])

  // ── Merge fetched + local, expand repeating events, apply reschedules ─────
  const allEvents = useMemo(() => expandEvents(
    [...fetchedEvents, ...localEvents], statuses,
    new Date(viewYear, viewMonth, 1), new Date(viewYear, viewMonth + 1, 0, 23, 59, 59, 999),
  ), [fetchedEvents, localEvents, statuses, viewYear, viewMonth])

  const fiveMin = Math.floor(now.getTime() / 300_000)
  const comingUp = useMemo(() => {
    const from = new Date(now.getFullYear(), now.getMonth(), now.getDate())
    const to   = new Date(from.getTime() + 7 * 86_400_000 - 1)
    const evs  = expandEvents([...weekEvents, ...localEvents], statuses, from, to)
      .filter(e => {
        const start = e.start.length === 10 ? new Date(e.start + 'T00:00') : new Date(e.start)
        const end   = e.end.length === 10 ? new Date(e.end + 'T23:59') : new Date(e.end)
        return start <= to && end >= now && start >= from
      })
      .sort((a, b) => (a.start < b.start ? -1 : 1))
    const byDay = new Map<string, CalendarEvent[]>()
    for (const e of evs) {
      const k = localDateKey(e.start)
      if (!byDay.has(k)) byDay.set(k, [])
      byDay.get(k)!.push(e)
    }
    return [...byDay.entries()]
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [weekEvents, localEvents, statuses, todayKey, fiveMin])

  // ── Derived values ────────────────────────────────────────────────────────
  const daysInMonth = getDaysInMonth(viewYear, viewMonth)
  const firstDay    = getFirstDayOfWeek(viewYear, viewMonth)
  const monthName   = new Date(viewYear, viewMonth).toLocaleString('default', { month: 'long' })
  // Clamped: the 31st, carried into a 30-day month, is the 30th.
  const day         = Math.min(selectedDay, daysInMonth)
  const selectedKey = dateKey(viewYear, viewMonth, day)
  const selectedIsToday = selectedKey === todayKey
  const onTodaysMonth = viewYear === now.getFullYear() && viewMonth === now.getMonth()

  const eventsByDay = useMemo(() => {
    const map = new Map<string, CalendarEvent[]>()
    for (const e of allEvents) {
      const key = localDateKey(e.start)
      if (!map.has(key)) map.set(key, [])
      map.get(key)!.push(e)
    }
    for (const list of map.values()) list.sort((a, b) => (a.allDay === b.allDay ? (a.start < b.start ? -1 : 1) : a.allDay ? -1 : 1))
    return map
  }, [allEvents])

  const dayEvents = useMemo(() => eventsByDay.get(selectedKey) ?? [], [eventsByDay, selectedKey])
  const allDayEvs = dayEvents.filter(e => e.allDay)
  const timedEvs  = useMemo(() =>
    dayEvents.filter(e => !e.allDay).sort((a, b) => minuteOfDay(a.start) - minuteOfDay(b.start)),
  [dayEvents])

  const localIds = useMemo(() => new Set(localEvents.map(e => e.id)), [localEvents])
  const statusOf = (ev: CalendarEvent) => statuses[occBaseId(ev.id)]

  // ── The hours worth drawing ───────────────────────────────────────────────
  // Not all 24: a waking-hours window, widened by whatever the day holds and
  // by "now" when today is selected. The panel has no scroller of its own, so
  // this is what keeps a day to a flick rather than eight empty hours of drag.
  const [hourFrom, hourTo] = (() => {
    let from = 7, to = 22
    for (const ev of timedEvs) {
      from = Math.min(from, Math.floor(minuteOfDay(ev.start) / 60))
      to   = Math.max(to,   Math.ceil(endMinuteOfDay(ev) / 60))
    }
    if (selectedIsToday) {
      from = Math.min(from, now.getHours())
      to   = Math.max(to,   now.getHours() + 1)
    }
    from = Math.max(0, from)
    return [from, Math.min(24, Math.max(to, from + 1))]
  })()
  const visibleHours = Array.from({ length: hourTo - hourFrom }, (_, i) => hourFrom + i)
  const topOfMinute = (m: number) => (m / 60 - hourFrom) * HOUR_H

  // Full-screen path only, where the timeline still owns a scroller.
  useEffect(() => {
    if (!timelineRef.current) return
    let targetHour = 8
    if (selectedIsToday) targetHour = Math.max(0, now.getHours() - 1)
    else if (timedEvs.length > 0) targetHour = Math.max(0, Math.floor(minuteOfDay(timedEvs[0].start) / 60) - 1)
    timelineRef.current.scrollTop = Math.max(0, (targetHour - hourFrom) * HOUR_H)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedKey])

  // ── Navigation ────────────────────────────────────────────────────────────
  const prevMonth = () => {
    if (viewMonth === 0) { setViewMonth(11); setViewYear(y => y - 1) }
    else setViewMonth(m => m - 1)
  }
  const nextMonth = () => {
    if (viewMonth === 11) { setViewMonth(0); setViewYear(y => y + 1) }
    else setViewMonth(m => m + 1)
  }
  const goToday = () => { setViewYear(now.getFullYear()); setViewMonth(now.getMonth()); setSelectedDay(now.getDate()) }
  const goTo = (key: string) => {
    setViewYear(parseInt(key.slice(0, 4))); setViewMonth(parseInt(key.slice(5, 7)) - 1); setSelectedDay(parseInt(key.slice(8, 10)))
  }

  // ── Handlers ─────────────────────────────────────────────────────────────
  function handleStatusChange(id: string, s: EventStatus) {
    const next = { ...statuses, [id]: s }
    setStatuses(next)
    saveStatuses(next)
  }
  function handleDeleteLocal(id: string) {
    const next = localEvents.filter(e => e.id !== id)
    setLocalEvents(next)
    saveLocalEvents(next)
  }
  function handleNewEvent(ev: LocalCalendarEvent) {
    const next = [...localEvents, ev]
    setLocalEvents(next)
    saveLocalEvents(next)
  }

  const nowMinute = now.getHours() * 60 + now.getMinutes()
  const label = 'text-[13px] uppercase tracking-widest font-semibold text-white/55'
  const navBtn = 'w-12 h-12 rounded-xl bg-white/5 border border-hairline text-white flex items-center justify-center active:scale-90 active:bg-white/10'

  // ── Render ────────────────────────────────────────────────────────────────
  const header = (
    <div className="flex items-center gap-2 flex-wrap">
      <button onClick={prevMonth} aria-label="Previous month" className={navBtn}><ChevronLeft size={22} /></button>
      <span className="text-xl font-bold text-white tracking-wide min-w-[9.5rem] text-center">{monthName} {viewYear}</span>
      <button onClick={nextMonth} aria-label="Next month" className={navBtn}><ChevronRight size={22} /></button>
      {(!onTodaysMonth || !selectedIsToday) && (
        <button onClick={goToday}
          className="h-12 px-4 rounded-xl bg-white/5 border border-hairline text-[14px] font-semibold text-white/85 active:scale-95">
          Today
        </button>
      )}
      <button onClick={() => setShowNewEvent(true)}
        className="ml-auto h-12 px-4 rounded-xl bg-yellow-400/20 border border-yellow-300/40 text-white text-[14px] font-semibold flex items-center gap-1.5 active:scale-95">
        <Plus size={18} />New event
      </button>
    </div>
  )

  const month = (
    <div className="rounded-2xl bg-white/[0.03] border border-hairline p-2 sm:p-3">
      <div className="grid grid-cols-7 text-center mb-1.5">
        {WEEKDAYS.map(d => (
          <span key={d} className="text-[13px] text-white/45 font-semibold">
            <span className="sm:hidden">{d.slice(0, 2)}</span><span className="hidden sm:inline">{d}</span>
          </span>
        ))}
      </div>
      {monthError && (
        <p className="text-[14px] text-amber-200/80 text-center py-2">This month's calendar did not load. Your own events are still shown.</p>
      )}
      <div className={`grid grid-cols-7 gap-1 ${loadingMonth ? 'opacity-50' : ''} transition-opacity`}>
        {Array.from({ length: firstDay }).map((_, i) => <div key={`pad-${i}`} />)}
        {Array.from({ length: daysInMonth }).map((_, i) => {
          const d     = i + 1
          const dKey  = dateKey(viewYear, viewMonth, d)
          const isT   = dKey === todayKey
          const isSel = d === day
          const evs   = eventsByDay.get(dKey) ?? []
          return (
            <button key={d} onClick={() => setSelectedDay(d)}
              aria-label={`${new Date(viewYear, viewMonth, d).toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' })}, ${evs.length} event${evs.length === 1 ? '' : 's'}`}
              aria-pressed={isSel}
              className={`flex flex-col items-stretch rounded-xl min-h-[3.5rem] lg:min-h-[6rem] p-1 lg:p-1.5 transition-colors text-left
                ${isSel ? 'bg-yellow-400/20 ring-2 ring-yellow-300/70' : isT ? 'bg-white/10' : 'active:bg-white/10'}`}>
              <span className={`self-center lg:self-start text-[14px] font-semibold leading-none w-7 h-7 rounded-full flex items-center justify-center
                ${isT ? 'bg-yellow-400 text-black' : isSel ? 'text-white' : 'text-white/75'}`}>{d}</span>
              {evs.length > 0 && (
                <>
                  {/* Narrow: a dot per event. Wide: the titles themselves. */}
                  <span className="lg:hidden flex gap-[3px] mt-1 justify-center flex-wrap">
                    {evs.slice(0, 3).map((ev, idx) => (
                      <span key={idx} className={`w-1.5 h-1.5 rounded-full ${tone(statusOf(ev), ev.allDay).dot}`} />
                    ))}
                    {evs.length > 3 && <span className="text-[11px] leading-none text-white/50">+{evs.length - 3}</span>}
                  </span>
                  <span className="hidden lg:flex flex-col gap-0.5 mt-1 min-w-0">
                    {evs.slice(0, 3).map((ev, idx) => {
                      const t = tone(statusOf(ev), ev.allDay)
                      return (
                        <span key={idx} className={`text-[12px] leading-tight truncate rounded px-1 py-0.5 border-l-2 ${t.box} ${t.text}`}>
                          {ev.title}
                        </span>
                      )
                    })}
                    {evs.length > 3 && <span className="text-[12px] text-white/50 px-1">+{evs.length - 3} more</span>}
                  </span>
                </>
              )}
            </button>
          )
        })}
      </div>
    </div>
  )

  const dayPanel = (
    <section className="flex flex-col gap-2 min-w-0">
      <div className="flex items-baseline gap-2 px-1 flex-wrap">
        <h3 className="text-[17px] font-bold text-white">
          {new Date(viewYear, viewMonth, day).toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' })}
        </h3>
        {selectedIsToday && <span className="text-[13px] font-semibold text-yellow-200">Today</span>}
        <span className="text-[14px] text-white/50">
          {dayEvents.length === 0 ? 'Nothing planned' : `${dayEvents.length} event${dayEvents.length !== 1 ? 's' : ''}`}
        </span>
      </div>

      <div className="rounded-2xl bg-white/[0.03] border border-hairline py-2">
        {allDayEvs.length > 0 && (
          <div className="px-3 pb-2 flex flex-col gap-1.5">
            {allDayEvs.map(ev => {
              const s = statusOf(ev), t = tone(s, true)
              return (
                <button key={ev.id} onClick={() => setSelectedEvent(ev)}
                  className={`flex items-center gap-2 rounded-xl px-3 h-11 w-full text-left border-l-[3px] active:scale-[0.98] ${t.box}`}>
                  <span className={`text-[14px] font-medium flex-1 truncate ${t.text}`}>{ev.title}</span>
                  <span className="text-[13px] text-white/50 shrink-0">
                    {s?.status === 'accepted' ? '✓ Accepted' : s?.status === 'declined' ? '✗ Declined' : 'All day'}
                  </span>
                </button>
              )
            })}
          </div>
        )}

        {/* Hour-by-hour. No scroller of its own when nested: the widget's
            wrapper is the one scroll container for the whole panel. */}
        <div ref={timelineRef} className={`px-3 ${nested ? '' : 'max-h-[60vh] overflow-y-auto'}`}>
          <div className="relative" style={{ height: (hourTo - hourFrom) * HOUR_H }}>
            {visibleHours.map(h => (
              <div key={h} className="absolute left-0 right-0 border-t border-white/[0.07]"
                style={{ top: topOfMinute(h * 60), height: HOUR_H }}>
                <span className="absolute left-0 top-1 text-[13px] text-white/35 select-none w-11 text-right pr-2 leading-none tabular-nums">
                  {new Date(2000, 0, 1, h).toLocaleTimeString([], { hour: 'numeric' }).replace(' ', '\u202f')}
                </span>
              </div>
            ))}

            {selectedIsToday && (
              <div className="absolute left-0 right-0 z-20 flex items-center pointer-events-none"
                style={{ top: topOfMinute(nowMinute) - 1 }}>
                <span className="w-11 shrink-0" />
                <div className="w-2.5 h-2.5 rounded-full bg-red-400 -ml-1.5 flex-shrink-0" />
                <div className="flex-1 h-0.5 bg-red-400/70" />
              </div>
            )}

            {timedEvs.map(ev => {
              const s       = statusOf(ev), t = tone(s, false)
              const startM  = minuteOfDay(ev.start)
              const endM    = endMinuteOfDay(ev)
              const top     = topOfMinute(startM)
              const height  = Math.max(((Math.max(endM - startM, 30)) / 60) * HOUR_H, 30)
              return (
                <button key={ev.id} onClick={() => setSelectedEvent(ev)}
                  className={`absolute left-12 right-0 rounded-r-xl px-3 py-1.5 overflow-hidden text-left border-l-[3px] flex flex-col justify-start
                              active:brightness-125 ${t.box}`}
                  style={{ top, height }}>
                  <p className={`text-[14px] font-semibold leading-tight truncate ${t.text}`}>{ev.title}</p>
                  {height > 40 && (
                    <p className="text-[13px] leading-tight mt-0.5 text-white/55">
                      {fmtTime(ev.start)}{ev.end.length !== 10 ? ` – ${fmtTime(ev.end)}` : ''}
                      {s?.status === 'accepted' && ' · ✓'}{s?.status === 'rescheduled' && ' · moved'}
                    </p>
                  )}
                </button>
              )
            })}

            {dayEvents.length === 0 && (
              <button onClick={() => setShowNewEvent(true)}
                className="absolute left-12 right-0 h-12 rounded-xl border border-dashed border-white/15 text-[14px] text-white/50 flex items-center justify-center gap-1.5 active:bg-white/5"
                style={{ top: topOfMinute(Math.max(hourFrom, 9) * 60) + 4 }}>
                <Plus size={16} />Add something to this day
              </button>
            )}
          </div>
        </div>
      </div>
    </section>
  )

  const week = (
    <section className="flex flex-col gap-2 min-w-0">
      <h3 className={`${label} px-1`}>Coming up this week</h3>
      {comingUp.length === 0 ? (
        <div className="rounded-2xl bg-white/[0.03] border border-hairline p-4 text-[14px] text-white/50">Nothing in the next seven days.</div>
      ) : (
        <div className="rounded-2xl bg-white/[0.03] border border-hairline flex flex-col divide-y divide-white/5 overflow-hidden">
          {comingUp.map(([k, evs]) => {
            const d = new Date(k + 'T12:00')
            const isToday = k === todayKey
            const tomorrow = k === localDateKey(new Date(now.getTime() + 86_400_000).toISOString())
            return (
              <div key={k} className="flex gap-3 px-3 py-2.5">
                <button onClick={() => goTo(k)} aria-label={`Show ${fmtFullDate(k)}`}
                  className="w-14 shrink-0 flex flex-col items-center justify-center rounded-xl active:bg-white/5 py-1">
                  <span className={`text-[13px] font-semibold ${isToday ? 'text-yellow-200' : 'text-white/55'}`}>
                    {isToday ? 'Today' : tomorrow ? 'Tmrw' : WEEKDAYS[d.getDay()]}
                  </span>
                  <span className="text-[22px] font-bold text-white leading-tight tabular-nums">{d.getDate()}</span>
                </button>
                <div className="flex-1 min-w-0 flex flex-col gap-1">
                  {evs.map(ev => {
                    const t = tone(statusOf(ev), ev.allDay)
                    return (
                      <button key={ev.id} onClick={() => setSelectedEvent(ev)}
                        className="flex items-center gap-2.5 min-h-[2.75rem] px-2 rounded-xl text-left active:bg-white/5">
                        <span className={`w-2 h-2 rounded-full shrink-0 ${t.dot}`} />
                        <span className={`flex-1 min-w-0 truncate text-[15px] ${t.text}`}>{ev.title}</span>
                        <span className="shrink-0 text-[13px] text-white/50 tabular-nums">
                          {ev.allDay ? 'All day' : fmtTime(ev.start)}
                        </span>
                      </button>
                    )
                  })}
                </div>
              </div>
            )
          })}
        </div>
      )}
    </section>
  )

  return (
    <>
      <style>{`@keyframes tsSlideUp { from { transform: translateY(100%) } to { transform: translateY(0) } }`}</style>

      <div className={`flex flex-col gap-4 ${nested ? '' : 'h-full pt-16 px-4 overflow-y-auto'}`}>
        {header}
        <div className="flex flex-col gap-5 lg:grid lg:grid-cols-[minmax(0,3fr)_minmax(340px,2fr)] lg:gap-8 lg:items-start">
          <div className="flex flex-col gap-5 min-w-0">
            {month}
            {/* Under the month on a wide screen; after the day on a narrow one,
                where the day you tapped belongs right under the tap. */}
            <div className="hidden lg:block">{week}</div>
          </div>
          {dayPanel}
          <div className="lg:hidden">{week}</div>
        </div>

        {/* ══ Sheets ════════════════════════════════════════════════════════ */}
        {selectedEvent && (() => {
          // Recurring occurrences have IDs like "base-occ-YYYY-MM-DD" — strip the suffix
          // so status lookups and delete/accept/decline target the original event
          const baseId = occBaseId(selectedEvent.id)
          return (
            <EventDetailSheet
              event={selectedEvent}
              status={statuses[baseId]}
              isLocal={localIds.has(baseId)}
              onClose={() => setSelectedEvent(null)}
              onStatusChange={(_, s) => handleStatusChange(baseId, s)}
              onDelete={() => handleDeleteLocal(baseId)}
            />
          )
        })()}
        {showNewEvent && (
          <NewEventSheet
            defaultDate={selectedKey}
            onClose={() => setShowNewEvent(false)}
            onSave={handleNewEvent}
          />
        )}
      </div>
    </>
  )
}
