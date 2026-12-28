// ── Eyes ─────────────────────────────────────────────────────────────────────
//
// One controller for where she looks and when she blinks. The numbers are the
// guide's (docs/avatar-animation-guide.md §5, from "Eyes Alive" and the blink
// studies it cites): she looks AT the viewer most of the time and away in
// short glances that always come home; she looks away more while talking than
// while listening; a held gaze is kept alive by tiny darts; an eye movement is
// a jump, never an ease, and it leads the head; a big shift or a head turn
// comes with a blink; the lids close faster than they open.
//
// The old code drew a random offset every second or so and never returned to
// the viewer, which read as a wandering stare, and blinked at one rate in
// every state.

export type GazeMode = 'idle' | 'talk' | 'listen' | 'rest'

/** Mean seconds on the viewer, then away. */
const LOOK: Record<GazeMode, [on: number, away: number]> = {
  idle: [5.5, 0.7], talk: [3.1, 0.9], listen: [7.9, 0.4], rest: [7, 1.1],
}
/** Mean seconds between blinks: about 17 a minute at rest, 25 talking. */
const BLINK_EVERY: Record<GazeMode, number> = { idle: 3.5, listen: 3.5, talk: 2.4, rest: 4.2 }

/** A shift this large (radians, about 17°) is blinked through. */
const BLINK_SHIFT = 0.3
/** The head starts this long after the eyes. Physiology says 25–40 ms; two
 *  frames is what reads. */
const HEAD_AFTER_S = 0.07
// A blink: down in 50 ms, shut for 30, up in 90 (the lid closes faster than it
// opens). Off duty they are slower and heavier: the same blink at about half speed.
const BLINK: Record<GazeMode, [close: number, shut: number, open: number]> = {
  idle: [0.05, 0.03, 0.09], talk: [0.05, 0.03, 0.09], listen: [0.05, 0.03, 0.1], rest: [0.085, 0.06, 0.19],
}
/** One blink in this many is followed at once by a second. */
const DOUBLE_BLINK = 0.14

export class Gaze {
  /** Where the eyes point, radians: yaw + to her left, pitch + up. Set at once. */
  yaw = 0
  pitch = 0
  /** What the head should add to follow the eyes: a goal for the head's spring. */
  headYaw = 0
  headPitch = 0
  /** Lids, 0 open .. 1 shut. */
  lid = 0

  private t = 0
  private away = false
  private until = 2 + Math.random() * 3
  private ax = 0
  private ay = 0
  private fx = 0
  private fy = 0
  private mx = 0
  private my = 0
  private nextMicro = 0.8
  private headAt = -1
  private blinkAt = -1
  private nextBlink = 1.5 + Math.random() * 2
  private twice = false
  private lastForced = -9
  private turnRef = 0
  private mode: GazeMode = 'idle'
  private shape = BLINK.idle

