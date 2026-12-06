// The voice assistant's way to Claude: send a prompt to Claude Code on one of
// the user's computers (ask_claude), and read back what came of the ones sent
// (claude_answers). The same jobs as the Ask Claude sheet in the Claude
// corner (claude-jobs.ts), so a prompt said out loud shows there with its
// answer, and one tapped there can be asked about out loud.

import { createJob, jobsView, type ClaudeJob } from '../claude-jobs'

export const CLAUDE_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'ask_claude',
      description:
        'Send a task or question to Claude, the coding agent (Claude Code), on one of the user\'s computers. ' +
        'Use when they say "ask Claude to…", "tell Claude…", "have Claude look at…", "send Claude a prompt…". ' +
        'Pass their request in their own words; it is written up into a clear prompt before it is sent. Claude ' +
        'works on its own and the answer arrives later in the Claude corner (claude_answers reads it).',
      parameters: {
        type: 'object',
        properties: {
          request:  { type: 'string', description: 'What Claude should do, in the user\'s words.' },
          computer: { type: 'string', description: 'Which computer, if they named one ("the laptop", "loklo pc"). Empty for the usual one.' },
          project:  { type: 'string', description: 'The project or folder name, if they named one ("touchsphere", "smart calendar"). Empty otherwise.' },
        },
        required: ['request'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'claude_answers',
      description:
        'What came of the prompts sent to Claude from this dashboard: which are still running and what Claude ' +
        'answered. Use for "what did Claude say", "is Claude done", "what did Claude find".',
      parameters: { type: 'object', properties: {} },
    },
  },
]

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '')

function pickMachine(wanted: string, names: string[]): string | undefined {
  const w = norm(wanted)
  if (!w) return undefined
  return names.find(n => norm(n) === w)
    ?? names.find(n => norm(n).includes(w) || w.includes(norm(n)))
    ?? (/laptop/.test(w) ? names.find(n => /laptop|book/i.test(n)) : undefined)
}

function pickFolder(wanted: string, folders: string[]): string | undefined {
  const w = norm(wanted)
  if (!w) return undefined
  const last = (p: string) => norm(p.split(/[\\/]/).filter(Boolean).pop() ?? '')
  return [...folders].reverse().find(f => last(f) === w) ?? [...folders].reverse().find(f => last(f).includes(w) || w.includes(last(f)))
}

function describe(j: ClaudeJob): string {
  const head = `"${j.title}" on ${j.machine}`
  switch (j.state) {
    case 'writing': return `${head}: the prompt is still being written.`
    case 'queued':  return `${head}: waiting for the computer to pick it up.`
    case 'running': return `${head}: Claude is still working on it.`
    case 'cancelled': return `${head}: cancelled.`
    case 'failed':  return `${head}: failed — ${j.error ?? 'no reason given'}.`
    case 'done':    return `${head}: Claude answered:\n${(j.result ?? '').slice(0, 2500)}`
  }
}

/** Text for the model, or null when the tool is not ours. */
export async function runClaudeTool(name: string, args: Record<string, unknown>): Promise<string | null> {
  if (name === 'claude_answers') {
    const { jobs } = jobsView()
    if (jobs.length === 0) return 'Nothing has been sent to Claude from this dashboard yet.'
    return `The prompts sent to Claude, newest first:\n${jobs.slice(0, 4).map(describe).join('\n\n')}`
  }
  if (name !== 'ask_claude') return null
  const request = typeof args['request'] === 'string' ? args['request'].trim() : ''
  if (!request) return 'ask_claude needs the request: what should Claude do?'
  const { runners } = jobsView()
  if (runners.length === 0) {
    return 'No computer is set up to take prompts from the dashboard yet. Tell the user to run "Connect a computer" from the Claude corner again on the computer that should do the work.'
  }
  const wantedPc = typeof args['computer'] === 'string' ? args['computer'] : ''
  const machine = pickMachine(wantedPc, runners.map(r => r.machine))
  if (wantedPc.trim() && !machine) return `There is no computer called "${wantedPc}" taking prompts. The ones that do: ${runners.map(r => r.machine).join(', ')}.`
  const runner = runners.find(r => r.machine === (machine ?? runners.find(x => x.online)?.machine ?? runners[0].machine))!
  const wantedProject = typeof args['project'] === 'string' ? args['project'] : ''
  const cwd = pickFolder(wantedProject, runner.folders)
  try {
    const job = await createJob({
      request, machine: runner.machine, cwd, project: cwd ? cwd.split(/[\\/]/).filter(Boolean).pop() : wantedProject || undefined,
      write: true, source: 'voice',
    })
    const where = cwd ? ` in ${job.project}` : wantedProject ? ` (no folder called ${wantedProject} is known on ${runner.machine}, so it runs in the home folder)` : ''
    const away = runner.online ? '' : ` ${runner.machine} is not listening right now, so it starts when that computer is back on.`
    return `Sent to Claude on ${runner.machine}${where}. It is being written up into a prompt, then Claude works on it on its own; the answer will show in the Claude corner.${away}`
  } catch (err) {
    return `Could not send it: ${err instanceof Error ? err.message : String(err)}`
  }
}
