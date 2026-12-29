// Conversations that live in Claude's cloud, in two sections.
//
// Project threads that are not resolved: the pieces of work in a Claude
// project that are still open, what wants the person first. "Not resolved" is
// literal, so a thread that finished its work and was never resolved is here
// too, small and last.
//
// Claude Code in the cloud: the claude.ai/code sessions that belong to no
// project and are not archived.
//
// Two kinds of row. A thread whose cloud session reports here is drawn as that
// session (Sessions.tsx's row: what it is doing, its conversation, its
// subagents) under the thread's own name. Any other is known only from the
// last list: its name, its state as of that list, and when something last
// happened in it.
//
// Those lists are pushed here from Claude's cloud (the dashboard cannot ask for
// them), so each heading says when its list arrived and an old one is called
// old. With no list of threads at all the section says what it is waiting for
// instead of vanishing.

import { useState } from 'react'
import { ExternalLink, Trash2 } from 'lucide-react'
import {
  FAILED, THREAD_DOT, WANTS, YOUR_TURN, agoWords, boardSessions, clock, threadSession, threadUrl, threadWords,
  type AgentsView, type ProjectThread,
} from '../../../hooks/useAgents'
import { keyboardMode } from '../../../hooks/useKeyboardMode'
import type { ProjectThreadsState } from '../../../hooks/useProjectThreads'
import { Chevron, Chip, Problem, SectionTitle, TwoTap } from './parts'
import { passes, threadFocus, type FocusFilter } from './focus'
import { SessionRow } from './Sessions'

const OLD_LIST_MS = 24 * 60 * 60_000

const day = (ts: number) => new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })

/** What only the thread knows: its page on claude.ai (not on the wall), and taking it off the list. */
function ThreadExtras({ t, onRemove }: { t: ProjectThread; onRemove: (id: string) => Promise<void> }) {
  const [err, setErr] = useState<string | null>(null)
  // The wall has no browser to open a page in; a phone or a computer does.
  const url = keyboardMode() === 'native' ? threadUrl(t) : undefined
  return (
    <div className="flex flex-col items-start gap-1.5">
      <div className="flex flex-wrap items-center gap-2">
        {url && (
          <a href={url} target="_blank" rel="noreferrer"
             className="min-h-11 px-4 rounded-full bg-white/5 border border-hairline text-[15px] text-white/80 flex items-center gap-2 active:scale-95">
            <ExternalLink size={16} />Open in Claude
          </a>
        )}
        <TwoTap label="Take off this list" confirm="Really take it off?" icon={<Trash2 size={16} />} onError={setErr}
          onConfirm={() => onRemove(t.id)} />
      </div>
      <p className="text-[14px] leading-snug text-white/45">It stays as it is in Claude, and comes back here when something happens in it.</p>
      {err && <Problem>{err}</Problem>}
    </div>
  )
}

function ThreadRow({ t, now, listAt, onRemove }: {
  t: ProjectThread
  now: number
  listAt?: number
  onRemove: (id: string) => Promise<void>
}) {
  const [open, setOpen] = useState(false)
  const wants = t.state === 'blocked' || t.state === 'failed'
  const turn = t.state === 'review_ready' || t.state === 'idle'
  const done = t.state === 'done'
  const colour = t.state === 'failed' ? FAILED : wants ? WANTS : turn ? YOUR_TURN : undefined
  return (
    <li className="rounded-2xl border"
        style={wants
          ? { borderColor: `${THREAD_DOT.blocked}99`, background: `${THREAD_DOT.blocked}14` }
          : { borderColor: 'rgba(255,255,255,0.1)', background: done ? 'rgba(255,255,255,0.02)' : 'rgba(255,255,255,0.04)' }}>
      <button type="button" onClick={() => setOpen(v => !v)} aria-expanded={open}
        className={`w-full flex items-start gap-3 text-left ${done ? 'px-4 py-3' : 'p-4'} ${t.state === 'stopped' ? 'opacity-70' : ''}`}>
        <span className="mt-[7px] w-3 h-3 rounded-full shrink-0" style={{ background: THREAD_DOT[t.state] }} />
        <span className="min-w-0 flex-1 flex flex-col gap-1">
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
            <span className={`font-semibold leading-snug [overflow-wrap:anywhere] ${done ? 'text-[17px] text-white/75' : 'text-[18px] text-white'}`}>{t.title}</span>
            {t.project ? <Chip>{t.project}</Chip> : null}
          </span>
          {done ? (
            // A finished one says both things on one line: it only has to be recognised.
            <span className="text-[15px] leading-snug text-white/50 tabular-nums">{threadWords(t)} · last active {agoWords(now - t.lastAt)}</span>
          ) : (
            <>
              <span className={`text-[16px] leading-snug line-clamp-3 tabular-nums [overflow-wrap:anywhere] ${colour ? 'font-semibold' : 'text-white/75'}`}
                    style={colour ? { color: colour } : undefined}>
                {threadWords(t)}
              </span>
              {t.did && !open ? <span className="text-[15px] leading-snug text-white/55 line-clamp-2 [overflow-wrap:anywhere]">Last: {t.did}</span> : null}
              <span className="text-[15px] leading-snug text-white/50 tabular-nums">Last active {agoWords(now - t.lastAt)}</span>
            </>
          )}
        </span>
        <span className="mt-1"><Chevron open={open} /></span>
      </button>
      {open && (
        <div className="px-4 pb-4 sm:pl-10 flex flex-col gap-4">
          {t.did ? <p className="text-[16px] leading-snug text-white/75 [overflow-wrap:anywhere]">Last: {t.did}</p> : null}
          <p className="text-[16px] leading-snug text-white/60">
            {t.from === 'live'
              ? `Its own session said so ${agoWords(now - t.heardAt)}.`
              : `As of the list from ${listAt ? clock(listAt, now) : clock(t.heardAt, now)}. Its session does not report here, so what it is doing right now is not known.`}
            {t.createdAt ? ` Started ${day(t.createdAt)}.` : ''}
            {done ? (t.kind === 'cloud' ? ' Archive it in Claude and it leaves this list.' : ' Resolve it in Claude and it leaves this list.') : ''}
          </p>
          <ThreadExtras t={t} onRemove={onRemove} />
        </div>
      )}
    </li>
  )
}

