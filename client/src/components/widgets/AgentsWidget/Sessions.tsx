// The sessions on the board, grouped by the project (folder) they work in,
// and under them the ones that ended in the last day.
//
// A row is one tap target and three lines: what it is called, the state in
// words (what it wants, what it is doing, whose turn it is), and the most
// useful sentence there is about it — what Claude concluded, what it wrote
// beside the tool it is running, or what it was last asked. Tapping the row
// opens it in place: the conversation as far as its computer sends one, its
// subagents, the plain facts, and Dismiss.
//
// A session that belongs to a chat sent from this screen is not listed here:
// its chat card already says everything about it. Nor is one that is a project
// thread on the list of open threads (Threads.tsx), which draws it with this
// file's row under the thread's own name.

import { useState } from 'react'
import { Cloud, Folder, Laptop, Monitor, Trash2, X } from 'lucide-react'
import {
  AGENTS_ACCENT, STATE_DOT, WANTS, WORKING, YOUR_TURN, agoWords, byProject, clock, detailLine, elapsed,
  machineName, placeName, sessionTitle, sourceWords, stateLine,
  type AgentSession, type AgentsView, type MachineView, type Subagent,
} from '../../../hooks/useAgents'
import { removeAgentLog, useAgentLog, type LogSummary } from '../../../hooks/useClaudeChats'
import { Chevron, Chip, ClampText, Problem, SectionTitle, TwoTap } from './parts'
import { passes, sessionFocus, type FocusFilter } from './focus'
import { messageOf } from './util'

export const QUIET_BTN = 'min-h-11 px-4 rounded-full bg-white/5 border border-hairline text-[15px] text-white/75 flex items-center gap-2 active:scale-95 disabled:opacity-50'
const LINK_BTN = 'min-h-11 flex items-center gap-1.5 text-[15px] text-white/60 active:text-white/85 text-left'

function PlaceIcon({ name, size = 15 }: { name: string; size?: number }) {
  if (name === 'Cloud' || name === 'cloud') return <Cloud size={size} aria-hidden />
  return /laptop|macbook|book/i.test(name) ? <Laptop size={size} aria-hidden /> : <Monitor size={size} aria-hidden />
}

// ── the conversation ────────────────────────────────────────────────────────

const ENTRIES = 6

/** What was asked and what Claude answered, oldest first: the last few, the rest behind "Show earlier". */
export function Conversation({ sessionKey, now }: { sessionKey: string; now: number }) {
  const { log, error } = useAgentLog(sessionKey)
  const [shown, setShown] = useState(ENTRIES)
  if (!log) return error ? <Problem>{error}</Problem> : <p className="text-[15px] text-white/50">Loading the conversation…</p>
  if (log.entries.length === 0) return <p className="text-[16px] text-white/55">Nothing of this conversation was kept.</p>
  const first = Math.max(0, log.entries.length - shown)
  return (
    <div className="flex flex-col gap-3">
      {error && <Problem>{error}</Problem>}
      {first > 0 && (
        <button type="button" onClick={() => setShown(n => n + ENTRIES)} className={`${QUIET_BTN} self-start`}>
          Show earlier ({first})
        </button>
      )}
      <ol className="flex flex-col gap-3">
        {log.entries.slice(first).map((e, i) => (
          <li key={`${first + i}-${e.at}`} className={`flex flex-col gap-1 ${e.role === 'claude' ? 'rounded-xl bg-black/30 border border-hairline p-3' : ''}`}>
            <span className="text-[14px] uppercase tracking-[0.12em] font-semibold tabular-nums"
                  style={{ color: e.role === 'claude' ? AGENTS_ACCENT : 'rgba(255,255,255,0.5)' }}>
              {e.role === 'claude' ? 'Claude' : 'You'} · {clock(e.at, now)}
            </span>
            <ClampText text={e.text} lines={e.role === 'claude' ? 8 : 5}
              className={`text-[16px] leading-relaxed ${e.role === 'claude' ? 'text-white/85' : 'text-white'}`} />
          </li>
        ))}
      </ol>
    </div>
  )
}

// ── subagents ───────────────────────────────────────────────────────────────

