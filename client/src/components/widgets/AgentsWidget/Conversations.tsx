// Every conversation on each computer, not only the ones open right now.
//
// The sessions above are what is running. This is the rest of what the person
// calls "my threads on that PC": the list in the Claude app's sidebar there,
// and the conversations started in a terminal, newest first per computer.
// One that is on the board is left to its row up there.
//
// Most of what a computer holds is often not the person's own: every time a
// project thread works on a computer it starts a session there. Those are
// kept behind one line per computer, so the person's own conversations are
// not buried under them.
//
// A row opens to its messages when the dashboard has them (a session heard in
// the last day, from a computer that sends its text), and says so when not.

import { useState } from 'react'
import { Laptop } from 'lucide-react'
import {
  WANTS, YOUR_TURN, agoWords, boardSessions,
  type AgentsView, type MachineConversations, type PastConversation,
} from '../../../hooks/useAgents'
import type { LogSummary } from '../../../hooks/useClaudeChats'
import { conversationKey as keyOf, type ConversationsState } from '../../../hooks/useConversations'
import { Chevron, SectionTitle } from './parts'
import { Conversation, QUIET_BTN } from './Sessions'

const SHOWN = 5

const day = (ts: number) => new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })

/** How its last turn ended, when that is worth a line of its own. */
function wantWords(c: PastConversation): { text: string; colour: string } | null {
  if (c.state === 'blocked') return { text: c.want ? `Waiting for you: ${c.want}` : 'Waiting for your answer', colour: WANTS }
  if (c.state === 'review_ready') return { text: 'Ready for you to look at', colour: YOUR_TURN }
  return null
}

function Row({ c, machine, hasLog, now }: { c: PastConversation; machine: string; hasLog: boolean; now: number }) {
  const [open, setOpen] = useState(false)
  const want = wantWords(c)
  const named = c.titleFrom !== 'folder'
  const sub = [
    named ? c.project || 'No folder' : '',
    c.source === 'app' ? 'Claude app' : 'Terminal',
    c.turns ? `${c.turns} turn${c.turns === 1 ? '' : 's'}` : '',
    `last used ${agoWords(now - c.lastAt)}`,
  ].filter(Boolean).join(' · ')
  return (
    <li>
      <button type="button" onClick={() => setOpen(v => !v)} aria-expanded={open}
        className="w-full min-h-14 px-4 py-3 flex items-start gap-3 text-left">
        <span className="min-w-0 flex-1 flex flex-col gap-0.5">
          <span className="text-[17px] font-semibold text-white/90 leading-snug [overflow-wrap:anywhere]">
            {named ? c.title : `Untitled, in ${c.project || 'no folder'}`}
          </span>
          {want ? (
            <span className="text-[16px] font-semibold leading-snug line-clamp-3 [overflow-wrap:anywhere]" style={{ color: want.colour }}>{want.text}</span>
          ) : null}
          <span className="text-[14px] text-white/50 leading-snug tabular-nums [overflow-wrap:anywhere]">{sub}</span>
        </span>
        <span className="mt-1"><Chevron open={open} /></span>
      </button>
      {open && (
        <div className="px-4 pb-4 flex flex-col gap-3">
          <p className="text-[15px] leading-snug text-white/55 [overflow-wrap:anywhere]">
            {[c.cwd ? `Folder: ${c.cwd}` : '', c.createdAt ? `Started ${day(c.createdAt)}` : ''].filter(Boolean).join(' · ') || 'Nothing more is known about it.'}
          </p>
          {hasLog
            ? <Conversation sessionKey={keyOf(machine, c.id)} now={now} />
            : <p className="text-[15px] leading-snug text-white/45">Its messages are not kept here: only what was said in the last day, while this dashboard was listening, is.</p>}
        </div>
      )}
    </li>
  )
}

