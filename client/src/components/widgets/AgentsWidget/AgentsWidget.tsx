// The Claude corner (top-right, in both modes): Claude Code sessions on every
// computer that reports, project threads in the cloud included, the chats
// sent to them from this screen, and the computers themselves.
//
// The pill answers the walking-past question with the first thing that
// applies: something needs you (a solid orange bar, the one solid fill on the
// wall, and what it wants in its own words), a chat you sent has an outcome
// you have not read, work is running (and what the most recent one is doing),
// it is your turn somewhere, a computer needs something done, or all is quiet.
//
// The panel reads top to bottom in the order a person uses it: ask Claude
// something, the chats that came of that, the project threads that are still
// open, the sessions running on the computers, the ones that ended today, the
// computers. Its pieces live beside this file: AskClaude, Chats, Threads,
// Sessions, Computers, and the shared parts.
//
// Everything shown is the server's (/api/agents and its siblings), and every
// label in it is text a person or a model wrote on another machine, so it is
// only ever rendered as text.

import { useEffect, useRef, useState } from 'react'
import {
  AGENTS_ACCENT, FAILED, WORKING, YOUR_TURN, ago, atWork, boardSessions, doingLine, machineName, needsYou, shortName,
  summary, threadSessionKeys, threadsLine, troubled, wantLine, yourTurn,
  type AgentsState, type AgentsView,
} from '../../../hooks/useAgents'
import { useAgentLogs, useClaudeChats } from '../../../hooks/useClaudeChats'
import { conversationKeys, useConversations } from '../../../hooks/useConversations'
import { useProjectThreads } from '../../../hooks/useProjectThreads'
import { AskClaude } from './AskClaude'
import { ChatsSection } from './Chats'
import { ComputersSection } from './Computers'
import { ConversationsSection } from './Conversations'
import { EndedSection, SessionsSection } from './Sessions'
import { ThreadsSection } from './Threads'
import { scrollToInPanel } from './util'

// ── the pill ────────────────────────────────────────────────────────────────

const PILL_LINE = 'text-[14px] leading-snug text-right [overflow-wrap:anywhere]'

/** Open project threads, one dim line under whatever else the pill says. */
function ThreadsLine({ view }: { view: AgentsView }) {
  const line = threadsLine(view.threads)
  return line ? <span className={`${PILL_LINE} text-white/55 tabular-nums`}>{line}</span> : null
}

