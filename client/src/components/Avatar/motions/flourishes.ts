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

/** Hands behind her back, one over the other. */
const BEHIND: Pose = {
  ...R({ hx: -0.09, hy: -0.82, hz: -0.27, px: 0.6, py: -0.3, pz: 0.3, fx: 0.15, tw: 0.4, ...HAND.RELAXED, touch: 1 }),
  ...L({ hx: -0.03, hy: -0.86, hz: -0.25, px: 0.5, py: -0.3, pz: 0.3, fx: 0.15, tw: 0.4, ...HAND.RELAXED, touch: 1 }),
}
const SIDE_VIA: Via = { l: [0.42, -0.72, 0.0], r: [0.42, -0.72, 0.0] }
/** Palm up and open, fingers easy: the hand of someone explaining. */
const PALM_UP = { th: 0.05, ix: 0.04, md: 0.1, rg: 0.18, lt: 0.26, sp: 0.55, vee: 0 }

const HUM: [Vowel, number] = ['ou', 0], YAWN: [Vowel, number] = ['aa', 0]

/** The leek flourish's clock, seconds after the hand is behind her back: how
 *  long it stays there, when the leek is up, when it starts down, when it is
 *  hidden again. */
const LEEK_HIDE = 0.18, LEEK_UP = 0.75, LEEK_DOWN = 2.85, LEEK_AWAY = 3.7
/** The leek's shot: back a little and round to its side, so it stays in frame. */
const LEEK_SHOT: Shot = { push: -0.05, orbit: -0.1, x: -0.025, y: 0.02 }

