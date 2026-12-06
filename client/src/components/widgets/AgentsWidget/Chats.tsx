// "Chats from this screen": what was sent to Claude Code from the dashboard
// (typed or said above, a reply, "Have Claude look at it" on a download, the
// voice assistant) and what came back, one card per conversation.
//
// A card reads top to bottom as the conversation went: what was asked, then
// Claude's side of that turn — writing, waiting for its computer, working
// (with the step it is on), the answer, or the reason it failed — and under
// the newest turn the things a finger can do about it: reply, stop, copy,
// remove. The newest chat is open, and so is any chat with an outcome nobody
// has read; the rest are one line each.
//
// Requests, prompts, steps and answers are all text someone or a model wrote.
// They are rendered as text, never as markup.

import { useEffect, useRef, useState } from 'react'
import { Loader2, RotateCcw, Send, Square, Trash2 } from 'lucide-react'
import { TouchInput } from '../../TouchInput'
import {
  AGENTS_ACCENT, FAILED, WORKING, YOUR_TURN, agoWords, clock, elapsed, machineFacts, took,
  type MachineView,
} from '../../../hooks/useAgents'
import {
  cancelChat, fetchWholeJob, jobIsLive, markChatSeen, removeChat, replyToChat, retryChat,
  type Chat, type ClaudeJob, type JobState,
} from '../../../hooks/useClaudeChats'
import { Chevron, ClampText, CopyButton, Problem, SectionTitle, TwoTap } from './parts'
import { lastSeg, messageOf } from './util'

const FIRST = 6

const STATE_COLOR: Record<JobState, string> = {
  writing: WORKING, queued: '#fcd34d', running: WORKING, done: YOUR_TURN, failed: FAILED, cancelled: 'rgba(255,255,255,0.4)',
}
const STATE_SHORT: Record<JobState, string> = {
  writing: 'Writing the prompt', queued: 'Waiting', running: 'Working', done: 'Answered', failed: 'Failed', cancelled: 'Stopped',
}

const QUIET_BTN = 'min-h-11 px-4 rounded-full bg-white/5 border border-hairline text-[15px] text-white/75 flex items-center gap-2 active:scale-95 disabled:opacity-50'
const TURN_LABEL = 'text-[14px] uppercase tracking-[0.12em] font-semibold tabular-nums'

/** Call `fire` once the element has been on screen for `ms` without a break. */
function useShownFor(ref: React.RefObject<HTMLElement | null>, active: boolean, ms: number, fire: () => void): void {
  const latest = useRef(fire)
  useEffect(() => { latest.current = fire })
  useEffect(() => {
    const el = ref.current
    if (!active || !el || typeof IntersectionObserver === 'undefined') return
    let timer = 0
    const io = new IntersectionObserver(entries => {
      window.clearTimeout(timer)
      if (entries.some(e => e.isIntersecting)) {
        timer = window.setTimeout(() => { if (document.visibilityState === 'visible') latest.current() }, ms)
      }
    }, { rootMargin: '-64px 0px -64px 0px' })
    io.observe(el)
    return () => { io.disconnect(); window.clearTimeout(timer) }
  }, [ref, active, ms])
}

/** All of an answer: what the list sent when that is everything, else the whole job. */
async function wholeAnswer(job: ClaudeJob): Promise<string> {
  const have = job.result ?? ''
  if ((job.resultLength ?? 0) <= have.length) return have
  return (await fetchWholeJob(job.id)).result ?? have
}

/** The quiet line under an answer: where it ran and what it cost. */
function metaLine(job: ClaudeJob): string {
  const parts = [job.machine, job.project || (job.cwd ? lastSeg(job.cwd) : 'Home folder')]
  if (job.endedAt && job.startedAt) parts.push(`took ${took(job.endedAt - job.startedAt)}`)
  const steps = job.progress?.steps || job.turns || 0
  if (steps) parts.push(`${steps} step${steps === 1 ? '' : 's'}`)
  if (job.costUsd) parts.push(`≈ $${job.costUsd.toFixed(2)}`)
  return parts.join(' · ')
}

// ── one turn ────────────────────────────────────────────────────────────────

