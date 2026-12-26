import * as THREE from 'three'
import type { VRM, VRMHumanBoneName } from '@pixiv/three-vrm'

// ── The body rig: a pose in, bone rotations out ──────────────────────────────
//
// The old avatar wrote raw Euler angles into a handful of arm bones, and most of
// them were on the wrong axis: on a VRM's normalized T-pose skeleton an upper
// arm lies along X, so "rotation.x" twists it about its own length rather than
// swinging it forward. That is why [think] stuck her arm straight out sideways
// instead of bringing a hand to her chin, and why the elbows never bent. The
// legs, fingers, head and hips were never written at all, so a .vrma clip that
// touched them left them wherever its last frame put them.
//
// This rig works the other way round. A pose says where each HAND should be
// (relative to its shoulder, in arm lengths) and roughly where the elbow should
// point, and a two-bone IK solver finds the shoulder and elbow rotations — with
// the elbow kept a true hinge, so forearms never candy-wrap. Feet are pinned to
// the floor by the same solver, which is what lets the hips sway, squat and bob
// with the knees bending under them. Fingers curl toward the palm per finger.
// Every bone the rig knows is written every frame, so nothing is ever stale.
//
// All the maths happens in VRM 1.0's convention — the character faces +Z, her
// left is +X, up is +Y — and is mirrored on the way out for a VRM 0.x model,
// whose normalized skeleton faces the other way (rotateVRM0 turns the scene, not
// the bones). That one conversion replaces the per-angle `flip` sign juggling.

/** A flat, blendable pose: every number the rig reads, by key. Missing keys are
 *  zero. Flat on purpose — blending two poses is then one loop over keys. */
export type Pose = Record<string, number>

const SIDES = ['l', 'r'] as const
type Side = (typeof SIDES)[number]
const FINGERS = ['Thumb', 'Index', 'Middle', 'Ring', 'Little'] as const
/** Pose keys for each finger's curl (0 = straight, 1 = a fist). */
export const FINGER_KEYS = ['th', 'ix', 'md', 'rg', 'lt'] as const

/** Max bend per joint (proximal, intermediate, distal) at curl 1, radians. */
const FINGER_BEND = [1.35, 1.55, 1.05]
const THUMB_BEND = [0.55, 0.65, 0.75]

const X = new THREE.Vector3(1, 0, 0)
const Y = new THREE.Vector3(0, 1, 0)
const Z = new THREE.Vector3(0, 0, 1)

interface Chain {
  upper: THREE.Object3D
  lower: THREE.Object3D
  end: THREE.Object3D
  /** Rest directions (VRM1 frame) of the two segments. */
  upperDir: THREE.Vector3
  lowerDir: THREE.Vector3
  len1: number
  len2: number
  /** Local hinge axes: rotating about these by +θ bends the joint the way it bends. */
  upperHinge: THREE.Vector3
  lowerHinge: THREE.Vector3
}

interface Finger { bones: THREE.Object3D[]; axes: THREE.Vector3[]; thumb: boolean; key: string; order: number }

const tmpQ = new THREE.Quaternion()
const tmpQ2 = new THREE.Quaternion()
const tmpV = new THREE.Vector3()
const tmpV2 = new THREE.Vector3()
const tmpM = new THREE.Matrix4()
const tmpM2 = new THREE.Matrix4()
const tmpE = new THREE.Euler()

export class Rig {
  readonly vrm: VRM
  private readonly mirror: boolean
  private readonly node: (n: VRMHumanBoneName) => THREE.Object3D | null
  private arms: Partial<Record<Side, Chain>> = {}
  private legs: Partial<Record<Side, Chain>> = {}
  private fingers: Partial<Record<Side, Finger[]>> = {}
  private hands: Partial<Record<Side, { bone: THREE.Object3D; dir: THREE.Vector3 }>> = {}
  /** Rest hips position (native frame) and the rest foot positions relative to
   *  the hips' parent, in the VRM1 frame. */
  private hipsRest = new THREE.Vector3()
  private feetRest: Partial<Record<Side, THREE.Vector3>> = {}
  /** Model height, metres-ish — pose offsets for hips/feet are in these units. */
  readonly height: number
  /** Every normalized bone we write, for snapshotting around a .vrma clip. */
  readonly driven: THREE.Object3D[] = []

