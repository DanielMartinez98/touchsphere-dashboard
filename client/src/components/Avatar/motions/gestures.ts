import { HAND, HAND_ON_HIP, add, clamp01, during, hop, hopAir, hopSeconds, noise, side, smooth, step, type Gesture, type Hop, type Pose } from './engine'

// ── Cue gestures ─────────────────────────────────────────────────────────────
// What the assistant asks for by name ([wave], [nod], … in a reply). Each is a
// few keyed poses with times in seconds; the engine supplies the easing, the
// overshoot, the arcs and the order parts arrive in. How to write one is at
// the top of engine.ts.
//
// Every one of them follows the same recipe (docs/avatar-animation-guide.md):
// go the other way first, hit the pose fast, hold it alive, leave slowly; the
// two sides never mirror each other; the weight is on one leg; the head and
// the face take part.

// ── Small shapes used below ──────────────────────────────────────────────────

/** 0 → 1 → 0 between a and b: a smooth bump. */
const bump = (t: number, a: number, b: number) => (t <= a || t >= b ? 0 : Math.sin(Math.PI * (t - a) / (b - a)) ** 2)
/** A kick at `at`: up in `rise` seconds, back down over `fall`. */
const kick = (t: number, at: number, rise: number, fall: number) => {
  const x = t - at
  return x <= 0 ? 0 : x < rise ? 1 - (1 - x / rise) ** 2 : 1 - smooth((x - rise) / fall)
}
/** 0 before a, 1 after b. */
const ramp = (t: number, a: number, b: number) => smooth((t - a) / (b - a))

/** Standing on one leg, the guide's contrapposto: the hips ride over that foot
 *  and tip, the shoulders tip back the other way, the free heel comes off the
 *  floor. `s` is +1 for her left leg, −1 for her right; `pop` scales the hip. */
const standOn = (s: number, pop = 1): Pose => ({
  wt: s * 0.85, hpX: s * 0.01 * pop, hpR: -s * 0.09 * pop, hpY: -s * 0.05, spR: s * 0.06 * pop, chR: s * 0.03 * pop,
  [s > 0 ? 'rfHeel' : 'lfHeel']: 0.3 * pop,
})

// ── Timings that several parts of one gesture share ──────────────────────────

const WAVE_HZ = 2.3, WAVE_S = 1.55        // three and a half waves

const NOD_S = 1.25
/** The nod's three downstrokes [start, size]: about 3 Hz, 100% / 60% / 35%,
 *  each a quick drop and a slower lift (the guide's listener nod). */
const NOD_BEATS: [number, number][] = [[0.08, 1], [0.42, 0.62], [0.73, 0.38]]
/** How far the chin is down at t: a breath of a lift, then the beats, each
 *  followed by a little lift past level that sets up the next one. */
const nodChin = (t: number) => -0.22 * bump(t, 0, 0.15)
  + NOD_BEATS.reduce((s, [at, k]) => s + k * (kick(t, at, 0.11, 0.2) - 0.32 * bump(t, at + 0.19, at + 0.39)), 0)

const SHAKE_S = 1.5
/** The shake's turns [start, end, where to]: to her right first and furthest,
 *  then each turn back smaller and a little slower, a breath at each end. */
const SHAKE_TURNS: [number, number, number][] = [[0.04, 0.27, -1], [0.33, 0.61, 0.7], [0.67, 0.93, -0.42], [0.99, 1.22, 0.16], [1.24, 1.45, 0]]
/** Where the head is turned at t, −1..1 (+ to her left): eased steps, not a sine. */
const shakeTurn = (t: number) => SHAKE_TURNS.reduce((s, [a, b, to], i) => s + (to - (i ? SHAKE_TURNS[i - 1]![2] : 0)) * ramp(t, a, b), 0)

// Ojigi timing: a breath in, the fold, a held beat at the bottom, a slower rise
// with the head coming up last.
const BOW_IN = 0.26, BOW_FOLD = 0.58, BOW_HOLD = 0.6, BOW_RISE = 0.78, BOW_LIFT = 0.3
const BOW_BOTTOM = BOW_IN + BOW_FOLD                  // reached the bottom of the bow
const BOW_UP = BOW_BOTTOM + BOW_HOLD + BOW_RISE       // torso upright, head still low
/** The hands together in front, left over right, just off the skirt. `d` is how
 *  far into the bow (the hands ride the chest, so further forward as she folds). */
const bowHands = (d: number) => ({
  ...side('r', { hx: -0.1, hy: -0.82 + 0.1 * d, hz: 0.31 + 0.16 * d, dv: -0.25, px: 0.75, py: -0.28 + 0.1 * d, pz: -0.58 + 0.1 * d, fx: 0.18 + 0.1 * d, tw: 0.9, ...HAND.OPEN, sp: 0, th: 0.3, touch: 0 }),
  ...side('l', { hx: -0.12, hy: -0.78 + 0.1 * d, hz: 0.35 + 0.16 * d, dv: -0.25, px: 0.75, py: -0.28 + 0.1 * d, pz: -0.58 + 0.1 * d, fx: 0.18 + 0.1 * d, tw: 0.9, ...HAND.OPEN, sp: 0, th: 0.3, touch: 0 }),
})

// Cheer: two hops, the second out of the first one's landing and smaller.
const CHEER_HOP_A: Hop = { height: 0.044, crouch: 0.04, crouchS: 0.24 }
const CHEER_HOP_B: Hop = { height: 0.03, crouch: 0.026, crouchS: 0.15 }
const CHEER_A = 0.26
const [CHEER_A_OFF, CHEER_A_LAND] = hopAir(CHEER_HOP_A).map(t => t + CHEER_A) as [number, number]
const CHEER_B = CHEER_A_LAND + 0.06
const [CHEER_B_OFF, CHEER_B_LAND] = hopAir(CHEER_HOP_B).map(t => t + CHEER_B) as [number, number]
// Absolute times of the arm beats (seconds into the gesture), so the arms can
// be laid against the hops: the wind-up ends as the knees reach the bottom,
// the throw starts before the feet leave and lands just after.
const CHEER_WIND = 0.2
const CHEER_UP_R = CHEER_A_OFF - 0.04
const CHEER_UP_L = CHEER_A_OFF + 0.04
const CHEER_GIVE = CHEER_B + CHEER_HOP_B.crouchS! + 0.02
const CHEER_UP2 = CHEER_B_OFF + 0.07
/** Landing squash: chest and head fold forward a little over the knees. */
const cheerSquash = (t: number, land: number, k: number) => k * bump(t, land - 0.03, land + 0.3)

