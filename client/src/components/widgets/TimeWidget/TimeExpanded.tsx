// The Time panel: Clock, Calendar and Weather, opened from the hub card at the
// top centre (and from the phone's Today card).
//
// Laid out the way the Draw tab is since its redesign: a title and one
// segmented switch on a single row clear of the close button, then the page,
// one column on the kiosk and a phone and two from 1024px. The tab last used
// is remembered per device — the old rule (always open on the clock, because
// the hub already shows the next event) made the calendar and the weather a
// second tap every single time for whoever opens this mostly for one of them.
//
// Natural height, no scroller of its own: Widget's wrapper is the one scroll
// container for every expanded panel, and a second one inside it is a dead
// zone for a finger that starts its drag there.

import { useState } from 'react'
import { CalendarDays, Clock, CloudSun } from 'lucide-react'
import ClockTab from './ClockTab'
import CalendarExpanded from '../CalendarWidget/CalendarExpanded'
import WeatherTab from './WeatherTab'
import { Segmented } from './parts'
import { loadPref, savePref } from './prefs'
import type { TimersApi } from '../../../hooks/useTimers'
import type { StopwatchApi } from '../../../hooks/useStopwatch'

type Tab = 'clock' | 'calendar' | 'weather'
const TABS = ['clock', 'calendar', 'weather'] as const
const TITLES: Record<Tab, string> = { clock: 'Clock and timers', calendar: 'Calendar', weather: 'Weather' }
const ICONS: Record<Tab, React.ReactElement> = {
  clock:    <Clock size={20} className="text-yellow-300" />,
  calendar: <CalendarDays size={20} className="text-yellow-300" />,
  weather:  <CloudSun size={20} className="text-yellow-300" />,
}

export default function TimeExpanded({ timers, stopwatch }: { timers?: TimersApi; stopwatch?: StopwatchApi }) {
  const [tab, setTabState] = useState<Tab>(() => loadPref('time.tab', TABS, 'clock'))
  const setTab = (t: Tab) => { setTabState(t); savePref('time.tab', t) }
  const running = (timers?.timers.length ?? 0) + (timers?.ringing.length ?? 0) + (stopwatch?.running ? 1 : 0)

  return (
    <div
      className="flex flex-col gap-4 pt-16 lg:pt-5"
      style={{
        paddingLeft:   'max(1rem, env(safe-area-inset-left))',
        paddingRight:  'max(1rem, env(safe-area-inset-right))',
        paddingBottom: 'max(1.5rem, env(safe-area-inset-bottom))',
      }}
    >
      {/* pr-16 on a wide screen keeps the switch clear of the close button,
          which this row shares the top edge with there. */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 lg:pr-16">
        <span className="hidden sm:flex items-center gap-2 mr-auto">
          {ICONS[tab]}
          <h2 className="text-lg font-semibold text-white">{TITLES[tab]}</h2>
        </span>
        <Segmented
          label="Clock, calendar or weather"
          value={tab}
          onChange={setTab}
          className="w-full sm:w-auto"
          options={[
            { id: 'clock',    label: 'Clock',    icon: <Clock size={16} />, badge: running || undefined },
            { id: 'calendar', label: 'Calendar', icon: <CalendarDays size={16} /> },
            { id: 'weather',  label: 'Weather',  icon: <CloudSun size={16} /> },
          ]}
        />
      </div>

      {tab === 'clock' && <ClockTab timers={timers} stopwatch={stopwatch} />}
      {tab === 'calendar' && <CalendarExpanded nested />}
      {tab === 'weather' && <WeatherTab />}
    </div>
  )
}
