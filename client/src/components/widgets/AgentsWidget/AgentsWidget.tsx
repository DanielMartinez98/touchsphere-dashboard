// The Agents corner (top-right, in both modes): Claude Code sessions on every
// machine that reports, project threads in the cloud included, and the
// subagents they started, grouped by the project (folder) they work in.
//
// The pill answers the walking-past question in this order: something wants
// you (a solid orange bar, the one solid fill on the screen, naming the first
// one), else how much is running, else "All quiet" or "Not set up".
//
// The data is the server's (/api/agents, fed by Claude Code hooks through
// scripts/agents/agents-report.cjs); every label in it is text a model wrote
// on another machine, so it is only ever rendered as text.

import { useEffect, useState } from 'react'
import { Check, ChevronDown, ChevronRight, Cloud, Copy, Folder, Laptop, MessageSquareText, Monitor, Send, X } from 'lucide-react'
import {
  AGENTS_ACCENT, ago, byProject, doingLine, elapsed, fetchAgentsSetup, needsYou, placeName, wantLine,
  type AgentSession, type AgentsSetup, type AgentsState, type AgentsView, type Subagent,
} from '../../../hooks/useAgents'
import { useClaudeJobs, usePromptLogs } from '../../../hooks/useClaudePrompts'
import { AskClaude, JobsSection, PromptList, RecentPrompts } from './ClaudeJobs'

const YOUR_TURN = '#4ade80'

const DOT: Record<AgentSession['state'], string> = {
  waiting: AGENTS_ACCENT,
  error: '#f87171',
  working: '#fdba74',
  background: '#fcd34d',
  idle: '#4ade80',
  ended: 'rgba(255,255,255,0.3)',
}

// ── the pill ────────────────────────────────────────────────────────────────

export function AgentsCollapsed({ view, error }: { view: AgentsView | null; error: string | null }) {
  const waiting = needsYou(view)
  const t = view?.totals
  return (
    <>
      <span className="text-xs font-medium uppercase tracking-[0.14em]" style={{ color: `${AGENTS_ACCENT}cc` }}>Claude</span>
      {!view ? (
        error
          ? <span className="text-sm text-ink-dim leading-tight">Server offline</span>
          : <span className="w-4 h-4 rounded-full border-2 border-white/20 animate-spin" style={{ borderTopColor: AGENTS_ACCENT }} />
      ) : waiting.length > 0 ? (
        <>
          <span className="self-stretch -mx-1 rounded-xl px-3 py-1.5 text-black font-bold text-[17px] leading-tight text-right agents-needs"
                style={{ background: AGENTS_ACCENT }}>
            {waiting.length} need{waiting.length === 1 ? 's' : ''} you
          </span>
          <span className="text-[13px] text-white/70 leading-tight text-right line-clamp-2">
            {waiting[0].title ?? waiting[0].project} · {waiting[0].project && waiting[0].title ? `${waiting[0].project} · ` : ''}{placeName(waiting[0])}
          </span>
        </>
      ) : t && t.working > 0 ? (
        <>
          <span className="flex items-baseline gap-2">
            <span className="text-2xl font-bold font-display tabular-nums text-white leading-none">{t.working}</span>
            <span className="text-sm text-ink-mid leading-none">working</span>
          </span>
          <span className="text-[13px] leading-tight tabular-nums" style={{ color: '#fdba74' }}>
            {t.subagents} subagent{t.subagents === 1 ? '' : 's'} running
          </span>
          {t.yourTurn ? <span className="text-[13px] leading-tight tabular-nums" style={{ color: YOUR_TURN }}>{t.yourTurn} your turn</span> : null}
        </>
      ) : t && t.yourTurn ? (
        <>
          <span className="flex items-baseline gap-2">
            <span className="text-2xl font-bold font-display tabular-nums leading-none" style={{ color: YOUR_TURN }}>{t.yourTurn}</span>
            <span className="text-sm text-ink-mid leading-none">your turn</span>
          </span>
          <span className="text-[13px] text-white/55 leading-tight text-right">finished, waiting for you</span>
        </>
      ) : (
        <span className="text-sm text-ink-dim leading-tight text-right">
          {view.seen || view.machines.length ? 'All quiet' : 'Not set up yet'}
        </span>
      )}
    </>
  )
}