// The jump: a real one. The times come from the hop itself.
const JUMP: Hop = { height: 0.066, crouch: 0.06, crouchS: 0.4 }
const JUMP_AT = 0.08
const [JUMP_OFF, JUMP_LAND] = hopAir(JUMP).map(t => t + JUMP_AT) as [number, number]

const PEACE_ANTIC = 0.2, PEACE_RISE = 0.48
const PEACE_HIT = PEACE_ANTIC + PEACE_RISE

const POSE_WIND = 0.34, POSE_SNAP = 0.44, POSE_SETTLE = 0.2, POSE_HOLD = 1.1
const POSE_DOWN = 0.38
const POSE_OUT = POSE_WIND + POSE_SNAP + POSE_SETTLE + POSE_HOLD
/** The arm at the top of the snap, a touch past the pose, before it settles. */
const POSE_ARM_UP = { hx: 0.2, hy: 0.93, hz: 0.06, px: 1, py: 0, pz: -0.3, fx: -0.05, tw: 0.3, ...HAND.POINT }

/** The right hand at her chin, knuckles under it, index along the cheek. */
const THINK_CHIN = { hx: -0.15, hy: 0.04, hz: 0.24, px: 0.25, py: -1, pz: 0.35, fx: 0.35, tw: -0.5, th: 0.4, ix: 0.75, md: 0.9, rg: 0.95, lt: 1.0, sp: 0, touch: 0 }
/** The left forearm folded across under the right elbow. */
const THINK_FOLD = { hx: -0.1, hy: -0.44, hz: 0.3, px: 0.5, py: -1, pz: -0.2, fx: 0.35, tw: 0.3, th: 0.4, ix: 0.8, md: 0.85, rg: 0.9, lt: 0.9, sp: 0, touch: 0 }
/** Seconds: up to the chin, sitting on it, the shift of the head, mulling it over. */
const THINK_UP = 0.3, THINK_SIT = 0.8, THINK_SHIFT = 0.35, THINK_MULL = 0.55

const SHOW_WIND = 0.32, SHOW_TURN_S = 2.4
const SHOW_END = SHOW_WIND + SHOW_TURN_S
const SHOW_OPEN = 0.42   // the arms float out while the first step goes
/** The turn's clock, 0..SHOW_TURN_S: it gathers speed over the first SHOW_EASE
 *  seconds and loses it over the last, instead of starting and stopping dead
 *  at full speed (the plain clock was a hitch at both ends). */
const SHOW_EASE = 0.35
const showTurnClock = (t: number) => {
  const S = SHOW_TURN_S, r = SHOW_EASE, v = S / (S - r)
  if (t <= 0) return 0
  if (t >= S) return S
  if (t < r) return v * t * t / (2 * r)
  if (t > S - r) return S - v * (S - t) ** 2 / (2 * r)
  return v * (t - r / 2)
}

/** turnInPlace (engine.ts) with the swing kept inside the lift: there the foot
 *  started travelling while still on the floor and finished after it was down
 *  again, a skate at every step. Here it leaves first, then swings, then lands.
 *  Same arguments: t seconds into a turn of `seconds`, one whole turn to her left. */
const SHOW_LIFT = 0.034, SHOW_SINK = 0.012
const showLift = (u: number) => (u <= 0 || u >= 1 ? 0 : Math.sin(Math.PI * u) ** 2)
function showTurnInPlace(t: number, out: Pose, seconds: number, steps = 8) {
  if (t <= 0) return
  const total = Math.PI * 2, n = steps, per = total * 2 / n
  if (t >= seconds) {
    add(out, 'hpY', total); add(out, 'lfA', total); add(out, 'rfA', total)
    return
  }
  const at = t / seconds * n
  const k = Math.min(n - 1, Math.floor(at)), u = at - k
  const moved = smooth((u - 0.14) / 0.72)
  const foot = k % 2 === 0 ? 'l' : 'r'
  const done = (who: string) => Math.floor((k + (who === 'l' ? 1 : 0)) / 2)
  const aL = (done('l') + (foot === 'l' ? moved : 0)) * per
  const aR = (done('r') + (foot === 'r' ? moved : 0)) * per
  add(out, 'lfA', aL); add(out, 'rfA', aR)
  const lift = showLift(u)
  add(out, foot + 'fH', SHOW_LIFT * lift)
  add(out, foot + 'fP', 0.25 * lift)
  add(out, 'hpY', 0.15 * (aL + aR) / 2 + 0.85 * total * (t / seconds))
  add(out, 'wt', (foot === 'l' ? -1 : 1) * 0.55 * Math.sin(Math.PI * u))
  const edge = Math.min(0.25, seconds / 4)
  add(out, 'hpH', -0.004 * lift - SHOW_SINK * smooth(t / edge) * smooth((seconds - t) / edge))
}

const SHOOT_ANTIC = 0.2, SHOOT_DRAW = 0.48, SHOOT_DRAW_HOLD = 0.06, SHOOT_LEVEL = 0.24
const SHOOT_AIM = SHOOT_ANTIC + SHOOT_DRAW + SHOOT_DRAW_HOLD + SHOOT_LEVEL  // the arm is out and aimed
const SHOOT_BANGS = [0.22, 0.62]           // seconds after that
/** One bang's recoil, 0..1: snaps up in 0.07 s, hangs a beat, settles over 0.3 s. */
const shootRecoil = (h: number, at: number) => kick(h, at, 0.07, 0.3)
/** Lids for a wink, [her left, her right]: the gestures write the left. */
const WINK: [number, number] = [0, 0]

