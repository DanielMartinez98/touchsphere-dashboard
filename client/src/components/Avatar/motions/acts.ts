import { HAND, HAND_ON_HIP, add, clamp01, hop, noise, side, smooth, turnInPlace, type Gesture, type Hop, type Pose, type Shot, type Via, type Vowel } from './engine'

// ── Acts ─────────────────────────────────────────────────────────────────────
// Longer pieces with a beginning, a middle and an end: she takes a call, plays
// a handheld game, comes up to the camera and fiddles with it, or puts the
// lights on and dances. Same format and rules as every other gesture (top of
// engine.ts); what is new is what they bring with them:
//
//   · a PROP built for her hands (props.ts): `prop: { name, show }`. It
//     appears behind her back, like the leek, and goes back there;
//   · the PARTY LIGHTS (stage.ts): `lights`;
//   · the CAMERA as something she touches: a tap on the lens is a jolt of the
//     shot, and when she takes hold of the frame and tips it, the horizon
//     tips with her hands.
//
// Each plays unasked now and then (ACT_ACTIONS in flourishes.ts) and by cue:
// [phone], [game], [dance], [camera].

const R = (p: Pose) => side('r', p)
const L = (p: Pose) => side('l', p)

/** 1 between a and b, with soft edges of `e` seconds. */
const between = (t: number, a: number, b: number, e = 0.12) => smooth((t - a) / e) * (1 - smooth((t - b) / e))
/** A knock at `at`: there in `rise`, gone over `fall`. */
const knock = (t: number, at: number, rise = 0.05, fall = 0.22) => {
  const x = t - at
  return x <= 0 ? 0 : x < rise ? x / rise : 1 - smooth((x - rise) / fall)
}

const SIDE_VIA: Via = { l: [0.42, -0.72, 0.0], r: [0.42, -0.72, 0.0] }
/** A hand tucked behind her hip, where a prop can appear unseen. */
const POCKET = { hx: -0.07, hy: -0.8, hz: -0.27, px: 0.6, py: -0.3, pz: 0.3, fx: 0.15, tw: 0.4, ...HAND.HOLD, touch: 1 }
/** Fingers round a phone: flatter than a fist, the thumb along its edge. */
const GRIP = { th: 0.3, ix: 0.5, md: 0.55, rg: 0.6, lt: 0.66, sp: 0, vee: 0 }

// ── The call ─────────────────────────────────────────────────────────────────
// Seconds after her hand is behind her hip.
const CALL_LOOK = 0.25 + 0.7           // the phone is in front of her, ringing
const CALL_EAR = CALL_LOOK + 0.9 + 0.55  // at her ear
const CALL_TALK = 4.6                  // seconds on the call
const CALL_DOWN = CALL_EAR + CALL_TALK + 0.5   // back in front, to hang up
const CALL_AWAY = CALL_DOWN + 0.75 + 0.6       // behind her again
/** On the call: she talks, listens, laughs, says goodbye. Seconds from the ear. */
const SAY_A: [number, number] = [0.25, 1.5], LISTEN: [number, number] = [1.5, 2.6], LAUGH: [number, number] = [2.6, 3.4], SAY_B: [number, number] = [3.4, 4.4]
const TALK: [Vowel, number] = ['aa', 0]
const VOWELS: Vowel[] = ['aa', 'ih', 'ou', 'ee', 'oh']
/** Made-up speech: syllables at about five a second, a vowel each. */
function chatter(t: number, seed: number): [Vowel, number] {
  const syl = t * 5.2
  const i = Math.floor(syl), u = syl - i
  const loud = 0.35 + 0.45 * (noise(i * 0.9, seed) * 0.5 + 0.5)
  TALK[0] = VOWELS[Math.abs(Math.floor(noise(i * 1.7, seed + 3) * 97)) % VOWELS.length]!
  TALK[1] = loud * Math.sin(Math.PI * u) ** 0.7
  return TALK
}

