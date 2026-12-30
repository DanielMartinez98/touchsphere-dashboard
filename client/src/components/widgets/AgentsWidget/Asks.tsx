// What Claude on a computer is asking right now, answered with one tap (or out
// loud: the voice assistant reads a new one out and takes "the first one").
// Top of the Now tab, above everything else, because a computer is waiting on
// it and stops waiting after a while.
//
// Every string here was written by Claude on another machine, so it is only
// ever rendered as text.

import { useEffect, useState } from 'react'
import { Check, Loader2, Mic, ShieldQuestion, MessageCircleQuestion } from 'lucide-react'
import { AGENTS_ACCENT, YOUR_TURN, machineName } from '../../../hooks/useAgents'
import type { AskSettings, ClaudeAsk, ClaudeAsksState } from '../../../hooks/useClaudeAsks'
import { Problem, SectionTitle } from './parts'

function secondsLeft(a: ClaudeAsk, now: number): number { return Math.max(0, Math.round((a.expiresAt - now) / 1000)) }

function AskCard({ ask, now, onAnswer }: { ask: ClaudeAsk; now: number; onAnswer: ClaudeAsksState['answer'] }) {
  const [picked, setPicked] = useState<string[][]>(() => ask.questions.map(() => []))
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const left = secondsLeft(ask, now)
  // One question with one answer: a tap on an option IS the answer.
  const oneTap = ask.kind === 'question' && ask.questions.length === 1 && !ask.questions[0]?.multiSelect

  const send = async (body: { choices?: string[]; allow?: boolean }) => {
    setBusy(true); setErr(null)
    try { await onAnswer(ask.id, body) } catch (e) { setErr(e instanceof Error ? e.message : String(e)) } finally { setBusy(false) }
  }
  const toggle = (qi: number, label: string, multi: boolean) => setPicked(p => p.map((sel, i) => {
    if (i !== qi) return sel
    if (!multi) return [label]
    return sel.includes(label) ? sel.filter(l => l !== label) : [...sel, label]
  }))
  const ready = picked.every(sel => sel.length > 0)

  const Icon = ask.kind === 'permission' ? ShieldQuestion : MessageCircleQuestion
  return (
    <article className="rounded-2xl border p-4 flex flex-col gap-3" style={{ borderColor: AGENTS_ACCENT, background: `${AGENTS_ACCENT}14` }}>
      <div className="flex items-start gap-3">
        <span className="shrink-0 w-10 h-10 rounded-xl flex items-center justify-center" style={{ background: `${AGENTS_ACCENT}33`, color: AGENTS_ACCENT }}>
          <Icon size={22} aria-hidden />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-[16px] font-semibold text-white leading-snug [overflow-wrap:anywhere]">
            Claude on {machineName(ask.machine)}{ask.project ? <span className="text-white/60 font-normal"> · {ask.project}</span> : null}
          </p>
          <p className="text-[14px] text-white/55 tabular-nums">
            {left > 0 ? `Waits ${left >= 90 ? `${Math.round(left / 60)} min` : `${left} s`} more, then asks on that computer` : 'Asking on that computer now'}
          </p>
        </div>
      </div>

      {ask.kind === 'permission' && (
        <>
          <p className="selectable-text text-[17px] text-white leading-snug [overflow-wrap:anywhere]">
            Wants to {ask.tool === 'Bash' || ask.tool === 'PowerShell' ? 'run a command' : `use ${ask.tool ?? 'a tool'}`}{ask.label ? `: ${ask.label}` : ''}
          </p>
          <div className="grid grid-cols-2 gap-2">
            <button type="button" disabled={busy} onClick={() => void send({ allow: true })}
              className="min-h-12 rounded-full font-semibold text-[16px] text-black active:scale-95 disabled:opacity-50" style={{ background: AGENTS_ACCENT }}>
              Allow
            </button>
            <button type="button" disabled={busy} onClick={() => void send({ allow: false })}
              className="min-h-12 rounded-full font-semibold text-[16px] text-white bg-white/10 active:scale-95 disabled:opacity-50">
              Don't allow
            </button>
          </div>
        </>
      )}

      {ask.kind === 'question' && ask.questions.map((q, qi) => (
        <div key={qi} className="flex flex-col gap-2">
          <p className="selectable-text text-[17px] text-white leading-snug [overflow-wrap:anywhere]">
            {q.header && ask.questions.length > 1 ? <span className="text-white/55">{q.header}: </span> : null}{q.question}
          </p>
          {q.multiSelect && <p className="text-[14px] text-white/50">Pick one or more.</p>}
          <div className="flex flex-col gap-2">
            {q.options.map((o, oi) => {
              const on = picked[qi]?.includes(o.label)
              return (
                <button key={oi} type="button" disabled={busy} aria-pressed={on}
                  onClick={() => (oneTap ? void send({ choices: [o.label] }) : toggle(qi, o.label, !!q.multiSelect))}
                  className={`min-h-12 px-4 py-2.5 rounded-xl border text-left flex items-start gap-3 active:scale-[0.99] disabled:opacity-50 ${on ? '' : 'border-hairline bg-white/[0.04]'}`}
                  style={on ? { borderColor: AGENTS_ACCENT, background: `${AGENTS_ACCENT}26` } : undefined}>
                  <span className="shrink-0 w-7 h-7 rounded-full bg-white/10 text-[14px] font-bold text-white/75 flex items-center justify-center tabular-nums">{oi + 1}</span>
                  <span className="min-w-0 flex flex-col">
                    <span className="text-[16px] font-semibold text-white leading-snug [overflow-wrap:anywhere]">{o.label}</span>
                    {o.description && <span className="text-[14px] text-white/60 leading-snug [overflow-wrap:anywhere]">{o.description}</span>}
                  </span>
                </button>
              )
            })}
          </div>
        </div>
      ))}
      {ask.kind === 'question' && !oneTap && (
        <button type="button" disabled={busy || !ready} onClick={() => void send({ choices: picked.map(sel => sel.join(', ')) })}
          className="min-h-12 rounded-full font-semibold text-[16px] text-black active:scale-95 disabled:opacity-40" style={{ background: AGENTS_ACCENT }}>
          {busy ? <Loader2 size={18} className="inline animate-spin" aria-hidden /> : 'Send the answers'}
        </button>
      )}
      <p className="flex items-center gap-2 text-[14px] text-white/50"><Mic size={15} aria-hidden /> {ask.kind === 'question' ? 'Or say it: “the first one”, or its name.' : 'Or say it: “yes, allow it” or “no”.'}</p>
      {err && <Problem>{err}</Problem>}
    </article>
  )
}

