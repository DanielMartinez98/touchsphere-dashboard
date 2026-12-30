import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import * as THREE from 'three'
import type { VRM, VRMHumanBoneName } from '@pixiv/three-vrm'
import Avatar from '../components/Avatar/Avatar'
import { GESTURES, gestureDuration } from '../components/Avatar/motions'
import { dispatchCue } from '../utils/avatarCues'
import { setMouthLevelOverride } from '../utils/lipsync'
import type { AppMode } from '../hooks/useAppMode'
import { forcedHouse } from '../hooks/useHouseState'

// Avatar lab — a dev-only page (client/avatar-lab.html) that mounts nothing
// but the 3D avatar and hands a script the controls a reviewer needs: fire a
// cue, switch stance, orbit the camera, read the bones, step time one frame at
// a time. scripts/avatar-lab/film.mjs drives it into contact sheets and motion
// traces. Not a build input, so none of this ships.
//
// URL: ?w=480&h=720&seed=1&zoom=0.8&offset=0   (offset: the framing slid up, in frame heights, for a face close-up)

const params = new URLSearchParams(location.search)
const num = (k: string, d: number) => { const v = Number(params.get(k)); return params.has(k) && Number.isFinite(v) ? v : d }
const W = num('w', 480), H = num('h', 720)
const BG = params.get('bg') ?? '#808080'
// ?house=rain,record,claude,unwell films the house's state around her.
const HOUSE = forcedHouse() ?? undefined

// Idle flourishes, blinks and saccades are Math.random; seeded (mulberry32) so
// two runs of the same shot film the same thing.
let seed = num('seed', 1) >>> 0
Math.random = () => {
  seed = (seed + 0x6d2b79f5) >>> 0
  let t = seed
  t = Math.imul(t ^ (t >>> 15), t | 1)
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

// A WebGL canvas read outside the task that drew it comes back blank unless
// the buffer is preserved; forced here, before the Avatar makes its context.
const getContext = HTMLCanvasElement.prototype.getContext
HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string, attrs?: object) {
  return getContext.call(this, type, type.startsWith('webgl') ? { ...attrs, preserveDrawingBuffer: true } : attrs)
} as typeof getContext

// Frames on demand. Once frozen, the Avatar's requestAnimationFrame callbacks
// wait in a queue and tick() runs them — exactly one frame per call, however
// slow the software renderer is. The script moves the clock between ticks.
const realRaf = window.requestAnimationFrame.bind(window)
let frozen = false
let queue: FrameRequestCallback[] = []
const flush = () => { const q = queue; queue = []; for (const cb of q) cb(performance.now()) }
window.requestAnimationFrame = (cb) => {
  queue.push(cb)
  if (!frozen) realRaf(() => { if (!frozen) flush() })
  return 0
}

interface Debug { vrm: VRM; renderer: THREE.WebGLRenderer; scene: THREE.Scene; camera: THREE.PerspectiveCamera }
const debug = () => (window as unknown as { __avatarDebug?: Debug }).__avatarDebug

interface LabState { mode: AppMode; listening: boolean; speaking: boolean; volume: number; yaw: number }
let state: LabState = { mode: 'work', listening: false, speaking: false, volume: 0, yaw: 0 }
// flushSync, so a change is in the Avatar's refs before the next tick().
const update = (patch: Partial<LabState>) => { state = { ...state, ...patch }; flushSync(() => root.render(page(state))) }

let resolveReady: () => void = () => {}
let failed = ''

// What bones() reports. "shoulder" is the upper-arm joint, "hand" the wrist,
// "tip" the last index-finger bone the model has, "mid" the middle finger's.
const BONES: Record<string, VRMHumanBoneName[]> = {
  head: ['head'], chest: ['chest', 'upperChest', 'spine'], hips: ['hips'],
  shoulderL: ['leftUpperArm'], shoulderR: ['rightUpperArm'],
  elbowL: ['leftLowerArm'], elbowR: ['rightLowerArm'],
  handL: ['leftHand'], handR: ['rightHand'],
  tipL: ['leftIndexDistal', 'leftIndexIntermediate', 'leftIndexProximal'],
  tipR: ['rightIndexDistal', 'rightIndexIntermediate', 'rightIndexProximal'],
  midL: ['leftMiddleDistal', 'leftMiddleIntermediate', 'leftMiddleProximal'],
  midR: ['rightMiddleDistal', 'rightMiddleIntermediate', 'rightMiddleProximal'],
  kneeL: ['leftLowerLeg'], kneeR: ['rightLowerLeg'],
  footL: ['leftFoot'], footR: ['rightFoot'],
}
const v = new THREE.Vector3()
const r4 = (n: number) => Math.round(n * 1e4) / 1e4

