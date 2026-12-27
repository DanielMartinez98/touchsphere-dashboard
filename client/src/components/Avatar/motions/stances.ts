import { HAND, add, breath, clamp01, drift, lerp, noise, nods, side, smooth, type Pose } from './engine'

// ── Stances, and the life under them ─────────────────────────────────────────
// What she does when nobody asked for anything, which is nearly all day. The
// animator (engine.ts) moves her from one stance to the next on arcs; `Life`
// picks the stance (she has several ways of standing about, and changes between
// them when she shifts her weight) and adds what makes a still figure alive:
// which leg she stands on, breathing, drift, small fidgets, the beats of her
// own voice, nods for the person talking to her, a drowsy moment off duty.
// Pose keys are listed at the top of engine.ts; docs/avatar-animation-guide.md
// is where the numbers come from.
//
// A stance is ARMS and torso only. Hips, feet and the head's tilt belong to
// Life, because they depend on which leg she is on and because the head must
// move before the body does when the state changes.
//
// Never twin: every stance has two different arms.

export type LifeMode = 'idle' | 'talk' | 'listen' | 'rest'

const R = (p: Pose) => side('r', p)
const L = (p: Pose) => side('l', p)
/** The same stance with left and right swapped. Stances carry no yaw or roll. */
const flip = (p: Pose): Pose => Object.fromEntries(Object.entries(p).map(([k, v]) =>
  [/^[lr](h[xyz]|p[xyz]|fx|dv|tw|th|ix|md|rg|lt|sp|vee|sh|shF|touch)$/.test(k) ? (k[0] === 'l' ? 'r' : 'l') + k.slice(1) : k, v]))

/** A soft hand: fingers loosely curled, each a little more than the last. */
const SOFT = { th: 0.3, ix: 0.3, md: 0.4, rg: 0.5, lt: 0.58, sp: 0.1, vee: 0 }

// ── Work mode, nothing happening ─────────────────────────────────────────────

/** Hands loosely together in front of the skirt, right over left and a little
 *  off centre: the idol's "waiting nicely". */
const IDLE_FRONT: Pose = {
  ...R({ hx: -0.2, hy: -0.775, hz: 0.33, px: 0.8, py: -0.25, pz: -0.55, fx: 0.3, tw: 0.75, dv: 0.1, ...SOFT, touch: 1 }),
  ...L({ hx: -0.13, hy: -0.83, hz: 0.3, px: 0.8, py: -0.3, pz: -0.5, fx: 0.2, tw: 0.6, ...SOFT, ix: 0.45, md: 0.55, touch: 1 }),
  spP: 0.015, chP: 0.01,
}
/** One hand behind her back, the other hanging easy just in front of the thigh. */
const IDLE_SIDE: Pose = {
  ...R({ hx: 0.19, hy: -0.93, hz: 0.13, px: 0.35, py: -0.2, pz: -1, fx: 0.18, tw: 0.15, ...HAND.RELAXED }),
  ...L({ hx: -0.1, hy: -0.8, hz: -0.27, px: 0.7, py: -0.3, pz: 0.25, fx: 0.2, tw: 0.4, ...SOFT, touch: 1 }),
  spP: 0, chP: -0.015,
}
/** Both arms down, but not an A: one hand rests on the front of the skirt,
 *  the other hangs a little behind the hip. */
const IDLE_HANG: Pose = {
  ...R({ hx: 0.16, hy: -0.945, hz: -0.02, px: 0.3, py: -0.2, pz: -1, fx: 0.1, tw: 0.1, ...HAND.RELAXED, touch: 0.6 }),
  ...L({ hx: 0.06, hy: -0.86, hz: 0.24, px: 0.7, py: -0.25, pz: -0.7, fx: 0.12, tw: -0.1, ...SOFT, touch: 1 }),
  spP: 0.01,
}
const IDLE_STANCES = [IDLE_FRONT, IDLE_SIDE, flip(IDLE_SIDE), IDLE_HANG, flip(IDLE_HANG)]

// ── Listening ────────────────────────────────────────────────────────────────

/** Attentive: leaning in a touch, hands gathered at the waist, one cupping the
 *  other. The head tilt is Life's. */
