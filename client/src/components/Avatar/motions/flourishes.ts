import { HAND, add, clamp01, during, nods, noise, side, smooth, type Gesture, type Pose, type Shot, type Via, type Vowel } from './engine'

// ── Things she does unasked ──────────────────────────────────────────────────
// Idle flourishes when nothing has happened for a while, and the gestures of
// someone talking. Same format as the cue gestures (top of engine.ts), and the
// same rules (docs/avatar-animation-guide.md): each is phased (a wind-up, the
// stroke, a hold that stays alive, a slower return), no two arms do the same
// thing, a hand that goes up goes round the face rather than across it, the
// eyes move before the head, and a talking gesture's stroke waits for a
// stressed syllable (`onAccent`).
//
// One-handed ones are written for one hand; `Repertoire` picks which hand
// plays it, alternating, and the engine mirrors it (mirrored() in engine.ts).

const R = (p: Pose) => side('r', p)
const L = (p: Pose) => side('l', p)

/** Up over `a` seconds, stay `h`, down over `r`: 0..1 at τ. */
const env = (tau: number, a: number, h: number, r: number) =>
  tau <= 0 ? 0 : tau < a ? smooth(tau / a) : tau < a + h ? 1 : 1 - smooth((tau - a - h) / r)

/** One shoulder's roll over `d` seconds from τ = 0: [up, forward]. It rises
 *  while going a little forward, then rolls back over the top and down, and
 *  comes home from behind (a circle, not an up-and-down). */
const shoulderRollArc = (tau: number, d: number): [number, number] => {
  const f = smooth(tau / d), s = Math.sin(Math.PI * f)
  return tau <= 0 ? [0, 0] : [s, 0.6 * Math.sin(2 * Math.PI * f) - 0.4 * s * s]
}
/** How far a shrug carries the hand (SHRUG_CARRIES in rig.ts), so the clasped
 *  hands can be held where they were instead of being dragged into the skirt. */
const SHOULDER_ROLL_CARRY = 0.15

/** 0 → 1 → 0 between a and b: the talking nod's smooth bump. */
const talkNodBump = (t: number, a: number, b: number) => (t <= a || t >= b ? 0 : Math.sin(Math.PI * (t - a) / (b - a)) ** 2)

/** Hands behind her back, one over the other. */
const BEHIND: Pose = {
  ...R({ hx: -0.09, hy: -0.82, hz: -0.27, px: 0.6, py: -0.3, pz: 0.3, fx: 0.15, tw: 0.4, ...HAND.RELAXED, touch: 1 }),
  ...L({ hx: -0.03, hy: -0.86, hz: -0.25, px: 0.5, py: -0.3, pz: 0.3, fx: 0.15, tw: 0.4, ...HAND.RELAXED, touch: 1 }),
}
const SIDE_VIA: Via = { l: [0.42, -0.72, 0.0], r: [0.42, -0.72, 0.0] }
/** leanIn: the hands' way round her sides, wider and a little forward. */
const LEANIN_VIA: Via = { l: [0.48, -0.7, 0.05], r: [0.48, -0.7, 0.05] }
/** Palm up and open, fingers easy: the hand of someone explaining. */
const PALM_UP = { th: 0.05, ix: 0.04, md: 0.1, rg: 0.18, lt: 0.26, sp: 0.55, vee: 0 }
/** The counting hand's arm: elbow down and a little out, forearm up. */
const COUNT_ARM = { px: 0.8, py: -0.75, pz: -0.2, touch: 0 }

const HUM: [Vowel, number] = ['ou', 0], YAWN: [Vowel, number] = ['aa', 0]

/** The hum's tune: one beat in seconds, when the first beat lands, and the
 *  lips' shape and size on each beat of a four-beat bar ("mm-hm, mm-hmm"). */
const HUM_BEAT = 0.6, HUM_START = 0.75
const HUM_BAR: [Vowel, number][] = [['ou', 0.2], ['ou', 0.11], ['oh', 0.24], ['ou', 0.13]]
/** Where her weight is at beat-phase `p`: −1..1, swinging to a side on every
 *  whole beat and lingering there a little (a sway, not a metronome). */
const humSway = (p: number) => { const c = -Math.cos(Math.PI * p); return Math.sign(c) * Math.abs(c) ** 0.75 }
/** A soft bump at every whole beat, 0..1, `w` beats wide. */
const humOnBeat = (p: number, w: number) => { const d = p - Math.round(p); return Math.exp(-((d / w) ** 2)) }

/** The yawn's clock, seconds from its start: the hand is at her mouth
 *  (inhale), the stretch peaks, the peak lets go, the exhale is done. */
const YAWN_IN = 0.97, YAWN_PEAK = 1.52, YAWN_LET = 2.12, YAWN_OUT = 2.72
/** The yawning hand over her mouth from in front: back of the hand to the
 *  viewer, fingers loosely across her lips, palm a couple of cm off her face,
 *  the elbow low and out so the sleeve hangs below rather than over her face. */
const yawnCover = (hy: number, hz: number, curl: number, sp: number): Pose => L({
  hx: -0.09, hy, hz, px: 1, py: -0.4, pz: 0, fx: 0, tw: -0.4,
  th: 0.15 + curl, ix: 0.12 + curl, md: 0.16 + curl, rg: 0.22 + curl, lt: 0.3 + curl, sp,
})

/** The leek flourish's clock, seconds after the hand is behind her back: how
 *  long it stays there, when the leek is up, when it starts down, when it is
 *  hidden again. */
const LEEK_HIDE = 0.18, LEEK_UP = 1.0, LEEK_DOWN = 3.05, LEEK_AWAY = 4.0
/** The leek's shot: back a little and round to its side, so it stays in frame. */
const LEEK_SHOT: Shot = { push: -0.05, orbit: -0.1, x: -0.025, y: 0.02 }
/** Hand behind her back, low, the leek hanging straight down between her
 *  twin-tails (pointed up or across, it runs into the hair). */
const LEEK_BEHIND: Pose = R({ hx: -0.07, hy: -0.8, hz: -0.27, px: 0.8, py: -0.3, pz: -0.2, fx: 0.85, dv: -1.1, tw: 1.3, ...HAND.HOLD, touch: 1 })

/** lookAround's clock: the head is over to her left by LOOKAROUND_L, leaves at
 *  LOOKAROUND_X, is over to her right by LOOKAROUND_R and starts home at LOOKAROUND_HOME. */
const LOOKAROUND_L = 0.65, LOOKAROUND_X = 1.55, LOOKAROUND_R = 2.35, LOOKAROUND_HOME = 3.1
/** 0 → 1 → 0 over [a, b], a smooth hump. */
const lookAroundHump = (t: number, a: number, b: number) => { const u = clamp01((t - a) / (b - a)); return Math.sin(Math.PI * u) ** 2 }

/** glance's clock: the head is there by GLANCE_AT, the eyes come home at
 *  GLANCE_BACK, the head follows at GLANCE_HOME. */
const GLANCE_AT = 0.32, GLANCE_BACK = 1.12, GLANCE_HOME = 1.27

/** Her heeled shoes, as fractions of her height: the ankle is ROCK_HEELS_ANKLE above the
 *  ball of the foot, ROCK_HEELS_BACK_Y above the tip of the heel and
 *  ROCK_HEELS_BACK_Z in front of it. */
const ROCK_HEELS_ANKLE = 0.072, ROCK_HEELS_BACK_Y = 0.092, ROCK_HEELS_BACK_Z = 0.015
/** Foot offsets [forward, up] that make a heel lift `h` pivot on the ball of
 *  the foot. The rig swings the ankle about a ball level with it; in her heeled shoes
 *  the ankle is well above the ball, so without this the ball slides back as
 *  the heel comes up (and forward as it comes down). */
const rockHeelsOnBall = (h: number): [number, number] => [ROCK_HEELS_ANKLE * Math.sin(h), -ROCK_HEELS_ANKLE * (1 - Math.cos(h))]
/** The same for the toes lifted by `a` (ankle pitch −a): pivot on the tip
 *  of the heel instead of swinging the heel forward under her. */
const rockHeelsOnHeel = (a: number): [number, number] => [
  -(ROCK_HEELS_BACK_Y * Math.sin(a) - ROCK_HEELS_BACK_Z * (1 - Math.cos(a))),
  ROCK_HEELS_BACK_Y * (1 - Math.cos(a)) + ROCK_HEELS_BACK_Z * Math.sin(a),
]
/** Either, by the sign of the foot's pitch (+ heel up, − toes up). */
const rockHeelsPivot = (p: number) => (p >= 0 ? rockHeelsOnBall(p) : rockHeelsOnHeel(-p))

/** The chop's hand: flat, fingers together, edge down. */
const CHOP_HAND = { ...HAND.OPEN, sp: 0.05, th: 0.25, tw: -0.6 }
/** The two strokes, and gesture-clock seconds after the first key (the
 *  wind-up) when each lands. */
const CHOP_DOWN1 = 0.14, CHOP_HOLD1 = 0.24, CHOP_RECOCK = 0.2, CHOP_DOWN2 = 0.12
const CHOP_HIT1 = CHOP_DOWN1, CHOP_HIT2 = CHOP_DOWN1 + CHOP_HOLD1 + CHOP_RECOCK + CHOP_DOWN2
/** A crisp stop: the hand bounces back up a little off the hit and settles. */
const chopRebound = (tau: number) =>
  tau <= 0.08 ? 0 : tau < 0.13 ? smooth((tau - 0.08) / 0.05) : 1 - smooth(clamp01((tau - 0.13) / 0.14))

