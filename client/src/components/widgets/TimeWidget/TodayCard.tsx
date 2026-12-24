// The phone's way into the Time panel.
//
// The phone's tab bar dropped Time when Agents needed the slot ("the clock is
// on the phone's own screen"), which left the calendar, the week's weather and
// the kiosk's timers with no way in from a phone at all. This card is the
// first thing on the phone's home screen: today's date, the weather in one
// line, what is next on the calendar, and a running timer if there is one. A
// tap opens the same panel the hub card opens on the wall.

import { CalendarDays, ChevronRight, Hourglass } from 'lucide-react'
import { useClock } from '../../../hooks/useClock'
import { useCalendar } from '../../../hooks/useCalendar'
import { useWeather } from '../../../hooks/useWeather'
import { TIME_ACCENT } from './prefs'

export function TodayCard({ onOpen, timersRunning = 0 }: { onOpen: () => void; timersRunning?: number }) {
  const now = useClock()
  const { events, error } = useCalendar()
  const { weather } = useWeather()
  const next = events.find(e => new Date(e.end) > now)

  return (
    <section>
      <h3 className="text-[14px] uppercase tracking-widest font-semibold mb-2" style={{ color: TIME_ACCENT }}>Today</h3>
      <button type="button" onClick={onOpen}
        className="w-full text-left rounded-2xl border p-4 flex items-center gap-3 active:scale-[0.99] transition"
        style={{ borderColor: `${TIME_ACCENT}40`, background: `${TIME_ACCENT}0d` }}>
        <span className="min-w-0 flex-1 flex flex-col gap-1">
          <span className="flex items-baseline gap-2 flex-wrap">
            <span className="text-[17px] font-semibold">{now.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' })}</span>
            {weather && (
              <span className="text-[15px] text-white/70">
                {Math.round(weather.temp)}° <span className="capitalize">{weather.description}</span>
              </span>
            )}
          </span>
          <span className="flex items-center gap-1.5 text-[15px] min-w-0">
            <CalendarDays size={15} className="text-yellow-300/80 shrink-0" />
            {error ? (
              <span className="text-white/50">Calendar unavailable</span>
            ) : next ? (
              <span className="truncate text-white/85">
                {next.allDay ? 'All day' : new Date(next.start).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })} · {next.title}
              </span>
            ) : (
              <span className="text-white/50">Nothing left today</span>
            )}
          </span>
          {timersRunning > 0 && (
            <span className="flex items-center gap-1.5 text-[14px] text-yellow-200/90">
              <Hourglass size={14} />{timersRunning} timer{timersRunning === 1 ? '' : 's'} running on the kiosk
            </span>
          )}
        </span>
        <ChevronRight size={20} className="text-white/40 shrink-0" />
      </button>
    </section>
  )
}