const LISTEN: Pose = {
  ...R({ hx: -0.2, hy: -0.64, hz: 0.42, px: 0.75, py: -0.45, pz: -0.5, fx: 0.4, tw: 0.7, th: 0.4, ix: 0.55, md: 0.62, rg: 0.7, lt: 0.75, sp: 0 }),
  ...L({ hx: -0.12, hy: -0.7, hz: 0.38, px: 0.75, py: -0.5, pz: -0.5, fx: 0.3, tw: 0.55, th: 0.35, ix: 0.4, md: 0.5, rg: 0.6, lt: 0.68, sp: 0.05 }),
  spP: 0.035, chP: 0.035,
}
const LISTEN_STANCES = [LISTEN, flip(LISTEN)]

// ── Talking ──────────────────────────────────────────────────────────────────

/** The rest position of a speaker's hands: one forearm up in gesture space,
 *  palm half open toward the viewer, ready to move; the other hand lower and
 *  closer in, quiet. Beats and talking gestures leave from here and come back. */
const SPEAK: Pose = {
  ...R({ hx: 0.2, hy: -0.54, hz: 0.48, px: 0.6, py: -0.7, pz: -0.4, fx: 0.08, tw: -0.45, th: 0.15, ix: 0.12, md: 0.2, rg: 0.3, lt: 0.38, sp: 0.35, vee: 0 }),
  ...L({ hx: 0.02, hy: -0.8, hz: 0.31, px: 0.7, py: -0.4, pz: -0.6, fx: 0.2, tw: 0.2, ...SOFT, touch: 0.7 }),
  spP: 0.015, chP: -0.01,
}
const SPEAK_STANCES = [SPEAK, flip(SPEAK)]

// ── Rest mode ────────────────────────────────────────────────────────────────

/** Off duty: hands clasped behind her back, chest open, weight sunk. */
const REST_BACK: Pose = {
  ...R({ hx: -0.09, hy: -0.83, hz: -0.27, px: 0.6, py: -0.3, pz: 0.3, fx: 0.15, tw: 0.4, ...SOFT, touch: 1 }),
  ...L({ hx: -0.03, hy: -0.87, hz: -0.25, px: 0.5, py: -0.3, pz: 0.3, fx: 0.15, tw: 0.4, ...HAND.RELAXED, touch: 1 }),
  spP: -0.015, chP: -0.025,
}
/** Off duty: one arm hangs, the other hand holds it above the elbow, across her front. */
const REST_HOLD: Pose = {
  ...R({ hx: 0.15, hy: -0.94, hz: 0.06, px: 0.3, py: -0.2, pz: -1, fx: 0.15, tw: 0.2, ...HAND.RELAXED, touch: 0.6 }),
  ...L({ hx: -0.36, hy: -0.6, hz: 0.33, px: 0.75, py: -0.5, pz: -0.45, fx: 0.35, tw: 0.9, th: 0.3, ix: 0.5, md: 0.55, rg: 0.6, lt: 0.65, sp: 0, touch: 1 }),
  spP: 0.02, chP: 0.01,
}
const REST_STANCES = [REST_BACK, REST_HOLD, flip(REST_HOLD)]

/** The first frame's stance (the animator needs one before Life has run). */
export const STANCE_IDLE = IDLE_FRONT
export const STANCE_LISTEN = LISTEN
export const STANCE_SPEAK = SPEAK
export const STANCE_REST = REST_BACK

/** What the life layers read each frame. */
export interface LifeClock {
  t: number
  dt: number
  /** The voice: mouth level 0..1, and its rise above the running average (a stressed syllable). */
  level: number
  accent: number
  /** The microphone's level while she listens. */
  vol: number
  /** 1 normally; lower while a gesture plays, so life never competes with it. */
  amount: number
}

// ── Legs ─────────────────────────────────────────────────────────────────────

/** Where a free foot rests, as fractions of her height: outward, forward, the
 *  toe-out angle and how far the heel is off the floor. */
interface Spot { x: number; z: number; yaw: number; heel: number }
const SPOTS: Spot[] = [
  { x: 0.014, z: 0.024, yaw: 0.26, heel: 0.1 },    // set down a little ahead and out, knee soft
  { x: 0.004, z: -0.004, yaw: 0.08, heel: 0.34 },  // on the ball of the foot beside the other, knee forward
  { x: 0.03, z: 0.006, yaw: 0.32, heel: 0.04 },    // out to the side, nearly flat
]
interface Foot { spot: Spot; from: number; to: number; at: number }
const STEP_S = 0.34

