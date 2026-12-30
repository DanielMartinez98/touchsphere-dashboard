// server_checkup — the voice side of checkup.ts: "how are the servers?",
// "anything wrong this morning?".

import { checkupView, runCheckup, type CheckupReport } from '../checkup'

export const CHECKUP_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'server_checkup',
      description:
        'The morning server check-up: disk space on the server, stuck downloads, failed imports, missing episodes and the AI PCs. ' +
        'Use for "how are the servers", "anything wrong with the server", "is the disk full", "what needs fixing this morning". ' +
        'fresh: true looks again now (takes a few seconds); otherwise the latest report is read. Fixes are tapped on the card, not done by voice.',
      parameters: {
        type: 'object',
        properties: { fresh: { type: 'boolean' } },
      },
    },
  },
] as const

function speak(r: CheckupReport): string {
  const ago = Math.round((Date.now() - Date.parse(r.at)) / 60_000)
  const lines = [`Check-up from ${ago < 2 ? 'just now' : `${ago} minutes ago`}: ${r.headline}.`]
  for (const s of r.sections) {
    const bad = s.items.filter(i => i.level === 'error' || i.level === 'warn')
    lines.push(`${s.label}: ${s.summary}.${bad.length ? ' ' + bad.slice(0, 3).map(i => i.title).join('; ') + '.' : ''}`)
  }
  lines.push('Summarise in two or three sentences, worst first. The card in Settings → Check-up has a one-tap fix for each.')
  return lines.join('\n')
}

export async function runCheckupTool(name: string, args: Record<string, unknown>): Promise<string | null> {
  if (name !== 'server_checkup') return null
  const v = checkupView()
  if (args['fresh'] === true || !v.report) return speak(await runCheckup('manual'))
  return speak(v.report)
}