  /**
   * @param want    a gaze the gesture asks for, or null for her own behaviour
   * @param closed  lids a gesture asks shut, 0..1
   * @param turn    how far the head and chest are turned (radians): a blink goes with a turn
   * @param quiet   true while a gesture's stroke plays: no spontaneous blink or glance then
   */
  update(dt: number, mode: GazeMode, want: [number, number] | null, closed: number, turn: number, quiet: boolean) {
    this.t += dt
    const t = this.t

    // The state changed (someone spoke to her, she starts to answer): the eyes
    // are the first thing to react. They come straight back to the viewer and
    // stay a while; the head and the body follow.
    if (mode !== this.mode) {
      this.mode = mode
      this.away = false
      this.until = t + LOOK[mode][0] * (0.5 + Math.random() * 0.8)
    }

    // Glances away, and back.
    if (!want && !quiet && t > this.until) {
      this.away = !this.away
      const [on, off] = LOOK[mode]
      if (this.away) {
        // Mostly sideways or up/down, seldom diagonal; small ones most often.
        const size = 0.09 + Math.random() * Math.random() * 0.2
        const r = Math.random()
        const sign = Math.random() < 0.5 ? -1 : 1
        if (r < 0.6) { this.ax = sign * size; this.ay = (Math.random() - 0.4) * 0.05 }
        // Up while talking (finding the word), down a little otherwise.
        else if (r < 0.85) { this.ax = (Math.random() - 0.5) * 0.06; this.ay = (mode === 'talk' ? 1 : sign) * size * 0.6 }
        else { this.ax = sign * size * 0.7; this.ay = size * 0.5 }
        this.until = t + off * (0.6 + Math.random() * 0.9)
      } else this.until = t + on * (0.4 + Math.random() * 1.4)
    }
    if (want) { this.away = false; this.until = Math.max(this.until, t + 0.8) }

    const gx = want ? want[0] : this.away ? this.ax : 0
    const gy = want ? want[1] : this.away ? this.ay : 0
    if (gx !== this.fx || gy !== this.fy) {
      if (Math.hypot(gx - this.fx, gy - this.fy) > BLINK_SHIFT) this.force()
      this.fx = gx; this.fy = gy
      this.headAt = t + HEAD_AFTER_S
      this.mx = this.my = 0
      this.nextMicro = t + 0.5 + Math.random()
    }
    // The head joins a moment later. A gesture turns the head itself; on her
    // own glances it follows a little, more for a big one.
    if (this.headAt >= 0 && t >= this.headAt) {
      const k = want ? 0 : Math.hypot(this.fx, this.fy) > 0.2 ? 0.4 : 0.15
      this.headYaw = this.fx * k; this.headPitch = -this.fy * k
      this.headAt = -1
    }
    // Tiny darts about the fixation keep a held gaze from going glassy.
    if (t > this.nextMicro) {
      this.mx = (Math.random() - 0.5) * 0.05
      this.my = (Math.random() - 0.5) * 0.025
      this.nextMicro = t + 0.5 + Math.random()
    }
    this.yaw = this.fx + this.mx
    this.pitch = this.fy + this.my

    // A blink goes with a head turn.
    if (Math.abs(turn - this.turnRef) > BLINK_SHIFT) { this.force(); this.turnRef = turn }
    else this.turnRef += (turn - this.turnRef) * (1 - Math.exp(-dt * 1.5))

    // Blinks on their own clock; one in seven is a double.
    if (this.blinkAt < 0 && t > this.nextBlink) {
      if (quiet) this.nextBlink = t + 0.15
      else { this.blinkAt = t; this.shape = BLINK[mode] }
    }
    let lid = 0
    if (this.blinkAt >= 0) {
      const b = t - this.blinkAt
      const [CLOSE_S, SHUT_S, OPEN_S] = this.shape
      if (b < CLOSE_S) lid = b / CLOSE_S
      else if (b < CLOSE_S + SHUT_S) lid = 1
      else if (b < CLOSE_S + SHUT_S + OPEN_S) { const u = (b - CLOSE_S - SHUT_S) / OPEN_S; lid = (1 - u) * (1 - u) }
      else {
        this.blinkAt = -1
        // Now and then a second blink straight after the first.
        if (!this.twice && Math.random() < DOUBLE_BLINK) { this.twice = true; this.nextBlink = t + 0.08 + Math.random() * 0.08 }
        else { this.twice = false; this.nextBlink = t + BLINK_EVERY[mode] * (0.35 + Math.random() * 1.3) }
      }
    }
    this.lid = Math.max(lid, closed)
  }

  /** Blink now, unless she just did: the end of a sentence, a change of
   *  state, anything that "lands". */
  blink() { this.force() }

  /** Blink now (a large gaze shift, a head turn), unless she just did. */
  private force() {
    if (this.blinkAt >= 0 || this.t - this.lastForced < 0.6) return
    this.blinkAt = this.t
    this.lastForced = this.t
    this.shape = BLINK[this.mode]
    // The spontaneous one that was due is spent.
    this.nextBlink = Math.max(this.nextBlink, this.t + BLINK_EVERY[this.mode] * (0.4 + Math.random() * 0.8))
  }
}
