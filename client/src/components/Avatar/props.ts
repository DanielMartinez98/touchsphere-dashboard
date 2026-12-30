import * as THREE from 'three'
import type { VRM } from '@pixiv/three-vrm'

// ── Things she can take out ──────────────────────────────────────────────────
//
// The model ships one prop (the leek, a shape key). Anything else she holds is
// built here from a few boxes, so it needs no file, works on any model and
// costs a handful of triangles: a phone, and a handheld game console of no
// particular make.
//
// A gesture asks for one with `prop: { name, hand?, show }` (engine.ts). Like
// the leek, a prop appears rather than being picked up, so bring it out where
// the hand is hidden (behind her back) and it grows from nothing there.
//
//   · the PHONE rides in one hand: it is a child of that hand's bone, laid
//     across the palm the way a phone is held (long side along the knuckles,
//     the screen facing away from the palm, so a hand at her ear shows the
//     case and a hand turned to her face shows her the screen);
//   · the CONSOLE is gripped by its ends, palms on its sides, fingers round
//     the back and thumbs on the front. It belongs to one hand (`hand`) and
//     rides rigidly in it, so she can bring it out, hold it aloft and put it
//     away one-handed; when the other hand comes to the free end the console
//     settles between the two palms. A pose's wrists have to agree with that
//     grip (GRIP_WRAP, GRIP_DROP), or the hand and the case part company.

export type PropName = 'phone' | 'console'

const CASE = 0x35c9c2, GLASS = 0x0b1220, WHITE = 0xf4f6fa, PINK = 0xff5c9a

/** A hand's own axes, in the bone's local space, measured from the rest pose. */
interface HandFrame {
  bone: THREE.Object3D
  /** Along the fingers, out of the palm, and toward the index-finger side. */
  finger: THREE.Vector3; normal: THREE.Vector3; thumb: THREE.Vector3
  /** Wrist to the middle knuckle. */
  palm: number
}

function handFrame(vrm: VRM, side: 'left' | 'right'): HandFrame | null {
  const h = vrm.humanoid
  const bone = h?.getRawBoneNode(`${side}Hand`)
  const mid = h?.getRawBoneNode(`${side}MiddleProximal`)
  if (!bone || !mid) return null
  const index = h?.getRawBoneNode(`${side}IndexProximal`), little = h?.getRawBoneNode(`${side}LittleProximal`)
  bone.updateWorldMatrix(true, true)
  const inv = new THREE.Matrix4().copy(bone.matrixWorld).invert()
  const local = (o: THREE.Object3D) => o.getWorldPosition(new THREE.Vector3()).applyMatrix4(inv)
  const m = local(mid)
  const palm = m.length()
  const finger = m.clone().normalize()
  // Toward the index finger. Without those bones, guess from the rest pose:
  // arms out, thumbs forward.
  let thumb: THREE.Vector3
  if (index && little) thumb = local(index).sub(local(little))
  else thumb = new THREE.Vector3(0, 0, 1).transformDirection(inv)
  thumb.addScaledVector(finger, -thumb.dot(finger)).normalize()
  // Out of the palm: in the rest pose the palms face the floor.
  const normal = new THREE.Vector3().crossVectors(finger, thumb).normalize()
  const down = new THREE.Vector3(0, -1, 0).transformDirection(inv)
  if (normal.dot(down) < 0) normal.negate()
  return { bone, finger, normal, thumb, palm }
}

/** Lit by the room, but never darker than a third of its colour: the back of
 *  a prop faces away from the key light and went near black. */
const lambert = (color: number) => new THREE.MeshLambertMaterial({ color, emissive: new THREE.Color(color).multiplyScalar(0.38) })
function box(w: number, h: number, d: number, mat: THREE.Material, x = 0, y = 0, z = 0) {
  const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat)
  m.position.set(x, y, z)
  m.frustumCulled = false
  return m
}

