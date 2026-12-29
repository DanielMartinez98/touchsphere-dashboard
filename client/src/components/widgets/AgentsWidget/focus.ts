// What the Now tab's three tiles filter by: what a row asks of the person.
//
// One word per row, worked out the same way for a session on a computer and
// for a project thread (or a cloud session) in Claude's cloud, so the tiles'
// numbers are the rows the filter leaves on screen, not a second count that
// can disagree with them.

import {
  boardSessions, threadSession,
  type AgentSession, type AgentsView, type ProjectThread,
} from '../../../hooks/useAgents'

/** `you`: wants an answer or failed. `turn`: finished, ready for a look. `working`: at it now. */
export type Focus = 'you' | 'turn' | 'working' | 'rest'
export type FocusFilter = 'all' | Exclude<Focus, 'rest'>

export function sessionFocus(s: AgentSession): Focus {
  if (s.state === 'waiting' || s.state === 'error') return 'you'
  if (s.quiet || !s.known) return 'rest'
  if (s.state === 'working' || s.state === 'background') return 'working'
  if (s.state === 'idle') return 'turn'
  return 'rest'
}

/** A thread whose own session reports is what that session is doing. */
export function threadFocus(t: ProjectThread, s?: AgentSession): Focus {
  if (s) return sessionFocus(s)
  if (t.state === 'blocked' || t.state === 'failed') return 'you'
  if (t.state === 'review_ready' || t.state === 'idle') return 'turn'
  if (t.state === 'working') return 'working'
  return 'rest'
}

export const passes = (f: Focus, filter: FocusFilter) => filter === 'all' || f === filter

/** How many rows each tile would leave on screen. `hide` is the sessions drawn as a thread's row. */
export function focusCounts(view: AgentsView | null, threads: ProjectThread[], hide: Set<string>): Record<Exclude<Focus, 'rest'>, number> {
  const n = { you: 0, turn: 0, working: 0, rest: 0 }
  const sessions = boardSessions(view)
  for (const s of sessions) if (!hide.has(s.key)) n[sessionFocus(s)]++
  for (const t of threads) n[threadFocus(t, threadSession(t, sessions))]++
  return { you: n.you, turn: n.turn, working: n.working }
}
