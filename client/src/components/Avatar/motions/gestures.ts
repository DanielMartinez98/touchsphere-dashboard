import { HAND, HAND_ON_HIP, add, clamp01, during, hop, hopAir, hopSeconds, noise, side, smooth, step, turnInPlace, type Gesture, type Hop, type Pose } from './engine'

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
const SHAKE_S = 1.5

const BOW_DOWN = 0.14 + 0.34 + 0.5        // reached the bottom of the bow

// Cheer: two hops, the second out of the first one's landing and smaller.
const CHEER_HOP_A: Hop = { height: 0.042, crouch: 0.032, crouchS: 0.16 }
const CHEER_HOP_B: Hop = { height: 0.03, crouch: 0.024, crouchS: 0.13 }
const CHEER_A = 0.1
const [CHEER_A_OFF, CHEER_A_LAND] = hopAir(CHEER_HOP_A).map(t => t + CHEER_A) as [number, number]
const CHEER_B = CHEER_A_LAND + 0.05
const [CHEER_B_OFF, CHEER_B_LAND] = hopAir(CHEER_HOP_B).map(t => t + CHEER_B) as [number, number]

// The jump: a real one. The times come from the hop itself.
const JUMP: Hop = { height: 0.078, crouch: 0.06, crouchS: 0.3 }
const JUMP_AT = 0.06
const [JUMP_OFF, JUMP_LAND] = hopAir(JUMP).map(t => t + JUMP_AT) as [number, number]

const PEACE_HIT = 0.16 + 0.34
const POSE_WIND = 0.26, POSE_SNAP = 0.4, POSE_HOLD = 1.3
const POSE_DOWN = 0.38
const POSE_OUT = POSE_WIND + POSE_SNAP + POSE_HOLD

const SHOW_WIND = 0.3, SHOW_TURN_S = 1.9
const SHOW_END = SHOW_WIND + SHOW_TURN_S

const SHOOT_AIM = 0.14 + 0.3 + 0.08 + 0.2  // the arm is out and aimed
const SHOOT_BANGS = [0.22, 0.62]           // seconds after that
/** Lids for a wink, [her left, her right]: the gestures write the left. */
const WINK: [number, number] = [0, 0]

