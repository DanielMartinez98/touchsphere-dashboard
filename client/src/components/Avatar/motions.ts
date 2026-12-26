import type { Pose } from './rig'

// ── What she does with her body ──────────────────────────────────────────────
//
// Everything here is data for the rig (rig.ts): where the hands go, how the
// fingers curl, how the torso and hips sit. No bone names and no axes, so the
// same library drives any humanoid VRM, and a pose reads like a stage direction.
//
// Units: a hand target is relative to its own shoulder joint, in arm lengths,
// with x OUTWARD from the body (so one set of numbers serves both arms), y up,
// z toward the viewer. Hip and foot offsets are fractions of her height. Angles
// are radians: P pitch (+ bends forward), Y yaw (+ turns to her left), R roll
// (+ leans to her left).
//
// Pose keys, per side l/r:  hx hy hz  hand target · px py pz  elbow direction
//   fx wrist flex (+ toward the palm) · dv wrist deviation · tw forearm twist
//   th ix md rg lt  finger curls (0 straight, 1 fist) · sp finger spread
//   sh shoulder shrug · shF shoulder forward · fX fH fZ foot offset · fP ankle
// Torso: sp* spine, ch* chest, nk* neck, hd* head (each P/Y/R) · hpX hpH hpZ
//   hips offset · hpP hpY hpR hips rotation · rootH / rootYaw the whole body.

export const lerp = (a: number, b: number, t: number) => a + (b - a) * t
const smooth = (x: number) => { const c = Math.max(0, Math.min(1, x)); return c * c * (3 - 2 * c) }

/** Both arms, with per-side overrides. */
function arms(both: Pose, l: Pose = {}, r: Pose = {}): Pose {
  const out: Pose = {}
  for (const [k, v] of Object.entries(both)) { out['l' + k] = v; out['r' + k] = v }
  for (const [k, v] of Object.entries(l)) out['l' + k] = v
  for (const [k, v] of Object.entries(r)) out['r' + k] = v
  return out
}
const side = (s: 'l' | 'r', p: Pose): Pose => Object.fromEntries(Object.entries(p).map(([k, v]) => [s + k, v]))

/** A relaxed hand: fingers loosely curled, the little finger most. */
const RELAXED = { th: 0.25, ix: 0.22, md: 0.3, rg: 0.38, lt: 0.45, sp: 0.15 }
const OPEN    = { th: 0.05, ix: 0.02, md: 0.02, rg: 0.04, lt: 0.06, sp: 0.9 }
const FIST    = { th: 0.7, ix: 0.95, md: 1.0, rg: 1.0, lt: 1.0, sp: 0 }
const PEACE   = { th: 0.85, ix: -0.05, md: -0.05, rg: 1.05, lt: 1.05, sp: 2.6 }
const POINT   = { th: 0.75, ix: -0.05, md: 1.0, rg: 1.05, lt: 1.05, sp: 0 }
const GUN     = { th: -0.1, ix: -0.05, md: 1.0, rg: 1.05, lt: 1.05, sp: 0 }
/** Hand on the hip: knuckles in, elbow out. */
const HAND_ON_HIP = { hx: 0.1, hy: -0.52, hz: -0.02, px: 1, py: -0.1, pz: -0.2, fx: -0.55, tw: 0.4, ...FIST, th: 0.4 }

// ── Base stances ─────────────────────────────────────────────────────────────
// What she does when nobody asked for anything. These are blended into one
// another as the state changes (idle → listening → speaking), so each is a
// full stance; the life on top (breathing, sway, beats) is added after.

/** Standing at ease: arms down, hands clear of the flared skirt. */
export const STANCE_IDLE: Pose = {
  ...arms({ hx: 0.3, hy: -0.92, hz: 0.07, px: 0.25, py: -0.2, pz: -1, fx: 0.12, ...RELAXED }),
  spP: 0.02,
}

/** Listening: leaning in a touch, hands loosely together in front, head tilted. */
export const STANCE_LISTEN: Pose = {
  ...arms({ hx: -0.16, hy: -0.72, hz: 0.4, px: 0.6, py: -0.5, pz: -0.6, fx: 0.35, tw: 0.5,
    th: 0.45, ix: 0.6, md: 0.65, rg: 0.7, lt: 0.75, sp: 0 }),
  spP: 0.04, chP: 0.04, hdR: 0.09, hdP: 0.04,
}

