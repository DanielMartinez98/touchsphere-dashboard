import type { BodyMetrics, Pose } from '../rig'

// ── The motion engine ────────────────────────────────────────────────────────
//
// Poses are data for the rig (rig.ts): where the hands go, how the fingers curl,
// how the torso and hips sit. This file turns poses into MOTION. Nothing here
// knows a bone name; the rules it applies are the ones in
// docs/avatar-animation-guide.md, and they are applied to every stance and
// gesture alike so no gesture has to remember them:
//
//   · every channel is driven through a damped spring, so nothing starts or
//     stops at once, hands overshoot and settle, and a gesture that cuts into
//     another keeps the body's velocity (no crossfade from a frozen pose);
//   · a gesture is timed PHASES in seconds (anticipation, keys with holds,
//     retract), and each body part runs on its own clock, a little later the
//     further out it is, so the torso arrives before the wrist and the fingers;
//   · hands travel on arcs about the shoulder, never straight lines, and are
//     kept out of the torso and the skirt unless a pose says it may touch;
//   · a hold is never frozen, hops are ballistic, and a turn is stepped.
//
// ── Authoring a gesture ──────────────────────────────────────────────────────
//
// POSE KEYS. A pose is a flat record of numbers; keys it does not name are left
// to whatever she was doing. Per side, prefixed l or r:
//   hx hy hz   hand target from its own shoulder, in arm lengths: x OUTWARD
//              (one set of numbers serves both arms), y up, z toward the viewer
//   px py pz   the direction the elbow points
//   fx dv tw   wrist flex (+ toward the palm), side bend, forearm twist
//   th ix md rg lt   finger curls (0 straight, 1 fist) · sp fan · vee index/middle V
//   sh shF     extra shoulder shrug / forward (the rig already lifts the
//              clavicle under a raised hand, and carries the hand with a shrug)
//   touch      1 = this hand may rest on the body (switches the keep-out off)
//   fX fH fZ   foot offset, fractions of her height (x outward) · fA the angle
//              the foot's spot is swung about the body (a step in a turn)
//   fY toe-out · fP ankle pitch (toes down +) · fHeel heel lift on the ball
//              (up on BOTH heels the rig raises the hips to match)
// Whole body:
//   sp* ch* nk* hd*   spine, chest, neck, head, each P pitch (+ forward),
//                     Y yaw (+ to her left), R roll (+ leaning to her left)
//   hpX hpH hpZ  hips offset in her own heading, fractions of height
//   hpP hpY hpR  hips rotation · wt weight (+1 on her left foot, −1 right)
//   rootH        the whole body off the floor (use hop()) · rootYaw spins the
//                model like a turntable: feet slide, so use turnInPlace()
// Build poses with arms(), side() and the HAND shapes below.
//
// A GESTURE, fully worked (a salute):
//
//   salute: {
//     antic: 0.14,              // 0.14 s going the other way first (automatic:
//                               //   15% of the first key, opposite in sign)
//     keys: [
//       // 0.36 s to bring the hand up, then stay 0.9 s. The hold is alive: the
//       // engine keeps breathing and a little drift under it.
//       { t: 0.36, hold: 0.9, pose: {
//           ...side('r', { hx: 0.25, hy: 0.38, hz: 0.3, px: 1, py: -0.3, pz: -0.3, tw: 0.9, ...HAND.OPEN, sp: 0 }),
//           hdR: -0.06, chR: 0.03, wt: 0.4 } },
//       // 0.18 s to flick the hand outward, hold 0.3 s. `via` is a point the
//       // hand passes through halfway, for a path the plain arc would not take.
//       { t: 0.18, hold: 0.3, ease: 'out', via: { r: [0.5, 0.5, 0.3] },
//         pose: side('r', { hx: 0.6, hy: 0.3, hz: 0.3, px: 1, py: -0.3, pz: -0.3, ...HAND.OPEN }) },
//     ],
//     retract: 0.6,             // seconds back to whatever stance is underneath
//     face: 'happy',            // held from the start until the retract; or a
//                               //   function of the clock for a face that changes
//     gaze: () => [0, 0],       // optional: where the eyes go, radians [yaw, pitch]
//     eyes: (c) => [bump, 0],   // optional lids, 0 open to 1 shut: one number for
//                               //   both, or [her left, her right] for a wink
//     mouth: (c) => ['aa', 0.6],// optional mouth shape; lip-sync wins while she speaks
//     leek: (c) => 1,           // optional: the leek in her hand, 0..1 (see FLOURISHES.leek)
//     prop: { name: 'phone', show: (c) => 1 },  // optional: a built prop, 'phone' or 'console' (props.ts, acts.ts)
//     lights: (c) => 1,         // optional: the party lights, 0..1 (stage.ts)
//     retractVia: { r: [0.5, 0, 0.3] },  // optional: a point the hand passes going home
//     add(c, o) {               // optional: extra motion on top, through the springs.
//       if (c.hold > 0) add(o, 'rdv', Math.sin(c.hold * 9) * 0.1 * c.w)   // c.w fades it in and out
//     },
//   }
//
// Its length is derived (gestureDuration): 0.14 + 0.36 + 0.9 + 0.18 + 0.3 + 0.6,
// plus the 0.14 s the fingers run behind. What you do NOT write: easing between
// keys, overshoot and settle (the springs), the order parts arrive in (the
// per-group lag, `lag` to override), the hand's arc, the return to the stance.
// For feet off the floor write `direct` instead of `add` (it bypasses the
// springs so timing is exact) and call hop() or turnInPlace() in it: see
// `jump` and `show` in gestures.ts.
//
// What you also get without writing it:
//   · The way home. A hand coming down from above the shoulder to a stance in
//     front, or passing between front and behind the hips, swings out past the
//     body by itself (exitVia), in a retract and in a stance change alike.
//   · Breathing and postural sway are added AFTER the gesture, so a channel a
//     gesture owns for seconds still breathes.
//   · The other hand. Any gesture plays mirrored under its name plus `L`
//     (`yawnL`, gestureNamed in index.ts): write one side only.
//
// Three things that will surprise you otherwise:
//   · Hands are placed in the CHEST's frame. When the torso bends or turns,
//     the hands go with it; in a bow "in front of the skirt" needs a larger hz.
//   · A hand's goal never travels faster than HAND_SPEED (about 1.6 m/s), so a
//     long move given a short `t` arrives late instead of popping. Give long
//     moves 0.6 s or more, or set `handSpeed` on a gesture that must be fast.
//   · The 0.36 s in the salute suits its short path. A hand from her side to
//     above her head is three times as far.

export type { Pose }

export const lerp = (a: number, b: number, t: number) => a + (b - a) * t
export const clamp01 = (x: number) => (x < 0 ? 0 : x > 1 ? 1 : x)
export const smooth = (x: number) => { const c = clamp01(x); return c * c * (3 - 2 * c) }

export type Ease = 'inOut' | 'in' | 'out' | 'linear'
const EASE: Record<Ease, (x: number) => number> = {
  inOut: smooth,
  in: (x) => x * x,
  out: (x) => 1 - (1 - x) * (1 - x),
  linear: (x) => x,
}

