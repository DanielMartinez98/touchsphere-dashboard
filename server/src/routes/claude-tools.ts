// The voice assistant's way to Claude: send a prompt to Claude Code on one of
// the user's computers (ask_claude), and read back what came of the ones sent
// (claude_answers). The same chats as the Ask Claude sheet in the Claude
// corner (claude-jobs.ts), so a prompt said out loud shows there with its
// answer, and one tapped there can be asked about, or continued, out loud.

import { machineInfos, type MachineInfo } from '../agents'
import { answerAsk, askSummary, waitingAsks, yesNo, AskError } from '../agents-asks'
import { chooseMachine, createJob, getJob, jobsView, newestReplyable, replyJob, type ClaudeJob } from '../claude-jobs'

export const CLAUDE_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'ask_claude',
      description:
        'Send a task or question to Claude, the coding agent (Claude Code), on one of the user\'s computers. ' +
        'Use when they say "ask Claude to…", "tell Claude…", "have Claude look at…", "send Claude a prompt…". ' +
        'Pass their request in their own words; it is written up into a clear prompt before it is sent. Claude ' +
        'works on its own and the answer arrives later in the Claude corner (claude_answers reads it). ' +
        'When they are adding to what Claude was last asked ("also tell Claude…", "reply to Claude…", ' +
        '"tell Claude to also…"), set continue_last so it goes into that conversation instead of starting a new one.',
      parameters: {
        type: 'object',
        properties: {
          request:  { type: 'string', description: 'What Claude should do, in the user\'s words.' },
          computer: { type: 'string', description: 'Which computer, if they named one ("the laptop", "loklo pc"). Empty for the usual one.' },
          project:  { type: 'string', description: 'The project or folder name, if they named one ("touchsphere", "smart calendar"). Empty otherwise.' },
          continue_last: { type: 'boolean', description: 'True to send this as a reply in the most recent conversation with Claude ("also tell Claude…", "reply to Claude…"). False or absent for a new request.' },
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
        'What came of the prompts sent to Claude from this dashboard: which are still running (and what Claude ' +
        'is doing right now) and what Claude answered. Use for "what did Claude say", "is Claude done", "what did Claude find".',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'answer_claude',
      description:
        'Answer a question or a permission request that Claude Code on one of the user\'s computers is waiting on ' +
        '(the system prompt lists them under CLAUDE IS WAITING, with ids). Use when the user picks an option ' +
        '("the first one", "go with React", "number two") or says yes or no to a permission ("allow it", "no, don\'t"). ' +
        'Pass their choice in their own words; never choose for them.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'The id of the question, from CLAUDE IS WAITING. Empty when only one is waiting.' },
          choices: { type: 'array', items: { type: 'string' }, description: 'For a question: the user\'s choice for each of its questions, in order, in their words ("the first one", "React").' },
          allow: { type: 'boolean', description: 'For a permission request or a plan: true to allow it, false to refuse.' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'claude_waiting',
      description: 'Read out what Claude Code on the user\'s computers is waiting for them to answer. Use for "what is Claude asking", "read me Claude\'s question again".',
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
    case 'running': {
      if (j.stopping) return `${head}: it was told to stop and has not confirmed yet.`
      // The step it is on: the tool Claude is using and its own few words for it.
      const p = j.progress
      const step = p?.step ? ` It is on step ${Math.max(p.steps, 1)}: ${p.step}.` : p?.steps ? ` ${p.steps} step${p.steps === 1 ? '' : 's'} so far.` : ''
      const wrote = p?.text ? ` It last wrote: ${p.text.slice(0, 300)}` : ''
      return `${head}: Claude is still working on it.${step}${wrote}`
    }
    case 'cancelled': return `${head}: cancelled.`
    case 'failed':  return `${head}: failed — ${j.error ?? 'no reason given'}`
    case 'done':    return `${head}: Claude answered:\n${(getJob(j.id)?.result ?? j.result ?? '').slice(0, 2500)}`
  }
}

function answerTool(args: Record<string, unknown>): string {
  const waiting = waitingAsks()
  if (waiting.length === 0) return 'Claude is not waiting for an answer on any computer right now (it may have been answered on the computer, or it stopped waiting and asked there).'
  const id = typeof args['id'] === 'string' ? args['id'].trim() : ''
  const a = id ? waiting.find(w => w.id === id) : waiting.length === 1 ? waiting[0] : undefined
  if (!a) return `Which one? Claude is waiting on ${waiting.length} things: ${waiting.map(w => `${w.id} on ${w.machine}: ${askSummary(w)}`).join('; ')}. Call answer_claude again with the id.`
  try {
    if (a.kind === 'question') {
      let choices = Array.isArray(args['choices']) ? args['choices'].map(c => String(c ?? '')) : typeof args['choices'] === 'string' ? [args['choices']] : []
      if (choices.length === 0 && typeof args['choice'] === 'string') choices = [args['choice']]
      const done = answerAsk(a.id, { choices, by: 'voice' })
      const picked = Object.entries(done.answer?.answers ?? {}).map(([q, v]) => `"${v}" for "${q}"`).join(' and ')
      return `Answered Claude on ${a.machine}: ${picked}. Claude carries on with it. Tell the user in a few words what you sent.`
    }
    let allow = typeof args['allow'] === 'boolean' ? args['allow'] : undefined
    if (allow === undefined && Array.isArray(args['choices']) && typeof args['choices'][0] === 'string') allow = yesNo(args['choices'][0]) ?? undefined
    if (allow === undefined) return 'Is that a yes or a no? Ask the user, then call answer_claude with allow true or false.'
    answerAsk(a.id, { allow, by: 'voice' })
    return allow ? `Allowed it on ${a.machine}; Claude carries on.` : `Refused it on ${a.machine}; Claude is told no and finds another way or asks.`
  } catch (err) {
    return err instanceof AskError ? `Could not answer: ${err.message}` : `Could not answer: ${err instanceof Error ? err.message : String(err)}`
  }
}

/** Text for the model, or null when the tool is not ours. */
export async function runClaudeTool(name: string, args: Record<string, unknown>): Promise<string | null> {
  if (name === 'answer_claude') return answerTool(args)
  if (name === 'claude_waiting') {
    const w = waitingAsks()
    if (w.length === 0) return 'Claude is not waiting for an answer on any computer right now.'
    return `Claude is waiting on:\n${w.map(a => `- ${a.id} on ${a.machine}${a.project ? ` (${a.project})` : ''}: ${a.kind === 'question' ? a.questions.map(q => `${q.question} Options: ${q.options.map((o, i) => `${i + 1}, ${o.label}`).join('; ')}`).join(' ') : askSummary(a)}`).join('\n')}\nRead it to the user and ask which they want.`
  }
  if (name === 'claude_answers') {
    const { jobs } = jobsView()
    if (jobs.length === 0) return 'Nothing has been sent to Claude from this dashboard yet.'
    return `The prompts sent to Claude, newest first:\n${jobs.slice(0, 4).map(describe).join('\n\n')}`
  }
  if (name !== 'ask_claude') return null
  const request = typeof args['request'] === 'string' ? args['request'].trim() : ''
  if (!request) return 'ask_claude needs the request: what should Claude do?'

  if (args['continue_last'] === true || args['continue_last'] === 'true') {
    // The newest conversation that can take a reply: it has an answer (or a
    // failure) and its computer can continue Claude's session.
    const last = newestReplyable()
    if (!last) {
      const newest = jobsView().jobs[0]
      const why = !newest ? 'nothing has been sent to Claude yet'
        : newest.state === 'running' || newest.state === 'queued' || newest.state === 'writing' ? `Claude is still working on "${newest.title}"`
        : `the conversation "${newest.title}" on ${newest.machine} cannot be continued right now`
      return `There is no conversation with Claude to add this to: ${why}. If the user wants it sent as a new request, call ask_claude again without continue_last.`
    }
    try {
      replyJob(last.id, request)
      return `Added to the conversation "${last.title}" with Claude on ${last.machine}. Claude continues from where it was; the answer will show in the Claude corner.`
    } catch (err) {
      return `Could not add it to "${last.title}": ${err instanceof Error ? err.message : String(err)}`
    }
  }

  // Which computer: the one they named, else the same choice a tap makes (one
  // that can run a chat and is on, with nothing to do if there is one). When
  // none can, the sentence says which computer and why.
  const computers = machineInfos().filter(i => !i.cloud)
  const wantedPc = typeof args['computer'] === 'string' ? args['computer'] : ''
  const named = pickMachine(wantedPc, computers.map(i => i.machine))
  if (wantedPc.trim() && !named) {
    return computers.length === 0
      ? 'No computer is connected yet. Tell the user to open "Connect a computer" in the Claude corner on the computer that should do the work.'
      : `There is no computer called "${wantedPc}". The ones connected: ${computers.map(i => i.machine).join(', ')}.`
  }
  let target: MachineInfo
  try { target = chooseMachine(named) }
  catch (err) { return `Could not send it: ${err instanceof Error ? err.message : String(err)}` }
  const wantedProject = typeof args['project'] === 'string' ? args['project'] : ''
  const cwd = pickFolder(wantedProject, target.status.folders)
  try {
    const job = await createJob({
      request, machine: target.machine, cwd, project: cwd ? undefined : wantedProject || undefined,
      // Spoken words are rough: they are always written up into a prompt first.
      write: true, source: 'voice',
    })
    const where = cwd ? ` in ${job.project}` : wantedProject ? ` (no folder called ${wantedProject} is known on ${target.machine}, so it runs in the home folder)` : ''
    const away = target.status.listening ? '' : ` ${target.machine} is not on right now, so it starts when that computer is back.`
    return `Sent to Claude on ${target.machine}${where}. It is being written up into a prompt, then Claude works on it on its own; the answer will show in the Claude corner.${away}`
  } catch (err) {
    return `Could not send it: ${err instanceof Error ? err.message : String(err)}`
  }
}
