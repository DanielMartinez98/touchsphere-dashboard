import * as THREE from 'three'

// Pieces the particle sphere and the 3D avatar share for showing the house's
// state (hooks/useHouseState.ts). See ParticleSphere.tsx and Avatar/houseScene.ts.

/** A heartbeat in 0..1: two quick beats, then a rest, every 1.6 s. */
export function heartbeat(t: number): number {
  const p = (t % 1.6) / 1.6
  const beat = (c: number, w: number) => Math.max(0, 1 - Math.abs(p - c) / w)
  return Math.max(beat(0.08, 0.08), beat(0.3, 0.09) * 0.7)
}

/** A soft white sprite: a radial dot, or a thin vertical streak for rain. Tint it with the material's colour. */
export function spriteTexture(kind: 'dot' | 'streak'): THREE.CanvasTexture {
  const c = document.createElement('canvas')
  c.width = 32; c.height = 32
  const g = c.getContext('2d')!
  if (kind === 'streak') {
    const lin = g.createLinearGradient(0, 0, 0, 32)
    lin.addColorStop(0, 'rgba(255,255,255,0)')
    lin.addColorStop(1, 'rgba(255,255,255,1)')
    g.fillStyle = lin
    g.fillRect(14.5, 0, 3, 32)
  } else {
    const rad = g.createRadialGradient(16, 16, 0, 16, 16, 16)
    rad.addColorStop(0, 'rgba(255,255,255,1)')
    rad.addColorStop(0.35, 'rgba(255,255,255,0.6)')
    rad.addColorStop(1, 'rgba(255,255,255,0)')
    g.fillStyle = rad
    g.fillRect(0, 0, 32, 32)
  }
  return new THREE.CanvasTexture(c)
}

/** A ring of soft orange light, clear in the middle: Claude waiting. */
export function haloTexture(): THREE.CanvasTexture {
  const c = document.createElement('canvas')
  c.width = c.height = 128
  const g = c.getContext('2d')!
  const r = g.createRadialGradient(64, 64, 0, 64, 64, 64)
  r.addColorStop(0,    'rgba(255,122,69,0.0)')
  r.addColorStop(0.55, 'rgba(255,122,69,0.35)')
  r.addColorStop(0.72, 'rgba(255,122,69,0.6)')
  r.addColorStop(1,    'rgba(255,122,69,0)')
  g.fillStyle = r
  g.fillRect(0, 0, 128, 128)
  return new THREE.CanvasTexture(c)
}