export function add(p: Pose, k: string, v: number) { p[k] = (p[k] ?? 0) + v }

// ── Noise ────────────────────────────────────────────────────────────────────
// Smooth value noise, −1..1, about one wiggle per unit of t. This is what
// drift is made of instead of sines: a sine repeats, and a repeat is spotted.
const hash = (n: number) => { const x = Math.sin(n * 127.1 + 311.7) * 43758.5453; return x - Math.floor(x) }
export function noise(t: number, seed = 0): number {
  const i = Math.floor(t), f = t - i
  const u = f * f * (3 - 2 * f)
  return lerp(hash(i + seed * 57.3), hash(i + 1 + seed * 57.3), u) * 2 - 1
}
/** Two layers of noise at unrelated rates. */
export const drift = (t: number, seed = 0) => noise(t, seed) * 0.7 + noise(t * 2.3 + 11.1, seed + 7) * 0.3

// ── Building poses ───────────────────────────────────────────────────────────

/** Both arms, with per-side overrides. */
export function arms(both: Pose, l: Pose = {}, r: Pose = {}): Pose {
  const out: Pose = {}
  for (const [k, v] of Object.entries(both)) { out['l' + k] = v; out['r' + k] = v }
  for (const [k, v] of Object.entries(l)) out['l' + k] = v
  for (const [k, v] of Object.entries(r)) out['r' + k] = v
  return out
}
export const side = (s: 'l' | 'r', p: Pose): Pose => Object.fromEntries(Object.entries(p).map(([k, v]) => [s + k, v]))

/** Hand shapes. RELAXED is loosely curled, the little finger most. */
export const HAND = {
  RELAXED: { th: 0.25, ix: 0.22, md: 0.3, rg: 0.38, lt: 0.45, sp: 0.15, vee: 0 },
  OPEN:    { th: 0.05, ix: 0.02, md: 0.02, rg: 0.04, lt: 0.06, sp: 0.9, vee: 0 },
  FIST:    { th: 0.7, ix: 0.95, md: 1.0, rg: 1.0, lt: 1.0, sp: 0, vee: 0 },
  PEACE:   { th: 0.85, ix: -0.04, md: -0.04, rg: 1.05, lt: 1.05, sp: 0, vee: 0.42 },
  POINT:   { th: 0.75, ix: -0.04, md: 1.0, rg: 1.05, lt: 1.05, sp: 0, vee: 0 },
  GUN:     { th: -0.08, ix: -0.04, md: 1.0, rg: 1.05, lt: 1.05, sp: 0, vee: 0 },
  /** Closed round a handle (the leek): the artist's own 'Hold Negi' hand. */
  HOLD:    { th: 0.55, ix: 0.78, md: 0.8, rg: 0.86, lt: 0.9, sp: 0, vee: 0 },
} as const
/** Hand on the hip: knuckles in, elbow out. It rests on the body, so `touch`. */
export const HAND_ON_HIP = { hx: 0.1, hy: -0.52, hz: -0.02, px: 1, py: -0.1, pz: -0.2, fx: -0.55, tw: 0.4, ...HAND.FIST, th: 0.4, touch: 1 }

// ── Channel groups ───────────────────────────────────────────────────────────
// Each pose key belongs to a body part. The part decides how its spring feels
// (the guide's table: heavier and deader toward the root, looser toward the
// fingertips) and how far its clock runs behind in a gesture.

export const GROUPS = ['root', 'feet', 'torso', 'head', 'arm', 'wrist', 'fingers'] as const
export type Group = (typeof GROUPS)[number]

/** Spring per group: frequency in Hz, damping ratio (1 = no overshoot). */
const SPRING: Record<Group, [f: number, zeta: number]> = {
  root:    [2.4, 1.0],
  feet:    [4.0, 1.0],
  torso:   [2.6, 0.8],
  head:    [3.2, 0.7],
  arm:     [3.0, 0.65],
  wrist:   [3.6, 0.6],
  fingers: [5.0, 0.5],
}
/** Seconds each group's clock runs behind in a gesture (successive breaking of joints). */
const LAG: Record<Group, number> = { root: 0, feet: 0, torso: 0, head: 0.03, arm: 0.03, wrist: 0.09, fingers: 0.14 }

const SIDE_KEYS: Record<string, Group> = {
  hx: 'arm', hy: 'arm', hz: 'arm', px: 'arm', py: 'arm', pz: 'arm', sh: 'arm', shF: 'arm', touch: 'arm',
  fx: 'wrist', dv: 'wrist', tw: 'wrist',
  th: 'fingers', ix: 'fingers', md: 'fingers', rg: 'fingers', lt: 'fingers', sp: 'fingers', vee: 'fingers',
  fX: 'feet', fH: 'feet', fZ: 'feet', fA: 'feet', fY: 'feet', fP: 'feet', fHeel: 'feet',
}
const groupCache = new Map<string, number>()
function groupOf(key: string): number {
  let g = groupCache.get(key)
  if (g === undefined) {
    const sided = key[0] === 'l' || key[0] === 'r' ? SIDE_KEYS[key.slice(1)] : undefined
    const name: Group = sided ?? (/^(nk|hd)[PYR]$/.test(key) ? 'head' : /^(sp|ch|uc)[PYR]$/.test(key) ? 'torso' : 'root')
    g = GROUPS.indexOf(name)
    groupCache.set(key, g)
  }
  return g
}

// ── Springs ──────────────────────────────────────────────────────────────────
// One damped spring per channel, solved exactly for the step (Holden,
// "Spring-It-On"), so the motion is the same at 15 fps on the Pi as at 60.

class Springs {
  private index = new Map<string, number>()
  private keys: string[] = []
  private x: number[] = []
  private v: number[] = []
  private group: number[] = []
  private started = false
  // Per group, per frame: the step's coefficients.
  private w = GROUPS.map(g => 2 * Math.PI * SPRING[g][0])
  private z = GROUPS.map(g => SPRING[g][1])
  private e = new Float64Array(GROUPS.length)
  private c = new Float64Array(GROUPS.length)
  private s = new Float64Array(GROUPS.length)

  private slot(key: string): number {
    let i = this.index.get(key)
    if (i === undefined) {
      i = this.keys.length
      this.index.set(key, i)
      this.keys.push(key); this.x.push(0); this.v.push(0); this.group.push(groupOf(key))
    }
    return i
  }