export const FLOURISHES: Record<string, Gesture> = {
  // ══ Idle ══════════════════════════════════════════════════════════════════

  // A look to one side, then the other, as if checking the room. The eyes go
  // first (set at once, a blink goes with the big shifts), the head a beat
  // later, the chest and hips after that with a little weight onto the side
  // she looks to. The head dips slightly as it crosses (an arc, not a pan),
  // tilts a touch on each hold as she takes it in, and the eyes come home
  // before the head does.
  lookAround: {
    retract: 0.85, lag: { head: 0.1, torso: 0.22, root: 0.26 },
    keys: [
      { t: LOOKAROUND_L, hold: LOOKAROUND_X - LOOKAROUND_L, pose: { hdY: 0.36, nkY: 0.13, chY: 0.07, spY: 0.03, hdR: 0.03, hdP: -0.02, hpY: 0.025, wt: 0.18 } },
      { t: LOOKAROUND_R - LOOKAROUND_X, hold: LOOKAROUND_HOME - LOOKAROUND_R, pose: { hdY: -0.32, nkY: -0.11, chY: -0.06, spY: -0.025, hdR: -0.04, hdP: 0.015, hpY: -0.02, wt: -0.16 } },
    ],
    add(c, o) {
      // A small dip of the chin on each sweep: the head travels on an arc.
      add(o, 'hdP', 0.025 * lookAroundHump(c.t, 0.05, LOOKAROUND_L + 0.1) + 0.045 * lookAroundHump(c.t, LOOKAROUND_X + 0.05, LOOKAROUND_R + 0.12))
      // Taking it in: a slow extra tilt while each look is held.
      const inL = smooth((c.t - LOOKAROUND_L - 0.2) / 0.5) * (1 - smooth((c.t - LOOKAROUND_X) / 0.3))
      const inR = smooth((c.t - LOOKAROUND_R - 0.2) / 0.45) * (1 - smooth((c.t - LOOKAROUND_HOME) / 0.3))
      add(o, 'hdR', 0.035 * inL - 0.03 * inR)
      add(o, 'nkP', 0.015 * (inL + inR))
    },
    // Eyes lead every move by ~0.2 s, and scan a little within each hold.
    gaze: (c) => (c.t < 1.0 ? [0.5, 0.05] : c.t < LOOKAROUND_X - 0.1 ? [0.4, 0.0]
      : c.t < 2.75 ? [-0.48, -0.03] : c.t < LOOKAROUND_HOME - 0.12 ? [-0.38, 0.02] : null),
  },

  // Something off-screen catches her eye: the eyes dart there at once (a blink
  // goes with the jump), the head follows a beat later, quick and easing out,
  // and the chest gives a little after it. She takes it in (the eyes settle on
  // it, the head tips a touch more), then the eyes come back first and the
  // head eases home after them. Up and to one side.
  glance: {
    retract: 0.6, lag: { head: 0.09, torso: 0.17 },
    keys: [{ t: GLANCE_AT, hold: GLANCE_HOME - GLANCE_AT, ease: 'out', pose: { hdY: -0.21, nkY: -0.07, hdP: -0.06, hdR: 0.04, chY: -0.03, spY: -0.01, wt: -0.05 } }],
    add(c, o) {
      // Taking it in: a slow extra tilt and a hint of the chin coming up.
      const k = smooth((c.t - GLANCE_AT - 0.15) / 0.5) * (1 - smooth((c.t - GLANCE_BACK) / 0.25))
      add(o, 'hdR', 0.025 * k); add(o, 'hdP', -0.015 * k)
    },
    // The dart overshoots a little, then the eyes settle on what they found.
    gaze: (c) => (c.t < 0.55 ? [-0.44, 0.15] : c.t < GLANCE_BACK ? [-0.38, 0.12] : null),
  },

  // She runs a hand down the OUTSIDE of a twin-tail and flicks it off her
  // shoulder. The hand lifts forward off her skirt (its own wind-up: the
  // automatic one pushes it into the skirt), swings out round the front of
  // the tail, takes it at the outer edge by her shoulder, slides down the
  // outside, then flicks out and up, open, as her head tosses the other way
  // (the tosses swing the tails). The elbow stays in front of the hair the
  // whole time, and it comes home through a low pose in front of her.
  hairFlick: {
    antic: { t: 0.2, pose: {
      ...R({ hx: 0.1, hy: -0.74, hz: 0.4, px: 0.5, py: -0.6, pz: 0.6, fx: 0.15, tw: 0.2, touch: 0 }),
      chR: -0.01, hdR: 0.02 } },
    retract: 0.6, face: 'calm', lag: { head: 0.08, wrist: 0.1, fingers: 0.16 },
    keys: [
      { t: 0.72, hold: 0.15, via: { r: [0.6, -0.45, 0.35] }, pose: {
        ...R({ hx: 0.52, hy: -0.22, hz: -0.1, px: 1, py: -0.5, pz: 0.5, fx: 0.4, tw: -0.3, th: 0.3, ix: 0.35, md: 0.4, rg: 0.48, lt: 0.55, sp: 0.2 }),
        hdR: -0.09, nkR: -0.03, hdY: -0.1, chR: 0.02, wt: -0.15 } },
      { t: 0.45, hold: 0.08, pose: {
        ...R({ hx: 0.58, hy: -0.65, hz: -0.08, px: 1, py: -0.5, pz: 0.5, fx: 0.5, tw: -0.3, th: 0.45, ix: 0.5, md: 0.55, rg: 0.6, lt: 0.65, sp: 0.1 }),
        hdR: -0.11, nkR: -0.03, hdY: -0.12, chR: 0.02, wt: -0.2 } },
      { t: 0.3, hold: 0.34, ease: 'out', pose: {
        ...R({ hx: 0.8, hy: -0.06, hz: 0.22, px: 1, py: -0.6, pz: 0.5, fx: -0.5, tw: -1.0, ...HAND.OPEN, sp: 0.7 }),
        hdR: 0.1, hdY: 0.06, hdP: -0.06, nkR: 0.03, chR: -0.02, rsh: 0.04, wt: -0.05 } },
      { t: 0.45, pose: {
        ...R({ hx: 0.3, hy: -0.62, hz: 0.34, px: 0.35, py: -1, pz: 0.15, fx: 0.1, tw: 0.2, ...HAND.RELAXED }),
        hdR: 0.02, hdY: 0.01, hdP: 0, nkR: 0, chR: 0, rsh: 0, wt: 0 } },
    ],
    gaze: (c) => (c.t > 0.3 && c.t < 1.7 ? [-0.3, -0.16] : null),
  },

  // A proper stretch: hands lift off the skirt and she sinks a hair (the wind-up),
  // then the arms sweep up round the outside to palms together over her head, up
  // on her toes, leaning a little to her left off her right foot, eyes shut and a
  // small breath out; then the arms float down and out wide, heels drop, and she
  // settles.
  stretch: {
    camera: during({ push: -0.05, y: 0.03 }),
    // Wind-up: the hands lift forward off her skirt (the automatic antic would push
    // them into it), shoulders drop, she sinks a hair and looks down: the squash
    // before the stretch.
    antic: { t: 0.26, pose: {
      ...R({ hx: 0.12, hy: -0.7, hz: 0.36, px: 0.7, py: -0.5, pz: -0.4, fx: 0.1, tw: 0.3, touch: 0 }),
      ...L({ hx: 0.1, hy: -0.74, hz: 0.34, px: 0.7, py: -0.5, pz: -0.4, fx: 0.1, tw: 0.3, touch: 0 }),
      rsh: -0.03, lsh: -0.03, chP: 0.035, spP: 0.015, hdP: 0.05, hpH: -0.004, wt: -0.1 } },
    retract: 0.8, face: 'calm', lag: { head: 0.1, wrist: 0.12, fingers: 0.2 },
    keys: [
      // Up round the outside, palms together over her head (side by side, not
      // crossed: crossed forearms went through each other), up on her toes.
      { t: 1.15, hold: 1.1, via: { l: [0.92, 0.02, 0.24], r: [0.9, 0.1, 0.22] }, pose: {
        ...R({ hx: -0.05, hy: 0.92, hz: 0.04, px: 1, py: 0.1, pz: -0.25, fx: 0.1, tw: 0.25, ...HAND.OPEN, sp: 0.3, touch: 0 }),
        ...L({ hx: 0.0, hy: 0.95, hz: 0.01, px: 1, py: 0, pz: -0.2, fx: 0.15, tw: 0.3, ...HAND.OPEN, sp: 0.4, touch: 0 }),
        spP: -0.05, chP: -0.07, spR: 0.08, chR: 0.06, hdP: -0.1, hdR: 0.05, nkP: -0.03,
        wt: -0.22, hpR: 0.015, lfHeel: 0.26, rfHeel: 0.2 } },
      // Let go: the arms float down and out wide, heels drop, head and chest fall
      // forward a touch as she breathes out.
      { t: 0.75, hold: 0.15, pose: {
        ...R({ hx: 0.8, hy: -0.12, hz: 0.1, px: 0.3, py: -0.6, pz: -0.7, fx: 0.1, tw: 0.2, ...HAND.RELAXED, touch: 0 }),
        ...L({ hx: 0.72, hy: -0.26, hz: 0.12, px: 0.3, py: -0.6, pz: -0.7, fx: 0.05, tw: 0.2, ...HAND.RELAXED, touch: 0 }),
        spP: 0.01, chP: 0.03, spR: 0, chR: -0.01, hdP: 0.05, hdR: -0.03, nkP: 0.01,
        wt: 0.08, hpR: -0.005, lfHeel: 0, rfHeel: 0 } },
    ],
    eyes: (c) => env(c.hold - 0.05, 0.25, 0.75, 0.3),
    mouth: (c) => ['aa', 0.22 * env(c.hold - 0.25, 0.3, 0.45, 0.35)],
    add(c, o) {
      // The stretch itself: she reaches a little further, twice, and trembles a hair.
      const reach = env(c.hold, 0.3, 0.5, 0.3) * (0.6 + 0.4 * Math.sin(c.hold * 5))
      add(o, 'lhy', reach * 0.025); add(o, 'rhy', reach * 0.02); add(o, 'chP', -reach * 0.015)
      // The heels land as the arms come down: a small give in the hips.
      add(o, 'hpH', -0.004 * env(c.hold - 1.45, 0.15, 0.05, 0.35))
    },
  },

  // Rocking: up on her toes, back onto her heels, up again a little less, with
  // her hands behind her. Each foot pivots on the ball, then on the heel, and
  // never slides; the hips go over the toes and then back over the heels so
  // she stays balanced, with a small sink before the first rise.
  rockHeels: {
    retract: 1.0, lag: { head: 0.1 },
    keys: [{ t: 0.7, hold: 2.3, via: SIDE_VIA, pose: { ...BEHIND, chP: -0.03 } }],
    add(c, o) {
      const sink = env(c.t - 0.25, 0.2, 0, 0.25)
      const up1 = env(c.t - 0.45, 0.32, 0.22, 0.3), back = env(c.t - 1.3, 0.3, 0.3, 0.35), up2 = env(c.t - 2.25, 0.28, 0.15, 0.4) * 0.6
      const up = up1 + up2
      for (const [s, lift, toes] of [['l', 0.3, 0.12], ['r', 0.27, 0.13]] as const) {
        // From wherever the stance has this foot: it may be up on its ball, and
        // then it comes down flat before the toes lift. Pitch + is heel up.
        const h0 = o[s + 'fHeel'] ?? 0, yaw = o[s + 'fY'] ?? 0
        const pitch = h0 + up * lift - back * (h0 + toes)
        const [z0, y0] = rockHeelsPivot(h0), [z1, y1] = rockHeelsPivot(pitch)
        add(o, s + 'fHeel', Math.max(pitch, 0) - h0); add(o, s + 'fP', Math.min(pitch, 0))
        add(o, s + 'fZ', (z1 - z0) * Math.cos(yaw)); add(o, s + 'fX', (z1 - z0) * Math.sin(yaw)); add(o, s + 'fH', y1 - y0)
      }
      add(o, 'hpH', -sink * 0.004)
      add(o, 'hpZ', up * 0.01 - back * 0.018)
      add(o, 'spP', back * 0.05 - up * 0.02 + sink * 0.01); add(o, 'hdP', -back * 0.05 + up * 0.03)
      add(o, 'hdR', (up1 - up2) * 0.05)
    },
  },

  // Adjusting her headset: left hand up to the earpiece, fingertips resting on
  // its outside (never into the head), head tipped into it, weight eased off
  // that side, eyes off to the side as if listening, two small presses; then the
  // hand comes away down and out (elbow kept pointing the same way, so it does
  // not flip) before it goes home.
  headset: {
    antic: 0.12, retract: 1.05, lag: { head: 0.1 }, face: 'calm',
    keys: [
      { t: 0.8, hold: 1.2, via: { l: [0.45, -0.25, 0.3] }, pose: {
        ...L({ hx: 0.22, hy: 0.17, hz: 0.12, px: 1, py: -0.6, pz: 0.2, fx: -0.1, tw: -0.9, th: 0.2, ix: 0.2, md: 0.3, rg: 0.5, lt: 0.6, sp: 0.2 }),
        hdR: 0.08, nkR: 0.03, hdY: -0.06, hdP: 0.03, chR: -0.015, wt: -0.25 } },
      { t: 0.35, ease: 'out', pose: {
        ...L({ hx: 0.42, hy: -0.15, hz: 0.18, px: 1, py: -0.6, pz: 0.1, fx: 0, tw: -0.4, ...HAND.RELAXED }),
        hdR: 0.02, nkR: 0.01, hdY: -0.01, hdP: 0, chR: 0, wt: -0.1 } },
    ],
    gaze: (c) => (c.t > 0.35 && c.hold < 1.0 ? [-0.28, -0.1] : null),
    add(c, o) {
      // Press, press: the second smaller.
      const p = nods((c.hold - 0.25) * 0.55, 2) * c.w
      add(o, 'lhx', -p * 0.025); add(o, 'lfx', p * 0.2); add(o, 'hdR', p * 0.02)
    },
  },

  // Smoothing her skirt: a look down, both palms press down the front of it
  // to the hem as she bends, then flick off to the sides with a little swish
  // of the hips, and back up to the viewer.
  smoothSkirt: {
    // Off the clasp first: both hands lift forward and part, a small breath in.
    antic: { t: 0.22, pose: {
      ...R({ hx: 0.1, hy: -0.72, hz: 0.37, px: 0.6, py: -0.3, pz: -0.6, fx: 0.0, tw: 0.3, ...HAND.RELAXED, touch: 0 }),
      ...L({ hx: 0.12, hy: -0.74, hz: 0.35, px: 0.6, py: -0.3, pz: -0.6, fx: 0.0, tw: 0.3, ...HAND.RELAXED, touch: 0 }),
      chP: -0.02, hdP: 0.06 } },
    retract: 0.7, face: 'calm', lag: { head: 0.07, fingers: 0.12 },
    keys: [
      // Palms flat high on the front of the skirt, at her hips; she starts to bend.
      { t: 0.5, hold: 0.08, pose: {
        ...R({ hx: 0.06, hy: -0.68, hz: 0.23, px: 0.6, py: -0.2, pz: -0.8, fx: 0.2, tw: 0.8, ...HAND.OPEN, sp: 0.25, touch: 1 }),
        ...L({ hx: 0.08, hy: -0.7, hz: 0.22, px: 0.6, py: -0.2, pz: -0.8, fx: 0.2, tw: 0.8, ...HAND.OPEN, sp: 0.3, touch: 1 }),
        hdP: 0.2, nkP: 0.08, chP: 0.06, spP: 0.05, hpZ: -0.008 } },
      // Pressing, the hands slide down to the hem; the bend deepens, hips go back.
      { t: 0.65, hold: 0.12, pose: {
        ...R({ hx: 0.03, hy: -0.86, hz: 0.4, px: 0.5, py: -0.2, pz: -0.9, fx: 0.15, tw: 0.8, ...HAND.OPEN, sp: 0.3, touch: 1 }),
        ...L({ hx: 0.05, hy: -0.86, hz: 0.38, px: 0.5, py: -0.2, pz: -0.9, fx: 0.15, tw: 0.8, ...HAND.OPEN, sp: 0.25, touch: 1 }),
        hdP: 0.28, nkP: 0.1, chP: 0.16, spP: 0.16, hpZ: -0.03, hpH: -0.008, hdR: -0.04 } },
      // The settling flick: off the hem, out to the sides, fingers flicking.
      { t: 0.22, hold: 0.15, ease: 'out', pose: {
        ...R({ hx: 0.3, hy: -0.9, hz: 0.2, px: 0.6, py: -0.2, pz: -0.7, fx: -0.25, tw: 0.1, ...HAND.OPEN, sp: 0.6, touch: 0 }),
        ...L({ hx: 0.32, hy: -0.92, hz: 0.18, px: 0.6, py: -0.2, pz: -0.7, fx: -0.25, tw: 0.1, ...HAND.OPEN, sp: 0.6, touch: 0 }),
        hdP: 0.0, nkP: 0, chP: 0, spP: 0, hpZ: 0, hpH: 0, hdR: 0.07, hpR: 0.015, wt: 0.12 } },
    ],
    gaze: (c) => (c.t > 0.1 && c.t < 1.6 ? [-0.05, -0.5] : null),
    // With the flick, a little swish of the hips to settle the skirt: one
    // and a half small turns, dying away.
    add(c, o) {
      const u = c.hold - 0.85
      if (u <= 0 || u > 0.9) return
      const swish = Math.sin(u * Math.PI * 2 / 0.45) * (1 - u / 0.9) ** 2 * c.w
      add(o, 'hpY', swish * 0.09); add(o, 'spY', -swish * 0.05)
    },
  },

  // Humming to herself: a tune only she can hear. A breath in, then her weight
  // swings foot to foot on the beat, settling into the knee of the foot it
  // lands on; the hips lead, the chest answers the other way, the head tips
  // with the sway a beat-fraction behind and nods on the landings. Eyes half
  // shut, lips pulse "mm-hm" on the beats, one hand's fingers tap the other.
  // It swells in, varies beat to beat, and dies away with a little sigh.
  hum: {
    keys: [], seconds: 5.2, retract: 0.9, face: 'calm',
    add(c, o) {
      // The breath in before the tune, and the sigh after it.
      const breath = env(c.t - 0.05, 0.55, 0.15, 0.5)
      const sigh = env(c.t - (c.dur - 1.15), 0.35, 0.1, 0.6)
      add(o, 'chP', -breath * 0.025 + sigh * 0.02); add(o, 'spP', -breath * 0.01)
      add(o, 'lsh', breath * 0.03 - sigh * 0.02); add(o, 'rsh', breath * 0.03 - sigh * 0.02)
      add(o, 'hdP', -breath * 0.03 + sigh * 0.045)

      const swell = env(c.t - (HUM_START - 0.55), 0.9, c.dur - 2.35, 1.0)
      if (swell <= 0) return
      // The hips: beat-phase p, each beat a slightly different size.
      const p = (c.t - HUM_START) / HUM_BEAT + 1
      const size = 0.85 + 0.15 * noise(p * 0.9, 31)
      const x = humSway(p) * swell * size
      add(o, 'wt', x * 0.75); add(o, 'hpR', -x * 0.05); add(o, 'hpY', x * 0.03)
      // Down into the knee as the weight lands, up again through the swing.
      const land = humOnBeat(p - 0.08, 0.22) * swell
      add(o, 'hpH', -land * 0.007)
      // The torso answers: spine over the hip, chest back the other way.
      add(o, 'spR', x * 0.04); add(o, 'chR', -x * 0.025)
      // The head: tips with the sway 0.2 s behind the hips (its own clock),
      // nods on each landing a touch after the knee, and drifts.
      const ph = p - 0.2 / HUM_BEAT
      const xh = humSway(ph) * swell * (0.85 + 0.15 * noise(ph * 0.9, 31))
      const nod = humOnBeat(ph - 0.1, 0.2) * swell * (Math.round(ph) % 2 ? 0.7 : 1)
      add(o, 'hdR', xh * 0.085); add(o, 'nkR', xh * 0.025)
      add(o, 'hdP', nod * 0.04); add(o, 'hdY', noise(c.t * 0.4, 7) * 0.05 * swell)
      // Shoulders bob a little with the landing side.
      add(o, 'lsh', Math.max(0, x) * land * 0.03); add(o, 'rsh', Math.max(0, -x) * land * 0.03)
      // Keep the clasp just off the skirt while the hips swing under it.
      add(o, 'lhz', 0.025 * swell); add(o, 'rhz', 0.025 * swell)
      // One finger taps the back of the other hand on the beat.
      const tap = humOnBeat(p - 0.05, 0.12) * swell
      add(o, 'rix', -tap * 0.22); add(o, 'rmd', tap * 0.12); add(o, 'rfx', -tap * 0.1)
    },
    // Eyes half shut and content, settling a little lower mid-tune.
    eyes: (c) => env(c.t - 0.35, 0.7, c.dur - 2.1, 0.7) * (0.42 + 0.08 * env(c.t - 1.8, 0.8, 1.0, 0.8)),
    // Up and away, dreamy; across the other way for the second bar.
    gaze: (c) => (c.t > 0.5 && c.t < 2.6 ? [0.2, 0.13] : c.t >= 2.6 && c.t < 4.0 ? [-0.12, 0.1] : null),
    // Lips pulse on each beat in the bar's shape, nearly closed between.
    mouth: (c) => {
      const p = (c.t - HUM_START) / HUM_BEAT + 1
      const k = Math.round(p), [v, a] = HUM_BAR[((k % 4) + 4) % 4]
      const d = p - k   // −0.5..0.5 around the beat
      const pulse = d < 0 ? smooth(1 + d / 0.15) : 1 - 0.75 * smooth(d / 0.45)
      HUM[0] = v
      HUM[1] = env(c.t - (HUM_START - 0.3), 0.3, c.dur - 2.1, 0.6) * (0.04 + a * pulse)
      return HUM
    },
  },

  // A yawn behind her hand that breathes: a small sigh first, then the breath
  // in as the hand comes up round to cover her mouth, the stretch at the top
  // (head back, shoulders up, eyes squeezed, mouth wide, a little shiver), and
  // a slow breath out where everything sinks a touch below where it started
  // before the hand drifts home.
  yawn: {
    camera: during({ push: 0.05, y: 0.03 }),
    // The sigh: the hand lifts forward off her skirt (touch 0, keep-out on)
    // while the chest and shoulders drop a little.
    antic: { t: 0.22, pose: {
      ...L({ hx: 0.12, hy: -0.7, hz: 0.38, px: 0.8, py: -0.4, pz: -0.3, fx: 0.1, tw: 0.2, touch: 0 }),
      chP: 0.02, hdP: 0.03, lsh: -0.02, rsh: -0.02 } },
    retract: 0.95, faceMayCloseEyes: true, lag: { head: 0.1, wrist: 0.1, fingers: 0.16 },
    keys: [
      // Breath in: the hand swings up round the outside to her mouth.
      { t: 0.75, hold: 0, via: { l: [0.34, -0.3, 0.45] }, pose: {
        ...yawnCover(0.12, 0.32, 0, 0.1),
        hdP: -0.05, nkP: -0.02, hdR: 0.03, chP: -0.03, spP: -0.01, lsh: 0.06, rsh: 0.05, wt: 0.1 } },
      // The stretch: head back, chest up, shoulders high; the hand rides up
      // with her mouth and the fingers open a little.
      { t: 0.55, hold: 0.6, pose: {
        ...yawnCover(0.19, 0.33, -0.05, 0.22),
        hdP: -0.15, nkP: -0.05, hdR: 0.06, chP: -0.07, spP: -0.02, lsh: 0.13, rsh: 0.12, wt: 0.15 } },
      // Breath out, slow: the head comes forward and down, the shoulders sink
      // below rest (looser), the hand slips down off her mouth.
      { t: 0.6, hold: 0.15, ease: 'out', pose: {
        ...yawnCover(0.07, 0.35, 0.08, 0.1),
        hdP: 0.04, nkP: 0.01, hdR: 0.03, chP: 0.025, spP: 0.005, lsh: -0.03, rsh: -0.025, wt: 0.05 } },
    ],
    // Squeezed shut through the stretch, then heavy lids that take their time.
    eyes: (c) => c.t < YAWN_LET
      ? smooth((c.t - YAWN_IN + 0.15) / 0.5)
      : Math.max(0, 1 - 0.45 * smooth((c.t - YAWN_LET) / 0.55) - 0.55 * smooth((c.t - YAWN_OUT + 0.1) / 0.7)),
    // The mouth opens with the breath in, widest at the stretch, closes on the way out.
    mouth: (c) => {
      YAWN[1] = c.t < YAWN_PEAK ? 0.35 * smooth((c.t - 0.6) / 0.4) + 0.55 * smooth((c.t - YAWN_IN) / (YAWN_PEAK - YAWN_IN))
        : 0.9 * (1 - smooth((c.t - YAWN_LET + 0.05) / (YAWN_OUT - YAWN_LET)))
      return YAWN
    },
    add(c, o) {
      // A little shiver at the top of the stretch, fading in and out with it.
      const s = env(c.t - YAWN_PEAK + 0.1, 0.2, 0.4, 0.2)
      add(o, 'hdR', s * 0.012 * noise(c.t * 9)); add(o, 'hdP', s * 0.008 * noise(c.t * 7 + 3))
      add(o, 'lsh', s * 0.01 * noise(c.t * 8 + 5))
    },
  },

  // Rolling her shoulders loose: one up and back, then the other, the head
  // tipping away from each, and a little drop at the end.
  shoulderRoll: {
    keys: [], seconds: 3.0, retract: 0.6,
    add(c, o) {
      // A small dip first (anticipation), then the right shoulder rolls, and the
      // left follows before the right has quite finished. Then both settle a
      // touch lower: looser.
      const dip = env(c.t, 0.12, 0, 0.18)
      const [ra, rf] = shoulderRollArc(c.t - 0.12, 1.3), [la, lf] = shoulderRollArc(c.t - 1.0, 1.35)
      const drop = env(c.t - 2.15, 0.3, 0.1, 0.5)
      const rsh = ra * 0.34 - dip * 0.04 - drop * 0.06, rshF = rf * 0.22
      const lsh = la * 0.32 - dip * 0.03 - drop * 0.06, lshF = lf * 0.2
      add(o, 'rsh', rsh); add(o, 'rshF', rshF)
      add(o, 'lsh', lsh); add(o, 'lshF', lshF)
      // The clasped hands stay put: undo the shrug's carry back (and down in the
      // drop), plus a little clearance while the chest turns under them.
      const busy = Math.max(ra, la, drop)
      add(o, 'rhz', -Math.min(0, rshF) * SHOULDER_ROLL_CARRY + busy * 0.03 + drop * 0.02)
      add(o, 'lhz', -Math.min(0, lshF) * SHOULDER_ROLL_CARRY + busy * 0.03 + drop * 0.02)
      add(o, 'rhy', drop * 0.012); add(o, 'lhy', drop * 0.012)
      // Overlap: the head follows the shoulders a beat late and tips toward the
      // lifted one; the chest turns a little with each; the weight moves off
      // the lifted side (contrapposto).
      const [rh] = shoulderRollArc(c.t - 0.27, 1.3), [lh] = shoulderRollArc(c.t - 1.15, 1.35)
      add(o, 'hdR', rh * 0.11 - lh * 0.1); add(o, 'nkR', rh * 0.04 - lh * 0.04)
      add(o, 'chY', (ra - la) * 0.05); add(o, 'chR', (la - ra) * 0.03); add(o, 'chP', -(ra + la) * 0.025 + drop * 0.02)
      add(o, 'hdP', (rh + lh) * -0.04 + drop * 0.05)
      add(o, 'wt', (ra - la) * 0.18)
    },
    eyes: (c) => 0.3 * env(c.t - 0.3, 0.4, 1.0, 0.4) + 0.25 * env(c.t - 2.2, 0.3, 0.2, 0.5),
  },

  // Hands behind her back and a lean toward the viewer, head tipped, up on her
  // toes for a moment: "what are you working on?". The hips go back as the
  // chest comes forward.
  leanIn: {
    camera: during({ push: 0.07, y: 0.02 }),
    // The wind-up: a small settle back onto her heels, the hands lifting off the
    // skirt (forward and out, so they leave the body before going round it).
    antic: { t: 0.22, pose: {
      ...R({ hx: 0.02, hy: -0.74, hz: 0.36, px: 0.8, py: -0.3, pz: -0.4, fx: 0.15, tw: 0.6, ...HAND.RELAXED, touch: 0 }),
      ...L({ hx: 0.04, hy: -0.76, hz: 0.34, px: 0.8, py: -0.3, pz: -0.4, fx: 0.15, tw: 0.6, ...HAND.RELAXED, touch: 0 }),
      spP: -0.03, chP: -0.02, hpZ: 0.008, hdP: 0.03 } },
    retract: 1.1, face: 'happy',
    // The head leads the lean and the chest follows; the hips trail furthest.
    lag: { head: 0, torso: 0.07, root: 0.1 },
    keys: [
      // In: hands round her sides to behind her back, the chest tips toward the
      // viewer while the hips go back to keep her over her feet, up on her toes.
      { t: 0.8, hold: 0.25, via: LEANIN_VIA, pose: {
        ...BEHIND, spP: 0.21, chP: 0.17, hpZ: -0.05, hpP: 0.1, hdP: -0.21, nkP: -0.07, hdR: 0.15, nkR: 0.04, hdY: 0.05, chR: -0.03,
        lfHeel: 0.12, rfHeel: 0.16 } },
      // The beat: a last curious inch closer and a deeper tilt, then she stays.
      { t: 0.45, hold: 1.05, pose: {
        ...BEHIND, spP: 0.24, chP: 0.19, hpZ: -0.057, hpP: 0.11, hdP: -0.24, nkP: -0.08, hdR: 0.2, nkR: 0.06, hdY: 0.07, chR: -0.035,
        lfHeel: 0.13, rfHeel: 0.17 } },
    ],
    add(c, o) {
      // A small bounce as she arrives, and her head keeps moving in the hold.
      const bob = nods(c.hold * 0.7, 2) * c.w
      add(o, 'hpH', -bob * 0.004); add(o, 'hdR', noise(c.t * 0.8, 41) * 0.02 * c.w)
    },
  },

  // "Hi!": the hand lifts off her skirt, swings out past her side and up
  // beside her face, palm to the viewer, and waggles from the forearm. The
  // wind-up is its own pose: the automatic one (backwards from the first key)
  // pushes a hand resting in front of her down into her skirt.
  hi: {
    camera: during({ push: 0.04 }),
    antic: { t: 0.2, pose: {
      ...R({ hx: 0.02, hy: -0.76, hz: 0.42, px: 0.8, py: -0.35, pz: -0.45, fx: 0.15, tw: 0.4, touch: 0 }),
      rsh: -0.02, chR: -0.015, hdR: 0.025, hdP: 0.02, wt: -0.08 } },
    retract: 0.85, face: 'happy', lag: { head: 0.08, wrist: 0.11, fingers: 0.17 },
    keys: [
      { t: 0.74, hold: 1.2, via: { r: [0.52, -0.34, 0.32] }, pose: {
        ...R({ hx: 0.34, hy: 0.2, hz: 0.3, px: 0.8, py: -0.8, pz: -0.1, fx: -0.35, tw: -1.3, ...HAND.OPEN, sp: 0.6 }),
        hdR: -0.11, nkR: -0.03, chR: 0.03, rsh: 0.03, hdP: -0.02, wt: 0.22, hpR: 0.012 } },
    ],
    add(c, o) {
      // The waggle: the forearm leads and the wrist trails a quarter cycle.
      const k = env(c.hold - 0.08, 0.14, 0.5, 0.45) * c.w
      const ph = c.hold * Math.PI * 2 * 2.6
      add(o, 'rhx', Math.sin(ph) * 0.05 * k); add(o, 'rdv', Math.sin(ph - 1.4) * 0.3 * k)
      add(o, 'hdR', Math.sin(ph - 2.2) * 0.012 * k)
    },
  },

  // The leek. It comes out from behind her back (it appears rather than being
  // picked up, so it appears where the hand is hidden, hanging down between
  // her twin-tails), goes up beside her head and she beats time with it from
  // the elbow, the wrist trailing; then back behind her and away. Only on a
  // model that has the prop.
  leek: {
    camera: (c) => (c.hold > LEEK_HIDE && c.hold < LEEK_DOWN ? LEEK_SHOT : null),
    // The wind-up lifts the hand forward off the skirt first (the automatic
    // one would push it into her skirt, where the keep-out is off).
    antic: { t: 0.2, pose: {
      ...R({ hx: 0.12, hy: -0.74, hz: 0.38, px: 0.8, py: -0.4, pz: -0.3, fx: 0.1, tw: 0.3, touch: 0 }),
      chY: 0.02, hdY: -0.02 } },
    retract: 0.75, handSpeed: 3.6, lag: { head: 0.1, wrist: 0.08, fingers: 0.12 },
    face: (c) => (c.hold > LEEK_UP - 0.25 && c.hold < LEEK_DOWN ? 'happy' : null),
    keys: [
      { t: 0.55, hold: LEEK_HIDE, via: { r: [0.46, -0.72, 0.08] }, pose: {
        ...LEEK_BEHIND, chY: -0.05, hdY: 0.06, wt: -0.1 } },
      // Out round her hip, the leek still hanging, then up: it swings over
      // to stand beside her head as the hand arrives.
      { t: LEEK_UP - LEEK_HIDE, hold: LEEK_DOWN - LEEK_UP, ease: 'out', via: { r: [0.56, -0.5, 0.14] }, pose: {
        ...R({ hx: 0.7, hy: 0.22, hz: 0.28, px: 0.2, py: -0.5, pz: -1, tw: -1.9, dv: -0.35, ...HAND.HOLD }),
        hdR: -0.1, nkR: -0.03, chR: 0.04, chY: 0.05, rsh: 0.03, wt: -0.35, hpR: -0.02 } },
      // Down to her side first (the leek hanging, clear of her leg), then
      // behind: straight from beside her head swings the elbow through itself.
      { t: 0.5, pose: R({ hx: 0.58, hy: -0.52, hz: 0.12, px: 0.5, py: -0.3, pz: -0.6, fx: 0.85, dv: -1.1, tw: 1.3, ...HAND.HOLD }) },
      { t: LEEK_AWAY - LEEK_DOWN - 0.5, hold: 0.12, pose: { ...LEEK_BEHIND, wt: -0.1 } },
    ],
    retractVia: { r: SIDE_VIA.r },
    leek: (c) => smooth(clamp01(c.hold / 0.1)) * (1 - smooth(clamp01((c.hold - LEEK_AWAY) / 0.1))),
    gaze: (c) => (c.hold > LEEK_UP - 0.4 && c.hold < LEEK_UP + 0.5 ? [-0.3, 0.12] : null),
    add(c, o) {
      // The beat: down on the count, the forearm leading and the wrist a
      // quarter cycle behind, her weight bobbing with it.
      const k = env(c.hold - LEEK_UP - 0.1, 0.2, LEEK_DOWN - LEEK_UP - 0.65, 0.3) * c.w
      const ph = (c.hold - LEEK_UP) * Math.PI * 2 * 2
      add(o, 'rhy', Math.sin(ph) * 0.11 * k); add(o, 'rfx', Math.sin(ph - 1.4) * 0.28 * k)
      add(o, 'hpH', -Math.abs(Math.sin(ph / 2)) * 0.006 * k); add(o, 'hdR', Math.sin(ph / 2) * 0.03 * k)
    },
  },

  // ══ While she talks ═══════════════════════════════════════════════════════
  // Each starts from the speaking stance, prepares, lands its stroke on a
  // stressed syllable, holds through the phrase and returns.

  // "So, the thing is…": the hand gathers in (palm toward her, fingers
  // loosely curled, eyes up a moment finding the words), then on the stressed
  // syllable rolls over and opens outward on a small upward arc, palm up, the
  // chest turning with it and the head tipping after. The hold settles and
  // sinks a little as the fingers ease, then she brings it home.
  explain: {
    // The wind-up lifts the hand forward off the body (never down into it).
    antic: { t: 0.16, pose: {
      ...R({ hx: 0.12, hy: -0.6, hz: 0.46, px: 0.7, py: -0.6, pz: -0.4, tw: -0.15, fx: 0.3, ...HAND.RELAXED, touch: 0 }),
      chY: 0.015, hdP: 0.02 } },
    retract: 0.62, lag: { arm: 0.04, head: 0.08, fingers: 0.17 },
    keys: [
      // Gather: in and a touch up, wrist curled, the thought being found.
      { t: 0.3, pose: {
        ...R({ hx: 0.13, hy: -0.48, hz: 0.47, px: 0.7, py: -0.65, pz: -0.35, tw: -0.2, fx: 0.32, ...HAND.RELAXED, sp: 0.15, touch: 0 }),
        hdR: 0.035, hdP: 0.015, chY: 0.02, wt: 0.05 } },
      // The stroke, on the word: out and over, palm up, arcing up a little.
      { t: 0.22, hold: 0.32, ease: 'out', onAccent: true, via: { r: [0.28, -0.4, 0.55] }, pose: {
        ...R({ hx: 0.4, hy: -0.43, hz: 0.53, px: 0.7, py: -0.65, pz: -0.35, tw: -1.25, fx: -0.2, ...PALM_UP, sp: 0.62, touch: 0 }),
        hdR: -0.06, hdY: -0.05, hdP: -0.015, chY: -0.035, chR: 0.015, wt: -0.12 } },
      // Settle: the palm sinks and drifts out, fingers ease, head comes back.
      { t: 0.4, hold: 0.12, pose: {
        ...R({ hx: 0.42, hy: -0.48, hz: 0.5, px: 0.7, py: -0.65, pz: -0.35, tw: -1.15, fx: -0.1, ...PALM_UP, sp: 0.45, md: 0.14, rg: 0.24, lt: 0.32, touch: 0 }),
        hdR: -0.035, hdY: -0.03, chY: -0.025, chR: 0.01, wt: -0.08 } },
    ],
    // Eyes up and aside while the words are found, back to you on the stroke.
    gaze: (c) => (c.hold < -0.08 && c.t > 0.08 ? [0.12, 0.1] : null),
    add(c, o) {
      // A little beat on the stroke: the palm dips and comes back, the wrist after.
      const k = c.hold > 0 ? smooth(clamp01(c.hold / 0.08)) * (1 - smooth(clamp01((c.hold - 0.08) / 0.22))) : 0
      add(o, 'rhy', -0.025 * k * c.w); add(o, 'rfx', 0.08 * k * c.w)
    },
  },

  // "Here you go": both hands lift off her front and gather in, palms turning
  // toward her as if picking something up, then on the stressed syllable they
  // open out and forward on a small rising arc, palms up, the right a little
  // ahead of and above the left and the left arriving a beat later. She leans
  // in after the hands, the head tipping last; the hold sinks and the fingers
  // ease before she brings them home.
  offer: {
    // The wind-up lifts both hands forward off the skirt (never down into it).
    antic: { t: 0.14, pose: {
      ...R({ hx: 0.1, hy: -0.64, hz: 0.38, px: 0.7, py: -0.55, pz: -0.45, tw: -0.2, fx: 0.25, ...HAND.RELAXED, touch: 0 }),
      ...L({ hx: 0.07, hy: -0.7, hz: 0.34, px: 0.7, py: -0.55, pz: -0.45, tw: -0.15, fx: 0.25, ...HAND.RELAXED, touch: 0 }),
      chP: -0.01, hdP: 0.015 } },
    retract: 0.66, lag: { arm: 0.04, head: 0.1, fingers: 0.17 },
    retractVia: { r: [0.24, -0.62, 0.44], l: [0.18, -0.7, 0.4] },
    keys: [
      // Gather: in and up a little, wrists curled, a small draw back before the lean.
      { t: 0.3, pose: {
        ...R({ hx: 0.1, hy: -0.52, hz: 0.45, px: 0.7, py: -0.6, pz: -0.4, tw: -0.45, fx: 0.3, ...HAND.RELAXED, sp: 0.2, touch: 0 }),
        ...L({ hx: 0.06, hy: -0.6, hz: 0.41, px: 0.7, py: -0.6, pz: -0.4, tw: -0.35, fx: 0.3, ...HAND.RELAXED, touch: 0 }),
        chP: -0.012, hdP: 0.02, hdR: -0.015, wt: 0.06 } },
      // The stroke, on the word: out, forward and over, palms up, on a rising arc.
      { t: 0.24, hold: 0.42, ease: 'out', onAccent: true,
        via: { r: [0.22, -0.44, 0.6], l: [0.15, -0.54, 0.53] }, pose: {
        ...R({ hx: 0.31, hy: -0.45, hz: 0.61, px: 0.7, py: -0.6, pz: -0.4, tw: -1.2, fx: -0.16, ...PALM_UP, sp: 0.62, touch: 0 }),
        ...L({ hx: 0.23, hy: -0.55, hz: 0.53, px: 0.7, py: -0.6, pz: -0.4, tw: -1.05, fx: -0.08, ...PALM_UP, sp: 0.42, touch: 0 }),
        chP: 0.04, spP: 0.008, hdP: -0.03, hdR: 0.05, wt: -0.08 } },
      // Settle: the palms sink a touch and drift out, the fingers ease, the lean relaxes.
      { t: 0.36, hold: 0.14, pose: {
        ...R({ hx: 0.33, hy: -0.49, hz: 0.58, px: 0.7, py: -0.6, pz: -0.4, tw: -1.12, fx: -0.08, ...PALM_UP, sp: 0.45, md: 0.14, rg: 0.24, lt: 0.32, touch: 0 }),
        ...L({ hx: 0.25, hy: -0.59, hz: 0.5, px: 0.7, py: -0.6, pz: -0.4, tw: -0.98, fx: -0.02, ...PALM_UP, sp: 0.34, md: 0.15, rg: 0.25, lt: 0.33, touch: 0 }),
        chP: 0.025, hdP: -0.015, hdR: 0.035, wt: -0.05 } },
    ],
    add(c, o) {
      // The left hand trails the right through the stroke and catches up.
      const u = clamp01((c.hold + 0.24) / 0.5)
      const lagL = u > 0 && u < 1 ? Math.sin(Math.PI * u) : 0
      add(o, 'lhz', -0.035 * lagL * c.w); add(o, 'lhy', -0.015 * lagL * c.w); add(o, 'ltw', 0.15 * lagL * c.w)
      // A little beat as the palms land: they dip and come back, the wrists after.
      const k = c.hold > 0 ? smooth(clamp01(c.hold / 0.08)) * (1 - smooth(clamp01((c.hold - 0.08) / 0.24))) : 0
      add(o, 'rhy', -0.022 * k * c.w); add(o, 'rfx', 0.07 * k * c.w)
      add(o, 'lhy', -0.015 * k * c.w); add(o, 'lfx', 0.05 * k * c.w)
    },
  },

  // "First… and second…": the hand comes up off her skirt on a little arc out
  // to the side, closing to a loose fist, and counts on its fingers: the index
  // flicks up on the first stress (the hand taps up and settles), the middle
  // finger joins on the next, a little further out, the head tipping the
  // other way. The fingers run behind the arm, and the hand loosens on the
  // way home.
  count: {
    // The wind-up lifts the hand forward off the skirt (never down into it).
    antic: { t: 0.18, pose: {
      ...R({ ...COUNT_ARM, hx: 0.13, hy: -0.64, hz: 0.36, tw: -0.4, fx: 0.25, ...HAND.RELAXED }), hdP: 0.015 } },
    retract: 0.58, lag: { arm: 0.04, head: 0.08, fingers: 0.16 },
    retractVia: { r: [0.3, -0.5, 0.48] },
    keys: [
      // Up and out on an arc, closing to a fist as it arrives.
      { t: 0.45, via: { r: [0.3, -0.42, 0.5] }, pose: {
        ...R({ ...COUNT_ARM, hx: 0.2, hy: -0.2, hz: 0.48, tw: -0.9, fx: 0.18, ...HAND.FIST, th: 0.5 }),
        hdR: -0.03, chY: 0.015, wt: -0.06 } },
      // One: the index flicks up and the hand taps up…
      { t: 0.14, hold: 0.05, ease: 'out', onAccent: true, pose: {
        ...R({ ...COUNT_ARM, hx: 0.22, hy: -0.13, hz: 0.52, tw: -0.9, fx: -0.02, ...HAND.POINT, th: 0.6 }),
        hdR: -0.06, hdP: 0.035, chY: 0.02, wt: -0.08 } },
      // …and settles, the wrist easing after.
      { t: 0.24, hold: 0.25, pose: {
        ...R({ ...COUNT_ARM, hx: 0.22, hy: -0.17, hz: 0.52, tw: -0.9, fx: 0.06, ...HAND.POINT, th: 0.6 }),
        hdR: -0.045, hdP: 0.02, chY: 0.018, wt: -0.08 } },
      // Two: the middle finger joins, a little further out, the head tips the other way…
      { t: 0.14, hold: 0.05, ease: 'out', onAccent: true, pose: {
        ...R({ ...COUNT_ARM, hx: 0.26, hy: -0.11, hz: 0.54, tw: -0.95, fx: -0.02, ...HAND.PEACE, th: 0.7, vee: 0.4 }),
        hdR: 0.05, hdP: 0.035, chY: -0.005, wt: -0.1 } },
      // …and settles into the hold.
      { t: 0.26, hold: 0.28, pose: {
        ...R({ ...COUNT_ARM, hx: 0.26, hy: -0.15, hz: 0.54, tw: -0.95, fx: 0.06, ...HAND.PEACE, th: 0.7, vee: 0.36 }),
        hdR: 0.035, hdP: 0.02, chY: 0, wt: -0.08 } },
      // Done: the fingers let go and the hand starts to sink before it goes home.
      { t: 0.16, pose: {
        ...R({ ...COUNT_ARM, hx: 0.25, hy: -0.24, hz: 0.52, tw: -0.7, fx: 0.2, ...HAND.RELAXED }),
        hdR: 0.015, hdP: 0.01, wt: -0.04 } },
    ],
    // A glance at the fingers on the first count, back to you for the second.
    gaze: (c) => (c.hold > 0.05 && c.hold < 0.5 ? [-0.2, -0.12] : null),
  },

  // "Who knows?": shoulders up, both palms turn up and out, head tipped. The
  // hands are at different heights and the shoulders are not level.
  shrug: {
    // The wind-up is in the body only: a small sink of the shoulders and chest
    // (a breath in). The hands stay where the stance has them, so they are not
    // pushed back into the skirt while the stroke waits for the word.
    antic: { t: 0.16, pose: { rsh: -0.05, lsh: -0.04, chP: 0.025, hdP: 0.035, spP: 0.01 } },
    retract: 0.65,
    keys: [
      // The stroke: shoulders pop, the right hand flicks out and up first, the
      // left only most of the way (it is a beat late), weight onto her left.
      { t: 0.44, hold: 0.06, onAccent: true,
        via: { r: [0.3, -0.58, 0.44], l: [0.22, -0.72, 0.4] },
        pose: {
          ...R({ hx: 0.45, hy: -0.44, hz: 0.37, px: 0.5, py: -0.8, pz: -0.3, tw: -1.3, fx: -0.32, ...PALM_UP, sh: 0.27 }),
          ...L({ hx: 0.24, hy: -0.7, hz: 0.33, px: 0.5, py: -0.8, pz: -0.3, tw: -0.9, fx: -0.1, ...PALM_UP, sp: 0.3, sh: 0.17 }),
          hdR: 0.15, nkR: 0.05, hdP: -0.01, chP: -0.025, chR: -0.025, wt: 0.25, hpR: 0.015 } },
      // The settle: the left hand arrives and opens, the shoulders sink back a
      // little, the head tips further. A moving hold, then home.
      { t: 0.26, hold: 0.46, pose: {
          ...R({ hx: 0.44, hy: -0.47, hz: 0.36, px: 0.5, py: -0.8, pz: -0.3, tw: -1.3, fx: -0.28, ...PALM_UP, sp: 0.6, sh: 0.2 }),
          ...L({ hx: 0.3, hy: -0.66, hz: 0.34, px: 0.5, py: -0.8, pz: -0.3, tw: -1.1, fx: -0.15, ...PALM_UP, sp: 0.45, sh: 0.12 }),
          hdR: 0.18, nkR: 0.06, hdP: 0.02, chP: -0.015, chR: -0.02, wt: 0.2, hpR: 0.012 } },
    ],
    gaze: (c) => (c.hold > -0.25 && c.hold < 0.45 ? [0.12, 0.1] : null),
    eyes: (c) => (c.hold > 0.1 && c.hold < 0.75 ? 0.18 : 0),
  },

  // "Oh, I know!": a finger goes up beside her head (not in front of it), her
  // head lifts, and the point jabs up a little on the stress. The wind-up is a
  // "hmm" beat: the hand lifts off the skirt toward the viewer (never back into
  // her), shoulder and head dip; then the hand swings out and up round her side
  // with the weight going onto her left leg, and the eyes flick up to the finger.
  idea: {
    camera: during({ push: 0.05, y: 0.025 }),
    antic: { t: 0.16, pose: {
      ...R({ hx: -0.04, hy: -0.84, hz: 0.42, px: 0.85, py: -0.4, pz: -0.4, tw: 0.3 }),
      hdP: 0.04, chP: 0.02, rsh: -0.03, wt: 0.1 } },
    retract: 0.7, face: 'happy', lag: { head: 0.07 },
    keys: [
      { t: 0.55, via: { r: [0.42, -0.3, 0.46] }, pose: {
        ...R({ hx: 0.3, hy: 0.14, hz: 0.34, px: 0.9, py: -0.8, pz: -0.1, tw: -0.6, fx: 0.1, ...HAND.POINT }),
        hdP: -0.02, hdR: -0.04, wt: 0.35, hpR: -0.015, chR: 0.02 } },
      { t: 0.16, hold: 0.8, ease: 'out', onAccent: true, pose: {
        ...R({ hx: 0.33, hy: 0.27, hz: 0.36, px: 0.9, py: -0.8, pz: -0.1, tw: -0.6, fx: -0.05, ...HAND.POINT }),
        hdP: -0.07, hdR: -0.07, chP: -0.02, rsh: 0.03, wt: 0.4 } },
    ],
    gaze: (c) => (c.hold > -0.1 && c.hold < 0.35 ? [-0.12, 0.18] : null),
  },

  // "I think…", "for me…": the hand comes up off her skirt, out in front of
  // her, and in flat against her upper chest, palm on, fingers toward her
  // other shoulder. Her head tips in toward it; a small press on the stress.
  // The wind-up is its own pose (lifted forward, off the body): the automatic
  // one pushes a hand resting on her skirt down into it.
  me: {
    antic: { t: 0.18, pose: {
      ...R({ hx: 0.12, hy: -0.68, hz: 0.42, px: 0.7, py: -0.6, pz: -0.4, fx: 0.15, tw: 0.4, touch: 0 }),
      chP: -0.01, hdP: -0.01, wt: -0.05 } },
    retract: 0.65, lag: { head: 0.07, wrist: 0.08, fingers: 0.14 },
    retractVia: { r: [0.14, -0.48, 0.46] },
    keys: [
      { t: 0.5, hold: 0.85, via: { r: [0.1, -0.42, 0.45] }, pose: {
        ...R({ hx: -0.06, hy: -0.2, hz: 0.24, px: 0.7, py: -1, pz: -0.15, tw: 0.0, fx: 0.1, th: 0.12, ix: 0.06, md: 0.1, rg: 0.15, lt: 0.22, sp: 0.25, vee: 0, touch: 1 }),
        hdR: -0.07, hdP: 0.04, chP: 0.015, chY: -0.02, wt: 0.12 } },
    ],
    add(c, o) {
      // A press as the hand lands, and again on the stress.
      const land = c.hold > 0 ? Math.sin(Math.PI * smooth(c.hold / 0.35)) : 0
      const p = Math.max(land * 0.6, clamp01(c.accent * 4)) * c.w
      add(o, 'rhz', -p * 0.012); add(o, 'hdP', p * 0.02); add(o, 'chP', p * 0.006)
    },
  },

  // "…like this one": an open palm presents something beside her. The hand
  // lifts off her skirt first (its own wind-up: the automatic one pushes it
  // into the skirt), gathers in front of her waist with the palm turning up,
  // then sweeps out and forward on an arc to her side. The chest and head
  // turn a little toward it, her weight goes onto that foot, her eyes go
  // there, the fingers open last and the palm gives a little lift on the hold.
  present: {
    camera: during({ push: -0.03, x: -0.03 }),
    antic: { t: 0.16, pose: {
      ...R({ hx: 0.06, hy: -0.72, hz: 0.42, px: 0.6, py: -0.6, pz: -0.4, fx: 0.15, tw: 0.2, ...HAND.RELAXED, touch: 0 }),
      chY: 0.015, hdY: 0.02, wt: 0.05 } },
    retract: 0.85, lag: { head: 0.07, torso: 0.1, fingers: 0.15 },
    retractVia: { r: [0.5, -0.62, 0.32] },
    keys: [
      { t: 0.32, pose: {
        ...R({ hx: 0.24, hy: -0.5, hz: 0.44, px: 0.5, py: -0.8, pz: -0.3, tw: -0.7, fx: 0.15, ...HAND.RELAXED, touch: 0 }),
        hdY: -0.04, chY: -0.015, wt: -0.04 } },
      { t: 0.34, hold: 0.85, ease: 'out', onAccent: true, via: { r: [0.52, -0.42, 0.42] }, pose: {
        ...R({ hx: 0.74, hy: -0.3, hz: 0.32, px: 0.3, py: -0.9, pz: -0.3, tw: -1.3, fx: -0.25, ...PALM_UP, sp: 0.7 }),
        hdY: -0.16, nkY: -0.05, chY: -0.06, hdR: 0.05, chR: 0.025, wt: -0.16, hpR: -0.006 } },
    ],
    gaze: (c) => (c.hold > -0.2 && c.hold < 0.6 ? [-0.4, -0.08] : null),
    add(c, o) {
      // On the hold the palm gives a small lift and the fingers ease open a
      // touch more, then settle: the presentation is alive, not frozen.
      if (c.hold <= 0) return
      const k = smooth(c.hold / 0.25) * (1 - smooth((c.hold - 0.3) / 0.5)) * c.w
      add(o, 'rhy', 0.025 * k); add(o, 'rfx', -0.08 * k); add(o, 'rsp', 0.06 * k)
      add(o, 'hdP', -0.015 * clamp01(k))
    },
  },

  // A curious tip of the head on a word. The eyes go first, the head follows
  // past the tilt and settles back a little, the near shoulder rises to meet
  // it a beat later, and it all eases home.
  tilt: {
    antic: 0.1, retract: 0.6, lag: { head: 0.06, torso: 0.02 },
    keys: [
      { t: 0.26, ease: 'out', onAccent: true, pose: { hdR: 0.24, nkR: 0.07, hdP: -0.025, hdY: -0.07, nkY: -0.02, chR: 0.02 } },
      { t: 0.22, hold: 0.5, pose: { hdR: 0.19, nkR: 0.06, hdP: -0.015, hdY: -0.05, nkY: -0.015, chR: 0.015 } },
    ],
    // A quick look up and toward the tilt, then back on the listener.
    gaze: (c) => (c.hold > -0.4 && c.hold < 0.35 ? [0.12, 0.07] : null),
    add(c, o) {
      // The shoulder answers the head, starting a little after it.
      const s = env(c.hold + 0.1, 0.3, 0.55, 0.45)
      add(o, 'lsh', s * 0.05); add(o, 'lhy', -s * 0.05 * 0.15)
      add(o, 'chR', s * 0.01)
    },
  },

  // "Yes, exactly": the chin lifts on a breath, then nods that die away
  // (100 / 60 / 35%), the first two dropping on stressed syllables. Each drop
  // is quick and the lift slower; the head leads, the chest and shoulders give
  // a beat behind and much less, a slight tilt comes and goes, and she blinks
  // into the first stroke.
  talkNod: {
    retract: 0.4, lag: { head: 0.02, torso: 0.07 },
    keys: [
      { t: 0.16, pose: { hdP: -0.04, nkP: -0.015, chP: -0.006, hdR: 0.015 } },
      { t: 0.1, hold: 0.06, ease: 'out', onAccent: true, pose: { hdP: 0.145, nkP: 0.05, chP: 0.018, spP: 0.006, hdR: 0.04, nkR: 0.012, hdY: -0.02 } },
      { t: 0.17, pose: { hdP: 0, nkP: 0.005, chP: 0.01, spP: 0.003, hdR: 0.035, nkR: 0.01, hdY: -0.015 } },
      { t: 0.09, hold: 0.05, ease: 'out', onAccent: true, pose: { hdP: 0.088, nkP: 0.03, chP: 0.012, spP: 0.004, hdR: 0.025, nkR: 0.008, hdY: -0.01 } },
      { t: 0.15, pose: { hdP: 0.012, nkP: 0.005, chP: 0.006, hdR: 0.02, nkR: 0.005 } },
      { t: 0.1, hold: 0.22, ease: 'out', pose: { hdP: 0.045, nkP: 0.016, chP: 0.005, hdR: 0.012, nkR: 0.004 } },
    ],
    add(c, o) {
      // The shoulders give a little under each of the first two strokes, her left more.
      const s = 0.014 * talkNodBump(c.t, 0.22, 0.5) + 0.008 * talkNodBump(c.t, 0.55, 0.78)
      add(o, 'lsh', -s); add(o, 'rsh', -s * 0.7)
    },
    gaze: (c) => (c.t > 0.1 && c.t < 0.42 ? [0.02, -0.05] : null),
    eyes: (c) => 0.85 * talkNodBump(c.t, 0.14, 0.36),
  },

  // "This. Is. Important.": the hand cocks up beside her chest, wrist bent
  // back, then the edge of it comes down hard on the stress (accelerating
  // into the hit), stops dead and bounces a little; it cocks again, smaller,
  // and lands a second, smaller beat a little further out. The head dips on
  // each hit just behind the hand; the chest and weight lean into the first.
  chop: {
    // The wind-up lifts the hand forward off the body (never down into it).
    antic: { t: 0.14, pose: {
      ...R({ hx: 0.14, hy: -0.5, hz: 0.42, px: 0.8, py: -0.7, pz: -0.2, fx: 0, ...CHOP_HAND, touch: 0 }), hdP: 0.01 } },
    retract: 0.6, handSpeed: 5, lag: { head: 0.06, torso: 0.03 },
    keys: [
      // Cock: up to chest height, out in front, wrist bent back.
      { t: 0.36, via: { r: [0.24, -0.33, 0.5] }, pose: {
        ...R({ hx: 0.19, hy: -0.13, hz: 0.5, px: 0.35, py: -0.9, pz: -0.25, fx: -0.1, dv: 0.16, ...CHOP_HAND, touch: 0 }),
        hdP: -0.045, chP: -0.015, wt: -0.08 } },
      // Hit one, on the word.
      { t: CHOP_DOWN1, hold: CHOP_HOLD1, ease: 'in', onAccent: true, pose: {
        ...R({ hx: 0.15, hy: -0.44, hz: 0.56, px: 0.35, py: -0.9, pz: -0.25, fx: 0.05, dv: -0.25, ...CHOP_HAND, touch: 0 }),
        hdP: 0.075, chP: 0.022, wt: -0.14 } },
      // Cock again, smaller.
      { t: CHOP_RECOCK, pose: {
        ...R({ hx: 0.22, hy: -0.22, hz: 0.52, px: 0.35, py: -0.9, pz: -0.25, fx: -0.1, dv: 0.22, ...CHOP_HAND, touch: 0 }),
        hdP: -0.01, chP: 0, wt: -0.1 } },
      // Hit two, on the next stress, a little further out; then a hold.
      { t: CHOP_DOWN2, hold: 0.42, ease: 'in', onAccent: true, pose: {
        ...R({ hx: 0.25, hy: -0.44, hz: 0.55, px: 0.35, py: -0.9, pz: -0.25, fx: 0.05, dv: -0.2, ...CHOP_HAND, touch: 0 }),
        hdP: 0.05, chP: 0.012, wt: -0.12 } },
    ],
    add(c, o) {
      const k = chopRebound(c.hold - CHOP_HIT1) + 0.7 * chopRebound(c.hold - CHOP_HIT2)
      add(o, 'rhy', 0.16 * k * c.w); add(o, 'rdv', 0.2 * k * c.w)
    },
  },
}

