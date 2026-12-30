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
// The panel is three tabs (Now, Chats, Computers; see "the panel" below). Its
// pieces live beside this file: AskClaude, Chats, Threads, Sessions,
// Computers, Conversations, the Now tab's filter (focus.ts) and the shared parts.
//
// Everything shown is the server's (/api/agents and its siblings), and every
// label in it is text a person or a model wrote on another machine, so it is
// only ever rendered as text.

import { useEffect, useRef, useState } from 'react'
import { Activity, MessageSquare, Monitor } from 'lucide-react'
import {
  AGENTS_ACCENT, FAILED, WANTS, WORKING, YOUR_TURN, ago, atWork, boardSessions, doingLine, machineName, needsYou, shortName,
  summary, threadSessionKeys, threadsLine, troubled, wantLine, yourTurn,
  type AgentsState, type AgentsView,
} from '../../../hooks/useAgents'
import { useAgentLogs, useClaudeChats } from '../../../hooks/useClaudeChats'
import { conversationKeys, useConversations } from '../../../hooks/useConversations'
import { useProjectThreads } from '../../../hooks/useProjectThreads'
import { AskClaude } from './AskClaude'
import { AskSettingsSection, AsksSection } from './Asks'
import { useClaudeAsks } from '../../../hooks/useClaudeAsks'
import { ChatsSection } from './Chats'
import { ComputersSection } from './Computers'
import { ConversationsSection } from './Conversations'
import { EndedSection, SessionsSection } from './Sessions'
import { ThreadsSection } from './Threads'
import { focusCounts, type FocusFilter } from './focus'
import { SectionTitle } from './parts'
import { scrollToInPanel } from './util'

// ── the pill ────────────────────────────────────────────────────────────────

const PILL_LINE = 'text-[14px] leading-snug text-left [overflow-wrap:anywhere]'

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
          <span className="font-bold text-[17px] leading-tight">{waiting.length} need{waiting.length === 1 ? 's' : ''} you</span>
          <span className="text-[14px] font-semibold opacity-70 tabular-nums">{waited === 'just now' ? 'now' : waited}</span>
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
        <span className="text-[17px] font-bold leading-tight text-left" style={{ color: u.state === 'done' ? YOUR_TURN : FAILED }}>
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
  return <span className="text-[15px] text-ink-dim leading-tight text-left">{view.seen || view.machines.length ? 'All quiet' : 'Not set up yet'}</span>
}

export function AgentsCollapsed({ agents }: { agents: AgentsState }) {
  const { view, offline, now } = agents
  return (
    <>
      {offline
        // Also once it HAS loaded: what it last said is not what is true now.
        ? <span className="text-[15px] text-ink-dim leading-tight text-left">Server offline</span>
        : view
          ? <PillBody view={view} now={now} />
          : <span className="w-4 h-4 rounded-full border-2 border-white/20 animate-spin" style={{ borderTopColor: AGENTS_ACCENT }} />}
    </>
  )
}

// ── the panel ───────────────────────────────────────────────────────────────
//
// Three tabs, the way the Draw panel splits drawing from comparing: Now (what
// is going on and what wants you), Chats (ask Claude something and read what
// came back) and Computers (the machines and how to connect one). It used to
// be one column of seven sections with the composer first, so on a phone the
// first screen held a sentence of counts and an empty field, and the four
// things that needed an answer were three screens down.
//
// On a computer's screen each tab uses the width: Now puts Claude's cloud
// beside the computers, Chats keeps the composer in view on the left with the
// conversations on the right, Computers lays the cards two across.

type Tab = 'now' | 'chats' | 'computers'
const TAB_KEY = 'agents.tab'

function storedTab(): Tab {
  try {
    const t = localStorage.getItem(TAB_KEY)
    return t === 'chats' || t === 'computers' ? t : 'now'
  } catch { return 'now' }
}

const TILES: { id: Exclude<FocusFilter, 'all'>; label: string; colour: string }[] = [
  { id: 'you', label: 'Need you', colour: WANTS },
  { id: 'turn', label: 'Your turn', colour: YOUR_TURN },
  { id: 'working', label: 'Working', colour: WORKING },
]

const EMPTY_FILTER: Record<Exclude<FocusFilter, 'all'>, string> = {
  you: 'Nothing is waiting for an answer from you.',
  turn: 'Nothing has finished and is waiting for a look.',
  working: 'Nothing is working right now.',
}

