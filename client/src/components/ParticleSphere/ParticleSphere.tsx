import { useEffect, useRef } from 'react'
import * as THREE from 'three'
import type { AppMode } from '../../hooks/useAppMode'
import type { HouseState } from '../../hooks/useHouseState'

const PARTICLE_COUNT = 3000
const SPHERE_RADIUS = 120

// Work = cyan/blue tint on vertex colours; rest/locked = violet tint.
// THREE.Color is used as a per-channel multiplier on the vertex colours.
const WORK_TINT    = new THREE.Color(1.0, 1.0, 1.0)   // neutral → shows full cyan
const REST_TINT    = new THREE.Color(0.85, 0.2, 1.0)  // cuts green → shifts to violet
const WORK_TORUS   = new THREE.Color(0x00cfff)          // cyan ring
const REST_TORUS   = new THREE.Color(0x8b5cf6)          // violet ring
const LISTEN_TINT  = new THREE.Color(0.0, 1.0, 0.55)   // green → listening
const LISTEN_TORUS = new THREE.Color(0x00ff88)          // green ring
const SPEAK_TINT   = new THREE.Color(1.0, 0.65, 0.0)   // amber → speaking
const SPEAK_TORUS  = new THREE.Color(0xf59e0b)          // amber ring

// ── House state (see hooks/useHouseState.ts) ────────────────────────────────
// Everything here is a few hundred points updated on the CPU and two extra
// draw calls: no shader, no post-processing, no blur, so the Pi's budget is
// the same as the sphere's own.
const RAIN_COUNT   = 140
const SPARK_COUNT  = 90
const CLAUDE_TINT  = new THREE.Color(1.0, 0.48, 0.27)  // the Claude corner's #ff7a45
const CLAUDE_TORUS = new THREE.Color(0xff7a45)
const UNWELL_TINT  = new THREE.Color(0.55, 0.55, 0.6)  // washed-out grey-blue
const GOLD         = new THREE.Color(1.0, 0.78, 0.25)
const NO_HOUSE: HouseState = { rain: 0, record: false, claude: 0, unwell: false, unwellWhy: [] }

/** A heartbeat in 0..1: two quick beats, then a rest, every 1.6 s. */
function heartbeat(t: number): number {
  const p = (t % 1.6) / 1.6
  const beat = (c: number, w: number) => Math.max(0, 1 - Math.abs(p - c) / w)
  return Math.max(beat(0.08, 0.08), beat(0.3, 0.09) * 0.7)
}