  /** Move every channel toward `goal` (a missing key is a goal of 0) and write
   *  where each one is into `out`. */
  step(goal: Pose, dt: number, out: Pose) {
    for (const k in goal) this.slot(k)
    const n = this.keys.length
    if (!this.started) {
      // The first frame is where she already is: nothing to ease from.
      for (let i = 0; i < n; i++) { this.x[i] = goal[this.keys[i]!] ?? 0; this.v[i] = 0 }
      this.started = true
    } else if (dt > 0) {
      for (let g = 0; g < GROUPS.length; g++) {
        const w = this.w[g]!, z = this.z[g]!
        this.e[g] = Math.exp(-Math.min(z, 1) * w * dt)
        const wd = w * Math.sqrt(Math.max(0, 1 - z * z))
        this.c[g] = Math.cos(wd * dt); this.s[g] = Math.sin(wd * dt)
      }
      for (let i = 0; i < n; i++) {
        const g = this.group[i]!
        const w = this.w[g]!, z = this.z[g]!
        const goalV = goal[this.keys[i]!] ?? 0
        const j0 = this.x[i]! - goalV, v0 = this.v[i]!, e = this.e[g]!
        if (z >= 1) {
          // Critically damped.
          const j1 = v0 + j0 * w
          this.x[i] = e * (j0 + j1 * dt) + goalV
          this.v[i] = e * (v0 - j1 * w * dt)
        } else {
          // Under-damped: a decaying swing about the goal.
          const a = z * w, wd = w * Math.sqrt(1 - z * z)
          const B = (v0 + a * j0) / wd
          const c = this.c[g]!, s = this.s[g]!
          this.x[i] = goalV + e * (j0 * c + B * s)
          this.v[i] = e * (v0 * c - (a * B + j0 * wd) * s)
        }
      }
    }
    for (let i = 0; i < n; i++) out[this.keys[i]!] = this.x[i]!
  }
}

// ── Hand paths ───────────────────────────────────────────────────────────────

type Vec3 = [number, number, number]
/** How much of its length a hand's path gives up midway through a half-turn swing. */
const ARC_FOLD = 0.35
const va: Vec3 = [0, 0, 0], vb: Vec3 = [0, 0, 0], vo: Vec3 = [0, 0, 0]

/** From hand position a to b at u, into vo: the direction turns about the
 *  shoulder and the length changes evenly, so the hand swings round instead of
 *  cutting through (or past the shoulder joint, where the arm folds up and the
 *  elbow whips). With a via point, a curve through it at the halfway mark. */
function arc(a: Vec3, b: Vec3, u: number, via: Vec3 | undefined) {
  if (via) {
    const k = 2 * u * (1 - u), p = (1 - u) * (1 - u), q = u * u
    for (let i = 0; i < 3; i++) vo[i] = p * a[i]! + k * (2 * via[i]! - (a[i]! + b[i]!) / 2) + q * b[i]!
    return
  }
  const la = Math.hypot(a[0], a[1], a[2]), lb = Math.hypot(b[0], b[1], b[2])
  const cos = la > 1e-4 && lb > 1e-4 ? (a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) / (la * lb) : 1
  const th = Math.acos(Math.max(-1, Math.min(1, cos)))
  if (th < 1e-3 || th > 3.0) {
    // Same direction (or dead opposite, where no arc is better than another).
    for (let i = 0; i < 3; i++) vo[i] = lerp(a[i]!, b[i]!, u)
    return
  }
  const sa = Math.sin((1 - u) * th) / Math.sin(th) / la, sb = Math.sin(u * th) / Math.sin(th) / lb
  // On a wide swing the elbow folds and the hand comes in on the way: nobody
  // raises a hand with a straight arm. It is also the shorter path.
  const len = lerp(la, lb, u) * (1 - ARC_FOLD * Math.sin(Math.PI * u) * th / Math.PI)
  for (let i = 0; i < 3; i++) vo[i] = (a[i]! * sa + b[i]! * sb) * len
}

/** Elbow directions blend as directions: normalised, so a long pole cannot
 *  outvote a short one and drag the elbow round early. */
function poleBlend(a: Vec3, b: Vec3, u: number) {
  const la = Math.hypot(a[0], a[1], a[2]) || 1, lb = Math.hypot(b[0], b[1], b[2]) || 1
  for (let i = 0; i < 3; i++) vo[i] = lerp(a[i]! / la, b[i]! / lb, u)
  const l = Math.hypot(vo[0], vo[1], vo[2])
  if (l > 1e-3) for (let i = 0; i < 3; i++) vo[i] = vo[i]! / l
  else for (let i = 0; i < 3; i++) vo[i] = a[i]! / la    // opposite poles: the rig keeps the plane
}

const HAND_KEYS = ['hx', 'hy', 'hz'] as const
const POLE_KEYS = ['px', 'py', 'pz'] as const
const SIDES = ['l', 'r'] as const

/** Keep a wrist out of her body. The torso is an ellipse about the midline
 *  that widens into the skirt below the waist; a hand inside it is slid out
 *  sideways along its own bearing, so a path from her side to behind her back
 *  goes round the hip rather than through it. `touch` on the pose lets go. */
function keepOut(p: Pose, s: 'l' | 'r', body: BodyMetrics) {
  const free = 1 - clamp01(p[s + 'touch'] ?? 0)
  if (free <= 0) return
  const hy = p[s + 'hy'] ?? 0
  const waist = -body.hipDrop + 0.2, hem = -body.hipDrop - 0.5
  const flare = clamp01((waist - hy) / (waist - hem))
  // Nothing above the shoulders: the head is the choreographer's to avoid.
  const on = 1 - smooth(hy / 0.2)
  if (on <= 0) return
  const margin = 0.07
  const a = (body.shoulderX * lerp(0.9, 1.9, flare) + margin) * on
  const b = (body.shoulderX * lerp(0.8, 1.8, flare) + margin) * on
  // Hands are placed in the chest's frame. When she bends forward her belly
  // and skirt swing into the space in front of that frame, so the ellipse
  // goes with them.
  // A bow from the hips carries the skirt with the chest and leaves the legs
  // standing, so only what is below the hips swings forward for that part.
  const cz = Math.sin((p['spP'] ?? 0) + (p['chP'] ?? 0)) * Math.max(0, -hy)
    + Math.sin(p['hpP'] ?? 0) * Math.max(0, -hy - body.hipDrop + 0.1)
  const mx = (p[s + 'hx'] ?? 0) + body.shoulderX, hz = p[s + 'hz'] ?? 0
  // A hand asked for in front of her stays in front, however far she bends.
  const mz = hz >= 0 ? Math.max(hz - cz, 0.02) : hz - cz
  const e = Math.hypot(mx / a, mz / b)
  if (e >= 1) return
  // Dead centre has no bearing: out to her own side.
  const k = e > 0.05 ? 1 / e : 0
  const ox = e > 0.05 ? mx * k : a, oz = mz * k
  p[s + 'hx'] = lerp(mx, ox, free) - body.shoulderX
  p[s + 'hz'] = lerp(mz, oz, free) + cz
}

/** The way home for a hand whose plain arc would cross her, into vVia; false
 *  when the plain arc will do. Two cases, and every gesture that ended in one
 *  had grown an extra key to steer round it:
 *   · up by her head, going to rest low in front: the arc swings it forward
 *     and down the middle, across her face and chest. It goes out past her
 *     own side instead, further out the higher it started;
 *   · between in front of her and beside or behind her: round the hip. */
const vVia: Vec3 = [0, 0, 0]
function exitVia(a: Vec3, b: Vec3): boolean {
  if (Math.max(a[0], b[0]) > 0.3) return false
  if (a[1] > 0.05 && b[1] < -0.4) {
    vVia[0] = Math.max(a[0], b[0]) + 0.2 + 0.3 * clamp01(a[1] / 0.6)
    vVia[1] = (a[1] + b[1]) / 2
    vVia[2] = Math.min(a[2], b[2], 0.12)
    return true
  }
  const front = Math.max(a[2], b[2]), back = Math.min(a[2], b[2])
  // (The same for a hand in front of the skirt that is going to hang at the
  // hip: straight there cuts the corner of the hip.)
  if (a[1] < -0.4 && b[1] < -0.4 && front > 0.15 && back < 0.06) {
    vVia[0] = Math.max(a[0], b[0], 0.2) + 0.12; vVia[1] = (a[1] + b[1]) / 2 + 0.06; vVia[2] = (front + back) / 2
    return true
  }
  return false
}