// ── Clipping ─────────────────────────────────────────────────────────────────
// How far each forearm and hand is inside her body this frame, in metres
// (0 = clear). The body is a few capsules hung on the bones, sized from her
// own shoulder width, so it is an estimate good to a couple of centimetres:
// a rest ON the body reads 0 to 0.02, a pass THROUGH it reads 0.04 and up.
// The pictures have the last word.
const ca = new THREE.Vector3(), cb = new THREE.Vector3(), cp = new THREE.Vector3(), cq = new THREE.Vector3(), up = new THREE.Vector3()
const vec = (a: number[]) => new THREE.Vector3(a[0], a[1], a[2])
const side = new THREE.Vector3()
/** Distance from point p to segment a-b. `wide` > 1 makes the capsule that
 *  much wider across her shoulders than it is deep (a body is not round). */
function segDist(p: THREE.Vector3, a: THREE.Vector3, b: THREE.Vector3, wide = 1) {
  cb.subVectors(b, a)
  const l2 = cb.lengthSq(), k = l2 > 1e-9 ? Math.min(1, Math.max(0, ca.subVectors(p, a).dot(cb) / l2)) : 0
  cq.copy(a).addScaledVector(cb, k).sub(p)
  if (wide !== 1) cq.addScaledVector(side, -cq.dot(side) * (1 - 1 / wide))
  return cq.length()
}
function clip(vrm: VRM, b: Record<string, number[]>) {
  const need = ['head', 'chest', 'hips', 'shoulderL', 'shoulderR', 'elbowL', 'elbowR', 'handL', 'handR', 'kneeL', 'kneeR']
  if (need.some(n => !b[n])) return null
  const S = vec(b.shoulderL!).distanceTo(vec(b.shoulderR!)) / 2          // half the shoulder span
  const hips = vec(b.hips!), chest = vec(b.chest!), head = vec(b.head!)
  const neck = vec(b.shoulderL!).add(vec(b.shoulderR!)).multiplyScalar(0.5)
  const headNode = vrm.humanoid.getRawBoneNode('head')!
  up.set(0, 1, 0).applyQuaternion(headNode.getWorldQuaternion(new THREE.Quaternion()))
  const skull = head.clone().addScaledVector(up, S * 0.75)
  const thighs = vec(b.kneeL!).add(vec(b.kneeR!)).multiplyScalar(0.5).lerp(hips, 0.45)
  side.subVectors(vec(b.shoulderL!), vec(b.shoulderR!)).normalize()
  // [name, segment start, segment end, half depth front to back, width / depth]
  const body: [string, THREE.Vector3, THREE.Vector3, number, number][] = [
    ['torso', hips, chest, S * 0.52, 1.6], ['torso', chest, neck, S * 0.55, 1.5],
    ['head', skull, skull, S * 1.15, 1],
    ['skirt', hips, thighs, S * 0.6, 1.9],
  ]
  const out: Record<string, number> = { torso: 0, head: 0, skirt: 0, arms: 0 }
  for (const s of ['L', 'R'] as const) {
    const elbow = vec(b['elbow' + s]!), hand = vec(b['hand' + s]!), tip = b['tip' + s] ? vec(b['tip' + s]!) : hand
    // Probes down the forearm (the sleeve widens toward the wrist) and the hand.
    const probes: [THREE.Vector3, number][] = [0.35, 0.6, 0.85].map(k => [cp.clone().lerpVectors(elbow, hand, k), 0.035 + 0.02 * k] as [THREE.Vector3, number])
    probes.push([hand, 0.03], [hand.clone().lerp(tip, 0.6), 0.02])
    for (const [p, r] of probes) for (const [name, a, c, R, wide] of body) {
      const depth = R + r - segDist(p, a, c, wide)
      if (depth > out[name]!) out[name] = r4(depth)
    }
    // This forearm through the other arm (upper arm and forearm; not the hands, which may meet).
    const o = s === 'L' ? 'R' : 'L'
    const oSh = vec(b['shoulder' + o]!), oEl = vec(b['elbow' + o]!), oHa = vec(b['hand' + o]!)
    for (const [p, r] of probes.slice(0, 3)) {
      const depth = Math.max(0.04 + r - segDist(p, oSh, oEl), 0.04 + r - segDist(p, oEl, cp.clone().lerpVectors(oEl, oHa, 0.7)))
      if (depth > out.arms!) out.arms = r4(depth)
    }
  }
  return out
}

function bones() {
  const d = debug()
  if (!d) return null
  d.vrm.scene.updateMatrixWorld(true)
  const out: Record<string, number[] | number | Record<string, number> | null> = {}
  for (const [name, candidates] of Object.entries(BONES)) {
    const node = candidates.map(c => d.vrm.humanoid.getRawBoneNode(c)).find(Boolean)
    if (node) out[name] = node.getWorldPosition(v).toArray().map(r4)
  }
  out['clip'] = clip(d.vrm, out as Record<string, number[]>)
  out['rootY'] = r4(d.vrm.scene.position.y)
  out['rootYaw'] = r4(d.vrm.scene.rotation.y)
  return out
}