/**
 * Which leg she stands on. She holds a side for a while, then SHIFTS, and the
 * shift is an event with three parts that overlap: the free foot is picked up
 * and set down under her, the hips travel across (easing past the new side by
 * a few percent and settling), and the foot she just left goes slack and is
 * set down at ease. A foot only ever moves while it is off the floor.
 * Never a sine: a sine spends its time passing through the symmetric middle.
 */
class Legs {
  /** Hips: −1 over her right foot .. +1 over her left. */
  w: number
  /** The same, as the chest and then the head and arms feel it: later. */
  mid: number
  late: number
  /** True on the frame a shift begins. */
  began = false
  /** 0..1 while the hips are in transit (a small dip as the weight crosses). */
  transit = 0
  private sideNow: number
  private from: number
  private shiftAt = -1
  private shiftS = 0.9
  private nextAt: number
  private t = 0
  private feet: Record<'l' | 'r', Foot>

  constructor() {
    this.sideNow = Math.random() < 0.5 ? -1 : 1
    this.w = this.mid = this.late = this.from = this.sideNow
    this.nextAt = 7 + Math.random() * 9
    const spot = SPOTS[Math.floor(Math.random() * SPOTS.length)]!
    this.feet = {
      l: { spot, from: 0, to: this.sideNow < 0 ? 1 : 0, at: -9 },
      r: { spot, from: 0, to: this.sideNow > 0 ? 1 : 0, at: -9 },
    }
  }

  /** `calm` 0..1: rest mode shifts less often and more slowly. `hold` keeps
   *  her where she is (a gesture is playing: not the moment to change legs). */
  update(dt: number, calm: number, hold: boolean) {
    this.t += dt
    const t = this.t
    this.began = false
    if (this.shiftAt < 0 && t > this.nextAt) {
      if (hold) this.nextAt = t + 1.5
      else {
        this.shiftAt = t
        this.began = true
        this.from = this.w
        this.sideNow = -this.sideNow
        this.shiftS = lerp(0.8, 1.15, calm) * (0.85 + Math.random() * 0.3)
        // The free foot comes home first.
        const free = this.sideNow > 0 ? 'l' : 'r'
        this.feet[free] = { ...this.feet[free], from: 1, to: 0, at: t }
      }
    }
    if (this.shiftAt >= 0) {
      const tau = t - this.shiftAt - STEP_S * 0.7
      const u = clamp01(tau / this.shiftS)
      // Ease out past the new side by about 5% and back.
      const s = u < 0.5 ? 2 * u * u : 1 - 2 * (1 - u) * (1 - u)
      this.w = lerp(this.from, this.sideNow, s + Math.sin(u * Math.PI) * 0.05 * u)
      this.transit = Math.sin(u * Math.PI)
      // The foot she has left goes slack as the weight comes off it.
      const left = this.sideNow > 0 ? 'r' : 'l'
      if (u > 0.8 && this.feet[left].to === 0) {
        const pool = SPOTS.filter(sp => sp !== this.feet[left].spot)
        this.feet[left] = { spot: pool[Math.floor(Math.random() * pool.length)]!, from: 0, to: 1, at: t }
      }
      if (u >= 1 && t - this.feet[left].at > STEP_S) {
        this.shiftAt = -1
        this.transit = 0
        this.nextAt = t + lerp(8, 16, calm) + Math.random() * lerp(12, 20, calm)
      }
    }
    this.mid += (this.w - this.mid) * (1 - Math.exp(-dt / 0.14))
    this.late += (this.w - this.late) * (1 - Math.exp(-dt / 0.3))
  }

  /** Put the next shift off by this long. */
  defer(seconds: number) { if (this.shiftAt < 0) this.nextAt += seconds }

  /** Write the feet. A step is up, across, down: all the travel is in the air. */
  feetInto(out: Pose) {
    for (const s of ['l', 'r'] as const) {
      const f = this.feet[s]
      const u = clamp01((this.t - f.at) / STEP_S)
      const k = lerp(f.from, f.to, smooth((u - 0.2) / 0.6))
      const lift = u > 0 && u < 1 ? Math.sin(Math.PI * u) ** 0.6 : 0
      add(out, s + 'fX', f.spot.x * k)
      add(out, s + 'fZ', f.spot.z * k)
      add(out, s + 'fY', f.spot.yaw * k)
      // The heel settles last, once the foot is down.
      add(out, s + 'fHeel', f.spot.heel * lerp(f.from, f.to, smooth((u - 0.5) / 0.5)) + 0.12 * lift)
      add(out, s + 'fH', 0.024 * lift)
      add(out, s + 'fP', 0.12 * lift)
    }
  }
}