export type Via = { l?: Vec3; r?: Vec3 }

/** Every key of a and b blended at u into out, hands on arcs and elbows as
 *  directions. */
function blendPose(a: Pose, b: Pose, u: number, out: Pose, via?: Via): Pose {
  for (const k in a) out[k] = lerp(a[k]!, b[k] ?? 0, u)
  for (const k in b) if (!(k in a)) out[k] = b[k]! * u
  for (const s of SIDES) {
    for (const keys of [HAND_KEYS, POLE_KEYS]) {
      for (let i = 0; i < 3; i++) { va[i] = a[s + keys[i]!] ?? 0; vb[i] = b[s + keys[i]!] ?? 0 }
      if (keys === HAND_KEYS) arc(va, vb, u, via?.[s] ?? (exitVia(va, vb) ? vVia : undefined)); else poleBlend(va, vb, u)
      for (let i = 0; i < 3; i++) out[s + keys[i]!] = vo[i]!
    }
  }
  return out
}

// ── Gestures ─────────────────────────────────────────────────────────────────

export interface Key {
  pose: Pose
  /** Seconds to get here from the key before (or from the anticipation, or from
   *  whatever she was doing). */
  t: number
  /** Seconds to stay: a moving hold. */
  hold?: number
  /** How the travel is paced. Default 'inOut'; the springs soften all of them. */
  ease?: Ease
  /** A point each hand passes through halfway (shoulder-relative, arm lengths). */
  via?: Via
  /** Wait at the key before until the voice stresses a syllable, then go: the
   *  stroke lands on the word. Gives up waiting after 0.6 s. */
  onAccent?: boolean
}

/** What a gesture's own functions are told each frame. */
export interface GestureClock {
  /** Seconds since it started, and its whole length. */
  t: number
  dur: number
  /** How present it is, 0..1: rises over the travel to the first key, falls
   *  over the retract. Scale additive motion by it. */
  w: number
  /** Seconds since the first key was reached (negative before). */
  hold: number
  /** The voice: mouth level 0..1 and its rise above the running average. */
  level: number
  accent: number
}

export interface Gesture {
  /** Anticipation: seconds spent going the other way before the first key.
   *  A number is automatic (15% of the first key's change, opposite); or give
   *  the pose, or the amount. Small beats and nods need none. */
  antic?: number | { t: number; pose?: Pose; amount?: number }
  keys: Key[]
  /** Seconds to return to the stance underneath. */
  retract: number
  /** A point each hand passes through on the way back. Without one, a hand
   *  that is up by her head, or behind her back, goes home round her side on
   *  its own (exitVia), so this is only for a path that rule does not make. */
  retractVia?: Via
  /** Per-group clock offsets in seconds, over the defaults (LAG). */
  lag?: Partial<Record<Group, number>>
  /** Extra motion on top of the keys, through the springs (a wave's wiggle). */
  add?: (c: GestureClock, out: Pose) => void
  /** Extra motion added AFTER the springs, for timing that must be exact:
   *  hop() and turnInPlace(). It must end where it began (or a whole turn on). */
  direct?: (c: GestureClock, out: Pose) => void
  /** Seconds `add`/`direct` need when there are no keys to give it a length. */
  seconds?: number
  /** Fastest a hand may travel while it plays, arm lengths per second.
   *  Default HAND_SPEED; raise it for a throw that has to be fast. */
  handSpeed?: number
  /** Face cue. A name is held while it plays, until the retract; a function is
   *  asked every frame, so a face can come on at the hit and change (null =
   *  none just now). */
  face?: string | ((c: GestureClock) => string | null)
  /** A face that shuts the eyes is swapped for an open-eyed one unless this is set. */
  faceMayCloseEyes?: boolean
  /** Where her eyes go, radians [yaw + to her left, pitch + up]; null = the viewer. */
  gaze?: (c: GestureClock) => [number, number] | null
  /** Lids, 0 open .. 1 shut: closing the eyes on purpose. One number is both
   *  eyes; a pair is [her left, her right], which is how to wink. */
  eyes?: (c: GestureClock) => number | [left: number, right: number]
  /** A mouth shape of her own (a yawn, a hum): the vowel and how far, 0..1.
   *  Words win: it is ignored while she is speaking. */
  mouth?: (c: GestureClock) => [shape: Vowel, amount: number] | null
  /** The leek in her hand, 0 away .. 1 there. Only a model that has the prop
   *  shows it (this one's is a shape key per hand); the avatar plays something
   *  else when a gesture needs a leek the model lacks. Bring it out where the
   *  hand is hidden, since it appears rather than being picked up. */
  leek?: (c: GestureClock) => number
  /** Which hand holds it. Default her right; mirrored() swaps it. */
  leekHand?: 'l' | 'r'
  /** Something built for her to hold (props.ts): a phone in one hand, or a
   *  handheld console between both. `show` is 0 away .. 1 there; like the
   *  leek it appears, so bring it out where the hands are hidden. `hand` is
   *  the phone's (default her right; mirrored() swaps it). */
  prop?: { name: 'phone' | 'console'; hand?: 'l' | 'r'; show: (c: GestureClock) => number }
  /** The party lights (stage.ts), 0 off .. 1 up: the room goes dark and
   *  coloured beams sweep behind her. */
  lights?: (c: GestureClock) => number
  /** Where the camera wants to be while this plays (see Shot); null hands it
   *  back to the state's own framing. The avatar eases toward it on a spring,
   *  so return the destination, not a path. Keep moves small: the camera
   *  supports the gesture, it does not perform one. */
  camera?: (c: GestureClock) => Shot | null
}
/** A camera placement, as offsets from the framing the user chose. `push` is
 *  the share of the distance closed (0.1 = a tenth closer, negative pulls
 *  back); `x` and `y` slide the frame, in frame heights (+x toward her left,
 *  screen right; +y up); `orbit` swings the camera round her and `roll` tips
 *  the horizon, in radians. */
export interface Shot { push?: number; x?: number; y?: number; orbit?: number; roll?: number }
/** A shot held while the gesture is on stage and let go as it retracts. */
export function during(shot: Shot): (c: GestureClock) => Shot | null {
  return (c) => (c.w > 0.35 ? shot : null)
}
export type Vowel = 'aa' | 'ih' | 'ou' | 'ee' | 'oh'

// ── The other hand ───────────────────────────────────────────────────────────
// A one-handed gesture is written once, for her right hand, and played on
// either: mirrored() swaps the sides of every pose it holds or writes and
// flips what has a sign (yaw, roll, sideways offsets, weight). The mirrored
// gesture is made once and kept.

