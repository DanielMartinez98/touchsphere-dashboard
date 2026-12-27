// Lip-sync tap for the VRM avatar.
//
// Reads the amplitude of the assistant's TTS reply so the avatar's mouth can
// open in time with it. The reply is an HTMLAudioElement (see useVoice's
// speakText), which we route through a WebAudio AnalyserNode.
//
// ── The speaker-routing hazard ───────────────────────────────────────────────
// The moment an element is passed to createMediaElementSource(), its audio no
// longer leaves via the element — it leaves via the AudioContext. That means
// HTMLAudioElement.setSinkId() stops selecting the speaker, and the context's
// own sink takes over. useVoice relies on element.setSinkId() to honour the
// output device picked in Settings → Hardware, so tapping the audio naively
// would silently send the reply to the wrong speaker.
//
// So: we only tap when we can guarantee routing still works — either the user
// is on the default output (nothing to route), or AudioContext.setSinkId is
// available (Chromium 110+) and we move the routing there. If neither holds,
// attach() returns false and the caller keeps the untapped path: correct audio
// output beats a moving mouth.

type ContextWithSink = AudioContext & { setSinkId?: (id: string) => Promise<void> }

let ctx: ContextWithSink | null = null
let analyser: AnalyserNode | null = null
// Explicitly ArrayBuffer-backed: a bare `Float32Array` annotation widens to
// ArrayBufferLike, which getFloatTimeDomainData won't accept.
let buf: Float32Array<ArrayBuffer> | null = null
let smoothed = 0

/** Envelope tuning — attack fast enough to catch consonants, release slow
 *  enough that the jaw doesn't chatter between syllables. */
const ATTACK = 0.5
const RELEASE = 0.15
/** Speech RMS is small; scale it into a usable 0..1 mouth-open range. */
const GAIN = 6

/**
 * Route `audio` through an analyser so getMouthLevel() tracks it.
 *
 * @param outputDeviceId the sink the caller wants ('default' = OS default)
 * @returns true if the tap was attached AND routing is handled here (caller must
 *          NOT call element.setSinkId); false if the caller should proceed with
 *          its normal untapped playback path.
 */
export async function attachLipSync(audio: HTMLAudioElement, outputDeviceId: string): Promise<boolean> {
  const wantsSpecificSink = Boolean(outputDeviceId) && outputDeviceId !== 'default'

  try {
    if (!ctx) {
      const Ctor = window.AudioContext
        || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
      ctx = new Ctor() as ContextWithSink
    }

    // A specific speaker was chosen but this engine can't move an AudioContext
    // to it — refuse the tap so element.setSinkId stays in charge.
    if (wantsSpecificSink && typeof ctx.setSinkId !== 'function') {
      console.warn('[lipsync] AudioContext.setSinkId unavailable — skipping tap to preserve speaker routing')
      return false
    }

    if (ctx.state === 'suspended') await ctx.resume()

    if (!analyser) {
      analyser = ctx.createAnalyser()
      analyser.fftSize = 1024
      analyser.smoothingTimeConstant = 0.2
      analyser.connect(ctx.destination)
      buf = new Float32Array(analyser.fftSize)
    }

    // Follow the user's speaker choice on the context instead of the element.
    if (typeof ctx.setSinkId === 'function') {
      try {
        await ctx.setSinkId(wantsSpecificSink ? outputDeviceId : '')
      } catch (err) {
        console.warn('[lipsync] AudioContext.setSinkId failed:', err)
        // Couldn't honour an explicit device choice — don't tap.
        if (wantsSpecificSink) return false
      }
    }

    // An element can only be adopted by one MediaElementSource ever; speakText
    // builds a fresh Audio() per utterance, so this is always a new element.
    ctx.createMediaElementSource(audio).connect(analyser)
    return true
  } catch (err) {
    console.warn('[lipsync] tap failed, falling back to untapped playback:', err)
    return false
  }
}

// Test hook for the dev lab (avatar-lab.html), which films her talking on a
// machine with no audio device: a number here is returned as the level and
// opens the mouth as a plain 'aa'. null (the default) changes nothing.
let levelOverride: number | null = null
export function setMouthLevelOverride(level: number | null) {
  levelOverride = level
}

/**
 * Current mouth openness, 0..1. Called once per animation frame by the avatar.
 * Returns 0 when nothing is playing (the analyser just reads silence).
 */