function List({ rows, machine, logKeys, now }: { rows: PastConversation[]; machine: string; logKeys: Set<string>; now: number }) {
  const [all, setAll] = useState(false)
  const shown = all ? rows : rows.slice(0, SHOWN)
  return (
    <>
      <ul className="flex flex-col divide-y divide-white/10">
        {shown.map(c => <Row key={c.id} c={c} machine={machine} hasLog={logKeys.has(keyOf(machine, c.id))} now={now} />)}
      </ul>
      {rows.length > shown.length && (
        <div className="px-4 pb-3">
          <button type="button" onClick={() => setAll(true)} className={QUIET_BTN}>Show all {rows.length}</button>
        </div>
      )}
    </>
  )
}

function Computer({ m, onBoard, logKeys, now }: { m: MachineConversations; onBoard: Set<string>; logKeys: Set<string>; now: number }) {
  const [helpers, setHelpers] = useState(false)
  const rows = m.rows.filter(c => !onBoard.has(keyOf(m.machine, c.id)))
  const own = rows.filter(c => !c.helper)
  const helper = rows.filter(c => c.helper)
  const open = m.rows.length - rows.length
  const aside = [
    `${own.length} conversation${own.length === 1 ? '' : 's'}`,
    open ? `${open} more open above` : '',
  ].filter(Boolean).join(' · ')
  return (
    <li className="rounded-2xl bg-white/[0.03] border border-hairline overflow-hidden">
      <div className="px-4 pt-3 pb-2 flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <span className="min-w-0 inline-flex items-baseline gap-2 text-[16px] font-semibold text-white/85">
          <Laptop size={16} className="self-center shrink-0 text-white/50" aria-hidden />
          <span className="min-w-0 break-words">{m.machine}</span>
        </span>
        <span className="ml-auto min-w-0 text-right text-[14px] text-white/45 tabular-nums">{aside}</span>
      </div>
      {own.length > 0
        ? <List rows={own} machine={m.machine} logKeys={logKeys} now={now} />
        : <p className="px-4 pb-3 text-[15px] leading-snug text-white/50">{rows.length ? 'None of your own in the last two months.' : 'Nothing in the last two months that is not open above.'}</p>}
      {helper.length > 0 && (
        <div className="border-t border-white/10">
          <button type="button" onClick={() => setHelpers(v => !v)} aria-expanded={helpers}
            className="w-full min-h-12 px-4 py-2.5 flex items-center gap-3 text-left">
            <span className="min-w-0 flex-1 text-[15px] text-white/60 leading-snug">
              {helper.length} more started by project threads working on this computer
            </span>
            <Chevron open={helpers} />
          </button>
          {helpers && <List rows={helper} machine={m.machine} logKeys={logKeys} now={now} />}
        </div>
      )}
    </li>
  )
}

export function ConversationsSection({ conv, view, logs, now }: {
  conv: ConversationsState
  view: AgentsView
  logs: LogSummary[]
  now: number
}) {
  if (!conv.loaded) return null
  // A session on the board has its own row up there, with what it is doing; one that ended is only here.
  const onBoard = new Set(boardSessions(view).filter(s => s.state !== 'ended').map(s => s.key))
  const logKeys = new Set(logs.map(l => l.key))
  const have = new Set(conv.machines.map(m => m.machine.toLowerCase()))
  const silent = view.machines.filter(m => m.machine !== 'cloud' && !have.has(m.machine.toLowerCase())).map(m => m.machine)
  if (conv.machines.length === 0 && silent.length === 0) return null
  const total = conv.machines.reduce((n, m) => n + m.rows.length, 0)

  return (
    <section className="flex flex-col gap-2">
      <SectionTitle aside={total ? `${total} in the last two months` : undefined}>Every conversation on your computers</SectionTitle>
      {conv.machines.length > 0 && (
        <ul className="flex flex-col gap-2">
          {conv.machines.map(m => <Computer key={m.machine} m={m} onBoard={onBoard} logKeys={logKeys} now={now} />)}
        </ul>
      )}
      {silent.length > 0 && (
        <p className="text-[15px] leading-snug text-white/50 px-1">
          No list yet from {silent.join(' and ')}. A computer sends its list once its helper is the current one (see Computers below).
        </p>
      )}
    </section>
  )
}