// ── the panel ───────────────────────────────────────────────────────────────

function MachineIcon({ name, remote }: { name: string; remote: boolean }) {
  if (remote || name === 'cloud') return <Cloud size={16} />
  return /laptop|macbook|book/i.test(name) ? <Laptop size={16} /> : <Monitor size={16} />
}

function SubagentRow({ a, now }: { a: Subagent; now: number }) {
  const running = a.state === 'running'
  return (
    <li className={`flex items-start gap-2.5 py-1.5 ${running ? '' : 'opacity-50'}`}>
      <span className="mt-[7px] w-2 h-2 rounded-full shrink-0" style={{ background: running ? '#fdba74' : 'rgba(255,255,255,0.35)' }} />
      <div className="min-w-0 flex-1">
        <p className="text-[16px] leading-snug text-white/90">
          <span className="text-[12px] font-semibold uppercase tracking-wide px-1.5 py-0.5 rounded-md mr-1.5 align-[1px]"
                style={{ background: `${AGENTS_ACCENT}26`, color: '#fdba74' }}>{a.type}</span>
          {a.label ?? 'Subagent'}
        </p>
        <p className="text-[14px] text-white/50 leading-snug tabular-nums">
          {running
            ? <>{a.activity ? `${a.activity.tool}${a.activity.label ? ` · ${a.activity.label}` : ''} · ` : ''}{elapsed(now - a.startedAt)}{a.background ? ' · background' : ''}</>
            : <>Finished · {a.tools} tool call{a.tools === 1 ? '' : 's'} · {elapsed((a.endedAt ?? now) - a.startedAt)}</>}
        </p>
      </div>
    </li>
  )
}