function TabBar({ tab, onTab, badges }: {
  tab: Tab
  onTab: (t: Tab) => void
  badges: Record<Tab, { n: number; alert?: boolean }>
}) {
  const tabs: [Tab, string, React.ReactNode][] = [
    ['now', 'Now', <Activity key="n" size={17} />],
    ['chats', 'Chats', <MessageSquare key="c" size={17} />],
    ['computers', 'Computers', <Monitor key="m" size={17} />],
  ]
  return (
    <div role="tablist" aria-label="Claude" className="flex p-0.5 sm:p-1 rounded-2xl bg-white/5 border border-hairline">
      {tabs.map(([id, label, icon]) => {
        const b = badges[id]
        const on = tab === id
        return (
          <button key={id} type="button" role="tab" aria-selected={on} onClick={() => onTab(id)}
            className={`flex-auto min-w-0 h-12 px-2 sm:px-3 lg:px-5 rounded-xl text-[14px] sm:text-[15px] font-semibold flex items-center justify-center gap-1 sm:gap-2 transition-colors border ${
              on ? 'text-white' : 'text-white/60 border-transparent'}`}
            style={on ? { background: `${AGENTS_ACCENT}33`, borderColor: `${AGENTS_ACCENT}66` } : undefined}>
            <span className="hidden sm:inline-flex">{icon}</span><span className="truncate">{label}</span>
            {b.n > 0 && (
              <span className={`shrink-0 min-w-[22px] h-[22px] px-1 rounded-full text-[13px] font-bold tabular-nums flex items-center justify-center ${b.alert ? 'text-black' : 'bg-white/15 text-white/80'}`}
                    style={b.alert ? { background: AGENTS_ACCENT } : undefined}>{b.n}</span>
            )}
          </button>
        )
      })}
    </div>
  )
}