function endedLine(a: ClaudeAsk): string {
  if (a.state === 'answered' && a.answer) {
    const what = a.answer.answers ? Object.values(a.answer.answers).join(' · ') : a.answer.allow ? 'allowed' : 'not allowed'
    return `Answered ${a.answer.by === 'voice' ? 'out loud' : 'here'}: ${what}`
  }
  return a.goneWhy ? `${a.goneWhy[0]!.toUpperCase()}${a.goneWhy.slice(1)}` : 'No longer waiting'
}

export function AsksSection({ asks }: { asks: ClaudeAsksState }) {
  const list = asks.view?.asks ?? []
  const waiting = list.filter(a => a.state === 'waiting').sort((x, y) => x.createdAt - y.createdAt)
  // Its own second clock: the board's ticks every 30 s when nothing works, and this counts down.
  const [now, setNow] = useState(() => Date.now())
  const live = waiting.length > 0
  useEffect(() => {
    if (!live) return
    const t = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(t)
  }, [live])
  const ended = list.filter(a => a.state !== 'waiting').slice(0, 3)
  if (waiting.length === 0 && ended.length === 0) return null
  return (
    <section className="flex flex-col gap-3 lg:max-w-[720px]">
      <SectionTitle aside={waiting.length > 1 ? `${waiting.length} waiting` : undefined}>Claude is asking</SectionTitle>
      {waiting.map(a => <AskCard key={a.id} ask={a} now={now} onAnswer={asks.answer} />)}
      {ended.map(a => (
        <p key={a.id} className="flex items-start gap-2 px-1 text-[15px] text-white/55 leading-snug [overflow-wrap:anywhere]">
          <Check size={16} className="shrink-0 mt-0.5" style={{ color: a.state === 'answered' ? YOUR_TURN : undefined }} aria-hidden />
          <span>{machineName(a.machine)}: {a.kind === 'question' ? a.questions[0]?.question : a.label ?? a.tool} · {endedLine(a)}</span>
        </p>
      ))}
    </section>
  )
}

