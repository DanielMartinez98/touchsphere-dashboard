import { HAND, HAND_ON_HIP, add, clamp01, hop, noise, side, smooth, step, turnInPlace, type Gesture, type Hop, type Pose, type Shot, type Via, type Vowel } from './engine'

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

// ── The call ─────────────────────────────────────────────────────────────────
/** Fingers round a phone's edge, the thumb over the screen. */
const PHONE_GRIP = { th: 0.3, ix: 0.42, md: 0.48, rg: 0.54, lt: 0.6, sp: 0, vee: 0 }
/** In front of her ribs, screen to her face, its back to you. This and PHONE_EAR
 *  were solved for where the phone's two ends are, against the model's own mesh. */
const PHONE_READ = R({ hx: 0.07, hy: -0.31, hz: 0.57, px: 0.62, py: -0.4, pz: 0.02, fx: 0.48, dv: -0.21, tw: -1.23, ...PHONE_GRIP })
/** On the ear cup at the top, by the corner of her mouth at the bottom, clear
 *  of her hair. It is placed for the head turn in PHONE_HEAD: her head and
 *  chest keep that relation all through the call, and the acting is done with
 *  the spine and hips, so the phone stays on her ear. */
const PHONE_EAR = R({ hx: 0.135, hy: 0, hz: 0.085, px: 0.85, py: -0.37, pz: 0.1, fx: -0.18, dv: -0.03, tw: -1.7, ...PHONE_GRIP })
const PHONE_HEAD: Pose = { hdP: -0.02, hdR: -0.12, nkR: -0.04, hdY: 0.14, nkP: 0, chY: 0.05 }
/** The free arm hanging clear of the skirt. */
const PHONE_FREE = L({ hx: 0.2, hy: -0.92, hz: 0.1, px: 0.4, py: -0.2, pz: -1, fx: 0.15, tw: 0.15, ...HAND.RELAXED })
// Seconds after her hand is behind her hip.
const CALL_LOOK = 0.32 + 0.65          // the phone is in front of her, ringing
const CALL_EAR = CALL_LOOK + 1.1 + 0.55  // at her ear
// On the call, seconds from the ear: she says hello, listens, hears something
// (a gasp, then a laugh), says goodbye.
const PHONE_SAY_A: [number, number] = [0.2, 1.4], PHONE_LISTEN = 1.4 + 0.5, PHONE_GASP = PHONE_LISTEN + 1.0 + 0.42
const PHONE_LAUGH: [number, number] = [PHONE_GASP + 0.3, PHONE_GASP + 1.13], PHONE_BYE = PHONE_GASP + 1.13 + 0.45
const CALL_TALK = PHONE_BYE + 0.8
const CALL_DOWN = CALL_EAR + CALL_TALK + 0.5   // back in front, to hang up
const CALL_AWAY = CALL_DOWN + 0.85 + 0.75      // behind her again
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
// Told in beats, one idea each: out it comes, look what I have; playing; hard
// left, hard right; a near miss; phew (a look at you); the boss, hunched and
// mashing; frozen on the last hit; won. Seconds after her left hand, whose
// console it is, gets behind her hip. Each time is when that pose is reached.
const GAME_SHOW = 0.1 + 0.85
const GAME_PLAY = GAME_SHOW + 0.55 + 0.55
const GAME_LEFT = GAME_PLAY + 1.45 + 0.3
const GAME_RIGHT = GAME_LEFT + 0.42 + 0.4
const GAME_MISS = GAME_RIGHT + 0.4 + 0.18
const GAME_PHEW = GAME_MISS + 0.32 + 0.45
const GAME_BOSS = GAME_PHEW + 0.55 + 0.5
const GAME_FREEZE = GAME_BOSS + 1.3 + 0.16
const GAME_WIN = GAME_FREEZE + 0.34 + 0.3
const GAME_PROUD = GAME_WIN + 0.72 + 0.5
const GAME_AWAY = GAME_PROUD + 0.65 + 0.7
const GAME_HOP: Hop = { height: 0.034, crouch: 0.024, crouchS: 0.12 }
/** Fingers round the console's end, the thumb over its face. */
const GAME_GRIP = { th: 0.38, ix: 0.36, md: 0.41, rg: 0.46, lt: 0.5, sp: 0, vee: 0 }
/** Every channel of the body the act uses, so a beat only names what it changes. */
const gameBody = (p: Pose): Pose => ({
  hdP: 0, hdY: 0, hdR: 0, nkP: 0, nkR: 0, chP: 0, chR: 0, chY: 0, spP: 0, spR: 0, lsh: 0, rsh: 0,
  wt: 0, hpX: 0, hpR: 0, hpH: 0, hpZ: 0, lfHeel: 0, rfHeel: 0, ...p,
})
// The wrists below are solved, not guessed: they put each palm flat on its end
// of the console with the screen tipped up to her face (the grip in props.ts).
const GAME_BOTH = (p: Pose): Pose => ({ ...L({ ...p, ...GAME_GRIP }), ...R({ ...p, ...GAME_GRIP }) })
const GAME_HOLD = GAME_BOTH({ hx: 0.09, hy: -0.35, hz: 0.43, px: 0.46, py: -0.85, pz: -0.25, fx: 0.25, dv: -0.41, tw: -0.62 })
/** The console turned like a wheel: the hand it drops toward, and the other. */
const GAME_LOW: Pose = { hx: 0.13, hy: -0.4, hz: 0.38, px: 0.37, py: -0.89, pz: -0.27, fx: 0.17, dv: -0.26, tw: -0.7, ...GAME_GRIP }
const GAME_HIGH: Pose = { hx: 0.01, hy: -0.31, hz: 0.52, px: 0.67, py: -0.72, pz: -0.16, fx: 0.24, dv: -0.43, tw: -0.63, ...GAME_GRIP }
const GAME_CLOSE = GAME_BOTH({ hx: 0.09, hy: -0.21, hz: 0.36, px: 0.72, py: -0.69, pz: -0.09, fx: -0.07, dv: -0.41, tw: -0.9 })
/** Behind her left hip, the palm turned out so the console is clear of her. */
const GAME_POCKET = L({ hx: -0.06, hy: -0.8, hz: -0.23, px: 0.69, py: -0.4, pz: -0.61, fx: 0.75, dv: 0.24, tw: 0.92, ...GAME_GRIP, touch: 1 })
const GAME_LOOK: [number, number] = [0, 0]
const GAME_MOUTH: [Vowel, number] = ['oh', 0]
const gameShot: Shot = {}

// ── The dance ────────────────────────────────────────────────────────────────
// 120 beats a minute, the lights' own tempo (PARTY_BEAT in stage.ts), and in
// step with them: the lights count from the moment they come on, and the first
// step lands two beats later. Written in beats, as a dance is:
//   0-3   step to her right, clap, step to her left, clap
//   4-7   hands overhead, hips swinging a side a beat
//   8-11  the diagonal point, two beats each way
//   12    winds up the other way, spins, sinks into the landing
//   then pops up into the finish.
const DANCE_ANTIC = 0.18, DANCE_REACH = 0.7
const BEAT = 0.5
const LIGHTS_ON = 0.3
const D_GO = LIGHTS_ON + 2 * BEAT
const beatAt = (b: number) => D_GO + b * BEAT
const D_SPIN = beatAt(12.8), D_SPIN_S = 1.8
const D_LAND = D_SPIN + D_SPIN_S       // both feet home, knees giving
const D_POSE = D_LAND + 0.5            // the finish has hit
const D_END = D_POSE + 1.4
/** Hands and chest reach a key about this long after it is written (their
 *  lag and their springs), so keys are written this much early. */
