import { useEffect, useRef } from 'react'
import * as THREE from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { VRMLoaderPlugin, VRMUtils, VRMExpression, VRMExpressionMorphTargetBind, VRMExpressionOverrideType, type VRM } from '@pixiv/three-vrm'
import { VRMAnimationLoaderPlugin, createVRMAnimationClip, type VRMAnimation } from '@pixiv/three-vrm-animation'
import type { AppMode } from '../../hooks/useAppMode'
import type { AvatarStatus } from '../../hooks/useAvatar'
import { getMouthLevel, getMouthShape } from '../../utils/lipsync'
import { onCue } from '../../utils/avatarCues'
import { Rig, type Pose } from './rig'
import {
  GESTURES, IDLE_ACTIONS, TALK_ACTIONS, STANCE_IDLE, STANCE_LISTEN, STANCE_REST, STANCE_SPEAK,
  envelope, evalGesture, idleLife, talkLife, pick, lerp, type Gesture,
} from './motions'

// 3D "VTuber" avatar — the alternative centre visual to the particle sphere.
//
// Renders a VRM model that lip-syncs to the TTS reply (all five vowel shapes),
// blinks, breathes, shifts her weight, talks with her hands, and tracks the
// user's touch. The body is driven by an IK rig (rig.ts) from a library of
// poses and gestures (motions.ts). It reuses the same voice state the sphere does
// (listening / speaking / volume), so the two are drop-in swappable.
//
// The model is NOT bundled — it's named by the active assistant's profile (see
// config/assistant.ts) and served from client/public or the server's avatar
// mount. If it's absent or fails to parse we report 'error' and App falls back
// to the sphere, so a missing asset can never leave the kiosk with a blank centre.

// Companion JSON extracted from the model's Unity package: the artist's own
// facial expressions, as named morph-target weights. Unity stores these 0..100;
// the extractor normalises to 0..1.
//
// These are the expressions the VRM's own presets don't expose — 照れ (blush),
// ウィンク (wink), 星目 (star eyes) — so they add to, rather than fight, the
// standard happy/relaxed/blink/viseme set that three-vrm already drives.
interface AvatarAnimData {
  /** expression name → { morph target name: weight } */
  expressions?: Record<string, Record<string, number>>
}

interface Props {
  mode: AppMode
  voiceListening: boolean
  voiceSpeaking: boolean
  voiceVolume: number
  /** URL of the .vrm to load. Comes from the active assistant's profile. */
  modelUrl: string
  /** Optional pose + expression JSON that ships alongside the model. */
  animUrl?: string
  /** Optional gesture-cue → .vrma clip URLs. Authored motions that replace the
   *  procedural gesture for those cues; others stay procedural. */
  motions?: Record<string, string>
  /** How close she sits to the camera. Higher = closer. */
  zoom: number
  /** Vertical shift as a fraction of the frame. Negative = up. */
  offsetY: number
  /** Follow the touch point with head and gaze. Default on.
   *
   *  Off for the Settings preview: there, every touch lands on a slider or a
   *  cue button right next to her, so tracking turns her head away from the
   *  camera exactly when you're trying to judge the expression you just fired.
   *  On the dashboard the same behaviour is the point — she looks at you. */
  trackPointer?: boolean
  /** Reports load progress so the caller can fall back to the sphere on error. */
  onStatus?: (status: AvatarStatus, detail?: string) => void
  /** Measured framerate, emitted ~1×/s. Surfaced in Settings to check the Pi. */
  onFps?: (fps: number) => void
}

// Rim-light colours reuse the sphere's state language so the two visuals feel
// like the same assistant: green = listening, amber = speaking.
const WORK_RIM   = new THREE.Color(0x06b6d4)
const REST_RIM   = new THREE.Color(0x8b5cf6)
const LISTEN_RIM = new THREE.Color(0x00ff88)
const SPEAK_RIM  = new THREE.Color(0xf59e0b)

// The Pi's GPU is the constraint, not the desktop's. Cap the pixel ratio — a
// retina-density buffer of a 3D character is the fastest way to tank framerate.
const MAX_PIXEL_RATIO = 1.5

/** Hair and skirt physics. Many VRChat exports ship spring bones with no
 *  gravity and heavy drag, so the twin-tails hold whatever shape the last
 *  movement left them in and never swing. These floors give them weight and
 *  let them follow her when she turns or hops. Only ever loosens a model that
 *  is stiffer than this — one that already moves keeps its own settings. */
const HAIR_MIN_GRAVITY = 0.12
const HAIR_MAX_DRAG = 0.55
/** Longest physics step. A frame that took longer (a hidden tab coming back,
 *  a GC pause on the Pi) is clamped so the hair can't be flung through her. */
const MAX_PHYSICS_DT = 1 / 20

/** Resting brightness of the state-coloured rim light. */
const RIM_BASE = 1.2
/** Eye height as a fraction of total model height — standard human proportion. */
const EYE_RATIO = 0.93

/**
 * How strongly to hold an artist expression. Well under 1: these were authored
 * as full-face VRChat expressions, and at full weight they overpower the blink
 * and lip-sync happening underneath.
 */
const EXPRESSION_STRENGTH = 0.65

/** A morph target, located as (mesh, index) so we can set its influence. */
type MorphIndex = Map<string, Array<{ mesh: THREE.Mesh; index: number }>>