export const CUE_GESTURES: Record<string, Gesture> = {
  // A real greeting. The right hand goes up beside her head, palm to the
  // viewer, and the forearm waves from the elbow, each wave smaller than the
  // last, with the hand trailing a quarter cycle behind. She leans into it:
  // weight on the left leg, head tipped toward the hand, left hand tucked back.
  wave: {
    camera: during({ push: 0.05, y: 0.01 }),
    antic: 0.16, retract: 0.7, face: 'happy', handSpeed: 5,
    keys: [{ t: 0.46, hold: WAVE_S, pose: {
      ...side('r', { hx: 0.5, hy: 0.4, hz: 0.16, px: 1, py: -0.75, pz: -0.25, fx: -0.12, tw: 0.2, ...HAND.OPEN, sp: 0.7 }),
      ...side('l', { hx: 0.2, hy: -0.86, hz: -0.14, px: 0.4, py: -0.2, pz: -1, fx: 0.3, tw: 0.3, ...HAND.RELAXED }),
      ...standOn(1), spR: 0.02, chR: -0.05, hdR: -0.2, nkR: -0.06, hdP: -0.03, spY: -0.06, rsh: 0.04 } }],
    add(c, o) {
      const h = c.hold
      if (h < 0) return
      // 100% → 45% across the run, and out before the hand comes down.
      const size = (1 - 0.55 * clamp01(h / WAVE_S)) * (1 - ramp(h, WAVE_S - 0.3, WAVE_S)) * c.w
      const ph = h * Math.PI * 2 * WAVE_HZ
      const a = 0.5 * size * Math.sin(ph)
      // The hand rides a circle about the elbow: out and in, dipping at each end.
      add(o, 'rhx', 0.5 * Math.sin(a) + 0.03 * size)
      add(o, 'rhy', 0.5 * (Math.cos(a) - 1))
      // The wrist is a quarter cycle late, so the fingers drag behind.
      add(o, 'rdv', -0.38 * size * Math.cos(ph) * ramp(h, 0, 0.12))
      add(o, 'hdR', -0.02 * size * Math.sin(ph - 0.6))
    },
  },

  // "Mm-hm!": two nods, the second smaller, starting with the chin going down.
  // A breath of a lift first, the lids dip on the big one, the chest joins in.
  nod: {
    keys: [], seconds: NOD_S, retract: 0.3, face: 'happy',
    add(c, o) {
      const t = c.t
      const n = -0.25 * bump(t, 0, 0.16) + bump(t, 0.1, 0.5) + 0.55 * bump(t, 0.5, 0.86)
      add(o, 'hdP', n * 0.3); add(o, 'nkP', n * 0.1)
      // The chest a beat later and much less; the shoulders give with it.
      const b = bump(t, 0.16, 0.58) + 0.5 * bump(t, 0.56, 0.94)
      add(o, 'chP', b * 0.05); add(o, 'spP', b * 0.02); add(o, 'hpH', -b * 0.004)
      add(o, 'hdR', 0.05 * bump(t, 0.05, 1.1))
    },
    eyes: (c) => 0.75 * bump(c.t, 0.14, 0.46),
  },

  // A gentle "no": the head goes right, left, right, each turn smaller, chin a
  // little down and tipped, an apologetic look. The twin-tails do the rest.
  shake: {
    keys: [], seconds: SHAKE_S, retract: 0.35, face: 'sad',
    add(c, o) {
      const t = c.t
      // Starts slowly, dies away: no two turns the same.
      const s = Math.sin(Math.PI * 2 * 1.6 * t) * ramp(t, 0, 0.2) * Math.exp(-1.5 * t) * (1 - ramp(t, 1.05, 1.3))
      add(o, 'hdY', -s * 0.54); add(o, 'nkY', -s * 0.18)
      // The chest is dragged along behind, a little.
      const s2 = Math.sin(Math.PI * 2 * 1.6 * (t - 0.09)) * Math.exp(-1.5 * t) * ramp(t, 0.09, 0.3)
      add(o, 'chY', -s2 * 0.07)
      const on = bump(t, 0, SHAKE_S - 0.1)
      add(o, 'hdP', 0.07 * on); add(o, 'hdR', 0.07 * on)
      add(o, 'lsh', 0.03 * on); add(o, 'rsh', 0.022 * on)
    },
  },

  // Ojigi. The hands come together in front of her skirt, left over right;
  // then she folds at the hips with a straight back, hips going back as the
  // chest goes forward, the head following last. She holds, comes up with the
  // head last again, and smiles.
  bow: {
    camera: during({ push: -0.03, y: -0.025 }),
    antic: { t: 0.14, pose: { chP: -0.03, spP: -0.02, hdP: -0.03 } }, retract: 0.55, face: 'happy', lag: { head: 0.12 },
    keys: [
      { t: 0.34, pose: {
        ...side('r', { hx: -0.1, hy: -0.84, hz: 0.3, dv: -0.25, px: 0.7, py: -0.3, pz: -0.6, fx: 0.15, tw: 0.9, ...HAND.OPEN, sp: 0, th: 0.3 }),
        ...side('l', { hx: -0.12, hy: -0.8, hz: 0.34, dv: -0.25, px: 0.7, py: -0.3, pz: -0.6, fx: 0.15, tw: 0.9, ...HAND.OPEN, sp: 0, th: 0.3 }),
        wt: 0.1 } },
      { t: 0.5, hold: 0.6, pose: {
        ...side('r', { hx: -0.1, hy: -0.74, hz: 0.42, dv: -0.25, px: 0.8, py: -0.2, pz: -0.5, fx: 0.25, tw: 0.9, ...HAND.OPEN, sp: 0, th: 0.3 }),
        ...side('l', { hx: -0.12, hy: -0.7, hz: 0.46, dv: -0.25, px: 0.8, py: -0.2, pz: -0.5, fx: 0.25, tw: 0.9, ...HAND.OPEN, sp: 0, th: 0.3 }),
        hpP: 0.26, spP: 0.2, chP: 0.08, nkP: 0.05, hdP: 0.1, hpZ: -0.032, hpH: -0.006, wt: 0 } },
      { t: 0.55, hold: 0.2, pose: {
        ...side('r', { hx: -0.1, hy: -0.84, hz: 0.3, dv: -0.25, px: 0.7, py: -0.3, pz: -0.6, fx: 0.15, tw: 0.9, ...HAND.OPEN, sp: 0, th: 0.3 }),
        ...side('l', { hx: -0.12, hy: -0.8, hz: 0.34, dv: -0.25, px: 0.7, py: -0.3, pz: -0.6, fx: 0.15, tw: 0.9, ...HAND.OPEN, sp: 0, th: 0.3 }),
        hdR: 0.07, chP: -0.02, wt: 0.2 } },
    ],
    // Her eyes lower with the bow and come back up to you after it.
    eyes: (c) => 0.8 * ramp(c.t, BOW_DOWN - 0.4, BOW_DOWN - 0.1) * (1 - ramp(c.t, BOW_DOWN + 0.75, BOW_DOWN + 1.0)),
  },

  // "Yay!": fists pulled in, then both arms thrown up in a V on a hop, the
  // right a few frames ahead of the left; the elbows give on the landing and
  // punch up again, hands open, on a second smaller hop with a heel kicked back.
  cheer: {
    camera: during({ push: -0.07, y: 0.03 }),
    antic: { t: 0.2, pose: {
      ...side('r', { hx: 0.2, hy: -0.12, hz: 0.34, px: 1, py: -0.15, pz: -0.4, tw: 0.5, ...HAND.FIST }),
      ...side('l', { hx: 0.18, hy: -0.18, hz: 0.32, px: 1, py: -0.15, pz: -0.4, tw: 0.5, ...HAND.FIST }),
      spP: 0.08, hdP: 0.06 } },
    retract: 0.65, face: 'excited', handSpeed: 3.4,
    keys: [
      { t: CHEER_A_OFF + 0.06 - 0.2, ease: 'out', pose: {
        ...side('r', { hx: 0.5, hy: 0.83, hz: 0.06, px: 0.6, py: -0.3, pz: -0.8, fx: 0.05, tw: 0.3, ...HAND.FIST }),
        ...side('l', { hx: 0.5, hy: 0.45, hz: 0.2, px: 1, py: -0.4, pz: -0.4, fx: 0.05, tw: 0.3, ...HAND.FIST }),
        spP: -0.04, chP: -0.06, hdP: -0.12 } },
      { t: 0.09, hold: CHEER_A_LAND - CHEER_A_OFF - 0.13, pose: {
        ...side('r', { hx: 0.5, hy: 0.83, hz: 0.06, px: 0.6, py: -0.3, pz: -0.8, fx: 0.05, tw: 0.3, ...HAND.FIST }),
        ...side('l', { hx: 0.6, hy: 0.75, hz: 0.08, px: 0.6, py: -0.3, pz: -0.8, fx: 0.05, tw: 0.3, ...HAND.FIST }),
        spP: -0.04, chP: -0.06, hdP: -0.12, hdR: -0.05 } },
      // The landing: elbows drop, ready to go again.
      { t: CHEER_B + 0.1 - CHEER_A_LAND, pose: {
        ...side('r', { hx: 0.5, hy: 0.5, hz: 0.18, px: 0.8, py: -0.45, pz: -0.55, tw: 0.3, ...HAND.FIST }),
        ...side('l', { hx: 0.56, hy: 0.42, hz: 0.2, px: 0.8, py: -0.45, pz: -0.55, tw: 0.3, ...HAND.FIST }),
        spP: 0.03, chP: 0, hdP: -0.02 } },
      { t: CHEER_B_OFF + 0.05 - (CHEER_B + 0.1), hold: 0.42, ease: 'out', pose: {
        ...side('r', { hx: 0.6, hy: 0.76, hz: 0.06, px: 0.6, py: -0.3, pz: -0.8, fx: -0.1, tw: 0.3, ...HAND.OPEN }),
        ...side('l', { hx: 0.48, hy: 0.84, hz: 0.08, px: 0.6, py: -0.3, pz: -0.8, fx: -0.1, tw: 0.3, ...HAND.OPEN }),
        spP: -0.03, chP: -0.07, hdP: -0.13, hdR: 0.07 } },
      // Down through the front, elbows bent: hands together under her chin.
      { t: 0.56, hold: 0.25, pose: {
        ...side('r', { hx: -0.02, hy: -0.12, hz: 0.36, px: 0.7, py: -1, pz: -0.2, tw: 0.5, ...HAND.FIST }),
        ...side('l', { hx: -0.04, hy: -0.16, hz: 0.38, px: 0.7, py: -1, pz: -0.2, tw: 0.5, ...HAND.FIST }),
        hdR: 0.1, hdP: 0.02, lsh: 0.04, rsh: 0.04 } },
    ],
    direct(c, o) {
      hop(c.t - CHEER_A, o, CHEER_HOP_A)
      hop(c.t - CHEER_B, o, CHEER_HOP_B)
      // Second hop: her left heel kicks up behind.
      const k = bump(c.t, CHEER_B_OFF - 0.02, CHEER_B_LAND)
      add(o, 'lfH', 0.05 * k); add(o, 'lfZ', -0.05 * k); add(o, 'lfP', 0.5 * k)
    },
    seconds: CHEER_B + hopSeconds(CHEER_HOP_B),
  },

  // "Hmm…": her eyes go up and away first, the head tips after them; the
  // right hand comes to her chin with the index along the cheek, the left arm
  // folds under the right elbow; weight on the right leg, a slow sway, and the
  // finger taps twice.
  think: {
    camera: during({ push: 0.08, orbit: 0.07, y: 0.03 }),
    antic: 0.12, retract: 0.75, lag: { head: 0.1 },
    keys: [{ t: 0.55, hold: 1.5, pose: {
      ...side('r', { hx: -0.15, hy: 0.04, hz: 0.24, px: 0.25, py: -1, pz: 0.35, fx: 0.35, tw: -0.5, th: 0.4, ix: 0.75, md: 0.9, rg: 0.95, lt: 1.0, sp: 0 }),
      ...side('l', { hx: -0.1, hy: -0.44, hz: 0.3, px: 0.5, py: -1, pz: -0.2, fx: 0.35, tw: 0.3, th: 0.4, ix: 0.8, md: 0.85, rg: 0.9, lt: 0.9, sp: 0 }),
      ...standOn(-1, 0.8), hdR: 0.13, nkR: 0.03, hdP: -0.03, hdY: 0.1, spP: 0.02, chY: -0.05 } }],
    add(c, o) {
      if (c.hold < 0) return
      const sway = noise(c.t * 0.9, 21) * c.w
      add(o, 'spR', sway * 0.012); add(o, 'hdR', sway * 0.02); add(o, 'hdY', noise(c.t * 0.7, 22) * 0.03 * c.w)
      // Two taps of the finger on her cheek.
      const tap = bump(c.hold, 0.5, 0.68) + bump(c.hold, 0.74, 0.92)
      add(o, 'rix', tap * 0.3 * c.w)
    },
    gaze: (c) => (c.t < 0.12 + 0.55 + 1.5 - 0.1 ? [0.3, 0.2] : null),
  },

  // One big happy jump. Deep crouch with the arms swung back, arms thrown up
  // past her sides as she leaves the floor, one heel tucked up behind in the
  // air, knees taking the landing with the arms out for balance.
  jump: {
    camera: during({ push: -0.09, y: 0.035 }),
    retract: 0.6, face: 'excited', handSpeed: 5,
    keys: [
      { t: JUMP_AT + 0.2, pose: {
        ...side('r', { hx: 0.48, hy: -0.7, hz: -0.34, px: 0.6, py: 0.2, pz: -1, ...HAND.RELAXED }),
        ...side('l', { hx: 0.44, hy: -0.76, hz: -0.28, px: 0.6, py: 0.2, pz: -1, ...HAND.RELAXED }),
        // Squarely on both feet: nobody jumps off one hip.
        spP: 0.2, chP: 0.06, hdP: -0.1, wt: 0, hpR: 0 } },
      { t: 0.4, hold: JUMP_LAND - 0.04 - (JUMP_AT + 0.6),
        via: { r: [0.74, 0.05, 0.1], l: [0.74, -0.02, 0.12] },
        pose: {
          ...side('r', { hx: 0.44, hy: 0.86, hz: 0.06, px: 0.6, py: -0.3, pz: -0.8, fx: -0.1, ...HAND.OPEN }),
          ...side('l', { hx: 0.56, hy: 0.78, hz: 0.08, px: 0.6, py: -0.3, pz: -0.8, fx: -0.1, ...HAND.OPEN }),
          spP: -0.06, chP: -0.08, hdP: -0.14, wt: 0, hpR: 0 } },
      { t: 0.32, hold: 0.12, via: { r: [0.74, 0.22, 0.12], l: [0.74, 0.16, 0.12] }, pose: {
        ...side('r', { hx: 0.56, hy: -0.5, hz: 0.06, px: 0.8, py: -0.2, pz: -0.8, fx: -0.3, ...HAND.OPEN, sp: 0.5 }),
        ...side('l', { hx: 0.5, hy: -0.58, hz: 0.08, px: 0.8, py: -0.2, pz: -0.8, fx: -0.3, ...HAND.OPEN, sp: 0.5 }),
        spP: 0.12, chP: 0.03, hdP: -0.04, wt: 0, hpR: 0 } },
    ],
    direct(c, o) {
      hop(c.t - JUMP_AT, o, JUMP)
      // In the air: the left heel tucks up behind, the right leg trails a little.
      const k = bump(c.t, JUMP_OFF, JUMP_LAND)
      add(o, 'lfH', 0.055 * k); add(o, 'lfZ', -0.05 * k); add(o, 'lfP', 0.4 * k)
      add(o, 'rfH', 0.012 * k)
    },
    seconds: JUMP_AT + hopSeconds(JUMP),
  },

  // The idol peace sign: a V beside her right eye, palm out, landing with a
  // little bounce and a wink; head tipped toward it, hip popped to
  // the left with the left hand on it, right knee slack.
  peace: {
    camera: during({ push: 0.1, y: 0.04, roll: 0.035 }),
    antic: 0.16, retract: 0.65, face: 'happy', handSpeed: 6,
    keys: [{ t: 0.34, hold: 1.4, ease: 'out', pose: {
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

  // Her signature. She winds down and across, then snaps the right arm
  // straight up, index to the sky, left hand on her hip, weight on the left leg
  // and the right foot stepped out on its toe, chin up.
  pose: {
    camera: during({ push: 0.06, orbit: -0.09, roll: -0.03 }),
    antic: { t: POSE_WIND, pose: {
      ...side('r', { hx: -0.12, hy: -0.5, hz: 0.34, px: 0.8, py: -0.6, pz: -0.3, tw: 0.4, ...HAND.FIST }),
      spP: 0.1, chY: 0.12, hdP: 0.08, hpH: -0.02, wt: -0.3 } },
    retract: POSE_DOWN + 0.5, face: 'excited', handSpeed: 6.8,
    keys: [{ t: POSE_SNAP, hold: POSE_HOLD, ease: 'out', via: { r: [0.42, 0.2, 0.3] }, pose: {
      ...side('r', { hx: 0.2, hy: 0.93, hz: 0.06, px: 1, py: 0, pz: -0.3, fx: -0.05, tw: 0.3, ...HAND.POINT }),
      ...side('l', HAND_ON_HIP),
      ...standOn(1, 1.2), rfHeel: 0.45, rfY: 0.25,
      hdR: -0.08, hdP: -0.12, hdY: 0.06, chP: -0.05, spP: -0.02 } }],
    direct(c, o) {
      // The right foot steps out as the arm goes up, and home before she leaves.
      if (c.t < POSE_OUT) step(c.t - POSE_WIND + 0.04, o, 'r', { to: [0.055, 0.02], seconds: 0.24 })
      else step(c.t - POSE_OUT, o, 'r', { from: [0.055, 0.02], to: [0, 0], seconds: 0.38 })
    },
  },

  // A twirl to show the outfit. She winds up to her right, then steps round a
  // whole turn to her left with her arms floating out; her head stays on you
  // as long as it can and then whips round ahead of the body. It ends in a
  // little curtsey dip.
  show: {
    camera: during({ push: -0.03, x: -0.04 }),
    antic: { t: SHOW_WIND, pose: {
      ...side('r', { hx: 0.4, hy: -0.7, hz: -0.2, px: 0.6, py: -0.3, pz: -0.8, ...HAND.OPEN }),
      ...side('l', { hx: 0.1, hy: -0.6, hz: 0.36, px: 0.6, py: -0.5, pz: -0.6, ...HAND.OPEN }),
      spY: -0.16, chY: -0.14, hdY: 0.2, hpH: -0.012, wt: -0.4 } },
    retract: 0.55, face: 'happy', handSpeed: 6,
    keys: [
      { t: 0.3, hold: SHOW_TURN_S - 0.3, pose: {
        ...side('r', { hx: 0.66, hy: -0.42, hz: 0.06, px: 0.3, py: -0.4, pz: -1, fx: -0.5, tw: 0.1, ...HAND.OPEN, sp: 0.5 }),
        ...side('l', { hx: 0.58, hy: -0.56, hz: 0, px: 0.3, py: -0.4, pz: -1, fx: -0.5, tw: 0.1, ...HAND.OPEN, sp: 0.5 }),
        spY: 0.06, chY: 0.06, chP: -0.04, hdP: -0.05 } },
      // The dip: knees give, hands at the hem, head tipped.
      { t: 0.5, hold: 0.3, pose: {
        ...side('r', { hx: 0.5, hy: -0.72, hz: 0.14, px: 0.6, py: -0.3, pz: -0.8, fx: -0.3, tw: 0.3, th: 0.3, ix: 0.5, md: 0.6, rg: 0.3, lt: 0.15, sp: 0.4 }),
        ...side('l', { hx: 0.56, hy: -0.68, hz: 0.1, px: 0.6, py: -0.3, pz: -0.8, fx: -0.3, tw: 0.3, th: 0.3, ix: 0.5, md: 0.6, rg: 0.3, lt: 0.15, sp: 0.4 }),
        hpH: -0.05, spP: 0.1, chP: 0.03, hdR: 0.14, hdP: 0.04, wt: 0.35 } },
    ],
    direct(c, o) {
      const t = c.t - SHOW_WIND
      turnInPlace(t, o, { seconds: SHOW_TURN_S, steps: 8 })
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

  // A playful finger-gun. She draws it up by her cheek, levels it at the
  // viewer with one eye shut, fires twice (the hand kicks up, she rocks back),
  // then blows across the fingertip. Left hand on her hip throughout.
  shoot: {
    camera: during({ push: 0.11, y: 0.04, orbit: 0.05 }),
    antic: 0.14, retract: 0.6, handSpeed: 6,
    // One eye shut while she aims and fires; the smile comes when she is done.
    eyes: (c) => { WINK[0] = smooth((c.t - SHOOT_AIM + 0.12) / 0.12) * (1 - smooth((c.t - SHOOT_AIM - SHOOT_BANGS[1]! - 0.12) / 0.22)); return WINK },
    face: (c) => (c.t > SHOOT_AIM + SHOOT_BANGS[1]! + 0.2 ? 'happy' : null),
    keys: [
      { t: 0.3, hold: 0.08, pose: {
        ...side('r', { hx: 0.16, hy: 0.14, hz: 0.3, px: 0.8, py: -0.9, pz: -0.1, fx: -0.2, tw: 0.6, ...HAND.GUN }),
        ...side('l', HAND_ON_HIP),
        ...standOn(1), chY: 0.1, hdY: -0.06, hdR: -0.06 } },
      { t: 0.2, hold: 1.05, ease: 'out', pose: {
        ...side('r', { hx: 0.2, hy: -0.12, hz: 0.88, px: 0.7, py: -0.7, pz: 0, fx: 0, tw: 0.9, ...HAND.GUN }),
        ...side('l', HAND_ON_HIP),
        ...standOn(1), spY: 0.16, chY: 0.14, hdY: -0.24, hdR: -0.14, hdP: 0.03 } },
      // Blow on the barrel.
      { t: 0.32, hold: 0.45, pose: {
        ...side('r', { hx: 0.04, hy: -0.1, hz: 0.36, px: 0.6, py: -1, pz: 0.1, fx: 0.1, tw: 0.5, ...HAND.GUN }),
        ...side('l', HAND_ON_HIP),
        ...standOn(1), chY: 0.04, hdY: -0.14, hdR: -0.06, hdP: 0.06 } },
    ],
    add(c, o) {
      const h = c.t - SHOOT_AIM
      for (const at of SHOOT_BANGS) {
        const k = kick(h, at, 0.06, 0.26)
        if (!k) continue
        // Recoil: the hand kicks up and back, the wrist cocks, she rocks back.
        add(o, 'rhy', k * 0.16); add(o, 'rhz', -k * 0.12); add(o, 'rfx', -k * 0.45)
        add(o, 'spP', -k * 0.035); add(o, 'chP', -k * 0.03); add(o, 'hdP', -k * 0.05); add(o, 'hpZ', -k * 0.006)
      }
    },
  },
}