/** A phone, in units of its own length: x across, y along, +z the screen. */
function buildPhone(screen: THREE.MeshBasicMaterial): THREE.Group {
  const g = new THREE.Group()
  // Pink: white was lost against her white shirt and gloves, teal in her hair.
  g.add(box(0.5, 1, 0.07, lambert(PINK)))
  g.add(box(0.44, 0.92, 0.012, screen, 0, 0, 0.037))
  // The camera bump on the back, and a charm of a stripe.
  g.add(box(0.16, 0.16, 0.02, lambert(0x2a3140), -0.12, 0.34, -0.04))
  g.add(box(0.502, 0.07, 0.072, lambert(WHITE), 0, -0.26, 0))
  g.add(box(0.502, 0.03, 0.072, lambert(CASE), 0, -0.33, 0))
  return g
}

/** How a hand sits on the end of the console, radians: the fingers point away
 *  from her and wrap this far in behind it, and hang this far below square. */
const GRIP_WRAP = 0.6, GRIP_DROP = 0.4

/** A slab with rounded corners, w by h by d, its edges softened. */
function slab(w: number, h: number, d: number, r: number, mat: THREE.Material, x = 0, y = 0, z = 0) {
  const p = new THREE.Shape(), X = w / 2, Y = h / 2
  p.moveTo(-X + r, -Y); p.lineTo(X - r, -Y); p.quadraticCurveTo(X, -Y, X, -Y + r)
  p.lineTo(X, Y - r); p.quadraticCurveTo(X, Y, X - r, Y); p.lineTo(-X + r, Y)
  p.quadraticCurveTo(-X, Y, -X, Y - r); p.lineTo(-X, -Y + r); p.quadraticCurveTo(-X, -Y, -X + r, -Y)
  const e = Math.min(0.012, d * 0.25)
  const g = new THREE.ExtrudeGeometry(p, { depth: d - 2 * e, bevelEnabled: true, bevelThickness: e, bevelSize: e, bevelOffset: -e, bevelSegments: 1, curveSegments: 4 })
  g.translate(0, 0, -(d - 2 * e) / 2)
  const m = new THREE.Mesh(g, mat)
  m.position.set(x, y, z)
  m.frustumCulled = false
  return m
}

/** A handheld console, in units of its own width: x across (+ toward her
 *  right hand), y up, +z the screen. Pink, so it stands out against her white
 *  shirt; the audience mostly sees its back, so the back has a star on it. */
function buildConsole(screen: THREE.MeshBasicMaterial): THREE.Group {
  const g = new THREE.Group()
  const body = lambert(PINK), trim = lambert(WHITE), dark = lambert(0x2a3140)
  g.add(slab(1, 0.46, 0.06, 0.15, body))
  // Shoulder buttons along the top edge, over each end.
  g.add(slab(0.2, 0.05, 0.045, 0.02, trim, -0.33, 0.235, 0))
  g.add(slab(0.2, 0.05, 0.045, 0.02, trim, 0.33, 0.235, 0))
  // The front: the screen in its frame, a cross to steer with under her left
  // thumb, two buttons under her right.
  g.add(slab(0.6, 0.37, 0.014, 0.03, lambert(GLASS), 0, 0, 0.027))
  g.add(box(0.54, 0.31, 0.006, screen, 0, 0, 0.034))
  g.add(box(0.1, 0.034, 0.016, dark, -0.39, 0.06, 0.034))
  g.add(box(0.034, 0.1, 0.016, dark, -0.39, 0.06, 0.034))
  g.add(slab(0.05, 0.05, 0.016, 0.024, trim, 0.42, 0.09, 0.034))
  g.add(slab(0.05, 0.05, 0.016, 0.024, trim, 0.36, 0.03, 0.034))
  // The back: a star, and a vent under it.
  const star = new THREE.Shape()
  for (let i = 0; i < 10; i++) {
    const r = i % 2 ? 0.05 : 0.11, t = Math.PI / 2 + i * Math.PI / 5
    star[i ? 'lineTo' : 'moveTo'](Math.cos(t) * r, Math.sin(t) * r)
  }
  const badge = new THREE.Mesh(new THREE.ExtrudeGeometry(star, { depth: 0.014, bevelEnabled: false }), trim)
  badge.position.set(0, 0.03, -0.042)
  badge.frustumCulled = false
  g.add(badge)
  g.add(box(0.26, 0.018, 0.01, dark, 0, -0.14, -0.03))
  return g
}

