// The Claude corner's "send" half: Ask Claude (a prompt to Claude Code on one
// of the computers), the jobs it started with their answers, and the prompts
// each session was given (open, or ended in the last day).
//
// Everything shown here is text: a request someone typed, a prompt a model
// wrote, an answer Claude wrote. It is rendered as text and never as markup.

import { useMemo, useState } from 'react'
import { Check, ChevronDown, ChevronRight, Copy, Loader2, Mic, Send, Square, Trash2, X } from 'lucide-react'
import { TouchInput } from '../../TouchInput'
import { useVoiceCapture } from '../../../hooks/useVoiceCapture'
import { AGENTS_ACCENT, ago } from '../../../hooks/useAgents'
import {
  usePromptLog, type ClaudeJob, type NewJob, type PromptLogSummary, type Runner,
} from '../../../hooks/useClaudePrompts'

const MACHINE_KEY = 'agents.jobMachine'
const WRITE_KEY = 'agents.jobWrite'

const lastSeg = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p

function CopyButton({ text, label }: { text: string; label: string }) {
  const [done, setDone] = useState(false)
  const copy = async () => {
    try { await navigator.clipboard.writeText(text) } catch {
      const ta = document.createElement('textarea'); ta.value = text; document.body.appendChild(ta); ta.select()
      try { document.execCommand('copy') } catch { /* nothing */ } ta.remove()
    }
    setDone(true); setTimeout(() => setDone(false), 1600)
  }
  return (
    <button type="button" onClick={() => void copy()} aria-label={label}
      className="min-h-10 px-3 rounded-full bg-white/5 border border-hairline text-[13px] text-white/65 flex items-center gap-1.5 active:scale-95">
      {done ? <Check size={15} className="text-emerald-300" /> : <Copy size={15} />}{done ? 'Copied' : 'Copy'}
    </button>
  )
}

/** A block of text someone or something wrote: kept as written, selectable, scrollable when long. */
function TextBlock({ text, max = 'max-h-72' }: { text: string; max?: string }) {
  return (
    <pre className={`selectable-text whitespace-pre-wrap break-words font-sans text-[15px] leading-relaxed text-white/80 bg-black/40 border border-hairline rounded-xl p-3 overflow-y-auto ${max}`}>{text}</pre>
  )
}

// ── Ask Claude ──────────────────────────────────────────────────────────────

