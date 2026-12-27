// Calendar and clock, merged into one card. It was the top-right corner; it
// now hangs from the top centre with the work/rest switch (TopHub.tsx), which
// frees the top-right corner for the agents' status.
//
// They were two separate corners (calendar top-right, clock bottom-right) until
// the bottom-left slot was needed for image generation. Merging them is the
// cheap move because they answer the same question from two directions — "what
// time is it and what's next" — and a glance at the corner now answers both
// without a second tap.
//
// The collapsed pill is ordered by how often it's actually read: the time is the
// thing you look up twenty times a day, so it stays the big number the clock
// pill always was; the weather sits beside the date (it moved in from the
// top-left corner when Plex needed it — one line, temperature and sky, since
// the full map is a tab away); the next event sits under that, and a running
// timer or alarm keeps its purple badge at the bottom.

import { useState } from 'react'
import { CalendarDays, Timer, AlarmClock, Hourglass, Thermometer } from 'lucide-react'
import { useClock } from '../../../hooks/useClock'
import { useCalendar } from '../../../hooks/useCalendar'
import { useWeather } from '../../../hooks/useWeather'

const ICON_URL = (code: string) => `https://openweathermap.org/img/wn/${code}@2x.png`

function WeatherLine({ justify }: { justify: string }) {
  const { weather, error } = useWeather()
  const [iconError, setIconError] = useState(false)
  if (error || !weather) return null
  return (
    <span className={`flex items-center gap-1 w-full ${justify} -mt-0.5`}>
      {iconError ? (
        <Thermometer size={16} className="text-sky-300 shrink-0" />
      ) : (
        <img src={ICON_URL(weather.icon)} alt="" className="w-7 h-7 -my-1.5 shrink-0" onError={() => setIconError(true)} />
      )}
      <span className="text-sm font-semibold tabular-nums text-white">{Math.round(weather.temp)}°</span>
      <span className="text-[14px] text-ink-dim capitalize truncate">{weather.description}</span>
    </span>
  )
}
import { formatRemaining, formatClock, type TimersApi } from '../../../hooks/useTimers'
import { formatStopwatch, type StopwatchApi } from '../../../hooks/useStopwatch'

export function TimeCollapsed({ timers, stopwatch, align = 'end', big = false }: {
  timers?: TimersApi
  stopwatch?: StopwatchApi
  /** 'end' for a right-hand corner, 'center' for the hub's capsule on a
   *  computer, 'start' for the full-width header on a portrait screen. */
  align?: 'end' | 'center' | 'start'
  /** The header's clock: large enough to read from across the room. */
  big?: boolean
}) {
  const justify = align === 'center' ? 'justify-center' : align === 'start' ? 'justify-start' : 'justify-end'
  const now = useClock()
  const { events, error } = useCalendar()

  const time = now.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  const date = now.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })

  const upcoming = events.filter(e => new Date(e.end) > now)
  const next = upcoming[0]

  // Surface the most relevant active tool so the pill hints these exist: a
  // running stopwatch, else the soonest pending timer/alarm.
  const soonest = timers?.timers[0]
  let badge: { icon: React.ReactElement; text: string } | null = null
  if (stopwatch?.running) {
    badge = { icon: <Timer size={16} />, text: formatStopwatch(stopwatch.elapsed) }
  } else if (soonest) {
    badge = soonest.kind === 'alarm'
      ? { icon: <AlarmClock size={16} />, text: formatClock(soonest.fireAt) }
      : { icon: <Hourglass size={16} />, text: formatRemaining(soonest.fireAt - now.getTime()) }
  }

  return (
    <>
      {big ? (
        <>
          <span className="text-[58px] font-bold font-display tracking-tight tabular-nums text-white leading-[0.95]">{time}</span>
          <span className="flex items-center gap-2 w-full mt-1">
            <span className="text-[16px] text-white/75 shrink-0">{date}</span>
            <WeatherLine justify="justify-start" />
          </span>
        </>
      ) : (
        <>
          <span className="text-3xl font-bold font-display tracking-tight tabular-nums text-white">{time}</span>
          <span className="text-sm text-ink-mid">{date}</span>
          <WeatherLine justify={justify} />
        </>
      )}

      {/* The agenda line. Deliberately one line and truncated — the pill is a
          glance, and the full day is one tap away in the Calendar tab. */}
      <span className={`mt-1 flex items-center gap-1.5 w-full ${justify}`}>
        <CalendarDays size={15} className="text-yellow-300/80 shrink-0" />
        {error ? (
          <span className="text-[14px] text-red-400">Calendar unavailable</span>
        ) : next ? (
          <span className={`text-[14px] text-cyan-300 font-semibold truncate ${align === 'center' ? 'text-center' : align === 'start' ? 'text-left' : 'text-right'}`}>
            {/* numeric, not 2-digit: "1:00 PM", as the phone's Today card and
                every calendar write it, rather than "01:00 PM". */}
            {next.allDay ? 'All day' : new Date(next.start).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}
            {' · '}{next.title}
          </span>
        ) : (
          <span className="text-[14px] text-ink-dim">Nothing left today</span>
        )}
      </span>

      {badge && (
        <span className="flex items-center gap-1.5 text-purple-300 text-sm font-display tabular-nums">
          <span aria-hidden>{badge.icon}</span>
          {badge.text}
        </span>
      )}
    </>
  )
}
