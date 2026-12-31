import { useEffect, useRef } from 'react'
import * as THREE from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { VRMLoaderPlugin, VRMUtils, VRMExpression, VRMExpressionMorphTargetBind, VRMExpressionOverrideType, type MToonMaterial, type VRM } from '@pixiv/three-vrm'
import { VRMAnimationLoaderPlugin, createVRMAnimationClip, type VRMAnimation } from '@pixiv/three-vrm-animation'
import type { AppMode } from '../../hooks/useAppMode'
import type { AvatarStatus } from '../../hooks/useAvatar'
import { getMouthLevel, getMouthShape } from '../../utils/lipsync'
import { onCue } from '../../utils/avatarCues'
import { clientLog } from '../../utils/clientLog'
import { Rig } from './rig'
import { Props as HeldProps } from './props'
import { Stage } from './stage'
import { HouseScene, CLAUDE_RIM } from './houseScene'
import type { HouseState } from '../../hooks/useHouseState'
import { addMissingSprings, weighLongHair } from './springBones'
import { hideOutlines, shrinkTextures, trimMorphTargets, type AvatarQuality } from './lightweight'
import {
  ACT_SETTLE, Animator, Gaze, Life, Repertoire, STANCE_IDLE, isAct,
  gestureDuration, gestureNamed, type GazeMode, type LifeClock, type Pose, type Shot,
} from './motions'

// 3D "VTuber" avatar — the alternative centre visual to the particle sphere.
//
// Renders a VRM model that lip-syncs to the TTS reply (all five vowel shapes),
// blinks, breathes, shifts her weight, talks with her hands, and tracks the
// user's touch. The body is driven by an IK rig (rig.ts) from a library of
// poses and gestures (motions/), which the motion engine there turns into
// movement. It reuses the same voice state the sphere does (listening /
// speaking / volume), so the two are drop-in swappable.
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
  /** Orbit the camera around her, in radians (0 = front). Only the dev lab
   *  (avatar-lab.html) sets it, to film a gesture from the side. */
  viewYaw?: number
  /** Let the camera move: a framing per state, a shot per gesture, a slight
   *  drift. Default on; off holds the frame exactly where the sliders put it. */
  cameraMoves?: boolean
  /** Reports load progress so the caller can fall back to the sphere on error. */
  onStatus?: (status: AvatarStatus, detail?: string) => void
  /** Measured framerate, emitted ~1×/s. Surfaced in Settings to check the Pi. */
  /** 'light' is for a slow graphics chip (the kiosk's Pi): see lightweight.ts.
   *  Read once when the scene is built, so change it by remounting (a key). */
  quality?: AvatarQuality
  /** Once a second: the rate, and where a frame's script time went (ms). */
  onFps?: (fps: number, cost?: FrameCost) => void
  /** What the house is up to (hooks/useHouseState.ts): drawn around her by houseScene.ts. */
  house?: HouseState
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
/** The light profile draws at the screen's own pixels at most, and no more
 *  often than this: a steady 30 reads smoother than a rate that wanders
 *  between 25 and 45, and leaves the Pi time for the rest of the page. */
const LIGHT_PIXEL_RATIO = 1
const LIGHT_FRAME_S = 1 / 30
/** Light only: when the rate still sits under this, the drawing buffer shrinks
 *  a step at a time (the canvas keeps its size on screen, so she gets a little
 *  softer, never smaller). A step that buys under LIGHT_SCALE_GAIN frames is
 *  taken back and the search ends: the GPU was not short of pixels. The answer
 *  is kept per device, so the next load starts where this one settled. */
const LIGHT_SCALE_BELOW_FPS = 27
const LIGHT_SCALE_STEPS = [1, 0.85, 0.7, 0.6]
const LIGHT_SCALE_GAIN = 2
const LIGHT_SCALE_KEY = 'ts_avatar_light_scale'
function savedLightScale(): { step: number; done: boolean } {
  try {
    const v = JSON.parse(localStorage.getItem(LIGHT_SCALE_KEY) ?? 'null') as { step?: unknown; done?: unknown } | null
    const step = typeof v?.step === 'number' && v.step >= 0 && v.step < LIGHT_SCALE_STEPS.length ? Math.floor(v.step) : 0
    return { step, done: v?.done === true }
  } catch { return { step: 0, done: false } }
}

/** Hair and skirt physics. Many VRChat exports ship spring bones with no
 *  gravity and heavy drag, so the twin-tails hold whatever shape the last
 *  movement left them in and never swing. These floors give them weight and
 *  let them follow her when she turns or hops. Only ever loosens a model that
 *  is stiffer than this — one that already moves keeps its own settings. */
const HAIR_MIN_GRAVITY = 0.12
const HAIR_MAX_DRAG = 0.55
/** Hair and skirt are stepped at no more than this, in up to PHYSICS_MAX_STEPS
 *  steps a frame. three-vrm's springs apply their drag once per step, so one
 *  long step at 15 fps both damps the hair less than two short ones at 60 and
 *  lets a fast head move overshoot into jitter; substeps make it swing the
 *  same at any frame rate. The cap is for the Pi: a frame longer than
 *  PHYSICS_MAX_STEPS / 30 s (a hidden tab coming back, a GC pause) simply
 *  loses the rest of its time, so the hair can't be flung through her. */
const PHYSICS_DT = 1 / 60
const PHYSICS_MAX_STEPS = 3
/** The light profile steps the hair once a frame. Measured on the Pi 5: at 19
 *  fps a frame asked for three steps of 244 joints, which made a slow frame
 *  slower still, and drawing fewer pixels bought nothing. The hair swings a
 *  little looser at one step; it no longer costs the frame rate. */
const LIGHT_PHYSICS_MAX_STEPS = 1
/** The slow-GPU self-test (see `probe` in the frame loop). Raise the version
 *  to have every slow screen run it once more. */
const PROBE_KEY = 'ts_avatar_probe'
const PROBE_VERSION = '1'
const PROBE_AFTER_S = 20
const PROBE_STEP_S = 4
/** An authored clip is fully handed back to the procedural pose by its last frame. */
const CLIP_FADE_OUT_S = 0.35