function SessionRow({ s, now, onDismiss }: { s: AgentSession; now: number; onDismiss: () => void }) {
  const [showDone, setShowDone] = useState(false)
  const [showPrompts, setShowPrompts] = useState(false)
  const running = s.subagents.filter(a => a.state === 'running')
  const done = s.subagents.filter(a => a.state === 'done')
  const wants = s.state === 'waiting' || s.state === 'error'
  const yourTurn = s.state === 'idle' && !s.quiet
  const clock = wants
    ? `waiting ${ago(now - (s.waiting?.since ?? s.stateSince))}`
    : s.state === 'working' && s.activity ? elapsed(now - s.activity.since)
    : s.state === 'working' ? elapsed(now - s.stateSince)
    : `${ago(now - s.lastEventAt)}${ago(now - s.lastEventAt) === 'just now' ? '' : ' ago'}`
  const canDismiss = s.quiet || s.state === 'ended' || s.state === 'idle'

  return (
    <li className={`rounded-2xl border p-4 ${s.quiet || s.state === 'ended' ? 'opacity-55' : ''}`}
        style={wants
          ? { borderColor: `${AGENTS_ACCENT}99`, background: `${AGENTS_ACCENT}14`, boxShadow: `0 0 20px ${AGENTS_ACCENT}26` }
          : { borderColor: 'rgba(255,255,255,0.1)', background: 'rgba(255,255,255,0.04)' }}>
      <div className="flex items-start gap-3">
        <span className={`mt-2 w-3 h-3 rounded-full shrink-0 ${s.state === 'working' && !s.quiet ? 'animate-pulse' : ''}`} style={{ background: DOT[s.state] }} />
        <div className="min-w-0 flex-1">
          <p className="text-[18px] font-semibold leading-snug text-white break-words">
            {s.title ?? (s.remote || s.machine === 'cloud' ? 'Cloud thread' : 'Session')}
            <span className="inline-flex items-center gap-1 ml-2 align-[2px] text-[12px] font-medium px-2 py-0.5 rounded-full bg-white/10 text-white/60">
              <MachineIcon name={s.machine} remote={s.remote} />{placeName(s)}
            </span>
          </p>
          <p className={`text-[16px] leading-snug mt-0.5 break-words ${wants || yourTurn ? 'font-semibold' : 'text-white/70'}`}
             style={wants ? { color: '#ffb38f' } : yourTurn ? { color: YOUR_TURN } : undefined}>
            {wants ? wantLine(s) : doingLine(s)}
          </p>
          <p className="text-[14px] text-white/45 leading-snug mt-0.5 tabular-nums">
            {s.quiet ? `No signal for ${ago(now - s.lastEventAt)}` : clock}
            {s.turns ? ` · ${s.turns} prompt${s.turns === 1 ? '' : 's'}` : ''}
            {s.tools ? ` · ${s.tools} tool call${s.tools === 1 ? '' : 's'}` : ''}
            {s.model ? ` · ${s.model.replace(/^claude-/, '')}` : ''}
          </p>
        </div>
        {canDismiss && (
          <button type="button" onClick={onDismiss} aria-label={`Dismiss ${s.title ?? s.project}`}
            className="w-11 h-11 -mr-1 -mt-1 rounded-full bg-white/5 border border-hairline flex items-center justify-center text-white/60 active:scale-90 shrink-0">
            <X size={18} />
          </button>
        )}
      </div>
      {s.prompts ? (
        <div className="mt-1 ml-6">
          <button type="button" onClick={() => setShowPrompts(v => !v)}
            className="min-h-11 flex items-center gap-1.5 text-[14px] text-white/60 active:text-white/85">
            {showPrompts ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
            <MessageSquareText size={15} />{s.prompts === 1 ? 'The prompt' : `The ${s.prompts} prompts`}
          </button>
          {showPrompts && <PromptList sessionKey={s.key} now={now} />}
        </div>
      ) : null}
      {(running.length > 0 || done.length > 0) && (
        <div className="mt-2 ml-6 pl-3 border-l" style={{ borderColor: `${AGENTS_ACCENT}40` }}>
          {running.length > 0 && <ul>{running.map(a => <SubagentRow key={a.id} a={a} now={now} />)}</ul>}
          {done.length > 0 && (
            <>
              <button type="button" onClick={() => setShowDone(v => !v)}
                className="min-h-11 flex items-center gap-1.5 text-[14px] text-white/50 active:text-white/80">
                {showDone ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
                {done.length} finished
              </button>
              {showDone && <ul>{done.map(a => <SubagentRow key={a.id} a={a} now={now} />)}</ul>}
            </>
          )}
        </div>
      )}
    </li>
  )
}

function CopyLine({ label, text }: { label: string; text: string }) {
  const [copied, setCopied] = useState(false)
  const copy = async () => {
    try { await navigator.clipboard.writeText(text) } catch {
      const ta = document.createElement('textarea'); ta.value = text; document.body.appendChild(ta); ta.select()
      try { document.execCommand('copy') } catch { /* nothing */ } ta.remove()
    }
    setCopied(true); setTimeout(() => setCopied(false), 1800)
  }
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-[13px] uppercase tracking-widest text-white/40 font-semibold">{label}</span>
      <div className="flex items-start gap-2">
        <code className="selectable-text flex-1 min-w-0 text-[13px] leading-relaxed text-white/75 bg-black/50 border border-hairline rounded-xl p-3 break-all font-mono">{text}</code>
        <button type="button" onClick={() => void copy()} aria-label={`Copy the ${label} command`}
          className="w-12 h-12 rounded-xl bg-white/10 border border-hairline flex items-center justify-center shrink-0 active:scale-90">
          {copied ? <Check size={18} className="text-emerald-300" /> : <Copy size={18} />}
        </button>
      </div>
    </div>
  )
}

function Setup({ open }: { open: boolean }) {
  const [setup, setSetup] = useState<AgentsSetup | null>(null)
  const [err, setErr] = useState<string | null>(null)
  useEffect(() => {
    if (!open || setup) return
    let cancelled = false
    fetchAgentsSetup().then(s => { if (!cancelled) setSetup(s) }).catch((e: Error) => { if (!cancelled) setErr(e.message) })
    return () => { cancelled = true }
  }, [open, setup])
  if (!open) return null
  return (
    <div className="flex flex-col gap-4">
      <p className="text-[16px] text-white/65 leading-relaxed">
        Run this once on each computer that uses Claude Code. It adds a few hooks to Claude Code's settings
        (your own are kept, with a backup beside them) that report each session's state here: the project,
        the tool it is using, what it is waiting for, and the prompts typed into it. It also lets this screen send
        prompts to Claude Code there (Ask Claude). Commands and file contents never leave the computer. To keep
        a computer's prompts on it, or stop this screen sending it prompts, set "prompts" or "run" to false in
        .touchsphere\agents.json in its home folder.
      </p>
      {err && <p className="text-[15px] text-red-300">Could not read the setup: {err}</p>}
      {setup && (
        <>
          <CopyLine label="Windows (PowerShell)" text={setup.windows} />
          <CopyLine label="Mac or Linux" text={setup.unix} />
          <p className="text-[14px] text-white/45 leading-relaxed">
            Needs Node (Claude Code already has it). New sessions start reporting; sessions already open report from their next restart.
          </p>
        </>
      )}
    </div>
  )
}

export function AgentsExpanded({ agents }: { agents: AgentsState }) {
  const { view, error, now, dismiss, forget } = agents
  const [showSetup, setShowSetup] = useState(false)
  const machines = view?.machines ?? []
  const empty = machines.length === 0
  const projects = byProject(view)
  const t = view?.totals
  const waiting = needsYou(view)
  const claude = useClaudeJobs(true)
  const promptLogs = usePromptLogs(true)
  const [asking, setAsking] = useState(false)
  const liveKeys = new Set(machines.flatMap(m => m.sessions.map(s => s.key)))

  return (
    <div className="relative flex flex-col gap-4 p-4 pt-20 w-full max-w-[900px] mx-auto">
      <header className="flex items-end gap-3 px-1">
        <div className="min-w-0">
          <span className="text-[13px] font-semibold uppercase tracking-[0.18em]" style={{ color: AGENTS_ACCENT }}>Claude agents</span>
          <h2 className="text-[26px] font-bold font-display text-white leading-tight">
            {!view ? (error ? 'Server offline' : 'Loading…')
              : waiting.length ? `${waiting.length} need${waiting.length === 1 ? 's' : ''} you`
              : t && t.yourTurn ? `${t.yourTurn} waiting for your reply`
              : t && t.working ? `${t.working} working`
              : empty ? (view.seen ? 'All quiet' : 'Not set up yet') : 'All quiet'}
          </h2>
        </div>
        {!asking && (
          <button type="button" onClick={() => setAsking(true)}
            className="ml-auto min-h-12 px-4 rounded-full font-semibold text-[15px] text-black flex items-center gap-2 active:scale-95 shrink-0"
            style={{ background: AGENTS_ACCENT }}>
            <Send size={17} />Ask Claude
          </button>
        )}
      </header>

      {asking && <AskClaude runners={claude.runners} now={now} onSend={claude.create} onClose={() => setAsking(false)} />}
      <JobsSection jobs={claude.jobs} now={now} onCancel={id => void claude.cancel(id)} onRemove={id => void claude.remove(id)} />

      {t && projects.length > 0 && (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          {([['Need you', t.waiting, AGENTS_ACCENT], ['Your turn', t.yourTurn ?? 0, YOUR_TURN], ['Working', t.working, '#fdba74'], ['Subagents', t.subagents, '#fcd34d']] as const).map(([label, n, c]) => (
            <div key={label} className="rounded-2xl bg-white/5 border border-hairline px-3 py-2.5">
              <span className="block text-[28px] font-bold font-display tabular-nums leading-none" style={{ color: n ? c : 'rgba(255,255,255,0.35)' }}>{n}</span>
              <span className="block text-[14px] text-white/55 mt-1">{label}</span>
            </div>
          ))}
        </div>
      )}

      {projects.map(p => (
        <section key={p.project} className="flex flex-col gap-2">
          <h3 className="flex items-center gap-2 px-1 text-[15px] font-semibold text-white/80">
            <Folder size={17} className="text-white/50" />
            <span className="min-w-0 break-words">{p.project}</span>
            <span className="ml-auto shrink-0 text-[13px] font-normal tabular-nums text-white/45">
              {[p.waiting ? `${p.waiting} need${p.waiting === 1 ? 's' : ''} you` : '', p.yourTurn ? `${p.yourTurn} your turn` : '', p.working ? `${p.working} working` : '']
                .filter(Boolean).join(' · ') || `${p.sessions.length} session${p.sessions.length === 1 ? '' : 's'}`}
            </span>
          </h3>
          <ul className="flex flex-col gap-2">
            {p.sessions.map(s => <SessionRow key={s.key} s={s} now={now} onDismiss={() => void dismiss(s.key)} />)}
          </ul>
        </section>
      ))}

      <RecentPrompts logs={promptLogs} liveKeys={liveKeys} now={now} />

      {machines.length > 0 && (
        <section className="flex flex-col gap-1.5">
          <h3 className="px-1 text-[13px] uppercase tracking-widest text-white/40 font-semibold">Reporting</h3>
          <ul className="flex flex-col rounded-2xl bg-white/[0.03] border border-hairline divide-y divide-white/5">
            {machines.map(m => (
              <li key={m.machine} className="flex items-center gap-2.5 px-4 min-h-12">
                <MachineIcon name={m.machine} remote={m.sessions.some(s => s.remote)} />
                <span className="text-[15px] text-white/75">{m.machine === 'cloud' ? 'Cloud (project threads, claude.ai/code)' : m.machine}</span>
                <span className="ml-auto text-[13px] text-white/40 tabular-nums">
                  {m.sessions.length ? `${m.sessions.length} session${m.sessions.length === 1 ? '' : 's'} · ` : 'no session open · '}
                  {ago(now - m.lastEventAt)}{ago(now - m.lastEventAt) === 'just now' ? '' : ' ago'}
                </span>
                {m.sessions.length === 0 && (
                  <button type="button" onClick={() => void forget(m.machine)} aria-label={`Forget ${m.machine}`}
                    className="shrink-0 min-h-10 px-3 rounded-full bg-white/5 border border-hairline text-[13px] text-white/60">
                    Forget
                  </button>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      {view && empty && !showSetup && (
        <p className="text-[16px] text-white/55 leading-relaxed px-1">
          {view.seen
            ? 'No Claude Code session has reported in the last few hours.'
            : 'No computer is reporting yet. Connect one below and its Claude Code sessions, and the subagents they start, appear here as they work.'}
        </p>
      )}

      <section className="rounded-2xl bg-white/[0.03] border border-hairline">
        <button type="button" onClick={() => setShowSetup(v => !v)}
          className="w-full min-h-14 px-4 flex items-center gap-2 text-[16px] font-semibold text-white/80">
          {showSetup || (view && empty && !view.seen) ? <ChevronDown size={18} /> : <ChevronRight size={18} />}
          Connect a computer
        </button>
        <div className="px-4 pb-4">
          <Setup open={showSetup || (!!view && empty && !view.seen)} />
        </div>
      </section>
    </div>
  )
}
