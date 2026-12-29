import * as THREE from 'three'
import {
  VRMSpringBoneCollider, VRMSpringBoneColliderShapeCapsule, VRMSpringBoneColliderShapeSphere, VRMSpringBoneJoint,
  type VRM, type VRMSpringBoneColliderGroup, type VRMSpringBoneJointSettings,
} from '@pixiv/three-vrm'

// ── Springs the model forgot ─────────────────────────────────────────────────
//
// A VRM lists which bones are spring bones, and a VRChat export often lists
// only some of them. miku-nt declares the twin-tails, the fringe, the chain
// and most of the skirt, but its four necktie chains, four skirt strands and
// the flared sleeve ends have bones and no springs, so the tie stays glued to
// a chest that hops and the sleeves stay rigid on a waving arm.
//
// This finds bones that are named like loose things, are not part of the
// humanoid and have no spring, and gives them one. It goes by name patterns
// and by what the model already has, so on a model with other names (or with
// everything declared) it does nothing.

interface Family {
  match: RegExp
  /** Used when no bone of the family is sprung already; otherwise a sprung
   *  sibling's own settings and colliders are copied, so the new strands move
   *  like the ones beside them. hitRadius is a fraction of her height. */
  settings: { stiffness: number; dragForce: number; gravityPower: number; hitRadius: number }
  /** Keep it out of the chest (fitted at load so it rests just clear). */
  torso?: boolean
}

// From the guide (§6): a tie is light and quick and settles in about 0.4 s;
// sleeve ends are stiff with one small overshoot; skirt and hair copy their
// siblings and these values only apply on a model with none.
const FAMILIES: Family[] = [
  { match: /neck.?tie|(^|[^a-z])tie(?![a-z])|ribbon|scarf/i, settings: { stiffness: 1.6, dragForce: 0.45, gravityPower: 0.25, hitRadius: 0.007 }, torso: true },
  { match: /arm.?cover|sleeve|cuff/i, settings: { stiffness: 2.4, dragForce: 0.5, gravityPower: 0.15, hitRadius: 0.01 } },
  { match: /skirt/i, settings: { stiffness: 2.5, dragForce: 0.5, gravityPower: 0.12, hitRadius: 0.009 } },
  { match: /twin.?tail|hair|ahoge|braid|pony/i, settings: { stiffness: 2.0, dragForce: 0.4, gravityPower: 0.15, hitRadius: 0.006 } },
]

const isBone = (o: THREE.Object3D): o is THREE.Bone => (o as THREE.Bone).isBone === true
const tmp = new THREE.Vector3()

/** The largest sphere behind `points` at this bone that touches none of them:
 *  a stand-in for the chest that the tie rests just clear of. */
function fitTorso(bone: THREE.Object3D, points: THREE.Vector3[], height: number, margin: number): VRMSpringBoneCollider | null {
  // Behind the bone's own joint, toward the middle of the ribcage. The scene
  // faces +Z after rotateVRM0, so "behind" is −Z for either VRM version.
  const centre = bone.getWorldPosition(new THREE.Vector3()).add(tmp.set(0, 0.02 * height, -0.03 * height))
  let radius = 0.09 * height
  for (const p of points) radius = Math.min(radius, p.distanceTo(centre) - margin)
  if (radius < 0.025 * height) return null
  const collider = new VRMSpringBoneCollider(new VRMSpringBoneColliderShapeSphere({ radius, offset: bone.worldToLocal(centre) }))
  bone.add(collider)
  return collider
}

/** Add spring joints to loose bones the model did not declare. Returns how
 *  many. Call before the springs' initial state is taken. */
export function addMissingSprings(vrm: VRM, height: number): number {
  const manager = vrm.springBoneManager
  if (!manager) return 0
  vrm.scene.updateMatrixWorld(true)
  const sprung = new Map<THREE.Object3D, VRMSpringBoneJoint>()
  for (const j of manager.joints) sprung.set(j.bone, j)
  const humanoid = new Set<THREE.Object3D>()
  for (const b of Object.values(vrm.humanoid?.humanBones ?? {})) if (b?.node) humanoid.add(b.node)

  let added = 0
  for (const family of FAMILIES) {
    const loose: THREE.Bone[] = []
    let sibling: VRMSpringBoneJoint | undefined
    vrm.scene.traverse((o) => {
      if (!isBone(o) || humanoid.has(o) || !family.match.test(o.name)) return
      const joint = sprung.get(o)
      if (joint) sibling ??= joint
      // A chain's root hangs off the body and is the first thing to swing; one
      // whose children are all sprung already was left rigid on purpose.
      else if (!o.children.some(c => sprung.has(c))) loose.push(o)
    })
    if (!loose.length) continue

    const base: Partial<VRMSpringBoneJointSettings> = sibling
      ? { ...sibling.settings, gravityDir: sibling.settings.gravityDir.clone() }
      : { ...family.settings, hitRadius: family.settings.hitRadius * height }
    const groups: VRMSpringBoneColliderGroup[] = sibling ? [...sibling.colliderGroups] : []
    if (family.torso && !sibling) {
      const points = loose.map(b => b.getWorldPosition(new THREE.Vector3()))
      const colliders = ['upperChest', 'chest', 'spine']
        .map(n => vrm.humanoid?.getRawBoneNode(n as 'chest'))
        .map(b => (b ? fitTorso(b, points, height, (base.hitRadius ?? 0) + 0.004 * height) : null))
        .filter((c): c is VRMSpringBoneCollider => !!c)
      if (colliders.length) groups.push({ colliders, name: 'torso (fitted)' })
    }
    for (const bone of loose) {
      const child = bone.children.find(isBone) ?? null
      const joint = new VRMSpringBoneJoint(bone, child, base, groups)
      manager.addJoint(joint)
      sprung.set(bone, joint)
      added++
    }
  }
  return added
}