/** Resting brightness of the state-coloured rim light. */
const RIM_BASE = 1.2
// The same cue on a toon-shaded model: a glow on the silhouette's edge from
// the material itself (see the lights below for why not a light).
const TOON_RIM_LEVEL = 0.9
const TOON_RIM_POWER = 3
const TOON_RIM_LIFT = 0.02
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
/** How fast the camera eases (rad/s of a critically damped spring): to a
 *  gesture's shot in about 0.8 s, home again in about 1.5 s. */
const CAMERA_SPRING_SHOT = 5.5
const CAMERA_SPRING_HOME = 3
const CAMERA_CHANNELS = ['push', 'x', 'y', 'orbit', 'roll'] as const
const VOWELS = ['aa', 'ih', 'ou', 'ee', 'oh'] as const
const WINK_HOLD_S = 1.4
/** How long a face that shuts her eyes may keep them shut. A closed-eye smile
 *  is a beat; held for a whole gesture it reads as a rendering bug. After this
 *  the cue carries on with its open-eyed version. */
const CLOSED_FACE_S = 0.9
/** An expression that moves the lids at least this far along the blink's own
 *  path counts as closing the eyes. */
const CLOSES_EYES = 0.45

/** cue name → VRM preset candidates + weight, best first.
 *  This is the PRIMARY expression layer: a VRM's own presets are complete and
 *  reliable, whereas the artist morphs below (ARTIST_FOR) are routinely stripped
 *  on export. The first candidate the model has wins, EXCEPT that one which
 *  shuts her eyes is passed over for the next that does not (see
 *  CLOSED_FACE_S; which ones do is measured at load, eyeClosers()). On the
 *  deployed miku-nt that matters twice: its 'happy' preset is ワ + はぅ at full
 *  weight, which is the scrunched >_< face, and 'relaxed' is 笑い, the
 *  closed-eye ^_^ smile, so a wave or a hair-touch used to play with her eyes
 *  shut from start to finish. 'smile' (synthesised below: the open ワ mouth
 *  alone) is the open-eyed stand-in. VRM 0.x has no 'surprised' preset, so
 *  that falls through to the 'oh' viseme: an open O-mouth is a decent surprise
 *  on any rig. */
const PRESET_FOR: Record<string, [name: string, weight: number][]> = {
  happy:     [['happy', 0.85], ['smile', 1.0]],
  excited:   [['excited', 1.0], ['happy', 1.0], ['smile', 1.0]],
  shy:       [['blush', 1.0], ['happy', 0.35]],
  wink:      [['blinkLeft', 1.0]],
  sad:       [['sad', 0.85]],
  angry:     [['angry', 0.9]],
  surprised: [['surprised', 0.95], ['oh', 0.85]],
  calm:      [['calm', 0.9], ['relaxed', 0.8], ['smile', 0.3]],
  shocked:   [['shocked', 1.0], ['surprised', 1.0], ['oh', 0.9]],
  // Faces only the full model has (its own expression groups: heart eyes, the
  // smirk, spiral eyes), each falling back to the nearest face any model has.
  love:      [['Heart', 1.0], ['excited', 0.9], ['happy', 0.85], ['smile', 1.0]],
  smug:      [['Smile2', 1.0], ['Jito', 0.8], ['smile', 0.8]],
  dizzy:     [['Dizzy', 1.0], ['shocked', 0.9], ['surprised', 0.9], ['oh', 0.7]],
}

/** The room's own light: a soft key and a fill (see the lights in the effect). */
const KEY_LEVEL = 0.9, AMBIENT_LEVEL = 0.35

/** The leek: one expression per hand on the model that has it (a shape key
 *  that brings the prop out of nothing at the hand). */
const LEEK_EXPR = { r: 'NegiR', l: 'NegiL' } as const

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
  // An open-eyed smile for when the model's own 'happy' shuts her eyes.
  smile:      { morphs: { 'ワ': 0.7 } },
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

/**
 * Which expressions shut her eyes, measured rather than listed: an expression
 * whose morphs move the eyelid vertices along the same path the 'blink' preset
 * does. Names say nothing reliable here (this model's 'happy' is a >_< face).
 * Winks and the blink itself are left out: those are meant to close an eye.
 */
function eyeClosers(vrm: VRM): Set<string> {
  const out = new Set<string>()
  const em = vrm.expressionManager
  const blink = em?.getExpression('blink')
  if (!em || !blink) return out
  const morphOf = (mesh: THREE.Mesh, index: number) => mesh.geometry.morphAttributes['position']?.[index]
  const lids: { mesh: THREE.Mesh; d: THREE.BufferAttribute | THREE.InterleavedBufferAttribute; weight: number; size: number }[] = []
  for (const b of blink.binds) {
    if (!(b instanceof VRMExpressionMorphTargetBind)) continue
    for (const mesh of b.primitives) {
      const d = morphOf(mesh, b.index)
      if (!d) continue
      let size = 0
      for (let i = 0; i < d.count; i++) size += d.getX(i) ** 2 + d.getY(i) ** 2 + d.getZ(i) ** 2
      if (size > 0) lids.push({ mesh, d, weight: b.weight, size })
    }
  }
  for (const e of em.expressions) {
    const name = e.expressionName
    if (name === 'blink' || name === 'blinkLeft' || name === 'blinkRight') continue
    let along = 0, total = 0
    for (const lid of lids) {
      total += lid.size * lid.weight
      for (const b of e.binds) {
        if (!(b instanceof VRMExpressionMorphTargetBind) || !b.primitives.includes(lid.mesh)) continue
        const m = morphOf(lid.mesh, b.index)
        if (!m) continue
        let dot = 0
        for (let i = 0; i < m.count; i++) dot += m.getX(i) * lid.d.getX(i) + m.getY(i) * lid.d.getY(i) + m.getZ(i) * lid.d.getZ(i)
        along += dot * b.weight
      }
    }
    if (total > 0 && along / total > CLOSES_EYES) out.add(name)
  }
  return out
}

/** Milliseconds of script per frame, averaged over a second: all of it, and
 *  the three parts worth telling apart (posing the body, stepping hair and
 *  skirt, handing the frame to the GPU). What the GPU then does is not in it. */