  constructor(vrm: VRM, height: number) {
    this.vrm = vrm
    this.height = height
    this.mirror = vrm.meta?.metaVersion === '0'
    const h = vrm.humanoid
    this.node = (n) => h?.getNormalizedBoneNode(n) ?? null

    const hips = this.node('hips')
    if (hips) this.hipsRest.copy(hips.position)

    for (const s of SIDES) {
      const P = s === 'l' ? 'left' : 'right'
      const arm = this.chain(`${P}UpperArm` as VRMHumanBoneName, `${P}LowerArm` as VRMHumanBoneName, `${P}Hand` as VRMHumanBoneName, Z)
      if (arm) this.arms[s] = arm
      const leg = this.chain(`${P}UpperLeg` as VRMHumanBoneName, `${P}LowerLeg` as VRMHumanBoneName, `${P}Foot` as VRMHumanBoneName, Z.clone().negate())
      if (leg) {
        this.legs[s] = leg
        // Foot rest position in the hips' parent frame: the hips, then down the
        // leg — every normalized bone has an identity rest rotation, so it is a sum.
        const upLeg = this.node(`${P}UpperLeg` as VRMHumanBoneName)!
        this.feetRest[s] = this.toV1(this.hipsRest.clone())
          .add(this.toV1(upLeg.position.clone()))
          .add(leg.upperDir.clone().multiplyScalar(leg.len1))
          .add(leg.lowerDir.clone().multiplyScalar(leg.len2))
      }
      const hand = this.node(`${P}Hand` as VRMHumanBoneName)
      if (hand && arm) {
        // The hand points the way the forearm did at rest, unless a finger tells
        // us better (the middle finger's base is the hand's own long axis).
        const mid = this.node(`${P}MiddleProximal` as VRMHumanBoneName)
        const dir = mid ? this.toV1(mid.position.clone()).normalize() : arm.lowerDir.clone()
        this.hands[s] = { bone: hand, dir }
      }
      // Fingers: each joint curls toward the palm (VRM1 −Y) about dir × palm.
      const list: Finger[] = []
      for (const f of FINGERS) {
        // VRM 1.0 names the thumb's joints differently (it has a metacarpal
        // instead of an intermediate); three-vrm maps a 0.x model onto these.
        const joints = f === 'Thumb' ? ['Metacarpal', 'Proximal', 'Distal'] : ['Proximal', 'Intermediate', 'Distal']
        const names = joints.map(j => this.node(`${P}${f}${j}` as VRMHumanBoneName))
        if (names.some(n => !n)) continue
        const bones = names as THREE.Object3D[]
        const axes = bones.map((_b, i) => {
          const child = bones[i + 1]
          const dir = child ? this.toV1(child.position.clone()).normalize()
            : this.toV1(bones[i]!.position.clone()).normalize()
          // The thumb lies across the palm, so it curls in toward the palm's
          // centre and down, not straight down.
          const toward = f === 'Thumb'
            ? new THREE.Vector3(0, -0.6, 0.0).add(X.clone().multiplyScalar(s === 'l' ? 0.8 : -0.8)).normalize()
            : new THREE.Vector3(0, -1, 0)
          return new THREE.Vector3().crossVectors(dir, toward).normalize()
        })
        list.push({ bones, axes, thumb: f === 'Thumb', key: FINGER_KEYS[FINGERS.indexOf(f)]!, order: FINGERS.indexOf(f) })
      }
      this.fingers[s] = list
    }

    const all: VRMHumanBoneName[] = ['hips', 'spine', 'chest', 'upperChest', 'neck', 'head',
      'leftShoulder', 'rightShoulder', 'leftUpperArm', 'rightUpperArm', 'leftLowerArm', 'rightLowerArm',
      'leftHand', 'rightHand', 'leftUpperLeg', 'rightUpperLeg', 'leftLowerLeg', 'rightLowerLeg',
      'leftFoot', 'rightFoot', 'leftToes', 'rightToes']
    for (const n of all) { const b = this.node(n); if (b) this.driven.push(b) }
    for (const s of SIDES) for (const f of this.fingers[s] ?? []) this.driven.push(...f.bones)
  }

