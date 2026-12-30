import { mirrored, type Gesture } from './engine'
import { CUE_GESTURES } from './gestures'
import { FLOURISHES } from './flourishes'
import { ACTS } from './acts'

// The motion library, in four files so each can be worked on alone:
// engine.ts (how anything moves), stances.ts (standing, and the life under
// it), gestures.ts (what the assistant asks for), flourishes.ts (what she does
// unasked), acts.ts (the longer pieces: a call, a game, a dance, the camera).

/** Every gesture by name. A cue gesture wins over a flourish of the same name. */
export const GESTURES: Record<string, Gesture> = { ...FLOURISHES, ...ACTS, ...CUE_GESTURES }

/** A gesture by name. Any gesture's name with an L on the end is the same
 *  gesture on the other hand, mirrored when it is first asked for. */
export function gestureNamed(name: string): Gesture | undefined {
  const own = GESTURES[name]
  if (own) return own
  const base = name.endsWith('L') ? GESTURES[name.slice(0, -1)] : undefined
  return base && mirrored(base)
}

export { Animator, gestureDuration, pick, type Gesture, type Pose, type Shot } from './engine'
export { Gaze, type GazeMode } from './gaze'
export { Life, STANCE_IDLE, STANCE_LISTEN, STANCE_REST, STANCE_SPEAK, type LifeClock, type LifeMode } from './stances'
export { IDLE_ACTIONS, REST_ACTIONS, TALK_ACTIONS, Repertoire } from './flourishes'
export { ACT_SETTLE, isAct } from './acts'