export const FLOURISHES: Record<string, Gesture> = {
  // ══ Idle ══════════════════════════════════════════════════════════════════

  // A look to one side, then the other, as if checking the room. The eyes go
  // first (set at once), the head two frames later, the chest after that.
  lookAround: {
    retract: 0.8, lag: { head: 0.07, torso: 0.16 },
    keys: [
      { t: 0.6, hold: 0.95, pose: { hdY: 0.36, nkY: 0.12, chY: 0.06, hdR: 0.03, hdP: -0.02 } },
      { t: 0.7, hold: 0.8, pose: { hdY: -0.3, nkY: -0.1, chY: -0.05, hdR: -0.04, hdP: 0.02 } },
    ],
    gaze: (c) => (c.t < 1.5 ? [0.5, 0.04] : c.t < 2.95 ? [-0.45, -0.02] : null),
  },

  // Something off-screen catches her eye: eyes dart there, the head follows a
  // little, a beat, and back (eyes first again). Up and to one side.
  glance: {
    retract: 0.55, lag: { head: 0.08 },
    keys: [{ t: 0.28, hold: 1.0, pose: { hdY: -0.2, nkY: -0.07, hdP: -0.06, hdR: 0.04 } }],
    gaze: (c) => (c.t < 1.18 ? [-0.42, 0.14] : null),
  },

  // She runs a hand down a twin-tail and flicks it off her shoulder. The hand
  // is at the hair beside her collar, never across her face; her head tips
  // toward it and her eyes follow the hand, then come back.
  hairFlick: {
    antic: 0.14, retract: 0.85, face: 'calm',
    keys: [
      { t: 0.75, hold: 0.15, via: { r: [0.5, -0.4, 0.22] }, pose: {
        ...R({ hx: 0.4, hy: 0.0, hz: 0.03, px: 1, py: -0.8, pz: -0.25, fx: 0.4, tw: -0.3, th: 0.3, ix: 0.25, md: 0.3, rg: 0.38, lt: 0.45, sp: 0.3 }),
        hdR: -0.09, nkR: -0.03, hdY: -0.1, chR: 0.02 } },
      { t: 0.55, hold: 0.1, pose: {
        ...R({ hx: 0.46, hy: -0.3, hz: 0.02, px: 1, py: -0.8, pz: -0.25, fx: 0.55, tw: -0.3, th: 0.4, ix: 0.45, md: 0.5, rg: 0.55, lt: 0.6, sp: 0.1 }),
        hdR: -0.11, nkR: -0.03, hdY: -0.12, chR: 0.02 } },
      { t: 0.2, hold: 0.35, ease: 'out', pose: {
        ...R({ hx: 0.74, hy: -0.34, hz: -0.06, px: 0.6, py: -0.8, pz: -0.4, fx: -0.3, tw: -0.6, ...HAND.OPEN, sp: 0.7 }),
        hdR: 0.04, hdY: 0.03, chR: -0.01 } },
    ],
    gaze: (c) => (c.t > 0.3 && c.t < 1.7 ? [-0.3, -0.16] : null),
  },

  // A proper stretch: arms out and up over her head, fingers laced, up on her
  // toes, leaning a little to one side, eyes shut for the best of it; then the
  // arms come down outward and she settles.
  stretch: {
    camera: during({ push: -0.05, y: 0.03 }),
    antic: 0.22, retract: 0.75, face: 'calm',
    keys: [
      { t: 1.05, hold: 1.1, via: { l: [0.78, 0.1, 0.22], r: [0.8, 0.05, 0.2] }, pose: {
        ...R({ hx: -0.2, hy: 0.9, hz: 0.04, px: 1, py: 0.1, pz: -0.25, fx: -0.55, tw: 1.1, ...HAND.OPEN, sp: 0.3 }),
        ...L({ hx: -0.13, hy: 0.93, hz: 0.02, px: 1, py: 0, pz: -0.2, fx: -0.45, tw: 1.2, ...HAND.OPEN, sp: 0.4 }),
        spP: -0.05, chP: -0.07, spR: 0.08, chR: 0.06, hdP: -0.1, hdR: 0.05, lfHeel: 0.26, rfHeel: 0.2 } },
      { t: 0.7, pose: {
        ...R({ hx: 0.78, hy: -0.15, hz: 0.1, px: 0.3, py: -0.6, pz: -0.7, fx: 0, tw: 0.2, ...HAND.RELAXED }),
        ...L({ hx: 0.72, hy: -0.28, hz: 0.12, px: 0.3, py: -0.6, pz: -0.7, fx: 0, tw: 0.2, ...HAND.RELAXED }),
        spP: 0.01, chP: 0.02, spR: 0, chR: 0, hdP: 0.03, hdR: -0.02, lfHeel: 0, rfHeel: 0 } },
    ],
    eyes: (c) => env(c.hold - 0.05, 0.25, 0.75, 0.3),
    add(c, o) {
      // The stretch itself: she reaches a little further, twice, and trembles a hair.
      const reach = env(c.hold, 0.3, 0.5, 0.3) * (0.6 + 0.4 * Math.sin(c.hold * 5))
      add(o, 'lhy', reach * 0.025); add(o, 'rhy', reach * 0.02); add(o, 'chP', -reach * 0.015)
    },
  },

  // Rocking: up on her toes, back onto her heels, up again a little less, with
  // her hands behind her. The hips counter each way so she stays balanced.
  rockHeels: {
    retract: 1.0,
    keys: [{ t: 0.7, hold: 2.3, via: SIDE_VIA, pose: { ...BEHIND, chP: -0.03 } }],
    add(c, o) {
      const up1 = env(c.t - 0.45, 0.32, 0.22, 0.3), back = env(c.t - 1.3, 0.3, 0.3, 0.35), up2 = env(c.t - 2.25, 0.28, 0.15, 0.4) * 0.6
      const up = up1 + up2
      add(o, 'lfHeel', up * 0.3); add(o, 'rfHeel', up * 0.27)
      add(o, 'hpZ', up * 0.008 - back * 0.02)
      add(o, 'lfP', -back * 0.2); add(o, 'rfP', -back * 0.24)
      add(o, 'spP', back * 0.06 - up * 0.02); add(o, 'hdP', -back * 0.05 + up * 0.03)
      add(o, 'hdR', (up1 - up2) * 0.05)
    },
  },

  // Adjusting her headset: left hand up to the earpiece, head tipped into it,
  // eyes off to the side as if listening to something, two small presses.
  headset: {
    antic: 0.12, retract: 1.0, lag: { head: 0.1 },
    keys: [
      { t: 0.8, hold: 1.25, via: { l: [0.45, -0.25, 0.3] }, pose: {
        ...L({ hx: 0.12, hy: 0.27, hz: 0.1, px: 1, py: -0.6, pz: 0.2, fx: 0.25, tw: -0.9, th: 0.2, ix: 0.2, md: 0.3, rg: 0.5, lt: 0.6, sp: 0.2 }),
        hdR: 0.08, nkR: 0.03, hdY: -0.06, hdP: 0.03, chR: -0.015 } },
    ],
    gaze: (c) => (c.t > 0.35 && c.hold < 1.0 ? [-0.28, -0.1] : null),
    add(c, o) {
      // Press, press: the second smaller.
      const p = nods((c.hold - 0.25) * 0.55, 2) * c.w
      add(o, 'lhx', -p * 0.025); add(o, 'lfx', p * 0.2); add(o, 'hdR', p * 0.02)
    },
  },

  // Smoothing her skirt: a look down, both hands brush down the front of it
  // (the right leading, the left a little behind and lower), a small pat, and
  // back up to the viewer.
  smoothSkirt: {
    retract: 0.8, face: 'calm', lag: { head: 0.06 },
    keys: [
      { t: 0.55, hold: 0.1, pose: {
        ...R({ hx: 0.0, hy: -0.76, hz: 0.33, px: 0.6, py: -0.2, pz: -0.8, fx: 0.1, tw: 0.3, ...HAND.OPEN, sp: 0.2, touch: 1 }),
        ...L({ hx: 0.04, hy: -0.8, hz: 0.3, px: 0.6, py: -0.2, pz: -0.8, fx: 0.15, tw: 0.3, ...HAND.OPEN, sp: 0.3, touch: 1 }),
        hdP: 0.22, nkP: 0.09, chP: 0.07, spP: 0.06, hpZ: -0.008 } },
      { t: 0.5, hold: 0.2, pose: {
        ...R({ hx: 0.05, hy: -0.9, hz: 0.36, px: 0.5, py: -0.2, pz: -0.9, fx: 0.3, tw: 0.3, ...HAND.OPEN, sp: 0.3, touch: 1 }),
        ...L({ hx: 0.08, hy: -0.88, hz: 0.33, px: 0.5, py: -0.2, pz: -0.9, fx: 0.3, tw: 0.3, ...HAND.OPEN, sp: 0.2, touch: 1 }),
        hdP: 0.26, nkP: 0.1, chP: 0.14, spP: 0.11, hpZ: -0.02, hdR: -0.04 } },
      { t: 0.4, hold: 0.3, pose: {
        ...R({ hx: 0.24, hy: -0.86, hz: 0.16, px: 0.6, py: -0.2, pz: -0.8, fx: 0.1, tw: 0.1, ...HAND.RELAXED, touch: 1 }),
        ...L({ hx: 0.26, hy: -0.9, hz: 0.12, px: 0.6, py: -0.2, pz: -0.8, fx: 0.1, tw: 0.1, ...HAND.RELAXED, touch: 1 }),
        hdP: -0.02, nkP: 0, chP: -0.01, spP: 0, hpZ: 0, hdR: 0.07 } },
    ],
    gaze: (c) => (c.t > 0.1 && c.t < 1.5 ? [-0.05, -0.5] : null),
  },

  // Humming to herself: a tune only she can hear. Her weight bounces from foot
  // to foot on the beat, her head tips with it, the fingers of one hand tap.
  // Beats differ in size and the whole thing swells and dies away.
  hum: {
    keys: [], seconds: 5.2, retract: 0.9, face: 'calm',
    add(c, o) {
      const BEAT = 0.62
      const b = c.t / BEAT, i = Math.floor(b), u = b - i
      const swell = env(c.t, 0.9, c.dur - 2.2, 1.3) * (0.75 + 0.25 * noise(i * 0.7, 31))
      const dir = i % 2 ? -1 : 1
      // Each beat: across quickly, then hang there.
      const across = dir * (smooth(u / 0.45) * 2 - 1)
      const dip = Math.sin(Math.PI * clamp01(u / 0.5)) ** 2
      add(o, 'wt', across * 0.22 * swell); add(o, 'hpR', -across * 0.035 * swell)
      add(o, 'hpH', -dip * 0.006 * swell)
      add(o, 'spR', across * 0.03 * swell)
      add(o, 'hdR', across * 0.075 * swell); add(o, 'hdP', dip * 0.035 * swell)
      add(o, 'lsh', Math.max(0, across) * 0.05 * swell); add(o, 'rsh', Math.max(0, -across) * 0.05 * swell)
      const tap = Math.sin(Math.PI * clamp01(u / 0.3)) * swell
      add(o, 'rix', -tap * 0.2); add(o, 'rmd', tap * 0.15); add(o, 'rfx', -tap * 0.12)
    },
    eyes: (c) => 0.25 * env(c.t - 1.2, 0.6, 1.6, 0.6),
    gaze: (c) => (c.t > 1.0 && c.t < 3.6 ? [0.22, 0.12] : null),
    // Lips just parted on the tune, a little more on each beat.
    mouth: (c) => { HUM[1] = env(c.t - 0.5, 0.5, c.dur - 2.2, 0.8) * (0.16 + 0.1 * Math.sin(Math.PI * clamp01(((c.t / 0.62) % 1) / 0.5))); return HUM },
  },

  // A small yawn behind her hand: the hand comes up to her mouth, her head
  // tips back, shoulders rise, eyes close; then everything lets go at once.
  yawn: {
    camera: during({ push: 0.05, y: 0.03 }),
    antic: 0.15, retract: 1.1, faceMayCloseEyes: true,
    keys: [
      { t: 0.75, hold: 1.25, via: { l: [0.3, -0.3, 0.42] }, pose: {
        ...L({ hx: -0.12, hy: 0.17, hz: 0.31, px: 1, py: -0.3, pz: 0.1, fx: 0.3, tw: 0.2, th: 0.15, ix: 0.12, md: 0.16, rg: 0.22, lt: 0.3, sp: 0.1 }),
        hdP: -0.09, nkP: -0.03, hdR: 0.05, chP: -0.04, lsh: 0.1, rsh: 0.09 } },
    ],
    eyes: (c) => env(c.hold - 0.05, 0.3, 0.75, 0.25),
    mouth: (c) => { YAWN[1] = 0.8 * env(c.hold - 0.02, 0.35, 0.65, 0.3); return YAWN },
    add(c, o) {
      // The breath in: the chest fills through the hold and drops at the end.
      const fill = env(c.hold, 0.9, 0.2, 0.25)
      add(o, 'chP', -fill * 0.03); add(o, 'lsh', fill * 0.04); add(o, 'rsh', fill * 0.05); add(o, 'hdP', -fill * 0.03)
    },
  },

  // Rolling her shoulders loose: one up and back, then the other, the head
  // tipping away from each, and a little drop at the end.
  shoulderRoll: {
    keys: [], seconds: 3.0, retract: 0.6,
    add(c, o) {
      const a = env(c.t - 0.1, 0.4, 0.3, 0.5), b = env(c.t - 0.95, 0.4, 0.3, 0.55), drop = env(c.t - 2.0, 0.2, 0.1, 0.5)
      // One shoulder up, back and down, then the other (the rig carries the
      // hanging arm with it) and the head tips toward the lifted shoulder. Then both settle a touch lower: looser.
      add(o, 'rsh', a * 0.34 - drop * 0.06); add(o, 'rshF', -smooth(a) * 0.2)
      add(o, 'lsh', b * 0.32 - drop * 0.06); add(o, 'lshF', -smooth(b) * 0.18)
      add(o, 'hdR', a * 0.11 - b * 0.1); add(o, 'nkR', a * 0.04 - b * 0.04)
      add(o, 'chY', (a - b) * 0.06); add(o, 'chR', (b - a) * 0.03); add(o, 'chP', -(a + b) * 0.03 + drop * 0.03)
      add(o, 'hdP', (a + b) * -0.04 + drop * 0.05)
    },
    eyes: (c) => 0.3 * env(c.t - 0.3, 0.4, 1.0, 0.4),
  },

  // Hands behind her back and a lean toward the viewer, head tipped, up on her
  // toes for a moment: "what are you working on?". The hips go back as the
  // chest comes forward.
  leanIn: {
    camera: during({ push: 0.07, y: 0.02 }),
    antic: 0.15, retract: 1.0, face: 'happy',
    keys: [
      { t: 0.75, hold: 1.5, via: SIDE_VIA, pose: {
        ...BEHIND, spP: 0.16, chP: 0.13, hpZ: -0.03, hpP: 0.07, hdP: -0.2, nkP: -0.07, hdR: 0.17, nkR: 0.05, hdY: 0.05, chR: -0.03,
        lfHeel: 0.12, rfHeel: 0.16 } },
    ],
    add(c, o) {
      // A small bounce as she arrives, and her head keeps moving in the hold.
      const bob = nods(c.hold * 0.7, 2) * c.w
      add(o, 'hpH', -bob * 0.004); add(o, 'hdR', noise(c.t * 0.8, 41) * 0.02 * c.w)
    },
  },

  // Once in a long while: she notices the viewer and gives a little wave, the
  // hand up beside her shoulder (clear of her face), a few quick decaying
  // waggles from the wrist, a smile and a tip of the head.
  hi: {
    camera: during({ push: 0.04 }),
    antic: 0.14, retract: 0.75, face: 'happy',
    keys: [
      { t: 0.6, hold: 1.25, via: { r: [0.5, -0.3, 0.3] }, pose: {
        ...R({ hx: 0.34, hy: 0.2, hz: 0.3, px: 0.8, py: -0.8, pz: -0.1, fx: -0.35, tw: -1.3, ...HAND.OPEN, sp: 0.6 }),
        hdR: -0.11, nkR: -0.03, chR: 0.03, rsh: 0.03, hdP: -0.02 } },
    ],
    add(c, o) {
      // The waggle: the forearm leads and the wrist trails a quarter cycle.
      const k = env(c.hold - 0.05, 0.12, 0.55, 0.45) * c.w
      const ph = c.hold * Math.PI * 2 * 2.6
      add(o, 'rhx', Math.sin(ph) * 0.05 * k); add(o, 'rdv', Math.sin(ph - 1.4) * 0.3 * k)
    },
  },

  // The leek. It comes out from behind her back (it appears rather than being
  // picked up, so it appears where the hand is hidden), goes up beside her
  // head and she beats time with it from the elbow, the wrist trailing; then
  // back behind her and away. Only on a model that has the prop.
  leek: {
    camera: (c) => (c.hold > LEEK_HIDE && c.hold < LEEK_DOWN ? LEEK_SHOT : null),
    antic: 0.14, retract: 0.7, handSpeed: 4.5, lag: { head: 0.1 },
    face: (c) => (c.hold > LEEK_UP - 0.2 && c.hold < LEEK_DOWN ? 'happy' : null),
    keys: [
      { t: 0.5, hold: LEEK_HIDE, via: { r: SIDE_VIA.r }, pose: {
        ...R({ hx: -0.07, hy: -0.8, hz: -0.27, px: 0.6, py: -0.3, pz: 0.3, fx: 0.15, tw: 0.4, ...HAND.HOLD, touch: 1 }),
        chY: -0.05, hdY: 0.06 } },
      { t: LEEK_UP - LEEK_HIDE, hold: LEEK_DOWN - LEEK_UP, ease: 'out', via: { r: SIDE_VIA.r }, pose: {
        ...R({ hx: 0.72, hy: 0.22, hz: 0.28, px: 0.2, py: -0.5, pz: -1, tw: -1.9, dv: -0.35, ...HAND.HOLD }),
        hdR: -0.1, nkR: -0.03, chR: 0.04, chY: 0.05, rsh: 0.03, wt: -0.35, hpR: -0.02 } },
      // Down to her side first, then behind: straight from beside her head
      // to behind her back swings the elbow through itself.
      { t: 0.45, ease: 'in', pose: R({ hx: 0.47, hy: -0.64, hz: 0.1, px: 0.5, py: -0.3, pz: -0.6, tw: 0.1, ...HAND.HOLD }) },
      { t: LEEK_AWAY - LEEK_DOWN - 0.45, hold: 0.12, pose: {
        ...R({ hx: -0.07, hy: -0.8, hz: -0.27, px: 0.6, py: -0.3, pz: 0.3, fx: 0.15, tw: 0.4, ...HAND.HOLD, touch: 1 }) } },
    ],
    retractVia: { r: SIDE_VIA.r },
    leek: (c) => smooth(clamp01(c.hold / 0.1)) * (1 - smooth(clamp01((c.hold - LEEK_AWAY) / 0.1))),
    gaze: (c) => (c.hold > LEEK_UP - 0.35 && c.hold < LEEK_UP + 0.5 ? [-0.3, 0.12] : null),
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

  // "So, the thing is…": one hand turns over and opens outward, palm up.
  explain: {
    retract: 0.6,
    keys: [
      { t: 0.32, pose: { ...R({ hx: 0.16, hy: -0.5, hz: 0.48, px: 0.7, py: -0.65, pz: -0.35, tw: -0.3, fx: 0.25, ...HAND.RELAXED, sp: 0.2 }), hdR: 0.03 } },
      { t: 0.18, hold: 0.7, ease: 'out', onAccent: true, pose: {
        ...R({ hx: 0.38, hy: -0.44, hz: 0.52, px: 0.7, py: -0.65, pz: -0.35, tw: -1.25, fx: -0.18, ...PALM_UP }),
        hdR: -0.06, hdY: -0.05, chY: -0.03, chR: 0.015 } },
    ],
  },

  // "Here you go": both hands open toward the viewer, palms up, one a little
  // ahead of and above the other, with a small lean in.
  offer: {
    retract: 0.65,
    keys: [
      { t: 0.34, pose: {
        ...R({ hx: 0.1, hy: -0.52, hz: 0.44, px: 0.7, py: -0.6, pz: -0.4, tw: -0.4, fx: 0.25, ...HAND.RELAXED }),
        ...L({ hx: 0.06, hy: -0.6, hz: 0.4, px: 0.7, py: -0.6, pz: -0.4, tw: -0.3, fx: 0.25, ...HAND.RELAXED }) } },
      { t: 0.2, hold: 0.75, ease: 'out', onAccent: true, pose: {
        ...R({ hx: 0.3, hy: -0.46, hz: 0.6, px: 0.7, py: -0.6, pz: -0.4, tw: -1.2, fx: -0.15, ...PALM_UP }),
        ...L({ hx: 0.22, hy: -0.56, hz: 0.52, px: 0.7, py: -0.6, pz: -0.4, tw: -1.05, fx: -0.08, ...PALM_UP, sp: 0.4 }),
        chP: 0.035, hdP: -0.03, hdR: 0.05 } },
    ],
  },

  // "First… and second…": the hand comes up and counts on its fingers, one on
  // the first stress and a second on the next, with a small tap each.
  count: {
    retract: 0.6,
    keys: [
      { t: 0.4, pose: { ...R({ hx: 0.2, hy: -0.22, hz: 0.48, px: 0.8, py: -0.75, pz: -0.2, tw: -0.9, fx: 0.15, ...HAND.FIST, th: 0.5 }), hdR: -0.03 } },
      { t: 0.14, hold: 0.45, ease: 'out', onAccent: true, pose: {
        ...R({ hx: 0.22, hy: -0.17, hz: 0.52, px: 0.8, py: -0.75, pz: -0.2, tw: -0.9, fx: 0.05, ...HAND.POINT, th: 0.6 }), hdR: -0.05, hdP: 0.03 } },
      { t: 0.14, hold: 0.6, ease: 'out', onAccent: true, pose: {
        ...R({ hx: 0.25, hy: -0.15, hz: 0.54, px: 0.8, py: -0.75, pz: -0.2, tw: -0.9, fx: 0.05, ...HAND.PEACE, th: 0.7, vee: 0.3 }), hdR: 0.04, hdP: 0.03 } },
    ],
    gaze: (c) => (c.hold > 0 && c.hold < 0.45 ? [-0.2, -0.12] : null),
  },

  // "Who knows?": shoulders up, both palms turn up and out, head tipped. The
  // hands are at different heights and the shoulders are not level.
  shrug: {
    antic: 0.1, retract: 0.6,
    keys: [
      { t: 0.3, hold: 0.7, ease: 'out', onAccent: true, pose: {
        ...R({ hx: 0.44, hy: -0.46, hz: 0.36, px: 0.5, py: -0.8, pz: -0.3, tw: -1.3, fx: -0.3, ...PALM_UP, sh: 0.24 }),
        ...L({ hx: 0.3, hy: -0.66, hz: 0.34, px: 0.5, py: -0.8, pz: -0.3, tw: -1.1, fx: -0.15, ...PALM_UP, sp: 0.4, sh: 0.15 }),
        hdR: 0.15, nkR: 0.05, hdP: 0.02, chP: -0.02, chR: -0.02 } },
    ],
  },

  // "Oh, I know!": a finger goes up beside her head (not in front of it), her
  // head lifts, and the point jabs up a little on the stress.
  idea: {
    camera: during({ push: 0.05, y: 0.025 }),
    antic: 0.12, retract: 0.65, face: 'happy',
    keys: [
      { t: 0.42, via: { r: [0.4, -0.25, 0.4] }, pose: {
        ...R({ hx: 0.3, hy: 0.14, hz: 0.34, px: 0.9, py: -0.8, pz: -0.1, tw: -0.6, fx: 0.1, ...HAND.POINT }), hdP: -0.02, hdR: -0.04 } },
      { t: 0.14, hold: 0.8, ease: 'out', onAccent: true, pose: {
        ...R({ hx: 0.33, hy: 0.27, hz: 0.36, px: 0.9, py: -0.8, pz: -0.1, tw: -0.6, fx: -0.05, ...HAND.POINT }),
        hdP: -0.07, hdR: -0.07, chP: -0.02, rsh: 0.03 } },
    ],
  },

  // "I think…", "for me…": the hand comes in flat against her chest.
  me: {
    retract: 0.6,
    keys: [
      { t: 0.4, hold: 0.85, onAccent: false, pose: {
        ...R({ hx: -0.1, hy: -0.24, hz: 0.27, px: 0.45, py: -1, pz: -0.15, tw: 0.7, fx: 0.4, th: 0.1, ix: 0.08, md: 0.1, rg: 0.14, lt: 0.2, sp: 0.25, vee: 0, touch: 1 }),
        hdR: -0.07, hdP: 0.04, chP: 0.015 } },
    ],
    add(c, o) {
      // A small press on the stress.
      add(o, 'rhz', -clamp01(c.accent * 4) * 0.012 * c.w); add(o, 'hdP', clamp01(c.accent * 4) * 0.02 * c.w)
    },
  },

  // "…like this one": an open palm presents something beside her. The chest
  // and head turn a little toward it and her eyes go there, then come back.
  present: {
    camera: during({ push: -0.03, x: -0.03 }),
    antic: 0.12, retract: 0.7, lag: { head: 0.06 },
    keys: [
      { t: 0.34, pose: { ...R({ hx: 0.3, hy: -0.5, hz: 0.4, px: 0.5, py: -0.8, pz: -0.3, tw: -0.5, fx: 0.2, ...HAND.RELAXED }), hdY: -0.05 } },
      { t: 0.22, hold: 0.85, ease: 'out', onAccent: true, pose: {
        ...R({ hx: 0.74, hy: -0.3, hz: 0.3, px: 0.3, py: -0.9, pz: -0.3, tw: -1.3, fx: -0.25, ...PALM_UP, sp: 0.7 }),
        hdY: -0.16, nkY: -0.05, chY: -0.06, hdR: 0.05, chR: 0.025 } },
    ],
    gaze: (c) => (c.hold > -0.2 && c.hold < 0.6 ? [-0.4, -0.08] : null),
  },

  // A tip of the head on a word.
  tilt: {
    retract: 0.5,
    keys: [{ t: 0.22, hold: 0.7, ease: 'out', onAccent: true, pose: { hdR: 0.13, nkR: 0.04, hdP: 0.03, hdY: -0.03 } }],
  },

  // "Yes, exactly": two small nods that die away, starting down, on the stress.
  talkNod: {
    keys: [], seconds: 1.3, retract: 0.3,
    add(c, o) {
      const n = nods(c.t - 0.1, 2) * c.w
      add(o, 'hdP', n * 0.13); add(o, 'nkP', n * 0.05); add(o, 'chP', n * 0.012)
    },
  },

  // "This. Is. Important.": the edge of the hand comes down on two stresses,
  // the second smaller, the head dipping with each.
  chop: {
    retract: 0.6,
    keys: [
      { t: 0.3, pose: { ...R({ hx: 0.12, hy: -0.3, hz: 0.5, px: 0.8, py: -0.7, pz: -0.2, tw: 0.35, fx: -0.1, ...HAND.OPEN, sp: 0.1, th: 0.2 }), hdP: -0.03 } },
      { t: 0.12, hold: 0.3, ease: 'out', onAccent: true, pose: {
        ...R({ hx: 0.14, hy: -0.52, hz: 0.56, px: 0.8, py: -0.7, pz: -0.2, tw: 0.35, fx: 0.12, ...HAND.OPEN, sp: 0.1, th: 0.2 }), hdP: 0.06, chP: 0.015 } },
      { t: 0.2, pose: { ...R({ hx: 0.2, hy: -0.38, hz: 0.52, px: 0.8, py: -0.7, pz: -0.2, tw: 0.35, fx: -0.05, ...HAND.OPEN, sp: 0.1, th: 0.2 }), hdP: -0.01, chP: 0 } },
      { t: 0.12, hold: 0.45, ease: 'out', onAccent: true, pose: {
        ...R({ hx: 0.24, hy: -0.53, hz: 0.55, px: 0.8, py: -0.7, pz: -0.2, tw: 0.35, fx: 0.1, ...HAND.OPEN, sp: 0.1, th: 0.2 }), hdP: 0.045, chP: 0.01 } },
    ],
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
