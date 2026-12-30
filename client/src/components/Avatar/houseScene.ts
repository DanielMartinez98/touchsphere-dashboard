import * as THREE from 'three'
import type { HouseState } from '../../hooks/useHouseState'
import { haloTexture, heartbeat, spriteTexture } from '../houseFx'

// ── The house's state, around her ────────────────────────────────────────────
//
// The same four signals the particle sphere shows (hooks/useHouseState.ts),
// staged for the avatar, since the kiosk runs with her on:
//
//   rain    streaks fall past her, in front and behind
//   record  gold sparks drift up from around her and fade
//   claude  an orange ring of light beats behind her shoulders, and her rim
//           light flushes orange on each beat
//   unwell  the room dims slowly: key and fill come down and a soft dark
//           veil comes over her and the room
//
// Built on first use and hidden at zero, like stage.ts: a screen with nothing
// to say draws nothing extra. When everything is on it is two point clouds
// (100 + 70 points, updated on the CPU), two flat quads and no shader or
// post-processing, which the Pi's light profile does not notice.

const RAIN_COUNT  = 100
const SPARK_COUNT = 70
const GOLD = new THREE.Color(1.0, 0.78, 0.25)
export const CLAUDE_RIM = new THREE.Color(0xff7a45)

export interface HouseLook {
  /** 0..1: how far the room is dimmed (an unwell server). Multiply the lights by (1 - 0.6 * dim). */
  dim: number
  /** 0..1: how much of the rim should be Claude's orange right now. */
  claudeRim: number
}

export class HouseScene {
  private scene: THREE.Scene
  private height = 1.6
  private floorY = 0
  private group: THREE.Group | null = null
  private rainLevel = 0
  private recordLevel = 0
  private claudeLevel = 0
  private dimLevel = 0
  private clock = 0

  private rainGeo!: THREE.BufferGeometry
  private rainMat!: THREE.PointsMaterial
  private rain!: THREE.Points
  private rainPos!: Float32Array
  private rainSpeed!: Float32Array

  private sparkGeo!: THREE.BufferGeometry
  private sparkMat!: THREE.PointsMaterial
  private sparks!: THREE.Points
  private sparkPos!: Float32Array
  private sparkCol!: Float32Array
  private sparkVel!: Float32Array
  private sparkLife!: Float32Array
  private sparkMax!: Float32Array
  private sparkDebt = 0

  private haloMat!: THREE.MeshBasicMaterial
  private halo!: THREE.Mesh
  private shadeMat!: THREE.MeshBasicMaterial
  private shade!: THREE.Mesh
  private textures: THREE.Texture[] = []

  private readonly look: HouseLook = { dim: 0, claudeRim: 0 }

  constructor(scene: THREE.Scene) { this.scene = scene }

  /** Her size, once the model is measured. Rebuilds at the new size if already built. */
  measure(height: number, floorY: number) {
    this.height = height; this.floorY = floorY
    if (this.group) { this.dispose(); this.build() }
  }