function SubagentRow({ a, now }: { a: Subagent; now: number }) {
  const running = a.state === 'running'
  return (
    <li className={`flex items-start gap-2.5 py-1.5 ${running ? '' : 'opacity-60'}`}>
      <span className="mt-[8px] w-2 h-2 rounded-full shrink-0" style={{ background: running ? WORKING : 'rgba(255,255,255,0.35)' }} />
      <div className="min-w-0 flex-1">
        <p className="text-[16px] leading-snug text-white/90 [overflow-wrap:anywhere]">
          <span className="text-[14px] font-semibold px-1.5 py-0.5 rounded-md mr-1.5"
                style={{ background: `${AGENTS_ACCENT}26`, color: WORKING }}>{a.type}</span>
          {a.label ?? 'Subagent'}
        </p>
        <p className="text-[14px] text-white/50 leading-snug tabular-nums [overflow-wrap:anywhere]">
          {running
            ? <>{a.activity ? `${a.activity.tool}${a.activity.label ? ` · ${a.activity.label}` : ''} · ` : ''}{elapsed(now - a.startedAt)}{a.background ? ' · background' : ''}</>
            : <>Finished · {a.tools} tool call{a.tools === 1 ? '' : 's'} · {elapsed((a.endedAt ?? now) - a.startedAt)}</>}
        </p>
      </div>
    </li>
  )
}

// ── one session ─────────────────────────────────────────────────────────────

function Fact({ k, children }: { k: string; children: React.ReactNode }) {
  return (
    <>
      <dt className="text-[14px] text-white/45 leading-snug">{k}</dt>
      <dd className="selectable-text text-[16px] text-white/80 leading-snug [overflow-wrap:anywhere]">{children}</dd>
    </>
  )
}