export function AgentsExpanded({ agents }: { agents: AgentsState }) {
  const { view, offline, now, dismiss, forget } = agents
  const chats = useClaudeChats()
  const threads = useProjectThreads()
  const conv = useConversations()
  const asks = useClaudeAsks()
  const { logs } = useAgentLogs()
  // null = nobody has touched it: open only while no computer has ever reported.
  const [connect, setConnect] = useState<boolean | null>(null)
  const connectRef = useRef<HTMLElement | null>(null)
  const [filter, setFilter] = useState<FocusFilter>('all')

  // Opens where the pill pointed: something waiting → Now, an unread answer
  // → Chats; otherwise the tab this device was last on.
  const [tab, setTabState] = useState<Tab>(() => {
    if (needsYou(view).length > 0) return 'now'
    if ((view?.jobs.unseen.length ?? 0) > 0) return 'chats'
    if (view && view.machines.length === 0 && !view.seen) return 'computers'
    return storedTab()
  })
  const setTab = (t: Tab) => { setTabState(t); try { localStorage.setItem(TAB_KEY, t) } catch { /* fine */ } }

  const machines = view?.machines ?? []
  const never = !!view && machines.length === 0 && !view.seen
  const connectOpen = connect ?? never
  const openConnect = () => {
    setTab('computers')
    setConnect(true)
    // After the tab has drawn and the section has opened, so the scroll lands on its final place.
    window.setTimeout(() => scrollToInPanel(connectRef.current), 80)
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

  const quiet = summary(view, offline).head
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
  const counts = focusCounts(view, threads.view?.threads ?? [], asThreads)
  const unseen = view?.jobs.unseen.length ?? 0
  const bad = troubled(view).length
  // The big sentence counts what the tiles count, threads in the cloud included.
  const plural = (n: number) => (n === 1 ? '' : 's')
  const head = offline || !view ? quiet
    : counts.you ? `${counts.you} need${counts.you === 1 ? 's' : ''} you`
    : counts.working ? `${counts.working} working`
    : counts.turn ? `${counts.turn} finished, for you to look at`
    : unseen ? `${unseen} new answer${plural(unseen)}`
    : quiet

  // What the header says beside the big sentence: only what the tiles and
  // the tabs do not already show.
  const aside = offline
    ? 'The dashboard is not answering. What is below is what it last said.'
    : [
      view?.jobs.queued ? `${view.jobs.queued} chat${view.jobs.queued === 1 ? '' : 's'} waiting for a computer` : '',
      view?.totals.subagents ? `${view.totals.subagents} subagent${view.totals.subagents === 1 ? '' : 's'} running` : '',
    ].filter(Boolean).join(' · ')

  const pick = (id: Exclude<FocusFilter, 'all'>) => setFilter(f => (f === id ? 'all' : id))

  const cloudColumn = view && <ThreadsSection threads={threads} view={view} now={now} onDismiss={dismiss} filter={filter} />
  const computersColumn = view && (
    <>
      <SessionsSection view={view} now={now} onDismiss={dismiss} hide={asThreads} filter={filter} />
      {filter === 'all' && onBoard === 0 && (
        <div className="flex flex-col items-start gap-3 px-1">
          <p className="text-[16px] text-white/55 leading-relaxed">
            {never
              ? 'No computer is reporting yet. Connect one and its Claude Code sessions, and the subagents they start, appear here as they work.'
              : 'No Claude Code session is open on a computer that reports here.'}
          </p>
          {never && (
            <button type="button" onClick={openConnect}
              className="min-h-12 px-5 rounded-full font-semibold text-[16px] text-black active:scale-95" style={{ background: AGENTS_ACCENT }}>
              Connect a computer
            </button>
          )}
        </div>
      )}
      {filter === 'all' && <ConversationsSection conv={conv} view={view} logs={logs} now={now} />}
      {filter === 'all' && <EndedSection logs={logs} hide={shownElsewhere} now={now} />}
    </>
  )

  return (
    <div className="relative flex flex-col gap-5 p-4 pt-20 w-full max-w-[900px] lg:max-w-[1360px] mx-auto">
      <header className="flex flex-col gap-3 lg:flex-row lg:items-end lg:gap-6 px-1">
        <div className="flex flex-col gap-0.5 min-w-0 lg:mr-auto">
          <span className="text-[14px] font-semibold uppercase tracking-[0.18em]" style={{ color: AGENTS_ACCENT }}>Claude</span>
          <h2 className="text-[26px] font-bold font-display text-white leading-tight">{head}</h2>
          {aside && <p className="text-[15px] text-white/55 leading-snug tabular-nums">{aside}</p>}
        </div>
        <TabBar tab={tab} onTab={setTab} badges={{
          now: { n: counts.you, alert: true },
          chats: { n: unseen, alert: true },
          computers: { n: bad },
        }} />
      </header>

      {tab === 'now' && (
        <>
          <AsksSection asks={asks} />
          {/* The three questions a glance asks, as filters: tap one to see only
              those rows, tap it again for everything. */}
          <div role="group" aria-label="Show only" className="grid grid-cols-3 gap-2 lg:max-w-[720px]">
            {TILES.map(t => {
              const on = filter === t.id
              const n = counts[t.id]
              return (
                <button key={t.id} type="button" aria-pressed={on} onClick={() => pick(t.id)}
                  className={`min-h-[76px] px-3 py-2.5 rounded-2xl border text-left flex flex-col justify-between active:scale-[0.98] ${on ? '' : 'bg-white/[0.04] border-hairline'}`}
                  style={on ? { borderColor: t.colour, background: `${t.colour}1f` } : undefined}>
                  <span className="text-[28px] font-bold font-display tabular-nums leading-none"
                        style={{ color: n ? t.colour : 'rgba(255,255,255,0.35)' }}>{n}</span>
                  <span className={`text-[14px] font-semibold leading-tight ${on ? 'text-white' : 'text-white/65'}`}>{t.label}</span>
                </button>
              )
            })}
          </div>
          {filter !== 'all' && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-1 -mt-2">
              <span className="text-[15px] text-white/60">Showing only “{TILES.find(t => t.id === filter)?.label.toLowerCase()}”.</span>
              <button type="button" onClick={() => setFilter('all')} className="min-h-11 text-[15px] font-semibold active:opacity-70" style={{ color: AGENTS_ACCENT }}>
                Show everything
              </button>
            </div>
          )}
          {filter !== 'all' && counts[filter] === 0 && (
            <p className="text-[16px] text-white/55 leading-relaxed px-1">{EMPTY_FILTER[filter]}</p>
          )}

          {/* Claude's cloud beside the computers on a wide screen; one column, cloud first, elsewhere. */}
          <div className="flex flex-col gap-5 lg:grid lg:grid-cols-2 lg:gap-8 lg:items-start">
            <div className="flex flex-col gap-5 min-w-0">{cloudColumn}</div>
            <div className="flex flex-col gap-5 min-w-0">
              {view && (filter === 'all' || onBoard > 0) && boardSessions(view).length > 0 && (
                <SectionTitle>On your computers</SectionTitle>
              )}
              {computersColumn}
            </div>
          </div>
        </>
      )}

      {tab === 'chats' && (
        <div className="flex flex-col gap-5 lg:grid lg:grid-cols-[minmax(380px,480px)_minmax(0,1fr)] lg:gap-8 lg:items-start">
          <div className="flex flex-col gap-3 min-w-0 lg:sticky lg:top-0">
            {view && <AskClaude machines={machines} now={now} onConnect={openConnect} />}
            <p className="text-[14px] text-white/45 leading-snug px-1">
              Each chat runs in Claude Code on that computer, in Auto mode, and its answer stays in this list.
            </p>
          </div>
          <div className="flex flex-col gap-5 min-w-0">
            <ChatsSection chats={chats.chats} error={chats.error} onRetry={chats.reload} machines={machines} now={now} />
            {chats.loaded && chats.chats.length === 0 && !chats.error && (
              <p className="text-[16px] text-white/55 leading-relaxed px-1">
                Nothing has been sent from this screen yet. Ask something and the conversation appears here, with Claude's answer when it comes.
              </p>
            )}
          </div>
        </div>
      )}

      {tab === 'computers' && <AskSettingsSection asks={asks} />}
      {tab === 'computers' && view && (
        <ComputersSection machines={machines} now={now} onForget={forget}
          connectOpen={connectOpen} onConnectToggle={() => setConnect(!connectOpen)}
          onConnect={openConnect} connectRef={connectRef} />
      )}
    </div>
  )
}