const SIDED = /^[lr](h[xyz]|p[xyz]|fx|dv|tw|th|ix|md|rg|lt|sp|vee|sh|shF|touch|f[XHZAYP]|fHeel)$/
const SIGNED = /^((sp|ch|uc|nk|hd|hp)[YR]|hpX|wt|rootYaw)$/
function mirrorInto(p: Pose, out: Pose, sum: boolean) {
  for (const k in p) {
    const v = p[k]!
    const mk = SIDED.test(k) ? (k[0] === 'l' ? 'r' : 'l') + k.slice(1) : k
    const mv = SIGNED.test(k) || /^[lr]fA$/.test(k) ? -v : v
    out[mk] = sum ? (out[mk] ?? 0) + mv : mv
  }
}
const mirrorPose = (p: Pose): Pose => { const out: Pose = {}; mirrorInto(p, out, false); return out }
const mirrorVia = (v: Via | undefined): Via | undefined => v && { l: v.r, r: v.l }
const mirrorFn = (fn: ((c: GestureClock, out: Pose) => void) | undefined) => {
  if (!fn) return undefined
  // The function adds to what is there, so it writes into a scratch pose that
  // is then added across.
  const scratch: Pose = {}
  return (c: GestureClock, out: Pose) => {
    for (const k in scratch) delete scratch[k]
    fn(c, scratch)
    mirrorInto(scratch, out, true)
  }
}
const mirrors = new WeakMap<Gesture, Gesture>()

/** The same gesture on the other hand. */
export function mirrored(g: Gesture): Gesture {
  let m = mirrors.get(g)
  if (!m) {
    const { gaze, eyes, camera } = g
    const look: [number, number] = [0, 0], lids: [number, number] = [0, 0]
    const shot: Shot = {}
    m = {
      ...g,
      antic: typeof g.antic === 'object' && g.antic.pose ? { ...g.antic, pose: mirrorPose(g.antic.pose) } : g.antic,
      keys: g.keys.map(k => ({ ...k, pose: mirrorPose(k.pose), via: mirrorVia(k.via) })),
      retractVia: mirrorVia(g.retractVia),
      add: mirrorFn(g.add),
      direct: mirrorFn(g.direct),
      leekHand: g.leek ? (g.leekHand === 'l' ? 'r' : 'l') : undefined,
      prop: g.prop && { ...g.prop, hand: g.prop.hand === 'l' ? 'r' : 'l' },
      camera: camera && ((c) => {
        const at = camera(c); if (!at) return null
        shot.push = at.push; shot.y = at.y; shot.x = at.x === undefined ? undefined : -at.x
        shot.orbit = at.orbit === undefined ? undefined : -at.orbit; shot.roll = at.roll === undefined ? undefined : -at.roll
        return shot
      }),
      gaze: gaze && ((c) => { const at = gaze(c); if (!at) return null; look[0] = -at[0]; look[1] = at[1]; return look }),
      eyes: eyes && ((c) => { const e = eyes(c); if (typeof e === 'number') return e; lids[0] = e[1]; lids[1] = e[0]; return lids }),
    }
    mirrors.set(g, m)
    mirrors.set(m, g)
  }
  return m
}

interface Node { pose: Pose | null; arrive: number; leave: number; ease: Ease; via: Via | undefined; gate: boolean; open: boolean }

interface Playing {
  name: string
  def: Gesture
  clock: GestureClock
  nodes: Node[]
  /** Every channel a key names, plus those a gesture it cut off was holding
   *  (which this one may never name: those let go over RELEASE_S). */
  chans: string[]
  /** The channels that are plain numbers, sorted by group. */
  scalars: string[]
  owned: Set<string>
  hand: Record<'l' | 'r', boolean>
  lag: number[]
  firstAt: number
  retractAt: number
  waited: number
}

const anticOf = (g: Gesture) => (g.antic === undefined ? 0 : typeof g.antic === 'number' ? g.antic : g.antic.t)
const lagOf = (g: Gesture, name: Group) => g.lag?.[name] ?? LAG[name]

/** A gesture's whole length in seconds, from its phases. */
export function gestureDuration(g: Gesture): number {
  let t = anticOf(g)
  for (const k of g.keys) t += k.t + (k.hold ?? 0)
  let lag = 0
  for (const name of GROUPS) lag = Math.max(lag, lagOf(g, name))
  return Math.max(t + g.retract + lag, g.seconds ?? 0)
}

/** Seconds a cut-off gesture's channels take to let go when the new gesture
 *  gives them nowhere to be sooner. */
const RELEASE_S = 0.45
const ACCENT_GO = 0.08
const ACCENT_WAIT_S = 0.6
/** Drift under a held hand, arm lengths. */
const HOLD_DRIFT = 0.012

const seg = { a: null as unknown as Node, b: null as unknown as Node, u: 0 }
function locate(nodes: Node[], t: number) {
  for (let i = 1; i < nodes.length; i++) {
    const b = nodes[i]!
    if (t < b.arrive) {
      const a = nodes[i - 1]!
      seg.a = a; seg.b = b
      seg.u = EASE[b.ease](clamp01((t - a.leave) / Math.max(1e-4, b.arrive - a.leave)))
      return
    }
  }
  seg.a = seg.b = nodes[nodes.length - 1]!; seg.u = 1
}
const ARM = GROUPS.indexOf('arm')
const at = (n: Node, k: string, base: Pose) => (n.pose && k in n.pose ? n.pose[k]! : base[k] ?? 0)

// ── The animator ─────────────────────────────────────────────────────────────

/** Fastest a hand's goal may travel, arm lengths per second (about 1.6 m/s on
 *  a 1.6 m figure). Above this a move reads as a pop at 30 fps, however smooth
 *  its curve: a gesture cutting in from far away, or a key given too little
 *  time, is slowed to it and arrives late rather than teleporting. */
const HAND_SPEED = 3.4

const DEFAULT_BODY: BodyMetrics = { shoulderX: 0.24, hipDrop: 0.75 }

export class Animator {
  /** Set from the rig once the model is measured. */
  body: BodyMetrics = DEFAULT_BODY
  private springs = new Springs()
  private stance: Pose
  private from: Pose
  private moveT = 1
  private moveS = 1
  private moveVia: Via | undefined
  private base: Pose = {}
  private target: Pose = {}
  private last: Pose = {}
  private direct: Pose = {}
  private out: Pose = {}
  private playing: Playing | null = null
  /** Where each hand's goal got to last frame (l xyz, r xyz), for the speed limit. */
  private handAt = new Float64Array(6)
  private handSet = false
  /** Gestures that were cut off while off the floor or mid-turn: their
   *  `direct` part runs to its end, because a hop cannot be abandoned in the air. */
  private tails: Playing[] = []

  constructor(stance: Pose) {
    this.stance = stance
    this.from = { ...stance }
  }

  /** What is playing, and its clock. */
  get active(): { name: string; def: Gesture; clock: GestureClock } | null { return this.playing }
  /** True once the active gesture has only its return to the stance left: the
   *  moment to start a queued one, so she goes from hold to hold without
   *  visiting rest in between. */
  get retracting(): boolean { return !!this.playing && this.playing.clock.t >= this.playing.retractAt }

  /** True while the active gesture is still on its way to its first key: not
   *  the moment for a blink or a glance of her own. */
  get stroking(): boolean { return !!this.playing && this.playing.clock.t < this.playing.firstAt }

