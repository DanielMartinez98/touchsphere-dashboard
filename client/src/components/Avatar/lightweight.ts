// The light render profile: what a slow GPU (the kiosk's Raspberry Pi) is
// spared. Nothing here runs on a device that renders at full quality.
//
// Measured on the full Miku model at 720×1280: 12 draw calls and 131k
// triangles a frame, half of both being MToon's outline pass; fourteen
// 2048² textures (about 210 MB with mipmaps); and every one of the six parts
// carrying all 85 face shapes, position and normal deltas, in a morph texture
// (about 123 MB) that the vertex shader walks target by target, although the
// hair is moved by two of them and the clothes by four.
//
// So the light profile: no outline pass, textures at 1024 (the screen is 720
// wide), and each part keeps only the face shapes that move it, without the
// normal deltas. The first is visible (no ink line round her), the other two
// are not at this size.

import * as THREE from 'three'
import { VRMExpressionMorphTargetBind, type MToonMaterial, type VRM } from '@pixiv/three-vrm'

export type AvatarQuality = 'full' | 'light'

/** The long side a texture is drawn at in the light profile. */
export const LIGHT_TEXTURE_SIDE = 1024

const meshesOf = (vrm: VRM): THREE.Mesh[] => {
  const out: THREE.Mesh[] = []
  vrm.scene.traverse((o) => { if ((o as THREE.Mesh).isMesh) out.push(o as THREE.Mesh) })
  return out
}
const materialsOf = (mesh: THREE.Mesh): THREE.Material[] =>
  Array.isArray(mesh.material) ? mesh.material : [mesh.material]

/** Switches MToon's outline pass off. three.js skips a group whose material is
 *  not visible, so this halves the draw calls and the triangles. */
export function hideOutlines(vrm: VRM): number {
  let hidden = 0
  for (const mesh of meshesOf(vrm)) {
    for (const m of materialsOf(mesh)) {
      if ((m as MToonMaterial).isOutline && m.visible) { m.visible = false; hidden++ }
    }
  }
  return hidden
}

/** Redraws every texture larger than `side` at `side`, before the first frame
 *  uploads it. Returns how many were shrunk. */
export function shrinkTextures(vrm: VRM, side = LIGHT_TEXTURE_SIDE): number {
  const seen = new Set<THREE.Texture>()
  let shrunk = 0
  for (const mesh of meshesOf(vrm)) {
    for (const m of materialsOf(mesh)) {
      // MToon keeps its textures in shader uniforms behind prototype getters,
      // a standard material keeps them as its own properties: look in both.
      const uniforms = (m as THREE.ShaderMaterial).uniforms as Record<string, { value: unknown }> | undefined
      const values = [
        ...Object.values(m as unknown as Record<string, unknown>),
        ...(uniforms ? Object.values(uniforms).map((u) => u?.value) : []),
      ]
      for (const value of values) {
        const tex = value as THREE.Texture | null
        if (!tex || !tex.isTexture || seen.has(tex)) continue
        seen.add(tex)
        const img = tex.image as (CanvasImageSource & { width: number; height: number; close?: () => void }) | undefined
        if (!img || !img.width || !img.height || Math.max(img.width, img.height) <= side) continue
        const scale = side / Math.max(img.width, img.height)
        const canvas = document.createElement('canvas')
        canvas.width = Math.max(1, Math.round(img.width * scale))
        canvas.height = Math.max(1, Math.round(img.height * scale))
        const ctx = canvas.getContext('2d')
        if (!ctx) continue
        ctx.imageSmoothingQuality = 'high'
        try { ctx.drawImage(img, 0, 0, canvas.width, canvas.height) } catch { continue }
        tex.image = canvas
        tex.needsUpdate = true
        img.close?.()
        shrunk++
      }
    }
  }
  return shrunk
}

const allZero = (attr: THREE.BufferAttribute | THREE.InterleavedBufferAttribute): boolean => {
  const a = attr.array as ArrayLike<number>
  for (let i = 0; i < a.length; i++) if (a[i] !== 0) return false
  return true
}

/** Drops, per part, the face shapes that move none of its points, and the
 *  normal deltas of the ones kept. The expressions are re-pointed at the new
 *  indices, so every face still works. Must run before anything reads morph
 *  indices (the morph index, the synthesised presets) and before the first
 *  render. Returns [targets before, targets after] over all parts. */
export function trimMorphTargets(vrm: VRM): [number, number] {
  let before = 0, after = 0
  const remap = new Map<THREE.Mesh, Map<number, number>>()
  const done = new Map<THREE.BufferGeometry, Map<number, number>>()

  for (const mesh of meshesOf(vrm)) {
    const geo = mesh.geometry
    const pos = geo.morphAttributes.position
    if (!pos?.length) continue
    let map = done.get(geo)
    if (!map) {
      map = new Map()
      before += pos.length
      const keep: number[] = []
      pos.forEach((attr, i) => { if (!allZero(attr)) { map!.set(i, keep.length); keep.push(i) } })
      after += keep.length
      if (keep.length) {
        geo.morphAttributes.position = keep.map((i) => pos[i])
        delete geo.morphAttributes.normal
      } else {
        geo.morphAttributes = {}
      }
      done.set(geo, map)
    }
    const names = mesh.morphTargetDictionary
    const next: Record<string, number> = {}
    if (names) for (const [name, i] of Object.entries(names)) { const j = map.get(i); if (j !== undefined) next[name] = j }
    const old = mesh.morphTargetInfluences ?? []
    const influences: number[] = new Array(map.size).fill(0)
    for (const [i, j] of map) influences[j] = old[i] ?? 0
    mesh.morphTargetDictionary = map.size ? next : undefined
    mesh.morphTargetInfluences = map.size ? influences : undefined
    remap.set(mesh, map)
  }
  if (before === after) return [before, after]

  // One bind used to address the same index on several parts; after the trim
  // each part has its own numbering, so a bind becomes one per part.
  const manager = vrm.expressionManager
  for (const expression of manager?.expressions ?? []) {
    for (const bind of [...expression.binds]) {
      if (!(bind instanceof VRMExpressionMorphTargetBind)) continue
      expression.deleteBind(bind)
      for (const mesh of bind.primitives) {
        const map = remap.get(mesh)
        const index = map ? map.get(bind.index) : bind.index
        if (index === undefined) continue
        expression.addBind(new VRMExpressionMorphTargetBind({ primitives: [mesh], index, weight: bind.weight }))
      }
    }
  }
  return [before, after]
}

// ── Which devices get it ────────────────────────────────────────────────────

let slowGpu: boolean | null = null
let gpuName = ''

/** The graphics chip's own name, as far as the browser tells. */
export function gpuRenderer(): string {
  void isSlowGpu()
  return gpuName
}

/** True on a Raspberry Pi's graphics (V3D / VideoCore) and on software
 *  rendering. Asked of WebGL once and kept. */
export function isSlowGpu(): boolean {
  if (slowGpu !== null) return slowGpu
  slowGpu = false
  try {
    const canvas = document.createElement('canvas')
    const gl = (canvas.getContext('webgl2') ?? canvas.getContext('webgl')) as WebGLRenderingContext | null
    if (gl) {
      const ext = gl.getExtension('WEBGL_debug_renderer_info')
      gpuName = String(gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER) ?? '')
      slowGpu = /\bV3D\b|VideoCore|Broadcom|llvmpipe|softpipe|SwiftShader|Software/i.test(gpuName)
      gl.getExtension('WEBGL_lose_context')?.loseContext()
    }
  } catch { /* no WebGL: the avatar will say so itself */ }
  return slowGpu
}