export function getMouthLevel(): number {
  if (levelOverride !== null) return levelOverride
  if (!analyser || !buf) return 0
  analyser.getFloatTimeDomainData(buf)
  let sum = 0
  for (let i = 0; i < buf.length; i++) sum += buf[i]! * buf[i]!
  const rms = Math.sqrt(sum / buf.length)
  const target = Math.min(1, rms * GAIN)
  // Asymmetric envelope: snap open, ease closed.
  const k = target > smoothed ? ATTACK : RELEASE
  smoothed += (target - smoothed) * k
  return smoothed
}

/** Drop the mouth to closed immediately (playback interrupted / turn ended). */
export function resetLipSync() {
  smoothed = 0
}

// ── Vowel shapes ──────────────────────────────────────────────────────────────
// A mouth that only opens and shuts reads as a puppet. The five visemes every
// VRM ships (aa ih ou ee oh) are what make speech look like words, and the
// spectrum gives a cheap, good-enough guess at which vowel is sounding: an open
// "a" puts its energy low-mid (high first formant), "i"/"e" add a strong band
// up around 2–3 kHz (high second formant), "u"/"o" keep it all low. No phoneme
// recogniser — just the balance of three bands, smoothed so the shape glides.

let freq: Float32Array<ArrayBuffer> | null = null
// (openness, frontness) of each viseme, in getMouthShape's terms: aa ih ou ee oh.
const VOWEL_AT: [number, number][] = [[0.8, 0.1], [0.12, 0.5], [0.25, 0], [0.3, 0.8], [0.55, 0.05]]
const shape = { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 }
/** How fast the viseme weights follow their targets, per second (0.45 a frame at 60 fps). */
const MOUTH_SHAPE_RATE = 36
export type MouthShape = typeof shape

/** Band energy (linear) between two frequencies, from the analyser's dB bins. */
function band(lo: number, hi: number, binHz: number): number {
  let s = 0
  const a = Math.max(1, Math.floor(lo / binHz)), b = Math.min(freq!.length - 1, Math.ceil(hi / binHz))
  for (let i = a; i <= b; i++) s += Math.pow(10, freq![i]! / 20)
  return s / Math.max(1, b - a + 1)
}

/**
 * Viseme weights for this frame, each 0..1, summing to about the mouth level.
 * Call after getMouthLevel() (it reuses that frame's envelope). All zero when
 * nothing is playing. `dt` is the frame's length in seconds.
 */
export function getMouthShape(level: number, dt = 1 / 60): MouthShape {
  const target = { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 }
  if (analyser && ctx && level > 0.02) {
    if (!freq || freq.length !== analyser.frequencyBinCount) freq = new Float32Array(analyser.frequencyBinCount)
    analyser.getFloatFrequencyData(freq)
    const binHz = ctx.sampleRate / analyser.fftSize
    const low = band(150, 550, binHz)      // F1 of closed vowels, voicing
    const mid = band(550, 1100, binHz)     // F1 of open vowels
    const high = band(1700, 3200, binHz)   // F2 of front vowels
    // Two cues, each a ratio so loudness drops out: how open (F1 sitting in
    // the mid band rather than the low one) and how front (F2 energy up high,
    // against the voicing below it — weak in absolute terms because a voice's
    // spectrum falls off with frequency, hence the ×4). Each vowel is a point
    // in that plane; the nearest ones win, softly.
    const body = low + mid + 1e-9
    const open = mid / body, front = Math.min(1.5, (high / body) * 4)
    const scores = VOWEL_AT.map(([o, f]) => Math.exp(-((open - o) ** 2 + (front - f) ** 2) / 0.02))
    const tot = scores.reduce((a, b) => a + b, 0) + 1e-9
    const names = ['aa', 'ih', 'ou', 'ee', 'oh'] as const
    names.forEach((n, i) => { target[n] = (scores[i]! / tot) * level })
  } else if (levelOverride !== null) {
    target.aa = level
  }
  // The shape glides to its target with a time constant of about 30 ms: the
  // same glide at 20 fps on the Pi as at 60 on a desk (it used to be 45% of
  // the gap per CALL, so a slow frame rate had a sluggish mouth).
  const blend = 1 - Math.exp(-Math.max(0, dt) * MOUTH_SHAPE_RATE)
  for (const k of Object.keys(shape) as (keyof MouthShape)[]) shape[k] += (target[k] - shape[k]) * blend
  return shape
}