/** Where the console is when it rides in one hand, in that bone's own space. */
interface Grip { turn: THREE.Quaternion; at: THREE.Vector3; palm: THREE.Vector3 }
function consoleGrip(f: HandFrame, side: 'l' | 'r', width: number): Grip {
  // The hand's axes as the console sees them: her left hand has its left end.
  const inward = side === 'l' ? 1 : -1, c = Math.cos(GRIP_WRAP), s = Math.sin(GRIP_WRAP)
  const drop = new THREE.Matrix4().makeRotationX(GRIP_DROP)
  const held = new THREE.Matrix4().makeBasis(
    new THREE.Vector3(inward * s, 0, -c).applyMatrix4(drop),
    new THREE.Vector3(inward * c, 0, s).applyMatrix4(drop),
    new THREE.Vector3(0, 1, 0).applyMatrix4(drop))
  const turn = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(f.finger, f.normal, f.thumb).multiply(held.invert()))
  const palm = f.finger.clone().multiplyScalar(f.palm * 0.5)
  return { turn, palm, at: palm.clone().add(new THREE.Vector3(inward * width * PALM_AT, 0, -width * CASE_OUT).applyQuaternion(turn)) }
}
/** A palm's distance from the console's middle, as a share of its width. */
const PALM_AT = 0.45
/** And how far the case sits beyond the palms, away from her: the thumbs lie on
 *  its face and the fingers on its back, with the hand clear of the edge. */
const CASE_OUT = 0.065

const a = new THREE.Vector3(), b = new THREE.Vector3(), x = new THREE.Vector3(), y = new THREE.Vector3(), z = new THREE.Vector3()
const basis = new THREE.Matrix4()
const turnA = new THREE.Quaternion(), turnB = new THREE.Quaternion(), spot = new THREE.Vector3()

export class Props {
  private hands: Partial<Record<'l' | 'r', HandFrame>> = {}
  private phone: THREE.Group
  private phoneScreen = new THREE.MeshBasicMaterial({ color: 0x9be8ff })
  private phoneOn: 'l' | 'r' | null = null
  private phoneLen: number
  private console: THREE.Group
  private consoleScreen = new THREE.MeshBasicMaterial({ color: 0x7dffb0 })
  private root: THREE.Object3D
  private consoleWidth: number
  private grips: Partial<Record<'l' | 'r', Grip>> = {}
  private held: PropName | null = null
  private heldHand: 'l' | 'r' = 'r'
  private level = 0
  private colour = new THREE.Color()

  /** Build while the model is still in its rest pose: the hands are measured from it. */
  constructor(vrm: VRM, root: THREE.Object3D) {
    this.root = root
    const l = handFrame(vrm, 'left'), r = handFrame(vrm, 'right')
    if (l) this.hands.l = l
    if (r) this.hands.r = r
    const palm = (r ?? l)?.palm ?? 0.07
    // In the bone's own units: a bone under a scaled parent still gets a
    // phone its hand's size.
    this.phoneLen = palm * 1.75
    this.phone = buildPhone(this.phoneScreen)
    this.phone.visible = false
    // The console lives in the scene, sized in world units.
    const ws = (r ?? l)?.bone.getWorldScale(new THREE.Vector3()).x ?? 1
    this.consoleWidth = palm * ws * 2.9
    if (l) this.grips.l = consoleGrip(l, 'l', this.consoleWidth / ws)
    if (r) this.grips.r = consoleGrip(r, 'r', this.consoleWidth / ws)
    this.console = buildConsole(this.consoleScreen)
    this.console.visible = false
    root.add(this.console)
  }

  get ready() { return !!this.hands.l && !!this.hands.r }

  private mountPhone(side: 'l' | 'r') {
    const f = this.hands[side]
    if (!f || this.phoneOn === side) return
    f.bone.add(this.phone)
    // Long side along the knuckles (up toward the index finger), screen away
    // from the palm. It lies ON the palm, a palm's thickness out from the bone
    // (nearer and it is inside the hand), and stands well clear of the index
    // finger, so there is a phone to see above the hand.
    basis.makeBasis(f.finger, f.thumb, f.normal)
    if (basis.determinant() < 0) basis.makeBasis(a.copy(f.finger).negate(), f.thumb, f.normal)
    this.phone.quaternion.setFromRotationMatrix(basis)
    this.phone.position.copy(f.finger).multiplyScalar(f.palm * 0.62)
      .addScaledVector(f.normal, f.palm * 0.58)
      .addScaledVector(f.thumb, f.palm * 0.6)
    this.phoneOn = side
  }

