import * as THREE from 'three'
import {
  VRMSpringBoneCollider, VRMSpringBoneColliderShapeSphere, VRMSpringBoneJoint,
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