// ── Life ─────────────────────────────────────────────────────────────────────

const FIDGETS = ['tilt', 'fingers', 'shoulder', 'wrist'] as const
interface Beat { at: number; amp: number; down: number; up: number }

/** A beat's shape at τ seconds: quick down, slower back. */
const beatAt = (b: Beat, tau: number) =>
  tau <= 0 ? 0 : tau < b.down ? 1 - (1 - tau / b.down) ** 2 : 1 - smooth((tau - b.down) / b.up)
/** Up over `a` seconds, stay `h`, down over `r`: 0..1 at τ. */
const env = (tau: number, a: number, h: number, r: number) =>
  tau <= 0 ? 0 : tau < a ? smooth(tau / a) : tau < a + h ? 1 : 1 - smooth((tau - a - h) / r)
const pickOther = <T,>(list: readonly T[], not: T): T => {
  const pool = list.length > 1 ? list.filter(x => x !== not) : list
  return pool[Math.floor(Math.random() * pool.length)]!
}
/** How long the body waits after the state changes: the eyes go first, the
 *  head next (Life, at once), the arms and torso after this. */
const BODY_AFTER_S = 0.12
/** Seconds for the body to get to each mode's stance. */
const MOVE_S: Record<LifeMode, number> = { idle: 0.95, talk: 0.6, listen: 0.65, rest: 1.3 }

/**
 * Everything she does on her own under a gesture. All of it is events and
 * noise rather than sine loops. One per avatar: it remembers which leg she is
 * on, how she is standing and when she last moved.
 */
export class Life {
  /** Lids she is letting droop, 0..1 (a drowsy moment in rest mode). */
  lids = 0
  /** 0..1, up on each stressed syllable and away again: for the face to flex with. */
  emphasis = 0
  /** Seconds the stance change under way should take. */
  moveSeconds = 0.9

  private legs = new Legs()
  private mode: LifeMode = 'idle'
  private bodyMode: LifeMode = 'idle'
  private modeAt = -9
  private wTalk = 0
  private wListen = 0
  private wRest = 0
  private stances: Record<LifeMode, Pose> = { idle: IDLE_FRONT, talk: SPEAK, listen: LISTEN, rest: REST_BACK }
  private blinkNow = false
  // The stance last handed to the animator, where she is headed, and a
  // stance to pass through on the way (see pose()).
  private current: Pose = IDLE_FRONT
  private target: Pose = IDLE_FRONT
  private via: Pose | null = null
  private viaUntil = 0
  private finalSeconds = 0.9

  private fidget = { kind: 'tilt' as (typeof FIDGETS)[number], at: -9, len: 1, sign: 1 }
  private nextFidget = 5 + Math.random() * 6
  // Idle: a head tilt that changes when she changes legs.
  private headTilt = (Math.random() < 0.5 ? -1 : 1) * 0.05
  private headTiltNow = 0
  // Talking.
  private beat: Beat | null = null
  private energy = 0
  private inPhrase = false
  private phraseAt = -9
  private phrases = 0
  private talkTilt = 0
  private talkYaw = 0
  private talkTiltNow = 0
  private talkYawNow = 0
  // Listening.
  private tilt = 0
  private tiltGoal = 0.07
  private nextTilt = 0
  private heard = 0
  private nodAt = -9
  private nodCycles = 2
  private nodSize = 1
  private lean = 0
  // Rest.
  private drowsyAt = -9
  private nextDrowsy = 18 + Math.random() * 20