  /** VRM0's normalized frame is VRM1's turned half a turn about Y. */
  private toV1(v: THREE.Vector3): THREE.Vector3 {
    if (this.mirror) { v.x = -v.x; v.z = -v.z }
    return v
  }
  private setQ(bone: THREE.Object3D | null, q: THREE.Quaternion) {
    if (!bone) return
    bone.quaternion.copy(q)
    if (this.mirror) { bone.quaternion.x = -q.x; bone.quaternion.z = -q.z }
  }

  private chain(a: VRMHumanBoneName, b: VRMHumanBoneName, c: VRMHumanBoneName, bend: THREE.Vector3): Chain | null {
    const upper = this.node(a), lower = this.node(b), end = this.node(c)
    if (!upper || !lower || !end) return null
    const upperDir = this.toV1(lower.position.clone())
    const lowerDir = this.toV1(end.position.clone())
    const len1 = upperDir.length(), len2 = lowerDir.length()
    if (len1 < 1e-5 || len2 < 1e-5) return null
    upperDir.normalize(); lowerDir.normalize()
    return {
      upper, lower, end, upperDir, lowerDir, len1, len2,
      upperHinge: new THREE.Vector3().crossVectors(upperDir, bend).normalize(),
      lowerHinge: new THREE.Vector3().crossVectors(lowerDir, bend).normalize(),
    }
  }

  /**
   * Two-bone IK. `target` is the end effector relative to the chain's root joint,
   * `pole` the direction the middle joint should point; both in the chain's
   * parent frame (VRM1). Writes the two bones and returns the world-ish rotation
   * of the lower bone (parent frame), for the end bone to build on.
   */
  private solve(c: Chain, target: THREE.Vector3, pole: THREE.Vector3, out: THREE.Quaternion, twist = 0) {
    const reach = c.len1 + c.len2
    const t = tmpV.copy(target)
    let d = t.length()
    if (d < 1e-4) { t.set(0, -1, 0); d = 1e-4 }
    const dc = Math.min(Math.max(d, Math.abs(c.len1 - c.len2) + 1e-4), reach * 0.999)
    const dirT = t.clone().normalize()
    // Law of cosines: the angle at the root between the target and the elbow.
    const cosA = (c.len1 * c.len1 + dc * dc - c.len2 * c.len2) / (2 * c.len1 * dc)
    const a = Math.acos(Math.max(-1, Math.min(1, cosA)))
    // The plane of the bend holds the target line and the pole.
    const pp = pole.clone().sub(dirT.clone().multiplyScalar(pole.dot(dirT)))
    if (pp.lengthSq() < 1e-6) pp.copy(Y).cross(dirT).normalize(); else pp.normalize()
    const dUpper = dirT.clone().multiplyScalar(Math.cos(a)).add(pp.clone().multiplyScalar(Math.sin(a)))
    const elbow = dUpper.clone().multiplyScalar(c.len1)
    const dLower = dirT.clone().multiplyScalar(dc).sub(elbow).normalize()
    // Hinge axis in the parent frame; for a straight limb, fall back to the pole.
    const h = new THREE.Vector3().crossVectors(dUpper, dLower)
    if (h.lengthSq() < 1e-8) h.crossVectors(dUpper, pp.clone().negate())
    h.normalize()

    // Upper: the rotation taking (rest dir, rest hinge) onto (dUpper, h).
    const qUpper = frameRotation(c.upperDir, c.upperHinge, dUpper, h, tmpQ)
    this.setQ(c.upper, qUpper)
    // Lower: a pure hinge about its own rest hinge axis.
    const bend = Math.acos(Math.max(-1, Math.min(1, dUpper.dot(dLower))))
    const qLower = tmpQ2.setFromAxisAngle(c.lowerHinge, bend)
    // A twist about the forearm's own length moves nothing but the palm.
    if (twist) qLower.multiply(new THREE.Quaternion().setFromAxisAngle(c.lowerDir, twist))
    this.setQ(c.lower, qLower)
    out.copy(qUpper).multiply(qLower)
    return out
  }