  /** Once a frame, after the skeleton is posed. `want` 0 puts everything away.
   *  The prop follows `want` over a few frames, so a gesture that is cut off
   *  (she is spoken to mid-call) does not leave it to vanish in one. */
  update(name: PropName | null, hand: 'l' | 'r', want: number, time: number, dt: number) {
    if (name && want > 0.01) { this.held = name; this.heldHand = hand } else want = 0
    if (!this.held) return
    this.level += (want - this.level) * Math.min(1, dt * 16)
    if (want === 0 && this.level < 0.02) this.level = 0
    const amount = this.level
    const on = amount > 0 ? this.held : null
    if (!on) this.held = null
    hand = this.heldHand
    this.phone.visible = on === 'phone'
    this.console.visible = on === 'console'
    if (on === 'phone') {
      this.mountPhone(hand)
      this.phone.scale.setScalar(this.phoneLen * amount)
      // A screen that is on: it breathes a little.
      this.phoneScreen.color.setHSL(0.53, 0.8, 0.72 + Math.sin(time * 3.1) * 0.04)
    } else if (on === 'console') {
      const other = hand === 'l' ? 'r' : 'l'
      const f = this.hands[hand], g = this.grips[hand], f2 = this.hands[other], g2 = this.grips[other]
      if (!f || !g || !f2 || !g2) { this.console.visible = false; return }
      f.bone.updateWorldMatrix(true, false); f2.bone.updateWorldMatrix(true, false)
      this.root.updateWorldMatrix(true, false)
      this.root.getWorldQuaternion(turnB).invert()
      const at = this.console.position, turn = this.console.quaternion
      // As the hand that owns it carries it.
      this.root.worldToLocal(f.bone.localToWorld(at.copy(g.at)))
      f.bone.getWorldQuaternion(turn).premultiply(turnB).multiply(g.turn)
      // As both hold it: its long side from palm to palm, faced the way the
      // two wrists agree on.
      this.root.worldToLocal(f.bone.localToWorld(a.copy(g.palm)))
      this.root.worldToLocal(f2.bone.localToWorld(b.copy(g2.palm)))
      const toRight = hand === 'l' ? 1 : -1
      // How far the other palm is from the free end: on it, the console is in
      // both hands; as it comes or goes, somewhere between.
      const free = spot.set(toRight * this.consoleWidth * PALM_AT, 0, this.consoleWidth * CASE_OUT).applyQuaternion(turn).add(at).distanceTo(b) / this.consoleWidth
      let both = 1 - Math.max(0, Math.min(1, (free - 0.18) / 0.5))
      both *= both * (3 - 2 * both)
      if (both > 0) {
        x.subVectors(b, a).multiplyScalar(toRight).normalize()
        f2.bone.getWorldQuaternion(turnA).premultiply(turnB).multiply(g2.turn)
        z.set(0, 0, 1).applyQuaternion(turn).add(y.set(0, 0, 1).applyQuaternion(turnA))
        z.addScaledVector(x, -z.dot(x)).normalize()
        y.crossVectors(z, x)
        turn.slerp(turnA.setFromRotationMatrix(basis.makeBasis(x, y, z)), both)
        at.lerp(a.add(b).multiplyScalar(0.5).addScaledVector(z, -this.consoleWidth * CASE_OUT), both)
      }
      this.console.scale.setScalar(Math.max(1e-3, this.consoleWidth * amount))
      // The game on its screen: the scene changes about once a second, and
      // flickers a little with the action.
      const beat = Math.floor(time * 1.2)
      const h = ((beat * 0.37) % 1 + 1) % 1
      this.consoleScreen.color.copy(this.colour.setHSL(h, 0.7, 0.66 + Math.sin(time * 17) * 0.04))
    }
  }

  dispose() {
    for (const g of [this.phone, this.console]) {
      g.removeFromParent()
      g.traverse((o) => {
        const m = o as THREE.Mesh
        if (!m.isMesh) return
        m.geometry.dispose()
        ;(m.material as THREE.Material).dispose()
      })
    }
  }
}