// ── LLM-driven faces ─────────────────────────────────────────────────────────
// A face cue is held for a few seconds and drives BOTH layers: the VRM's own
// expression presets (guaranteed to exist-ish on any model) and — when this
// model kept them through export — the artist's authored morph expressions,
// which look far more like *her*.
const FACE_HOLD_S = 4.5
const WINK_HOLD_S = 1.4

/** cue name → VRM preset candidates (first the model has, wins) + weight.
 *  This is the PRIMARY expression layer: a VRM's own presets are complete and
 *  reliable, whereas the artist morphs below (ARTIST_FOR) are routinely stripped
 *  on export. On miku-nt these presets resolve to — happy→joy (ワ+はぅ, a bright
 *  OPEN-eyed smile), relaxed→fun (笑い, the closed-eye ^_^ smile), sad→sorrow
 *  (with tears), angry, and blinkLeft→ウィンク２ (a real wink). VRM 0.x has no
 *  'surprised' preset, so those fall through to the 'oh' viseme — an open
 *  O-mouth is a decent surprise on any rig. */
const PRESET_FOR: Record<string, [name: string, weight: number][]> = {
  happy:     [['happy', 0.85]],
  excited:   [['excited', 1.0], ['happy', 1.0]],
  shy:       [['blush', 1.0], ['happy', 0.35]],
  wink:      [['blinkLeft', 1.0]],
  sad:       [['sad', 0.85]],
  angry:     [['angry', 0.9]],
  surprised: [['surprised', 0.95], ['oh', 0.85]],
  calm:      [['calm', 0.9], ['relaxed', 0.8]],
  shocked:   [['shocked', 1.0], ['surprised', 1.0], ['oh', 0.9]],
}

/** cue name → the artist's own morph expressions (see miku-nt.anim.json), used
 *  ONLY where they beat the VRM preset. Most of this model's authored set was
 *  stripped on export (16 morphs survived) and what remains either duplicates a
 *  preset (Smile == fun/relaxed, Anger == angry) or closes her eyes — crucially
 *  'Smile' is 笑い, which shuts her eyes, so mapping it to 'happy' made them
 *  vanish. The one uniquely-useful survivor is はぅ (Hau): a flustered blush the
 *  presets don't offer, so shy is the only cue kept here. Everything else
 *  deliberately falls through to the PRESET_FOR layer above. */
const ARTIST_FOR: Record<string, string[]> = {
  shy: ['Hau'],
}

/**
 * Map every morph target name in the model to where it lives. The artist's
 * expressions reference morphs by their authored (Japanese) names — 笑い, ウィンク,
 * 照れ — and a name can appear on more than one mesh, so each maps to a list.
 */
function indexMorphTargets(vrm: VRM): MorphIndex {
  const index: MorphIndex = new Map()
  vrm.scene.traverse((obj) => {
    const mesh = obj as THREE.Mesh
    if (!mesh.isMesh || !mesh.morphTargetDictionary || !mesh.morphTargetInfluences) return
    for (const [name, i] of Object.entries(mesh.morphTargetDictionary)) {
      const list = index.get(name) ?? []
      list.push({ mesh, index: i })
      index.set(name, list)
    }
  })
  return index
}

// ── Synthesised expression presets ────────────────────────────────────────────
// A VRM exported straight from a VRChat avatar ships all its blendshapes but NO
// VRM expression presets — the preset↔morph mapping only ever lived inside the
// original .vrm. miku-nt is exactly this case: we re-exported it from the Unity
// package to recover its full 85-morph set, which dropped the presets. Without
// presets, three-vrm has nothing to drive for lip-sync, blink, or the emotion
// faces (setValue('aa'|'blink'|'happy'…) all no-op).
//
// So at load we REBUILD the presets from the morphs, by the artist's (Japanese)
// morph names. Each is created only when the model both LACKS that preset and HAS
// the morph, so a model that ships real presets (Cortana) or lacks these morphs
// is left completely untouched. This also lets us expose faces the original
// preset set never had — real 'surprised' (びっくり), 'blush' (照れ), 'calm'
// (なごみ), 'shocked' (がーん), 'excited' (星目) — wired to cues in PRESET_FOR.
const SYNTH_EXPRESSIONS: Record<string, { morphs: Record<string, number>; overrideBlink?: boolean }> = {
  // Visemes + blink — the functional layer lip-sync and blinking drive.
  aa:         { morphs: { 'あ': 1 } },
  ih:         { morphs: { 'い': 1 } },
  ou:         { morphs: { 'う': 1 } },
  ee:         { morphs: { 'え': 1 } },
  oh:         { morphs: { 'お': 1 } },
  blink:      { morphs: { 'まばたき': 1 } },
  blinkLeft:  { morphs: { 'ウィンク': 1 } },
  blinkRight: { morphs: { 'ウィンク右': 1 } },
  // Emotions — the same bindings the artist used in the original .vrm's presets.
  happy:      { morphs: { 'ワ': 1, 'はぅ': 0.4 } },
  relaxed:    { morphs: { '笑い': 1, '下': 0.3 }, overrideBlink: true },  // closed-eye smile
  sad:        { morphs: { '∧': 0.5, '困る': 0.7, '涙': 1 } },
  angry:      { morphs: { '∧': 1, '怒り': 1 } },
  surprised:  { morphs: { 'びっくり': 1 } },
  // Faces the stripped preset set never exposed — now recoverable from the full
  // morph list. Wired to cues in PRESET_FOR (shy→blush, excited→星目, calm, shocked).
  excited:    { morphs: { '星目': 1, 'ワ': 0.6 } },
  blush:      { morphs: { '照れ': 1, 'はぅ': 0.4 } },
  calm:       { morphs: { 'なごみ': 1 }, overrideBlink: true },
  shocked:    { morphs: { 'がーん': 1 } },
}