function Turn({ job, newest, machine, now, onError }: {
  job: ClaudeJob
  /** The last turn of its chat: the only one that can be sent again. */
  newest: boolean
  machine: MachineView | undefined
  now: number
  onError: (message: string | null) => void
}) {
  const [whole, setWhole] = useState<ClaudeJob | null>(null)
  const [loading, setLoading] = useState(false)
  const [wholeErr, setWholeErr] = useState<string | null>(null)
  const [showPrompt, setShowPrompt] = useState(false)
  const [retrying, setRetrying] = useState(false)

  // A whole copy fetched while the job was still running says nothing of how it ended.
  const full = whole && whole.state === job.state ? whole : null
  const loadWhole = () => {
    if (full || loading) return
    setLoading(true); setWholeErr(null)
    fetchWholeJob(job.id)
      .then(setWhole)
      .catch((e: unknown) => setWholeErr(messageOf(e)))
      .finally(() => setLoading(false))
  }
  const retry = async () => {
    setRetrying(true); onError(null)
    try { await retryChat(job.id) } catch (e) { onError(messageOf(e)) }
    setRetrying(false)
  }

  const answer = full?.result ?? job.result ?? ''
  const cut = (job.resultLength ?? 0) > answer.length
  const p = job.progress
  const ran = job.state === 'done' || job.state === 'failed' || (job.state === 'cancelled' && !!job.startedAt)
  // The prompt is worth a look only when it is not simply the words above it.
  const hasPrompt = !!(job.writtenBy || job.preset || job.why || job.source === 'preset')

  return (
    <li className="flex flex-col gap-2.5">
      <div className="flex flex-col gap-1">
        <span className={`${TURN_LABEL} text-white/50`}>
          {job.source === 'voice' ? 'You said' : 'You'} · {clock(job.createdAt, now)}
        </span>
        <ClampText text={job.request} lines={6} className="text-[17px] leading-snug text-white" />
      </div>

      <div className="rounded-xl bg-black/30 border border-hairline p-3.5 flex flex-col gap-2">
        <span className={TURN_LABEL} style={{ color: AGENTS_ACCENT }}>Claude</span>

        {job.state === 'writing' && (
          <p className="flex items-center gap-2 text-[16px] text-white/80">
            <Loader2 size={17} className="animate-spin shrink-0" />Writing the prompt…
          </p>
        )}

        {job.state === 'queued' && (
          <p className="text-[16px] leading-snug text-white/80 tabular-nums [overflow-wrap:anywhere]">
            {machine && !machine.status.listening
              ? `${job.machine} is off or asleep (${machineFacts(machine, now).heard}). It starts when it is back.`
              : machine?.status.busy && machine.status.busy !== job.id
                ? `${job.machine} is busy with another chat. This one starts after it.`
                : `Waiting for ${job.machine} to pick it up · ${elapsed(now - job.createdAt)}`}
          </p>
        )}

        {job.state === 'running' && (
          <>
            <p className="flex items-center gap-2 text-[16px] font-semibold tabular-nums" style={{ color: WORKING }}>
              <span className="w-2.5 h-2.5 rounded-full shrink-0 animate-pulse" style={{ background: WORKING }} />
              Claude is working{p?.steps ? ` · step ${p.steps}` : ''} · {elapsed(now - (job.startedAt ?? job.createdAt))}
            </p>
            {p?.step && <p className="text-[16px] leading-snug text-white/85 [overflow-wrap:anywhere]">{p.step}</p>}
            {p?.text && (
              <p className="selectable-text line-clamp-2 border-l-2 pl-3 text-[16px] leading-snug text-white/60 [overflow-wrap:anywhere]"
                 style={{ borderColor: `${AGENTS_ACCENT}66` }}>
                {p.text}
              </p>
            )}
          </>
        )}

        {job.state === 'failed' && (
          <Problem>{job.error ?? 'It failed, and the computer did not say why.'}</Problem>
        )}
        {job.state === 'cancelled' && <p className="text-[16px] text-white/60">Stopped</p>}

        {(job.state === 'done' || job.state === 'failed') && answer && (
          <ClampText text={answer} lines={12} more={cut} onShowAll={cut ? loadWhole : undefined}
            className="text-[17px] leading-relaxed text-white/90" />
        )}
        {job.state === 'done' && !answer && <p className="text-[16px] text-white/60">Claude finished without writing an answer.</p>}
        {loading && !showPrompt && <p className="text-[15px] text-white/50">Loading the rest…</p>}
        {wholeErr && !showPrompt && <Problem>{wholeErr}</Problem>}

        {ran && (
          <p className="text-[14px] leading-snug text-white/45 tabular-nums [overflow-wrap:anywhere]">
            {metaLine(job)}
            {job.denials ? `. ${job.denials === 1 ? '1 step was refused because nobody could approve it' : `${job.denials} steps were refused because nobody could approve them`}.` : ''}
          </p>
        )}

        {job.state === 'failed' && newest && (
          <button type="button" onClick={() => void retry()} disabled={retrying}
            className="self-start min-h-11 px-4 rounded-full font-semibold text-[15px] text-black flex items-center gap-2 active:scale-95 disabled:opacity-50"
            style={{ background: AGENTS_ACCENT }}>
            {retrying ? <Loader2 size={17} className="animate-spin" /> : <RotateCcw size={17} />}Send again
          </button>
        )}

        {hasPrompt && (
          <>
            <button type="button" aria-expanded={showPrompt}
              onClick={() => { if (!showPrompt) loadWhole(); setShowPrompt(v => !v) }}
              className="self-start min-h-11 flex items-center gap-1.5 text-[15px] text-white/60 active:text-white/85 text-left">
              <Chevron open={showPrompt} size={18} />
              The prompt Claude was sent{job.writtenBy ? ` (written by ${job.writtenBy})` : ''}
            </button>
            {showPrompt && (
              <div className="flex flex-col gap-1.5">
                {job.why && <p className="text-[15px] leading-snug text-white/55 [overflow-wrap:anywhere]">{job.why}</p>}
                {whole?.prompt
                  ? <ClampText text={whole.prompt} lines={10} className="text-[16px] leading-relaxed text-white/75" />
                  : loading ? <p className="text-[15px] text-white/50">Loading…</p>
                  : wholeErr ? <Problem>{wholeErr}</Problem>
                  : <p className="text-[15px] text-white/50">{job.state === 'writing' ? 'Still being written.' : 'Nothing was kept of it.'}</p>}
              </div>
            )}
          </>
        )}
      </div>
    </li>
  )
}