  /** The stance for this state, for the animator. The body starts a moment
   *  after the state changes, so the eyes and the head lead it. */
  pose(mode: LifeMode, t: number): Pose {
    if (mode !== this.mode) {
      // A new reply or a new listener: use the other hand this time.
      if (mode === 'talk') this.stances.talk = pickOther(SPEAK_STANCES, this.stances.talk)
      if (mode === 'listen') this.stances.listen = pickOther(LISTEN_STANCES, this.stances.listen)
      if (mode === 'rest') this.stances.rest = REST_STANCES[Math.floor(Math.random() * REST_STANCES.length)]!
      if (mode === 'idle' && this.mode === 'rest') this.stances.idle = IDLE_FRONT
      this.mode = mode
      this.modeAt = t
      this.blinkNow = true
    }
    if (this.bodyMode !== mode && t - this.modeAt >= BODY_AFTER_S) {
      this.bodyMode = mode
      this.moveSeconds = MOVE_S[mode]
    }
    const want = this.stances[this.bodyMode]
    if (want !== this.target) {
      // A hand that has to get from in front of her to behind her (or back)
      // goes out round the hip, never through it: for the first part of the
      // move it heads for a spot out at her side, then carries on.
      this.target = want
      this.via = null
      for (const s of ['l', 'r'] as const) {
        const a = this.current[s + 'hz'] ?? 0, b = want[s + 'hz'] ?? 0
        // ...and the same for a hand in front of the skirt that is going to
        // hang at (or just behind) the hip: straight there cuts the corner
        // of the hip.
        const round = (a * b < 0 && Math.min(Math.abs(a), Math.abs(b)) > 0.1) || (Math.max(a, b) > 0.15 && Math.min(a, b) < 0.06)
        if (round) {
          this.via = { ...(this.via ?? want), ...side(s, { hx: 0.36, hy: -0.8, hz: 0.02, px: 1, py: -0.2, pz: -0.5, fx: 0.1, tw: 0.2, touch: 0 }) }
        }
      }
      if (this.via) {
        this.finalSeconds = Math.max(0.8, this.moveSeconds * 0.85)
        this.moveSeconds = 0.75
        this.viaUntil = t + 0.42
      }
    }
    if (this.via && t >= this.viaUntil) { this.via = null; this.moveSeconds = this.finalSeconds }
    return (this.current = this.via ?? this.target)
  }

  /** True once when she should blink (a sentence ended, the state changed, she
   *  caught herself dozing): the caller passes it to the gaze. */
  takeBlink(): boolean { const b = this.blinkNow; this.blinkNow = false; return b }

  /** Call once a frame with the stance from the animator. */
  update(c: LifeClock, out: Pose) {
    const k = 1 - Math.exp(-c.dt / 0.16)
    this.wTalk += ((this.mode === 'talk' ? 1 : 0) - this.wTalk) * k
    this.wListen += ((this.mode === 'listen' ? 1 : 0) - this.wListen) * k
    this.wRest += ((this.mode === 'rest' ? 1 : 0) - this.wRest) * (1 - Math.exp(-c.dt / 0.5))
    this.stand(c, out)
    if (this.wTalk > 0.01) this.talk(c, out)
    else { this.emphasis = 0; this.inPhrase = false; this.energy = 0 }
    if (this.wListen > 0.01) this.listen(c, out)
    else { this.heard = 0; this.lean = 0 }
    this.doze(c, out)
  }