/** One-handed (or one-sided) gestures, each written for one hand. Asked for
 *  by name with an L on the end (`yawnL`), any gesture plays mirrored: see
 *  gestureNamed() in index.ts. */
const HANDED = ['glance', 'hairFlick', 'headset', 'yawn', 'hi', 'explain', 'count', 'idea', 'me', 'present', 'tilt', 'chop', 'leek', 'phone']

// ── Choosing ─────────────────────────────────────────────────────────────────

/** Flourishes she picks from on her own while idle in work mode, with relative weights. */
export const IDLE_ACTIONS: [string, number][] = [
  ['lookAround', 3], ['glance', 3], ['hairFlick', 2.5], ['headset', 2], ['smoothSkirt', 2], ['hum', 2],
  ['rockHeels', 2], ['shoulderRoll', 1.5], ['leanIn', 1.5], ['stretch', 1.2], ['yawn', 0.8], ['hi', 0.5],
]
/** Off duty: fewer, slower, sleepier. */
export const REST_ACTIONS: [string, number][] = [
  ['lookAround', 3], ['yawn', 2.5], ['shoulderRoll', 2], ['stretch', 2], ['glance', 2], ['hum', 1.5], ['rockHeels', 1], ['hairFlick', 1],
]
/** The gestures of someone talking. */
export const TALK_ACTIONS: [string, number][] = [
  ['explain', 3], ['offer', 2], ['present', 1.6], ['chop', 1.5], ['me', 1.3], ['shrug', 1.2], ['count', 1.2], ['idea', 1], ['tilt', 1.6], ['talkNod', 1.6],
]