  private build() {
    const H = this.height, F = this.floorY
    const g = new THREE.Group()

    // Rain: a box around her, a little wider than she is tall.
    this.rainPos = new Float32Array(RAIN_COUNT * 3)
    this.rainSpeed = new Float32Array(RAIN_COUNT)
    for (let i = 0; i < RAIN_COUNT; i++) {
      this.rainPos[i * 3]     = (Math.random() - 0.5) * H * 1.6
      this.rainPos[i * 3 + 1] = F - H * 0.2 + Math.random() * H * 1.6
      this.rainPos[i * 3 + 2] = -H * 0.5 + Math.random() * H * 0.8
      this.rainSpeed[i] = H * (1.1 + Math.random() * 0.7)
    }
    this.rainGeo = new THREE.BufferGeometry()
    this.rainGeo.setAttribute('position', new THREE.BufferAttribute(this.rainPos, 3))
    const rainTex = spriteTexture('streak')
    this.rainMat = new THREE.PointsMaterial({
      size: H * 0.14, map: rainTex, color: 0xb8e4ff, transparent: true, opacity: 0,
      depthWrite: false, blending: THREE.AdditiveBlending, sizeAttenuation: true,
    })
    this.rain = new THREE.Points(this.rainGeo, this.rainMat)
    this.rain.frustumCulled = false
    this.rain.visible = false
    g.add(this.rain)

    // Sparks.
    this.sparkPos = new Float32Array(SPARK_COUNT * 3)
    this.sparkCol = new Float32Array(SPARK_COUNT * 3)
    this.sparkVel = new Float32Array(SPARK_COUNT * 3)
    this.sparkLife = new Float32Array(SPARK_COUNT)
    this.sparkMax = new Float32Array(SPARK_COUNT)
    this.sparkGeo = new THREE.BufferGeometry()
    this.sparkGeo.setAttribute('position', new THREE.BufferAttribute(this.sparkPos, 3))
    this.sparkGeo.setAttribute('color',    new THREE.BufferAttribute(this.sparkCol, 3))
    const sparkTex = spriteTexture('dot')
    this.sparkMat = new THREE.PointsMaterial({
      size: H * 0.06, map: sparkTex, vertexColors: true, transparent: true,
      depthWrite: false, blending: THREE.AdditiveBlending, sizeAttenuation: true,
    })
    this.sparks = new THREE.Points(this.sparkGeo, this.sparkMat)
    this.sparks.frustumCulled = false
    this.sparks.visible = false
    g.add(this.sparks)

    // Claude's halo, behind her shoulders.
    const haloTex = haloTexture()
    this.haloMat = new THREE.MeshBasicMaterial({ map: haloTex, transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending })
    this.halo = new THREE.Mesh(new THREE.PlaneGeometry(H * 1.15, H * 1.15), this.haloMat)
    this.halo.position.set(0, F + H * 0.68, -H * 0.35)
    this.halo.renderOrder = -3
    this.halo.frustumCulled = false
    this.halo.visible = false
    g.add(this.halo)

    // The dim room: a soft-edged veil of dark in front of her and the room
    // (never a rectangle). In front, not behind, because MToon's toon shading
    // barely answers its lights going down: dimming the key alone left her as
    // bright as before. One quad; the toon shader is not touched.
    const c = document.createElement('canvas')
    c.width = c.height = 128
    const cg = c.getContext('2d')!
    const r = cg.createRadialGradient(64, 64, 0, 64, 64, 64)
    r.addColorStop(0, 'rgba(255,255,255,1)'); r.addColorStop(0.6, 'rgba(255,255,255,1)'); r.addColorStop(1, 'rgba(255,255,255,0)')
    cg.fillStyle = r; cg.fillRect(0, 0, 128, 128)
    const shadeTex = new THREE.CanvasTexture(c)
    this.shadeMat = new THREE.MeshBasicMaterial({ map: shadeTex, color: 0x000000, transparent: true, opacity: 0, depthWrite: false, depthTest: false })
    this.shade = new THREE.Mesh(new THREE.PlaneGeometry(H * 4, H * 4), this.shadeMat)
    this.shade.position.set(0, F + H * 0.55, H * 0.45)
    this.shade.renderOrder = 10
    this.shade.frustumCulled = false
    this.shade.visible = false
    g.add(this.shade)

    this.textures = [rainTex, sparkTex, haloTex, shadeTex]
    this.scene.add(g)
    this.group = g
  }

  private spawnSpark(i: number) {
    const H = this.height, F = this.floorY
    const a = Math.random() * Math.PI * 2
    const rad = H * (0.18 + Math.random() * 0.22)
    this.sparkPos[i * 3]     = Math.cos(a) * rad
    this.sparkPos[i * 3 + 1] = F + H * (0.15 + Math.random() * 0.75)
    this.sparkPos[i * 3 + 2] = Math.sin(a) * rad * 0.6
    this.sparkVel[i * 3]     = Math.cos(a) * H * 0.08
    this.sparkVel[i * 3 + 1] = H * (0.18 + Math.random() * 0.2)
    this.sparkVel[i * 3 + 2] = Math.sin(a) * H * 0.05
    this.sparkMax[i] = this.sparkLife[i] = 1.4 + Math.random() * 1.2
  }