  /** Under everything: legs, contrapposto, breathing, drift, fidgets. */
  private stand(c: LifeClock, out: Pose) {
    const { t, amount: a } = c
    const calm = this.wRest
    const legs = this.legs
    // She changes legs when nothing else is going on: not mid-gesture, not
    // while she is talking or being talked to (there she shifts rarely).
    const busy = a < 0.9 || t - this.modeAt < 1.2
    if (this.mode === 'talk' || this.mode === 'listen') legs.defer(c.dt * 0.45)
    legs.update(c.dt, calm, busy)
    if (legs.began) {
      // A new leg, often a new way of holding her hands, and a new head tilt.
      if (this.mode === 'idle' && Math.random() < 0.6) { this.stances.idle = pickOther(IDLE_STANCES, this.stances.idle); this.moveSeconds = 1.3 }
      if (this.mode === 'rest' && Math.random() < 0.4) { this.stances.rest = pickOther(REST_STANCES, this.stances.rest); this.moveSeconds = 1.6 }
      this.headTilt = (Math.random() < 0.7 ? -Math.sign(this.headTilt) : Math.sign(this.headTilt)) * (0.035 + Math.random() * 0.04)
    }

    // Contrapposto: the hips ride over the standing leg and that hip is high;
    // the shoulders tilt the other way a moment later; the head comes back
    // toward level later still. Not scaled by `amount`: her weight does not
    // move because her hand does.
    const w = legs.w, sink = lerp(1, 1.25, calm)
    add(out, 'wt', w * 0.82)
    add(out, 'hpX', w * 0.006 * sink)
    add(out, 'hpR', -w * 0.085 * sink)
    add(out, 'hpY', -w * 0.05)
    add(out, 'hpH', -0.005 * legs.transit - 0.004 * calm)
    add(out, 'spR', legs.mid * 0.055 * sink)
    add(out, 'chR', legs.mid * 0.03)
    add(out, 'chY', legs.mid * 0.025)
    add(out, 'hdR', -legs.late * 0.03)
    add(out, 'nkY', legs.late * 0.02)
    // The shoulder over the standing leg drops.
    add(out, 'lsh', -Math.max(0, legs.mid) * 0.04); add(out, 'rsh', -Math.max(0, -legs.mid) * 0.04)
    // The arms are carried across late and swing a little past: follow-through.
    const swing = (w - legs.late) * (1 - this.wTalk * 0.6)
    add(out, 'lhx', swing * 0.03); add(out, 'rhx', -swing * 0.03)
    add(out, 'lhz', -Math.abs(swing) * 0.015); add(out, 'rhz', -Math.abs(swing) * 0.02)
    legs.feetInto(out)

    // Her head is never dead upright. Idle and rest only: listening and
    // talking bring their own.
    const own = 1 - Math.max(this.wTalk, this.wListen)
    this.headTiltNow += (this.headTilt * own - this.headTiltNow) * (1 - Math.exp(-c.dt / 0.35))
    add(out, 'hdR', this.headTiltNow * 0.7); add(out, 'nkR', this.headTiltNow * 0.3)
    add(out, 'hdP', 0.03 * calm)

    // Breathing: the chest rises, the shoulders lift with it, and hands that
    // hang from those shoulders ride up a few millimetres. Visible on purpose:
    // it is most of what sells "alive" on a still figure. In for 38% of the
    // cycle, out for 50%, a pause (engine.breath).
    const b = breath(t, lerp(4.1, 5.4, calm)) - 0.4
    add(out, 'chP', -b * 0.026)
    add(out, 'spP', -b * 0.008)
    add(out, 'lsh', b * 0.024); add(out, 'rsh', b * 0.026)
    add(out, 'lhy', b * 0.006); add(out, 'rhy', b * 0.007)
    add(out, 'hdP', b * 0.008)

    // Drift: arms, head and spine wander a hair, each on its own noise. Kept
    // well under what a gesture uses, so standing never reads as fidgeting.
    const slow = lerp(1, 0.65, calm)
    add(out, 'lhz', drift(t * 0.21 * slow, 1) * 0.014 * a); add(out, 'rhz', drift(t * 0.19 * slow, 2) * 0.014 * a)
    add(out, 'lhx', drift(t * 0.17 * slow, 3) * 0.01 * a); add(out, 'rhx', drift(t * 0.15 * slow, 4) * 0.01 * a)
    add(out, 'hdY', drift(t * 0.11 * slow, 5) * 0.04 * a)
    add(out, 'hdP', drift(t * 0.16 * slow, 6) * 0.018 * a)
    add(out, 'hdR', drift(t * 0.09 * slow, 7) * 0.018 * a)
    add(out, 'spY', drift(t * 0.07 * slow, 8) * 0.02 * a)
    add(out, 'spR', drift(t * 0.06 * slow, 9) * 0.008 * a)

    // Postural sway: nobody stands perfectly still. The hips wander a couple
    // of millimetres over the planted feet, slowly and never on a loop, so
    // even the pause at the end of a breath is not a frozen frame.
    add(out, 'hpX', noise(t * 0.35, 30) * 0.0022)
    add(out, 'hpZ', noise(t * 0.28, 31) * 0.0026)
    add(out, 'chR', noise(t * 0.31, 32) * 0.004)

    // A small fidget now and then, never the same one twice running: a head
    // tilt, fingers curling, one shoulder, a turn of a wrist.
    if (t > this.nextFidget && a > 0.9 && this.mode !== 'talk') {
      this.fidget = { kind: pickOther(FIDGETS, this.fidget.kind), at: t, len: 1.4 + Math.random() * 1.4, sign: Math.random() < 0.5 ? -1 : 1 }
      this.nextFidget = t + lerp(7, 13, calm) + Math.random() * 10
    }
    const f = this.fidget, u = (t - f.at) / f.len
    if (u > 0 && u < 1) {
      // Up quickly, held, let go slowly.
      const e = smooth(u / 0.22) * (1 - smooth((u - 0.55) / 0.45)) * a
      const s = f.sign > 0 ? 'l' : 'r'
      if (f.kind === 'tilt') { add(out, 'hdR', f.sign * 0.07 * e); add(out, 'nkR', f.sign * 0.03 * e); add(out, 'hdY', -f.sign * 0.03 * e) }
      else if (f.kind === 'shoulder') { add(out, s + 'sh', 0.09 * e); add(out, 'hdR', f.sign * 0.03 * e) }
      else if (f.kind === 'wrist') { add(out, s + 'tw', 0.35 * e); add(out, s + 'fx', -0.2 * e) }
      else for (const key of ['ix', 'md', 'rg', 'lt']) add(out, s + key, (key === 'ix' ? -0.18 : 0.28) * e)
    }
  }