function Toggle({ on, label, hint, onChange }: { on: boolean; label: string; hint: string; onChange: (v: boolean) => void }) {
  return (
    <button type="button" role="switch" aria-checked={on} onClick={() => onChange(!on)}
      className="min-h-14 w-full flex items-center gap-3 text-left active:opacity-80">
      <span className="min-w-0 flex-1 flex flex-col">
        <span className="text-[16px] font-semibold text-white">{label}</span>
        <span className="text-[14px] text-white/55 leading-snug">{hint}</span>
      </span>
      <span className={`shrink-0 w-12 h-7 rounded-full p-0.5 transition-colors ${on ? '' : 'bg-white/15'}`} style={on ? { background: AGENTS_ACCENT } : undefined}>
        <span className={`block w-6 h-6 rounded-full bg-white transition-transform ${on ? 'translate-x-5' : ''}`} />
      </span>
    </button>
  )
}

const WAITS = [20, 45, 90, 180]

/** Computers tab: how answering from here behaves. */
export function AskSettingsSection({ asks }: { asks: ClaudeAsksState }) {
  const s: AskSettings | undefined = asks.view?.settings
  const [err, setErr] = useState<string | null>(null)
  if (!s) return null
  const save = (patch: Partial<AskSettings>) => { setErr(null); asks.saveSettings(patch).catch((e: Error) => setErr(e.message)) }
  return (
    <section className="flex flex-col gap-2">
      <SectionTitle>Answering Claude from here</SectionTitle>
      <div className="rounded-2xl border border-hairline bg-white/[0.04] px-4 py-2 flex flex-col divide-y divide-white/10">
        <Toggle on={s.on} label="Answer Claude's questions here" hint="When Claude on a computer asks you something, it shows here and waits for your answer before asking on that computer." onChange={v => save({ on: v })} />
        {s.on && <Toggle on={s.speak} label="Read them out" hint="The assistant reads a new question out on the kiosk, and you can just say your choice." onChange={v => save({ speak: v })} />}
        {s.on && <Toggle on={s.permissions} label="Permission requests too" hint="Allow or refuse a tool Claude wants to use, not only answer its questions." onChange={v => save({ permissions: v })} />}
        {s.on && (
          <div className="py-3 flex flex-col gap-2">
            <span className="text-[16px] font-semibold text-white">How long a computer waits for you</span>
            <span className="text-[14px] text-white/55 leading-snug">In the Claude app the question should show on that computer's screen at the same time; in a terminal it may only appear there after this wait.</span>
            <div className="flex flex-wrap gap-2">
              {WAITS.map(w => (
                <button key={w} type="button" aria-pressed={s.waitSec === w} onClick={() => save({ waitSec: w })}
                  className={`min-h-11 px-4 rounded-full text-[15px] font-semibold active:scale-95 ${s.waitSec === w ? 'text-black' : 'bg-white/10 text-white/75'}`}
                  style={s.waitSec === w ? { background: AGENTS_ACCENT } : undefined}>
                  {w < 60 ? `${w} s` : `${w / 60} min`}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
      {err && <Problem>{err}</Problem>}
    </section>
  )
}