// ── Long hair has weight ─────────────────────────────────────────────────────
//
// A VRM spring pulls every link back to its rest direction RELATIVE TO ITS
// PARENT, with one stiffness for the whole chain. On a fringe that is right. On
// a twin-tail thirteen links long it makes the tail a stick fixed to the head:
// tilt the head five degrees in a wave and a metre of hair swings out sideways
// like a lever, with the model's own settings as much as with looser ones
// (filmed both, 2026-12-27). Real long hair hangs from the head; only the first
// few links know which way the head points.
//
// So a long hair chain gets settings by depth: the model's stiffness at the
// root falling to about a quarter of it at the tip, gravity rising the other
// way, and enough drag that a swing dies in about a second. It also gets the
// forearms and hands as colliders, since those are what pass through it.

const LONG_HAIR = /twin.?tail|pony|braid|long.?hair/i
/** Links before a chain counts as long: a fringe or a bob is left alone. */
const LONG_CHAIN = 6
/** Depth at which the tip values are reached. */
const TIP_DEPTH = 10
const TIP_STIFFNESS = 0.27
const HAIR_GRAVITY: [root: number, tip: number] = [0.25, 0.75]
const HAIR_DRAG = 0.7

/** Make long hair chains hang and swing as if they had weight, and keep them
 *  off the forearms and hands. Returns how many joints it changed. Call before
 *  the springs' initial state is taken. */
export function weighLongHair(vrm: VRM, height: number): number {
  const manager = vrm.springBoneManager
  if (!manager) return 0
  const named = (b: THREE.Object3D | null): b is THREE.Object3D => !!b && LONG_HAIR.test(b.name)
  const depthOf = (b: THREE.Object3D) => { let n = 0; for (let o: THREE.Object3D | null = b; named(o); o = o.parent) n++; return n }
  const below = (b: THREE.Object3D): number => 1 + Math.max(0, ...b.children.filter(named).map(below))
  const joints = [...manager.joints].filter(j => named(j.bone))
  const long = joints.filter(j => depthOf(j.bone) + below(j.bone) - 1 >= LONG_CHAIN)
  if (!long.length) return 0

  // Forearm capsule and hand sphere per side, sized from the bones themselves.
  const colliders: VRMSpringBoneCollider[] = []
  for (const side of ['left', 'right'] as const) {
    const fore = vrm.humanoid?.getRawBoneNode(`${side}LowerArm`), hand = vrm.humanoid?.getRawBoneNode(`${side}Hand`)
    if (!fore || !hand) continue
    const radius = 0.022 * height
    const arm = new VRMSpringBoneCollider(new VRMSpringBoneColliderShapeCapsule({ radius, tail: hand.position.clone() }))
    fore.add(arm)
    const mid = vrm.humanoid?.getRawBoneNode(`${side}MiddleProximal`)
    const palm = new VRMSpringBoneCollider(new VRMSpringBoneColliderShapeSphere({ radius: radius * 1.2, offset: mid ? mid.position.clone().multiplyScalar(0.6) : new THREE.Vector3() }))
    hand.add(palm)
    colliders.push(arm, palm)
  }
  const arms: VRMSpringBoneColliderGroup | null = colliders.length ? { colliders, name: 'arms (fitted)' } : null

  for (const j of long) {
    const k = Math.min(1, depthOf(j.bone) / TIP_DEPTH)
    const st = j.settings
    st.stiffness *= 1 + (TIP_STIFFNESS - 1) * k
    st.gravityPower = Math.max(st.gravityPower, HAIR_GRAVITY[0] + (HAIR_GRAVITY[1] - HAIR_GRAVITY[0]) * k)
    st.dragForce = Math.max(st.dragForce, HAIR_DRAG)
    // The array is often shared by a whole group of joints.
    if (arms && !j.colliderGroups.includes(arms)) j.colliderGroups.push(arms)
  }
  return long.length
}