export function SessionRow({ s, machine, now, onDismiss, name, extra }: {
  s: AgentSession
  machine: MachineView | undefined
  now: number
  onDismiss: (key: string) => Promise<void>
  /** What to call it instead of its own title: a project thread's row uses the thread's. */
  name?: string
  /** Shown when open, above the plain facts: what the caller knows that the session does not. */
  extra?: React.ReactNode
}) {
  const [open, setOpen] = useState(false)
  const [showDone, setShowDone] = useState(false)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const running = s.subagents.filter(a => a.state === 'running')
  const done = s.subagents.filter(a => a.state === 'done')
  const wants = s.state === 'waiting' || s.state === 'error'
  const turn = s.state === 'idle' && !s.quiet && s.known
  const where = placeName(s)
  const source = sourceWords(s)
  const detail = detailLine(s)
  const title = name?.trim() || sessionTitle(s, now)
  const last = s.lastActivity

  const dismiss = async () => {
    setBusy(true); setErr(null)
    try { await onDismiss(s.key) } catch (e) { setErr(messageOf(e)) }
    setBusy(false)
  }

  return (
    <li className="rounded-2xl border"
        style={wants
          ? { borderColor: `${AGENTS_ACCENT}99`, background: `${AGENTS_ACCENT}14`, boxShadow: `0 0 20px ${AGENTS_ACCENT}26` }
          : { borderColor: 'rgba(255,255,255,0.1)', background: 'rgba(255,255,255,0.04)' }}>
      <button type="button" onClick={() => setOpen(v => !v)} aria-expanded={open}
        className={`w-full p-4 flex items-start gap-3 text-left ${s.quiet || s.state === 'ended' || !s.known ? 'opacity-60' : ''}`}>
        <span className={`mt-[7px] w-3 h-3 rounded-full shrink-0 ${s.state === 'working' && !s.quiet ? 'animate-pulse' : ''}`}
              style={{ background: s.known ? STATE_DOT[s.state] : STATE_DOT.ended }} />
        <span className="min-w-0 flex-1 flex flex-col gap-1">
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
            <span className="text-[18px] font-semibold leading-snug text-white [overflow-wrap:anywhere]">{title}</span>
            <Chip><PlaceIcon name={where} />{where}</Chip>
            {source && source !== where ? <Chip>{source}</Chip> : null}
            {running.length > 0 ? <Chip>{running.length} subagent{running.length === 1 ? '' : 's'}</Chip> : null}
          </span>
          <span className={`text-[16px] leading-snug line-clamp-3 tabular-nums [overflow-wrap:anywhere] ${wants || turn ? 'font-semibold' : 'text-white/75'}`}
                style={wants ? { color: WANTS } : turn ? { color: YOUR_TURN } : undefined}>
            {stateLine(s, now)}
          </span>
          {detail ? <span className="text-[16px] leading-snug text-white/55 line-clamp-2 [overflow-wrap:anywhere]">{detail}</span> : null}
        </span>
        <span className="mt-1"><Chevron open={open} /></span>
      </button>

      {open && (
        <div className="px-4 pb-4 sm:pl-10 flex flex-col gap-4">
          {s.log > 0
            ? <Conversation sessionKey={s.key} now={now} />
            : (
              <p className="text-[16px] leading-snug text-white/55">
                {machine?.status.prompts === true
                  ? 'Nothing of this conversation has been heard yet.'
                  : where === 'Cloud'
                    ? 'This cloud session does not send its prompts here, so there is no conversation to show.'
                    : `${where} keeps prompts on the computer, so there is no conversation to show.`}
              </p>
            )}

          {(running.length > 0 || done.length > 0) && (
            <div className="pl-3 border-l" style={{ borderColor: `${AGENTS_ACCENT}40` }}>
              {running.length > 0 && <ul>{running.map(a => <SubagentRow key={a.id} a={a} now={now} />)}</ul>}
              {done.length > 0 && (
                <>
                  <button type="button" onClick={() => setShowDone(v => !v)} aria-expanded={showDone} className={LINK_BTN}>
                    <Chevron open={showDone} size={18} />
                    {done.length} finished subagent{done.length === 1 ? '' : 's'}
                  </button>
                  {showDone && <ul>{done.map(a => <SubagentRow key={a.id} a={a} now={now} />)}</ul>}
                </>
              )}
            </div>
          )}

          {extra}

          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 items-baseline">
            {s.cwd && <Fact k="Folder"><span className="font-mono text-[15px]">{s.cwd}</span></Fact>}
            <Fact k="Runs on">{[where, source !== where ? source : ''].filter(Boolean).join(' · ')}</Fact>
            {s.model && <Fact k="Model">{s.model.replace(/^claude-/, '')}</Fact>}
            {s.permissionMode && <Fact k="Permission mode">{s.permissionMode}</Fact>}
            <Fact k="Started">{clock(s.startedAt, now)} ({agoWords(now - s.startedAt)})</Fact>
            <Fact k="Prompts">{s.turns}</Fact>
            <Fact k="Tool calls">{s.tools}</Fact>
            {last && (
              <Fact k="Last step">
                {last.label ? `${last.tool} · ${last.label}` : last.tool}
                {last.endedAt ? `, finished ${agoWords(now - last.endedAt)}` : ', still running'}
              </Fact>
            )}
            {s.backgroundTasks > 0 && <Fact k="Background tasks">{s.backgroundTasks}</Fact>}
            {s.state === 'ended' && s.endReason ? <Fact k="Ended">{s.endReason}</Fact> : null}
          </dl>

          <div className="flex flex-col items-start gap-1.5">
            <button type="button" onClick={() => void dismiss()} disabled={busy} className={QUIET_BTN}>
              <X size={17} />Dismiss
            </button>
            <p className="text-[14px] leading-snug text-white/45">Takes it off this screen. It comes back if it reports again.</p>
            {err && <Problem>{err}</Problem>}
          </div>
        </div>
      )}
    </li>
  )
}

// ── by project ──────────────────────────────────────────────────────────────