  /** Apply a pose. Call once a frame, before vrm.update(). */
  apply(p: Pose) {
    const v = (k: string) => p[k] ?? 0
    const eul = (bone: VRMHumanBoneName, prefix: string) =>
      this.setQ(this.node(bone), tmpQ.setFromEuler(tmpE.set(v(prefix + 'P'), v(prefix + 'Y'), -v(prefix + 'R'), 'YXZ')))

    // Torso. Pitch + = bend forward, yaw + = turn to her left, roll + = lean to her left.
    const hips = this.node('hips')
    const hipsQ = new THREE.Quaternion().setFromEuler(tmpE.set(v('hpP'), v('hpY'), -v('hpR'), 'YXZ'))
    const hipsOff = new THREE.Vector3(v('hpX'), v('hpH'), v('hpZ')).multiplyScalar(this.height)
    if (hips) {
      this.setQ(hips, hipsQ)
      const pos = this.toV1(hips.position.copy(this.hipsRest)).add(hipsOff)
      this.toV1(pos)   // back to native (the mirror is its own inverse)
    }
    eul('spine', 'sp')
    eul('chest', 'ch')
    eul('upperChest', 'uc')
    eul('neck', 'nk')
    eul('head', 'hd')

    for (const s of SIDES) {
      const out = s === 'l' ? 1 : -1   // her left is +X: "outward" for the left arm
      const P = s === 'l' ? 'left' : 'right'
      // Shoulder: a shrug lifts it (rotates the clavicle up, about Z).
      this.setQ(this.node(`${P}Shoulder` as VRMHumanBoneName),
        tmpQ.setFromEuler(tmpE.set(0, -out * v(s + 'shF'), out * v(s + 'sh'))))

      const arm = this.arms[s]
      if (arm) {
        const target = new THREE.Vector3(out * v(s + 'hx'), v(s + 'hy'), v(s + 'hz')).multiplyScalar(arm.len1 + arm.len2)
        const pole = new THREE.Vector3(out * v(s + 'px'), v(s + 'py'), v(s + 'pz'))
        if (pole.lengthSq() < 1e-6) pole.set(out * 0.3, -0.3, -1)
        const twist = v(s + 'tw') * out
        const lowerQ = new THREE.Quaternion()
        this.solve(arm, target, pole, lowerQ, twist * 0.5)

        // Hand: flex toward the palm, side-to-side deviation, and the other half
        // of the twist (split with the forearm so the wrist doesn't wring). The
        // palm faces −Y at rest in the VRM1 frame, for both hands.
        const hand = this.hands[s]
        if (hand) {
          const palm = tmpV2.set(0, -1, 0)
          const flexAxis = new THREE.Vector3().crossVectors(hand.dir, palm).normalize()
          const qh = new THREE.Quaternion().setFromAxisAngle(hand.dir, twist * 0.5)
            .multiply(new THREE.Quaternion().setFromAxisAngle(flexAxis, v(s + 'fx')))
            .multiply(new THREE.Quaternion().setFromAxisAngle(palm, v(s + 'dv') * out))
          this.setQ(hand.bone, qh)
        }

        // Fingers.
        const list = this.fingers[s] ?? []
        const spread = v(s + 'sp')
        for (const f of list) {
          const key = f.key
          const curl = Math.max(-0.15, Math.min(1.1, v(s + key)))
          const bends = f.thumb ? THUMB_BEND : FINGER_BEND
          f.bones.forEach((b, i) => {
            const q = tmpQ.setFromAxisAngle(f.axes[i]!, bends[i]! * curl)
            if (i === 0 && !f.thumb && spread) {
              // Spread fans the fingers apart about the palm normal.
              const idx = f.order - 2.5 // 0 between index and middle, so a V parts evenly
              q.multiply(tmpQ2.setFromAxisAngle(Y, -out * idx * 0.14 * spread))
            }
            this.setQ(b, q)
          })
        }
      }

      // Legs: pin each foot to its spot on the floor (plus any offset the pose
      // asks for) and let IK bend the knee to reach it from wherever the hips are.
      const leg = this.legs[s]
      const rest = this.feetRest[s]
      const upLeg = this.node(`${P}UpperLeg` as VRMHumanBoneName)
      if (leg && rest && upLeg) {
        const foot = rest.clone().add(new THREE.Vector3(out * v(s + 'fX'), v(s + 'fH'), v(s + 'fZ')).multiplyScalar(this.height))
        const hipsPos = this.toV1(tmpV.copy(this.hipsRest)).add(hipsOff)
        const joint = this.toV1(upLeg.position.clone()).applyQuaternion(hipsQ).add(hipsPos)
        const local = foot.sub(joint).applyQuaternion(hipsQ.clone().invert())
        // Knee points forward and a touch outward.
        const pole = new THREE.Vector3(out * 0.15, 0, 1).applyQuaternion(hipsQ.clone().invert())
        const lowerQ = new THREE.Quaternion()
        this.solve(leg, local, pole, lowerQ)
        // Keep the foot level with the floor whatever the leg did above it, then
        // add the pose's own ankle pitch (toes down +).
        const footQ = hipsQ.clone().multiply(lowerQ).invert()
          .multiply(new THREE.Quaternion().setFromAxisAngle(X, v(s + 'fP')))
        this.setQ(leg.end, footQ)
      }
    }
  }