export const CUE_GESTURES: Record<string, Gesture> = {
  // A real greeting. The right hand goes up beside her head, palm to the
  // viewer, and the forearm waves from the elbow, each wave smaller than the
  // last, with the hand trailing a quarter cycle behind. She leans into it:
  // weight on the left leg, head tipped toward the hand, left hand tucked back.
  wave: {
    camera: during({ push: 0.05, y: 0.01 }),
    // The wind-up is its own pose: both hands lift forward off the skirt and
    // the right shoulder dips, weight a touch onto the right foot. (The
    // automatic one, backwards from the first key, pushes a hand that starts
    // clasped on the skirt into her body.)
    antic: { t: 0.2, pose: {
      ...side('r', { hx: 0.04, hy: -0.8, hz: 0.42, px: 0.8, py: -0.35, pz: -0.45, fx: 0.15, tw: 0.5, touch: 0 }),
      ...side('l', { hx: 0.02, hy: -0.84, hz: 0.36, px: 0.8, py: -0.3, pz: -0.5, touch: 0 }),
      rsh: -0.03, chR: 0.015, hdR: 0.03, hdP: 0.02, wt: -0.12 } },
    retract: 0.75, face: 'happy', handSpeed: 3.2,
    lag: { head: 0.07, wrist: 0.11, fingers: 0.17 },
    keys: [{ t: 0.6, hold: WAVE_S,
      // Up round her side, not across her front; the left hand goes out past
      // the hip before it settles a little behind it.
      via: { r: [0.6, -0.25, 0.34], l: [0.34, -0.84, 0.18] },
      pose: {
        ...side('r', { hx: 0.5, hy: 0.4, hz: 0.16, px: 1, py: -0.75, pz: -0.25, fx: -0.12, tw: 0.2, ...HAND.OPEN, sp: 0.7, touch: 0 }),
        ...side('l', { hx: 0.26, hy: -0.88, hz: -0.06, px: 0.4, py: -0.2, pz: -1, fx: 0.3, tw: 0.3, ...HAND.RELAXED, touch: 0 }),
        ...standOn(1), spR: 0.02, chR: -0.05, hdR: -0.2, nkR: -0.06, hdP: -0.03, spY: -0.06, rsh: 0.04 } }],
    add(c, o) {
      const h = c.hold
      if (h < 0) return
      // Grows in over the first wave, 100% → 45% across the run, and out
      // before the hand comes down.
      const size = ramp(h, 0, 0.2) * (1 - 0.55 * clamp01(h / WAVE_S)) * (1 - ramp(h, WAVE_S - 0.3, WAVE_S)) * c.w
      const ph = h * Math.PI * 2 * WAVE_HZ
      const a = 0.5 * size * Math.sin(ph)
      // The hand rides a circle about the elbow: out and in, dipping at each end.
      add(o, 'rhx', 0.5 * Math.sin(a) + 0.03 * size)
      add(o, 'rhy', 0.5 * (Math.cos(a) - 1))
      // The wrist is a quarter cycle late, so the fingers drag behind.
      add(o, 'rdv', -0.38 * size * Math.cos(ph))
      add(o, 'hdR', -0.02 * size * Math.sin(ph - 0.6))
    },
  },

  // "Mm-hm!": three nods, each smaller (100/60/35%), starting with the chin
  // going down after a breath of a lift. Each stroke drops fast and lifts
  // slower; the neck leads, the head follows a moment later, the chest and the
  // shoulders answer a beat behind and much less. The eyes go first: the lids
  // dip just ahead of the big stroke and the gaze drops a touch before the head.
  nod: {
    keys: [], seconds: NOD_S, retract: 0.3, face: 'happy',
    add(c, o) {
      const t = c.t
      add(o, 'nkP', nodChin(t + 0.02) * 0.11); add(o, 'hdP', nodChin(t - 0.02) * 0.3)
      // The chest a beat later and much less; the shoulders give with it.
      const b = nodChin(t - 0.08)
      add(o, 'chP', b * 0.045); add(o, 'spP', b * 0.015); add(o, 'hpH', -Math.max(0, b) * 0.003)
      add(o, 'lsh', -Math.max(0, b) * 0.012); add(o, 'rsh', -Math.max(0, b) * 0.01)
      // A tilt that comes in with the first stroke and leaves after the last.
      add(o, 'hdR', 0.06 * bump(t, 0.05, 1.2) - 0.015 * bump(t, 0.4, 0.9)); add(o, 'nkR', 0.02 * bump(t, 0.1, 1.15))
    },
    gaze: (c) => (c.t > 0.04 && c.t < 0.3 ? [0, -0.06] : null),
    eyes: (c) => 0.8 * bump(c.t, 0.06, 0.36) + 0.3 * bump(c.t, 0.42, 0.62),
  },

  // A gentle "no": the eyes go first, then the head turns right, left, right,
  // left, each turn smaller and slower, eased at both ends with a breath
  // between, not a sine. The neck leads and the head follows; the chin drops
  // and tips toward each turn; the chest is dragged along behind, a little;
  // the shoulders rise into a small apologetic hunch. A blink on the first turn.
  shake: {
    keys: [], seconds: SHAKE_S, retract: 0.35, face: 'sad',
    add(c, o) {
      const t = c.t
      const y = shakeTurn(t - 0.03)
      add(o, 'nkY', shakeTurn(t) * 0.07); add(o, 'hdY', y * 0.2)
      // The head tips into each turn a little, as a neck really does.
      add(o, 'hdR', -y * 0.035)
      // The chest a beat late and much less: it answers, it does not lead.
      add(o, 'chY', shakeTurn(t - 0.11) * 0.045); add(o, 'spY', shakeTurn(t - 0.16) * 0.02)
      const on = ramp(t, 0, 0.35) * (1 - ramp(t, 1.15, SHAKE_S))
      add(o, 'hdP', 0.06 * on); add(o, 'nkP', 0.02 * on); add(o, 'hdR', 0.05 * on); add(o, 'chP', 0.012 * on)
      const hunch = ramp(t, 0.05, 0.5) * (1 - ramp(t, 1.0, SHAKE_S))
      add(o, 'lsh', 0.026 * hunch); add(o, 'rsh', 0.018 * hunch)
    },
    // The eyes lead each turn by a moment and go most of the way with it.
    gaze: (c) => (c.t < SHAKE_S - 0.1 ? [shakeTurn(c.t + 0.06) * 0.12, -0.05] : null),
    eyes: (c) => 0.75 * bump(c.t, 0.04, 0.22) + 0.25 * bump(c.t, 1.0, 1.2),
  },

  // Ojigi. A breath in that lifts the chest and brings the hands together in
  // front, left over right; then she folds at the hips with a straight back,
  // hips going back as the chest goes forward, the head following. A held
  // beat at the bottom, a slower rise with the head coming up last, and a smile.
  bow: {
    camera: during({ push: -0.03, y: -0.025 }),
    // The breath in: chest lifts and opens, shoulders rise a touch, chin up;
    // the hands come off the skirt and together in front.
    antic: { t: BOW_IN, pose: { ...bowHands(0), rsh: 0.04, lsh: 0.04, chP: -0.04, spP: -0.015, hdP: -0.04, wt: 0.1 } },
    retract: 0.5, face: 'happy', lag: { head: 0.14 },
    keys: [
      // The fold from the hips, back straight: hips go back as the chest goes
      // forward, the head follows (its clock runs behind). Eased out of the breath.
      { t: BOW_FOLD, pose: {
        ...bowHands(1),
        rsh: 0, lsh: 0, hpP: 0.3, spP: 0.22, chP: 0.09, nkP: 0.06, hdP: 0.12, hpZ: -0.038, hpH: -0.007, wt: 0 } },
      // The held beat at the bottom, sinking a hair deeper so it is alive.
      { t: 0.2, hold: BOW_HOLD - 0.2, ease: 'out', pose: {
        ...bowHands(1.05),
        hpP: 0.31, spP: 0.23, chP: 0.095, nkP: 0.07, hdP: 0.14, hpZ: -0.04, hpH: -0.007, wt: 0 } },
      // The rise, slower than the fold. The torso comes up; the head stays
      // tucked, so it lifts last.
      { t: BOW_RISE, pose: {
        ...bowHands(0.1),
        hpP: 0.02, spP: 0.02, chP: 0, nkP: 0.1, hdP: 0.2, hpZ: -0.004, hpH: 0, wt: 0.15 } },
      // The head lifts to her with a little tilt and the smile.
      { t: BOW_LIFT, hold: 0.22, pose: {
        ...bowHands(0),
        hpP: 0, spP: 0, nkP: 0, hdP: -0.01, hdR: 0.07, chP: -0.02, wt: 0.2 } },
    ],
    // Her eyes lower with the bow and come back up to you as the head lifts.
    eyes: (c) => 0.8 * ramp(c.t, BOW_BOTTOM - 0.4, BOW_BOTTOM - 0.05) * (1 - ramp(c.t, BOW_UP - 0.12, BOW_UP + 0.2)),
  },

  // "Yay!": she sinks and pulls her fists in to her belly, then the arms throw
  // up into a V ahead of the take-off, the right a few frames before the left;
  // she lands into her knees with the chest folding and the elbows giving, and
  // goes again, hands open, on a second smaller hop with a heel kicked back,
  // landing into a softer squash and bringing the fists in under her chin.
  cheer: {
    camera: during({ push: -0.07, y: 0.03 }),
    antic: { t: CHEER_WIND, pose: {
      ...side('r', { hx: 0.17, hy: -0.18, hz: 0.3, px: 0.6, py: -0.6, pz: -0.5, tw: 0.5, touch: 0, ...HAND.FIST }),
      ...side('l', { hx: 0.15, hy: -0.22, hz: 0.28, px: 0.6, py: -0.6, pz: -0.5, tw: 0.5, touch: 0, ...HAND.FIST }),
      spP: 0.12, chP: 0.03, hdP: 0.08, lsh: -0.03, rsh: -0.03 } },
    retract: 0.7, face: 'excited', handSpeed: 2.4, lag: { head: 0.06, fingers: 0.16 },
    keys: [
      // The throw: up the front and out, the right arm leading.
      { t: CHEER_UP_R - CHEER_WIND, via: { r: [0.42, 0.22, 0.36], l: [0.4, 0.05, 0.36] }, pose: {
        ...side('r', { hx: 0.5, hy: 0.83, hz: 0.06, px: 0.6, py: -0.3, pz: -0.8, fx: 0.05, tw: 0.3, touch: 0, ...HAND.FIST }),
        ...side('l', { hx: 0.54, hy: 0.52, hz: 0.18, px: 0.6, py: -0.3, pz: -0.8, fx: 0.05, tw: 0.3, touch: 0, ...HAND.FIST }),
        spP: -0.05, chP: -0.07, hdP: -0.13, lsh: 0.03, rsh: 0.05 } },
      { t: CHEER_UP_L - CHEER_UP_R, hold: CHEER_A_LAND - 0.03 - CHEER_UP_L, pose: {
        ...side('r', { hx: 0.52, hy: 0.84, hz: 0.06, px: 0.6, py: -0.3, pz: -0.8, fx: 0.05, tw: 0.3, touch: 0, ...HAND.FIST }),
        ...side('l', { hx: 0.6, hy: 0.76, hz: 0.08, px: 0.6, py: -0.3, pz: -0.8, fx: 0.05, tw: 0.3, touch: 0, ...HAND.FIST }),
        spP: -0.05, chP: -0.07, hdP: -0.12, hdR: -0.05 } },
      // The landing: elbows give and the chest folds, ready to go again.
      { t: CHEER_GIVE - (CHEER_A_LAND - 0.03), pose: {
        ...side('r', { hx: 0.5, hy: 0.42, hz: 0.2, px: 0.8, py: -0.5, pz: -0.5, fx: 0.15, tw: 0.3, touch: 0, ...HAND.FIST }),
        ...side('l', { hx: 0.56, hy: 0.36, hz: 0.22, px: 0.8, py: -0.5, pz: -0.5, fx: 0.15, tw: 0.3, touch: 0, ...HAND.FIST }),
        spP: 0.06, chP: 0.02, hdP: 0.02 } },
      // Second throw, hands open at the top.
      { t: CHEER_UP2 - CHEER_GIVE, hold: 0.4, pose: {
        ...side('r', { hx: 0.6, hy: 0.76, hz: 0.06, px: 0.6, py: -0.3, pz: -0.8, fx: -0.1, tw: 0.3, touch: 0, ...HAND.OPEN }),
        ...side('l', { hx: 0.48, hy: 0.84, hz: 0.08, px: 0.6, py: -0.3, pz: -0.8, fx: -0.1, tw: 0.3, touch: 0, ...HAND.OPEN }),
        spP: -0.03, chP: -0.07, hdP: -0.13, hdR: 0.07 } },
      // Down through the front and out round, elbows bent: fists together under her chin.
      { t: 0.66, hold: 0.28, via: { r: [0.5, 0.2, 0.36], l: [0.48, 0.18, 0.38] }, pose: {
        ...side('r', { hx: -0.02, hy: -0.12, hz: 0.38, px: 0.7, py: -1, pz: -0.2, tw: 0.5, touch: 0, ...HAND.FIST }),
        ...side('l', { hx: -0.04, hy: -0.16, hz: 0.4, px: 0.7, py: -1, pz: -0.2, tw: 0.5, touch: 0, ...HAND.FIST }),
        hdR: 0.1, hdP: 0.02, lsh: 0.04, rsh: 0.04 } },
    ],
    direct(c, o) {
      hop(c.t - CHEER_A, o, CHEER_HOP_A)
      hop(c.t - CHEER_B, o, CHEER_HOP_B)
      // Squash into each landing: the chest folds over the knees and comes back.
      const sq = cheerSquash(c.t, CHEER_A_LAND, 0.07) + cheerSquash(c.t, CHEER_B_LAND, 0.05)
      add(o, 'spP', sq); add(o, 'hdP', sq * 0.6)
      // Second hop: her left heel kicks up behind.
      const k = bump(c.t, CHEER_B_OFF - 0.02, CHEER_B_LAND)
      add(o, 'lfH', 0.05 * k); add(o, 'lfZ', -0.05 * k); add(o, 'lfP', 0.5 * k)
      // The settle: one small, slow give in the knees after the last landing.
      add(o, 'hpH', -0.006 * bump(c.t, CHEER_B_LAND + 0.3, CHEER_B_LAND + 0.85))
    },
    seconds: CHEER_B + hopSeconds(CHEER_HOP_B),
  },

  // "Hmm…": her eyes go up and away first, the hands lift forward off the
  // skirt; the left arm folds under the right elbow while the right hand rises
  // in front of her chest to her chin, index along the cheek, and the head
  // settles onto it a beat later. Weight on the right leg, two finger taps,
  // then the head turns a little as she mulls, and the hand leaves in front.
  think: {
    camera: during({ push: 0.08, orbit: 0.07, y: 0.03 }),
    // The eyes go up first; the hands lift forward off the skirt (never back
    // into it) and the head tips the other way a touch before it comes over.
    antic: { t: 0.18, pose: {
      ...side('r', { hx: -0.06, hy: -0.66, hz: 0.44, px: 0.75, py: -0.45, pz: -0.4, fx: 0.2, tw: 0.4, touch: 0 }),
      ...side('l', { hx: -0.04, hy: -0.72, hz: 0.38, px: 0.8, py: -0.4, pz: -0.4, fx: 0.2, tw: 0.5, touch: 0 }),
      hdR: -0.03, hdP: 0.02, chP: 0.015 } },
    retract: 0.75, lag: { head: 0.1 },
    // Home in front of her, so the right hand never drags down across the left arm.
    retractVia: { r: [-0.02, -0.45, 0.46] },
    keys: [
      // The left arm folds first; the right hand is on its way up in front of the chest.
      { t: 0.45, via: { r: [0.0, -0.5, 0.5] }, pose: {
        ...side('r', { hx: -0.1, hy: -0.3, hz: 0.42, px: 0.4, py: -1, pz: 0.1, fx: 0.25, tw: -0.2, th: 0.35, ix: 0.5, md: 0.65, rg: 0.75, lt: 0.85, sp: 0, touch: 0 }),
        ...side('l', THINK_FOLD),
        ...standOn(-1, 0.5), hdR: 0.04, hdY: 0.05, chY: -0.03 } },
      // The hand finds her chin, the head settles down onto it a beat later.
      { t: THINK_UP, ease: 'out', hold: THINK_SIT, pose: {
        ...side('r', THINK_CHIN), ...side('l', THINK_FOLD),
        ...standOn(-1, 0.8), hdR: 0.13, nkR: 0.03, hdP: -0.01, hdY: 0.1, spP: 0.02, chY: -0.05 } },
      // Mulling it over: the weight eases, the head turns and tips a little more.
      { t: THINK_SHIFT, hold: THINK_MULL, pose: {
        ...side('r', { ...THINK_CHIN, fx: 0.4 }), ...side('l', { ...THINK_FOLD, hy: -0.42 }),
        ...standOn(-1, 0.65), hdR: 0.16, nkR: 0.04, hdP: 0.0, hdY: 0.05, spP: 0.025, chY: -0.04 } },
    ],
    add(c, o) {
      if (c.hold < 0) return
      const sway = noise(c.t * 0.9, 21) * c.w
      add(o, 'spR', sway * 0.012); add(o, 'hdR', sway * 0.02); add(o, 'hdY', noise(c.t * 0.7, 22) * 0.03 * c.w)
      // Two taps of the finger on her cheek while the chin sits on the hand.
      const tap = bump(c.hold, THINK_UP + 0.3, THINK_UP + 0.48) + bump(c.hold, THINK_UP + 0.54, THINK_UP + 0.72)
      add(o, 'rix', tap * 0.3 * c.w)
    },
    // Up and away, then across to the other side while she mulls, then back to you.
    gaze: (c) => {
      const mull = 0.18 + 0.45 + THINK_UP + THINK_SIT
      if (c.t < mull) return [0.3, 0.2]
      if (c.t < mull + THINK_SHIFT + THINK_MULL - 0.12) return [0.12, 0.24]
      return null
    },
  },

  // One big happy jump. Deep crouch with the arms swung back, arms thrown up
  // past her sides as she leaves the floor, one heel tucked up behind in the
  // air, knees taking the landing with the arms out for balance.
  jump: {
    camera: during({ push: -0.09, y: 0.035 }),
    // The hands come up and forward off the skirt first (the automatic antic
    // would push them down into it), then swing back round her sides.
    antic: { t: 0.12, pose: {
      ...side('r', { hx: 0.24, hy: -0.78, hz: 0.3, px: 0.7, py: 0.1, pz: -0.6, touch: 0, ...HAND.RELAXED }),
      ...side('l', { hx: 0.22, hy: -0.8, hz: 0.28, px: 0.7, py: 0.1, pz: -0.6, touch: 0, ...HAND.RELAXED }),
      hdP: 0.03, wt: 0, hpR: 0 } },
    retract: 0.65, face: 'excited', handSpeed: 4.5, lag: { head: 0.06, fingers: 0.16 },
    keys: [
      // Bottom of the crouch: arms swung back, chest over the knees.
      { t: 0.32, via: { r: [0.58, -0.8, 0.06], l: [0.56, -0.82, 0.06] }, pose: {
        ...side('r', { hx: 0.42, hy: -0.68, hz: -0.3, px: 0.6, py: 0.2, pz: -1, fx: 0.1, touch: 0, ...HAND.RELAXED }),
        ...side('l', { hx: 0.4, hy: -0.72, hz: -0.26, px: 0.6, py: 0.2, pz: -1, fx: 0.1, touch: 0, ...HAND.RELAXED }),
        spP: 0.16, chP: 0.05, hdP: -0.1, wt: 0, hpR: 0 } },
      // Arms thrown forward and up into a V as she leaves the floor, open at the top.
      { t: 0.3, hold: 0.08,
        via: { r: [0.5, -0.5, 0.34], l: [0.5, -0.54, 0.34] },
        pose: {
          ...side('r', { hx: 0.52, hy: 0.64, hz: 0.12, px: 0.6, py: -0.3, pz: -0.8, fx: 0, ...HAND.OPEN }),
          ...side('l', { hx: 0.6, hy: 0.58, hz: 0.14, px: 0.6, py: -0.3, pz: -0.8, fx: 0, ...HAND.OPEN }),
          spP: -0.02, chP: -0.05, hdP: -0.14, wt: 0, hpR: 0 } },
      // Landing: knees take it, chest folds forward, arms out for balance.
      { t: 0.5, hold: 0.14, via: { r: [0.74, 0.2, 0.2], l: [0.74, 0.16, 0.2] }, pose: {
        ...side('r', { hx: 0.56, hy: -0.34, hz: 0.18, px: 0.8, py: -0.2, pz: -0.8, fx: -0.2, ...HAND.OPEN, sp: 0.5 }),
        ...side('l', { hx: 0.5, hy: -0.4, hz: 0.2, px: 0.8, py: -0.2, pz: -0.8, fx: -0.2, ...HAND.OPEN, sp: 0.5 }),
        spP: 0.12, chP: 0.03, hdP: -0.02, wt: 0, hpR: 0 } },
    ],
    direct(c, o) {
      hop(c.t - JUMP_AT, o, JUMP)
      // In the air: the left heel tucks up behind, the right leg trails a little.
      const k = bump(c.t, JUMP_OFF, JUMP_LAND)
      add(o, 'lfH', 0.055 * k); add(o, 'lfZ', -0.05 * k); add(o, 'lfP', 0.4 * k)
      add(o, 'rfH', 0.012 * k)
      // The knees keep giving after the hop's own landing, and come up slowly.
      add(o, 'hpH', -0.014 * bump(c.t, JUMP_LAND, JUMP_LAND + 0.6))
    },
    seconds: JUMP_AT + hopSeconds(JUMP),
  },

  // The idol peace sign: a V beside her right eye, palm out, landing with a
  // little bounce and a wink; head tipped toward it, hip popped to
  // the left with the left hand on it, right knee slack. Both hands first
  // lift forward off her skirt (the wind-up is its own pose: the automatic
  // one pushes the clasped hands into the skirt), the right swings up outside
  // her arm, the left out past her side and in onto the hip.
  peace: {
    camera: during({ push: 0.1, y: 0.04, roll: 0.035 }),
    antic: { t: PEACE_ANTIC, pose: {
      ...side('r', { hx: 0.06, hy: -0.72, hz: 0.42, px: 0.8, py: -0.4, pz: -0.4, fx: 0.15, tw: 0.4, touch: 0 }),
      ...side('l', { hx: 0.12, hy: -0.74, hz: 0.36, px: 0.8, py: -0.3, pz: -0.4, fx: 0.1, tw: 0.3, touch: 0 }),
      hpH: -0.006, wt: -0.1, chR: -0.015, hdR: 0.03, hdP: 0.02 } },
    retract: 0.65, face: 'happy', handSpeed: 4.6, lag: { head: 0.07, wrist: 0.1, fingers: 0.16 },
    keys: [{ t: PEACE_RISE, hold: 1.24, ease: 'out', via: { r: [0.42, -0.25, 0.36], l: [0.36, -0.6, 0.12] }, pose: {
      ...side('r', { hx: 0.23, hy: 0.11, hz: 0.27, px: 1, py: -0.8, pz: 0, fx: -0.1, dv: 0.35, tw: 0.75, ...HAND.PEACE }),
      ...side('l', HAND_ON_HIP),
      ...standOn(1, 1.3), hdR: -0.2, nkR: -0.06, hdY: -0.05, hdP: -0.02 } }],
    add(c, o) {
      // The bounce in: down as the hand lands, and up.
      const b = kick(c.t, PEACE_HIT - 0.1, 0.1, 0.22)
      add(o, 'hpH', -0.014 * b); add(o, 'rhy', -0.03 * b); add(o, 'hdP', 0.03 * b)
    },
    // A wink as it lands (the eye away from the hand), not both eyes shut.
    eyes: (c) => { WINK[0] = bump(c.t, PEACE_HIT - 0.06, PEACE_HIT + 0.5) ** 0.5; return WINK },
  },

  // Her signature. She winds down and across, coiled and dipped, then snaps the
  // right arm up round the outside to index-to-the-sky (a touch past, then it
  // settles), left hand out past her side and onto her hip, weight on the left
  // leg and the right foot stepped out on its toe, chin up.
  pose: {
    camera: during({ push: 0.06, orbit: -0.09, roll: -0.03 }),
    antic: { t: POSE_WIND, pose: {
      ...side('r', { hx: -0.06, hy: -0.64, hz: 0.47, px: 0.8, py: -0.6, pz: -0.3, fx: 0.3, tw: 0.4, ...HAND.FIST, touch: 0 }),
      ...side('l', { hx: 0.2, hy: -0.66, hz: 0.32, px: 0.8, py: -0.3, pz: -0.4, fx: 0.1, tw: 0.3, touch: 0 }),
      spP: 0.12, chY: 0.15, chR: 0.03, hdP: 0.1, hdY: 0.06, hpH: -0.03, wt: -0.35 } },
    retract: POSE_DOWN + 0.5, face: 'excited', handSpeed: 3.9,
    lag: { head: 0.07, wrist: 0.08, fingers: 0.13 },
    retractVia: { l: [0.32, -0.6, 0.26] },
    keys: [
      { t: POSE_SNAP, ease: 'out', via: { r: [0.5, 0.08, 0.3], l: [0.3, -0.64, 0.26] }, pose: {
        ...side('r', { ...POSE_ARM_UP, hx: 0.23, hy: 0.99, hz: 0.1, fx: 0.3, touch: 0 }),
        ...side('l', { hx: 0.32, hy: -0.5, hz: 0.1, px: 1, py: -0.1, pz: -0.2, fx: -0.4, tw: 0.4, ...HAND.FIST, th: 0.4, touch: 0 }),
        ...standOn(1, 1.5), rfHeel: 0.5, rfY: 0.25, hpH: 0.006,
        hdR: -0.11, hdP: -0.2, hdY: 0.08, chP: -0.09, spP: -0.04 } },
      { t: POSE_SETTLE, hold: POSE_HOLD, pose: {
        ...side('r', { ...POSE_ARM_UP, touch: 0 }),
        ...side('l', HAND_ON_HIP),
        ...standOn(1, 1.2), rfHeel: 0.45, rfY: 0.25,
        hdR: -0.08, hdP: -0.12, hdY: 0.06, chP: -0.05, spP: -0.02 } },
    ],
    direct(c, o) {
      // The right foot steps out as the arm goes up, and home before she leaves.
      if (c.t < POSE_OUT) step(c.t - POSE_WIND + 0.04, o, 'r', { to: [0.055, 0.02], seconds: 0.24 })
      else step(c.t - POSE_OUT, o, 'r', { from: [0.055, 0.02], to: [0, 0], seconds: 0.38 })
    },
  },

  // A twirl to show the outfit. She winds up to her right, then steps round a
  // whole turn to her left with her arms floating out; her head stays on you
  // as long as it can and then whips round ahead of the body. It ends in a
  // little curtsey dip. The wind-up lifts both hands forward off the skirt
  // (touch: 0) before they float out; the turn eases in and out of its speed.
  show: {
    camera: during({ push: -0.03, x: -0.04 }),
    antic: { t: SHOW_WIND, pose: {
      ...side('r', { hx: 0.34, hy: -0.64, hz: 0.14, px: 0.6, py: -0.3, pz: -0.8, ...HAND.OPEN, touch: 0 }),
      ...side('l', { hx: 0.14, hy: -0.6, hz: 0.42, px: 0.6, py: -0.5, pz: -0.6, ...HAND.OPEN, touch: 0 }),
      spY: -0.16, chY: -0.14, hdY: 0.2, hpH: -0.012, wt: -0.4 } },
    retract: 0.6, face: 'happy', handSpeed: 3.5, lag: { head: 0.06, wrist: 0.12, fingers: 0.18 },
    keys: [
      { t: SHOW_OPEN, hold: SHOW_TURN_S - SHOW_OPEN, ease: 'out', via: { r: [0.6, -0.5, 0.3], l: [0.5, -0.55, 0.32] }, pose: {
        ...side('r', { hx: 0.58, hy: -0.44, hz: 0.06, px: 0.3, py: -0.4, pz: -1, fx: -0.5, tw: 0.1, ...HAND.OPEN, sp: 0.5 }),
        ...side('l', { hx: 0.52, hy: -0.56, hz: 0.02, px: 0.3, py: -0.4, pz: -1, fx: -0.5, tw: 0.1, ...HAND.OPEN, sp: 0.5 }),
        spY: 0.06, chY: 0.06, chP: -0.04, hdP: -0.05 } },
      // The dip: knees give, hands at the hem, head tipped.
      { t: 0.5, hold: 0.3, pose: {
        ...side('r', { hx: 0.5, hy: -0.72, hz: 0.14, px: 0.6, py: -0.3, pz: -0.8, fx: -0.3, tw: 0.3, th: 0.3, ix: 0.5, md: 0.6, rg: 0.3, lt: 0.15, sp: 0.4 }),
        ...side('l', { hx: 0.56, hy: -0.68, hz: 0.1, px: 0.6, py: -0.3, pz: -0.8, fx: -0.3, tw: 0.3, th: 0.3, ix: 0.5, md: 0.6, rg: 0.3, lt: 0.15, sp: 0.4 }),
        hpH: -0.05, spP: 0.1, chP: 0.03, hdR: 0.14, hdP: 0.04, wt: 0.35 } },
    ],
    direct(c, o) {
      const t = showTurnClock(c.t - SHOW_WIND)
      showTurnInPlace(t, o, SHOW_TURN_S)
      // Spotting: the head holds on the viewer while the body leaves, whips
      // round past the back, and is waiting when the body arrives.
      if (t > 0 && t < SHOW_TURN_S) {
        const body = Math.PI * 2 * t / SHOW_TURN_S
        const whip = ramp(body, 1.25, 2.6)
        const rel = Math.max(-1.25, Math.min(1.25, (1 - whip) * -body + whip * (Math.PI * 2 - body)))
        // The chest takes little of it: it carries the arms, and they are out wide.
        add(o, 'hdY', rel * 0.62); add(o, 'nkY', rel * 0.3); add(o, 'chY', rel * 0.08)
      }
    },
    seconds: SHOW_END + 0.2,
  },

  // A playful finger-gun. Both hands first lift forward off her skirt (the
  // wind-up is its own pose: the automatic one pushes the clasped hands into
  // the skirt), then she draws the gun up by her cheek on an arc outside her
  // arm, levels it at the viewer with one eye shut, fires twice (the hand kicks
  // up, the wrist cocks, she rocks back, the head follows late), then blows
  // across the fingertip. The left hand swings out past her side onto her hip.
  shoot: {
    camera: during({ push: 0.11, y: 0.04, orbit: 0.05 }),
    antic: { t: SHOOT_ANTIC, pose: {
      ...side('r', { hx: 0.1, hy: -0.74, hz: 0.4, px: 0.8, py: -0.4, pz: -0.4, fx: 0.2, tw: 0.4, touch: 0 }),
      ...side('l', { hx: 0.14, hy: -0.74, hz: 0.34, px: 0.8, py: -0.3, pz: -0.4, fx: 0.1, tw: 0.3, touch: 0 }),
      hpH: -0.005, wt: -0.12, chY: -0.03, chR: -0.015, hdR: 0.03, hdP: 0.03 } },
    retract: 0.6, handSpeed: 4.6, lag: { head: 0.07, wrist: 0.1, fingers: 0.16 },
    // One eye shut while she aims and fires; the smile comes when she is done.
    eyes: (c) => { WINK[0] = smooth((c.t - SHOOT_AIM + 0.12) / 0.12) * (1 - smooth((c.t - SHOOT_AIM - SHOOT_BANGS[1]! - 0.12) / 0.22)); return WINK },
    face: (c) => (c.t > SHOOT_AIM + SHOOT_BANGS[1]! + 0.2 ? 'happy' : null),
    keys: [
      { t: SHOOT_DRAW, hold: SHOOT_DRAW_HOLD, via: { r: [0.4, -0.3, 0.4], l: [0.38, -0.62, 0.12] }, pose: {
        ...side('r', { hx: 0.16, hy: 0.14, hz: 0.3, px: 0.8, py: -0.9, pz: -0.1, fx: -0.2, tw: 0.6, ...HAND.GUN }),
        ...side('l', HAND_ON_HIP),
        ...standOn(1), chY: 0.1, hdY: -0.06, hdR: -0.06 } },
      { t: SHOOT_LEVEL, hold: 1.05, ease: 'out', pose: {
        ...side('r', { hx: 0.2, hy: -0.12, hz: 0.88, px: 0.7, py: -0.7, pz: 0, fx: 0, tw: 0.9, ...HAND.GUN }),
        ...side('l', HAND_ON_HIP),
        ...standOn(1), spY: 0.16, chY: 0.14, hdY: -0.24, hdR: -0.14, hdP: 0.03 } },
      // Blow on the barrel.
      { t: 0.34, hold: 0.45, pose: {
        ...side('r', { hx: 0.04, hy: -0.1, hz: 0.36, px: 0.6, py: -1, pz: 0.1, fx: 0.1, tw: 0.5, ...HAND.GUN }),
        ...side('l', HAND_ON_HIP),
        ...standOn(1), chY: 0.04, hdY: -0.14, hdR: -0.06, hdP: 0.06 } },
    ],
    add(c, o) {
      const h = c.t - SHOOT_AIM
      for (const at of SHOOT_BANGS) {
        const k = shootRecoil(h, at)
        if (!k) continue
        // Recoil: the hand kicks up and back, the wrist cocks, she rocks back;
        // the head goes a beat after the chest, the hips give a touch.
        const kh = shootRecoil(h, at + 0.04)
        add(o, 'rhy', k * 0.15); add(o, 'rhz', -k * 0.1); add(o, 'rfx', -k * 0.4)
        add(o, 'spP', -k * 0.03); add(o, 'chP', -k * 0.03); add(o, 'hdP', -kh * 0.05); add(o, 'hpZ', -k * 0.005)
      }
      // A breath out across the barrel: the chin dips toward the fingertip.
      add(o, 'hdP', 0.03 * bump(h, SHOOT_BANGS[1]! + 0.55, SHOOT_BANGS[1]! + 1.25))
    },
  },
}