/** One of the two lists: its heading with the counts and the list's age, then its rows. */
function CloudList({ title, list, at, waiting, threads, view, now, onDismiss, filter = 'all' }: {
  title: string
  list: ProjectThread[]
  /** When a whole list of this kind last arrived. */
  at?: number
  /** What to say while no list of this kind has ever arrived and no row is known. */
  waiting: string
  threads: ProjectThreadsState
  view: AgentsView
  now: number
  onDismiss: (key: string) => Promise<void>
  filter?: FocusFilter
}) {
  const [showFinished, setShowFinished] = useState(false)
  const sessions = boardSessions(view)
  const focusOf = (t: ProjectThread) => threadFocus(t, threadSession(t, sessions))
  const shown = list.filter(t => passes(focusOf(t), filter))
  const isDone = (t: ProjectThread) => t.state === 'done' && !threadSession(t, sessions)
  const live = shown.filter(t => !isDone(t))
  const done = shown.filter(isDone)
  const row = (t: ProjectThread) => {
    const s = threadSession(t, sessions)
    return s
      ? <SessionRow key={t.id} s={s} now={now} onDismiss={onDismiss} name={t.title}
          machine={view.machines.find(m => m.machine === s.machine)}
          extra={<ThreadExtras t={t} onRemove={threads.remove} />} />
      : <ThreadRow key={t.id} t={t} now={now} listAt={at} onRemove={threads.remove} />
  }
  const finished = list.filter(t => t.state === 'done').length
  const open = list.length - finished
  const forYou = list.filter(t => t.state !== 'working' && t.state !== 'done').length
  const aside = [
    open ? `${open} open` : '',
    forYou ? `${forYou} for you` : '',
    finished ? `${finished} finished` : '',
    at ? `as of ${clock(at, now)}` : '',
  ].filter(Boolean).join(' · ')
  if (filter !== 'all' && shown.length === 0) return null

  return (
    <section className="flex flex-col gap-2">
      <SectionTitle aside={aside}>{title}</SectionTitle>
      {at && now - at > OLD_LIST_MS && (
        <p className="text-[15px] leading-snug text-amber-200/90 px-1">
          This list is from {agoWords(now - at)}. What was started, finished or put away since then is not in it.
        </p>
      )}
      {list.length === 0 ? (
        <p className="text-[16px] text-white/55 leading-relaxed px-1">{at ? 'Nothing is open.' : waiting}</p>
      ) : (
        <>
          {live.length > 0 && <ul className="flex flex-col gap-2">{live.map(row)}</ul>}
          {/* Finished-but-never-resolved ones only have to be recognised, so
              they fold behind one line instead of pushing the rest down. */}
          {filter === 'all' && done.length > 0 && (
            <div className="rounded-2xl bg-white/[0.02] border border-hairline">
              <button type="button" onClick={() => setShowFinished(v => !v)} aria-expanded={showFinished}
                className="w-full min-h-12 px-4 py-2.5 flex items-center gap-3 text-left">
                <span className="min-w-0 flex-1 text-[15px] text-white/60 leading-snug">
                  {done.length} finished, not {title === 'Project threads' ? 'resolved' : 'archived'} yet
                </span>
                <Chevron open={showFinished} />
              </button>
              {showFinished && <ul className="flex flex-col gap-2 px-2 pb-2">{done.map(row)}</ul>}
            </div>
          )}
        </>
      )}
      {!at && list.length > 0 && (
        <p className="text-[15px] leading-snug text-white/45 px-1">Only the ones that reported themselves are listed: no whole list has arrived yet.</p>
      )}
    </section>
  )
}

export function ThreadsSection({ threads, view, now, onDismiss, filter = 'all' }: {
  threads: ProjectThreadsState
  view: AgentsView
  now: number
  onDismiss: (key: string) => Promise<void>
  filter?: FocusFilter
}) {
  const tv = threads.view
  if (!tv) return threads.error ? <section className="flex flex-col gap-2"><SectionTitle>Project threads</SectionTitle><Problem>{threads.error}</Problem></section> : null
  const cloud = tv.threads.filter(t => t.kind === 'cloud')
  const project = tv.threads.filter(t => t.kind !== 'cloud')
  return (
    <>
      {threads.error && <Problem>{threads.error}</Problem>}
      <CloudList title="Project threads" list={project} at={tv.listAt} threads={threads} view={view} now={now} onDismiss={onDismiss} filter={filter}
        waiting="No list of project threads has arrived yet. They live in Claude’s cloud, which sends the list here once it can reach this dashboard." />
      {(cloud.length > 0 || tv.cloudAt) && (
        <CloudList title="Claude Code in the cloud" list={cloud} at={tv.cloudAt} threads={threads} view={view} now={now} onDismiss={onDismiss} filter={filter}
          waiting="No list of claude.ai/code sessions has arrived yet." />
      )}
    </>
  )
}