/** Talking: forearms up and open, palms half up — ready to gesture. */
export const STANCE_SPEAK: Pose = {
  ...arms({ hx: 0.2, hy: -0.66, hz: 0.42, px: 0.5, py: -0.6, pz: -0.6, fx: 0.05, tw: -0.5, ...RELAXED, sp: 0.4 }),
  spP: 0.02, chP: -0.01,
}

/** Rest mode: hands clasped behind her back — off duty, still friendly. */
export const STANCE_REST: Pose = {
  ...arms({ hx: -0.06, hy: -0.84, hz: -0.26, px: 0.5, py: -0.3, pz: 0.3, fx: 0.15, tw: 0.4, ...RELAXED }),
  spP: -0.01, chP: -0.02, hdR: 0.04,
}

/** Breathing, weight shift, arm sway and head drift, added onto any stance.
 *  `calm` (0..1) slows and softens it, for rest mode. */
export function idleLife(t: number, out: Pose, calm: number) {
  const rate = lerp(1, 0.75, calm)
  // Two out-of-sync sines so the weight shift drifts like someone settling,
  // rather than ticking like a metronome.
  const shift = Math.sin(t * 0.22 * rate) * 0.7 + Math.sin(t * 0.11 * rate + 0.6) * 0.3
  add(out, 'hpX', shift * 0.011)
  add(out, 'hpR', -shift * 0.04)
  add(out, 'hpH', -0.003 - Math.abs(shift) * 0.005)  // a soft knee on the loaded leg
  add(out, 'spR', shift * 0.035)                      // the spine counters the hips…
  add(out, 'chR', shift * 0.015)
  add(out, 'hdR', -shift * 0.03)                      // …and the head stays level-ish
  // Breathing: the chest rises and the shoulders lift with it. Visible on
  // purpose — it is most of what sells "alive" on a still figure.
  const breath = Math.sin(t * (Math.PI * 2 / 4.2) * rate)
  add(out, 'chP', -breath * 0.018)
  add(out, 'lsh', breath * 0.02); add(out, 'rsh', breath * 0.02)
  // The arms swing a hair, out of phase with each other.
  add(out, 'lhz', Math.sin(t * 0.5) * 0.02); add(out, 'rhz', Math.sin(t * 0.5 + 1.7) * 0.02)
  add(out, 'lhx', Math.sin(t * 0.37 + 0.4) * 0.012); add(out, 'rhx', Math.sin(t * 0.41 + 2.1) * 0.012)
  // A slow look-around that never repeats.
  add(out, 'hdY', Math.sin(t * 0.19) * 0.035 + Math.sin(t * 0.077) * 0.02)
  add(out, 'hdP', Math.sin(t * 0.31) * 0.018)
}

/** While she talks: the hands bob with the voice's energy, the head nods on
 *  the stresses. `level` is the mouth envelope, `accent` its rise above a slow
 *  average (a syllable stress). */
export function talkLife(t: number, out: Pose, level: number, accent: number, amount: number) {
  if (amount <= 0) return
  const a = amount
  add(out, 'rhy', (level * 0.07 + Math.sin(t * 2.3) * 0.02) * a)
  add(out, 'lhy', (level * 0.045 + Math.sin(t * 1.7 + 1) * 0.02) * a)
  add(out, 'rhx', Math.sin(t * 0.9) * 0.05 * a)
  add(out, 'lhx', Math.sin(t * 0.7 + 2) * 0.04 * a)
  add(out, 'rtw', -level * 0.25 * a)
  add(out, 'hdP', accent * 0.12 * a)
  add(out, 'nkP', accent * 0.05 * a)
  add(out, 'hdY', Math.sin(t * 0.6) * 0.05 * a)
  add(out, 'spY', Math.sin(t * 0.45) * 0.03 * a)
}

export function add(p: Pose, k: string, v: number) { p[k] = (p[k] ?? 0) + v }

// ── Gestures ─────────────────────────────────────────────────────────────────
// A gesture is a few keyframed poses over its duration (keys it doesn't name
// stay with the stance underneath), an optional additive wiggle on top (the
// wave itself, a nod), and an optional face. The whole thing fades in and out
// over the stance with `attack`/`release`, so it always starts and lands at
// whatever she was doing.