function PillBody({ view, now }: { view: AgentsView; now: number }) {
  const waiting = needsYou(view)
  if (waiting.length > 0) {
    // The one that has waited longest. Three things, each where a long one
    // cannot push another off the pill: how long (in the bar), which session,
    // and what it wants in its own words.
    const s = waiting[0]
    const waited = ago(now - (s.waiting?.since ?? s.stateSince))
    return (
      <>
        <span className="self-stretch -mx-1 rounded-xl px-3 py-1.5 text-black flex items-baseline justify-between gap-2 agents-needs"
              style={{ background: AGENTS_ACCENT }}>
          <span className="text-[14px] font-semibold opacity-70 tabular-nums">{waited === 'just now' ? 'now' : waited}</span>
          <span className="font-bold text-[17px] leading-tight">{waiting.length} need{waiting.length === 1 ? 's' : ''} you</span>
        </span>
        <span className={`${PILL_LINE} text-white/90 font-medium line-clamp-2`}>{shortName(s)}</span>
        <span className={`${PILL_LINE} text-white/70 line-clamp-2`}>{wantLine(s)}</span>
      </>
    )
  }

  const unseen = view.jobs.unseen
  if (unseen.length > 0) {
    const u = unseen[0]
    return (
      <>
        <span className="text-[17px] font-bold leading-tight text-right" style={{ color: u.state === 'done' ? YOUR_TURN : FAILED }}>
          {u.state === 'done' ? 'Claude answered' : 'A chat failed'}
        </span>
        <span className={`${PILL_LINE} text-white/75 line-clamp-2`}>
          {u.title}{unseen.length > 1 ? ` · +${unseen.length - 1} more` : ''}
        </span>
      </>
    )
  }

  const working = view.totals.working + view.jobs.running
  if (working > 0) {
    const top = atWork(view)[0]
    const subagents = view.totals.subagents
    const also = [working > 1 ? `+${working - 1} more` : '', subagents ? `${subagents} subagent${subagents === 1 ? '' : 's'}` : ''].filter(Boolean).join(' · ')
    return (
      <>
        <span className="flex items-baseline gap-2">
          <span className="text-2xl font-bold font-display tabular-nums text-white leading-none">{working}</span>
          <span className="text-[15px] text-ink-mid leading-none">working</span>
        </span>
        <span className={`${PILL_LINE} max-w-full truncate text-white/85`}>{top ? shortName(top) : 'A chat from this screen'}</span>
        {top && <span className={`${PILL_LINE} line-clamp-2`} style={{ color: WORKING }}>{doingLine(top)}</span>}
        {also ? <span className={`${PILL_LINE} text-white/55 tabular-nums`}>{also}</span> : <ThreadsLine view={view} />}
      </>
    )
  }

  if (view.totals.yourTurn > 0) {
    const newest = yourTurn(view)[0]
    return (
      <>
        <span className="flex items-baseline gap-2">
          <span className="text-2xl font-bold font-display tabular-nums leading-none" style={{ color: YOUR_TURN }}>{view.totals.yourTurn}</span>
          <span className="text-[15px] text-ink-mid leading-none">your turn</span>
        </span>
        <span className={`${PILL_LINE} text-white/65 line-clamp-2`}>{newest ? shortName(newest) : 'Finished, waiting for you'}</span>
        <ThreadsLine view={view} />
      </>
    )
  }

  const bad = troubled(view)[0]
  if (bad) return <><span className={`${PILL_LINE} text-amber-200 line-clamp-2`}>{machineName(bad.machine)} needs attention</span><ThreadsLine view={view} /></>

  if (view.jobs.queued > 0) {
    return <><span className={`${PILL_LINE} text-white/65`}>{view.jobs.queued} chat{view.jobs.queued === 1 ? '' : 's'} waiting for a computer</span><ThreadsLine view={view} /></>
  }
  // Nothing on a computer, but threads are open: that is the news, not "all quiet".
  if (view.threads.open > 0) {
    const t = view.threads
    return (
      <>
        <span className="flex items-baseline gap-2">
          <span className="text-2xl font-bold font-display tabular-nums leading-none" style={{ color: t.needYou ? YOUR_TURN : undefined }}>{t.needYou || t.open}</span>
          <span className="text-[15px] text-ink-mid leading-none">{t.needYou ? `thread${t.needYou === 1 ? '' : 's'} for you` : `thread${t.open === 1 ? '' : 's'} open`}</span>
        </span>
        {t.needYou > 0 && t.open > t.needYou ? <span className={`${PILL_LINE} text-white/55 tabular-nums`}>{t.open} open in all</span> : null}
      </>
    )
  }
  return <span className="text-[15px] text-ink-dim leading-tight text-right">{view.seen || view.machines.length ? 'All quiet' : 'Not set up yet'}</span>
}

export function AgentsCollapsed({ agents }: { agents: AgentsState }) {
  const { view, offline, now } = agents
  return (
    <>
      <span className="text-[14px] font-medium uppercase tracking-[0.14em]" style={{ color: `${AGENTS_ACCENT}cc` }}>Claude</span>
      {offline
        // Also once it HAS loaded: what it last said is not what is true now.
        ? <span className="text-[15px] text-ink-dim leading-tight text-right">Server offline</span>
        : view
          ? <PillBody view={view} now={now} />
          : <span className="w-4 h-4 rounded-full border-2 border-white/20 animate-spin" style={{ borderTopColor: AGENTS_ACCENT }} />}
    </>
  )
}

