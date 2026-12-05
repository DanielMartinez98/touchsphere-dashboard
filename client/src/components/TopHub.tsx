import { motion } from 'framer-motion'
import { StatusBar } from './StatusBar'
import { TimeCollapsed } from './widgets/TimeWidget/TimeWidget'
import { useRipple } from '../hooks/useRipple'
import type { AppMode } from '../hooks/useAppMode'
import type { TimersApi } from '../hooks/useTimers'
import type { StopwatchApi } from '../hooks/useStopwatch'

/** The Time card's accent: the yellow the top-right corner carried. */
const TIME_ACCENT = '#facc15'

interface Props {
  mode: AppMode
  hasCred: boolean
  setMode: (m: AppMode) => void
  createPassword: (pw: string) => Promise<void>
  timers: TimersApi
  stopwatch: StopwatchApi
  /** Opens (or closes) the Time panel: calendar, clock and weather. */
  onOpenTime: () => void
}

/**
 * The top centre of the kiosk: the work/rest switch and, under it, the clock,
 * date, weather, next event and any running timer.
 *
 * The clock card was the top-right corner. It moved here so that corner is
 * free for the agents' status, and because the time and the mode are the two
 * things that describe the whole screen rather than one job on it.
 *
 * Two layouts from one tree. Portrait (the 720×1280 Pi) is a column hanging
 * from the top edge, narrow enough to sit between the two top corners. In
 * landscape (a computer) the sphere's top edge comes up to ~20% of the height,
 * so a column would run into it; there the switch goes beside the card and
 * the hub is as short as a corner.
 *
 * Centred with inset-x-0 + mx-auto rather than a translate: a transformed
 * ancestor turns the mode picker's `fixed inset-0` click-catcher into a box
 * the size of the hub, and tapping beside the picker would no longer close it.
 */
export function TopHub({ mode, hasCred, setMode, createPassword, timers, stopwatch, onOpenTime }: Props) {
  const { onPointerDown, rippleLayer } = useRipple(`${TIME_ACCENT}4d`)
  return (
    <div
      className="absolute inset-x-0 mx-auto w-fit z-20 flex flex-col landscape:flex-row-reverse items-center gap-2 landscape:gap-3 px-3 pt-2 pb-3 landscape:pb-2 rounded-b-3xl bg-black/60 backdrop-blur-md border border-t-0"
      style={{
        top: 'env(safe-area-inset-top)',
        borderColor: `${TIME_ACCENT}59`,
        boxShadow: `0 0 24px 0 ${TIME_ACCENT}40, inset 0 0 16px ${TIME_ACCENT}14`,
      }}
    >
      <StatusBar mode={mode} hasCred={hasCred} setMode={setMode} createPassword={createPassword} embedded />
      <motion.button
        type="button"
        onClick={onOpenTime}
        onPointerDown={onPointerDown}
        whileTap={{ scale: 0.95 }}
        aria-label="Calendar, clock and weather"
        // 100vw − 480px is what the two top corners (230px each at most, plus
        // a gutter) leave; 160px is the 640px floor, 300px the computer's cap.
        className="relative overflow-hidden flex flex-col items-center gap-1 rounded-2xl px-2 py-1 w-[clamp(160px,calc(100vw-500px),280px)] landscape:w-[260px] cursor-pointer"
      >
        {rippleLayer}
        <TimeCollapsed timers={timers} stopwatch={stopwatch} align="center" />
      </motion.button>
    </div>
  )
}