// ── The game ─────────────────────────────────────────────────────────────────
const GAME_OUT = 0.2 + 0.75            // the console is in front of her
const GAME_PLAY = 5.2                  // seconds of play
const GAME_WIN = GAME_OUT + GAME_PLAY + 0.3
const WIN_HOP: Hop = { height: 0.03, crouch: 0.024, crouchS: 0.14 }
const GAME_AWAY = GAME_WIN + 1.25 + 0.7
/** Both hands on the console, a console's width apart, in front of her ribs. */
const HOLD_CONSOLE = (y: number, z: number): Pose => ({
  ...R({ hx: 0.07, hy: y, hz: z, px: 0.8, py: -0.6, pz: -0.2, fx: 0.25, tw: -0.9, dv: 0, th: 0.2, ix: 0.55, md: 0.6, rg: 0.62, lt: 0.66, sp: 0, vee: 0 }),
  ...L({ hx: 0.07, hy: y, hz: z, px: 0.8, py: -0.6, pz: -0.2, fx: 0.25, tw: -0.9, dv: 0, th: 0.2, ix: 0.55, md: 0.6, rg: 0.62, lt: 0.66, sp: 0, vee: 0 }),
})
const BEHIND_BOTH: Pose = {
  ...R({ ...POCKET, hx: -0.02 }),
  ...L({ ...POCKET, hx: -0.02, hy: -0.82 }),
}

// ── The dance ────────────────────────────────────────────────────────────────
// 120 beats a minute, the lights' own tempo (PARTY_BEAT in stage.ts). Seconds
// after her hand reaches the switch.
const BEAT = 0.5
const LIGHTS_ON = 0.3
const D_PUMP = 0.5 + 0.4               // arms in, pumping
const D_UP = D_PUMP + 1.6 + 0.45       // both hands overhead, swaying
const D_POINT_A = D_UP + 1.55 + 0.35   // the diagonal point, one way
const D_POINT_B = D_POINT_A + 0.65 + 0.35   // and the other
const D_GATHER = D_POINT_B + 0.65 + 0.42
const D_SPIN = D_GATHER + 0.05, D_SPIN_S = 1.8
const D_POSE = D_GATHER + 1.9 + 0.34
const D_END = D_POSE + 1.3
const WINK: [number, number] = [0, 0]

// ── The camera ───────────────────────────────────────────────────────────────
const CAM_NOTICE = 0.55
const CAM_IN = CAM_NOTICE + 0.75       // she is up close
const CAM_TAPS = [CAM_IN + 0.75, CAM_IN + 1.1]
const CAM_GRAB = CAM_IN + 2.0 + 0.5    // both hands on the frame
const CAM_TILT_S = 1.7
const CAM_BACK = CAM_GRAB + CAM_TILT_S + 0.45
/** How she tips the frame: one way, then the other, then level. −1..1. */
const tilt = (t: number) => {
  const u = (t - CAM_GRAB - 0.15) / (CAM_TILT_S - 0.3)
  return u <= 0 || u >= 1 ? 0 : Math.sin(u * Math.PI * 2) * Math.sin(u * Math.PI) ** 0.5
}
const camShot: Shot = {}

/** The gesture that takes over from an act that has to stop: nothing but a
 *  short return to the stance. Playing it is what cuts the act off, and the
 *  engine then does what it does for any cut (a turn runs to its end, held
 *  channels let go, the prop and the lights fade). */
export const ACT_SETTLE = 'settle'
const ACT_NAMES = ['phone', 'game', 'dance', 'camera']
/** Is this gesture (either hand) one of the long acts? */
export const isAct = (name: string) => ACT_NAMES.includes(name) || (name.endsWith('L') && ACT_NAMES.includes(name.slice(0, -1)))

