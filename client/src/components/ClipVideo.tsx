import { useEffect, useRef, type CSSProperties } from 'react'
import { markClipSoundBlocked, setClipSound, useClipSound } from '../hooks/useClipSound'
import { Volume2, VolumeX } from 'lucide-react'

// Animate's clips: MiniMax H3 makes them with sound, AniSora without. They
// used to be played `muted` always (from when every clip was silent), which
// is why an H3 clip's sound never reached the speakers.
//
// Sound on or off is one choice per device (localStorage `image.clipSound`,
// on by default), shared by the framed and the full-screen view. A browser
// may refuse to start a clip with sound when no tap led to it (a phone opening
// the viewer from a spoken request); then it plays muted and the speaker
// button shows that, and one tap on it brings the sound in.

export function ClipVideo({ src, poster, className }: { src: string; poster?: string; className?: string }) {
  const ref = useRef<HTMLVideoElement>(null)
  const sound = useClipSound()

  useEffect(() => {
    const v = ref.current
    if (!v) return
    v.muted = !sound
    v.play().catch(() => {
      if (v.muted) return
      // Autoplay with sound refused: play muted rather than not at all.
      v.muted = true
      markClipSoundBlocked()
      v.play().catch(() => { /* nothing more to try */ })
    })
  }, [sound, src])

  return <video ref={ref} src={src} poster={poster} autoPlay loop muted={!sound} playsInline className={className} />
}

/** The speaker button laid over a clip. A sibling of the clip's tap target, never inside it. */
export function ClipSoundButton({ className = '', style }: { className?: string; style?: CSSProperties }) {
  const sound = useClipSound()
  return (
    <button
      type="button"
      onClick={e => { e.stopPropagation(); setClipSound(!sound) }}
      style={style}
      aria-label={sound ? 'Turn the clip’s sound off' : 'Turn the clip’s sound on'}
      className={`absolute z-10 flex items-center gap-2 rounded-full bg-black/60 text-white px-4 h-12 text-base font-medium backdrop-blur ${className}`}
    >
      {sound ? <Volume2 size={22} /> : <VolumeX size={22} />}
      <span>{sound ? 'Sound on' : 'Sound off'}</span>
    </button>
  )
}
