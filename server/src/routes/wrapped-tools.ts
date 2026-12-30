// show_wrapped — "show me my year", "what did I do this year", "my 2026 Wrapped".
import { getWrapped, wrappedForSpeech, wrappedYear } from '../wrapped'
import type { BrowseToolResult } from './browse'

export const WRAPPED_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'show_wrapped',
      description:
        'Put the year in review ("Wrapped") on screen: what was watched on Plex, game guide steps, pictures drawn, ' +
        'how the apps did, the weather, the calendar. Use for "show me my year", "my Wrapped", "year in review", ' +
        '"what did I do this year". It plays as slides that you narrate, so after calling it say ONE short line ' +
        'to start it (for example "Here is your year!") and nothing else.',
      parameters: {
        type: 'object',
        properties: { year: { type: 'number', description: 'Only when a different year is named.' } },
      },
    },
  },
] as const

export async function runWrappedTool(name: string, args: Record<string, unknown>): Promise<BrowseToolResult | null> {
  if (name !== 'show_wrapped') return null
  const asked = Number(args['year'])
  const year = Number.isInteger(asked) && asked >= 2020 && asked <= new Date().getFullYear() ? asked : wrappedYear()
  try {
    const w = await getWrapped(year)
    return { text: `The ${year} Wrapped is on screen. For you only, not to read out: ${wrappedForSpeech(w)}`, display: { kind: 'wrapped', year } }
  } catch (err) {
    return { text: `Could not put the year together: ${err instanceof Error ? err.message : String(err)}`, display: null }
  }
}