export function AskClaude({ runners, now, onSend, onClose }: {
  runners: Runner[]
  now: number
  onSend: (j: NewJob) => Promise<unknown>
  onClose: () => void
}) {
  const [request, setRequest] = useState('')
  const [write, setWrite] = useState(() => localStorage.getItem(WRITE_KEY) !== '0')
  const online = runners.filter(r => r.online)
  const [picked, setMachine] = useState(() => localStorage.getItem(MACHINE_KEY) ?? '')
  // The one picked here or last time, else the computer that asked for work most recently.
  const machine = (runners.some(r => r.machine === picked) ? picked : online[0]?.machine) ?? ''
  const runner = runners.find(r => r.machine === machine)
  const folders = useMemo(() => [...(runner?.folders ?? [])].reverse().slice(0, 12), [runner])
  const [cwd, setCwd] = useState('')
  const [other, setOther] = useState(false)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const voice = useVoiceCapture()

  const dictate = async () => {
    const text = await voice.start()
    if (text) setRequest(prev => (prev.trim() ? `${prev.trim()} ${text}` : text))
  }
  const send = async () => {
    if (!request.trim() || !machine) return
    setBusy(true); setErr(null)
    try {
      localStorage.setItem(MACHINE_KEY, machine)
      localStorage.setItem(WRITE_KEY, write ? '1' : '0')
      await onSend({ request: request.trim(), machine, cwd: cwd || undefined, project: cwd ? lastSeg(cwd) : undefined, write })
      setRequest(''); onClose()
    } catch (e) { setErr((e as Error).message) }
    finally { setBusy(false) }
  }

  const chip = (on: boolean) => `min-h-11 px-4 rounded-full border text-[15px] ${on ? 'text-black font-semibold' : 'bg-white/5 border-hairline text-white/75'}`
  const onStyle = (on: boolean) => (on ? { background: AGENTS_ACCENT, borderColor: AGENTS_ACCENT } : undefined)

  return (
    <section className="rounded-2xl border p-4 flex flex-col gap-4" style={{ borderColor: `${AGENTS_ACCENT}66`, background: `${AGENTS_ACCENT}0f` }}>
      <div className="flex items-center gap-2">
        <h3 className="text-[18px] font-semibold text-white">Ask Claude</h3>
        <button type="button" onClick={onClose} aria-label="Close"
          className="ml-auto w-11 h-11 rounded-full bg-white/5 border border-hairline flex items-center justify-center text-white/60 active:scale-90"><X size={18} /></button>
      </div>

      {runners.length === 0 ? (
        <p className="text-[15px] text-white/60 leading-relaxed">
          No computer is set up to take prompts yet. Run the command under "Connect a computer" again on the one that
          should do the work; it then asks this screen for prompts and runs them in Claude Code.
        </p>
      ) : (
        <>
          <div className="flex flex-col gap-2">
            <span className="text-[13px] uppercase tracking-widest text-white/40 font-semibold">What should Claude do?</span>
            <div className="flex items-start gap-2">
              <TouchInput value={request} onChange={setRequest} multiline rows={3} ariaLabel="What Claude should do"
                placeholder="Say or type it, in your own words"
                className="flex-1 min-w-0 rounded-xl bg-black/40 border border-hairline p-3 text-[16px] text-white" />
              {voice.supported && (
                <button type="button" onClick={voice.listening ? voice.stop : () => void dictate()} aria-label={voice.listening ? 'Stop listening' : 'Say it'}
                  className={`w-12 h-12 rounded-xl flex items-center justify-center shrink-0 active:scale-90 ${voice.listening ? 'bg-red-500 text-white animate-pulse' : 'bg-white/10 border border-hairline text-white/80'}`}>
                  {voice.listening ? <Square size={18} /> : <Mic size={18} />}
                </button>
              )}
            </div>
            {voice.listening && voice.interim && <p className="text-[14px] text-white/55">{voice.interim}</p>}
          </div>

          <div className="flex flex-col gap-2">
            <span className="text-[13px] uppercase tracking-widest text-white/40 font-semibold">On which computer</span>
            <div className="flex flex-wrap gap-2">
              {runners.map(r => (
                <button key={r.machine} type="button" onClick={() => { setMachine(r.machine); setCwd(''); setOther(false) }}
                  className={chip(machine === r.machine)} style={onStyle(machine === r.machine)}>
                  {r.machine}{r.online ? '' : ' · not listening'}
                </button>
              ))}
            </div>
            {runner && !runner.online && (
              <p className="text-[14px] text-amber-200/80">{runner.machine} last asked for work {ago(now - runner.lastPoll)} ago. The prompt waits until it is back on.</p>
            )}
          </div>

          <div className="flex flex-col gap-2">
            <span className="text-[13px] uppercase tracking-widest text-white/40 font-semibold">In which folder</span>
            <div className="flex flex-wrap gap-2">
              <button type="button" onClick={() => { setCwd(''); setOther(false) }} className={chip(!cwd && !other)} style={onStyle(!cwd && !other)}>Home folder</button>
              {folders.map(f => (
                <button key={f} type="button" onClick={() => { setCwd(f); setOther(false) }} className={chip(cwd === f && !other)} style={onStyle(cwd === f && !other)} title={f}>
                  {lastSeg(f)}
                </button>
              ))}
              <button type="button" onClick={() => { setOther(true); setCwd('') }} className={chip(other)} style={onStyle(other)}>Another folder…</button>
            </div>
            {other && (
              <TouchInput value={cwd} onChange={setCwd} plain ariaLabel="Folder path" placeholder="Full path, e.g. C:\Users\me\project"
                className="rounded-xl bg-black/40 border border-hairline p-3 text-[15px] text-white font-mono" />
            )}
            {cwd && !other && <p className="text-[13px] text-white/40 font-mono break-all">{cwd}</p>}
          </div>

          <button type="button" onClick={() => setWrite(v => !v)}
            className="flex items-center gap-3 min-h-12 text-left">
            <span className={`w-12 h-7 rounded-full p-1 transition-colors ${write ? '' : 'bg-white/15'}`} style={write ? { background: AGENTS_ACCENT } : undefined}>
              <span className={`block w-5 h-5 rounded-full bg-white transition-transform ${write ? 'translate-x-5' : ''}`} />
            </span>
            <span className="text-[15px] text-white/80 leading-snug">
              Write it up first
              <span className="block text-[13px] text-white/45">The assistant's model turns your words into a clear prompt. Off sends them as they are.</span>
            </span>
          </button>

          {err && <p className="text-[15px] text-red-300">{err}</p>}
          <button type="button" onClick={() => void send()} disabled={busy || !request.trim() || !machine}
            className="min-h-14 rounded-2xl font-bold text-[17px] text-black flex items-center justify-center gap-2 disabled:opacity-40 active:scale-[0.98]"
            style={{ background: AGENTS_ACCENT }}>
            {busy ? <Loader2 size={20} className="animate-spin" /> : <Send size={20} />}
            Send to {machine || 'a computer'}
          </button>
          <p className="text-[13px] text-white/40 leading-relaxed">
            Claude Code runs it in Auto mode with nobody watching, so anything Auto mode would ask you about is refused
            rather than done. Its answer shows below.
          </p>
        </>
      )}
    </section>
  )
}

