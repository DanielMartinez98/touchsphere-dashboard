import { motion } from 'framer-motion'
import { StatusBar } from './StatusBar'
import { TimeCollapsed } from './widgets/TimeWidget/TimeWidget'
import { GLASS, glassStyle } from './widgets/glass'
import { useRipple } from '../hooks/useRipple'
import { useMedia } from '../hooks/useMinWidth'
import type { AppMode } from '../hooks/useAppMode'
import type { TimersApi } from '../hooks/useTimers'
import type { StopwatchApi } from '../hooks/useStopwatch'

/** The Time card's accent: the yellow the top-right corner carried. */
const TIME_ACCENT = '#facc15'

/** Matches Widget's `sm:portrait:` rows: a portrait screen from 640px wide. */
const HEADER_QUERY = '(min-width: 640px) and (orientation: portrait)'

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
 * The top of the screen: the clock, date, weather, next event and any running
 * timer, with the Work | Rest switch and the lock.
 *
 * Two shapes, chosen by the screen:
 *
 * - **Portrait** (the 720x1280 kiosk, an upright iPad): a full-width header
 *   card, 148px tall, with a 58px clock on the left and the switch on the
 *   right. The four cards sit in two rows under and over it (Widget's
 *   `sm:portrait:` positions count on that height). The clock used to be a
 *   narrow column squeezed between two corners, at 30px, the size of a
 *   corner's own numbers, so the one thing everybody glances at was no easier
 *   to read than an unread count.
 * - **Landscape** (a computer): a floating capsule at the top centre, the
 *   switch beside the clock from `xl`, above it below that, since a 1024px
 *   screen has no room for both beside two cards.
 *
 * Centred with inset-x-0 + mx-auto rather than a translate: a transformed
 * ancestor turns the mode picker's `fixed inset-0` click-catcher into a box
 * the size of the hub, and tapping beside the picker would no longer close it.
 */
export function TopHub({ mode, hasCred, setMode, createPassword, timers, stopwatch, onOpenTime }: Props) {
  const { onPointerDown, rippleLayer } = useRipple(`${TIME_ACCENT}4d`)
  const header = useMedia(HEADER_QUERY)
  const style = { ...glassStyle(TIME_ACCENT), top: undefined }

  if (header) {
    return (
      <div
        className={`absolute top-3 inset-x-3 z-20 h-[148px] rounded-[28px] ${GLASS} flex items-stretch`}
        style={style}
      >
        <motion.button
          type="button"
          onClick={onOpenTime}
          onPointerDown={onPointerDown}
          whileTap={{ scale: 0.98 }}
          aria-label="Calendar, clock and weather"
          className="relative overflow-hidden flex-1 min-w-0 flex flex-col items-start justify-center gap-0.5 pl-6 pr-2 rounded-[28px] text-left cursor-pointer"
        >
          {rippleLayer}
          <TimeCollapsed timers={timers} stopwatch={stopwatch} align="start" big />
        </motion.button>
        <div className="shrink-0 flex flex-col items-end justify-start pt-4 pr-4">
          <StatusBar mode={mode} hasCred={hasCred} setMode={setMode} createPassword={createPassword} embedded />
        </div>
      </div>
    )
  }

  return (
    <div
      className={`absolute inset-x-0 mx-auto w-fit z-20 top-3 xl:top-5 flex flex-col xl:flex-row-reverse items-center gap-2 xl:gap-3 px-3 py-2.5 rounded-[28px] ${GLASS}`}
      style={style}
    >
      <StatusBar mode={mode} hasCred={hasCred} setMode={setMode} createPassword={createPassword} embedded />
      <motion.button
        type="button"
        onClick={onOpenTime}
        onPointerDown={onPointerDown}
        whileTap={{ scale: 0.96 }}
        aria-label="Calendar, clock and weather"
        className="relative overflow-hidden flex flex-col items-center gap-1 rounded-2xl px-2 py-1 w-[260px] cursor-pointer"
      >
        {rippleLayer}
        <TimeCollapsed timers={timers} stopwatch={stopwatch} align="center" />
      </motion.button>
    </div>
  )
}
