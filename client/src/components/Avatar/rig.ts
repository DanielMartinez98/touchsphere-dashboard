import * as THREE from 'three'
import type { VRM, VRMHumanBoneName } from '@pixiv/three-vrm'

// ── The body rig: a pose in, bone rotations out ──────────────────────────────
//
// A pose says where each HAND should be (relative to its shoulder, in arm
// lengths) and roughly where the elbow should point, and a two-bone IK solver
// finds the shoulder and elbow rotations, with the elbow kept a true hinge so
// forearms never candy-wrap. Feet are pinned to the floor by the same solver,
// which is what lets the hips sway, squat, turn and bob with the knees bending
// under them. Every bone the rig knows is written every frame, so nothing is
// ever stale (a .vrma clip that touched a bone cannot leave it behind).
//
// Four things here exist because their absence was visible (2026-12-27):
// reach is limited softly, since a two-bone chain near full extension turns a
// millimetre of target into degrees of elbow or knee; the bend plane remembers
// last frame, so a pole passing through the limb's own line cannot flip the
// elbow; the clavicle follows a raised or crossing hand; and a foot has a place
// of its own on the floor (anchor angle, yaw, heel lift), so a turn is stepped
// by the body instead of spinning the whole model on planted feet.
//
// All the maths happens in VRM 1.0's convention (the character faces +Z, her
// left is +X, up is +Y) and is mirrored on the way out for a VRM 0.x model,
// whose normalized skeleton faces the other way (rotateVRM0 turns the scene, not
// the bones).

/** A flat, blendable pose: every number the rig reads, by key. Missing keys are
 *  zero. Flat on purpose: blending two poses is then one loop over keys. The
 *  keys are listed at the top of motions/engine.ts. */
export type Pose = Record<string, number>

const SIDES = ['l', 'r'] as const
type Side = (typeof SIDES)[number]
const FINGERS = ['Thumb', 'Index', 'Middle', 'Ring', 'Little'] as const
/** Pose keys for each finger's curl (0 = straight, 1 = a fist). */
export const FINGER_KEYS = ['th', 'ix', 'md', 'rg', 'lt'] as const

/** Max bend per joint (proximal, intermediate, distal) at curl 1, radians. */
const FINGER_BEND = [1.35, 1.55, 1.05]
const THUMB_BEND = [0.55, 0.65, 0.75]

// Reach limits, as fractions of the chain's full length. A target up to `from`
// is reached exactly; past it the reach is compressed toward `max` and never
// gets there. With equal segments the bend is 2·acos(d / reach), so the last
// percent of reach is worth 16° of elbow: without this, a recoil or a hip bob
// of a few millimetres pumps the joint.
const ARM_SOFT_FROM = 0.93, ARM_SOFT_MAX = 0.995
// Legs are limited by lowering the hips instead (a foot must stay on its
// spot), which also gives the standing leg a soft knee: about 13° at rest.
const LEG_SOFT_FROM = 0.985, LEG_SOFT_MAX = 0.9975
/** How far the hips travel toward the loaded foot at weight ±1. */
const WEIGHT_REACH = 0.7
/** Below this much pole left after projection, last frame's bend plane takes over. */
const POLE_MIN = 0.3
/** How far a shrug carries the hand, arm lengths per radian of `sh`/`shF`:
 *  the arm hangs from the shoulder, so it rides up (or forward) with it. */
const SHRUG_CARRIES = 0.15

const softReach = (d: number, from: number, max: number) =>
  d <= from ? d : from + (max - from) * (1 - Math.exp(-(d - from) / (max - from)))
const smoothstep = (a: number, b: number, x: number) => {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)))
  return t * t * (3 - 2 * t)
}

const X = new THREE.Vector3(1, 0, 0)
const Y = new THREE.Vector3(0, 1, 0)
const Z = new THREE.Vector3(0, 0, 1)
const PALM = new THREE.Vector3(0, -1, 0)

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
  /** Last frame's bend-plane direction (parent frame), for continuity. */
  plane: THREE.Vector3
  hasPlane: boolean
}

interface Finger { bones: THREE.Object3D[]; axes: THREE.Vector3[]; thumb: boolean; key: string; order: number }
interface Hand { bone: THREE.Object3D; dir: THREE.Vector3; flexAxis: THREE.Vector3 }
interface Leg { chain: Chain; upLeg: THREE.Vector3; rest: THREE.Vector3; toes: THREE.Object3D | null; toeLen: number; foot: THREE.Vector3; joint: THREE.Vector3 }