export interface FrameCost { script: number; pose: number; hair: number; draw: number }

export default function Avatar({ mode, voiceListening, voiceSpeaking, voiceVolume, modelUrl, animUrl, motions, zoom, offsetY, trackPointer = true, viewYaw = 0, cameraMoves = true, quality = 'full', onStatus, onFps, house }: Props) {
  const mountRef       = useRef<HTMLDivElement>(null)
  const modeRef        = useRef(mode)
  const voiceListenRef = useRef(voiceListening)
  const voiceSpeakRef  = useRef(voiceSpeaking)
  const voiceVolRef    = useRef(voiceVolume)
  const zoomRef        = useRef(zoom)
  const cameraMovesRef = useRef(cameraMoves)
  const offsetYRef     = useRef(offsetY)
  // Callbacks live in refs so a caller passing an inline arrow doesn't tear
  // down and rebuild the whole scene on every render.
  const onStatusRef    = useRef(onStatus)
  const onFpsRef       = useRef(onFps)
  // In a ref, not the effect's deps: flipping tracking must not tear down and
  // reload the whole .vrm.
  const trackRef       = useRef(trackPointer)
  const viewYawRef     = useRef(viewYaw)

  useEffect(() => { trackRef.current       = trackPointer   }, [trackPointer])
  useEffect(() => { viewYawRef.current     = viewYaw        }, [viewYaw])
  useEffect(() => { modeRef.current        = mode           }, [mode])
  useEffect(() => { voiceListenRef.current = voiceListening }, [voiceListening])
  useEffect(() => { voiceSpeakRef.current  = voiceSpeaking  }, [voiceSpeaking])
  useEffect(() => { voiceVolRef.current    = voiceVolume    }, [voiceVolume])
  useEffect(() => { zoomRef.current        = zoom           }, [zoom])
  useEffect(() => { cameraMovesRef.current = cameraMoves    }, [cameraMoves])
  useEffect(() => { offsetYRef.current     = offsetY        }, [offsetY])
  useEffect(() => { onStatusRef.current    = onStatus       }, [onStatus])
  useEffect(() => { onFpsRef.current       = onFps          }, [onFps])
  const houseRef = useRef<HouseState | undefined>(house)
  useEffect(() => { houseRef.current       = house          }, [house])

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

    const light = quality === 'light'
    const renderer = new THREE.WebGLRenderer({ antialias: !light, alpha: true })
    const basePixelRatio = Math.min(window.devicePixelRatio, light ? LIGHT_PIXEL_RATIO : MAX_PIXEL_RATIO)
    const lightScale = light ? savedLightScale() : { step: 0, done: true }
    renderer.setPixelRatio(basePixelRatio * LIGHT_SCALE_STEPS[lightScale.step])
    renderer.setSize(mount.clientWidth, mount.clientHeight)
    renderer.setClearColor(0x000000, 0)
    mount.appendChild(renderer.domElement)

    // MToon (the VRM toon shader) clips to white easily, so these are dimmer
    // than they'd be for a PBR model: a soft key, plus a coloured rim that
    // carries the voice/mode state.
    const key = new THREE.DirectionalLight(0xffffff, KEY_LEVEL)
    key.position.set(0.5, 1.6, 1.4)
    scene.add(key)
    const ambient = new THREE.AmbientLight(0xffffff, AMBIENT_LEVEL)
    scene.add(ambient)
    // The party lights a gesture may switch on (Gesture.lights), and how far up they are.
    const stage = new Stage(scene)
    let party = 0
    // The house's state around her: rain, sparks, Claude's beat, a dim room.
    const houseScene = new HouseScene(scene)
    const houseRim = new THREE.Color()
    const partyRim = new THREE.Color()
    // The rim is a light from behind only for a model that is NOT toon-shaded.
    // MToon multiplies a light's colour into the SHADE colour as well as the
    // lit one, whichever way the surface faces, so a cyan light "from behind"
    // tinted her whole front: skin read blue-grey in work mode and only looked
    // right while speaking because amber happens to pass for a skin tone. A
    // toon model gets its rim from the material's own fresnel term instead
    // (toonRims, filled at load), which only ever touches the silhouette.
    const rim = new THREE.DirectionalLight(WORK_RIM.clone(), RIM_BASE)
    rim.position.set(-0.8, 1.4, -1.2)
    scene.add(rim)
    const rimColor = WORK_RIM.clone()
    let rimLevel = 1
    const toonRims: THREE.Color[] = []

    // Where the avatar's eyes point — placed out at the viewer so she meets your
    // gaze, then nudged by touch below. Positioned once the model's real scale
    // is known.
    const lookTarget = new THREE.Object3D()
    scene.add(lookTarget)

    // Measured from the loaded model. Until then there's nothing to draw anyway.
    let eyeY = 1.35      // world Y of the eyes
    // The camera's own motion: where each channel is, how fast it is going,
    // and where it is headed (see the framing block in the frame loop).
    const camAt: Required<Shot> = { push: 0, x: 0, y: 0, orbit: 0, roll: 0 }
    const camVel: Required<Shot> = { push: 0, x: 0, y: 0, orbit: 0, roll: 0 }
    const camGoal: Required<Shot> = { push: 0, x: 0, y: 0, orbit: 0, roll: 0 }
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
    let closers = new Set<string>()
    /** The model has the leek prop (the full export does, the stripped one does not). */
    let hasLeek = false
    /** A leek expression was written last frame (so it is written once more, to zero). */
    let leekOut = false
    /** The props built for her hands (a phone, a handheld console). */
    let props: HeldProps | null = null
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
    // The animator moves her between stances and plays gestures over them,
    // every channel through a spring; Life adds breathing, weight and beats;
    // Gaze owns the eyes and the blinks. See motions/engine.ts.
    const animator = new Animator(STANCE_IDLE)
    const life = new Life()
    const gaze = new Gaze()
    const repertoire = new Repertoire()
    const lifeClock: LifeClock = { t: 0, dt: 0, level: 0, accent: 0, vol: 0, amount: 1 }
    /** Breathing and the sway of standing: added over whatever else she does. */
    const alive: Pose = {}
    /** How far her head and body are turned from the camera, last frame. */
    let turned = 0

    // ── LLM cue state ────────────────────────────────────────────────────────
    // Gestures queue (shallowly — a burst of cues should read as expressive,
    // not as a ten-second interpretive-dance backlog); a face cue is held for a
    // few seconds. Both arrive via window events from useVoice, timed to the
    // sentence being spoken. Gestures she picks on her own (idle flourishes,
    // talking emphasis) are `auto` and give way at once to a requested one.
    const gestureQueue: string[] = []
    /** The gesture playing is one she chose herself (and so gives way). */
    let activeAuto = false
    let cueFace: { name: string; until: number; closedUntil: number } | null = null
    /** The model asked for a face before this gesture began: the gesture's own gives way. */
    let facePinned = false
    // VRM preset-expression weights, lerped so faces fade rather than snap.
    const presetWeights = new Map<string, number>()
    const presetTarget = new Map<string, number>()
    // Idle flourishes and talking emphasis: when she last did something, and
    // when she'll next do something on her own.
    let lastBusy = 0
    let nextIdleAction = 14 + Math.random() * 10
    let nextTalkAction = 2 + Math.random() * 2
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
      // Leaving pointerX/Y at 0 is what parks her: the head eases back to
      // centre and lookTarget sits dead ahead, while the idle drift keeps her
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

      // A slow GPU is spared the outline pass, the big textures and the face
      // shapes a part never uses. Before the morph index below, which must see
      // the trimmed numbering.
      if (light) {
        const outlines = hideOutlines(loaded)
        const textures = shrinkTextures(loaded)
        const [had, kept] = trimMorphTargets(loaded)
        console.log(`[avatar] light profile: ${outlines} outline passes off, ${textures} textures shrunk, ${kept} of ${had} morph targets kept`)
      }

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
      closers = eyeClosers(loaded)
      hasLeek = !!loaded.expressionManager?.getExpression(LEEK_EXPR.r) && !!loaded.expressionManager.getExpression(LEEK_EXPR.l)
      repertoire.leek = hasLeek
      if (closers.size) console.log(`[avatar] expressions that close the eyes: ${[...closers].join(', ')}`)

      // The state-coloured rim, on the toon materials themselves (see the lights).
      loaded.scene.traverse((obj) => {
        const mesh = obj as THREE.Mesh
        if (!mesh.isMesh) return
        for (const m of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
          const toon = m as MToonMaterial
          if (!toon.isMToonMaterial || toon.isOutline) continue
          toon.parametricRimFresnelPowerFactor = TOON_RIM_POWER
          toon.parametricRimLiftFactor = TOON_RIM_LIFT
          toon.rimLightingMixFactor = 0
          toonRims.push(toon.parametricRimColorFactor)
        }
      })
      if (toonRims.length) scene.remove(rim)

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
        // Before anything is posed: the props measure her hands at rest.
        props = new HeldProps(loaded, loaded.scene)
        stage.measure(height, box.min.y)
        houseScene.measure(height, box.min.y)
        rig = new Rig(loaded, height)
        animator.body = rig.metrics
        rig.apply(STANCE_IDLE)
      }

      // Hair and skirt: give stiff, weightless spring bones some swing (see
      // HAIR_MIN_GRAVITY), then settle them into the resting stance so the
      // first frame doesn't show the twin-tails in their export shape.
      const springs = loaded.springBoneManager
      if (springs) {
        const added = addMissingSprings(loaded, height)
        if (added) console.log(`[avatar] added ${added} spring bones the model did not declare`)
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
        const weighed = weighLongHair(loaded, height)
        if (weighed) console.log(`[avatar] gave ${weighed} long-hair spring bones weight`)
        loaded.update(0)
        springs.setInitState()
        for (let i = 0; i < 60; i++) loaded.update(1 / 30)
      }

      vrm = loaded
      // The dev lab reads bone positions and re-renders other camera angles
      // through this. Never set in a production build.
      if (import.meta.env.DEV) (window as unknown as Record<string, unknown>)['__avatarDebug'] = { vrm: loaded, renderer, scene, camera }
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

    // Idle wink — a small flourish so she has some life between replies.
    let nextWinkAt = 20 + Math.random() * 20
    let winkUntil = -1
    /** A one-eye lid was written last frame (so it is written once more, to zero). */
    let winking = false

    const startGesture = (name: string, auto: boolean) => {
      let def = gestureNamed(name)
      // A gesture built round the leek, on a model with no leek: wave instead.
      if (def?.leek && !hasLeek) { name = 'wave'; def = gestureNamed(name) }
      if (!def) return
      animator.play(name, def)
      activeAuto = auto
      // A gesture's face, unless the model already asked for one. It comes on
      // with the anticipation, so it leads the body, and goes as she retracts.
      // (A face the gesture times itself is asked for frame by frame, below.)
      facePinned = !!cueFace && time < cueFace.until && !auto
      if (typeof def.face === 'string' && !facePinned) {
        const until = time + gestureDuration(def) - def.retract * 0.6
        cueFace = { name: def.face, until, closedUntil: def.faceMayCloseEyes ? until : 0 }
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
        else if (gestureNamed(cue.name)) {
          // A requested gesture cuts in over anything she was doing on her own.
          if (!animator.active || activeAuto) startGesture(cue.name, false)
          else if (gestureQueue.length < 2) gestureQueue.push(cue.name)
        }
      } else if (PRESET_FOR[cue.name] || ARTIST_FOR[cue.name]) {
        // A smirk is half-lidded by design (Smile2 lowers the lids, so it
        // measures as an eye closer): it keeps its lids for the whole hold.
        const until = time + (cue.name === 'wink' ? WINK_HOLD_S : FACE_HOLD_S)
        cueFace = { name: cue.name, until, closedUntil: cue.name === 'smug' ? until : time + CLOSED_FACE_S }
        facePinned = true
      }
    })

    // FPS sampling.
    let frames = 0
    // Where a frame's script time goes, for the kiosk's log line: its console
    // cannot be read. Milliseconds summed over the current second.
    const cost = { script: 0, pose: 0, hair: 0, draw: 0 }
    const costAt = [0, 0, 0]
    let fpsWindowStart = performance.now()

    // Light only: the search for a buffer size this GPU can draw at the cap.
    let slowWindows = 0      // seconds in a row under the line
    let settleWindows = 8    // seconds to ignore after a load or a step
    let fpsBeforeStep = 0    // the rate the last step has to beat; 0 = no step on trial
    const setLightStep = (step: number, done: boolean, why: string) => {
      lightScale.step = step
      lightScale.done = done
      renderer.setPixelRatio(basePixelRatio * LIGHT_SCALE_STEPS[step])
      renderer.setSize(mount.clientWidth, mount.clientHeight)
      try { localStorage.setItem(LIGHT_SCALE_KEY, JSON.stringify({ step, done })) } catch { /* quota */ }
      clientLog('info', `avatar: drawing at ${Math.round(LIGHT_SCALE_STEPS[step] * 100)}% size, ${why}`)
    }
    const tuneLightScale = (fps: number) => {
      if (lightScale.done || document.visibilityState !== 'visible') { slowWindows = 0; return }
      if (settleWindows > 0) { settleWindows--; return }
      if (fpsBeforeStep > 0) {
        // A step is on trial: keep it only if it bought frames.
        if (fps - fpsBeforeStep < LIGHT_SCALE_GAIN) {
          setLightStep(lightScale.step - 1, true, `a smaller size did not help (${fpsBeforeStep} to ${fps} fps)`)
          return
        }
        fpsBeforeStep = 0
      }
      slowWindows = fps < LIGHT_SCALE_BELOW_FPS ? slowWindows + 1 : 0
      if (slowWindows < 4) return
      slowWindows = 0
      if (lightScale.step >= LIGHT_SCALE_STEPS.length - 1) { setLightStep(lightScale.step, true, `still ${fps} fps at the smallest size`); return }
      fpsBeforeStep = fps
      settleWindows = 4
      setLightStep(lightScale.step + 1, false, `${fps} fps was under ${LIGHT_SCALE_BELOW_FPS}`)
    }

    // Light only, once per device: when the rate stays under the line with the
    // script taking a few ms of the frame, the kiosk times the same scene with
    // one thing taken away at a time and logs the rates. Its console cannot be
    // read and nothing can be attached to its GPU, so this is the only way to
    // learn whether the mesh, the frosted cards over the canvas or the frame
    // pacing is the slow side. About a minute, then everything is put back.
    type ProbeStep = { name: string; on: () => void; off: () => void }
    const probe = { steps: [] as ProbeStep[], at: -1, window: 0, sum: 0, results: [] as string[], uncapped: false, skipDraw: false, armed: 0 }
    let probeStyle: HTMLStyleElement | null = null
    const probeUndo: Array<() => void> = []
    const probeDone = () => { try { return localStorage.getItem(PROBE_KEY) === PROBE_VERSION } catch { return true } }
    const buildProbe = (): ProbeStep[] => {
      const noop = () => {}
      const blurOff = () => {
        probeStyle = document.createElement('style')
        probeStyle.textContent = '*{backdrop-filter:none!important;-webkit-backdrop-filter:none!important}'
        document.head.appendChild(probeStyle)
      }
      const blurOn = () => { probeStyle?.remove(); probeStyle = null }
      const model = vrm?.scene
      const meshes: THREE.Mesh[] = []
      model?.traverse((o) => { const m = o as THREE.Mesh; if (m.isMesh && m.visible) meshes.push(m) })
      const morphed = meshes.filter(m => Object.keys(m.geometry.morphAttributes).length > 0)
      const kept = new Map<THREE.Mesh, THREE.BufferGeometry['morphAttributes']>()
      const steps: ProbeStep[] = [
        { name: 'as now', on: noop, off: noop },
        { name: 'no 30 fps cap', on: () => { probe.uncapped = true }, off: noop },
        { name: 'no frosted glass', on: blurOff, off: blurOn },
        { name: 'no face shapes', on: () => { for (const m of morphed) { kept.set(m, m.geometry.morphAttributes); m.geometry.morphAttributes = {} } },
          off: () => { for (const [m, a] of kept) m.geometry.morphAttributes = a; kept.clear() } },
        { name: 'model hidden', on: () => { if (model) model.visible = false }, off: () => { if (model) model.visible = true } },
        { name: 'model hidden, no frosted glass', on: () => { if (model) model.visible = false; blurOff() }, off: () => { if (model) model.visible = true; blurOn() } },
        { name: 'canvas hidden, nothing drawn', on: () => { probe.skipDraw = true; renderer.domElement.style.visibility = 'hidden' },
          off: () => { probe.skipDraw = false; renderer.domElement.style.visibility = '' } },
      ]
      meshes.slice(0, 10).forEach((m, i) => {
        const verts = m.geometry.getAttribute('position')?.count ?? 0
        // The material says which part it is; this model's meshes are all "Body_N".
        const mat = (Array.isArray(m.material) ? m.material[0] : m.material)?.name
        const label = `${(mat || m.name || `part ${i + 1}`).slice(0, 20)} (${Math.round(verts / 1000)}k)`
        steps.push({ name: `without ${label}`, on: () => { m.visible = false }, off: () => { m.visible = true } })
      })
      return steps
    }
    const endProbe = () => {
      if (probe.at >= 0 && probe.at < probe.steps.length) probe.steps[probe.at].off()
      probe.at = -1
      probe.uncapped = false
      probe.skipDraw = false
    }
    probeUndo.push(() => { endProbe(); probeStyle?.remove() })
    /** Once a second, with that second's rate. */
    const stepProbe = (fps: number) => {
      if (probe.at < 0) {
        // Arm only once the size search has ended and the rate has stayed low.
        if (!light || !vrm || !lightScale.done || probeDone() || document.visibilityState !== 'visible') { probe.armed = 0; return }
        probe.armed = fps < LIGHT_SCALE_BELOW_FPS ? probe.armed + 1 : 0
        if (probe.armed < PROBE_AFTER_S) return
        try { localStorage.setItem(PROBE_KEY, PROBE_VERSION) } catch { /* quota */ }
        probe.steps = buildProbe()
        probe.results = []
        probe.at = 0
        probe.window = probe.sum = 0
        probe.steps[0].on()
        clientLog('info', `avatar test: timing ${probe.steps.length} variants, about ${probe.steps.length * PROBE_STEP_S} s`)
        return
      }
      // The first second of a step is the change settling.
      if (probe.window++ > 0) probe.sum += fps
      if (probe.window < PROBE_STEP_S) return
      const step = probe.steps[probe.at]
      probe.results.push(`${step.name} ${Math.round(probe.sum / (PROBE_STEP_S - 1))}`)
      step.off()
      probe.window = probe.sum = 0
      probe.at++
      if (probe.at < probe.steps.length) { probe.steps[probe.at].on(); return }
      endProbe()
      // Two lines: the server cuts a long one.
      const half = Math.ceil(probe.results.length / 2)
      clientLog('info', `avatar test 1/2 (fps, no cap after the first): ${probe.results.slice(0, half).join('; ')}`)
      clientLog('info', `avatar test 2/2: ${probe.results.slice(half).join('; ')}`)
    }

    let lastFrameAt = -Infinity
    const animate = () => {
      if (loadFailed) return
      frameId = requestAnimationFrame(animate)
      if (light && !probe.uncapped) {
        // Skip the display's in-between frames. The margin keeps a 60 Hz
        // screen on every second frame instead of sometimes every third.
        const at = performance.now() / 1000
        if (at - lastFrameAt < LIGHT_FRAME_S - 0.004) return
        lastFrameAt = at
      }
      const delta = clock.getDelta()
      time += delta
      costAt[0] = costAt[1] = costAt[2] = performance.now()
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
        const mouth = getMouthShape(level, delta)
        levelSlow += (level - levelSlow) * k(2.5)
        const accent = Math.max(0, level - levelSlow - 0.05)

        // ── Body ─────────────────────────────────────────────────────────────
        // Life picks the stance (it has several per state, and starts the body
        // a moment after the eyes and head when the state changes).
        const lifeMode: GazeMode = speaking ? 'talk' : listening ? 'listen' : isRest ? 'rest' : 'idle'
        animator.setStance(life.pose(lifeMode, time), life.moveSeconds)
        const base = animator.begin(delta)

        // Gestures: the queue, then (if nothing was asked for in a while)
        // something she does on her own. A queued one starts as the one before
        // it lets go, so she goes from pose to pose without standing down between.
        if (gestureQueue.length && (!animator.active || animator.retracting)) startGesture(gestureQueue.shift()!, false)
        if (!animator.active && !activeMotion) {
          if (speaking) {
            // A talking gesture, then a stretch of plain talk (beats only)
            // before the next: a stroke every few seconds, not all the time.
            if (time > nextTalkAction) {
              const name = repertoire.talk()
              startGesture(name, true)
              nextTalkAction = time + gestureDuration(gestureNamed(name)!) + 0.4 + Math.random() * 1.8
            }
          } else if (!listening && time - lastBusy > nextIdleAction) {
            startGesture(repertoire.idle(isRest), true)
            // Rest mode does less.
            nextIdleAction = isRest ? 22 + Math.random() * 26 : 12 + Math.random() * 16
          }
        }
        // She settles into a reply before she gestures.
        if (!speaking) nextTalkAction = time + 0.5 + Math.random() * 0.9
        // One of the long acts she began on her own gives way the moment she
        // is spoken to or has something to say: nobody answers mid-dance.
        if ((listening || speaking) && activeAuto && animator.active && isAct(animator.active.name) && !animator.retracting) startGesture(ACT_SETTLE, true)
        const act = animator.active

        // Life under it all, turned down while a gesture has the stage.
        lifeClock.t = time; lifeClock.dt = delta
        lifeClock.level = level; lifeClock.accent = accent; lifeClock.vol = vol
        lifeClock.amount = 1 - 0.6 * (act?.clock.w ?? 0)
        life.update(lifeClock, base, alive)

        // What the gesture wants of her face just now: lids (one number, or a
        // pair for a wink), a face it times itself, a mouth shape.
        const lidsWant = act?.def.eyes?.(act.clock) ?? 0
        const lidL = typeof lidsWant === 'number' ? lidsWant : lidsWant[0]
        const lidR = typeof lidsWant === 'number' ? lidsWant : lidsWant[1]
        if (act && typeof act.def.face === 'function' && !facePinned) {
          const name = act.def.face(act.clock)
          // Renewed each frame it is asked for, so it fades when it stops.
          if (name) cueFace = { name, until: time + 0.12, closedUntil: act.def.faceMayCloseEyes ? time + 0.12 : 0 }
        }
        const ownMouth = speaking ? null : act?.def.mouth?.(act.clock) ?? null

        // Eyes first: the gaze is decided before the head it leads.
        if (life.takeBlink()) gaze.blink()
        gaze.update(delta, lifeMode, act?.def.gaze?.(act.clock) ?? null, Math.max(Math.min(lidL, lidR), life.lids), turned, animator.stroking)

        // The head follows the touch point and her own glances. These are
        // goals for the head's spring, spread over neck and head so the turn
        // starts low like a real one.
        const headYaw = pointerX * 0.35 + gaze.headYaw, headPitch = -pointerY * 0.2 + gaze.headPitch
        base['nkY'] = (base['nkY'] ?? 0) + headYaw * 0.4
        base['hdY'] = (base['hdY'] ?? 0) + headYaw * 0.6
        base['nkP'] = (base['nkP'] ?? 0) + headPitch * 0.35
        base['hdP'] = (base['hdP'] ?? 0) + headPitch * 0.65

        const pose = animator.finish(delta, level, accent, alive)
        turned = (pose['hpY'] ?? 0) + (pose['rootYaw'] ?? 0) + (pose['spY'] ?? 0) + (pose['chY'] ?? 0) + (pose['nkY'] ?? 0) + (pose['hdY'] ?? 0)

        // Whole-body moves (hops), scaled by her real height.
        vrm.scene.position.y = baseSceneY + (pose['rootH'] ?? 0) * modelHeight
        vrm.scene.rotation.y = baseSceneYaw + (pose['rootYaw'] ?? 0)

        if (rig) rig.apply(pose)

        // An authored clip blends over the procedural pose (see motionWeight).
        if (mixer && activeMotion && rig) {
          // In: eased up from the live pose. Out: a fixed ramp over the clip's
          // last CLIP_FADE_OUT_S, so the hand-back is complete on its last
          // frame (an exponential fade was only ~91% done there and finished
          // on a frozen pose).
          motionWeight += (1 - motionWeight) * k(6)
          rig.snapshot(snapQ, snapHips)
          mixer.update(delta)
          const left = activeMotion.isRunning() ? activeMotion.getClip().duration - activeMotion.time : 0
          const u = Math.max(0, Math.min(1, left / CLIP_FADE_OUT_S))
          rig.blendFrom(snapQ, snapHips, motionWeight * u * u * (3 - 2 * u))
          if (left <= 0) { activeMotion.stop(); activeMotion = null }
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
          // A gesture's own mouth (a yawn, a hum) only when she is not talking.
          for (const v of VOWELS) expr.setValue(v, Math.max(mouth[v] * vis, ownMouth?.[0] === v ? ownMouth[1] : 0))

          // A cue's preset: the best one the model has that leaves her eyes
          // open, unless this cue may still close them (CLOSED_FACE_S).
          let cuePreset: [name: string, weight: number] | undefined
          if (face && !artistFace) {
            const have = PRESET_FOR[face]?.filter(([name]) => expr.getExpression(name)) ?? []
            const open = have.find(([name]) => !closers.has(name))
            cuePreset = time < cueFace!.closedUntil ? have[0] : open ?? (have[0] && [have[0][0], have[0][1] * 0.3])
          }

          // A little life in the face for each state: attentive while listening,
          // pleased while speaking, neutral at rest, unless a face was chosen,
          // which wins while it is held.
          // Weights ease so faces fade, not snap.
          presetTarget.clear()
          // On this model 'relaxed' is the closed-eye smile; a little of it
          // only narrows the eyes into a smile, which is the pleasant resting
          // face she otherwise lacks. It warms while she listens and flexes
          // with each stressed syllable while she talks. 'smile' (the mouth)
          // only when the mouth is not busy with words.
          const soft = speaking ? 0.13 + 0.17 * life.emphasis : listening ? 0.24 + vol * 0.08 : isRest ? 0.15 : 0.08
          presetTarget.set('relaxed', face ? 0 : soft)
          presetTarget.set('smile', !face && !speaking ? (listening ? 0.12 : 0.05) : 0)

          if (!speaking && !listening && !isRest && !face && !animator.active && time > nextWinkAt) {
            winkUntil  = time + 0.5
            nextWinkAt = time + 45 + Math.random() * 60
          }
          if (winkUntil > time) presetTarget.set('blinkLeft', 1)

          if (cuePreset) {
            presetTarget.set(cuePreset[0], Math.max(presetTarget.get(cuePreset[0]) ?? 0, cuePreset[1]))
          }
          // Anything held from an earlier cue but absent from this frame's
          // targets decays back to zero — a sad face must not outlive its hold.
          for (const name of presetWeights.keys()) {
            if (!presetTarget.has(name)) presetTarget.set(name, 0)
          }
          const kf = k(9)
          let shut = 0
          for (const [name, tgt] of presetTarget) {
            const cur  = presetWeights.get(name) ?? 0
            const next = Math.abs(tgt - cur) < 0.001 ? tgt : cur + (tgt - cur) * kf
            if (next === 0 && cur === 0) { presetWeights.delete(name); continue }
            presetWeights.set(name, next)
            if (expr.getExpression(name)) expr.setValue(name, next)
            if (closers.has(name)) shut = Math.max(shut, next)
          }
          // Blinks and deliberate eye-closing come from the gaze controller. A
          // face that already has the lids down takes the blink's place.
          // A wink is the one-eye presets over whatever both lids are doing.
          const both = gaze.lid * (1 - Math.min(1, shut + (presetWeights.get('blinkLeft') ?? 0)))
          expr.setValue('blink', both)
          const winkL = Math.max(presetWeights.get('blinkLeft') ?? 0, lidL - both), winkR = lidR - both
          if (winkL > 0 || winkR > 0 || winking) { expr.setValue('blinkLeft', Math.max(0, winkL)); if (expr.getExpression('blinkRight')) expr.setValue('blinkRight', Math.max(0, winkR)) }
          winking = winkL > 0 || winkR > 0

          // The leek, in whichever hand the gesture holds it.
          const leek = hasLeek && act?.def.leek ? Math.max(0, Math.min(1, act.def.leek(act.clock))) : 0
          if (leek > 0 || leekOut) {
            const hand = act?.def.leekHand ?? 'r'
            expr.setValue(LEEK_EXPR[hand], leek)
            expr.setValue(LEEK_EXPR[hand === 'r' ? 'l' : 'r'], 0)
          }
          leekOut = leek > 0
        }

        // ── Eyes ─────────────────────────────────────────────────────────────
        // The look-at target sits out in front of the camera, scaled to the
        // model so tracking behaves the same at any authoring scale: the touch
        // point, plus where the gaze controller points (set at once, since an
        // eye movement is a jump). With her back to the camera there is no
        // viewer to look at, so the eyes rest straight ahead of her.
        if (Math.cos(turned) > 0.3) {
          lookTarget.position.set(
            (pointerX * 0.3 + Math.tan(gaze.yaw)) * baseDist,
            eyeY + (pointerY * 0.15 + Math.tan(gaze.pitch)) * baseDist,
            baseDist,
          )
        } else lookTarget.position.set(Math.sin(turned) * baseDist, eyeY, Math.cos(turned) * baseDist)

        // Drives expressions, look-at, and spring bones (hair/clothing physics).
        // The step is clamped so a long frame can't fling the hair.
        // The physics is substepped (see PHYSICS_DT). The first step is the
        // whole vrm.update, which also poses the raw skeleton the springs
        // hang from; the rest are spring steps alone, and the materials are
        // given the time those took.
        costAt[1] = performance.now()
        const physMax = light ? LIGHT_PHYSICS_MAX_STEPS : PHYSICS_MAX_STEPS
        const physT = Math.min(delta, physMax / 30)
        const physN = Math.min(physMax, Math.max(1, Math.ceil(physT / PHYSICS_DT - 0.01)))
        const physH = physT / physN
        vrm.update(physH)
        for (let i = 1; i < physN; i++) vrm.springBoneManager?.update(physH)
        if (physN > 1) for (const m of vrm.materials ?? []) (m as { update?: (dt: number) => void }).update?.(physT - physH)
        costAt[2] = performance.now()

        // What she is holding, placed on the skeleton as it now stands.
        {
          const held = animator.active?.def.prop
          props?.update(held?.name ?? null, held?.hand ?? 'r', held ? Math.max(0, Math.min(1, held.show(animator.active!.clock))) : 0, time, delta)
        }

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
      //
      // On top of that the camera has a little life of its own: each state has
      // a framing (closer while she listens, back at rest), a gesture may ask
      // for a shot (Gesture.camera), and it breathes very slightly so the frame
      // is never dead. Each channel eases on a critically damped spring, so a
      // move starts and stops softly and a cut-in keeps the camera's speed.
      const want = cameraMovesRef.current ? animator.active?.def.camera?.(animator.active.clock) ?? null : null
      const statePush = !cameraMovesRef.current ? 0 : listening ? 0.05 : speaking ? 0.025 : isRest ? -0.04 : 0
      const drift = cameraMovesRef.current ? 1 : 0
      camGoal.push  = want ? want.push ?? 0 : statePush
      camGoal.x     = (want?.x ?? 0) + Math.sin(time * 0.11 + 1.3) * 0.004 * drift
      camGoal.y     = (want?.y ?? 0) + Math.sin(time * 0.17) * 0.003 * drift
      camGoal.orbit = (want?.orbit ?? 0) + Math.sin(time * 0.07 + 0.6) * 0.012 * drift
      camGoal.roll  = want?.roll ?? 0
      {
        // Exact critically damped step: stable at any frame time.
        const w = want ? CAMERA_SPRING_SHOT : CAMERA_SPRING_HOME, e = Math.exp(-w * delta)
        for (const ch of CAMERA_CHANNELS) {
          const d0 = camAt[ch] - camGoal[ch], v0 = camVel[ch]
          const c2 = v0 + w * d0
          camAt[ch]  = camGoal[ch] + (d0 + c2 * delta) * e
          camVel[ch] = (v0 - c2 * w * delta) * e
        }
      }
      const dist      = (baseDist / zoomRef.current) * (1 - camAt.push)
      const visibleH  = 2 * dist * Math.tan((camera.fov * Math.PI) / 360)
      const shift     = (offsetYRef.current + camAt.y) * visibleH
      const yaw       = viewYawRef.current + camAt.orbit   // 0 on the dashboard: sin 0, cos 1
      const slide     = camAt.x * visibleH
      camera.position.set(Math.sin(yaw) * dist + Math.cos(yaw) * slide, centreY + shift, Math.cos(yaw) * dist - Math.sin(yaw) * slide)
      camera.lookAt(Math.cos(yaw) * slide, centreY + shift, -Math.sin(yaw) * slide)
      if (camAt.roll) camera.rotateZ(camAt.roll)

      // The rim carries the same state colours as the sphere, and pulses with
      // the mic level so a quiet room looks quiet.
      rimColor.lerp(listening ? LISTEN_RIM : speaking ? SPEAK_RIM : (isRest ? REST_RIM : WORK_RIM), k(3))
      rimLevel += ((listening ? 1 + vol * 1.25 : 1) - rimLevel) * k(6)
      // The party lights: the room's own light comes down, the stage's goes
      // up, and her rim takes the colour of the beams.
      const partyWant = Math.max(0, Math.min(1, animator.active?.def.lights?.(animator.active.clock) ?? 0))
      party += (partyWant - party) * k(partyWant > party ? 14 : 4)
      if (party < 0.003 && partyWant === 0) party = 0
      stage.update(party, time)
      const hs = houseRef.current
      const look = hs ? houseScene.update(hs, delta, listening || speaking) : null
      const dim = look ? 1 - 0.35 * look.dim : 1
      key.intensity = KEY_LEVEL * (1 - 0.5 * party) * dim
      ambient.intensity = AMBIENT_LEVEL * (1 - 0.35 * party) * dim
      let rimNow = party > 0 ? partyRim.setHSL(stage.hue, 0.9, 0.6).lerp(rimColor, 1 - party) : rimColor
      if (look && look.claudeRim > 0.005 && party < 0.5) rimNow = houseRim.copy(rimNow).lerp(CLAUDE_RIM, look.claudeRim)
      const rimUp = rimLevel * (1 + 1.6 * party) * (look ? 1 + 0.8 * look.claudeRim : 1) * dim
      if (toonRims.length) for (const c of toonRims) c.copy(rimNow).multiplyScalar(rimUp * TOON_RIM_LEVEL)
      else { rim.color.copy(rimNow); rim.intensity = RIM_BASE * rimUp }

      const drawAt = performance.now()
      if (!probe.skipDraw) renderer.render(scene, camera)

      frames++
      const now = performance.now()
      cost.pose += costAt[1] - costAt[0]
      cost.hair += costAt[2] - costAt[1]
      cost.draw += now - drawAt
      cost.script += now - costAt[0]
      if (now - fpsWindowStart >= 1000) {
        const fps = Math.round((frames * 1000) / (now - fpsWindowStart))
        const per = (ms: number) => Math.round((ms / Math.max(1, frames)) * 10) / 10
        // Not during the self-test: its rates are not hers.
        if (probe.at < 0) onFpsRef.current?.(fps, { script: per(cost.script), pose: per(cost.pose), hair: per(cost.hair), draw: per(cost.draw) })
        cost.script = cost.pose = cost.hair = cost.draw = 0
        if (light) { if (probe.at < 0) tuneLightScale(fps); stepProbe(fps) }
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
      for (const undo of probeUndo) undo()
      if (import.meta.env.DEV) delete (window as unknown as Record<string, unknown>)['__avatarDebug']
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
      props?.dispose()
      stage.dispose()
      houseScene.dispose()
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