  /** While she talks. Her voice drives it, not a clock: a beat of head and
   *  hand on each stressed syllable, a fresh tilt of the head for each phrase,
   *  a lean into what she is saying, hands that sink when she pauses. */
  private talk(c: LifeClock, out: Pose) {
    const { t, amount: a } = c
    const on = this.wTalk
    // Is she mid-phrase? Rises with the voice at once, falls over half a second.
    this.energy = Math.max(clamp01(c.level * 3), this.energy - c.dt * 2)
    const speaking = smooth(this.energy)
    if (!this.inPhrase && this.energy > 0.5) {
      // A phrase begins: the head takes a new angle for it.
      this.inPhrase = true
      this.phraseAt = t
      this.phrases++
      const sgn = this.phrases % 2 ? 1 : -1
      this.talkTilt = sgn * (0.03 + Math.random() * 0.05)
      this.talkYaw = (Math.random() < 0.65 ? -sgn : sgn) * (0.02 + Math.random() * 0.05)
    } else if (this.inPhrase && this.energy < 0.05) {
      // ...and ends: a blink goes with the full stop.
      this.inPhrase = false
      if (Math.random() < 0.7) this.blinkNow = true
    }
    const kk = 1 - Math.exp(-c.dt / 0.22)
    this.talkTiltNow += (this.talkTilt - this.talkTiltNow) * kk
    this.talkYawNow += (this.talkYaw - this.talkYawNow) * kk
    add(out, 'hdR', this.talkTiltNow * on); add(out, 'nkR', this.talkTiltNow * 0.3 * on)
    add(out, 'hdY', this.talkYawNow * on * a); add(out, 'chY', this.talkYawNow * 0.35 * on * a)
    // A small lift of the head as the phrase starts, and a lean into it.
    add(out, 'hdP', -0.03 * env(t - this.phraseAt, 0.15, 0.1, 0.5) * on * a)
    add(out, 'chP', 0.014 * speaking * on); add(out, 'spP', 0.008 * speaking * on)

    // Which hand is up in this stance: that one talks.
    const up = (out['rhy'] ?? 0) >= (out['lhy'] ?? 0) ? 'r' : 'l', low = up === 'r' ? 'l' : 'r'
    // In a pause the talking hand sinks toward the other.
    const pause = (1 - speaking) * on * a
    add(out, up + 'hy', -0.09 * pause); add(out, up + 'hz', -0.07 * pause); add(out, up + 'tw', 0.25 * pause)

    // A stressed syllable starts a beat, unless one has only just begun.
    const b = this.beat
    if (c.accent > 0.1 && on > 0.6 && (!b || t - b.at > b.down + 0.22)) {
      this.beat = {
        at: t, amp: lerp(0.45, 1, clamp01(c.accent * 3)) * (0.7 + Math.random() * 0.5),
        down: 0.1 + Math.random() * 0.05, up: 0.26 + Math.random() * 0.12,
      }
    }
    this.emphasis = 0
    if (this.beat) {
      const bt = this.beat
      // Head first, the hand a frame or two behind it, the quiet hand barely.
      const head = beatAt(bt, t - bt.at) * bt.amp
      const hand = beatAt(bt, t - bt.at - 0.05) * bt.amp * a * on
      this.emphasis = head
      add(out, 'hdP', head * 0.06 * a * on); add(out, 'nkP', head * 0.025 * a * on)
      add(out, up + 'hy', -hand * 0.075); add(out, up + 'hz', hand * 0.03)
      add(out, up + 'fx', -hand * 0.28); add(out, up + 'tw', -hand * 0.18)
      add(out, up + 'sp', hand * 0.25)
      add(out, low + 'hy', -hand * 0.015); add(out, low + 'fx', -hand * 0.08)
    }

    // Drift, livelier than standing: the talking hand wanders in its space.
    const d = a * on
    add(out, up + 'hx', drift(t * 0.33, 11) * 0.045 * d); add(out, low + 'hx', drift(t * 0.27, 12) * 0.02 * d)
    add(out, up + 'hy', (drift(t * 0.41, 13) * 0.03 + c.level * 0.025) * d); add(out, low + 'hy', drift(t * 0.36, 14) * 0.015 * d)
    add(out, 'hdY', drift(t * 0.3, 15) * 0.04 * d)
    add(out, 'spY', drift(t * 0.22, 16) * 0.03 * d)
  }

