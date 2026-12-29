// The computers that report to this corner, and how to connect one.
//
// A card says what a computer can do in short facts — its helper, the Claude
// Code on it, whether it takes chats from this screen, whether prompts leave
// it, when it was last heard — and, when something on it needs DOING, the one
// sentence the server has for that with the help that goes with it. A
// computer that is merely switched off has no such sentence; it just says
// "Off or asleep".
//
// "Connect a computer" is one command for every system and shell. It is open
// by default only while nothing has ever reported, and a card whose computer
// needs reconnecting opens it too.

import { useEffect, useState } from 'react'
import { Cloud, Laptop, Monitor, RefreshCw } from 'lucide-react'
import {
  AGENTS_ACCENT, fetchAgentsSetup, machineFacts,
  type AgentsSetup, type MachineView,
} from '../../../hooks/useAgents'
import { Chevron, CopyButton, Problem, SectionTitle, TwoTap } from './parts'
import { commandIn, messageOf } from './util'

function MachineIcon({ name }: { name: string }) {
  if (name === 'cloud') return <Cloud size={20} className="shrink-0 text-white/55" aria-hidden />
  return /laptop|macbook|book/i.test(name)
    ? <Laptop size={20} className="shrink-0 text-white/55" aria-hidden />
    : <Monitor size={20} className="shrink-0 text-white/55" aria-hidden />
}

/** A command on a line of its own, to read off or copy. */
function CommandLine({ text, label }: { text: string; label: string }) {
  return (
    <div className="flex items-start gap-2">
      <code className="selectable-text flex-1 min-w-0 text-[14px] leading-relaxed text-white/85 bg-black/50 border border-hairline rounded-xl p-3 break-all font-mono">{text}</code>
      <CopyButton square text={text} label={label} />
    </div>
  )
}

function ComputerCard({ m, now, onForget, onConnect }: {
  m: MachineView
  now: number
  onForget: (machine: string) => Promise<void>
  onConnect: () => void
}) {
  const [err, setErr] = useState<string | null>(null)
  const cloud = m.machine === 'cloud'
  const f = machineFacts(m, now)
  const st = m.status
  const open = m.sessions.length
  const command = st.problem && st.fix === 'signin' ? commandIn(st.problem) : null

  return (
    <li className="rounded-2xl bg-white/[0.04] border border-hairline p-4 flex flex-col gap-2">
      <div className="flex items-start gap-2.5">
        <span className="mt-0.5"><MachineIcon name={m.machine} /></span>
        <span className="min-w-0 flex-1 text-[18px] font-semibold text-white leading-snug [overflow-wrap:anywhere]">
          {cloud ? 'Cloud (project threads, claude.ai/code)' : m.machine}
        </span>
        {open === 0 && (
          <TwoTap label="Forget" confirm="Really forget?" onConfirm={() => onForget(m.machine)} onError={setErr} />
        )}
      </div>

      {!cloud && (
        <ul className="flex flex-col gap-0.5 text-[16px] leading-snug text-white/75">
          {f.claude && <li className="[overflow-wrap:anywhere]">{f.claude}</li>}
          {f.chats && <li>{f.chats}</li>}
          {f.text && <li>{f.text}</li>}
        </ul>
      )}
      <p className="text-[14px] leading-snug text-white/50 tabular-nums">
        {[f.helper, open ? `${open} session${open === 1 ? '' : 's'} open` : 'no session open', f.heard].filter(Boolean).join(' · ')}
      </p>

      {st.problem && (
        <div className="flex flex-col items-start gap-2 pt-1">
          <p className="selectable-text text-[16px] leading-snug text-amber-200 [overflow-wrap:anywhere]">{st.problem}</p>
          {st.fix === 'connect' && (
            <button type="button" onClick={onConnect}
              className="min-h-11 px-4 rounded-full font-semibold text-[15px] text-black flex items-center gap-2 active:scale-95"
              style={{ background: AGENTS_ACCENT }}>
              <RefreshCw size={17} />Connect it again
            </button>
          )}
          {command && <div className="self-stretch"><CommandLine text={command} label="Copy the sign-in command" /></div>}
        </div>
      )}
      {err && <Problem>{err}</Problem>}
    </li>
  )
}

function Connect({ open }: { open: boolean }) {
  const [setup, setSetup] = useState<AgentsSetup | null>(null)
  const [err, setErr] = useState<string | null>(null)
  useEffect(() => {
    if (!open || setup) return
    let cancelled = false
    fetchAgentsSetup()
      .then(s => { if (!cancelled) { setSetup(s); setErr(null) } })
      .catch((e: unknown) => { if (!cancelled) setErr(messageOf(e)) })
    return () => { cancelled = true }
  }, [open, setup])
  if (!open) return null
  return (
    <div className="flex flex-col gap-3 px-4 pb-4">
      <ul className="flex flex-col gap-2 text-[16px] text-white/70 leading-snug list-disc pl-5">
        <li>Run this once on each computer that uses Claude Code.</li>
        <li>
          It reports each session's project, the step it is on and what it waits for, and, unless turned off, the prompts
          and Claude's replies. Commands and file contents never leave the computer.
        </li>
        <li>It lets this screen start chats there.</li>
        <li>
          After this the computer keeps its helper up to date from this dashboard. Setting "autoUpdate" to false
          in .touchsphere/agents.json in its home folder turns that off; "prompts" and "run" likewise.
        </li>
      </ul>
      {err && <Problem>Could not read the command. {err}</Problem>}
      {!setup && !err && <p className="text-[15px] text-white/50">Loading the command…</p>}
      {setup && (
        <>
          <CommandLine text={setup.command} label="Copy the command" />
          <p className="text-[15px] text-white/55 leading-snug">
            Works in PowerShell, cmd, and Mac and Linux terminals. Needs Node.
          </p>
          {setup.warn && <p className="selectable-text text-[16px] leading-snug text-amber-200 [overflow-wrap:anywhere]">{setup.warn}</p>}
          <p className="text-[15px] text-white/55 leading-snug">Open this page on that computer to copy it there.</p>
        </>
      )}
    </div>
  )
}

export function ComputersSection({ machines, now, onForget, connectOpen, onConnectToggle, onConnect, connectRef }: {
  machines: MachineView[]
  now: number
  onForget: (machine: string) => Promise<void>
  connectOpen: boolean
  onConnectToggle: () => void
  /** Open "Connect a computer" and bring it into view. */
  onConnect: () => void
  connectRef: React.RefObject<HTMLElement | null>
}) {
  return (
    <>
      {machines.length > 0 && (
        <section className="flex flex-col gap-2">
          <SectionTitle>Computers</SectionTitle>
          {/* Two across on a computer's screen: a card is a handful of short lines. */}
          <ul className="grid gap-2 lg:grid-cols-2 lg:items-start">
            {machines.map(m => <ComputerCard key={m.machine} m={m} now={now} onForget={onForget} onConnect={onConnect} />)}
          </ul>
        </section>
      )}
      <section ref={connectRef} className="rounded-2xl bg-white/[0.03] border border-hairline">
        <button type="button" onClick={onConnectToggle} aria-expanded={connectOpen}
          className="w-full min-h-14 px-4 flex items-center gap-2 text-[17px] font-semibold text-white/85 text-left">
          <Chevron open={connectOpen} />
          Connect a computer
        </button>
        <Connect open={connectOpen} />
      </section>
    </>
  )
}