export interface Gesture {
  duration: number
  keys: { t: number; pose: Pose }[]
  /** Additive extras at progress p, already scaled by the fade weight w. */
  add?: (p: number, w: number, out: Pose) => void
  /** Face cue held while it plays (unless the model asked for another). */
  face?: string
  /** Where her eyes go, as an offset in screen-ish units (x right, y up). */
  gaze?: (p: number) => [number, number]
  attack?: number
  release?: number
}

/** Fade weight at progress p. */
export function envelope(g: Gesture, p: number): number {
  const a = g.attack ?? 0.18, r = g.release ?? 0.22
  return smooth(p / a) * smooth((1 - p) / r)
}

/** The gesture's pose at progress p, over `base`. Returns the keys it touches. */
export function evalGesture(g: Gesture, p: number, base: Pose, out: Pose): void {
  const w = envelope(g, p)
  const keys = g.keys
  if (keys.length) {
    let i = 0
    while (i < keys.length - 1 && p >= keys[i + 1]!.t) i++
    const k0 = keys[i]!, k1 = keys[Math.min(i + 1, keys.length - 1)]!
    const span = k1.t - k0.t
    const f = p <= k0.t ? 0 : span > 0 ? smooth((p - k0.t) / span) : 1
    const names = new Set([...Object.keys(k0.pose), ...Object.keys(k1.pose)])
    for (const n of names) {
      const b = base[n] ?? 0
      const v = lerp(k0.pose[n] ?? b, k1.pose[n] ?? b, f)
      out[n] = lerp(b, v, w)
    }
  }
  g.add?.(p, w, out)
}

const hold = (pose: Pose, from = 0.2, to = 0.8) => [{ t: from, pose }, { t: to, pose }]