/** What the motion engine needs to know about this body to keep hands out of
 *  it: all in arm lengths, from the shoulder joint. */
export interface BodyMetrics {
  /** Shoulder joint to the body's midline. */
  shoulderX: number
  /** Shoulder joint above the hip joints. */
  hipDrop: number
}

// Scratch objects: apply() runs every frame on a Raspberry Pi and allocates nothing.
const q1 = new THREE.Quaternion(), q2 = new THREE.Quaternion(), q3 = new THREE.Quaternion()
const hipsQ = new THREE.Quaternion(), hipsInv = new THREE.Quaternion(), lowerQ = new THREE.Quaternion(), clavQ = new THREE.Quaternion()
const v4 = new THREE.Vector3(), v5 = new THREE.Vector3()
const dirT = new THREE.Vector3(), pp = new THREE.Vector3(), dUpper = new THREE.Vector3(), dLower = new THREE.Vector3(), hinge = new THREE.Vector3()
const hipsPos = new THREE.Vector3(), target = new THREE.Vector3(), pole = new THREE.Vector3()
const fa = new THREE.Vector3(), fb = new THREE.Vector3(), fc = new THREE.Vector3(), fd = new THREE.Vector3()
const m1 = new THREE.Matrix4(), m2 = new THREE.Matrix4()
const e1 = new THREE.Euler()

export class Rig {
  readonly vrm: VRM
  private readonly mirror: boolean
  private readonly bone: (n: VRMHumanBoneName) => THREE.Object3D | null
  private hips: THREE.Object3D | null
  private torso: [THREE.Object3D | null, string][] = []
  private shoulders: Partial<Record<Side, THREE.Object3D | null>> = {}
  private arms: Partial<Record<Side, Chain>> = {}
  private legs: Partial<Record<Side, Leg>> = {}
  private fingers: Partial<Record<Side, Finger[]>> = {}
  private hands: Partial<Record<Side, Hand>> = {}
  /** Rest hips position, in the VRM1 frame. */
  private hipsRest = new THREE.Vector3()
  /** Model height, metres-ish: pose offsets for hips/feet are in these units. */
  readonly height: number
  readonly metrics: BodyMetrics = { shoulderX: 0.24, hipDrop: 0.75 }
  /** Every normalized bone we write, for snapshotting around a .vrma clip. */
  readonly driven: THREE.Object3D[] = []