  /** Copy every driven bone's local transform (for blending a .vrma over us). */
  snapshot(into: THREE.Quaternion[], pos: THREE.Vector3) {
    this.driven.forEach((b, i) => { (into[i] ??= new THREE.Quaternion()).copy(b.quaternion) })
    const hips = this.node('hips'); if (hips) pos.copy(hips.position)
  }
  /** Blend from a snapshot toward whatever is on the bones now, by w. */
  blendFrom(from: THREE.Quaternion[], pos: THREE.Vector3, w: number) {
    this.driven.forEach((b, i) => {
      const q = from[i]; if (!q) return
      const clip = b.quaternion.clone()
      b.quaternion.copy(q).slerp(clip, w)
    })
    const hips = this.node('hips'); if (hips) hips.position.lerpVectors(pos, hips.position, w)
  }
}

/** Rotation that carries the frame (a, b) onto (a2, b2). Both pairs orthonormal-ish. */
function frameRotation(a: THREE.Vector3, b: THREE.Vector3, a2: THREE.Vector3, b2: THREE.Vector3, out: THREE.Quaternion) {
  const c = new THREE.Vector3().crossVectors(a, b).normalize()
  const bb = new THREE.Vector3().crossVectors(c, a).normalize()
  const c2 = new THREE.Vector3().crossVectors(a2, b2).normalize()
  const bb2 = new THREE.Vector3().crossVectors(c2, a2).normalize()
  tmpM.makeBasis(a, bb, c)
  tmpM2.makeBasis(a2, bb2, c2)
  tmpM2.multiply(tmpM.transpose())
  return out.setFromRotationMatrix(tmpM2)
}
