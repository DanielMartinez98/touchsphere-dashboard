// A wall screen reloads itself when the server changes build.
//
// The kiosk is a page that stays open for weeks. An update replaces the server
// under it, the page's EventSource reconnects, and nothing else happens: the
// wall keeps running the old code until someone reloads it, and a kiosk has no
// keyboard to do that with. (2026-12-29: the Pi drew the full-quality avatar
// for two days after the light profile shipped, for exactly this reason.)
//
// The server names its build in a `hello` frame on every connection. The first
// one heard is the build this page came from; a different one later means the
// server was replaced, and the page reloads at the next quiet moment: nobody
// touched it for a minute and the assistant is not mid-turn.

import { useEffect, useRef } from 'react'
import { onServerEvent } from './useServerEvents'
import { clientLog } from '../utils/clientLog'
import { useBrowse } from './useBrowse'
import { useImageTarget } from './useImageOverlay'
import { useGuideTarget } from './useGuideOverlay'
import { usePlexPlayerTarget } from './usePlex'

const QUIET_MS = 60_000
const RETRY_MS = 10_000

export function useBuildReload(enabled: boolean, busy: boolean): void {
  // A film, a page, a picture or a guide on screen is not a quiet moment.
  const browse = useBrowse(), image = useImageTarget(), guide = useGuideTarget(), plex = usePlexPlayerTarget()
  const occupied = busy || !!(browse || image || guide || plex)
  const busyRef = useRef(occupied)
  useEffect(() => { busyRef.current = occupied }, [occupied])

  useEffect(() => {
    if (!enabled) return
    let first: string | null = null
    let timer: ReturnType<typeof setInterval> | null = null
    let lastTouch = 0
    const touched = () => { lastTouch = Date.now() }
    window.addEventListener('pointerdown', touched, true)
    window.addEventListener('keydown', touched, true)

    const tryReload = () => {
      if (busyRef.current || Date.now() - lastTouch < QUIET_MS) return
      clientLog('info', 'reloading: the server is on a new build')
      // Give the log line a moment to leave before the page goes.
      setTimeout(() => window.location.reload(), 300)
      if (timer) { clearInterval(timer); timer = null }
    }
    const off = onServerEvent('hello', (raw) => {
      const sha = (raw as { sha?: unknown } | null)?.sha
      if (typeof sha !== 'string' || !sha) return
      if (first === null) { first = sha; return }
      if (sha === first || timer) return
      timer = setInterval(tryReload, RETRY_MS)
      tryReload()
    })
    return () => {
      off()
      if (timer) clearInterval(timer)
      window.removeEventListener('pointerdown', touched, true)
      window.removeEventListener('keydown', touched, true)
    }
  }, [enabled])
}
