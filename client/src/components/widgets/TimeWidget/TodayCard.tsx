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
import { glassStyle } from '../glass'

export function TodayCard({ onOpen, timersRunning = 0 }: { onOpen: () => void; timersRunning?: number }) {
  const now = useClock()
  const { events, error } = useCalendar()
  const { weather } = useWeather()
  const next = events.find(e => new Date(e.end) > now)

  return (
    // No "Today" heading: the greeting above it already says what this is.
    <section>
      <button type="button" onClick={onOpen}
        className="w-full text-left rounded-[24px] border p-4 flex items-center gap-4 active:scale-[0.99] transition"
        style={glassStyle(TIME_ACCENT)}>
        <span className="min-w-0 flex-1 flex flex-col gap-1.5">
          <span className="text-[19px] font-semibold leading-tight">{now.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' })}</span>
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
        {/* The temperature as the card's one big number, the way a phone's
            own weather widget shows it, with the sky under it. */}
        {weather ? (
          <span className="shrink-0 flex flex-col items-end">
            <span className="text-[34px] font-bold font-display leading-none tabular-nums">{Math.round(weather.temp)}°</span>
            <span className="text-[13px] text-white/60 capitalize max-w-[110px] truncate">{weather.description}</span>
          </span>
        ) : (
          <ChevronRight size={20} className="text-white/40 shrink-0" />
        )}
      </button>
    </section>
  )
}