export const ACTS: Record<string, Gesture> = {
  settle: { keys: [], seconds: 0.5, retract: 0.5 },

  // Her phone rings. She takes it out, reads who it is, puts it to her ear and
  // has a short call: says something, listens and nods, laughs, says goodbye.
  // Then she hangs up with her thumb and puts it away.
  phone: {
    antic: 0.14, retract: 0.75, handSpeed: 3.2, lag: { head: 0.08 },
    prop: { name: 'phone', show: (c) => smooth(clamp01(c.hold / 0.12)) * (1 - smooth(clamp01((c.hold - CALL_AWAY) / 0.12))) },
    camera: (c) => (c.hold > CALL_LOOK - 0.3 && c.hold < CALL_DOWN + 0.6 ? { push: 0.1, y: 0.045, x: -0.02 } : null),
    keys: [
      { t: 0.5, hold: 0.25, via: { r: SIDE_VIA.r }, pose: { ...R(POCKET), chY: -0.05, hdY: 0.05 } },
      // In front of her: who is it?
      { t: 0.7, hold: 0.9, via: { r: SIDE_VIA.r }, pose: {
        ...R({ hx: -0.02, hy: -0.2, hz: 0.5, px: 0.8, py: -0.6, pz: -0.1, fx: 0.2, tw: -1.3, dv: 0, ...GRIP }),
        hdP: 0.2, nkP: 0.08, chP: 0.03, hdR: -0.04, hdY: -0.04, wt: 0.3 } },
      // To her ear, the elbow out, her head tipped onto it; the other hand finds her hip.
      { t: 0.55, hold: CALL_TALK, ease: 'out', pose: {
        ...R({ hx: 0.24, hy: 0.2, hz: 0.02, px: 1, py: -0.45, pz: 0.1, fx: 0.25, tw: -1.5, dv: 0.1, ...GRIP }),
        ...L(HAND_ON_HIP),
        hdP: -0.02, nkP: 0, chP: 0, hdR: -0.13, nkR: -0.04, hdY: 0.12, chY: 0.05, wt: 0.75, hpR: -0.06, hpX: 0.008, spR: 0.04, rfHeel: 0.25 } },
      // Down again: she looks at it and hangs up.
      { t: 0.5, hold: 0.75, pose: {
        ...R({ hx: -0.02, hy: -0.2, hz: 0.5, px: 0.8, py: -0.6, pz: -0.1, fx: 0.2, tw: -1.3, dv: 0, ...GRIP }),
        hdP: 0.2, nkP: 0.08, chP: 0.03, hdR: -0.04, hdY: -0.04, nkR: 0, chY: 0, wt: 0.3, hpR: 0, hpX: 0, spR: 0, rfHeel: 0 } },
      { t: 0.6, hold: 0.15, via: { r: SIDE_VIA.r }, pose: { ...R(POCKET), hdP: 0, nkP: 0, chP: 0, hdR: 0, hdY: 0.04 } },
    ],
    retractVia: { r: SIDE_VIA.r },
    face: (c) => {
      const t = c.hold - CALL_EAR
      if (c.hold > CALL_LOOK && c.hold < CALL_LOOK + 0.8) return 'surprised'
      if (t > LAUGH[0] - 0.1 && t < SAY_B[1]) return 'happy'
      return null
    },
    gaze: (c) => {
      const t = c.hold - CALL_EAR
      if (c.hold < 0.2 || c.hold > CALL_AWAY - 0.4) return null
      if (t < -0.35 || t > CALL_TALK + 0.2) return [-0.1, -0.5]     // at the screen
      // On the call her eyes wander the way a caller's do: up and away, across, back to you.
      return t < SAY_A[1] ? [0.45, 0.2] : t < LISTEN[1] ? [-0.3, 0.1] : t < LAUGH[1] ? [0.1, 0.25] : [0.35, 0.05]
    },
    mouth: (c) => {
      const t = c.hold - CALL_EAR
      if (t > SAY_A[0] && t < SAY_A[1]) return chatter(t, 5)
      if (t > LAUGH[0] && t < LAUGH[1]) { TALK[0] = 'aa'; TALK[1] = 0.25 + 0.4 * Math.abs(Math.sin((t - LAUGH[0]) * Math.PI * 5)); return TALK }
      if (t > SAY_B[0] && t < SAY_B[1]) return chatter(t, 11)
      return null
    },
    add(c, o) {
      const t = c.hold - CALL_EAR
      // Listening: two nods. Laughing: her shoulders and head bounce.
      const nod = between(t, LISTEN[0] + 0.15, LISTEN[1] - 0.1, 0.15) * Math.max(0, Math.sin((t - LISTEN[0]) * Math.PI * 2.2)) ** 2
      add(o, 'hdP', nod * 0.1); add(o, 'nkP', nod * 0.04)
      const ha = between(t, LAUGH[0], LAUGH[1], 0.15) * Math.abs(Math.sin((t - LAUGH[0]) * Math.PI * 5))
      add(o, 'rsh', ha * 0.025); add(o, 'lsh', ha * 0.02); add(o, 'hdP', -ha * 0.05); add(o, 'chP', -ha * 0.02)
      // Talking: her head moves with the words, her weight drifts.
      const say = between(t, SAY_A[0], SAY_A[1]) + between(t, SAY_B[0], SAY_B[1])
      add(o, 'hdR', noise(c.t * 1.7, 61) * 0.035 * say); add(o, 'hdP', noise(c.t * 2.3, 67) * 0.03 * say)
      add(o, 'chY', noise(c.t * 0.6, 71) * 0.03 * between(t, 0, CALL_TALK, 0.4))
      // Hanging up: the thumb comes down on the screen.
      const tap = knock(c.hold, CALL_DOWN + 0.35, 0.07, 0.2)
      add(o, 'rth', tap * 0.5)
      // The screen before the call: the thumb swipes to answer.
      add(o, 'rth', knock(c.hold, CALL_LOOK + 0.55, 0.1, 0.2) * 0.5)
    },
  },

  // The console comes out from behind her back and she plays: head down, eyes
  // on the screen, thumbs going, her whole body leaning into the turns. A
  // tense moment, then she wins: up on her toes with it held high.
  game: {
    antic: 0.14, retract: 0.8, handSpeed: 3, lag: { head: 0.1 },
    prop: { name: 'console', show: (c) => smooth(clamp01((c.hold - 0.02) / 0.12)) * (1 - smooth(clamp01((c.hold - GAME_AWAY) / 0.1))) },
    camera: (c) => (c.hold > GAME_OUT - 0.4 && c.hold < GAME_AWAY - 0.5 ? { push: c.hold > GAME_WIN ? 0.04 : 0.11, y: c.hold > GAME_WIN ? 0.03 : 0.02 } : null),
    keys: [
      { t: 0.55, hold: 0.2, via: SIDE_VIA, pose: { ...BEHIND_BOTH, chP: -0.02 } },
      { t: 0.75, hold: GAME_PLAY, via: SIDE_VIA, pose: {
        ...HOLD_CONSOLE(-0.34, 0.5),
        hdP: 0.3, nkP: 0.12, chP: 0.08, spP: 0.04, lsh: 0.02, rsh: 0.02, wt: -0.2 } },
      // Won it: the console goes up, her head with it.
      { t: 0.3, hold: 1.25, ease: 'out', pose: {
        ...HOLD_CONSOLE(-0.14, 0.5),
        hdP: -0.12, nkP: -0.04, chP: -0.05, spP: -0.03, lsh: 0.04, rsh: 0.04, wt: 0 } },
      { t: 0.7, hold: 0.12, via: SIDE_VIA, pose: { ...BEHIND_BOTH, hdP: 0, nkP: 0, chP: 0, spP: 0, lsh: 0, rsh: 0 } },
    ],
    retractVia: SIDE_VIA,
    face: (c) => (c.hold > GAME_WIN - 0.1 && c.hold < GAME_AWAY - 0.5 ? 'excited' : c.hold > GAME_OUT + 3.4 && c.hold < GAME_WIN - 0.2 ? 'surprised' : null),
    gaze: (c) => (c.hold > 0.3 && c.hold < GAME_WIN - 0.1 ? [noise(c.t * 2.5, 31) * 0.08, -0.55] : null),
    add(c, o) {
      const t = c.hold - GAME_OUT
      const play = between(t, 0.2, GAME_PLAY, 0.3)
      // The tense part near the end: closer to the screen, faster thumbs.
      const tense = between(t, 3.4, GAME_PLAY, 0.4)
      // Thumbs: the steering one rolls about, the button one stabs.
      const rate = 6 + 5 * tense
      add(o, 'lth', (noise(c.t * rate * 0.6, 3) * 0.5 + 0.5) * 0.4 * play)
      add(o, 'rth', Math.max(0, Math.sin(c.t * rate * 2.1 + noise(c.t, 9) * 2)) ** 3 * 0.55 * play)
      add(o, 'ldv', noise(c.t * 3, 13) * 0.08 * play)
      // She steers with her whole body, as people do.
      const lean = noise(c.t * 0.9, 17) * play
      add(o, 'chR', lean * 0.07); add(o, 'spR', lean * 0.05); add(o, 'hdR', lean * 0.06); add(o, 'hpX', -lean * 0.006)
      add(o, 'rhy', lean * 0.03); add(o, 'lhy', -lean * 0.03)
      add(o, 'chP', tense * 0.07); add(o, 'hdP', tense * 0.05); add(o, 'rhy', tense * 0.05); add(o, 'lhy', tense * 0.05)
      // A flinch when something nearly gets her.
      const flinch = knock(t, 2.3, 0.08, 0.35) + knock(t, 4.4, 0.08, 0.3)
      add(o, 'lsh', flinch * 0.04); add(o, 'rsh', flinch * 0.04); add(o, 'hdP', -flinch * 0.05)
      // After the win she shows you the screen for a moment.
      const won = between(c.hold, GAME_WIN + 0.1, GAME_WIN + 1.2, 0.2)
      add(o, 'hdR', Math.sin(c.t * 9) * 0.03 * won)
    },
    direct(c, o) { hop(c.hold - (GAME_WIN - 0.32), o, WIN_HOP) },
  },

  // She reaches up, flicks a switch, and the lights go: four bars of dancing.
  // Arms pumping over a bounce, both hands overhead swaying, the diagonal
  // point one way and the other, a spin, and a pose to finish on.
  dance: {
    antic: 0.16, retract: 0.85, handSpeed: 4.2, lag: { head: 0.05 },
    lights: (c) => (c.hold > LIGHTS_ON && c.hold < D_END + 0.3 ? 1 : 0),
    camera: (c) => (c.hold < LIGHTS_ON ? null
      : c.hold > D_POSE - 0.1 ? { push: 0.1, y: 0.04, roll: 0.03 }
      : { push: -0.1, y: 0.03, orbit: Math.sin((c.hold - LIGHTS_ON) * 0.8) * 0.12 }),
    face: (c) => (c.hold > LIGHTS_ON ? (c.hold > D_POSE - 0.1 ? 'excited' : 'happy') : null),
    eyes: (c) => { WINK[0] = between(c.hold, D_POSE + 0.25, D_POSE + 0.7, 0.07); WINK[1] = 0; return WINK },
    keys: [
      // The switch: up and out to her right, one finger.
      { t: 0.8, hold: 0.5, via: { r: [0.6, -0.3, 0.25] }, pose: {
        ...R({ hx: 0.55, hy: 0.62, hz: 0.25, px: 0.9, py: -0.4, pz: -0.3, fx: -0.1, tw: 0.4, ...HAND.POINT }),
        hdY: -0.25, nkY: -0.08, hdP: -0.14, chR: 0.04, wt: -0.4, lfHeel: 0.15 } },
      // Arms in, fists up by her ribs.
      { t: 0.4, hold: 1.6, pose: {
        ...R({ hx: 0.24, hy: -0.32, hz: 0.4, px: 1, py: -0.5, pz: -0.3, fx: 0, tw: 0.2, ...HAND.FIST, th: 0.5 }),
        ...L({ hx: 0.24, hy: -0.4, hz: 0.38, px: 1, py: -0.5, pz: -0.3, fx: 0, tw: 0.2, ...HAND.FIST, th: 0.5 }),
        hdY: 0, nkY: 0, hdP: 0, chR: 0, wt: 0, lfHeel: 0 } },
      // Both hands overhead.
      { t: 0.45, hold: 1.55, via: { r: [0.7, 0.1, 0.25], l: [0.7, 0.05, 0.25] }, pose: {
        ...R({ hx: 0.2, hy: 0.84, hz: 0.1, px: 1, py: -0.1, pz: -0.4, fx: -0.2, tw: 0.9, ...HAND.OPEN }),
        ...L({ hx: 0.26, hy: 0.78, hz: 0.12, px: 1, py: -0.1, pz: -0.4, fx: -0.2, tw: 0.9, ...HAND.OPEN }),
        hdP: -0.08, chP: -0.04 } },
      // Right hand to the sky, left to the floor, hip out under the low hand.
      { t: 0.35, hold: 0.65, ease: 'out', via: { l: [0.75, 0.1, 0.2] }, pose: {
        ...R({ hx: 0.5, hy: 0.78, hz: 0.14, px: 0.8, py: -0.3, pz: -0.5, fx: 0, tw: 0.5, ...HAND.POINT }),
        ...L({ hx: 0.5, hy: -0.62, hz: 0.12, px: 0.7, py: -0.2, pz: -0.6, fx: 0, tw: 0.2, ...HAND.POINT }),
        hdY: -0.2, hdP: -0.1, hdR: -0.05, chR: 0.06, spR: 0.04, wt: 0.8, hpR: -0.08, hpX: 0.012, rfHeel: 0.3, lfHeel: 0 } },
      // And the other way.
      { t: 0.35, hold: 0.65, ease: 'out', via: { l: [0.78, 0.1, 0.22], r: [0.78, 0.1, 0.22] }, pose: {
        ...L({ hx: 0.5, hy: 0.78, hz: 0.14, px: 0.8, py: -0.3, pz: -0.5, fx: 0, tw: 0.5, ...HAND.POINT }),
        ...R({ hx: 0.5, hy: -0.62, hz: 0.12, px: 0.7, py: -0.2, pz: -0.6, fx: 0, tw: 0.2, ...HAND.POINT }),
        hdY: 0.2, hdP: -0.1, hdR: 0.05, chR: -0.06, spR: -0.04, wt: -0.8, hpR: 0.08, hpX: -0.012, lfHeel: 0.3, rfHeel: 0 } },
      // Arms in for the spin.
      { t: 0.42, hold: 1.9, via: { l: [0.7, 0.1, 0.25] }, pose: {
        ...R({ hx: 0.12, hy: -0.3, hz: 0.36, px: 1, py: -0.5, pz: -0.2, fx: 0.1, tw: 0.3, ...HAND.FIST, th: 0.5 }),
        ...L({ hx: 0.1, hy: -0.38, hz: 0.34, px: 1, py: -0.5, pz: -0.2, fx: 0.1, tw: 0.3, ...HAND.FIST, th: 0.5 }),
        hdY: 0, hdP: 0, hdR: 0, chR: 0, spR: 0, wt: 0, hpR: 0, hpX: 0, lfHeel: 0, rfHeel: 0 } },
      // The finish: a V by her eye, a hand on her hip, the hip out.
      { t: 0.34, hold: 1.3, ease: 'out', pose: {
        ...R({ hx: 0.23, hy: 0.11, hz: 0.27, px: 1, py: -0.8, pz: 0, fx: -0.1, dv: 0.35, tw: 0.75, ...HAND.PEACE }),
        ...L(HAND_ON_HIP),
        wt: 0.85, hpX: 0.013, hpR: -0.11, hpY: -0.05, spR: 0.07, chR: 0.04, rfHeel: 0.35, hdR: -0.18, nkR: -0.05, hdP: -0.02 } },
    ],
    add(c, o) {
      const t = c.hold
      // The switch: a flick of the finger, and she looks up at what it did.
      add(o, 'rfx', -knock(t, LIGHTS_ON - 0.08, 0.06, 0.2) * 0.5)
      // The bounce everything rides on: down on every beat.
      const beats = (t - D_PUMP) / BEAT
      const on = between(t, D_PUMP - 0.2, D_GATHER, 0.25)
      const down = Math.abs(Math.sin(beats * Math.PI)) ** 1.5
      add(o, 'hpH', -0.014 * down * on)
      add(o, 'hdP', 0.05 * down * on); add(o, 'chP', 0.015 * down * on)
      // Hips side to side, one side a beat, the shoulders against them.
      const sway = Math.sin(beats * Math.PI) * between(t, D_PUMP - 0.1, D_POINT_A - 0.2, 0.3)
      add(o, 'wt', sway * 0.7); add(o, 'hpX', sway * 0.012); add(o, 'hpR', -sway * 0.07)
      add(o, 'spR', sway * 0.05); add(o, 'chR', sway * 0.03); add(o, 'hdR', -sway * 0.05)
      add(o, 'lfHeel', Math.max(0, -sway) * 0.3); add(o, 'rfHeel', Math.max(0, sway) * 0.3)
      // The pump: one fist up as the other comes down, a beat each.
      const pump = between(t, D_PUMP, D_UP - 0.5, 0.2)
      const p = Math.sin(beats * Math.PI)
      add(o, 'rhy', p * 0.13 * pump); add(o, 'lhy', -p * 0.13 * pump)
      add(o, 'rhz', -p * 0.05 * pump); add(o, 'lhz', p * 0.05 * pump)
      add(o, 'rsh', Math.max(0, p) * 0.03 * pump); add(o, 'lsh', Math.max(0, -p) * 0.03 * pump)
      // Overhead: both hands sway the same way, the wrists trailing.
      const up = between(t, D_UP, D_POINT_A - 0.4, 0.25)
      add(o, 'rhx', sway * 0.16 * up); add(o, 'lhx', -sway * 0.16 * up)
      add(o, 'rdv', Math.sin(beats * Math.PI - 1.2) * 0.3 * up); add(o, 'ldv', -Math.sin(beats * Math.PI - 1.2) * 0.3 * up)
    },
    direct(c, o) {
      turnInPlace(c.hold - D_SPIN, o, { turns: 1, seconds: D_SPIN_S })
    },
  },

  // She notices the camera and comes right up to it: peers in, taps the glass
  // twice (the picture jumps), then takes the frame in both hands and tips it
  // one way and the other before letting go with a grin.
  camera: {
    antic: 0.14, retract: 0.9, handSpeed: 3.4, lag: { head: 0.04 },
    camera: (c) => {
      const t = c.hold
      if (t < CAM_NOTICE - 0.2 || t > CAM_BACK + 0.25) return null
      const tap = knock(t, CAM_TAPS[0]!, 0.04, 0.16) - knock(t, CAM_TAPS[1]!, 0.04, 0.16)
      const any = knock(t, CAM_TAPS[0]!, 0.04, 0.16) + knock(t, CAM_TAPS[1]!, 0.04, 0.16)
      camShot.push = 0.5 - any * 0.03
      camShot.y = 0.25
      camShot.x = tap * 0.012
      camShot.roll = tap * 0.02 + tilt(t) * 0.16
      camShot.orbit = 0
      return camShot
    },
    face: (c) => (c.hold < CAM_NOTICE + 0.3 ? 'surprised' : c.hold > CAM_GRAB - 0.2 ? 'happy' : null),
    gaze: () => [0, 0.02],
    keys: [
      // Hm? Her head comes forward and tips.
      { t: 0.4, hold: 0.55, pose: { hdR: 0.12, nkR: 0.04, hdP: -0.04, chP: 0.05, spP: 0.03 } },
      // Right up to the lens, bent from the hips, one finger raised.
      { t: 0.75, hold: 2.0, pose: {
        ...R({ hx: 0.22, hy: 0.2, hz: 0.72, px: 0.9, py: -0.7, pz: -0.2, fx: -0.25, tw: 0.3, ...HAND.POINT }),
        ...L({ hx: -0.05, hy: -0.82, hz: -0.25, px: 0.5, py: -0.3, pz: 0.3, fx: 0.15, tw: 0.4, ...HAND.RELAXED, touch: 1 }),
        spP: 0.22, chP: 0.16, hpZ: -0.035, hpP: 0.08, hdP: -0.3, nkP: -0.1, hdR: -0.1, nkR: -0.03, lfHeel: 0.1, rfHeel: 0.14 } },
      // Both hands out to the edges of the picture.
      { t: 0.5, hold: CAM_TILT_S, via: { l: [0.5, -0.4, 0.5] }, pose: {
        ...R({ hx: 0.26, hy: 0.36, hz: 0.8, px: 1, py: -0.5, pz: -0.1, fx: -0.5, tw: 0.2, ...HAND.OPEN, sp: 0.4, ix: 0.2, md: 0.25, rg: 0.3, lt: 0.35 }),
        ...L({ hx: 0.26, hy: 0.36, hz: 0.8, px: 1, py: -0.5, pz: -0.1, fx: -0.5, tw: 0.2, ...HAND.OPEN, sp: 0.4, ix: 0.2, md: 0.25, rg: 0.3, lt: 0.35 }),
        spP: 0.2, chP: 0.14, hpZ: -0.03, hpP: 0.07, hdP: -0.27, nkP: -0.09, hdR: 0, nkR: 0 } },
      // Lets go and stands back, pleased with herself.
      { t: 0.45, hold: 0.5, pose: {
        ...R({ hx: 0.42, hy: -0.45, hz: 0.3, px: 0.6, py: -0.4, pz: -0.6, fx: 0, tw: 0.2, ...HAND.RELAXED }),
        ...L({ hx: 0.42, hy: -0.5, hz: 0.28, px: 0.6, py: -0.4, pz: -0.6, fx: 0, tw: 0.2, ...HAND.RELAXED }),
        spP: 0, chP: -0.02, hpZ: 0, hpP: 0, hdP: -0.02, nkP: 0, hdR: 0.1, nkR: 0.03, lfHeel: 0, rfHeel: 0 } },
    ],
    add(c, o) {
      const t = c.hold
      // The taps: the finger goes to the glass and her head pecks with it.
      for (const at of CAM_TAPS) {
        const k = knock(t, at - 0.06, 0.06, 0.18)
        add(o, 'rhz', k * 0.12); add(o, 'rfx', k * 0.25); add(o, 'hdP', k * 0.03)
      }
      // Peering: her head tips the other way between the taps and the grab.
      add(o, 'hdR', between(t, CAM_IN + 1.35, CAM_GRAB - 0.3, 0.25) * 0.22)
      // Tipping the frame: one hand goes up as the other goes down, and her
      // head tips with it.
      const k = tilt(t)
      add(o, 'rhy', -k * 0.16); add(o, 'lhy', k * 0.16)
      add(o, 'hdR', k * 0.14); add(o, 'chR', k * 0.05); add(o, 'spR', k * 0.03)
    },
  },
}