const DANCE_EARLY = 0.09
/** Which foot carries her on each beat: +1 her left, -1 her right. */
const DANCE_WT = [-0.9, -0.9, 0.9, 0.9, -0.85, 0.85, -0.85, 0.85, 1, 1, -1, -1, 0.3, 0]
/** Steps: the beat a foot lands on, and how far outward of its rest spot. */
const DANCE_STEPS: Record<'l' | 'r', [number, number][]> = {
  r: [[0, 0.05], [3, -0.03], [4, 0.025], [12.5, 0]],
  l: [[1, -0.03], [2, 0.05], [5, 0.025], [12, 0]],
}
const DANCE_STEP_S = 0.36
/** Her weight at beat b: it travels in the second half of a beat and has
 *  arrived when the next one falls. */
const danceWeight = (b: number) => {
  const i = Math.floor(b), n = DANCE_WT.length - 1
  const from = i < 0 ? 0 : DANCE_WT[Math.min(i, n)]!, to = i < -1 ? 0 : DANCE_WT[Math.min(i + 1, n)]!
  return from + (to - from) * smooth((b - i - 0.25) / 0.75)
}
/** 1 on every beat, 0 between: how far down the bounce is. */
const danceDown = (b: number) => (0.5 + 0.5 * Math.cos(b * Math.PI * 2)) ** 1.2
/** The groove in her hips, knees and feet at beat b, scaled by k. Written past
 *  the springs, which would swallow half of a bounce this quick. */
function danceGroove(b: number, k: number, out: Pose) {
  const on = smooth((b + 2) / 1) * (1 - smooth((b - 12) / 0.8))
  const w = danceWeight(b) * k
  // The points sit lower and bounce less: they are poses.
  const point = between(b, 7.8, 11.6, 0.4)
  add(out, 'hpH', -(0.012 + 0.026 * (1 - 0.45 * point) * danceDown(b)) * on * k)
  add(out, 'wt', w * 0.8); add(out, 'hpX', w * 0.014)
  add(out, 'hpR', -w * (0.1 + 0.03 * point)); add(out, 'hpY', -w * 0.08)
  add(out, 'rfHeel', Math.max(0, w) * 0.42); add(out, 'lfHeel', Math.max(0, -w) * 0.42)
  for (const s of SIDES_LR) {
    let x = 0
    for (const [at, to] of DANCE_STEPS[s]) {
      const u = clamp01((b - at) * BEAT / DANCE_STEP_S + 1)
      if (u <= 0) break
      x += (to - x) * smooth((u - 0.2) / 0.6)
      const up = u < 1 ? Math.sin(Math.PI * u) ** 2 * k : 0
      add(out, s + 'fH', 0.028 * up); add(out, s + 'fP', 0.15 * up)
    }
    add(out, s + 'fX', x * k)
    // The hips travel with the feet.
    add(out, 'hpX', (s === 'l' ? 0.5 : -0.5) * x * k)
  }
}
/** Square on both feet, and every channel the dance uses at rest. A key that
 *  leaves one out hands it back to the stance underneath, which stands on one
 *  leg; the groove goes on top of this. */
const DANCE_SQUARE: Pose = { wt: 0, hpX: 0, hpR: 0, hpY: 0, lfHeel: 0, rfHeel: 0, spP: 0, spY: 0, spR: 0, chP: 0, chY: 0, chR: 0, nkP: 0, nkY: 0, nkR: 0, hdP: 0, hdY: 0, hdR: 0 }
const SIDES_LR = ['l', 'r'] as const
/** Palms together in front of her chest. */
const DANCE_CLAP = { hx: -0.075, hy: -0.14, hz: 0.58, px: 0.45, py: -1, pz: -0.1, fx: 0, tw: -0.2, dv: 0, ...HAND.OPEN, sp: 0.15 }
const DANCE_HIGH = { hx: 0.66, hy: 0.42, hz: 0.24, px: 0.7, py: -0.8, pz: -0.3, fx: -0.2, tw: 0.5, dv: 0, ...HAND.OPEN, sp: 0.6 }
const DANCE_LOW = { hx: 0.66, hy: -0.32, hz: 0.24, px: 0.6, py: -0.5, pz: -0.7, fx: -0.35, tw: 0.1, dv: 0, ...HAND.OPEN, sp: 0.6 }
const DANCE_SKY = { hx: 0.52, hy: 0.78, hz: 0.14, px: 0.8, py: -0.3, pz: -0.5, fx: 0, tw: 0.5, dv: 0, ...HAND.POINT }
const DANCE_FLOOR = { hx: 0.62, hy: -0.56, hz: 0.18, px: 0.7, py: -0.2, pz: -0.6, fx: 0, tw: 0.2, dv: 0, ...HAND.POINT }
const danceUp = (hy: number) => ({ hx: 0.36, hy, hz: 0.12, px: 1, py: -0.1, pz: -0.4, fx: -0.2, tw: 0.9, dv: 0, ...HAND.OPEN, sp: 0.6 })
const WINK: [number, number] = [0, 0]

// ── The camera ───────────────────────────────────────────────────────────────
/** Anticipation and the first look; the times below count from its end. */
const CAM_ANTIC = 0.14, CAM_LOOK = 0.42, CAM_FIRST = CAM_ANTIC + CAM_LOOK
const CAM_LEAN = 0.55                  // off she goes
const CAM_IN = CAM_LEAN + 0.85         // she is up close, finger raised
const CAM_TAPS = [CAM_IN + 0.7, CAM_IN + 1.75, CAM_IN + 2.05]   // one to try it, then two quick ones
const CAM_REACH = CAM_IN + 2.65        // both hands start out for the frame
const CAM_GRAB = CAM_REACH + 0.6
const CAM_TILT_S = 1.8
const CAM_SHAKE = CAM_GRAB + CAM_TILT_S + 0.1
const CAM_GO = CAM_SHAKE + 0.6         // lets go
const CAM_BACK = CAM_GO + 0.55
/** Seconds from the start of a tap to the finger being on the glass, and from
 *  there to the picture answering. */