  /** Change the stance underneath. The move takes `seconds`, on arcs (through
   *  `via`, when the plain arc would cross her). */
  setStance(stance: Pose, seconds = 0.7, via?: Via) {
    if (stance === this.stance) return
    // From wherever the last move had got to, so a change of mind mid-way
    // carries on from there.
    this.from = blendPose(this.from, this.stance, smooth(this.moveT / this.moveS), {}, this.moveVia)
    this.stance = stance
    this.moveT = 0
    this.moveS = seconds
    this.moveVia = via
  }

  /** Start a frame: the stance (in transit, if it is changing), for the caller
   *  to add life onto before finish(). */
  begin(dt: number): Pose {
    this.moveT = Math.min(this.moveS, this.moveT + dt)
    const base = this.base
    for (const k in base) base[k] = 0
    blendPose(this.from, this.stance, smooth(this.moveT / this.moveS), base, this.moveVia)
    return base
  }

  play(name: string, def: Gesture) {
    const old = this.playing
    if (old?.def.direct) this.tails.push(old)
    const anticT = anticOf(def)
    const nodes: Node[] = [{ pose: { ...this.last }, arrive: 0, leave: 0, ease: 'inOut', via: undefined, gate: false, open: true }]
    const first = def.keys[0]
    if (anticT > 0 && first) {
      const spec = typeof def.antic === 'object' ? def.antic : undefined
      let pose = spec?.pose
      if (!pose) {
        // Wind up: a little of the first move, backwards, in the parts with
        // weight. Wrists and fingers have none to wind.
        pose = {}
        const amount = spec?.amount ?? 0.15
        for (const k in first.pose) {
          const g = GROUPS[groupOf(k)]
          if (g === 'wrist' || g === 'fingers' || g === 'feet' || k.endsWith('touch')) continue
          // A hand resting on her body has nowhere to wind back to but into it.
          if (/^[lr][hp][xyz]$/.test(k) && (this.last[k[0] + 'touch'] ?? 0) > 0.3) continue
          const now = this.last[k] ?? 0
          pose[k] = now - amount * (first.pose[k]! - now)
        }
      }
      nodes.push({ pose, arrive: anticT, leave: anticT, ease: 'inOut', via: undefined, gate: false, open: true })
    }
    let t = anticT
    for (const k of def.keys) {
      t += k.t
      nodes.push({ pose: k.pose, arrive: t, leave: t + (k.hold ?? 0), ease: k.ease ?? 'inOut', via: k.via, gate: !!k.onAccent, open: !k.onAccent })
      t += k.hold ?? 0
    }
    const retractAt = t
    const dur = gestureDuration(def)
    // The last stop is the stance itself, live.
    nodes.push({ pose: null, arrive: Math.max(t + def.retract, 1e-3), leave: Infinity, ease: 'inOut', via: def.retractVia, gate: false, open: true })

    const owned = new Set<string>()
    for (let i = 1; i < nodes.length; i++) for (const k in nodes[i]!.pose) owned.add(k)
    const chans = new Set<string>(old?.chans)
    for (const k of owned) chans.add(k)
    // A hand moves as a whole, and its elbow with it.
    for (const set of [owned, chans]) for (const s of SIDES) {
      if (![...HAND_KEYS, ...POLE_KEYS].some(k => set.has(s + k))) continue
      for (const k of HAND_KEYS) set.add(s + k)
      for (const k of POLE_KEYS) set.add(s + k)
    }
    const vector = (k: string) => (k[0] === 'l' || k[0] === 'r') && /^[hp][xyz]$/.test(k.slice(1))
    this.playing = {
      name, def, nodes, chans: [...chans], owned,
      scalars: [...chans].filter(k => !vector(k)).sort((a, b) => groupOf(a) - groupOf(b)),
      hand: { l: chans.has('lhx'), r: chans.has('rhx') },
      lag: GROUPS.map(g => lagOf(def, g)),
      firstAt: first ? anticT + first.t : 0, retractAt: def.keys.length ? retractAt : Math.max(0, dur - def.retract), waited: 0,
      clock: { t: 0, dur, w: 0, hold: -1, level: 0, accent: 0 },
    }
  }

  /** Finish a frame: gesture over the base, hands kept out of the body, then
   *  the springs. `alive` is what never stops (breathing, a little drift): it
   *  is added over everything, so a gesture that takes the chest for five
   *  seconds does not also stop her breathing. Returns the pose for the rig. */
  finish(dt: number, level: number, accent: number, alive?: Pose): Pose {
    const { base, target, direct } = this
    for (const k in target) target[k] = 0
    for (const k in base) target[k] = base[k]!
    for (const k in direct) direct[k] = 0

    const p = this.playing
    if (p) {
      this.advance(p, dt, level, accent)
      if (p.clock.t >= p.clock.dur) this.playing = null
      else {
        this.evaluate(p, base, target)
        p.def.add?.(p.clock, target)
        p.def.direct?.(p.clock, direct)
      }
    }
    for (let i = this.tails.length - 1; i >= 0; i--) {
      const tail = this.tails[i]!
      tail.clock.t += dt
      if (tail.clock.t >= tail.clock.dur) this.tails.splice(i, 1)
      else tail.def.direct?.(tail.clock, direct)
    }

    if (alive) for (const k in alive) target[k] = (target[k] ?? 0) + alive[k]!
    keepOut(target, 'l', this.body)
    keepOut(target, 'r', this.body)
    this.limitHands(target, dt, this.playing?.def.handSpeed ?? HAND_SPEED)
    const last = this.last
    for (const k in target) last[k] = target[k]!

    // Cleared first: a key only the direct layer writes has no spring to
    // overwrite last frame's value.
    const out = this.out
    for (const k in out) out[k] = 0
    this.springs.step(target, dt, out)
    for (const k in direct) out[k] = (out[k] ?? 0) + direct[k]!
    return out
  }

  private limitHands(target: Pose, dt: number, speed: number) {
    const at = this.handAt, max = speed * dt
    for (let i = 0; i < 2; i++) {
      const s = SIDES[i]!, o = i * 3
      const x = target[s + 'hx'] ?? 0, y = target[s + 'hy'] ?? 0, z = target[s + 'hz'] ?? 0
      const dx = x - at[o]!, dy = y - at[o + 1]!, dz = z - at[o + 2]!
      const d = Math.hypot(dx, dy, dz)
      // The first frame is where she already is.
      const k = !this.handSet || d <= max ? 1 : max / d
      at[o] = target[s + 'hx'] = at[o]! + dx * k
      at[o + 1] = target[s + 'hy'] = at[o + 1]! + dy * k
      at[o + 2] = target[s + 'hz'] = at[o + 2]! + dz * k
    }
    if (dt > 0) this.handSet = true
  }