/** A soft sprite: a radial dot, or a thin vertical streak for rain. */
function spriteTexture(kind: 'dot' | 'streak'): THREE.CanvasTexture {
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

interface Props {
  mode: AppMode
  voiceListening: boolean
  voiceSpeaking: boolean
  voiceVolume: number
  /** What the house is up to: rain coming, a record app day, Claude waiting, the server unwell. */
  house?: HouseState
}

export default function ParticleSphere({ mode, voiceListening, voiceSpeaking, voiceVolume, house }: Props) {
  const mountRef       = useRef<HTMLDivElement>(null)
  const modeRef        = useRef(mode)
  const voiceListenRef = useRef(voiceListening)
  const voiceSpeakRef  = useRef(voiceSpeaking)
  const voiceVolRef    = useRef(voiceVolume)
  const houseRef       = useRef<HouseState>(house ?? NO_HOUSE)

  // Keep refs up-to-date without recreating the Three.js scene.
  useEffect(() => { modeRef.current       = mode           }, [mode])
  useEffect(() => { voiceListenRef.current = voiceListening }, [voiceListening])
  useEffect(() => { voiceSpeakRef.current  = voiceSpeaking  }, [voiceSpeaking])
  useEffect(() => { voiceVolRef.current    = voiceVolume    }, [voiceVolume])
  useEffect(() => { houseRef.current       = house ?? NO_HOUSE }, [house])

  useEffect(() => {
    const mount = mountRef.current
    if (!mount) return

    // Scene
    const scene = new THREE.Scene()

    // Camera
    const camera = new THREE.PerspectiveCamera(60, mount.clientWidth / mount.clientHeight, 0.1, 2000)
    camera.position.z = 320

    // Renderer
    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true })
    renderer.setPixelRatio(window.devicePixelRatio)
    renderer.setSize(mount.clientWidth, mount.clientHeight)
    renderer.setClearColor(0x000000, 0)
    mount.appendChild(renderer.domElement)

    // Particles on sphere surface
    const positions = new Float32Array(PARTICLE_COUNT * 3)
    const colors    = new Float32Array(PARTICLE_COUNT * 3)
    const sizes     = new Float32Array(PARTICLE_COUNT)

    for (let i = 0; i < PARTICLE_COUNT; i++) {
      // Fibonacci sphere distribution for even spread
      const phi   = Math.acos(1 - (2 * (i + 0.5)) / PARTICLE_COUNT)
      const theta = Math.PI * (1 + Math.sqrt(5)) * i

      const x = SPHERE_RADIUS * Math.sin(phi) * Math.cos(theta)
      const y = SPHERE_RADIUS * Math.sin(phi) * Math.sin(theta)
      const z = SPHERE_RADIUS * Math.cos(phi)

      positions[i * 3]     = x
      positions[i * 3 + 1] = y
      positions[i * 3 + 2] = z

      // Cyan/blue gradient based on y position (base vertex colour)
      const t = (y / SPHERE_RADIUS + 1) / 2
      colors[i * 3]     = t * 0.1 + 0.0  // R
      colors[i * 3 + 1] = t * 0.5 + 0.4  // G
      colors[i * 3 + 2] = 1.0             // B

      sizes[i] = Math.random() * 2 + 1
    }

    const geometry = new THREE.BufferGeometry()
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3))
    geometry.setAttribute('color',    new THREE.BufferAttribute(colors, 3))
    geometry.setAttribute('size',     new THREE.BufferAttribute(sizes, 1))

    // Circular particle texture
    const canvas  = document.createElement('canvas')
    canvas.width  = 64
    canvas.height = 64
    const ctx      = canvas.getContext('2d')!
    const gradient = ctx.createRadialGradient(32, 32, 0, 32, 32, 32)
    gradient.addColorStop(0,   'rgba(255,255,255,1)')
    gradient.addColorStop(0.4, 'rgba(100,200,255,0.8)')
    gradient.addColorStop(1,   'rgba(0,80,255,0)')
    ctx.fillStyle = gradient
    ctx.beginPath()
    ctx.arc(32, 32, 32, 0, Math.PI * 2)
    ctx.fill()
    const texture = new THREE.CanvasTexture(canvas)

    // Initialise tint to current mode so there's no pop on load.
    const initialIsRest = modeRef.current !== 'work'
    const material = new THREE.PointsMaterial({
      size: 3,
      map: texture,
      vertexColors: true,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      sizeAttenuation: true,
      color: initialIsRest ? REST_TINT.clone() : WORK_TINT.clone(),
    })

    const points = new THREE.Points(geometry, material)
    scene.add(points)

    // Subtle glow ring (torus)
    const torusGeo = new THREE.TorusGeometry(SPHERE_RADIUS + 4, 1.5, 8, 120)
    const torusMat = new THREE.MeshBasicMaterial({
      color: initialIsRest ? REST_TORUS.clone() : WORK_TORUS.clone(),
      transparent: true,
      opacity: 0.18,
    })
    const torus = new THREE.Mesh(torusGeo, torusMat)
    torus.rotation.x = Math.PI / 2
    scene.add(torus)

    // ── Rain: streaks falling through the frame, in front of and behind the sphere
    const rainPos = new Float32Array(RAIN_COUNT * 3)
    const rainSpeed = new Float32Array(RAIN_COUNT)
    const RAIN_TOP = 230, RAIN_BOTTOM = -230
    for (let i = 0; i < RAIN_COUNT; i++) {
      rainPos[i * 3]     = (Math.random() - 0.5) * 300
      rainPos[i * 3 + 1] = RAIN_BOTTOM + Math.random() * (RAIN_TOP - RAIN_BOTTOM)
      rainPos[i * 3 + 2] = (Math.random() - 0.5) * 160
      rainSpeed[i] = 160 + Math.random() * 120          // units per second
    }
    const rainGeo = new THREE.BufferGeometry()
    rainGeo.setAttribute('position', new THREE.BufferAttribute(rainPos, 3))
    const rainTex = spriteTexture('streak')
    const rainMat = new THREE.PointsMaterial({
      size: 20, map: rainTex, color: 0xb8e4ff, transparent: true, opacity: 0,
      depthWrite: false, blending: THREE.AdditiveBlending, sizeAttenuation: true,
    })
    const rain = new THREE.Points(rainGeo, rainMat)
    rain.visible = false
    scene.add(rain)

    // ── Sparks: gold points that leave the surface and fade, while a record stands
    const sparkPos = new Float32Array(SPARK_COUNT * 3)
    const sparkCol = new Float32Array(SPARK_COUNT * 3)
    const sparkVel = new Float32Array(SPARK_COUNT * 3)
    const sparkLife = new Float32Array(SPARK_COUNT)    // seconds left; 0 = free
    const sparkMax  = new Float32Array(SPARK_COUNT)
    const sparkGeo = new THREE.BufferGeometry()
    sparkGeo.setAttribute('position', new THREE.BufferAttribute(sparkPos, 3))
    sparkGeo.setAttribute('color',    new THREE.BufferAttribute(sparkCol, 3))
    const sparkTex = spriteTexture('dot')
    const sparkMat = new THREE.PointsMaterial({
      size: 13, map: sparkTex, vertexColors: true, transparent: true,
      depthWrite: false, blending: THREE.AdditiveBlending, sizeAttenuation: true,
    })
    const sparks = new THREE.Points(sparkGeo, sparkMat)
    sparks.visible = false
    scene.add(sparks)
    let sparkDebt = 0
    let sparksAlive = 0
    const spawnSpark = (i: number) => {
      const u = Math.random() * 2 - 1, a = Math.random() * Math.PI * 2
      const r = Math.sqrt(1 - u * u)
      const nx = r * Math.cos(a), ny = u, nz = r * Math.sin(a)
      sparkPos[i * 3] = nx * SPHERE_RADIUS; sparkPos[i * 3 + 1] = ny * SPHERE_RADIUS; sparkPos[i * 3 + 2] = nz * SPHERE_RADIUS
      const v = 30 + Math.random() * 40
      sparkVel[i * 3] = nx * v; sparkVel[i * 3 + 1] = ny * v + 25; sparkVel[i * 3 + 2] = nz * v
      sparkMax[i] = sparkLife[i] = 1.4 + Math.random() * 1.4
    }

    // ── Claude halo: one soft orange disc behind the sphere that beats. The
    // particles' blue vertex colours cannot be tinted orange (the tint is a
    // multiplier), so the beat needs light of its own. One quad, one draw.
    const haloCanvas = document.createElement('canvas')
    haloCanvas.width = haloCanvas.height = 128
    const hg = haloCanvas.getContext('2d')!
    const hr = hg.createRadialGradient(64, 64, 0, 64, 64, 64)
    hr.addColorStop(0,    'rgba(255,122,69,0.0)')
    hr.addColorStop(0.55, 'rgba(255,122,69,0.35)')
    hr.addColorStop(0.72, 'rgba(255,122,69,0.6)')
    hr.addColorStop(1,    'rgba(255,122,69,0)')
    hg.fillStyle = hr
    hg.fillRect(0, 0, 128, 128)
    const haloTex = new THREE.CanvasTexture(haloCanvas)
    const haloMat = new THREE.SpriteMaterial({ map: haloTex, transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending })
    const halo = new THREE.Sprite(haloMat)
    halo.scale.set(SPHERE_RADIUS * 3.0, SPHERE_RADIUS * 3.0, 1)
    halo.position.z = -40
    halo.visible = false
    scene.add(halo)

    // Eased levels, so every change fades in and out rather than switching.
    let rainLevel = 0, recordLevel = 0, claudeLevel = 0, dimLevel = 0
    const clock = new THREE.Clock()
    const tintGoal = new THREE.Color()
    const torusGoal = new THREE.Color()

    // Mouse/touch proximity effect (throttled via requestAnimationFrame)
    let mouseX = 0
    let mouseY = 0
    let pendingClientX = 0
    let pendingClientY = 0
    let pointerRafId: number | null = null
    const handlePointer = (e: MouseEvent | TouchEvent) => {
      pendingClientX = 'touches' in e ? e.touches[0].clientX : e.clientX
      pendingClientY = 'touches' in e ? e.touches[0].clientY : e.clientY
      if (pointerRafId !== null) return
      pointerRafId = requestAnimationFrame(() => {
        pointerRafId = null
        const bounds = mount.getBoundingClientRect()
        mouseX = ((pendingClientX - bounds.left) / bounds.width  - 0.5) * 2
        mouseY = -((pendingClientY - bounds.top)  / bounds.height - 0.5) * 2
      })
    }
    window.addEventListener('mousemove', handlePointer)
    window.addEventListener('touchmove', handlePointer, { passive: true })

    // Animation loop: smoothly lerps material tints when mode changes.
    let frameId: number
    let time = 0
    const scaleVec = new THREE.Vector3(1, 1, 1)
    const animate = () => {
      frameId = requestAnimationFrame(animate)
      // Seconds since the last frame, capped so a hidden tab coming back does
      // not fire a burst of sparks or teleport the rain.
      const dt = Math.min(clock.getDelta(), 0.1)
      const house = houseRef.current
      const ease = (cur: number, goal: number, perSec: number) => cur + (goal - cur) * Math.min(1, dt * perSec)
      rainLevel   = ease(rainLevel,   house.rain,              1.2)
      recordLevel = ease(recordLevel, house.record ? 1 : 0,    1.2)
      claudeLevel = ease(claudeLevel, house.claude > 0 ? 1 : 0, 2.0)
      dimLevel    = ease(dimLevel,    house.unwell ? 1 : 0,    0.25)  // a slow dim, ~10 s

      // An unwell server slows the spin as well as the light.
      time += 0.004 * (1 - 0.6 * dimLevel)

      const listening = voiceListenRef.current
      const speaking  = voiceSpeakRef.current
      const vol       = voiceVolRef.current

      // Faster rotation while voice is active
      const rotSpeed = (listening || speaking) ? 2.5 : 1.0
      points.rotation.y = time * 0.4  * rotSpeed
      points.rotation.x = time * 0.12 * rotSpeed
      torus.rotation.z  = time * 0.25 * rotSpeed

      // Scale: mic volume drives pulse when listening; gentle wave when speaking; idle otherwise
      const voiceOn = listening || speaking
      const beat = voiceOn ? 0 : heartbeat(clock.elapsedTime) * claudeLevel
      const targetScale = listening
        ? 1.0 + vol * 0.45
        : speaking
          ? 1.0 + Math.sin(time * 8) * 0.06
          : 1.0 + Math.sin(time * 2.5) * 0.012 + beat * 0.035
      scaleVec.set(targetScale, targetScale, targetScale)
      points.scale.lerp(scaleVec, 0.14)
      torus.scale.lerp(scaleVec, 0.14)

      // Smooth camera lean toward pointer
      camera.position.x += (mouseX * 20 - camera.position.x) * 0.04
      camera.position.y += (mouseY * 20 - camera.position.y) * 0.04
      camera.lookAt(scene.position)

      // Lerp colours toward voice or mode target
      const isRest      = modeRef.current !== 'work'
      const tintTarget  = listening ? LISTEN_TINT  : speaking ? SPEAK_TINT  : (isRest ? REST_TINT  : WORK_TINT)
      const torusTarget = listening ? LISTEN_TORUS : speaking ? SPEAK_TORUS : (isRest ? REST_TORUS : WORK_TORUS)
      tintGoal.copy(tintTarget)
      torusGoal.copy(torusTarget)
      if (!voiceOn) {
        // Claude waiting: the ring turns orange and the whole sphere flushes
        // orange on each beat. Voice wins: a conversation is happening now.
        tintGoal.lerp(CLAUDE_TINT, claudeLevel * (0.35 + 0.6 * beat))
        torusGoal.lerp(CLAUDE_TORUS, claudeLevel)
        tintGoal.lerp(UNWELL_TINT, dimLevel * 0.6)
      }
      material.color.lerp(tintGoal,  0.08)
      torusMat.color.lerp(torusGoal, 0.08)
      material.opacity = 1 - 0.55 * dimLevel
      torusMat.opacity = (0.18 + 0.45 * beat) * (1 - 0.5 * dimLevel)

      halo.visible = claudeLevel > 0.01 && !voiceOn
      if (halo.visible) {
        haloMat.opacity = claudeLevel * (0.25 + 0.75 * beat)
        const k = SPHERE_RADIUS * (2.9 + 0.2 * beat) * points.scale.x
        halo.scale.set(k, k, 1)
      }

      // Rain
      rain.visible = rainLevel > 0.01
      if (rain.visible) {
        rainMat.opacity = 0.95 * rainLevel
        for (let i = 0; i < RAIN_COUNT; i++) {
          let y = rainPos[i * 3 + 1] - rainSpeed[i] * dt
          if (y < RAIN_BOTTOM) {
            y = RAIN_TOP
            rainPos[i * 3] = (Math.random() - 0.5) * 300
          }
          rainPos[i * 3 + 1] = y
        }
        rainGeo.attributes.position.needsUpdate = true
      }

      // Sparks: spawn while a record stands, let the live ones finish after.
      sparkDebt += dt * 55 * recordLevel
      sparksAlive = 0
      for (let i = 0; i < SPARK_COUNT; i++) {
        if (sparkLife[i] <= 0) {
          if (sparkDebt >= 1) { sparkDebt -= 1; spawnSpark(i) } else continue
        }
        sparkLife[i] -= dt
        if (sparkLife[i] <= 0) { sparkCol[i * 3] = sparkCol[i * 3 + 1] = sparkCol[i * 3 + 2] = 0; continue }
        sparksAlive++
        sparkPos[i * 3]     += sparkVel[i * 3] * dt
        sparkPos[i * 3 + 1] += sparkVel[i * 3 + 1] * dt
        sparkPos[i * 3 + 2] += sparkVel[i * 3 + 2] * dt
        sparkVel[i * 3 + 1] -= 18 * dt                      // a little gravity
        // Additive blending: a darker colour is a fainter spark.
        const f = sparkLife[i] / sparkMax[i]
        const glow = Math.min(1, f * 1.4) * (0.75 + 0.25 * Math.sin((sparkMax[i] - sparkLife[i]) * 18 + i))
        sparkCol[i * 3] = GOLD.r * glow; sparkCol[i * 3 + 1] = GOLD.g * glow; sparkCol[i * 3 + 2] = GOLD.b * glow
      }
      sparkDebt = Math.min(sparkDebt, 4)
      sparks.visible = sparksAlive > 0
      if (sparks.visible) {
        sparkGeo.attributes.position.needsUpdate = true
        sparkGeo.attributes.color.needsUpdate = true
      }

      renderer.render(scene, camera)
    }
    animate()

    // Resize
    const handleResize = () => {
      if (!mount) return
      camera.aspect = mount.clientWidth / mount.clientHeight
      camera.updateProjectionMatrix()
      renderer.setSize(mount.clientWidth, mount.clientHeight)
    }
    window.addEventListener('resize', handleResize)

    return () => {
      if (pointerRafId !== null) cancelAnimationFrame(pointerRafId)
      cancelAnimationFrame(frameId)
      window.removeEventListener('mousemove', handlePointer)
      window.removeEventListener('touchmove', handlePointer)
      window.removeEventListener('resize', handleResize)
      geometry.dispose()
      material.dispose()
      texture.dispose()
      torusGeo.dispose()
      torusMat.dispose()
      rainGeo.dispose(); rainMat.dispose(); rainTex.dispose()
      sparkGeo.dispose(); sparkMat.dispose(); sparkTex.dispose()
      haloMat.dispose(); haloTex.dispose()
      renderer.dispose()
      if (mount.contains(renderer.domElement)) mount.removeChild(renderer.domElement)
    }
  }, []) // scene created once; mode changes handled via modeRef + lerp

  return (
    <div
      ref={mountRef}
      className="absolute inset-0 pointer-events-none"
      aria-hidden="true"
    />
  )
}