// ── jobs ────────────────────────────────────────────────────────────────────

const STATE_WORDS: Record<ClaudeJob['state'], string> = {
  writing: 'Writing the prompt…', queued: 'Waiting for the computer', running: 'Claude is working',
  done: 'Answered', failed: 'Failed', cancelled: 'Cancelled',
}
const STATE_COLOR: Record<ClaudeJob['state'], string> = {
  writing: '#fdba74', queued: '#fcd34d', running: '#fdba74', done: '#4ade80', failed: '#f87171', cancelled: 'rgba(255,255,255,0.4)',
}

function JobRow({ job, now, onCancel, onRemove }: { job: ClaudeJob; now: number; onCancel: () => void; onRemove: () => void }) {
  const [open, setOpen] = useState(job.state === 'done' || job.state === 'failed')
  const [showPrompt, setShowPrompt] = useState(false)
  const live = job.state === 'writing' || job.state === 'queued' || job.state === 'running'
  const when = job.endedAt ? `${ago(now - job.endedAt)} ago` : job.startedAt ? `for ${ago(now - job.startedAt)}` : `${ago(now - job.createdAt)} ago`
  return (
    <li className="rounded-2xl border border-hairline bg-white/[0.04] p-4 flex flex-col gap-2">
      <button type="button" onClick={() => setOpen(v => !v)} className="flex items-start gap-3 text-left">
        <span className={`mt-2 w-3 h-3 rounded-full shrink-0 ${live ? 'animate-pulse' : ''}`} style={{ background: STATE_COLOR[job.state] }} />
        <span className="min-w-0 flex-1">
          <span className="block text-[17px] font-semibold text-white leading-snug break-words">{job.title}</span>
          <span className="block text-[14px] leading-snug" style={{ color: STATE_COLOR[job.state] }}>
            {STATE_WORDS[job.state]} · {job.machine}{job.project ? ` · ${job.project}` : ''} · {when}
          </span>
        </span>
        {open ? <ChevronDown size={18} className="mt-1 text-white/50" /> : <ChevronRight size={18} className="mt-1 text-white/50" />}
      </button>
      {open && (
        <div className="flex flex-col gap-2 pl-6">
          {job.result && <TextBlock text={job.result} max="max-h-[28rem]" />}
          {job.error && <p className="text-[15px] text-red-300 leading-snug break-words">{job.error}</p>}
          {job.why && <p className="text-[13px] text-white/45">{job.why}.</p>}
          <button type="button" onClick={() => setShowPrompt(v => !v)} className="min-h-10 flex items-center gap-1.5 text-[14px] text-white/55 self-start">
            {showPrompt ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
            The prompt Claude was sent{job.writtenBy ? ` (written by ${job.writtenBy})` : ''}
          </button>
          {showPrompt && (job.prompt ? <TextBlock text={job.prompt} /> : <p className="text-[14px] text-white/45">Still being written.</p>)}
          <div className="flex flex-wrap gap-2">
            {job.result && <CopyButton text={job.result} label="Copy the answer" />}
            {(job.state === 'writing' || job.state === 'queued') && (
              <button type="button" onClick={onCancel} className="min-h-10 px-3 rounded-full bg-white/5 border border-hairline text-[13px] text-white/65">Cancel</button>
            )}
            {!live && (
              <button type="button" onClick={onRemove} aria-label="Remove" className="min-h-10 px-3 rounded-full bg-white/5 border border-hairline text-[13px] text-white/55 flex items-center gap-1.5">
                <Trash2 size={14} />Remove
              </button>
            )}
            {job.costUsd ? <span className="self-center text-[13px] text-white/35 tabular-nums">≈ ${job.costUsd.toFixed(2)}</span> : null}
          </div>
        </div>
      )}
    </li>
  )
}

export function JobsSection({ jobs, now, onCancel, onRemove }: {
  jobs: ClaudeJob[]; now: number; onCancel: (id: string) => void; onRemove: (id: string) => void
}) {
  if (jobs.length === 0) return null
  return (
    <section className="flex flex-col gap-2">
      <h3 className="px-1 text-[13px] uppercase tracking-widest text-white/40 font-semibold">Sent from here</h3>
      <ul className="flex flex-col gap-2">
        {jobs.slice(0, 12).map(j => <JobRow key={j.id} job={j} now={now} onCancel={() => onCancel(j.id)} onRemove={() => onRemove(j.id)} />)}
      </ul>
    </section>
  )
}

// ── prompts ─────────────────────────────────────────────────────────────────

/** One session's prompts, oldest first, the latest open. */
export function PromptList({ sessionKey, now }: { sessionKey: string; now: number }) {
  const { log, error } = usePromptLog(sessionKey)
  if (error) return <p className="text-[14px] text-white/45">{error}</p>
  if (!log) return <p className="text-[14px] text-white/45">Loading…</p>
  return (
    <ol className="flex flex-col gap-2">
      {log.prompts.map((p, i) => (
        <li key={`${p.at}-${i}`} className="flex flex-col gap-1">
          <span className="text-[12px] uppercase tracking-wide text-white/40 tabular-nums">
            Prompt {i + 1} · {ago(now - p.at)}{ago(now - p.at) === 'just now' ? '' : ' ago'}
          </span>
          <TextBlock text={p.text} />
        </li>
      ))}
    </ol>
  )
}

/** Sessions with prompts that are no longer on the board: ended in the last day. */
export function RecentPrompts({ logs, liveKeys, now }: { logs: PromptLogSummary[]; liveKeys: Set<string>; now: number }) {
  const ended = logs.filter(l => !liveKeys.has(l.key))
  const [open, setOpen] = useState<string | null>(null)
  if (ended.length === 0) return null
  return (
    <section className="flex flex-col gap-2">
      <h3 className="px-1 text-[13px] uppercase tracking-widest text-white/40 font-semibold">Ended in the last day</h3>
      <ul className="flex flex-col rounded-2xl bg-white/[0.03] border border-hairline divide-y divide-white/5">
        {ended.map(l => (
          <li key={l.key} className="px-4 py-2">
            <button type="button" onClick={() => setOpen(o => (o === l.key ? null : l.key))} className="w-full min-h-12 flex items-center gap-2 text-left">
              {open === l.key ? <ChevronDown size={16} className="text-white/50" /> : <ChevronRight size={16} className="text-white/50" />}
              <span className="min-w-0 flex-1">
                <span className="block text-[15px] text-white/85 break-words">{l.title ?? l.latest.text.split('\n')[0].slice(0, 80)}</span>
                <span className="block text-[13px] text-white/45 tabular-nums">
                  {l.project || 'No folder'} · {l.machine === 'cloud' ? 'Cloud' : l.machine} · {l.count} prompt{l.count === 1 ? '' : 's'} · {ago(now - l.lastAt)} ago
                </span>
              </span>
            </button>
            {open === l.key && <div className="pb-3"><PromptList sessionKey={l.key} now={now} /></div>}
          </li>
        ))}
      </ul>
    </section>
  )
}