  private advance(p: Playing, dt: number, level: number, accent: number) {
    const c = p.clock
    let t = c.t + dt
    // A key that waits for the voice holds the clock at the end of the hold before it.
    for (let i = 1; i < p.nodes.length; i++) {
      const n = p.nodes[i]!
      if (n.open) continue
      const gateAt = p.nodes[i - 1]!.leave
      if (t < gateAt) break
      if (accent > ACCENT_GO || p.waited >= ACCENT_WAIT_S) { n.open = true; continue }
      p.waited += dt
      t = gateAt
      break
    }
    c.t = t
    c.level = level; c.accent = accent
    c.hold = t - p.firstAt
    const first = p.def.keys[0]
    const rise = first ? smooth((t - anticOf(p.def)) / Math.max(first.t, 1e-3)) : smooth(t / 0.15)
    const fall = 1 - smooth((t - p.retractAt) / Math.max(p.def.retract, 1e-3))
    c.w = Math.min(rise, fall)
  }

  private evaluate(p: Playing, base: Pose, out: Pose) {
    const t = p.clock.t
    const from = p.nodes[0]!
    // A channel inherited from the gesture this one cut off, and never named
    // here, lets go to the stance in its own time.
    const release = smooth(t / RELEASE_S)
    // Scalars: each on its own group's clock.
    let g = -1
    for (const k of p.scalars) {
      if (!p.owned.has(k)) { out[k] = lerp(at(from, k, base), base[k] ?? 0, release); continue }
      const kg = groupOf(k)
      if (kg !== g) { g = kg; locate(p.nodes, t - p.lag[g]!) }
      out[k] = lerp(at(seg.a, k, base), at(seg.b, k, base), seg.u)
    }
    // Hands and elbows: as vectors, on the arm's clock.
    locate(p.nodes, t - p.lag[ARM]!)
    for (const s of SIDES) {
      if (!p.hand[s]) continue
      const own = p.owned.has(s + 'hx')
      for (const keys of [HAND_KEYS, POLE_KEYS]) {
        for (let i = 0; i < 3; i++) {
          va[i] = at(own ? seg.a : from, s + keys[i]!, base)
          vb[i] = own ? at(seg.b, s + keys[i]!, base) : base[s + keys[i]!] ?? 0
        }
        const u = own ? seg.u : release
        if (keys === HAND_KEYS) {
          // Only the way home steers itself round her: a key's path is the
          // choreographer's.
          const home = !own || seg.b.pose === null
          arc(va, vb, u, (own ? seg.b.via?.[s] : undefined) ?? (home && exitVia(va, vb) ? vVia : undefined))
        } else poleBlend(va, vb, u)
        for (let i = 0; i < 3; i++) out[s + keys[i]!] = vo[i]!
      }
      // A held hand is never frozen.
      const w = p.clock.w * HOLD_DRIFT, n = s === 'l' ? 0 : 3
      out[s + 'hx'] = out[s + 'hx']! + noise(t * 0.9, n) * w
      out[s + 'hy'] = out[s + 'hy']! + noise(t * 0.8, n + 1) * w
      out[s + 'hz'] = out[s + 'hz']! + noise(t * 0.7, n + 2) * w
    }
  }
}

// ── Off the floor ────────────────────────────────────────────────────────────

/** Gravity in body heights per second², for a figure about 1.6 m tall. In
 *  heights so a model authored at any scale hops like a person. */
const GRAVITY = 6.1

export interface Hop {
  /** Peak height, fraction of her height. Default 0.045 (about 7 cm). */
  height?: number
  /** How deep the knees bend first, fraction of height. Default 0.03. */
  crouch?: number
  /** Seconds going down into the crouch. Default 0.16. */
  crouchS?: number
}
const HOP_LAND_S = 0.09
/** How far the knees are already bent when the feet touch down, fraction of
 *  height. A straight leg turns the first millimetre of the hips' drop into
 *  centimetres of knee, which showed as a pop on every landing. */
const HOP_TUCK = 0.016
/** Heel lift at take-off, radians, and how far that raises her (fraction of
 *  height): the rig lifts the hips onto the balls of the feet by the ankle-to-
 *  ball length, about a twentieth of a figure's height. An estimate, since
 *  hop() never sees the model; it only has to be near for the take-off speed
 *  to come out right. */
const HOP_HEEL = 0.6
const HEEL_LIFTS = 0.05
const heelRise = (heel: number) => HEEL_LIFTS * Math.sin(heel)
/** How far short of straight the legs are as she leaves the floor, fraction of
 *  height: the ankles do the last of the push. A knee driven all the way
 *  straight at take-off speed moves several times faster than the hips. */
const HOP_SHORT = 0.012
/** The heels come up as this power of the push: late, as ankles do. */
const HOP_HEEL_LATE = 4

function hopTimes(o: Hop) {
  const H = o.height ?? 0.045, c = o.crouch ?? 0.03, down = o.crouchS ?? 0.16
  const v0 = Math.sqrt(2 * GRAVITY * H)
  // Pushing off: from still at the bottom of the crouch to take-off speed as
  // the legs come straight and the heels come up, at constant acceleration.
  // A small hop comes off the floor on less: the ankles may only add what
  // leaves the legs still extending at take-off.
  const short = Math.min(HOP_SHORT, c / 4)
  const heel = Math.asin(Math.min(Math.sin(HOP_HEEL), 0.6 * (c - short) / HEEL_LIFTS))
  const rise = c - short + heelRise(heel)
  const push = 2 * rise / v0
  // How fast the legs are still straightening as she leaves the floor.
  const legs = (2 * rise - HOP_HEEL_LATE * heel * HEEL_LIFTS * Math.cos(heel)) / push
  return { c, down, v0, push, rise, short, heel, legs, air: 2 * v0 / GRAVITY }
}
/** Seconds from the start of the crouch to standing still again. */
export function hopSeconds(o: Hop = {}): number {
  const k = hopTimes(o)
  return k.down + k.push + k.air + HOP_LAND_S * 6
}
/** Seconds from the start of the crouch to leaving the floor, and to landing. */
export function hopAir(o: Hop = {}): [takeOff: number, land: number] {
  const k = hopTimes(o)
  return [k.down + k.push, k.down + k.push + k.air]
}

/**
 * One hop, at t seconds after its start: crouch (the anticipation), push off
 * at take-off speed, a parabola under gravity, and a landing that takes the
 * same speed up in the knees. Adds to out; call it from a gesture's `direct`.
 * Hair and skirt get the motion for free, since the whole body really moves.
 */
export function hop(t: number, out: Pose, o: Hop = {}) {
  if (t <= 0) return
  const { c, down, v0, push, rise, short, heel: heelTop, legs, air } = hopTimes(o)
  let hips = 0, up = 0, toes = 0, heel = 0
  if (t < down) hips = -c * smooth(t / down)
  else if (t < down + push) {
    const u = (t - down) / push
    // The body rises at constant acceleration; the heels come up late, and
    // the hips do what is left.
    heel = heelTop * u ** HOP_HEEL_LATE
    hips = -c + rise * u * u - heelRise(heel)
  } else if (t < down + push + air) {
    const a = t - down - push
    up = v0 * a - 0.5 * GRAVITY * a * a
    // Toes point in the air and come level to land on; the knees give a
    // little on the way down, ready for the floor.
    const u = a / air
    heel = heelTop * (1 - smooth(u / 0.4))
    // The legs finish straightening just off the floor, at the speed they
    // were going, then draw up a little for the landing.
    hips = -short * Math.exp(-a * legs / short) - HOP_TUCK * smooth((u - 0.45) / 0.55)
    // She left the floor on the balls of her feet. As the heels relax the
    // rig sets her back down by that much, so the whole body is carried
    // instead: the feet come away from the floor, the hips keep their arc.
    up += (heelRise(heelTop) - heelRise(heel)) * (1 - smooth((u - 0.4) / 0.6))
    toes = 0.5 * Math.min(1, u * 6) * (1 - u * u * u)
  } else {
    // Landing: the impulse response of a critically damped knee. It starts at
    // exactly the speed she came down with.
    const a = t - down - push - air
    if (a < HOP_LAND_S * 8) hips = -(HOP_TUCK + (v0 + HOP_TUCK / HOP_LAND_S) * a) * Math.exp(-a / HOP_LAND_S)
  }
  if (hips) add(out, 'hpH', hips)
  if (up) add(out, 'rootH', up)
  if (toes) { add(out, 'lfP', toes); add(out, 'rfP', toes) }
  if (heel) { add(out, 'lfHeel', heel); add(out, 'rfHeel', heel) }
}