export const GESTURES: Record<string, Gesture> = {
  // Right hand up beside her head, open, waving from the wrist and elbow.
  wave: {
    duration: 2.3, face: 'happy',
    keys: hold({ ...side('r', { hx: 0.38, hy: 0.42, hz: 0.18, px: 1, py: -0.7, pz: -0.25, fx: -0.15, tw: 0.2, ...OPEN }),
      hdR: -0.08, chR: 0.03, spR: 0.02 }, 0.18, 0.86),
    add(p, w, o) {
      const s = Math.sin(p * Math.PI * 2 * 3.2)
      add(o, 'rhx', s * 0.1 * w)
      add(o, 'rdv', s * 0.35 * w)
    },
  },
  nod: {
    duration: 1.1, attack: 0.1, release: 0.2, keys: [],
    add(p, w, o) {
      const s = Math.sin(p * Math.PI * 3)
      add(o, 'hdP', s * 0.18 * w); add(o, 'nkP', s * 0.07 * w)
    },
  },
  shake: {
    duration: 1.2, attack: 0.1, release: 0.2, keys: [],
    add(p, w, o) {
      const s = Math.sin(p * Math.PI * 4)
      add(o, 'hdY', s * 0.26 * w); add(o, 'nkY', s * 0.08 * w)
    },
  },
  // A polite bow from the hips, hands together in front.
  bow: {
    duration: 2.2, face: 'happy', attack: 0.25, release: 0.3,
    keys: hold({ ...arms({ hx: -0.2, hy: -0.86, hz: 0.24, px: 0.5, py: -0.3, pz: -0.6, fx: 0.2, ...RELAXED }),
      spP: 0.3, chP: 0.16, nkP: 0.1, hdP: 0.12, hpZ: -0.025, hpH: -0.004 }, 0.3, 0.62),
  },
  // Both fists up in a V and two little hops.
  cheer: {
    duration: 1.9, face: 'excited',
    keys: hold({ ...arms({ hx: 0.4, hy: 0.84, hz: 0.14, px: 1, py: -0.3, pz: -0.4, fx: 0.1, tw: 0.3, ...FIST }),
      hdP: -0.12, chP: -0.05 }, 0.15, 0.85),
    add(p, w, o) {
      const s = Math.sin((p - 0.15) / 0.7 * Math.PI * 4)
      if (p < 0.15 || p > 0.85) return
      if (s < 0) add(o, 'hpH', s * 0.022 * w)          // knees bend into the hop…
      else { add(o, 'rootH', s * 0.028 * w); add(o, 'lfP', s * 0.3 * w); add(o, 'rfP', s * 0.3 * w) }   // …and up
    },
  },
  // Hand to her chin, the other arm folded under its elbow, eyes up and aside.
  think: {
    duration: 3.0,
    keys: hold({
      ...side('r', { hx: -0.3, hy: -0.02, hz: 0.42, px: 0.2, py: -1, pz: 0.15, fx: 0.5, tw: -0.4, th: 0.5, ix: 0.3, md: 0.75, rg: 0.85, lt: 0.9 }),
      ...side('l', { hx: -0.14, hy: -0.52, hz: 0.36, px: 0.3, py: -1, pz: -0.2, fx: 0.15, tw: 0.2, ...RELAXED }),
      hdR: 0.12, hdP: 0.04, hdY: 0.12, spP: 0.02,
    }, 0.22, 0.82),
    gaze: () => [0.55, 0.45],
  },
  // A real jump: crouch, spring, arms up, land soft.
  jump: {
    duration: 1.6, face: 'excited', attack: 0.08, release: 0.15,
    keys: [
      { t: 0.25, pose: { ...arms({ hx: 0.25, hy: -0.75, hz: -0.35, ...RELAXED }), hpH: -0.05, spP: 0.14, hdP: -0.05, rootH: 0 } },
      { t: 0.42, pose: { ...arms({ hx: 0.3, hy: 0.2, hz: 0.45, ...OPEN }), hpH: 0, spP: -0.04, rootH: 0.06, lfP: 0.5, rfP: 0.5 } },
      { t: 0.55, pose: { ...arms({ hx: 0.4, hy: 0.55, hz: 0.25, ...OPEN }), hpH: 0, spP: -0.05, rootH: 0.075, lfP: 0.45, rfP: 0.45, hdP: -0.12 } },
      { t: 0.7, pose: { ...arms({ hx: 0.4, hy: -0.4, hz: 0.25, ...RELAXED }), hpH: -0.035, spP: 0.1, rootH: 0 } },
      { t: 0.85, pose: { hpH: -0.006, rootH: 0 } },
    ],
  },
  // Peace sign beside her eye, a wink, head tilted to it, other hand on her hip.
  peace: {
    duration: 2.5, face: 'wink',
    keys: hold({
      ...side('r', { hx: 0.2, hy: 0.25, hz: 0.36, px: 1, py: -0.7, pz: -0.1, fx: -0.1, tw: 0.7, ...PEACE }),
      ...side('l', HAND_ON_HIP),
      hdR: -0.14, nkR: -0.04, hpX: -0.012, hpR: 0.05, spR: -0.04,
    }, 0.2, 0.82),
  },
  // Her signature: right arm straight up pointing at the sky, hand on hip.
  pose: {
    duration: 2.8, face: 'excited',
    keys: hold({
      ...side('r', { hx: 0.2, hy: 0.9, hz: 0.1, px: 1, py: 0, pz: -0.3, fx: -0.1, tw: 0.3, ...POINT }),
      ...side('l', HAND_ON_HIP),
      hpX: 0.014, hpR: -0.06, spR: 0.05, chR: 0.03, hdR: -0.1, hdP: -0.08,
      rfX: 0.02, rfZ: 0.025,
    }, 0.2, 0.82),
  },
  // A full turn-around so you see the whole outfit — the hair swings out with it.
  show: {
    duration: 3.4, face: 'happy', attack: 0.12, release: 0.15,
    keys: hold({ ...arms({ hx: 0.48, hy: -0.75, hz: 0.12, px: 0.6, py: -0.5, pz: -0.6, ...OPEN, fx: -0.2 }), hdP: -0.05 }, 0.12, 0.85),
    add(p, _w, o) { o['rootYaw'] = smooth((p - 0.12) / 0.7) * Math.PI * 2 },
  },
  // Finger-gun at the viewer, two recoils, a wink.
  shoot: {
    duration: 1.9, face: 'wink',
    keys: hold({
      ...side('r', { hx: 0.78, hy: 0.12, hz: 0.58, px: 0.6, py: -0.8, pz: -0.2, fx: 0, tw: 1.2, ...GUN }),
      ...side('l', HAND_ON_HIP),
      hdR: -0.06, spY: 0.1, chY: 0.06, hdY: -0.1,
    }, 0.2, 0.85),
    add(p, w, o) {
      const k = Math.max(0, Math.sin((p - 0.35) * Math.PI * 6)) * (p > 0.35 && p < 0.7 ? 1 : 0)
      add(o, 'rhy', k * 0.1 * w); add(o, 'rfx', -k * 0.5 * w); add(o, 'hdP', -k * 0.04 * w)
    },
  },

  // ── Idle flourishes (never asked for; she does these on her own) ──────────
  lookAround: {
    duration: 4.2, attack: 0.2, release: 0.25,
    keys: [
      { t: 0.25, pose: { hdY: 0.38, nkY: 0.12, chY: 0.05 } },
      { t: 0.45, pose: { hdY: 0.38, nkY: 0.12, chY: 0.05 } },
      { t: 0.62, pose: { hdY: -0.3, nkY: -0.1, chY: -0.04 } },
      { t: 0.8, pose: { hdY: -0.3, nkY: -0.1, chY: -0.04 } },
    ],
    gaze: (p) => [p < 0.52 ? 0.9 : -0.8, 0.05],
  },
  hairTouch: {
    duration: 3.2, face: 'calm',
    keys: hold({ ...side('r', { hx: 0.02, hy: 0.28, hz: -0.04, px: 1, py: -0.5, pz: -0.1, fx: 0.35, tw: 0.6, ...RELAXED }),
      hdR: -0.1, hdP: 0.04 }, 0.25, 0.75),
    add(p, w, o) { add(o, 'rhy', Math.sin(p * Math.PI * 4) * 0.03 * w) },
  },
  stretch: {
    duration: 3.6, face: 'calm', attack: 0.3, release: 0.3,
    keys: hold({ ...arms({ hx: -0.02, hy: 0.88, hz: 0.06, px: 1, py: 0, pz: -0.2, fx: -0.6, tw: 1.2, ...OPEN }),
      spP: -0.06, chP: -0.08, hdP: -0.12, rootH: 0.006, lfP: 0.2, rfP: 0.2 }, 0.3, 0.65),
  },
  sway: {
    duration: 4.0, attack: 0.15, release: 0.2, keys: [],
    add(p, w, o) {
      const s = Math.sin(p * Math.PI * 4)
      add(o, 'hpX', s * 0.014 * w); add(o, 'hpR', -s * 0.06 * w)
      add(o, 'spR', s * 0.05 * w); add(o, 'hdR', s * 0.08 * w)
      add(o, 'hpH', -Math.abs(s) * 0.006 * w)
    },
  },
  // ── While talking: small, unrequested emphasis ────────────────────────────
  explain: {
    duration: 1.8, attack: 0.25, release: 0.35,
    keys: hold(side('r', { hx: 0.42, hy: -0.5, hz: 0.45, px: 0.7, py: -0.6, pz: -0.4, tw: -1.0, fx: -0.15, ...OPEN, sp: 0.5 }), 0.3, 0.6),
  },
  offer: {
    duration: 1.8, attack: 0.25, release: 0.35,
    keys: hold({ ...arms({ hx: 0.48, hy: -0.55, hz: 0.42, px: 0.7, py: -0.6, pz: -0.4, tw: -1.0, fx: -0.1, ...OPEN, sp: 0.5 }), chP: -0.03 }, 0.3, 0.6),
  },
  tilt: {
    duration: 1.6, attack: 0.3, release: 0.3,
    keys: hold({ hdR: 0.14, nkR: 0.04, hdP: 0.04 }, 0.3, 0.65),
  },
}

/** Flourishes she picks from on her own while idle, with relative weights. */
export const IDLE_ACTIONS: [string, number][] = [['lookAround', 3], ['sway', 2], ['hairTouch', 2], ['stretch', 1]]
/** Small emphasis gestures sprinkled in while she talks. */
export const TALK_ACTIONS: [string, number][] = [['explain', 3], ['offer', 2], ['tilt', 2], ['nod', 2]]

export function pick(list: [string, number][]): string {
  const total = list.reduce((s, [, w]) => s + w, 0)
  let r = Math.random() * total
  for (const [n, w] of list) { if ((r -= w) <= 0) return n }
  return list[0]![0]
}