// ── reply ───────────────────────────────────────────────────────────────────

function Reply({ job, onError }: { job: ClaudeJob; onError: (message: string | null) => void }) {
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const send = async () => {
    const t = text.trim()
    if (!t || busy) return
    setBusy(true); onError(null)
    try { await replyToChat(job.id, t); setText('') } catch (e) { onError(messageOf(e)) }
    setBusy(false)
  }
  return (
    <div className="flex items-end gap-2">
      <TouchInput value={text} onChange={setText} multiline rows={1} ariaLabel="Reply to Claude"
        placeholder="Reply to continue this conversation…"
        className="flex-1 min-w-0 rounded-xl bg-black/40 border border-hairline px-3.5 py-3 text-[17px] leading-snug text-white placeholder:text-white/40" />
      <button type="button" onClick={() => void send()} disabled={busy || !text.trim()} aria-label="Send the reply"
        className="shrink-0 min-h-12 px-4 rounded-xl font-bold text-[16px] text-black flex items-center gap-2 disabled:opacity-40 active:scale-95"
        style={{ background: AGENTS_ACCENT }}>
        {busy ? <Loader2 size={18} className="animate-spin" /> : <Send size={18} />}Send
      </button>
    </div>
  )
}

// ── one chat ────────────────────────────────────────────────────────────────