// Contact sheet, composed here so the script needs no image library.
let sheet: HTMLCanvasElement | null = null
const HEAD = 34
let cell = { w: 0, h: 0 }
let still: HTMLCanvasElement | null = null

const lab = {
  ready: new Promise<void>((res) => { resolveReady = res }),
  isReady: false,
  error: () => failed,
  size: [W, H],
  gestures: () => Object.fromEntries(Object.entries(GESTURES).map(([n, g]) => [n, gestureDuration(g)])),
  gesture: (name: string) => dispatchCue({ kind: 'gesture', name }),
  face: (name: string) => dispatchCue({ kind: 'face', name }),
  set: (s: Partial<Omit<LabState, 'yaw'>>) => update(s),
  view: (yaw: number) => update({ yaw }),
  mouth: (level: number | null) => setMouthLevelOverride(level),
  bones,
  /** Stop real-time frames; from here only tick() animates. */
  freeze: () => { frozen = true },
  /** Run one animation frame at the clock's current time. draw = false skips
   *  the WebGL draw (most of a frame on a software renderer) but not the
   *  animation; snap() draws for itself. */
  tick(draw = true) {
    const r = debug()?.renderer
    if (r && !draw) {
      const real = r.render
      r.render = () => {}
      try { flush() } finally { r.render = real }
    } else flush()
    return bones()
  },
  /** Draw the current pose from another angle without moving time, into the
   *  sheet cell (row, col). The Avatar puts the camera back on its next frame. */
  snap(yaw: number | null, row: number, col: number, label: string) {
    const d = debug()
    if (!d || !sheet) return
    const { camera, renderer, scene } = d
    // null: the avatar's own camera as it stands, moves and all.
    const px = camera.position.clone(), pq = camera.quaternion.clone()
    if (yaw !== null) {
      const dist = Math.hypot(camera.position.x, camera.position.z), y = camera.position.y
      camera.position.set(Math.sin(yaw) * dist, y, Math.cos(yaw) * dist)
      camera.lookAt(0, y, 0)
    }
    renderer.render(scene, camera)
    // Put her own camera back, so a 'cam' row after an orbit row is still hers.
    camera.position.copy(px); camera.quaternion.copy(pq)
    const g = sheet.getContext('2d')!
    const x = col * cell.w, top = HEAD + row * cell.h
    g.drawImage(renderer.domElement, x, top, cell.w, cell.h)
    g.strokeStyle = '#5a5a5a'
    g.strokeRect(x + 0.5, top + 0.5, cell.w, cell.h)
    g.font = '15px sans-serif'
    g.fillStyle = '#000'
    g.fillText(label, x + 6, top + 18)
  },
  /** The current pose through the avatar's own camera, over a backdrop like
   *  the dashboard's, as one JPEG: a frame of film.mjs --video. */
  frame(quality = 0.9) {
    const d = debug()
    if (!d) return ''
    d.renderer.render(d.scene, d.camera)
    still ??= document.createElement('canvas')
    still.width = W; still.height = H
    const g = still.getContext('2d')!
    const bg = g.createRadialGradient(W / 2, H * 0.45, 0, W / 2, H * 0.45, H * 0.75)
    bg.addColorStop(0, '#16233c'); bg.addColorStop(1, '#05070d')
    g.fillStyle = bg
    g.fillRect(0, 0, W, H)
    g.drawImage(d.renderer.domElement, 0, 0, W, H)
    return still.toDataURL('image/jpeg', quality)
  },
  sheetBegin(title: string, rows: number, cols: number, cellW: number) {
    cell = { w: cellW, h: Math.round(cellW * H / W) }
    sheet = document.createElement('canvas')
    sheet.width = cols * cell.w
    sheet.height = HEAD + rows * cell.h
    const g = sheet.getContext('2d')!
    g.fillStyle = BG
    g.fillRect(0, 0, sheet.width, sheet.height)
    g.fillStyle = '#000'
    g.font = 'bold 20px sans-serif'
    g.fillText(title, 8, 24)
  },
  sheetEnd: (quality = 0.85) => sheet!.toDataURL('image/jpeg', quality),
}
;(window as unknown as { __lab: typeof lab }).__lab = lab

const page = (s: LabState) => (
  <div style={{ position: 'relative', width: W, height: H, background: BG }}>
    <Avatar
      mode={s.mode}
      voiceListening={s.listening}
      voiceSpeaking={s.speaking}
      voiceVolume={s.volume}
      modelUrl="/miku-nt.vrm"
      animUrl="/miku-nt.anim.json"
      zoom={num('zoom', 0.8)}
      offsetY={num('offset', 0)}
      trackPointer={false}
      viewYaw={s.yaw}
      quality={params.get('quality') === 'light' ? 'light' : 'full'}
      house={HOUSE}
      onStatus={(status, detail) => {
        if (status === 'ready') { lab.isReady = true; resolveReady() }
        if (status === 'error') failed = detail ?? 'error'
      }}
    />
  </div>
)

const root = createRoot(document.getElementById('root')!)
root.render(page(state))
