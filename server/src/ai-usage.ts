// Which language model does which job, and which one last actually answered.
//
// Daniel asked for this after a picture's prompt came back "improved by
// gemma4" when he expected the new Qwen4: the answer was right (the prompt
// improver deliberately stays on gemma4:26b, since Qwen4 only tied it in the
// test), but nothing on screen said so, and nothing would have said so either
// if Qwen4 had been down and gemma4 had stepped in as its backup. So every
// model call notes here what it wanted and what answered, and
// GET /api/system/ai-models shows the table: each purpose with its main model,
// its backup, and the last time it ran, with whether the backup was used.
//
// Kept in memory only: it is a window onto what the box is doing now, and
// "not used since the server started" is an honest answer after a restart.

export type AiPurpose = 'chat' | 'improver' | 'prepare' | 'vision' | 'animate' | 'planner' | 'edit' | 'guide' | 'writeup' | 'summary'

export interface AiUse {
  at:      number
  /** The model that answered (or, when nothing answered, the last one asked). */
  model:   string
  /** True when the main model failed and its backup answered instead. */
  backup:  boolean
  /** The main model that was wanted, when the backup answered. */
  wanted?: string
  /** Why the main model was not used, when the backup answered. */
  why?:    string
  /** False when no model answered at all. */
  ok:      boolean
  /** Where it ran, as the box name or host. */
  where?:  string
}

const last = new Map<AiPurpose, AiUse>()

export function noteUse(purpose: AiPurpose, use: Omit<AiUse, 'at'>): void {
  last.set(purpose, { ...use, at: Date.now() })
}

export function lastUse(purpose: AiPurpose): AiUse | undefined {
  return last.get(purpose)
}

/** Where a URL runs, in the words the AI box tab uses: the box's name, else its host. */
export function placeOf(url: string, boxName: (raw: string) => string | null): string {
  if (!url) return ''
  try { return boxName(url) ?? new URL(url).hostname } catch { return url }
}
