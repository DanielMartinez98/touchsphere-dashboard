// Voice side of doorbell.ts: "show me the door", "who rang?".

import { doorbellConfigured, showDoor, lastRingSummary } from '../doorbell'

export const DOORBELL_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'door_camera',
      description:
        'The front-door doorbell camera. action "show" puts its live picture full screen ("show me the door", "who is at the door?", "let me see outside"); ' +
        '"last_ring" says when the doorbell last rang ("did anyone ring?", "when did someone last come to the door?"). ' +
        'When someone rings you are told automatically; this is for when they ask.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['show', 'last_ring'] },
          name:   { type: 'string', description: 'Which doorbell, if there is more than one (optional).' },
        },
        required: ['action'],
      },
    },
  },
] as const

export function doorbellToolsNow() { return doorbellConfigured() ? DOORBELL_TOOLS : [] }

export function runDoorbellTool(name: string, args: Record<string, unknown>): string | null {
  if (name !== 'door_camera') return null
  if (!doorbellConfigured()) return 'No doorbell is connected to the dashboard.'
  if (args['action'] === 'last_ring') return lastRingSummary()
  const r = showDoor(typeof args['name'] === 'string' ? args['name'] : undefined)
  return r ? `The ${r.name} camera is now on the screen. Say so in a few words.` : lastRingSummary()
}