  /** While she listens: a head tilt she changes now and then, a lean toward
   *  the voice, and small nods that land in the speaker's pauses (and, rarely,
   *  a single slow one while they are still going: "mm-hm"). */
  private listen(c: LifeClock, out: Pose) {
    const { t, amount: a } = c
    const on = this.wListen
    if (t > this.nextTilt) {
      const sgn = this.tiltGoal > 0 ? -1 : 1
      this.tiltGoal = (Math.random() < 0.75 ? sgn : -sgn) * (0.06 + Math.random() * 0.07)
      this.nextTilt = t + 5 + Math.random() * 5
    }
    this.tilt += (this.tiltGoal - this.tilt) * (1 - Math.exp(-c.dt / 0.3))
    add(out, 'hdR', this.tilt * 0.7 * on); add(out, 'nkR', this.tilt * 0.3 * on)
    add(out, 'hdY', -this.tilt * 0.35 * on * a)
    // Leaning in: toward a voice, and a little more toward a louder one.
    this.lean += (clamp01(c.vol * 2) - this.lean) * (1 - Math.exp(-c.dt / 0.6))
    add(out, 'hdP', (0.035 + this.lean * 0.025) * on)
    add(out, 'chP', this.lean * 0.02 * on)

    // Feedback lands in the speaker's pauses: after a run of speech, when the
    // level drops. Six to twelve a minute, not one per pause.
    if (c.vol > 0.2) {
      this.heard += c.dt
      if (this.heard > 3.2 && t - this.nodAt > 3.5 && Math.random() < c.dt * 0.5) {
        this.nodAt = t; this.nodCycles = 1; this.nodSize = 0.55
      }
    } else if (c.vol < 0.1) {
      if (this.heard > 0.6 && t - this.nodAt > 1.8 && Math.random() < 0.85) {
        this.nodAt = t + 0.12; this.nodCycles = Math.random() < 0.25 ? 3 : Math.random() < 0.8 ? 2 : 1
        this.nodSize = 0.75 + Math.random() * 0.4
      }
      this.heard = 0
    }
    const n = nods(t - this.nodAt, this.nodCycles) * this.nodSize * a * on
    add(out, 'hdP', n * 0.1); add(out, 'nkP', n * 0.04); add(out, 'chP', n * 0.008)
  }

  /** Rest mode, now and then: her lids sink, her head follows, she catches
   *  herself, lifts it and blinks. Small: drowsy, not asleep. */
  private doze(c: LifeClock, out: Pose) {
    const { t } = c
    if (this.mode === 'rest' && c.amount > 0.9 && t > this.nextDrowsy && t - this.modeAt > 6) {
      this.drowsyAt = t
      this.nextDrowsy = t + 22 + Math.random() * 30
    }
    if (this.mode !== 'rest') this.nextDrowsy = Math.max(this.nextDrowsy, t + 10)
    const tau = t - this.drowsyAt
    const DOWN = 2.6, CATCH = 0.35
    let lids = 0, head = 0
    if (tau > 0 && tau < DOWN) { const u = tau / DOWN; lids = 0.55 * smooth(u * 1.3); head = u * u }
    else if (tau >= DOWN && tau < DOWN + CATCH + 1) {
      const u = (tau - DOWN) / CATCH
      lids = 0.55 * (1 - smooth(u * 1.5))
      // Up past level and back: the catch.
      head = u < 1 ? 1 - smooth(u) * 1.25 : -0.25 * (1 - smooth((u - 1) / 2.5))
      if (u >= 1 && u - c.dt / CATCH < 1) this.blinkNow = true
    }
    this.lids = this.mode === 'rest' ? lids : 0
    if (head) { add(out, 'hdP', head * 0.11 * this.wRest); add(out, 'nkP', head * 0.05 * this.wRest); add(out, 'hdR', head * 0.03 * this.wRest) }
    // Small noise so a still figure in rest is never a still frame.
    add(out, 'chR', noise(t * 0.05, 21) * 0.006 * this.wRest)
  }
}