/** A stepping foot's height over the step, 0..1..0, with no corner at either
 *  end: a corner there (or a quick snap up to a held height) was a one-frame
 *  jump of the knee, which moves several times as far as the foot when the
 *  leg starts near straight. */
const stepLift = (u: number) => (u <= 0 || u >= 1 ? 0 : Math.sin(Math.PI * u) ** 2)
/** How far she sinks while she turns, fraction of height: knees that are
 *  already bent do not whip when a foot leaves the floor. */
const TURN_SINK = 0.012

export interface Step {
  /** Where the foot goes, as offsets from its rest spot in fractions of her
   *  height: [outward, forward]. */
  to: [number, number]
  /** Where it starts. Default its rest spot. */
  from?: [number, number]
  /** Seconds for the step. Default 0.3. */
  seconds?: number
  /** How high it lifts, fraction of height. Default 0.03. */
  lift?: number
}

/**
 * One step of one foot, at t seconds after it starts: lift, swing, plant, with
 * the weight on the other foot meanwhile. Moving a foot by its fX/fZ keys
 * alone drags it along the floor; this is how to move one. The foot stays at
 * `to` afterwards, so step back (from/to swapped) before the gesture ends.
 * Adds to out; call it from a gesture's `direct`.
 */
export function step(t: number, out: Pose, foot: 'l' | 'r', o: Step) {
  const from = o.from ?? [0, 0]
  const u = clamp01(t / (o.seconds ?? 0.3))
  // Up before it travels and down after: the travel is all in the air.
  const moved = smooth((u - 0.2) / 0.6)
  const lift = stepLift(u)
  add(out, foot + 'fX', lerp(from[0], o.to[0], moved))
  add(out, foot + 'fZ', lerp(from[1], o.to[1], moved))
  add(out, foot + 'fH', (o.lift ?? 0.03) * lift)
  add(out, foot + 'fP', 0.2 * lift)
  add(out, 'wt', (foot === 'l' ? -1 : 1) * 0.5 * Math.sin(Math.PI * u))
}

export interface Turn {
  /** Whole turns; + to her left. Must be a whole number: the gesture ends by
   *  dropping a full turn, which only shows if it is not one. */
  turns?: number
  /** Seconds for all of it. */
  seconds: number
  /** Steps per turn (even). Default 8: quarter-turn steps. */
  steps?: number
  /** How high a stepping foot lifts, fraction of height. Default 0.03. */
  lift?: number
}

/**
 * A turn on the spot, at t seconds after its start, done by the body: the hips
 * turn and the feet take alternate steps round (lift, swing, plant) with the
 * weight on the standing foot, so a planted foot never slides. Adds to out;
 * call it from a gesture's `direct`.
 */
export function turnInPlace(t: number, out: Pose, o: Turn) {
  if (t <= 0) return
  const turns = o.turns ?? 1, total = Math.PI * 2 * turns
  const n = Math.max(2, Math.round((o.steps ?? 8) * Math.abs(turns) / 2) * 2)
  const per = total * 2 / n                       // each foot covers the turn in n/2 steps
  const lead = turns >= 0 ? 'l' : 'r', trail = turns >= 0 ? 'r' : 'l'
  if (t >= o.seconds) {
    out['hpY'] = (out['hpY'] ?? 0) + total
    out['lfA'] = (out['lfA'] ?? 0) + total
    out['rfA'] = (out['rfA'] ?? 0) + total
    return
  }
  const at = t / o.seconds * n
  const k = Math.min(n - 1, Math.floor(at)), u = at - k
  // Up before it swings and down after. The swing takes most of the step:
  // squeezed into the middle of it, the knee of the swinging leg whipped.
  const moved = smooth((u - 0.1) / 0.8)
  const foot = k % 2 === 0 ? lead : trail
  const done = (who: string) => Math.floor((k + (who === lead ? 1 : 0)) / 2)
  const aLead = (done(lead) + (foot === lead ? moved : 0)) * per
  const aTrail = (done(trail) + (foot === trail ? moved : 0)) * per
  add(out, lead + 'fA', aLead)
  add(out, trail + 'fA', aTrail)
  const lift = stepLift(u)
  add(out, foot + 'fH', (o.lift ?? 0.03) * lift)
  add(out, foot + 'fP', 0.25 * lift)
  // The hips ride between the feet, evened out so they turn without stopping
  // at every step.
  const even = total * (t / o.seconds)
  add(out, 'hpY', 0.25 * (aLead + aTrail) / 2 + 0.75 * even)
  // Weight on the standing foot, through zero as the feet change over.
  add(out, 'wt', (foot === 'l' ? -1 : 1) * 0.55 * Math.sin(Math.PI * u))
  const edge = Math.min(0.25, o.seconds / 4)
  add(out, 'hpH', -0.004 * lift - TURN_SINK * smooth(t / edge) * smooth((o.seconds - t) / edge))
}

// ── Behaviour helpers ────────────────────────────────────────────────────────

/** One breath, 0 (empty) .. 1 (full), at t seconds, `period` seconds long:
 *  in for 38%, out for 50%, a pause for the rest. A sine misses the pause. */
export function breath(t: number, period = 4.2): number {
  const u = (t / period) % 1
  if (u < 0.38) return smooth(u / 0.38)
  if (u < 0.88) return 1 - smooth((u - 0.38) / 0.5)
  return 0
}

/** A run of nods that die away (100%, 60%, 35%), about three a second,
 *  starting downward. t seconds since it began; 0 once over. */
export function nods(t: number, cycles = 2): number {
  const period = 0.32
  if (t <= 0 || t >= cycles * period) return 0
  const i = Math.floor(t / period)
  const size = i === 0 ? 1 : i === 1 ? 0.6 : 0.35
  return Math.sin((t / period - i) * Math.PI) * size
}

/** Pick by weight, never the same twice running. */
export function pick(list: [string, number][], not?: string): string {
  const pool = list.length > 1 ? list.filter(([n]) => n !== not) : list
  const total = pool.reduce((s, [, w]) => s + w, 0)
  let r = Math.random() * total
  for (const [n, w] of pool) { if ((r -= w) <= 0) return n }
  return pool[0]![0]
}