// ── the panel ───────────────────────────────────────────────────────────────

export function AgentsExpanded({ agents }: { agents: AgentsState }) {
  const { view, offline, now, dismiss, forget } = agents
  const chats = useClaudeChats()
  const threads = useProjectThreads()
  const conv = useConversations()
  const { logs } = useAgentLogs()
  // null = nobody has touched it: open only while no computer has ever reported.
  const [connect, setConnect] = useState<boolean | null>(null)
  const connectRef = useRef<HTMLElement | null>(null)

  const machines = view?.machines ?? []
  const never = !!view && machines.length === 0 && !view.seen
  const connectOpen = connect ?? never
  const openConnect = () => {
    setConnect(true)
    // After the section has opened, so the scroll lands on its final place.
    window.setTimeout(() => scrollToInPanel(connectRef.current), 60)
  }

  // The chats follow their own SSE frame, and a frame lost while the server
  // restarted is lost for good: a chat would say "Claude is working" for ever.
  // The board is re-read on a clock and counts the chats too, so when the two
  // still disagree after a few seconds the list is read again, once.
  const brief = view?.jobs
  const drift = !!brief && chats.loaded && !offline
    && (brief.running !== chats.jobs.filter(j => j.state === 'running').length
      || brief.queued !== chats.jobs.filter(j => j.state === 'queued').length)
  const reloadChats = chats.reload
  useEffect(() => {
    if (!drift) return
    const t = window.setTimeout(reloadChats, 4000)
    return () => window.clearTimeout(t)
  }, [drift, reloadChats])

  const { head, rest } = summary(view, offline)
  // Not "ended": still on the board, or already shown as a chat.
  const shownElsewhere = new Set<string>([
    ...machines.flatMap(m => m.sessions.map(s => s.key)),
    ...chats.jobs.flatMap(j => (j.sessionKey ? [j.sessionKey] : [])),
    // A computer that sends its whole list shows its ended sessions there, messages included.
    ...conversationKeys(conv),
  ])
  // A project thread's session is drawn as its thread's row, not a second time under its folder.
  const asThreads = threadSessionKeys(threads.view?.threads, view)
  const onBoard = boardSessions(view).length - asThreads.size

  return (
    <div className="relative flex flex-col gap-5 p-4 pt-20 w-full max-w-[900px] mx-auto">
      <header className="flex flex-col gap-0.5 px-1">
        <span className="text-[14px] font-semibold uppercase tracking-[0.18em]" style={{ color: AGENTS_ACCENT }}>Claude</span>
        <h2 className="text-[26px] font-bold font-display text-white leading-tight">{head}</h2>
        {rest && <p className="text-[16px] text-white/60 leading-snug tabular-nums">{rest}</p>}
      </header>

      {view && <AskClaude machines={machines} now={now} onConnect={openConnect} />}

      <ChatsSection chats={chats.chats} error={chats.error} onRetry={chats.reload} machines={machines} now={now} />

      {view && <ThreadsSection threads={threads} view={view} now={now} onDismiss={dismiss} />}

      {view && <SessionsSection view={view} now={now} onDismiss={dismiss} hide={asThreads} />}

      {view && onBoard === 0 && (
        <p className="text-[16px] text-white/55 leading-relaxed px-1">
          {never
            ? 'No computer is reporting yet. Connect one below and its Claude Code sessions, and the subagents they start, appear here as they work.'
            : 'No Claude Code session is open on a computer that reports here.'}
        </p>
      )}

      {view && <ConversationsSection conv={conv} view={view} logs={logs} now={now} />}

      <EndedSection logs={logs} hide={shownElsewhere} now={now} />

      {view && (
        <ComputersSection machines={machines} now={now} onForget={forget}
          connectOpen={connectOpen} onConnectToggle={() => setConnect(!connectOpen)}
          onConnect={openConnect} connectRef={connectRef} />
      )}
    </div>
  )
}