const CAM_TOUCH = 0.13, CAM_REACTS = 0.05
/** Her hands move with the picture, and the camera is on a slower spring. */
const CAM_CARRY = 0.2
/** How she tips the frame: one way, then the other, then level. −1..1. */
const tilt = (t: number) => {
  const u = (t - CAM_GRAB - 0.1) / (CAM_TILT_S - 0.1)
  return u <= 0 || u >= 1 ? 0 : Math.sin(u * Math.PI * 2) * Math.sin(u * Math.PI) ** 0.5
}
/** And the little shake after it: three quick swings, dying away. */
const camShake = (t: number) => {
  const u = (t - CAM_SHAKE) / 0.6
  return u <= 0 || u >= 1 ? 0 : Math.sin(u * Math.PI * 3) * (1 - u * 0.5) * smooth(u / 0.1)
}
/** One tap: the finger draws back, goes to the glass, bounces off it. */
const camTap = (t: number, at: number) => knock(t, at, 0.11, 0.24) - 0.4 * between(t, at - 0.2, at - 0.06, 0.09)
const camStep = { to: [0.004, 0.05] as [number, number], seconds: 0.45, lift: 0.02 }
const camStepBack = { from: camStep.to, to: [0, 0] as [number, number], seconds: 0.45, lift: 0.02 }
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

  // Her phone rings. She takes it out, sees who it is, puts it to her ear and
  // has a short call: says hello on one hip, listens on the other (nodding, a
  // toe tapping), hears something and laughs, waves goodbye to somebody who
  // cannot see it. Then she hangs up with her thumb and puts it away.
  phone: {
    antic: 0.14, retract: 0.75, handSpeed: 3.2, lag: { head: 0.06 },
    prop: { name: 'phone', show: (c) => smooth(clamp01((c.hold - 0.14) / 0.12)) * (1 - smooth(clamp01((c.hold - CALL_AWAY) / 0.12))) },
    camera: (c) => (c.hold > CALL_LOOK - 0.3 && c.hold < CALL_DOWN + 0.6
      ? c.hold > CALL_EAR - 0.3 && c.hold < CALL_DOWN - 0.4 ? { push: 0.13, y: 0.045, x: -0.02 } : { push: 0.1, y: 0.045 } : null),
    keys: [
      // It buzzes behind her: a look down that way, the other hand lets go.
      { t: 0.45, hold: 0.32, via: { r: SIDE_VIA.r, l: [0.24, -0.86, 0.24] }, pose: {
        ...R({ ...POCKET, ...PHONE_GRIP }), ...PHONE_FREE, chY: -0.07, spY: -0.04, hdY: -0.2, hdP: 0.08, hdR: -0.05, wt: -0.4 } },
      // In front of her: who is it?
      { t: 0.65, hold: 1.1, via: { r: SIDE_VIA.r }, pose: {
        ...PHONE_READ, ...PHONE_FREE,
        hdP: 0.22, nkP: 0.1, chP: 0.02, hdR: -0.05, hdY: -0.06, chY: 0, spY: 0, wt: 0.3 } },
      // Hello: to her ear, her weight on the left leg, the other hand on that hip.
      { t: 0.55, hold: 1.4, ease: 'out', via: { r: [0.22, -0.12, 0.42], l: [0.34, -0.74, 0.12] }, pose: {
        ...PHONE_EAR, ...PHONE_HEAD, ...L(HAND_ON_HIP),
        chP: 0, wt: 0.8, hpR: -0.07, hpX: 0.01, spR: 0.05, rfHeel: 0.25 } },
      // Listening: over to the other leg, bent toward the voice.
      { t: 0.5, hold: 1.0, pose: {
        ...PHONE_EAR, ...PHONE_HEAD, ...L(HAND_ON_HIP),
        hdP: 0.03, chP: 0.04, spP: 0.03, wt: -0.75, hpR: 0.06, hpX: -0.01, spR: -0.06, spY: 0.06, rfHeel: 0, lfHeel: 0.2 } },
      // "No way!": back on her heels, the free hand thrown open.
      { t: 0.42, hold: 1.13, ease: 'out', via: { l: [0.44, -0.5, 0.2] }, pose: {
        ...PHONE_EAR, ...PHONE_HEAD,
        ...L({ hx: 0.52, hy: -0.3, hz: 0.2, px: 0.4, py: -0.9, pz: -0.2, fx: -0.3, tw: -1.2, dv: 0, ...HAND.OPEN, th: 0.1, ix: 0.08, md: 0.12, rg: 0.18, lt: 0.22 }),
        hdP: -0.07, chP: -0.01, spP: -0.03, wt: -0.2, hpR: 0.02, hpX: 0, spR: -0.02, spY: 0.02, lfHeel: 0 } },
      // Bye-bye.
      { t: 0.45, hold: 0.8, via: { l: [0.46, -0.2, 0.36] }, pose: {
        ...PHONE_EAR, ...PHONE_HEAD,
        ...L({ hx: 0.34, hy: -0.06, hz: 0.36, px: 0.7, py: -0.8, pz: 0, fx: 0, tw: 0.4, dv: 0, ...HAND.OPEN }),
        chP: 0.02, spP: 0.02, wt: 0.6, hpR: -0.05, hpX: 0.008, spR: 0.03, spY: 0, rfHeel: 0.2 } },
      // Down again: she looks at it and hangs up.
      { t: 0.5, hold: 0.85, via: { r: [0.22, -0.12, 0.42], l: [0.44, -0.5, 0.25] }, pose: {
        ...PHONE_READ, ...PHONE_FREE,
        hdP: 0.22, nkP: 0.1, chP: 0.02, spP: 0, hdR: -0.05, nkR: 0, hdY: -0.08, chY: 0, wt: 0.3, hpR: 0, hpX: 0, spR: 0, rfHeel: 0 } },
      { t: 0.75, hold: 0.15, via: { r: SIDE_VIA.r }, pose: { ...R({ ...POCKET, ...PHONE_GRIP }), ...PHONE_FREE, hdP: 0, nkP: 0, chP: 0, hdR: 0.04, hdY: 0.04, wt: -0.2 } },
    ],
    retractVia: { r: SIDE_VIA.r, l: [0.26, -0.84, 0.34] },
    face: (c) => {
      const t = c.hold - CALL_EAR
      if (c.hold > CALL_LOOK - 0.1 && c.hold < CALL_LOOK + 0.45) return 'surprised'
      if (t > PHONE_GASP - 0.2 && t < PHONE_LAUGH[0] - 0.05) return 'surprised'
      if (t < PHONE_SAY_A[0] && c.hold > CALL_LOOK) return 'happy'
      if (t > PHONE_LAUGH[0] - 0.05 && c.hold < CALL_AWAY) return 'happy'
      return null
    },
    gaze: (c) => {
      const t = c.hold - CALL_EAR
      if (c.hold < -0.35) return null
      if (c.hold < 0.15) return [-0.5, -0.35]                       // what is buzzing back there?
      if (t < -0.4) return [0.05, -0.5]                             // at the screen
      if (t < PHONE_SAY_A[1] - 0.5) return null                     // hello, to you
      // The way a caller's eyes go: up and away while she listens, wide at you for
      // the news, across while she laughs, and off to whoever she waves at.
      if (t < PHONE_GASP - 0.25) return t < PHONE_LISTEN + 0.4 ? [0.4, 0.22] : [-0.15, 0.25]
      if (t < PHONE_LAUGH[0] + 0.3) return null
      if (t < PHONE_BYE - 0.3) return [0.35, 0.1]
      if (t < CALL_TALK + 0.05) return null
      return c.hold < CALL_DOWN + 0.6 ? [0.05, -0.5] : null         // the screen again, then you
    },
    mouth: (c) => {
      const t = c.hold - CALL_EAR
      if (t > PHONE_SAY_A[0] && t < PHONE_SAY_A[1]) return chatter(t, 5)
      if (t > PHONE_LAUGH[0] && t < PHONE_LAUGH[1]) { TALK[0] = 'aa'; TALK[1] = 0.25 + 0.4 * Math.abs(Math.sin((t - PHONE_LAUGH[0]) * Math.PI * 4.5)); return TALK }
      if (t > PHONE_BYE - 0.3 && t < CALL_TALK - 0.05) return chatter(t, 11)
      return null
    },
    add(c, o) {
      const t = c.hold - CALL_EAR
      const LP = Math.PI
      // Listening: two "mm-hm"s, the free toe tapping on through them.
      const listen = between(t, PHONE_LISTEN - 0.1, PHONE_LISTEN + 1.0, 0.15)
      const nod = listen * Math.max(0, Math.sin((t - PHONE_LISTEN) * LP * 2.2)) ** 2
      add(o, 'hdP', nod * 0.1); add(o, 'nkP', nod * 0.03)
      add(o, 'lfHeel', listen * 0.22 * Math.max(0, Math.sin((t - PHONE_LISTEN) * LP * 4)))
      // Laughing: it starts in her middle and shakes her shoulders.
      const ha = between(t, PHONE_LAUGH[0], PHONE_LAUGH[1], 0.15) * Math.abs(Math.sin((t - PHONE_LAUGH[0]) * LP * 4.5))
      add(o, 'spP', ha * 0.04); add(o, 'hpH', -ha * 0.004); add(o, 'rsh', ha * 0.03); add(o, 'lsh', ha * 0.05); add(o, 'lhy', ha * 0.03)
      // Talking: the body goes with the words, and the free elbow with it.
      const say = between(t, PHONE_SAY_A[0], PHONE_SAY_A[1]) + between(t, PHONE_BYE - 0.3, CALL_TALK)
      add(o, 'spY', noise(c.t * 1.3, 61) * 0.05 * say); add(o, 'spP', noise(c.t * 1.9, 67) * 0.03 * say)
      add(o, 'hdP', noise(c.t * 2.3, 71) * 0.03 * say); add(o, 'lpz', noise(c.t * 1.1, 73) * 0.25 * say)
      // The wave goodbye.
      const bye = between(t, PHONE_BYE - 0.15, CALL_TALK + 0.05, 0.15) * Math.sin((t - PHONE_BYE) * LP * 5)
      add(o, 'ldv', bye * 0.3); add(o, 'lhx', bye * 0.03)
      // The thumb: a swipe to answer, a tap to hang up, and the hand gives under it.
      const tap = knock(c.hold, CALL_LOOK + 0.7, 0.1, 0.2) + knock(c.hold, CALL_DOWN + 0.35, 0.07, 0.2)
      add(o, 'rth', tap * 0.4); add(o, 'rhz', -tap * 0.015); add(o, 'hdP', tap * 0.04)
    },
  },

  // She brings a console out from behind her and shows it off, then plays:
  // head down, thumbs going, steering with her whole body. Something nearly
  // gets her, she lets you see the relief, hunches over it for the boss,
  // freezes on the last hit, and wins: a hop with her fist in the air, the
  // console still in the other hand.
  game: {
    antic: 0.14, retract: 0.75, handSpeed: 3.6, lag: { head: 0.06 },
    prop: { name: 'console', hand: 'l', show: (c) => smooth((c.hold - 0.1) / 0.3) * (1 - smooth((c.hold - GAME_AWAY + 0.28) / 0.24)) },
    camera: (c) => {
      const t = c.hold
      if (t < 0.2 || t > GAME_AWAY - 0.4) return null
      gameShot.push = t > GAME_FREEZE + 0.3 ? 0.03 : t > GAME_BOSS - 0.4 ? 0.2 : 0.13
      gameShot.y = t > GAME_FREEZE + 0.3 ? 0.03 : 0.05
      return gameShot
    },
    keys: [
      // Behind her, with a look at you: wait for it.
      { t: 0.5, hold: 0.1, via: { l: SIDE_VIA.l }, pose: { ...GAME_POCKET, ...gameBody({ chY: 0.1, hdY: -0.06, hdR: 0.08, spP: 0.02, wt: -0.4 }) } },
      // Out to her left where everyone can see it.
      { t: 0.85, hold: 0.55, via: { l: [0.46, -0.62, 0.12] }, pose: {
        ...L({ hx: 0.38, hy: -0.18, hz: 0.32, px: 0.5, py: -0.82, pz: -0.27, fx: 0.22, dv: -0.41, tw: -1.01, ...GAME_GRIP }),
        ...gameBody({ hdY: 0.22, hdP: 0.06, hdR: 0.1, chY: 0.08, chR: 0.03, wt: 0.7, hpX: 0.008, hpR: -0.06, rfHeel: 0.2 }) } },
      // The other hand takes its end and she is in the game.
      { t: 0.55, hold: 1.45, via: { r: [0.2, -0.5, 0.42] }, pose: { ...GAME_HOLD, ...gameBody({ hdP: 0.24, nkP: 0.1, chP: 0.05, spP: 0.03, hdR: -0.04, wt: 0.4, hpR: -0.03, rfHeel: 0.12 }) } },
      // Hard left, all of her.
      { t: 0.3, hold: 0.42, ease: 'out', pose: { ...L(GAME_LOW), ...R(GAME_HIGH), ...gameBody({ hdP: 0.2, nkP: 0.08, hdR: 0.14, nkR: 0.04, chR: 0.11, spR: 0.09, chP: 0.05, chY: 0.08, rsh: 0.06, wt: 0.9, hpX: 0.006, hpR: -0.05, rfHeel: 0.3 }) } },
      // And hard right.
      { t: 0.4, hold: 0.4, ease: 'out', pose: { ...R(GAME_LOW), ...L(GAME_HIGH), ...gameBody({ hdP: 0.2, nkP: 0.08, hdR: -0.16, nkR: -0.05, chR: -0.13, spR: -0.1, chP: 0.05, chY: -0.1, lsh: 0.06, wt: -0.9, hpX: -0.006, hpR: 0.05, lfHeel: 0.3 }) } },
      // Whoa: back from it, shoulders up round her ears.
      { t: 0.18, hold: 0.32, ease: 'out', pose: {
        ...GAME_BOTH({ hx: 0.09, hy: -0.26, hz: 0.38, px: 0.41, py: -0.87, pz: -0.27, fx: 0.29, dv: -0.38, tw: -0.56 }),
        ...gameBody({ hdP: 0.12, nkP: -0.02, chP: -0.07, spP: -0.06, hpZ: -0.008, hpH: -0.008, lsh: 0.16, rsh: 0.16, wt: -0.1 }) } },
      // Phew. Did you see that?
      { t: 0.45, hold: 0.55, pose: { ...GAME_HOLD, ...gameBody({ hdP: 0.0, hdR: 0.13, nkR: 0.03, hdY: -0.05, chP: 0.03, chR: -0.02, wt: 0.65, hpX: 0.008, hpR: -0.06, rfHeel: 0.2 }) } },
      // The boss: knees bent, nose to the screen.
      { t: 0.5, hold: 1.3, pose: { ...GAME_CLOSE, ...gameBody({ hdP: 0.2, nkP: 0.1, chP: 0.17, spP: 0.14, hpZ: -0.02, hpH: -0.036, lsh: 0.1, rsh: 0.1 }) } },
      // The last hit. Nothing moves.
      { t: 0.16, hold: 0.34, ease: 'out', pose: { ...GAME_CLOSE, ...gameBody({ hdP: 0.08, nkP: 0.05, chP: 0.2, spP: 0.17, hpZ: -0.024, hpH: -0.046, lsh: 0.15, rsh: 0.15 }) } },
      // Yes!
      { t: 0.3, hold: 0.72, ease: 'out', via: { r: [0.3, 0.05, 0.42] }, pose: {
        ...L({ hx: 0.39, hy: -0.22, hz: 0.24, px: 0.64, py: -0.75, pz: -0.2, fx: 0.22, dv: -0.35, tw: -0.9, ...GAME_GRIP }),
        ...R({ hx: 0.42, hy: 0.8, hz: 0.18, px: 0.7, py: -0.3, pz: -0.6, fx: 0.05, dv: 0, tw: 0.3, ...HAND.FIST }),
        ...gameBody({ hdP: -0.12, nkP: -0.03, hdR: 0.08, chP: -0.07, chR: 0.05, spP: -0.04, spR: 0.03, rsh: 0.05, wt: 0.3 }) } },
      // The fist comes down into a pump, hip out, very pleased.
      { t: 0.5, hold: 0.65, pose: {
        ...L({ hx: 0.38, hy: -0.18, hz: 0.32, px: 0.5, py: -0.82, pz: -0.27, fx: 0.22, dv: -0.41, tw: -1.01, ...GAME_GRIP }),
        ...R({ hx: 0.2, hy: -0.02, hz: 0.24, px: 0.55, py: -1, pz: 0.05, fx: 0.1, dv: 0, tw: 0.9, ...HAND.FIST }),
        ...gameBody({ hdP: 0.02, hdR: 0.16, nkR: 0.04, chP: 0.02, chR: -0.03, spR: -0.02, wt: 0.8, hpX: 0.012, hpR: -0.08, rfHeel: 0.28 }) } },
      { t: 0.7, hold: 0.08, via: { l: [0.5, -0.62, 0.12], r: [0.3, -0.5, 0.3] }, pose: { ...GAME_POCKET, ...gameBody({ hdR: 0.04, chY: 0.06, wt: -0.2 }) } },
    ],
    retractVia: { l: SIDE_VIA.l },
    face: (c) => {
      const t = c.hold
      if (t > GAME_WIN - 0.28 && t < GAME_AWAY - 0.45) return t < GAME_PROUD - 0.3 ? 'excited' : 'happy'
      if ((t > GAME_MISS - 0.15 && t < GAME_PHEW - 0.35) || (t > GAME_FREEZE - 0.1 && t < GAME_WIN)) return 'surprised'
      if ((t > 0.3 && t < GAME_PLAY - 0.4) || (t > GAME_PHEW - 0.3 && t < GAME_BOSS - 0.4)) return 'happy'
      return null
    },
    gaze: (c) => {
      const t = c.hold
      // At you: before it comes out, half way through showing it, in relief, and once she has won.
      if (t < 0.15 || (t > GAME_SHOW + 0.15 && t < GAME_PLAY - 0.4) || (t > GAME_PHEW - 0.25 && t < GAME_BOSS - 0.45) || t > GAME_WIN - 0.3) return null
      if (t < GAME_PLAY - 0.4) { GAME_LOOK[0] = 0.4; GAME_LOOK[1] = -0.2; return GAME_LOOK }
      // A quick look up in the easy part, to see that you are watching.
      if (t > GAME_PLAY + 0.75 && t < GAME_PLAY + 1.15) return null
      GAME_LOOK[0] = t > GAME_LEFT - 0.35 && t < GAME_RIGHT - 0.4 ? 0.14 : t > GAME_RIGHT - 0.4 && t < GAME_MISS - 0.15 ? -0.14 : Math.round(noise(t * 2.2, 31) * 2) * 0.03
      GAME_LOOK[1] = -0.85
      return GAME_LOOK
    },
    // Looking down brings the lids down with the eyes; at a near miss they fly open.
    eyes: (c) => {
      const t = c.hold
      return 0.3 * (between(t, GAME_PLAY - 0.35, GAME_PLAY + 0.78, 0.15) + between(t, GAME_PLAY + 1.15, GAME_MISS - 0.2, 0.12) + between(t, GAME_BOSS - 0.4, GAME_FREEZE - 0.12, 0.12))
    },
    mouth: (c) => {
      const t = c.hold
      const phew = between(t, GAME_PHEW - 0.25, GAME_PHEW + 0.1, 0.12), grit = between(t, GAME_BOSS, GAME_FREEZE - 0.1, 0.2)
      if (phew > 0) { GAME_MOUTH[0] = 'ou'; GAME_MOUTH[1] = phew * 0.6; return GAME_MOUTH }
      if (grit > 0) { GAME_MOUTH[0] = 'ee'; GAME_MOUTH[1] = grit * 0.4; return GAME_MOUTH }
      const yes = between(t, GAME_WIN - 0.2, GAME_WIN + 0.45, 0.12)
      if (yes > 0) { GAME_MOUTH[0] = 'aa'; GAME_MOUTH[1] = yes * 0.8; return GAME_MOUTH }
      return null
    },
    add(c, o) {
      const t = c.hold
      const boss = between(t, GAME_BOSS - 0.15, GAME_FREEZE - 0.12, 0.1)
      const play = between(t, GAME_PLAY - 0.1, GAME_MISS - 0.15, 0.15) + between(t, GAME_BOSS - 0.45, GAME_FREEZE - 0.12, 0.1)
      // Thumbs: the steering one leans about, the button one taps, and stabs at the boss.
      add(o, 'lth', noise(t * 3.5, 3) * 0.16 * play)
      const press = Math.max(0, Math.sin(t * (boss > 0 ? 44 : 19))) ** 2
      add(o, 'rth', press * (0.2 + 0.12 * boss) * play)
      // In the easy part she bobs along with the music.
      const groove = between(t, GAME_PLAY, GAME_LEFT - 0.35, 0.25), beat = Math.sin((t - GAME_PLAY) * Math.PI * 2 * 1.4)
      add(o, 'hpH', -0.005 * (1 - beat) * groove); add(o, 'hdR', beat * 0.03 * groove); add(o, 'hdP', Math.abs(beat) * 0.03 * groove)
      add(o, 'chR', -beat * 0.012 * groove)
      // The look up takes her chin with it.
      add(o, 'hdP', -0.13 * between(t, GAME_PLAY + 0.8, GAME_PLAY + 1.1, 0.14))
      // The boss: her shoulders and the console shake with the mashing, and she ducks and sways.
      const mash = Math.sin(t * 27) * boss, duck = noise(t * 2.6, 17) * boss
      add(o, 'lhy', mash * 0.012); add(o, 'rhy', -mash * 0.012); add(o, 'rsh', Math.max(0, mash) * 0.02)
      add(o, 'chR', duck * 0.08); add(o, 'spR', duck * 0.05); add(o, 'hdR', duck * 0.07); add(o, 'wt', duck * 0.4)
      // Relief: a breath out.
      add(o, 'chP', 0.04 * between(t, GAME_PHEW - 0.1, GAME_PHEW + 0.2, 0.2))
      // The fist shakes at the top, and pumps once more when it is down.
      const pump = knock(t, GAME_WIN + 0.38, 0.12, 0.25)
      add(o, 'rhy', -pump * 0.1); add(o, 'hdP', pump * 0.05)
      const again = knock(t, GAME_PROUD + 0.2, 0.1, 0.24)
      add(o, 'rhy', -again * 0.09); add(o, 'hpH', -again * 0.008); add(o, 'hdP', again * 0.06)
    },
    direct(c, o) { hop(c.hold - (GAME_FREEZE + 0.24), o, GAME_HOP) },
  },


  // She looks up at a switch, stretches for it, flicks it, and the lights go:
  // three bars of dancing on the lights' beat (see D_GO above), a spin, and a
  // finish held at the viewer. Her hips, knees and feet run past the springs
  // (danceGroove); chest, head and hands ride the springs and come in after.
  dance: {
    antic: DANCE_ANTIC, retract: 0.85, handSpeed: 5.5, lag: { head: 0.06 },
    lights: (c) => (c.hold > LIGHTS_ON && c.hold < D_END + 0.2 ? 1 : 0),
    camera: (c) => (c.hold < -0.5 ? null
      : c.hold > D_LAND + 0.1 ? { push: 0.1, y: 0.04, roll: 0.03 }
      : { push: -0.1, y: 0.045, orbit: Math.sin(Math.max(0, c.hold - LIGHTS_ON) * 0.8) * 0.12 }),
    face: (c) => (c.hold > LIGHTS_ON + 0.1 ? (c.hold > D_LAND + 0.1 || c.hold < D_GO - 0.3 ? 'excited' : 'happy') : null),
    gaze: (c) => (c.hold < LIGHTS_ON + 0.1 ? [-0.4, 0.3] : null),
    eyes: (c) => { WINK[0] = between(c.hold, D_POSE + 0.3, D_POSE + 0.75, 0.07); WINK[1] = 0; return WINK },
    keys: [
      // The switch: up and out to her right, one finger, off her left heel; the
      // other hand out low for balance.
      { t: DANCE_REACH, hold: LIGHTS_ON + 0.22, via: { r: [0.6, -0.3, 0.25], l: [0.42, -0.6, 0.25] }, pose: {
        ...R({ hx: 0.55, hy: 0.66, hz: 0.25, px: 0.9, py: -0.4, pz: -0.3, fx: -0.1, tw: 0.4, ...HAND.POINT }),
        ...L({ hx: 0.55, hy: -0.62, hz: 0.12, px: 0.6, py: -0.3, pz: -0.8, fx: -0.4, tw: 0.1, ...HAND.OPEN, sp: 0.4 }),
        hdY: -0.28, nkY: -0.08, hdP: -0.16, chR: -0.06, spR: -0.04 } },
      // Down past her side, fists by her ribs, picking up the beat.
      { t: 0.4, hold: beatAt(0) - 0.3 - DANCE_EARLY - LIGHTS_ON - 0.62, via: { r: [0.72, 0.1, 0.25] }, pose: {
        ...DANCE_SQUARE,
        ...R({ hx: 0.3, hy: -0.32, hz: 0.42, px: 1, py: -0.5, pz: -0.3, fx: 0, tw: 0.2, ...HAND.FIST, th: 0.5 }),
        ...L({ hx: 0.34, hy: -0.42, hz: 0.36, px: 1, py: -0.5, pz: -0.3, fx: 0, tw: 0.2, ...HAND.FIST, th: 0.5 }) } },
      // 0: step right, arms thrown open. 1: clap. 2: the other way. 3: clap.
      { t: 0.3, hold: 0.18, ease: 'out', pose: { ...DANCE_SQUARE, ...R(DANCE_HIGH), ...L(DANCE_LOW), hdY: -0.12, chP: -0.05, chY: -0.1 } },
      { t: 0.32, hold: 0.1, pose: { ...DANCE_SQUARE, ...R(DANCE_CLAP), ...L({ ...DANCE_CLAP, hy: -0.15 }), hdY: 0, chP: 0.05, chY: -0.03 } },
      { t: 0.4, hold: 0.18, ease: 'out', pose: { ...DANCE_SQUARE, ...L(DANCE_HIGH), ...R(DANCE_LOW), hdY: 0.12, chP: -0.05, chY: 0.1 } },
      { t: 0.32, hold: 0.1, pose: { ...DANCE_SQUARE, ...R({ ...DANCE_CLAP, hy: -0.15 }), ...L(DANCE_CLAP), hdY: 0, chP: 0.05, chY: 0.03 } },
      // 4-7: both hands overhead.
      { t: 0.45, hold: 1.55, via: { r: [0.66, 0.2, 0.36], l: [0.66, 0.16, 0.36] }, pose: { ...DANCE_SQUARE, ...R(danceUp(0.82)), ...L(danceUp(0.76)), hdP: -0.06, chP: -0.05, chY: 0 } },
      // 8: right hand to the sky, left to the floor. 10: the other way.
      { t: 0.4, hold: 0.58, ease: 'out', via: { l: [0.8, 0.1, 0.24] }, pose: {
        ...DANCE_SQUARE, ...R(DANCE_SKY), ...L(DANCE_FLOOR), hdY: -0.18, hdP: -0.1, chP: -0.03, chY: -0.12 } },
      { t: 0.42, hold: 0.55, ease: 'out', via: { l: [0.82, 0.1, 0.26], r: [0.82, 0.1, 0.26] }, pose: {
        ...DANCE_SQUARE, ...L(DANCE_SKY), ...R(DANCE_FLOOR), hdY: 0.18, hdP: -0.1, chP: -0.03, chY: 0.12 } },
      // 12: winding up, the wrong way first, her eyes staying on you.
      { t: 0.45, hold: D_SPIN - beatAt(12) + 0.02, via: { l: [0.7, 0.15, 0.4] }, pose: {
        ...DANCE_SQUARE,
        ...R({ hx: 0.68, hy: -0.24, hz: 0.3, px: 0.5, py: -0.6, pz: -0.7, fx: -0.35, tw: 0.1, ...HAND.OPEN, sp: 0.4 }),
        ...L({ hx: 0.12, hy: -0.34, hz: 0.5, px: 0.9, py: -0.5, pz: -0.3, fx: -0.1, tw: 0.2, ...HAND.OPEN, sp: 0.4 }),
        spY: -0.18, chY: -0.18, hdY: 0.3, hdP: 0.03, chP: 0.04 } },
      // Round: the arms fly out with the turn, one higher than the other.
      { t: 0.5, hold: D_SPIN_S - 0.7, pose: {
        ...DANCE_SQUARE,
        ...L({ hx: 0.72, hy: -0.12, hz: 0.12, px: 0.4, py: -0.5, pz: -0.9, fx: -0.3, tw: 0.1, ...HAND.OPEN, sp: 0.5 }),
        ...R({ hx: 0.66, hy: -0.36, hz: 0.1, px: 0.4, py: -0.5, pz: -0.9, fx: -0.4, tw: 0.1, ...HAND.OPEN, sp: 0.5 }),
        spY: 0.05, chY: 0.06, hdY: 0, hdP: -0.03, chP: -0.03 } },
      // Landing: she sinks, gathered in.
      { t: 0.3, hold: 0.02, pose: {
        ...DANCE_SQUARE,
        ...R({ hx: 0.26, hy: -0.36, hz: 0.42, px: 1, py: -0.5, pz: -0.3, fx: 0.1, tw: 0.3, ...HAND.FIST, th: 0.5 }),
        ...L({ hx: 0.42, hy: -0.5, hz: 0.26, px: 1, py: -0.3, pz: -0.4, fx: -0.1, tw: 0.3, ...HAND.FIST, th: 0.5 }),
        spY: 0, chY: 0, spP: 0.08, chP: 0.05, hdP: -0.04 } },
      // The finish: a V by her eye, a hand on her hip, the hip out.
      { t: 0.33, hold: 1.4, ease: 'out', pose: {
        ...DANCE_SQUARE,
        ...R({ hx: 0.42, hy: 0.06, hz: 0.36, px: 1, py: -0.9, pz: 0, fx: -0.1, dv: 0.1, tw: 0.05, ...HAND.PEACE,
          vee: -0.42 }),   // minus parts the fingers: the rig's fan is reversed, and plus crosses them
        ...L(HAND_ON_HIP),
        wt: 1, hpX: 0.022, hpR: -0.15, hpY: -0.08, spP: 0, spR: 0.08, chP: -0.03, chR: 0.05, rfHeel: 0.4, hdR: -0.2, nkR: -0.06, hdP: -0.02 } },
    ],
    add(c, o) {
      const t = c.hold, b = (t - D_GO) / BEAT
      // The switch: the finger hooks it down, the hand going with it.
      const flick = knock(t, LIGHTS_ON - 0.12, 0.08, 0.2)
      add(o, 'rfx', flick * 0.6); add(o, 'rhy', -flick * 0.09); add(o, 'rix', flick * 0.3)
      if (b < -2 || t > D_END) return
      const on = between(b, -1.6, 12, 0.6)
      // Her head and chest answer the bounce; the springs bring them in late.
      const down = danceDown(b + 0.1)
      add(o, 'hdP', 0.09 * (down - 0.4) * on); add(o, 'chP', 0.03 * down * on)
      add(o, 'rsh', 0.02 * (1 - down) * on); add(o, 'lsh', 0.02 * (1 - down) * on)
      // The shoulders go against the hips, the head tips over last.
      const w = danceWeight(b + 0.15) * on
      add(o, 'spR', w * 0.08); add(o, 'chR', w * 0.05); add(o, 'hdR', -danceWeight(b - 0.05) * 0.09 * on)
      // Picking up the beat: the fists pump, one then the other.
      const pick = between(b, -1.7, -0.5, 0.2), p = Math.sin(b * Math.PI)
      add(o, 'rhy', p * 0.07 * pick); add(o, 'lhy', -p * 0.07 * pick)
      // Overhead: the hands swing with the hips and the wrists trail them.
      const up = between(b, 3.9, 7.4, 0.4)
      const sw = danceWeight(b + 0.1), trail = danceWeight(b - 0.25)
      add(o, 'lhx', sw * 0.3 * up); add(o, 'rhx', -sw * 0.3 * up)
      add(o, 'lhy', -Math.max(0, sw) * 0.14 * up); add(o, 'rhy', -Math.max(0, -sw) * 0.14 * up)
      add(o, 'ldv', (sw - trail) * 0.45 * up); add(o, 'rdv', -(sw - trail) * 0.45 * up)
      // The second beat of each point: the high hand pumps once more.
      const pumpA = knock(b, 8.55, 0.25, 0.5), pumpB = knock(b, 10.55, 0.25, 0.5)
      add(o, 'rhy', -pumpA * 0.12); add(o, 'rhx', -pumpA * 0.05)
      add(o, 'lhy', -pumpB * 0.12); add(o, 'lhx', -pumpB * 0.05)
      // The finish breathes with the music: two small bobs, dying away.
      const bob = t > D_POSE + 0.3 ? Math.sin((t - D_POSE - 0.3) * Math.PI * 2) ** 2 * (1 - smooth((t - D_POSE - 0.3) / 1.1)) : 0
      add(o, 'hpH', -0.01 * bob); add(o, 'hdR', -0.04 * bob); add(o, 'rhy', -0.02 * bob)
    },
    direct(c, o) {
      // Cut off, a gesture's direct part runs on with c.hold stopped at the
      // cut: `late` is how long ago. The groove lets go; a turn she is in the
      // middle of is finished, and one she had not begun is not started.
      const late = Math.max(0, c.t - DANCE_ANTIC - DANCE_REACH - c.hold)
      const k = 1 - smooth(late / 0.4)
      const b = (c.hold - D_GO) / BEAT
      if (k > 0) {
        // Up on her toes for the switch, a dip before it.
        const reach = between(c.hold, -0.35, LIGHTS_ON + 0.15, 0.3)
        add(o, 'hpH', -0.018 * between(c.hold, -0.8, -0.45, 0.14) * k)
        add(o, 'lfHeel', reach * 0.5 * k); add(o, 'rfHeel', reach * 0.3 * k); add(o, 'wt', -reach * 0.5 * k); add(o, 'hpX', -reach * 0.01 * k)
        if (b > -2 && b < 14) danceGroove(b, k, o)
        // Down before the spin, and the knees give as it stops.
        const wind = between(c.hold, beatAt(12) - 0.05, D_SPIN - 0.12, 0.2)
        const land = smooth((c.hold - D_LAND + 0.16) / 0.2) * (1 - smooth((c.hold - D_LAND - 0.1) / 0.32))
        add(o, 'hpH', (-0.036 * wind - 0.048 * land) * k)
        add(o, 'wt', -0.5 * wind * k)
      }
      if (c.hold <= D_SPIN) return
      const t = c.hold + late - D_SPIN
      turnInPlace(t, o, { turns: 1, seconds: D_SPIN_S, lift: 0.026 })
      // Spotting, as in `show`: the head stays on the viewer, whips round, and
      // is waiting when the body arrives.
      if (t < D_SPIN_S) {
        const body = Math.PI * 2 * t / D_SPIN_S
        const whip = smooth((body - 1.25) / 2.6)
        const rel = Math.max(-1.25, Math.min(1.25, (1 - whip) * -body + whip * (Math.PI * 2 - body)))
        add(o, 'hdY', rel * 0.62); add(o, 'nkY', rel * 0.3); add(o, 'chY', rel * 0.08)
      }
    },
  },

  // She notices the camera and comes right up to it: peers in, taps the glass
  // once, sees the picture jump, taps it twice more, then takes the frame in
  // both hands, tips it one way and the other, gives it a shake and lets go.
  camera: {
    antic: CAM_ANTIC, retract: 1.05, handSpeed: 3.4, lag: { head: 0.04 },
    camera: (c) => {
      const t = c.hold
      if (t < CAM_LEAN + 0.05 || t > CAM_GO + 0.35) return null
      // The picture answers a touch, never the other way round. The numbers
      // are large because the camera's spring only takes a quarter of a knock.
      const jolt = (i: number) => knock(t, CAM_TAPS[i]! + CAM_TOUCH + CAM_REACTS, 0.03, 0.2)
      const a = jolt(0), b = jolt(1), d = jolt(2)
      const off = knock(t, CAM_GO + 0.08, 0.04, 0.24)
      const held = between(t, CAM_GRAB, CAM_GO, 0.2)
      camShot.push = 0.62 + held * 0.02 - (a + b + d) * 0.1 - off * 0.12
      camShot.y = 0.62
      camShot.x = (a - b + d) * 0.045 + camShake(t) * 0.05
      camShot.roll = (a - b + d) * 0.07 + tilt(t) * 0.21 + camShake(t) * 0.12 - off * 0.08
      camShot.orbit = 0
      return camShot
    },
    face: (c) => {
      const t = c.hold
      if (t < CAM_LEAN + 0.15) return 'surprised'
      if (t > CAM_TAPS[0]! + 0.28 && t < CAM_TAPS[0]! + 0.7) return 'surprised'
      return t > CAM_TAPS[1]! - 0.15 ? 'happy' : null
    },
    // Something over there... and then the lens, and she never lets go of it.
    gaze: (c) => (c.t < 0.2 ? [0.3, -0.08] : [0, 0]),
    keys: [
      // Oh! Her head comes up and tips, and her hands come apart.
      { t: CAM_LOOK, hold: CAM_LEAN, pose: {
        ...R({ hx: 0.14, hy: -0.5, hz: 0.5, px: 0.8, py: -0.8, pz: -0.3, fx: -0.1, tw: 0.5, ...HAND.RELAXED }),
        ...L({ hx: 0.26, hy: -0.62, hz: 0.36, px: 0.9, py: -0.4, pz: -0.5, fx: 0, tw: 0.3, ...HAND.RELAXED }),
        hdR: 0.14, nkR: 0.05, hdP: -0.05, chP: -0.02, spP: 0.01, wt: 0.4, hpX: 0.006 } },
      // Right up to the lens, bent from the hips: one finger up beside her
      // cheek, the other hand drawn in to her chest. (Not on her hip: bent
      // this far, the elbow goes through the twin-tail.)
      { t: 0.85, hold: CAM_REACH - CAM_IN, via: { l: [0.2, -0.4, 0.46] }, pose: {
        ...R({ hx: 0.19, hy: 0.25, hz: 0.74, px: 0.9, py: -1, pz: -0.1, fx: -0.05, tw: 0.55, ...HAND.POINT }),
        ...L({ hx: -0.1, hy: -0.22, hz: 0.43, px: 0.7, py: -1, pz: 0, fx: 0.15, tw: 0.6, ...HAND.RELAXED, ix: 0.45, md: 0.55, rg: 0.62, lt: 0.68 }),
        spP: 0.2, chP: 0.15, hpZ: -0.012, hpP: 0.08, hdP: -0.27, nkP: -0.1, hdR: -0.12, nkR: -0.04, wt: 0.45, hpX: 0.01, hpR: -0.05, lfHeel: 0, rfHeel: 0.1 } },
      // Both hands out to the edges of the picture.
      { t: 0.6, hold: CAM_GO - CAM_GRAB, via: { l: [0.5, -0.35, 0.4] }, pose: {
        ...R({ hx: 0.14, hy: 0.31, hz: 0.8, px: 0.8, py: -1, pz: -0.1, fx: -0.7, tw: 0.7, ...HAND.OPEN, sp: 0.4, ix: 0.25, md: 0.3, rg: 0.35, lt: 0.4 }),
        ...L({ hx: 0.17, hy: 0.35, hz: 0.8, px: 0.8, py: -1, pz: -0.1, fx: -0.7, tw: 0.7,...HAND.OPEN, sp: 0.4, ix: 0.2, md: 0.25, rg: 0.3, lt: 0.35 }),
        spP: 0.2, chP: 0.14, hpZ: -0.01, hpP: 0.07, hdP: -0.26, nkP: -0.09, hdR: 0, nkR: 0, wt: 0, hpX: 0, hpR: 0, rfHeel: 0.12 } },
      // Lets go and stands back, hands still up, pleased with herself.
      { t: 0.55, hold: 0.75, pose: {
        ...R({ hx: 0.32, hy: -0.22, hz: 0.42, px: 0.8, py: -0.9, pz: -0.3, fx: -0.3, tw: 0.6, ...HAND.OPEN, sp: 0.5 }),
        ...L({ hx: 0.38, hy: -0.36, hz: 0.38, px: 0.8, py: -0.9, pz: -0.3, fx: -0.2, tw: 0.5, ...HAND.OPEN, sp: 0.4 }),
        spP: -0.01, chP: -0.03, hpZ: 0, hpP: 0, hdP: 0, nkP: 0, hdR: 0.15, nkR: 0.05, wt: 0.6, hpX: 0.01, hpR: -0.06, rfHeel: 0 } },
    ],
    add(c, o) {
      const t = c.hold
      // The start of surprise: a breath in, shoulders up.
      const oh = knock(t, -0.12, 0.14, 0.5)
      add(o, 'lsh', oh * 0.25); add(o, 'rsh', oh * 0.25); add(o, 'hpH', oh * 0.003)
      for (const at of CAM_TAPS) {
        const k = camTap(t, at)
        add(o, 'rhz', k * 0.26); add(o, 'rhx', -k * 0.09); add(o, 'rhy', k * 0.15); add(o, 'rfx', -k * 0.12); add(o, 'chY', k * 0.05); add(o, 'hdP', k * 0.03)
      }
      // The first one works: she starts back from it, then tips her head at it.
      const start = knock(t, CAM_TAPS[0]! + 0.26, 0.1, 0.5)
      add(o, 'hdP', -start * 0.09); add(o, 'chP', -start * 0.06); add(o, 'rhz', -start * 0.16); add(o, 'lsh', start * 0.15); add(o, 'rsh', start * 0.15)
      const peer = between(t, CAM_TAPS[0]! + 0.55, CAM_REACH, 0.25)
      add(o, 'hdR', peer * 0.28); add(o, 'nkR', peer * 0.06); add(o, 'chR', peer * 0.03)
      // The frame in her hands: one goes up as the other goes down, her head
      // and shoulders with them, and her weight over the low side.
      const k = tilt(t - CAM_CARRY)
      add(o, 'rhy', -k * 0.13); add(o, 'lhy', k * 0.13)
      add(o, 'hdR', k * 0.15); add(o, 'chR', k * 0.06); add(o, 'spR', k * 0.04); add(o, 'wt', -k * 0.4); add(o, 'hpX', -k * 0.008)
      const q = camShake(t - 0.03)
      add(o, 'rhx', -q * 0.05); add(o, 'lhx', q * 0.05); add(o, 'rhy', -q * 0.05); add(o, 'lhy', q * 0.05); add(o, 'hdR', -q * 0.05)
      // Pleased with herself: a small bounce as she straightens up.
      const bob = knock(t, CAM_BACK + 0.05, 0.12, 0.25)
      add(o, 'hpH', -bob * 0.006); add(o, 'rhy', bob * 0.05); add(o, 'lhy', bob * 0.04)
    },
    direct(c, o) {
      // One step toward the lens, and home again as she lets go.
      // Cut off, this runs on with c.hold stopped at the cut: `late` is how
      // long ago, and the foot goes home from wherever it had got to.
      const late = Math.max(0, c.t - CAM_FIRST - c.hold)
      if (c.hold >= CAM_GO) { step(c.hold + late - CAM_GO - 0.12, o, 'r', camStepBack); return }
      const t = c.hold - CAM_LEAN - 0.1
      if (late < 1e-3 || t <= 0) { step(t, o, 'r', camStep); return }
      const got = smooth((t / camStep.seconds - 0.2) / 0.6)
      step(late, o, 'r', { ...camStepBack, from: [camStep.to[0] * got, camStep.to[1] * got] })
    },
  },
}
