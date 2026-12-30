import * as THREE from 'three'

// ── Party lights ─────────────────────────────────────────────────────────────
//
// What "she turns the lights on and dances" looks like: the room behind her
// goes dark (a soft-edged shadow, so the canvas never shows as a rectangle),
// a glow and four beams of colour sweep behind her in time, a pool of light
// lies at her feet, and two coloured lights from the sides tint her. A gesture
// asks for it with `lights: (c) => 0..1` (engine.ts); at 0 nothing here is
// drawn or even built.
//
// Everything is a flat quad with a small generated texture: no post-processing
// and nothing the Pi's light profile would notice.

/** Beats per second the lights (and the dance) run at: 120 a minute. */
export const PARTY_BEAT = 2

function gradient(draw: (g: CanvasRenderingContext2D, s: number) => void): THREE.Texture {
  const s = 128
  const c = document.createElement('canvas')
  c.width = c.height = s
  const g = c.getContext('2d')
  if (g) draw(g, s)
  const t = new THREE.CanvasTexture(c)
  t.colorSpace = THREE.SRGBColorSpace
  return t
}
const radial = (inner: string, outer: string, stop = 0.15) => gradient((g, s) => {
  const r = g.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2)
  r.addColorStop(0, inner); r.addColorStop(stop, inner); r.addColorStop(1, outer)
  g.fillStyle = r; g.fillRect(0, 0, s, s)
})
/** A beam: bright along its middle and at its top, fading out down its length and to its sides. */
const beamTexture = () => gradient((g, s) => {
  const img = g.createImageData(s, s)
  for (let y = 0; y < s; y++) for (let x = 0; x < s; x++) {
    const across = 1 - Math.abs(x / (s - 1) - 0.5) * 2, along = 1 - y / (s - 1)
    // Nothing at the very top either: a quad's bright edge is a line in the air.
    const top = Math.min(1, (y / (s - 1)) / 0.14)
    const a = Math.pow(across, 1.6) * Math.pow(along, 0.8) * top * top * (3 - 2 * top)
    const i = (y * s + x) * 4
    img.data[i] = img.data[i + 1] = img.data[i + 2] = 255
    img.data[i + 3] = Math.round(255 * a)
  }
  g.putImageData(img, 0, 0)
})

const BEAMS = 4

export class Stage {
  private group: THREE.Group | null = null
  private shade!: THREE.MeshBasicMaterial
  private glow!: THREE.MeshBasicMaterial
  private pool!: THREE.MeshBasicMaterial
  private beams: { pivot: THREE.Object3D; mat: THREE.MeshBasicMaterial }[] = []
  private sides: THREE.DirectionalLight[] = []
  /** The hue the lights are on now, 0..1: the avatar puts it on her rim. */
  hue = 0
  private scene: THREE.Scene
  private height = 1.6
  private floorY = 0
  /** When the lights last came on. They count their beats from there, so a
   *  dance that starts them can keep step with them. */
  private onAt = -1

  constructor(scene: THREE.Scene) { this.scene = scene }

  /** Her size, once the model is measured. */
  measure(height: number, floorY: number) { this.height = height; this.floorY = floorY }

  private build() {
    const H = this.height
    const g = new THREE.Group()
    const quad = (w: number, h: number, mat: THREE.MeshBasicMaterial) => {
      const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), mat)
      m.frustumCulled = false
      return m
    }
    const flat = (map: THREE.Texture, additive: boolean) => new THREE.MeshBasicMaterial({
      map, transparent: true, opacity: 0, depthWrite: false,
      blending: additive ? THREE.AdditiveBlending : THREE.NormalBlending,
    })
    // The dark behind everything.
    this.shade = flat(radial('rgba(4,6,16,1)', 'rgba(4,6,16,0)', 0.45), false)
    const shade = quad(H * 3.2, H * 2.6, this.shade)
    shade.position.set(0, this.floorY + H * 0.55, -H * 0.9); shade.renderOrder = -4
    g.add(shade)
    // A glow behind her shoulders.
    this.glow = flat(radial('rgba(255,255,255,0.9)', 'rgba(255,255,255,0)', 0.05), true)
    const glow = quad(H * 1.7, H * 1.7, this.glow)
    glow.position.set(0, this.floorY + H * 0.62, -H * 0.8); glow.renderOrder = -3
    g.add(glow)
    // Beams from above, each hung from its top end so it sweeps like a lamp.
    const beamMap = beamTexture()
    for (let i = 0; i < BEAMS; i++) {
      const mat = flat(beamMap, true)
      const pivot = new THREE.Object3D()
      pivot.position.set((i - (BEAMS - 1) / 2) * H * 0.42, this.floorY + H * 1.45, -H * 0.7)
      const beam = quad(H * 0.5, H * 1.9, mat)
      beam.position.y = -H * 0.95; beam.renderOrder = -2
      pivot.add(beam)
      g.add(pivot)
      this.beams.push({ pivot, mat })
    }
    // The pool of light on the floor.
    this.pool = flat(radial('rgba(255,255,255,0.8)', 'rgba(255,255,255,0)', 0.1), true)
    const pool = quad(H * 1.1, H * 0.7, this.pool)
    pool.rotation.x = -Math.PI / 2
    pool.position.set(0, this.floorY + 0.002, 0); pool.renderOrder = -1
    g.add(pool)
    // Colour on her from each side.
    for (const x of [-1, 1]) {
      const l = new THREE.DirectionalLight(0xffffff, 0)
      l.position.set(x * 1.6, 1.2, 0.8)
      g.add(l)
      this.sides.push(l)
    }
    this.scene.add(g)
    this.group = g
  }

  /** Once a frame. `level` 0..1 is how far the party lights are up. */
  update(level: number, time: number) {
    if (level <= 0.003) {
      if (this.group?.visible) {
        this.group.visible = false
        for (const l of this.sides) l.intensity = 0
      }
      this.onAt = -1
      return
    }
    if (this.onAt < 0) this.onAt = time
    if (!this.group) this.build()
    this.group!.visible = true
    // The colour steps on the beat and slides in between.
    const beat = (time - this.onAt) * PARTY_BEAT
    const pulse = 1 - (beat - Math.floor(beat))            // 1 on the beat, falling to 0
    this.hue = (0.52 + Math.floor(beat / 2) * 0.19 + time * 0.03) % 1
    this.shade.opacity = 0.82 * level
    this.glow.color.setHSL(this.hue, 0.9, 0.55)
    this.glow.opacity = (0.32 + 0.22 * pulse * pulse) * level
    this.pool.color.setHSL((this.hue + 0.08) % 1, 0.9, 0.6)
    this.pool.opacity = (0.3 + 0.2 * pulse) * level
    this.beams.forEach((b, i) => {
      b.mat.color.setHSL((this.hue + 0.5 + i * 0.13) % 1, 0.95, 0.58)
      b.mat.opacity = (0.34 + 0.2 * pulse * (i % 2 ? 1 : 0.4)) * level
      b.pivot.rotation.z = Math.sin(time * (0.9 + i * 0.17) + i * 1.9) * 0.42
    })
    this.sides.forEach((l, i) => {
      l.color.setHSL((this.hue + (i ? 0.45 : 0)) % 1, 0.85, 0.6)
      l.intensity = 0.5 * level
    })
  }

  dispose() {
    this.group?.traverse((o) => {
      const m = o as THREE.Mesh
      if (!m.isMesh) return
      m.geometry.dispose()
      const mat = m.material as THREE.MeshBasicMaterial
      mat.map?.dispose(); mat.dispose()
    })
    this.group?.removeFromParent()
  }
}
