// check_ins — the voice side of nudges.ts: "not now", "be quiet for an hour",
// "stop checking in", "you can check in more", "are check-ins on?".

import { readNudgeSettings, snoozeNudges, writeNudgeSettings, nudgesView } from '../nudges'

export const NUDGE_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'check_ins',
      description:
        'Control your own check-ins (the times you speak first: welcome back, meeting heads-ups, break suggestions). ' +
        'Use for "not now" / "be quiet for an hour" / "don\'t interrupt me today" (snooze with minutes), ' +
        '"stop checking in" (off), "only tell me important things" (important), "check in more" / "give me suggestions" (helpful), ' +
        '"turn check-ins back on" (important), and "are check-ins on?" (status).',
      parameters: {
        type: 'object',
        properties: {
          action:  { type: 'string', enum: ['snooze', 'off', 'important', 'helpful', 'resume', 'status'] },
          minutes: { type: 'number', description: 'For snooze: how long. "not now" = 60, "for today" = until quiet hours, about 600.' },
        },
        required: ['action'],
      },
    },
  },
] as const

export function runNudgeTool(name: string, args: Record<string, unknown>): string | null {
  if (name !== 'check_ins') return null
  const action = typeof args['action'] === 'string' ? args['action'] : 'status'
  switch (action) {
    case 'snooze': {
      const m = Number(args['minutes'])
      const s = snoozeNudges(Number.isFinite(m) && m > 0 ? m : 60)
      return `Check-ins snoozed until ${new Date(s.snoozeUntil!).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}. Say so briefly.`
    }
    case 'resume': writeNudgeSettings({ snoozeUntil: null }); return 'Snooze lifted; check-ins are back on.'
    case 'off':       writeNudgeSettings({ level: 'off', snoozeUntil: null }); return 'Check-ins are off. You will only speak when spoken to. Tell them they can turn them back on by asking or in Settings.'
    case 'important': writeNudgeSettings({ level: 'important', snoozeUntil: null }); return 'Check-ins set to important only: welcome-back summaries, meeting heads-ups and Claude sessions waiting.'
    case 'helpful':   writeNudgeSettings({ level: 'helpful', snoozeUntil: null }); return 'Check-ins set to helpful: also break suggestions, rain warnings and a "need anything?" when there is nothing to report.'
    default: {
      const v = nudgesView(), s = readNudgeSettings()
      return `Check-ins: ${s.level}${s.snoozeUntil ? `, snoozed until ${s.snoozeUntil}` : ''}; quiet hours ${s.quietFrom}-${s.quietTo}. Right now: ${v.status.why}`
    }
  }
}