/**
 * Build and register any SYNTH_EXPRESSIONS the model is missing, binding each to
 * the morphs it needs (that exist). Returns the names actually created.
 */
function synthesizeExpressions(vrm: VRM, morphIndex: MorphIndex): string[] {
  const em = vrm.expressionManager
  if (!em) return []
  const made: string[] = []
  for (const [name, def] of Object.entries(SYNTH_EXPRESSIONS)) {
    if (em.getExpression(name)) continue   // model already ships this preset — leave it
    const expr = new VRMExpression(name)
    let bound = 0
    for (const [morphName, weight] of Object.entries(def.morphs)) {
      for (const { mesh, index } of morphIndex.get(morphName) ?? []) {
        expr.addBind(new VRMExpressionMorphTargetBind({ primitives: [mesh], index, weight }))
        bound++
      }
    }
    if (bound === 0) continue               // none of its morphs exist on this model
    if (def.overrideBlink) expr.overrideBlink = VRMExpressionOverrideType.Block
    em.registerExpression(expr)
    made.push(name)
  }
  return made
}


export default function Avatar({ mode, voiceListening, voiceSpeaking, voiceVolume, modelUrl, animUrl, motions, zoom, offsetY, trackPointer = true, onStatus, onFps }: Props) {
  const mountRef       = useRef<HTMLDivElement>(null)
  const modeRef        = useRef(mode)
  const voiceListenRef = useRef(voiceListening)
  const voiceSpeakRef  = useRef(voiceSpeaking)
  const voiceVolRef    = useRef(voiceVolume)
  const zoomRef        = useRef(zoom)
  const offsetYRef     = useRef(offsetY)
  // Callbacks live in refs so a caller passing an inline arrow doesn't tear
  // down and rebuild the whole scene on every render.
  const onStatusRef    = useRef(onStatus)
  const onFpsRef       = useRef(onFps)
  // In a ref, not the effect's deps: flipping tracking must not tear down and
  // reload the whole .vrm.
  const trackRef       = useRef(trackPointer)

  useEffect(() => { trackRef.current       = trackPointer   }, [trackPointer])
  useEffect(() => { modeRef.current        = mode           }, [mode])
  useEffect(() => { voiceListenRef.current = voiceListening }, [voiceListening])
  useEffect(() => { voiceSpeakRef.current  = voiceSpeaking  }, [voiceSpeaking])
  useEffect(() => { voiceVolRef.current    = voiceVolume    }, [voiceVolume])
  useEffect(() => { zoomRef.current        = zoom           }, [zoom])
  useEffect(() => { offsetYRef.current     = offsetY        }, [offsetY])
  useEffect(() => { onStatusRef.current    = onStatus       }, [onStatus])
  useEffect(() => { onFpsRef.current       = onFps          }, [onFps])

  useEffect(() => {
    const mount = mountRef.current
    if (!mount) return

    let disposed = false

    const scene = new THREE.Scene()

    // Framing is derived from the model's own bounding box once it loads (see
    // below) rather than hard-coded: VRMs are *supposed* to be authored at human
    // scale (~1.5 m) but plenty aren't, and a fixed camera then ends up staring
    // at the model's knees. Far clip is generous for the same reason.
    const camera = new THREE.PerspectiveCamera(30, mount.clientWidth / mount.clientHeight, 0.01, 500)

    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true })
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, MAX_PIXEL_RATIO))
    renderer.setSize(mount.clientWidth, mount.clientHeight)
    renderer.setClearColor(0x000000, 0)
    mount.appendChild(renderer.domElement)

    // MToon (the VRM toon shader) clips to white easily, so these are dimmer
    // than they'd be for a PBR model — a soft key plus a coloured rim from
    // behind that carries the voice/mode state.
    const key = new THREE.DirectionalLight(0xffffff, 0.9)
    key.position.set(0.5, 1.6, 1.4)
    scene.add(key)
    scene.add(new THREE.AmbientLight(0xffffff, 0.35))
    const rim = new THREE.DirectionalLight(WORK_RIM.clone(), RIM_BASE)
    rim.position.set(-0.8, 1.4, -1.2)
    scene.add(rim)

    // Where the avatar's eyes point — placed out at the viewer so she meets your
    // gaze, then nudged by touch below. Positioned once the model's real scale
    // is known.
    const lookTarget = new THREE.Object3D()
    scene.add(lookTarget)

    // Measured from the loaded model. Until then there's nothing to draw anyway.
    let eyeY = 1.35      // world Y of the eyes
    let centreY = 1.0    // world Y the camera frames on at zoom 1
    let baseDist = 2.0   // camera distance that fits the whole model at zoom 1

    let vrm: VRM | null = null
    let rig: Rig | null = null
    // Set when the model can't be loaded. App swaps the sphere back in, so this
    // scene has nothing left to draw — stop the loop rather than spin on empty
    // frames forever.
    let loadFailed = false

    // The artist's pose + expressions, if this model ships them. Optional: a
    // missing or broken file just means we fall back to the VRM's own
    // expression presets, so it can't break the avatar.
    let animData: AvatarAnimData | null = null
    let morphs: MorphIndex | null = null
    // Currently-held facial expression, lerped so it doesn't snap on/off.
    const morphWeights = new Map<string, number>()

    // ── VRM Animation (.vrma) playback ───────────────────────────────────────
    // Authored motions from the assistant's `motions` map, retargeted onto this
    // model and played through a mixer. The procedural pose is still computed
    // and written every frame underneath; the clip is then blended OVER it with
    // a weight that ramps in and out. That is what makes the hand-offs smooth:
    // the old version handed the whole body to the clip at once (so it faded in
    // from the T-pose) and handed it back at once (so she snapped from the
    // clip's last frame to the stance — and any bone the stance didn't write,
    // the legs and fingers among them, stayed wherever the clip left it).
    let mixer: THREE.AnimationMixer | null = null
    const motionClips = new Map<string, THREE.AnimationClip>()
    let activeMotion: THREE.AnimationAction | null = null
    let motionWeight = 0
    const snapQ: THREE.Quaternion[] = []
    const snapHips = new THREE.Vector3()

    let modelHeight = 1.5  // real bounding-box height; scales hops
    let baseSceneY = 0
    let baseSceneYaw = 0

    // ── Body state ───────────────────────────────────────────────────────────
    // The stance eases toward whichever one the voice state wants; gestures
    // play over it; a hard cut between two gestures crossfades from the last
    // pose drawn, so nothing ever snaps.
    const stance: Pose = { ...STANCE_IDLE }
    let lastPose: Pose = { ...STANCE_IDLE }
    let cutFrom: Pose | null = null
    let cutT = 0
    const CUT_S = 0.35

    // ── LLM cue state ────────────────────────────────────────────────────────
    // Gestures queue (shallowly — a burst of cues should read as expressive,
    // not as a ten-second interpretive-dance backlog); a face cue is held for a
    // few seconds. Both arrive via window events from useVoice, timed to the
    // sentence being spoken. Gestures she picks on her own (idle flourishes,
    // talking emphasis) are `auto` and give way at once to a requested one.
    const gestureQueue: string[] = []
    let activeGesture: { name: string; def: Gesture; startedAt: number; auto: boolean } | null = null
    let cueFace: { name: string; until: number } | null = null
    // VRM preset-expression weights, lerped so faces fade rather than snap.
    const presetWeights = new Map<string, number>()
    // Head tracking is integrated separately from the bones it drives, so the
    // gesture offsets composed onto the neck never feed back into the damping.
    let trackedYaw = 0
    let trackedPitch = 0
    // Idle flourishes and talking emphasis: when she last did something, and
    // when she'll next do something on her own.
    let lastBusy = 0
    let nextIdleAction = 14 + Math.random() * 10
    let nextTalkAction = 2 + Math.random() * 2
    // Eyes: small darts so the gaze is never laser-locked.
    const saccade = new THREE.Vector2()
    let nextSaccade = 1
    const gazeOffset = new THREE.Vector2()
    // Speech energy, slow and fast, for beat gestures.
    let levelSlow = 0

    // ── Pointer tracking (same approach as ParticleSphere) ──────────────────
    let pointerX = 0
    let pointerY = 0
    let pendingClientX = 0
    let pendingClientY = 0
    let pointerRafId: number | null = null
    const handlePointer = (e: MouseEvent | TouchEvent) => {
      // Gated here rather than by skipping the listener, so the ref stays live.
      // Leaving pointerX/Y at 0 is what parks her: trackedYaw/Pitch decay to
      // zero and lookTarget sits dead ahead, while the idle sines keep her
      // gently looking around rather than frozen.
      if (!trackRef.current) { pointerX = 0; pointerY = 0; return }
      pendingClientX = 'touches' in e ? e.touches[0]!.clientX : e.clientX
      pendingClientY = 'touches' in e ? e.touches[0]!.clientY : e.clientY
      if (pointerRafId !== null) return
      pointerRafId = requestAnimationFrame(() => {
        pointerRafId = null
        const bounds = mount.getBoundingClientRect()
        pointerX = ((pendingClientX - bounds.left) / bounds.width  - 0.5) * 2
        pointerY = -((pendingClientY - bounds.top) / bounds.height - 0.5) * 2
      })
    }
    window.addEventListener('mousemove', handlePointer)
    window.addEventListener('touchmove', handlePointer, { passive: true })

    // ── Load the pose/expression companion file, if this model has one ──────
    // Kicked off before the model so it's usually resolved by the time the (far
    // larger) .vrm finishes. Failure is non-fatal by design.
    const animReady: Promise<void> = animUrl
      ? fetch(animUrl)
          .then(r => (r.ok ? r.json() as Promise<AvatarAnimData> : null))
          .then(d => { animData = d })
          .catch(err => { console.warn('[avatar] no pose/expression data:', err) })
      : Promise.resolve()

    // ── Load the VRM ────────────────────────────────────────────────────────
    onStatusRef.current?.('loading')
    const loader = new GLTFLoader()
    loader.register(parser => new VRMLoaderPlugin(parser))

    loader.load(
      modelUrl,
      (gltf) => { void onModelLoaded(gltf) },
      undefined,
      (err) => {
        if (disposed) return
        const msg = err instanceof Error ? err.message : String(err)
        console.warn('[avatar] failed to load VRM:', msg)
        loadFailed = true
        onStatusRef.current?.('error', `Couldn’t load ${modelUrl}`)
      },
    )

    async function onModelLoaded(gltf: { scene: THREE.Group; userData: Record<string, unknown> }) {
      // The pose/expression file is tiny next to the .vrm, so this has almost
      // always resolved already — but the model must not be posed before it lands.
      await animReady
      if (disposed) return
      const loaded = gltf.userData['vrm'] as VRM | undefined
      if (!loaded) {
        loadFailed = true
        onStatusRef.current?.('error', 'File loaded but contains no VRM data')
        return
      }

      // VRM0 models face -Z; this turns them to face the camera. No-op on VRM1.
      VRMUtils.rotateVRM0(loaded)
      // Strip geometry the model never uses — meaningful on the Pi.
      VRMUtils.removeUnnecessaryVertices(gltf.scene)
      VRMUtils.combineSkeletons(gltf.scene)

      // Frustum culling on a skinned mesh whose bounds move can pop the model
      // out of view mid-animation; the avatar is always on screen anyway.
      loaded.scene.traverse((obj) => { obj.frustumCulled = false })

      // Index morph targets by name — needed both to SYNTHESISE the expression
      // presets and to drive the (legacy) artist morph layer.
      const morphIndex = indexMorphTargets(loaded)
      morphs = morphIndex

      // Rebuild any missing expression presets from the model's morphs (see
      // SYNTH_EXPRESSIONS). Models that already ship presets, or lack these
      // morphs, are untouched.
      const synthesised = synthesizeExpressions(loaded, morphIndex)
      if (synthesised.length) {
        console.log(`[avatar] synthesised ${synthesised.length} expression presets: ${synthesised.join(', ')}`)
      }

      // Legacy artist-morph layer: if this model shipped a companion anim JSON,
      // keep whatever expressions it can still perform (an expression that kept
      // SOME of its morphs is still worth having; only fully-stripped ones go).
      if (animData?.expressions) {
        const usable: Record<string, Record<string, number>> = {}
        for (const [name, targets] of Object.entries(animData.expressions)) {
          const kept = Object.fromEntries(Object.entries(targets).filter(([m]) => morphIndex.has(m)))
          if (Object.keys(kept).length) usable[name] = kept
        }
        animData = { expressions: usable }
        console.log(`[avatar] artist expressions usable: ${Object.keys(usable).join(', ') || '(none)'}`)
      }

      if (loaded.lookAt) loaded.lookAt.target = lookTarget
      scene.add(loaded.scene)

      // Measure the model to derive the camera framing. A VRM's units are only
      // conventionally metres — "Cortana" is authored several times human
      // scale, so anything hard-coded frames her knees. Deriving from the
      // bounding box means any model, at any scale, lands correctly.
      loaded.scene.updateMatrixWorld(true)
      const box = new THREE.Box3().setFromObject(loaded.scene)
      const height = Math.max(box.max.y - box.min.y, 0.001)
      eyeY = box.min.y + height * EYE_RATIO
      centreY = (box.min.y + box.max.y) / 2
      // Distance at which the full height fits the viewport → zoom 1 = whole
      // model, matching what "zoom" means for the Live2D backend.
      const vFov = (camera.fov * Math.PI) / 180
      baseDist = (height * 1.05) / (2 * Math.tan(vFov / 2))
      modelHeight = height
      baseSceneY = loaded.scene.position.y
      baseSceneYaw = loaded.scene.rotation.y
      console.log(`[avatar] model height=${height.toFixed(2)} → baseDist=${baseDist.toFixed(2)}`)

      // The body: an IK rig over the normalized humanoid. Rotations we set
      // persist — vrm.update() drives expressions, look-at and spring bones but
      // never resets a bone rotation we wrote — and the rig writes every bone it
      // knows every frame, so nothing is left stale.
      if (loaded.humanoid) {
        rig = new Rig(loaded, height)
        rig.apply(lastPose)
      }

      // Hair and skirt: give stiff, weightless spring bones some swing (see
      // HAIR_MIN_GRAVITY), then settle them into the resting stance so the
      // first frame doesn't show the twin-tails in their export shape.
      const springs = loaded.springBoneManager
      if (springs) {
        let loosened = 0
        for (const j of springs.joints) {
          const st = j.settings
          if (st.gravityPower < HAIR_MIN_GRAVITY || st.dragForce > HAIR_MAX_DRAG) {
            st.gravityPower = Math.max(st.gravityPower, HAIR_MIN_GRAVITY)
            st.dragForce = Math.min(st.dragForce, HAIR_MAX_DRAG)
            loosened++
          }
        }
        if (loosened) console.log(`[avatar] loosened ${loosened} spring bones (gravity ≥ ${HAIR_MIN_GRAVITY}, drag ≤ ${HAIR_MAX_DRAG})`)
        loaded.update(0)
        springs.setInitState()
        for (let i = 0; i < 60; i++) loaded.update(1 / 30)
      }

      vrm = loaded
      onStatusRef.current?.('ready')

      // ── Load the authored motions (.vrma), if this profile declares any ──
      // Streamed in after the model is already on screen — the clips are
      // optional flourishes, so the avatar must never wait on them. A cue with
      // no clip plays its procedural gesture instead, so a missing pack costs
      // nothing but a log line.
      if (motions && Object.keys(motions).length > 0) {
        mixer = new THREE.AnimationMixer(loaded.scene)
        const vrmaLoader = new GLTFLoader()
        vrmaLoader.register((parser) => new VRMAnimationLoaderPlugin(parser))
        const missing: string[] = []
        let pending = Object.keys(motions).length
        const done = () => { if (--pending === 0 && missing.length) console.info(`[avatar] no clip for ${missing.join(', ')} — using the built-in gestures`) }
        for (const [cue, url] of Object.entries(motions)) {
          vrmaLoader.loadAsync(url).then((g) => {
            if (disposed) return
            const va = (g.userData['vrmAnimations'] as VRMAnimation[] | undefined)?.[0]
            if (va) motionClips.set(cue, createVRMAnimationClip(va, loaded))
            else missing.push(cue)
          }).catch(() => missing.push(cue)).finally(done)
        }
      }
    }

    // ── Animation loop ──────────────────────────────────────────────────────
    const clock = new THREE.Clock()
    let frameId: number
    let time = 0

    // Blink: hold the eyes open for a random beat, then close fast. One blink
    // in five is a double, the way people actually blink.
    let nextBlinkAt = 2 + Math.random() * 3
    let blinkStartedAt = -1
    let doubleBlink = false
    const BLINK_S = 0.14

    // Idle wink — a small flourish so she has some life between replies.
    let nextWinkAt = 20 + Math.random() * 20
    let winkUntil = -1

    const startGesture = (name: string, auto: boolean) => {
      const def = GESTURES[name]
      if (!def) return
      if (activeGesture) { cutFrom = { ...lastPose }; cutT = 0 }
      activeGesture = { name, def, startedAt: time, auto }
      // A gesture's face, unless the model already asked for one.
      if (def.face && !(cueFace && time < cueFace.until && !auto)) {
        cueFace = { name: def.face, until: time + def.duration * 0.85 }
      }
      lastBusy = time
    }

    const playClip = (clip: THREE.AnimationClip) => {
      if (!mixer) return
      if (activeMotion) activeMotion.stop()
      const action = mixer.clipAction(clip)
      action.reset()
      action.setLoop(THREE.LoopOnce, 1)
      action.clampWhenFinished = true   // hold the last frame while we fade out
      action.play()
      activeMotion = action
      motionWeight = 0
      lastBusy = time
    }

    // ── LLM cues → gestures + held faces ────────────────────────────────────
    // useVoice fires these in sync with the sentence chunk being spoken.
    const offCue = onCue((cue) => {
      if (cue.kind === 'gesture') {
        // An authored .vrma clip for this cue wins over the procedural gesture.
        const clip = mixer ? motionClips.get(cue.name) : undefined
        if (clip) playClip(clip)
        else if (GESTURES[cue.name]) {
          // A requested gesture cuts in over anything she was doing on her own.
          if (!activeGesture || activeGesture.auto) startGesture(cue.name, false)
          else if (gestureQueue.length < 2) gestureQueue.push(cue.name)
        }
      } else if (PRESET_FOR[cue.name] || ARTIST_FOR[cue.name]) {
        cueFace = { name: cue.name, until: time + (cue.name === 'wink' ? WINK_HOLD_S : FACE_HOLD_S) }
      }
    })

    // FPS sampling.
    let frames = 0
    let fpsWindowStart = performance.now()

    const animate = () => {
      if (loadFailed) return
      frameId = requestAnimationFrame(animate)
      const delta = clock.getDelta()
      time += delta
      // Frame-rate independent easing: k(rate) moves `rate`-per-second of the gap.
      const k = (rate: number) => 1 - Math.exp(-delta * rate)

      const listening = voiceListenRef.current
      const speaking  = voiceSpeakRef.current
      const vol       = voiceVolRef.current
      const isRest    = modeRef.current !== 'work'

      if (vrm) {
        const expr = vrm.expressionManager
        if (listening || speaking) lastBusy = time

        // ── Mouth ────────────────────────────────────────────────────────────
        // The mouth follows the actual TTS waveform while speaking. When the tap
        // isn't attached (see utils/lipsync) the level reads 0 and the mouth
        // simply stays shut rather than flapping out of time.
        const level = speaking ? getMouthLevel() : 0
        const mouth = getMouthShape(level)
        levelSlow += (level - levelSlow) * k(2.5)
        const accent = Math.max(0, level - levelSlow - 0.05)

        // ── Body ─────────────────────────────────────────────────────────────
        const target = speaking ? STANCE_SPEAK : listening ? STANCE_LISTEN : isRest ? STANCE_REST : STANCE_IDLE
        const ks = k(3)
        for (const n of new Set([...Object.keys(stance), ...Object.keys(target)])) {
          stance[n] = lerp(stance[n] ?? 0, target[n] ?? 0, ks)
        }
        const pose: Pose = { ...stance }
        idleLife(time, pose, isRest ? 1 : 0)
        talkLife(time, pose, level, accent, speaking ? 1 : 0)

        // Gestures: the active one, then the queue, then — if nothing was asked
        // for in a while — something she does on her own.
        if (activeGesture && time - activeGesture.startedAt >= activeGesture.def.duration) activeGesture = null
        if (!activeGesture && gestureQueue.length) startGesture(gestureQueue.shift()!, false)
        if (!activeGesture && !activeMotion) {
          if (speaking) {
            if (time > nextTalkAction) {
              startGesture(pick(TALK_ACTIONS), true)
              nextTalkAction = time + 2.5 + Math.random() * 3.5
            }
          } else if (!listening && time - lastBusy > nextIdleAction) {
            startGesture(pick(IDLE_ACTIONS), true)
            nextIdleAction = 16 + Math.random() * 18
          }
        }
        if (!speaking) nextTalkAction = Math.max(nextTalkAction, time + 1.2)

        let gazeX = 0, gazeY = 0
        if (activeGesture) {
          const p = (time - activeGesture.startedAt) / activeGesture.def.duration
          evalGesture(activeGesture.def, p, pose, pose)
          const gz = activeGesture.def.gaze?.(p)
          if (gz) { const w = envelope(activeGesture.def, p); gazeX = gz[0] * w; gazeY = gz[1] * w }
        }

        // Head follows the touch point, damped so it doesn't snap, spread over
        // the neck and head so the turn starts low like a real one.
        trackedYaw   += (pointerX * 0.35 - trackedYaw)   * k(3.5)
        trackedPitch += (-pointerY * 0.2 - trackedPitch) * k(3.5)
        pose['nkY'] = (pose['nkY'] ?? 0) + trackedYaw * 0.4
        pose['hdY'] = (pose['hdY'] ?? 0) + trackedYaw * 0.6
        pose['nkP'] = (pose['nkP'] ?? 0) + trackedPitch * 0.35
        pose['hdP'] = (pose['hdP'] ?? 0) + trackedPitch * 0.65
        // Leaning in a touch while listening.
        if (listening) pose['hdP'] = (pose['hdP'] ?? 0) + vol * 0.04

        // A hard cut between gestures fades from the last pose drawn.
        if (cutFrom) {
          cutT += delta
          const f = Math.min(1, cutT / CUT_S)
          const s = f * f * (3 - 2 * f)
          for (const n of new Set([...Object.keys(cutFrom), ...Object.keys(pose)])) {
            pose[n] = lerp(cutFrom[n] ?? 0, pose[n] ?? 0, s)
          }
          if (f >= 1) cutFrom = null
        }
        lastPose = pose

        // Whole-body moves (hops, the turn-around), scaled by her real height.
        vrm.scene.position.y = baseSceneY + (pose['rootH'] ?? 0) * modelHeight
        vrm.scene.rotation.y = baseSceneYaw + (pose['rootYaw'] ?? 0)

        if (rig) rig.apply(pose)

        // An authored clip blends over the procedural pose (see motionWeight).
        if (mixer && activeMotion && rig) {
          const clip = activeMotion.getClip()
          const t = activeMotion.time
          const fadeOut = t > clip.duration - 0.35 || !activeMotion.isRunning()
          motionWeight += ((fadeOut ? 0 : 1) - motionWeight) * k(fadeOut ? 7 : 6)
          rig.snapshot(snapQ, snapHips)
          mixer.update(delta)
          rig.blendFrom(snapQ, snapHips, motionWeight)
          if (fadeOut && motionWeight < 0.01) { activeMotion.stop(); activeMotion = null }
        }

        // ── Face ─────────────────────────────────────────────────────────────
        // The face the LLM (or the gesture) asked for, while its hold lasts —
        // and the artist's version of it when this model kept those morphs.
        // The artist version REPLACES the preset fallback rather than stacking:
        // both tend to bind the same morphs, and two partial weights of one
        // morph extrapolate the mesh past its authored shape.
        const face = cueFace && time < cueFace.until ? cueFace.name : null
        const artistHave = (n: string) => !!(morphs && animData?.expressions && n in animData.expressions)
        const artistFace = face ? ARTIST_FOR[face]?.find(artistHave) ?? null : null

        if (expr) {
          // All five vowel shapes, from the reply's spectrum (utils/lipsync).
          // A face with an open mouth of its own damps the visemes a little so
          // the two don't add up past the mesh.
          const vis = face ? 0.8 : 1
          expr.setValue('aa', mouth.aa * vis)
          expr.setValue('ih', mouth.ih * vis)
          expr.setValue('ou', mouth.ou * vis)
          expr.setValue('ee', mouth.ee * vis)
          expr.setValue('oh', mouth.oh * vis)

          // Blink.
          if (blinkStartedAt < 0 && time > nextBlinkAt) blinkStartedAt = time
          if (blinkStartedAt >= 0) {
            const t = (time - blinkStartedAt) / BLINK_S
            if (t >= 1) {
              expr.setValue('blink', 0)
              blinkStartedAt = -1
              if (!doubleBlink && Math.random() < 0.2) { doubleBlink = true; nextBlinkAt = time + 0.12 }
              else { doubleBlink = false; nextBlinkAt = time + 2 + Math.random() * 4 }
            } else {
              // Close fast, open a little slower.
              expr.setValue('blink', t < 0.4 ? t / 0.4 : 1 - (t - 0.4) / 0.6)
            }
          }

          // A little life in the face for each state: attentive while listening,
          // pleased while speaking, neutral at rest — unless a face was chosen,
          // which wins while it's held. Weights ease so faces fade, not snap.
          const presetTarget = new Map<string, number>()
          presetTarget.set('relaxed', listening && !face ? 0.3 + vol * 0.2 : 0)
          presetTarget.set('happy',   speaking  && !face ? 0.22 : 0)

          if (!speaking && !listening && !face && time > nextWinkAt) {
            winkUntil  = time + 0.5
            nextWinkAt = time + 25 + Math.random() * 35
          }
          if (winkUntil > time) presetTarget.set('blinkLeft', 1)

          const cuePreset = face && !artistFace
            ? PRESET_FOR[face]?.find(([name]) => expr.getExpression(name))
            : undefined
          if (cuePreset) {
            presetTarget.set(cuePreset[0], Math.max(presetTarget.get(cuePreset[0]) ?? 0, cuePreset[1]))
          }
          // Anything held from an earlier cue but absent from this frame's
          // targets decays back to zero — a sad face must not outlive its hold.
          for (const name of presetWeights.keys()) {
            if (!presetTarget.has(name)) presetTarget.set(name, 0)
          }
          const kf = k(9)
          for (const [name, tgt] of presetTarget) {
            const cur  = presetWeights.get(name) ?? 0
            const next = Math.abs(tgt - cur) < 0.001 ? tgt : cur + (tgt - cur) * kf
            if (next === 0 && cur === 0) { presetWeights.delete(name); continue }
            presetWeights.set(name, next)
            if (expr.getExpression(name)) expr.setValue(name, next)
          }
        }

        // ── Eyes ─────────────────────────────────────────────────────────────
        // Out in front of the camera and scaled to the model, so tracking
        // behaves the same at any authoring scale; plus the gesture's own gaze
        // (up and aside while thinking) and small saccades.
        if (time > nextSaccade) {
          saccade.set((Math.random() - 0.5) * 0.16, (Math.random() - 0.5) * 0.07)
          nextSaccade = time + 0.6 + Math.random() * 2.2
        }
        gazeOffset.x += (gazeX - gazeOffset.x) * k(6)
        gazeOffset.y += (gazeY - gazeOffset.y) * k(6)
        lookTarget.position.set(
          (pointerX * 0.3 + gazeOffset.x * 0.5 + saccade.x) * baseDist,
          eyeY + (pointerY * 0.15 + gazeOffset.y * 0.35 + saccade.y) * baseDist,
          baseDist,
        )

        // Drives expressions, look-at, and spring bones (hair/clothing physics).
        // The step is clamped so a long frame can't fling the hair.
        let left = Math.min(delta, 0.25)
        do { const step = Math.min(left, MAX_PHYSICS_DT); vrm.update(step); left -= step } while (left > 1e-4)

        // ── The artist's facial expressions ──────────────────────────────────
        // Applied AFTER vrm.update(), because the expression manager writes morph
        // influences during it — anything set beforehand is overwritten.
        if (morphs && animData?.expressions) {
          const want = artistFace
          for (const [name, targets] of Object.entries(animData.expressions)) {
            const tgt = name === want ? EXPRESSION_STRENGTH : 0
            const current = morphWeights.get(name) ?? 0
            if (current === 0 && tgt === 0) continue
            let next = current + (tgt - current) * k(7)
            if (next < 0.001) next = 0
            morphWeights.set(name, next)
            for (const [morph, weight] of Object.entries(targets)) {
              for (const t of morphs.get(morph) ?? []) {
                t.mesh.morphTargetInfluences![t.index] = weight * next
              }
            }
          }
        }
      }

      // Framing — driven live by the Settings sliders. Zoom pulls the camera in
      // along Z; offsetY slides the framing up/down. offsetY is a fraction of the
      // visible frame, so it means the same thing here as it does for Live2D even
      // though this camera works in metres.
      const dist      = baseDist / zoomRef.current
      const visibleH  = 2 * dist * Math.tan((camera.fov * Math.PI) / 360)
      const shift     = offsetYRef.current * visibleH
      camera.position.set(0, centreY + shift, dist)
      camera.lookAt(0, centreY + shift, 0)

      // Rim light carries the same state colours as the sphere.
      const rimTarget = listening ? LISTEN_RIM : speaking ? SPEAK_RIM : (isRest ? REST_RIM : WORK_RIM)
      rim.color.lerp(rimTarget, k(3))
      // Pulse the rim with the mic level so a quiet room looks quiet.
      rim.intensity += ((listening ? RIM_BASE + vol * 1.5 : RIM_BASE) - rim.intensity) * k(6)

      renderer.render(scene, camera)

      frames++
      const now = performance.now()
      if (now - fpsWindowStart >= 1000) {
        onFpsRef.current?.(Math.round((frames * 1000) / (now - fpsWindowStart)))
        frames = 0
        fpsWindowStart = now
      }
    }
    animate()

    const handleResize = () => {
      camera.aspect = mount.clientWidth / mount.clientHeight
      camera.updateProjectionMatrix()
      renderer.setSize(mount.clientWidth, mount.clientHeight)
    }
    window.addEventListener('resize', handleResize)

    return () => {
      disposed = true
      offCue()
      if (pointerRafId !== null) cancelAnimationFrame(pointerRafId)
      cancelAnimationFrame(frameId)
      window.removeEventListener('mousemove', handlePointer)
      window.removeEventListener('touchmove', handlePointer)
      window.removeEventListener('resize', handleResize)
      if (mixer) {
        mixer.stopAllAction()
        mixer.uncacheRoot(mixer.getRoot())
      }
      if (vrm) {
        scene.remove(vrm.scene)
        VRMUtils.deepDispose(vrm.scene)
      }
      renderer.dispose()
      if (mount.contains(renderer.domElement)) mount.removeChild(renderer.domElement)
    }
  }, []) // built once; state arrives via refs, exactly like ParticleSphere

  return (
    <div
      ref={mountRef}
      className="absolute inset-0 pointer-events-none"
      aria-hidden="true"
    />
  )
}
