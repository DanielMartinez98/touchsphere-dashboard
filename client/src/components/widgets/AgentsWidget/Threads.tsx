// Project threads that are not resolved: the pieces of work in a Claude
// project that are still open, what wants the person first.
//
// Two kinds of row. A thread whose cloud session reports here is drawn as that
// session (Sessions.tsx's row: what it is doing, its conversation, its
// subagents) under the thread's own name. Any other thread is known only from
// the last list of the project's threads: its name, its state as of that
// list, and when something last happened in it.
//
// That list is pushed here from Claude's cloud (the dashboard cannot ask for
// it), so the heading says when it arrived and an old one is called old. With
// none at all the section says what it is waiting for instead of vanishing.

import { useState } from 'react'
import { ExternalLink, Trash2 } from 'lucide-react'
import {
  FAILED, THREAD_DOT, WANTS, YOUR_TURN, agoWords, boardSessions, clock, threadSession, threadUrl, threadWords,
  type AgentsView, type ProjectThread,
} from '../../../hooks/useAgents'
import { keyboardMode } from '../../../hooks/useKeyboardMode'
import type { ProjectThreadsState } from '../../../hooks/useProjectThreads'
import { Chevron, Chip, Problem, SectionTitle, TwoTap } from './parts'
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
      <p className="text-[14px] leading-snug text-white/45">It stays open in Claude, and comes back here with the next list if it still is.</p>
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
  const colour = t.state === 'failed' ? FAILED : wants ? WANTS : turn ? YOUR_TURN : undefined
  return (
    <li className="rounded-2xl border"
        style={wants
          ? { borderColor: `${THREAD_DOT.blocked}99`, background: `${THREAD_DOT.blocked}14` }
          : { borderColor: 'rgba(255,255,255,0.1)', background: 'rgba(255,255,255,0.04)' }}>
      <button type="button" onClick={() => setOpen(v => !v)} aria-expanded={open}
        className={`w-full p-4 flex items-start gap-3 text-left ${t.state === 'stopped' ? 'opacity-70' : ''}`}>
        <span className="mt-[7px] w-3 h-3 rounded-full shrink-0" style={{ background: THREAD_DOT[t.state] }} />
        <span className="min-w-0 flex-1 flex flex-col gap-1">
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
            <span className="text-[18px] font-semibold leading-snug text-white [overflow-wrap:anywhere]">{t.title}</span>
            {t.project ? <Chip>{t.project}</Chip> : null}
          </span>
          <span className={`text-[16px] leading-snug line-clamp-3 tabular-nums [overflow-wrap:anywhere] ${colour ? 'font-semibold' : 'text-white/75'}`}
                style={colour ? { color: colour } : undefined}>
            {threadWords(t)}
          </span>
          <span className="text-[15px] leading-snug text-white/50 tabular-nums">Last active {agoWords(now - t.lastAt)}</span>
        </span>
        <span className="mt-1"><Chevron open={open} /></span>
      </button>
      {open && (
        <div className="px-4 pb-4 sm:pl-10 flex flex-col gap-4">
          <p className="text-[16px] leading-snug text-white/60">
            {t.from === 'live'
              ? `Its own session said so ${agoWords(now - t.heardAt)}.`
              : `As of the list from ${listAt ? clock(listAt, now) : clock(t.heardAt, now)}. Its session does not report here, so what it is doing right now is not known.`}
            {t.createdAt ? ` Started ${day(t.createdAt)}.` : ''}
          </p>
          <ThreadExtras t={t} onRemove={onRemove} />
        </div>
      )}
    </li>
  )
}

export function ThreadsSection({ threads, view, now, onDismiss }: {
  threads: ProjectThreadsState
  view: AgentsView
  now: number
  onDismiss: (key: string) => Promise<void>
}) {
  const tv = threads.view
  if (!tv) return threads.error ? <section className="flex flex-col gap-2"><SectionTitle>Project threads</SectionTitle><Problem>{threads.error}</Problem></section> : null
  const sessions = boardSessions(view)
  const list = tv.threads
  const forYou = list.filter(t => t.state !== 'working').length
  const aside = [
    list.length ? `${list.length} open` : '',
    list.length && forYou ? `${forYou} for you` : '',
    tv.listAt ? `as of ${clock(tv.listAt, now)}` : '',
  ].filter(Boolean).join(' · ')

  return (
    <section className="flex flex-col gap-2">
      <SectionTitle aside={aside}>Project threads</SectionTitle>
      {threads.error && <Problem>{threads.error}</Problem>}
      {tv.listAt && now - tv.listAt > OLD_LIST_MS && (
        <p className="text-[15px] leading-snug text-amber-200/90 px-1">
          This list is from {agoWords(now - tv.listAt)}. A thread resolved or started since then is not in it.
        </p>
      )}
      {list.length === 0 ? (
        <p className="text-[16px] text-white/55 leading-relaxed px-1">
          {tv.listAt
            ? 'No project thread is open.'
            : 'No list of project threads has arrived yet. They live in Claude’s cloud, which sends the list here once it can reach this dashboard.'}
        </p>
      ) : (
        <ul className="flex flex-col gap-2">
          {list.map(t => {
            const s = threadSession(t, sessions)
            return s
              ? <SessionRow key={t.id} s={s} now={now} onDismiss={onDismiss} name={t.title}
                  machine={view.machines.find(m => m.machine === s.machine)}
                  extra={<ThreadExtras t={t} onRemove={threads.remove} />} />
              : <ThreadRow key={t.id} t={t} now={now} listAt={tv.listAt} onRemove={threads.remove} />
          })}
        </ul>
      )}
      {!tv.listAt && list.length > 0 && (
        <p className="text-[15px] leading-snug text-white/45 px-1">Only threads that reported themselves are listed: no whole list has arrived yet.</p>
      )}
    </section>
  )
}