  constructor(vrm: VRM, height: number) {
    this.vrm = vrm
    this.height = height
    this.mirror = vrm.meta?.metaVersion === '0'
    const h = vrm.humanoid
    this.bone = (n) => h?.getNormalizedBoneNode(n) ?? null

    this.hips = this.bone('hips')
    if (this.hips) this.toV1(this.hipsRest.copy(this.hips.position))
    this.torso = [[this.bone('spine'), 'sp'], [this.bone('chest'), 'ch'], [this.bone('upperChest'), 'uc'], [this.bone('neck'), 'nk'], [this.bone('head'), 'hd']]

    for (const s of SIDES) {
      const P = s === 'l' ? 'left' : 'right'
      this.shoulders[s] = this.bone(`${P}Shoulder` as VRMHumanBoneName)
      const arm = this.chain(`${P}UpperArm` as VRMHumanBoneName, `${P}LowerArm` as VRMHumanBoneName, `${P}Hand` as VRMHumanBoneName, Z)
      if (arm) this.arms[s] = arm
      const chain = this.chain(`${P}UpperLeg` as VRMHumanBoneName, `${P}LowerLeg` as VRMHumanBoneName, `${P}Foot` as VRMHumanBoneName, Z.clone().negate())
      if (chain) {
        // Foot rest position in the hips' parent frame: the hips, then down the
        // leg. Every normalized bone has an identity rest rotation, so it is a sum.
        const upLeg = this.toV1(chain.upper.position.clone())
        const rest = this.hipsRest.clone().add(upLeg)
          .addScaledVector(chain.upperDir, chain.len1).addScaledVector(chain.lowerDir, chain.len2)
        const toes = this.bone(`${P}Toes` as VRMHumanBoneName)
        // Ankle to the ball of the foot along the floor: what a heel lift pivots on.
        const toeLen = toes ? Math.hypot(toes.position.x, toes.position.z) : chain.len2 * 0.3
        this.legs[s] = { chain, upLeg, rest, toes, toeLen, foot: new THREE.Vector3(), joint: new THREE.Vector3() }
      }
      const hand = this.bone(`${P}Hand` as VRMHumanBoneName)
      if (hand && arm) {
        // The hand points the way the forearm did at rest, unless a finger tells
        // us better (the middle finger's base is the hand's own long axis).
        const mid = this.bone(`${P}MiddleProximal` as VRMHumanBoneName)
        const dir = mid ? this.toV1(mid.position.clone()).normalize() : arm.lowerDir.clone()
        this.hands[s] = { bone: hand, dir, flexAxis: new THREE.Vector3().crossVectors(dir, PALM).normalize() }
      }
      // Fingers: each joint curls toward the palm (VRM1 −Y) about dir × palm.
      const list: Finger[] = []
      for (const f of FINGERS) {
        // VRM 1.0 names the thumb's joints differently (it has a metacarpal
        // instead of an intermediate); three-vrm maps a 0.x model onto these.
        const joints = f === 'Thumb' ? ['Metacarpal', 'Proximal', 'Distal'] : ['Proximal', 'Intermediate', 'Distal']
        const names = joints.map(j => this.bone(`${P}${f}${j}` as VRMHumanBoneName))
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

    // Shoulder joint relative to the hips, summed up the (identity-rest) chain.
    const upperArm = this.bone('leftUpperArm'), arm = this.arms['l']
    if (upperArm && arm && this.hips) {
      const at = new THREE.Vector3()
      for (let b: THREE.Object3D | null = upperArm; b && b !== this.hips; b = b.parent) at.add(b.position)
      this.toV1(at)
      const len = arm.len1 + arm.len2
      const legY = this.legs['l']?.upLeg.y ?? 0
      this.metrics = { shoulderX: Math.abs(at.x) / len, hipDrop: (at.y - legY) / len }
    }

    const all: VRMHumanBoneName[] = ['hips', 'spine', 'chest', 'upperChest', 'neck', 'head',
      'leftShoulder', 'rightShoulder', 'leftUpperArm', 'rightUpperArm', 'leftLowerArm', 'rightLowerArm',
      'leftHand', 'rightHand', 'leftUpperLeg', 'rightUpperLeg', 'leftLowerLeg', 'rightLowerLeg',
      'leftFoot', 'rightFoot', 'leftToes', 'rightToes']
    for (const n of all) { const b = this.bone(n); if (b) this.driven.push(b) }
    for (const s of SIDES) for (const f of this.fingers[s] ?? []) this.driven.push(...f.bones)
  }

  /** VRM0's normalized frame is VRM1's turned half a turn about Y. */
  private toV1(v: THREE.Vector3): THREE.Vector3 {
    if (this.mirror) { v.x = -v.x; v.z = -v.z }
    return v
  }
  private setQ(bone: THREE.Object3D | null | undefined, q: THREE.Quaternion) {
    if (!bone) return
    bone.quaternion.copy(q)
    if (this.mirror) { bone.quaternion.x = -q.x; bone.quaternion.z = -q.z }
  }

  private chain(a: VRMHumanBoneName, b: VRMHumanBoneName, c: VRMHumanBoneName, bend: THREE.Vector3): Chain | null {
    const upper = this.bone(a), lower = this.bone(b), end = this.bone(c)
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
      plane: new THREE.Vector3(), hasPlane: false,
    }
  }

  /**
   * Two-bone IK. `to` is the end effector relative to the chain's root joint,
   * `toward` the direction the middle joint should point; both in the chain's
   * parent frame (VRM1). `soft` compresses the reach near full extension.
   * Writes the two bones and returns the rotation of the lower bone in the
   * parent frame, for the end bone to build on.
   */
  private solve(c: Chain, to: THREE.Vector3, toward: THREE.Vector3, out: THREE.Quaternion, twist: number, soft: boolean) {
    const reach = c.len1 + c.len2
    let d = to.length()
    if (d < 1e-4) { dirT.set(0, -1, 0); d = 1e-4 } else dirT.copy(to).divideScalar(d)
    if (soft) d = softReach(d, reach * ARM_SOFT_FROM, reach * ARM_SOFT_MAX)
    const dc = Math.min(Math.max(d, Math.abs(c.len1 - c.len2) + 1e-4), reach * 0.999)
    // Law of cosines: the angle at the root between the target and the elbow.
    const cosA = (c.len1 * c.len1 + dc * dc - c.len2 * c.len2) / (2 * c.len1 * dc)
    const a = Math.acos(Math.max(-1, Math.min(1, cosA)))
    // The plane of the bend holds the target line and the pole. Where the pole
    // lines up with the limb it says nothing, and a pole blended THROUGH that
    // line swings the elbow right round: there, last frame's plane decides.
    const len = toward.length() || 1
    pp.copy(toward).divideScalar(len).addScaledVector(dirT, -toward.dot(dirT) / len)
    const s = pp.length()
    if (c.hasPlane && s < POLE_MIN) {
      v4.copy(c.plane).addScaledVector(dirT, -c.plane.dot(dirT))
      if (v4.lengthSq() > 1e-8) pp.addScaledVector(v4.normalize(), POLE_MIN - s)
    }
    if (pp.lengthSq() < 1e-10) pp.copy(Y).cross(dirT)
    pp.normalize()
    c.plane.copy(pp); c.hasPlane = true
    dUpper.copy(dirT).multiplyScalar(Math.cos(a)).addScaledVector(pp, Math.sin(a))
    dLower.copy(dirT).multiplyScalar(dc).addScaledVector(dUpper, -c.len1).normalize()
    // Hinge axis in the parent frame; for a straight limb, fall back to the pole.
    hinge.crossVectors(dUpper, dLower)
    if (hinge.lengthSq() < 1e-8) hinge.crossVectors(pp, dUpper)
    hinge.normalize()

    // Upper: the rotation taking (rest dir, rest hinge) onto (dUpper, hinge).
    const qUpper = frameRotation(c.upperDir, c.upperHinge, dUpper, hinge, q1)
    this.setQ(c.upper, qUpper)
    // Lower: the same, in the upper bone's frame. Not a hinge by the angle
    // between the two: a limb whose rest pose is not dead straight would miss
    // the target by that kink, in a direction that turns with the body.
    q3.copy(qUpper).invert()
    v4.copy(dLower).applyQuaternion(q3)
    v5.copy(hinge).applyQuaternion(q3)
    const qLower = frameRotation(c.lowerDir, c.lowerHinge, v4, v5, q2)
    // A twist about the forearm's own length moves nothing but the palm.
    if (twist) qLower.multiply(q3.setFromAxisAngle(c.lowerDir, twist))
    this.setQ(c.lower, qLower)
    return out.copy(qUpper).multiply(qLower)
  }

  /** Apply a pose. Call once a frame, before vrm.update(). */
  apply(p: Pose) {
    const H = this.height
    // Torso. Pitch + = bend forward, yaw + = turn to her left, roll + = lean to her left.
    const hpY = p['hpY'] ?? 0
    hipsQ.setFromEuler(e1.set(p['hpP'] ?? 0, hpY, -(p['hpR'] ?? 0), 'YXZ'))
    hipsInv.copy(hipsQ).invert()
    // Hips offsets are in the body's own heading, so "to her left" stays hers
    // through a turn.
    const cy = Math.cos(hpY), sy = Math.sin(hpY)
    const ox = (p['hpX'] ?? 0) * H, oz = (p['hpZ'] ?? 0) * H
    hipsPos.copy(this.hipsRest)
    hipsPos.x += ox * cy + oz * sy
    hipsPos.z += -ox * sy + oz * cy
    hipsPos.y += (p['hpH'] ?? 0) * H

    // Where each foot stands: its rest spot swung about the body's axis by the
    // foot's anchor angle (a step in a turn), plus its own offsets in that
    // heading, plus the rise of the ankle when the heel lifts off the ball.
    for (const s of SIDES) {
      const leg = this.legs[s]
      if (!leg) continue
      const out = s === 'l' ? 1 : -1
      const A = p[s + 'fA'] ?? 0
      const ca = Math.cos(A), sa = Math.sin(A)
      const heel = p[s + 'fHeel'] ?? 0
      const rx = leg.rest.x - this.hipsRest.x + out * (p[s + 'fX'] ?? 0) * H
      const rz = leg.rest.z - this.hipsRest.z + (p[s + 'fZ'] ?? 0) * H + leg.toeLen * (1 - Math.cos(heel))
      leg.foot.set(this.hipsRest.x + rx * ca + rz * sa,
        leg.rest.y + (p[s + 'fH'] ?? 0) * H + leg.toeLen * Math.sin(heel),
        this.hipsRest.z - rx * sa + rz * ca)
    }
    const L = this.legs['l'], R = this.legs['r']
    // Up on the balls of both feet lifts all of her: by the lower heel, so one
    // heel popped off the floor only bends that knee.
    if (L && R) {
      const up = Math.min(L.toeLen * Math.sin(p['lfHeel'] ?? 0), R.toeLen * Math.sin(p['rfHeel'] ?? 0))
      if (up > 0) hipsPos.y += up
    }
    // Weight: the hips ride over the loaded foot (+1 her left, −1 her right).
    const wt = p['wt'] ?? 0
    if (L && R && wt) {
      hipsPos.x += (L.foot.x - R.foot.x) * 0.5 * wt * WEIGHT_REACH
      hipsPos.z += (L.foot.z - R.foot.z) * 0.5 * wt * WEIGHT_REACH
    }
    // The hips come down as far as the straighter leg needs to keep its knee soft.
    let drop = 0
    for (const s of SIDES) {
      const leg = this.legs[s]
      if (!leg) continue
      leg.joint.copy(leg.upLeg).applyQuaternion(hipsQ).add(hipsPos)
      const dx = leg.foot.x - leg.joint.x, dz = leg.foot.z - leg.joint.z, dy = leg.joint.y - leg.foot.y
      const reach = leg.chain.len1 + leg.chain.len2
      const want = softReach(Math.hypot(dx, dy, dz), reach * LEG_SOFT_FROM, reach * LEG_SOFT_MAX)
      const flat = dx * dx + dz * dz
      if (dy > 0 && want * want > flat) drop = Math.max(drop, dy - Math.sqrt(want * want - flat))
    }
    hipsPos.y -= drop
    if (L) L.joint.y -= drop
    if (R) R.joint.y -= drop

    if (this.hips) {
      this.setQ(this.hips, hipsQ)
      this.toV1(this.hips.position.copy(hipsPos))   // to native (the mirror is its own inverse)
    }
    for (const [bone, k] of this.torso) {
      if (bone) this.setQ(bone, q1.setFromEuler(e1.set(p[k + 'P'] ?? 0, p[k + 'Y'] ?? 0, -(p[k + 'R'] ?? 0), 'YXZ')))
    }

    for (const s of SIDES) {
      const out = s === 'l' ? 1 : -1   // her left is +X: "outward" for the left arm
      const arm = this.arms[s]
      const hx = p[s + 'hx'] ?? 0, hy = p[s + 'hy'] ?? 0, hz = p[s + 'hz'] ?? 0
      // Shoulder: the pose's own shrug, plus the lift and reach a clavicle gives
      // on its own when the hand goes above the shoulder or across the body.
      const shrug = p[s + 'sh'] ?? 0, shrugF = p[s + 'shF'] ?? 0
      const lift = shrug + (arm ? 0.3 * smoothstep(-0.15, 0.85, hy) : 0)
      const fwd = shrugF + (arm ? 0.22 * smoothstep(0.05, 0.6, hz) * smoothstep(0.3, -0.3, hx) : 0)
      clavQ.setFromEuler(e1.set(0, -out * fwd, out * lift, 'XYZ'))
      this.setQ(this.shoulders[s], clavQ)

      if (arm) {
        // The target stays where the pose put it (undo the clavicle's turn),
        // except that a shrug the pose asked for takes the hand with it.
        q3.copy(clavQ).invert()
        target.set(out * hx, hy + shrug * SHRUG_CARRIES, hz + shrugF * SHRUG_CARRIES).multiplyScalar(arm.len1 + arm.len2).applyQuaternion(q3)
        pole.set(out * (p[s + 'px'] ?? 0), p[s + 'py'] ?? 0, p[s + 'pz'] ?? 0)
        if (pole.lengthSq() < 1e-6) pole.set(out * 0.3, -0.3, -1)
        pole.applyQuaternion(q3)
        const twist = (p[s + 'tw'] ?? 0) * out
        this.solve(arm, target, pole, lowerQ, twist * 0.5, true)

        // Hand: flex toward the palm, side-to-side deviation, and the other half
        // of the twist (split with the forearm so the wrist doesn't wring). The
        // palm faces −Y at rest in the VRM1 frame, for both hands.
        const hand = this.hands[s]
        if (hand) {
          q1.setFromAxisAngle(hand.dir, twist * 0.5)
            .multiply(q2.setFromAxisAngle(hand.flexAxis, p[s + 'fx'] ?? 0))
            .multiply(q2.setFromAxisAngle(PALM, (p[s + 'dv'] ?? 0) * out))
          this.setQ(hand.bone, q1)
        }

        // Fingers. `sp` fans them about the middle finger; `vee` parts the
        // index and middle evenly, which is what a peace sign is.
        const spread = p[s + 'sp'] ?? 0, vee = p[s + 'vee'] ?? 0
        for (const f of this.fingers[s] ?? []) {
          const curl = Math.max(-0.08, Math.min(1.1, p[s + f.key] ?? 0))
          const bends = f.thumb ? THUMB_BEND : FINGER_BEND
          for (let i = 0; i < f.bones.length; i++) {
            q1.setFromAxisAngle(f.axes[i]!, bends[i]! * curl)
            if (i === 0 && !f.thumb) {
              const fan = (f.order - 2) * 0.14 * spread + (f.order === 1 ? -0.5 : f.order === 2 ? 0.5 : 0) * vee
              if (fan) q1.multiply(q2.setFromAxisAngle(Y, -out * fan))
            }
            this.setQ(f.bones[i], q1)
          }
        }
      }

      // Legs: IK from wherever the hips are to the foot's spot on the floor.
      const leg = this.legs[s]
      if (leg) {
        const A = p[s + 'fA'] ?? 0
        const heel = p[s + 'fHeel'] ?? 0
        const yaw = A + out * (p[s + 'fY'] ?? 0)
        target.copy(leg.foot).sub(leg.joint).applyQuaternion(hipsInv)
        // The knee points over the toes, most of the way from the body's heading.
        const kneeYaw = hpY + 0.6 * Math.atan2(Math.sin(yaw - hpY), Math.cos(yaw - hpY))
        pole.set(out * 0.15, 0, 1).applyAxisAngle(Y, kneeYaw).applyQuaternion(hipsInv)
        this.solve(leg.chain, target, pole, lowerQ, 0, false)
        // The foot keeps its own heading and stays level with the floor
        // whatever the leg did above it, then takes the ankle pitch (toes
        // down +) and the heel lift; the toes stay flat under a lifted heel.
        q1.copy(hipsQ).multiply(lowerQ).invert()
          .multiply(q2.setFromAxisAngle(Y, yaw))
          .multiply(q2.setFromAxisAngle(X, (p[s + 'fP'] ?? 0) + heel))
        this.setQ(leg.chain.end, q1)
        if (leg.toes) this.setQ(leg.toes, q1.setFromAxisAngle(X, -heel))
      }
    }
  }

  /** Copy every driven bone's local transform (for blending a .vrma over us). */
  snapshot(into: THREE.Quaternion[], pos: THREE.Vector3) {
    for (let i = 0; i < this.driven.length; i++) (into[i] ??= new THREE.Quaternion()).copy(this.driven[i]!.quaternion)
    if (this.hips) pos.copy(this.hips.position)
  }
  /** Blend from a snapshot toward whatever is on the bones now, by w. */
  blendFrom(from: THREE.Quaternion[], pos: THREE.Vector3, w: number) {
    for (let i = 0; i < this.driven.length; i++) {
      const q = from[i]; if (!q) continue
      const b = this.driven[i]!
      q1.copy(b.quaternion)
      b.quaternion.copy(q).slerp(q1, w)
    }
    if (this.hips) this.hips.position.lerpVectors(pos, this.hips.position, w)
  }
}

/** Rotation that carries the frame (a, b) onto (a2, b2). Both pairs orthonormal-ish. */
function frameRotation(a: THREE.Vector3, b: THREE.Vector3, a2: THREE.Vector3, b2: THREE.Vector3, out: THREE.Quaternion) {
  fc.crossVectors(a, b).normalize()
  fa.crossVectors(fc, a).normalize()
  fd.crossVectors(a2, b2).normalize()
  fb.crossVectors(fd, a2).normalize()
  m1.makeBasis(a, fa, fc)
  m2.makeBasis(a2, fb, fd)
  m2.multiply(m1.transpose())
  return out.setFromRotationMatrix(m2)
}