export function SessionsSection({ view, now, onDismiss, hide, filter }: {
  view: AgentsView
  now: number
  onDismiss: (key: string) => Promise<void>
  /** Sessions drawn elsewhere on the panel: a project thread's row. */
  hide?: Set<string>
  /** The Now tab's tile: only the rows that ask this of the person. */
  filter?: FocusFilter
}) {
  const projects = byProject(view, hide)
    .map(p => ({ ...p, sessions: p.sessions.filter(s => passes(sessionFocus(s), filter ?? 'all')) }))
    .filter(p => p.sessions.length > 0)
  if (projects.length === 0) return null
  return (
    <>
      {projects.map(p => (
        <section key={p.project} className="flex flex-col gap-2">
          <h3 className="flex items-center gap-2 px-1 text-[16px] font-semibold text-white/80">
            <Folder size={18} className="shrink-0 text-white/50" aria-hidden />
            <span className="min-w-0 [overflow-wrap:anywhere]">{p.project}</span>
            <span className="ml-auto shrink-0 text-[14px] font-normal tabular-nums text-white/50">
              {[p.waiting ? `${p.waiting} need${p.waiting === 1 ? 's' : ''} you` : '', p.yourTurn ? `${p.yourTurn} your turn` : '', p.working ? `${p.working} working` : '']
                .filter(Boolean).join(' · ') || `${p.sessions.length} open`}
            </span>
          </h3>
          <ul className="flex flex-col gap-2">
            {p.sessions.map(s => (
              <SessionRow key={s.key} s={s} now={now} onDismiss={onDismiss}
                machine={view.machines.find(m => m.machine === s.machine)} />
            ))}
          </ul>
        </section>
      ))}
    </>
  )
}

// ── ended in the last day ───────────────────────────────────────────────────

const ENDED_SHOWN = 5

/** Sessions with a conversation log that are no longer on the board. */
export function EndedSection({ logs, hide, now }: {
  logs: LogSummary[]
  /** Keys shown elsewhere: on the board, or as a chat's own session. */
  hide: Set<string>
  now: number
}) {
  const [open, setOpen] = useState<string | null>(null)
  const [all, setAll] = useState(false)
  const [gone, setGone] = useState<string[]>([])
  const [err, setErr] = useState<string | null>(null)
  const ended = logs.filter(l => !hide.has(l.key) && !gone.includes(l.key))
  if (ended.length === 0) return null
  const shown = all ? ended : ended.slice(0, ENDED_SHOWN)

  return (
    <section className="flex flex-col gap-2">
      <SectionTitle>Ended in the last day</SectionTitle>
      <ul className="flex flex-col rounded-2xl bg-white/[0.03] border border-hairline divide-y divide-white/10">
        {shown.map(l => {
          const isOpen = open === l.key
          const where = machineName(l.machine)
          return (
            <li key={l.key}>
              <button type="button" onClick={() => { setErr(null); setOpen(isOpen ? null : l.key) }} aria-expanded={isOpen}
                className="w-full min-h-14 px-4 py-3 flex items-start gap-3 text-left">
                <span className="min-w-0 flex-1 flex flex-col gap-0.5">
                  <span className="text-[17px] font-semibold text-white/90 leading-snug [overflow-wrap:anywhere]">
                    {l.title?.trim() || `${l.project || 'No folder'} · last heard ${clock(l.lastAt, now)}`}
                  </span>
                  <span className="text-[14px] text-white/50 leading-snug tabular-nums [overflow-wrap:anywhere]">
                    {[l.title?.trim() ? l.project || 'No folder' : '', where, `${l.count} message${l.count === 1 ? '' : 's'}`, agoWords(now - l.lastAt)].filter(Boolean).join(' · ')}
                  </span>
                  {!isOpen && l.latest?.text ? (
                    <span className="text-[16px] text-white/55 leading-snug line-clamp-2 [overflow-wrap:anywhere]">
                      {l.latest.role === 'you' ? 'Asked: ' : ''}{l.latest.text}
                    </span>
                  ) : null}
                </span>
                <span className="mt-1"><Chevron open={isOpen} /></span>
              </button>
              {isOpen && (
                <div className="px-4 pb-4 flex flex-col gap-3">
                  <Conversation sessionKey={l.key} now={now} />
                  <div className="flex flex-col items-start gap-1.5">
                    <TwoTap label="Remove" confirm="Really remove?" icon={<Trash2 size={16} />} onError={setErr}
                      onConfirm={async () => { await removeAgentLog(l.key); setGone(g => [...g, l.key]); setOpen(null) }} />
                    {err && <Problem>{err}</Problem>}
                  </div>
                </div>
              )}
            </li>
          )
        })}
      </ul>
      {ended.length > shown.length && (
        <button type="button" onClick={() => setAll(true)} className={`${QUIET_BTN} self-start`}>
          Show all {ended.length}
        </button>
      )}
    </section>
  )
}
