import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react'
import { markClipSoundBlocked, setClipSound, useClipSound } from '../hooks/useClipSound'
import { Download, Pause, Play, SkipBack, SkipForward, Volume2, VolumeX } from 'lucide-react'

// Animate's clips: MiniMax H3 makes them with sound, AniSora without. They
// used to be played `muted` always (from when every clip was silent), which
// is why an H3 clip's sound never reached the speakers.
//
// Sound on or off is one choice per device (localStorage `image.clipSound`,
// on by default), shared by the framed and the full-screen view. A browser
// may refuse to start a clip with sound when no tap led to it (a phone opening
// the viewer from a spoken request); then it plays muted and the speaker
// button shows that, and one tap on it brings the sound in.
//
// The clip is drawn inside the viewer's tap-to-fill button, so its controls
// can't be the browser's own (a tap on them would also fill the screen) and
// can't be children of it either. `onElement` hands the <video> out, and
// ClipControls, a sibling, drives it.

export function ClipVideo({
  src, poster, className, onElement,
}: {
  src: string
  poster?: string
  className?: string
  /** The <video> element, for ClipControls beside it. */
  onElement?: (el: HTMLVideoElement | null) => void
}) {
  const ref = useRef<HTMLVideoElement | null>(null)
  const sound = useClipSound()
  // Read inside the src effect without making it re-run (and restart a paused
  // clip) when only the sound changes.
  const soundRef = useRef(sound)
  useEffect(() => { soundRef.current = sound }, [sound])
  // A stable ref callback (the parent passes a state setter): an inline one is
  // detached and re-attached on every render, handing out null each time.
  const setRef = useCallback((el: HTMLVideoElement | null) => {
    ref.current = el
    onElement?.(el)
  }, [onElement])

  // A new clip starts playing; that is what opening one means.
  useEffect(() => {
    const v = ref.current
    if (!v) return
    v.muted = !soundRef.current
    v.play().catch(() => {
      if (v.muted) return
      // Autoplay with sound refused: play muted rather than not at all.
      v.muted = true
      markClipSoundBlocked()
      v.play().catch(() => { /* nothing more to try */ })
    })
  }, [src])

  // The speaker button changes only the sound. It used to call play() too,
  // which would have restarted a clip somebody had just paused.
  useEffect(() => {
    if (ref.current) ref.current.muted = !sound
  }, [sound])

  return (
    <video
      ref={setRef}
      src={src} poster={poster} autoPlay loop muted={!sound} playsInline className={className}
    />
  )
}

function clock(s: number): string {
  if (!Number.isFinite(s) || s < 0) s = 0
  const m = Math.floor(s / 60)
  const sec = Math.floor(s % 60)
  return `${m}:${String(sec).padStart(2, '0')}`
}

/**
 * Play / pause, the scrub bar, the clips either side, sound and download, for
 * a made clip. Two rows (the bar, then the buttons) so the bar keeps its whole
 * width on a phone.
 *
 * `onPrev` / `onNext` step to the neighbouring CLIP, skipping pictures, and
 * are absent rather than disabled at either end (a dead button on a
 * touchscreen is a tap that looks broken). `download` is absent on the kiosk,
 * which has nowhere to save a file.
 */
export function ClipControls({
  video, onPrev, onNext, download, className = '', style,
}: {
  video: HTMLVideoElement | null
  onPrev?: () => void
  onNext?: () => void
  download?: { href: string; name: string }
  className?: string
  style?: CSSProperties
}) {
  const sound = useClipSound()
  const [paused, setPaused] = useState(false)
  const [time, setTime] = useState(0)
  const [duration, setDuration] = useState(0)
  // While a finger is on the bar the clip is held still, and picks up again
  // where it was let go if it was playing before.
  const wasPlaying = useRef(false)
  const dragging = useRef(false)
  const videoRef = useRef(video)
  useEffect(() => { videoRef.current = video }, [video])

  useEffect(() => {
    if (!video) return
    const sync = () => {
      setPaused(video.paused)
      if (!dragging.current) setTime(video.currentTime)
      setDuration(Number.isFinite(video.duration) ? video.duration : 0)
    }
    sync()
    const events = ['play', 'pause', 'timeupdate', 'loadedmetadata', 'durationchange', 'seeked', 'emptied']
    events.forEach(e => video.addEventListener(e, sync))
    // timeupdate fires about four times a second, which makes the thumb step
    // on a 3-second clip; a frame loop while playing keeps it smooth.
    let raf = 0
    const tick = () => {
      if (!video.paused && !dragging.current) setTime(video.currentTime)
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => {
      events.forEach(e => video.removeEventListener(e, sync))
      cancelAnimationFrame(raf)
    }
  }, [video])

  const toggle = () => {
    if (!video) return
    if (video.paused) void video.play().catch(() => { /* refused; the button stays on Play */ })
    else video.pause()
  }

  const startDrag = () => {
    if (!video || dragging.current) return
    dragging.current = true
    wasPlaying.current = !video.paused
    video.pause()
  }
  const endDrag = () => {
    if (!video || !dragging.current) return
    dragging.current = false
    if (wasPlaying.current) void video.play().catch(() => {})
  }
  const seek = (t: number) => {
    setTime(t)
    const v = videoRef.current
    if (v) v.currentTime = t
  }

  const pct = duration > 0 ? (time / duration) * 100 : 0
  const btn = 'w-12 h-12 rounded-full flex items-center justify-center text-white active:scale-90 active:bg-white/25 transition'

  return (
    <div
      data-noswipe
      onClick={e => e.stopPropagation()}
      style={style}
      className={`rounded-2xl bg-black/60 backdrop-blur px-3 pt-1 pb-2 text-white ${className}`}
    >
      <div className="flex items-center gap-3">
        <span className="text-[14px] tabular-nums text-white/75 w-10 text-right">{clock(time)}</span>
        <input
          type="range"
          aria-label="Position in the clip"
          min={0}
          max={duration || 0}
          step={0.01}
          value={Math.min(time, duration || 0)}
          disabled={!duration}
          onPointerDown={startDrag}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onKeyDown={startDrag}
          onKeyUp={endDrag}
          onChange={e => seek(Number(e.target.value))}
          className="clip-scrub flex-1 min-w-0"
          style={{ ['--scrub-val' as string]: `${pct}%` }}
        />
        <span className="text-[14px] tabular-nums text-white/75 w-10">{clock(duration)}</span>
      </div>
      <div className="flex items-center justify-center gap-2">
        {onPrev
          ? <button type="button" onClick={onPrev} aria-label="Previous clip" className={btn}><SkipBack size={22} /></button>
          : <span className="w-12" />}
        <button
          type="button"
          onClick={toggle}
          aria-label={paused ? 'Play the clip' : 'Pause the clip'}
          className="w-14 h-14 rounded-full bg-white text-black flex items-center justify-center active:scale-90 transition"
        >
          {paused ? <Play size={26} fill="currentColor" className="ml-0.5" /> : <Pause size={26} fill="currentColor" />}
        </button>
        {onNext
          ? <button type="button" onClick={onNext} aria-label="Next clip" className={btn}><SkipForward size={22} /></button>
          : <span className="w-12" />}
        <button
          type="button"
          onClick={() => setClipSound(!sound)}
          aria-label={sound ? 'Turn the clip’s sound off' : 'Turn the clip’s sound on'}
          className={btn}
        >
          {sound ? <Volume2 size={22} /> : <VolumeX size={22} />}
        </button>
        {download && (
          <a href={download.href} download={download.name} aria-label="Download the clip" className={btn}>
            <Download size={22} />
          </a>
        )}
      </div>
    </div>
  )
}