const LEEK_ACTION: [string, number] = ['leek', 1.2]
/** The longer pieces (acts.ts), each rare: about one in fifteen of what she
 *  does unasked is one of them. Off duty she plays and dances more and takes
 *  fewer calls. */
const ACT_ACTIONS: [string, number][] = [['phone', 0.45], ['game', 0.4], ['camera', 0.4], ['dance', 0.3]]
const REST_ACT_ACTIONS: [string, number][] = [['game', 0.7], ['dance', 0.5], ['camera', 0.4], ['phone', 0.25]]

/** Picks what she does next: by weight, never the same thing twice running
 *  (nor one of the last two while idle), and a one-handed gesture uses the
 *  hand the last one did not. One per avatar. */
export class Repertoire {
  private recent: string[] = []
  private hand: 'L' | '' = Math.random() < 0.5 ? 'L' : ''
  /** The model has the leek prop, so she may take it out now and then. */
  leek = false
  /** She may start one of the longer acts on her own (a call, a game, a dance, the camera). */
  acts = true

  idle(rest: boolean): string {
    const list = rest ? REST_ACTIONS : IDLE_ACTIONS
    const acts = !this.acts ? [] : rest ? REST_ACT_ACTIONS : ACT_ACTIONS
    return this.pick([...list, ...(this.leek ? [LEEK_ACTION] : []), ...acts], 2)
  }
  talk(): string { return this.pick(TALK_ACTIONS, 1) }

  private pick(list: [string, number][], avoid: number): string {
    const not = this.recent.slice(-avoid)
    const pool = list.filter(([n]) => !not.includes(n))
    let r = Math.random() * pool.reduce((s, [, w]) => s + w, 0)
    let name = pool[0]![0]
    for (const [n, w] of pool) { if ((r -= w) <= 0) { name = n; break } }
    this.recent.push(name)
    if (this.recent.length > 4) this.recent.shift()
    if (!HANDED.includes(name)) return name
    this.hand = this.hand === 'L' ? '' : 'L'
    return name + this.hand
  }
}
