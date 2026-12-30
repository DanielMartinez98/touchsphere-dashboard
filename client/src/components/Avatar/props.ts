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
//   · the CONSOLE is held in both: it is placed every frame between the two
//     palms, its long side from hand to hand and its screen turned to her
//     face, so it follows whatever the arms do and the poses only have to
//     bring the hands a console's width apart (`consoleSpan`, in metres).

export type PropName = 'phone' | 'console'

const CASE = 0x35c9c2, CASE_DARK = 0x1c8f8d, GLASS = 0x0b1220, WHITE = 0xf4f6fa, PINK = 0xff5c9a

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
  g.add(box(0.5, 1, 0.07, lambert(WHITE)))
  g.add(box(0.44, 0.92, 0.012, screen, 0, 0, 0.037))
  // The camera bump on the back, and a charm of a stripe.
  g.add(box(0.16, 0.16, 0.02, lambert(0x2a3140), -0.12, 0.34, -0.04))
  g.add(box(0.502, 0.07, 0.072, lambert(PINK), 0, -0.26, 0))
  g.add(box(0.502, 0.03, 0.072, lambert(CASE), 0, -0.33, 0))
  return g
}

/** A handheld console, in units of its own width: x across, y up, +z the screen. */
function buildConsole(screen: THREE.MeshBasicMaterial): THREE.Group {
  const g = new THREE.Group()
  const body = lambert(WHITE), grip = lambert(CASE), dark = lambert(0x2a3140)
  g.add(box(0.62, 0.42, 0.07, body))
  g.add(box(0.2, 0.42, 0.09, grip, -0.4, 0, 0))
  g.add(box(0.2, 0.42, 0.09, grip, 0.4, 0, 0))
  g.add(box(0.54, 0.34, 0.012, lambert(GLASS), 0, 0, 0.036))
  g.add(box(0.5, 0.3, 0.012, screen, 0, 0, 0.04))
  // A cross to steer with on her left, two buttons on her right.
  g.add(box(0.1, 0.034, 0.02, dark, -0.4, 0.03, 0.05))
  g.add(box(0.034, 0.1, 0.02, dark, -0.4, 0.03, 0.05))
  g.add(box(0.045, 0.045, 0.02, lambert(PINK), 0.43, 0.07, 0.05))
  g.add(box(0.045, 0.045, 0.02, lambert(CASE_DARK), 0.37, -0.01, 0.05))
  return g
}

const a = new THREE.Vector3(), b = new THREE.Vector3(), x = new THREE.Vector3(), y = new THREE.Vector3(), z = new THREE.Vector3()
const basis = new THREE.Matrix4()

export class Props {
  private hands: Partial<Record<'l' | 'r', HandFrame>> = {}
  private head: THREE.Object3D | null
  private phone: THREE.Group
  private phoneScreen = new THREE.MeshBasicMaterial({ color: 0x9be8ff })
  private phoneOn: 'l' | 'r' | null = null
  private phoneLen: number
  private console: THREE.Group
  private consoleScreen = new THREE.MeshBasicMaterial({ color: 0x7dffb0 })
  private root: THREE.Object3D
  /** How far apart the wrists should be for the console to sit in both hands, metres. */
  readonly consoleSpan: number
  private consoleWidth: number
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
    this.head = vrm.humanoid?.getRawBoneNode('head') ?? null
    const palm = (r ?? l)?.palm ?? 0.07
    // In the bone's own units: a bone under a scaled parent still gets a
    // phone its hand's size.
    this.phoneLen = palm * 1.65
    this.phone = buildPhone(this.phoneScreen)
    this.phone.visible = false
    // The console lives in the scene, sized in world units.
    const ws = (r ?? l)?.bone.getWorldScale(new THREE.Vector3()).x ?? 1
    this.consoleWidth = palm * ws * 2.7
    this.consoleSpan = this.consoleWidth * 0.86
    this.console = buildConsole(this.consoleScreen)
    this.console.visible = false
    root.add(this.console)
  }

  get ready() { return !!this.hands.l && !!this.hands.r }

  private mountPhone(side: 'l' | 'r') {
    const f = this.hands[side]
    if (!f || this.phoneOn === side) return
    f.bone.add(this.phone)
    // Long side along the knuckles (up toward the index finger), flat on the
    // palm, screen away from it.
    basis.makeBasis(f.finger, f.thumb, f.normal)
    if (basis.determinant() < 0) basis.makeBasis(a.copy(f.finger).negate(), f.thumb, f.normal)
    this.phone.quaternion.setFromRotationMatrix(basis)
    this.phone.position.copy(f.finger).multiplyScalar(f.palm * 0.62)
      .addScaledVector(f.normal, f.palm * 0.2)
      .addScaledVector(f.thumb, f.palm * 0.25)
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
    let amount = this.level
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
      const l = this.hands.l, r = this.hands.r
      if (!l || !r) { this.console.visible = false; return }
      // Between the palms, in the root's own space.
      l.bone.updateWorldMatrix(true, false); r.bone.updateWorldMatrix(true, false)
      a.copy(l.finger).multiplyScalar(l.palm * 0.5).applyMatrix4(l.bone.matrixWorld)
      b.copy(r.finger).multiplyScalar(r.palm * 0.5).applyMatrix4(r.bone.matrixWorld)
      this.root.updateWorldMatrix(true, false)
      this.root.worldToLocal(a); this.root.worldToLocal(b)
      // x from her left hand to her right as SHE sees the screen, so the
      // steering cross is under her left thumb.
      x.subVectors(a, b)
      // It only exists while both hands are on it: hands still apart (on
      // their way round from behind her) would stretch it between them.
      const apart = x.length()
      amount *= 1 - Math.max(0, Math.min(1, (apart - this.consoleSpan * 1.3) / (this.consoleSpan * 0.5)))
      if (amount <= 0.01) { this.console.visible = false; return }
      x.normalize()
      this.console.position.addVectors(a, b).multiplyScalar(0.5)
      if (this.head) { this.head.getWorldPosition(z); this.root.worldToLocal(z); z.sub(this.console.position) } else z.set(0, 1, 0)
      z.addScaledVector(x, -z.dot(x)).normalize()
      y.crossVectors(z, x)
      basis.makeBasis(x, y, z)
      this.console.quaternion.setFromRotationMatrix(basis)
      // The thumbs sit on its face: a little toward her from the palms.
      this.console.position.addScaledVector(z, -this.consoleWidth * 0.03).addScaledVector(y, this.consoleWidth * 0.06)
      this.console.scale.setScalar(this.consoleWidth * amount)
      // The game on its screen: colours that jump a few times a second.
      const beat = Math.floor(time * 5)
      const h = ((beat * 0.37) % 1 + 1) % 1
      this.consoleScreen.color.copy(this.colour.setHSL(h, 0.75, 0.62))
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