function ChatCard({ chat, open, onToggle, onPin, machines, now }: {
  chat: Chat
  open: boolean
  onToggle: () => void
  /** Keep it open: it was read, and a card that folds itself away while being read is a card that vanished. */
  onPin: () => void
  machines: MachineView[]
  now: number
}) {
  const [err, setErr] = useState<string | null>(null)
  const [stopping, setStopping] = useState(false)
  const card = useRef<HTMLLIElement | null>(null)
  const { newest } = chat
  const unseen = chat.unseen.length > 0
  const machine = machines.find(m => m.machine === newest.machine)
  const live = jobIsLive(newest)

  // Read = open and on screen for a moment. Marking it is not something the
  // finger did, so a refusal has nowhere to be said and it stays unread.
  useShownFor(card, open && unseen, 1500, () => {
    onPin()
    for (const j of chat.unseen) markChatSeen(j.id).catch(() => { /* still unread; the next look tries again */ })
  })

  const stop = async () => {
    setStopping(true); setErr(null)
    try { await cancelChat(newest.id) } catch (e) { setErr(messageOf(e)) }
    setStopping(false)
  }

  const dot = (
    <span className={`block w-3 h-3 rounded-full shrink-0 ${live ? 'animate-pulse' : ''}`}
          style={{ background: STATE_COLOR[newest.state], boxShadow: unseen ? `0 0 0 4px ${STATE_COLOR[newest.state]}33` : undefined }} />
  )

  if (!open) {
    return (
      <li ref={card} className="rounded-2xl border border-hairline bg-white/[0.03]">
        <button type="button" onClick={onToggle} aria-expanded={false} className="w-full min-h-14 px-4 py-2 flex items-center gap-3 text-left">
          {dot}
          <span className={`min-w-0 flex-1 truncate text-[16px] ${unseen ? 'font-semibold text-white' : 'text-white/85'}`}>{chat.title}</span>
          <span className="shrink-0 text-[14px] text-white/50 tabular-nums">{STATE_SHORT[newest.state]}{live ? '' : ` · ${agoWords(now - chat.at)}`}</span>
          <Chevron open={false} />
        </button>
      </li>
    )
  }

  const answered = [...chat.jobs].reverse().find(j => j.result)
  const cannotReply = !live && !newest.canReply && machine && !machine.status.canRun
    ? `Replying is not possible right now: ${machine.status.problem ?? machine.status.why ?? `${newest.machine} cannot run a chat.`}`
    : null

  return (
    <li ref={card} className="rounded-2xl border bg-white/[0.04]"
        style={{ borderColor: unseen ? `${STATE_COLOR[newest.state]}80` : 'rgba(255,255,255,0.12)' }}>
      <button type="button" onClick={onToggle} aria-expanded className="w-full min-h-14 px-4 pt-3.5 pb-2 flex items-start gap-3 text-left">
        <span className="mt-[7px] shrink-0">{dot}</span>
        <span className="min-w-0 flex-1">
          <span className="block text-[18px] font-semibold text-white leading-snug [overflow-wrap:anywhere]">{chat.title}</span>
          <span className="block text-[14px] text-white/50 leading-snug tabular-nums [overflow-wrap:anywhere]">
            {newest.machine} · {newest.project || (newest.cwd ? lastSeg(newest.cwd) : 'Home folder')} · {STATE_SHORT[newest.state].toLowerCase()}{live ? '' : ` ${agoWords(now - chat.at)}`}
          </span>
        </span>
        <Chevron open />
      </button>

      <ol className="px-4 pt-1 flex flex-col gap-5">
        {chat.jobs.map(j => (
          <Turn key={j.id} job={j} newest={j.id === newest.id} now={now} onError={setErr}
            machine={machines.find(m => m.machine === j.machine)} />
        ))}
      </ol>

      <div className="px-4 pt-3 pb-4 flex flex-col gap-3">
        {newest.canReply && <Reply job={newest} onError={setErr} />}
        {cannotReply && <p className="text-[15px] leading-snug text-amber-200/85 [overflow-wrap:anywhere]">{cannotReply}</p>}
        <div className="flex flex-wrap items-center gap-2">
          {live && (
            <button type="button" onClick={() => void stop()} disabled={stopping || newest.stopping} className={QUIET_BTN}>
              {stopping || newest.stopping ? <Loader2 size={17} className="animate-spin" /> : <Square size={15} />}
              {newest.stopping ? 'Stopping…' : 'Stop'}
            </button>
          )}
          {answered && <CopyButton text={() => wholeAnswer(answered)} label="Copy Claude's answer" onError={setErr} />}
          <TwoTap label="Remove" confirm="Really remove?" icon={<Trash2 size={16} />} onConfirm={() => removeChat(chat)} onError={setErr} />
        </div>
        {err && <Problem>{err}</Problem>}
      </div>
    </li>
  )
}

// ── the list ────────────────────────────────────────────────────────────────

export function ChatsSection({ chats, error, onRetry, machines, now }: {
  chats: Chat[]
  /** Why the list could not be read, in the server's words. */
  error: string | null
  onRetry: () => void
  machines: MachineView[]
  now: number
}) {
  const [shown, setShown] = useState(FIRST)
  // What a finger (or a read) decided; without an entry a chat is open when it
  // is the newest or has an outcome nobody has read.
  const [open, setOpen] = useState<Record<string, boolean>>({})
  if (chats.length === 0 && !error) return null

  const newestId = chats[0]?.id
  const isOpen = (c: Chat) => open[c.id] ?? (c.id === newestId || c.unseen.length > 0)
  const older = chats.length - shown

  return (
    <section className="flex flex-col gap-2">
      <SectionTitle>Chats from this screen</SectionTitle>
      {error && (
        <div className="flex flex-col items-start gap-1 px-1">
          <Problem>Could not read the chats. {error}</Problem>
          <button type="button" onClick={onRetry} className={QUIET_BTN}>Try again</button>
        </div>
      )}
      <ul className="flex flex-col gap-2">
        {chats.slice(0, shown).map(c => (
          <ChatCard key={c.id} chat={c} open={isOpen(c)} machines={machines} now={now}
            onToggle={() => setOpen(o => ({ ...o, [c.id]: !isOpen(c) }))}
            onPin={() => setOpen(o => (o[c.id] === undefined ? { ...o, [c.id]: true } : o))} />
        ))}
      </ul>
      {older > 0 && (
        <button type="button" onClick={() => setShown(n => n + FIRST)} className={`${QUIET_BTN} self-start`}>
          Show older ({older})
        </button>
      )}
    </section>
  )
}