  /** Once a frame. `voiceOn` hides Claude's beat: a conversation is happening now. */
  update(house: HouseState, dt: number, voiceOn: boolean): HouseLook {
    dt = Math.min(dt, 0.1)
    this.clock += dt
    const ease = (cur: number, goal: number, perSec: number) => cur + (goal - cur) * Math.min(1, dt * perSec)
    this.rainLevel   = ease(this.rainLevel,   house.rain,                1.2)
    this.recordLevel = ease(this.recordLevel, house.record ? 1 : 0,      1.2)
    this.claudeLevel = ease(this.claudeLevel, house.claude > 0 && !voiceOn ? 1 : 0, 2.0)
    this.dimLevel    = ease(this.dimLevel,    house.unwell ? 1 : 0,      0.25)

    const anything = this.rainLevel > 0.01 || this.recordLevel > 0.01 || this.claudeLevel > 0.01 || this.dimLevel > 0.01
    if (!anything && !this.group?.visible) { this.look.dim = 0; this.look.claudeRim = 0; return this.look }
    if (!this.group) this.build()
    const g = this.group!

    // Rain.
    this.rain.visible = this.rainLevel > 0.01
    if (this.rain.visible) {
      this.rainMat.opacity = this.rainLevel
      const H = this.height, F = this.floorY, bottom = F - H * 0.2, top = F + H * 1.4
      for (let i = 0; i < RAIN_COUNT; i++) {
        let y = this.rainPos[i * 3 + 1] - this.rainSpeed[i] * dt
        if (y < bottom) { y = top; this.rainPos[i * 3] = (Math.random() - 0.5) * H * 1.6 }
        this.rainPos[i * 3 + 1] = y
      }
      this.rainGeo.attributes.position.needsUpdate = true
    }

    // Sparks: spawn while the record stands, let the live ones finish after.
    this.sparkDebt = Math.min(this.sparkDebt + dt * 35 * this.recordLevel, 4)
    let alive = 0
    for (let i = 0; i < SPARK_COUNT; i++) {
      if (this.sparkLife[i] <= 0) {
        if (this.sparkDebt >= 1) { this.sparkDebt -= 1; this.spawnSpark(i) } else continue
      }
      this.sparkLife[i] -= dt
      if (this.sparkLife[i] <= 0) { this.sparkCol[i * 3] = this.sparkCol[i * 3 + 1] = this.sparkCol[i * 3 + 2] = 0; continue }
      alive++
      this.sparkPos[i * 3]     += this.sparkVel[i * 3] * dt
      this.sparkPos[i * 3 + 1] += this.sparkVel[i * 3 + 1] * dt
      this.sparkPos[i * 3 + 2] += this.sparkVel[i * 3 + 2] * dt
      const f = this.sparkLife[i] / this.sparkMax[i]
      const glow = Math.min(1, f * 1.4) * (0.75 + 0.25 * Math.sin((this.sparkMax[i] - this.sparkLife[i]) * 18 + i))
      this.sparkCol[i * 3] = GOLD.r * glow; this.sparkCol[i * 3 + 1] = GOLD.g * glow; this.sparkCol[i * 3 + 2] = GOLD.b * glow
    }
    this.sparks.visible = alive > 0
    if (this.sparks.visible) {
      this.sparkGeo.attributes.position.needsUpdate = true
      this.sparkGeo.attributes.color.needsUpdate = true
    }

    // Claude.
    const beat = heartbeat(this.clock) * this.claudeLevel
    this.halo.visible = this.claudeLevel > 0.01
    if (this.halo.visible) {
      this.haloMat.opacity = this.claudeLevel * (0.25 + 0.75 * heartbeat(this.clock))
      const s = 1 + 0.08 * beat
      this.halo.scale.set(s, s, 1)
    }

    // The dim room.
    this.shade.visible = this.dimLevel > 0.01
    if (this.shade.visible) this.shadeMat.opacity = 0.5 * this.dimLevel

    g.visible = this.rain.visible || this.sparks.visible || this.halo.visible || this.shade.visible
    this.look.dim = this.dimLevel
    this.look.claudeRim = this.claudeLevel * (0.4 + 0.6 * heartbeat(this.clock))
    return this.look
  }

  dispose() {
    if (!this.group) return
    this.rainGeo.dispose(); this.rainMat.dispose()
    this.sparkGeo.dispose(); this.sparkMat.dispose()
    this.halo.geometry.dispose(); this.haloMat.dispose()
    this.shade.geometry.dispose(); this.shadeMat.dispose()
    for (const t of this.textures) t.dispose()
    this.group.removeFromParent()
    this.group = null
  }
}
