// Ask Claude: the field at the top of the Claude corner. Always there, no
// button to open it — type or say what Claude should do, check where it will
// run (the chip), Send. The new chat shows up at the top of the list below.
//
// Where it runs is a bottom sheet rather than rows of chips under the field:
// a computer comes with a sentence about its state ("Off or asleep · last
// heard 3 h ago") and a folder with its full path, and neither fits a chip. A
// computer that cannot run a chat is listed with the reason and cannot be
// picked, because the old screen let one be picked and reported the shell's
// error a minute later.

import { useState } from 'react'
import { Check, ChevronDown, Folder, Loader2, Mic, Monitor, Send, Square } from 'lucide-react'
import { TouchInput } from '../../TouchInput'
import { useVoiceCapture } from '../../../hooks/useVoiceCapture'
import { AGENTS_ACCENT, machineFacts, type MachineView } from '../../../hooks/useAgents'
import { createChat } from '../../../hooks/useClaudeChats'
import { Problem, Sheet } from './parts'
import { lastSeg, local, messageOf } from './util'

// The last computer, each computer's last folder and the write-up switch are
// this device's own (the kiosk and a phone are aimed at different work).
const MACHINE_KEY = 'agents.jobMachine'
const FOLDERS_KEY = 'agents.chatFolders'
// A new key: the old one was written "on" by every send, and the switch is off by default now.
const WRITE_KEY = 'agents.chatWrite'

function readFolders(): Record<string, string> {
  try {
    const v = JSON.parse(local.get(FOLDERS_KEY) ?? '{}') as unknown
    if (!v || typeof v !== 'object') return {}
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === 'string'))
  } catch { return {} }
}

const folderName = (cwd: string) => (cwd ? lastSeg(cwd) : 'Home folder')

export function AskClaude({ machines, now, onConnect }: {
  machines: MachineView[]
  now: number
  /** "How to connect a computer": open that part of the panel. */
  onConnect: () => void
}) {
  // The cloud's sessions report here, but nothing can be started there from this screen.
  const computers = machines.filter(m => m.machine !== 'cloud')
  const [request, setRequest] = useState('')
  const [picked, setPicked] = useState(() => local.get(MACHINE_KEY) ?? '')
  const [folders, setFolders] = useState(readFolders)
  const [write, setWrite] = useState(() => local.get(WRITE_KEY) === '1')
  const [sheet, setSheet] = useState(false)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const voice = useVoiceCapture()

  // The one remembered if it can run, else the first that can run and is listening, else any that can run.
  const runnable = computers.filter(m => m.status.canRun)
  const target = runnable.find(m => m.machine === picked) ?? runnable.find(m => m.status.listening) ?? runnable[0] ?? null
  const cwd = target ? folders[target.machine] ?? '' : ''

  const pickMachine = (machine: string) => { setPicked(machine); local.set(MACHINE_KEY, machine) }
  const pickFolder = (path: string) => {
    if (!target) return
    const next = { ...folders, [target.machine]: path }
    setFolders(next)
    local.set(FOLDERS_KEY, JSON.stringify(next))
  }
  const pickWrite = (on: boolean) => { setWrite(on); local.set(WRITE_KEY, on ? '1' : '0') }

  const dictate = async () => {
    const text = await voice.start()
    if (text) setRequest(prev => (prev.trim() ? `${prev.trim()} ${text}` : text))
  }
  const send = async () => {
    const text = request.trim()
    if (!text || !target || busy) return
    setBusy(true); setErr(null)
    try {
      local.set(MACHINE_KEY, target.machine)
      await createChat({ request: text, machine: target.machine, ...(cwd.trim() ? { cwd: cwd.trim() } : {}), write })
      setRequest('')
    } catch (e) { setErr(messageOf(e)) }
    setBusy(false)
  }

  const frame = { borderColor: `${AGENTS_ACCENT}66`, background: `${AGENTS_ACCENT}0f` }

  if (!target) {
    return (
      <section className="rounded-2xl border p-4 flex flex-col gap-3" style={frame}>
        <h3 className="text-[18px] font-semibold text-white">Ask Claude</h3>
        <p className="text-[16px] text-white/70 leading-snug">
          {computers.length
            ? 'No computer can take a chat from this screen right now.'
            : 'No computer is connected yet, so there is nowhere to send a chat.'}
        </p>
        {computers.length > 0 && (
          <ul className="flex flex-col gap-2">
            {computers.map(m => (
              <li key={m.machine} className="rounded-xl bg-black/30 border border-hairline px-3 py-2.5">
                <span className="block text-[17px] font-semibold text-white [overflow-wrap:anywhere]">{m.machine}</span>
                <span className="block text-[16px] leading-snug text-amber-200/85 [overflow-wrap:anywhere]">
                  {m.status.problem ?? m.status.why ?? 'It cannot run a chat.'}
                </span>
              </li>
            ))}
          </ul>
        )}
        <button type="button" onClick={onConnect}
          className="self-start min-h-12 px-5 rounded-full font-semibold text-[16px] text-black active:scale-95" style={{ background: AGENTS_ACCENT }}>
          How to connect a computer
        </button>
      </section>
    )
  }

  const st = target.status
  const hint = !st.listening ? st.why ?? `${target.machine} is off or asleep. The chat starts when it is back.`
    : st.busy ? `${target.machine} is busy with another chat. This one starts after it.`
    : null

  return (
    <section className="rounded-2xl border p-4 flex flex-col gap-3" style={frame}>
      <div className="flex items-start gap-2">
        <TouchInput value={request} onChange={setRequest} multiline rows={2}
          ariaLabel="Ask Claude to do something on a computer"
          placeholder="Ask Claude to do something on a computer…"
          className="flex-1 min-w-0 rounded-xl bg-black/40 border border-hairline px-3.5 py-3 text-[17px] leading-snug text-white placeholder:text-white/40" />
        {voice.supported && (
          <button type="button" onClick={voice.listening ? voice.stop : () => void dictate()} aria-label={voice.listening ? 'Stop listening' : 'Say it'}
            className={`w-12 h-12 rounded-xl flex items-center justify-center shrink-0 active:scale-90 ${voice.listening ? 'bg-red-500 text-white animate-pulse' : 'bg-white/10 border border-hairline text-white/80'}`}>
            {voice.listening ? <Square size={18} /> : <Mic size={20} />}
          </button>
        )}
      </div>
      {voice.listening && voice.interim && <p className="text-[15px] text-white/60">{voice.interim}</p>}

      {/* On a phone the chip takes the row and Send goes under it: a chip cut to
          "LOKLO_PC · H…" hides the half that says where the work will happen. */}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <button type="button" onClick={() => setSheet(true)} aria-label={`Runs on ${target.machine}, in ${folderName(cwd)}. Change`}
          className="min-w-0 flex-1 basis-56 min-h-12 px-4 rounded-full bg-white/5 border border-hairline flex items-center gap-2 text-[16px] text-white/85 active:scale-[0.98]">
          <Monitor size={18} className="shrink-0 text-white/55" />
          <span className="min-w-0 flex-1 truncate text-left">{target.machine} · {folderName(cwd)}</span>
          <ChevronDown size={18} className="shrink-0 text-white/50" />
        </button>
        <button type="button" onClick={() => void send()} disabled={busy || !request.trim()}
          className="shrink-0 min-h-12 px-5 rounded-full font-bold text-[16px] text-black flex items-center gap-2 disabled:opacity-40 active:scale-95"
          style={{ background: AGENTS_ACCENT }}>
          {busy ? <Loader2 size={18} className="animate-spin" /> : <Send size={18} />}Send
        </button>
      </div>
      {hint && <p className="text-[15px] leading-snug text-amber-200/85 [overflow-wrap:anywhere]">{hint}</p>}
      {err && <Problem>{err}</Problem>}

      {sheet && (
        <TargetSheet computers={computers} now={now} target={target} folders={folders} write={write}
          onMachine={pickMachine} onFolder={pickFolder} onWrite={pickWrite} onClose={() => setSheet(false)} />
      )}
    </section>
  )
}

// ── where it runs ───────────────────────────────────────────────────────────

function PickRow({ on, off = false, title, sub, mono = false, warn = false, onPick }: {
  on: boolean
  /** Shown, with its reason, but cannot be picked. */
  off?: boolean
  title: string
  sub?: string
  mono?: boolean
  warn?: boolean
  onPick: () => void
}) {
  return (
    <button type="button" role="radio" aria-checked={on} disabled={off} onClick={onPick}
      className={`w-full min-h-14 px-4 py-2.5 rounded-2xl border text-left flex items-center gap-3 ${on ? '' : 'bg-white/[0.04] border-hairline'} ${off ? '' : 'active:scale-[0.99]'}`}
      style={on ? { borderColor: AGENTS_ACCENT, background: `${AGENTS_ACCENT}26` } : undefined}>
      <span className="min-w-0 flex-1">
        <span className={`block text-[17px] font-semibold leading-snug [overflow-wrap:anywhere] ${off ? 'text-white/45' : 'text-white'}`}>{title}</span>
        {sub && (
          <span className={`block text-[14px] leading-snug [overflow-wrap:anywhere] ${mono ? 'font-mono' : ''} ${warn ? 'text-amber-200/85' : 'text-white/55'}`}>{sub}</span>
        )}
      </span>
      {on && <Check size={20} className="shrink-0" style={{ color: AGENTS_ACCENT }} />}
    </button>
  )
}

const FOLDERS_SHOWN = 8

function TargetSheet({ computers, now, target, folders, write, onMachine, onFolder, onWrite, onClose }: {
  computers: MachineView[]
  now: number
  target: MachineView
  folders: Record<string, string>
  write: boolean
  onMachine: (machine: string) => void
  onFolder: (path: string) => void
  onWrite: (on: boolean) => void
  onClose: () => void
}) {
  const cwd = folders[target.machine] ?? ''
  // Most recent first: the server keeps them most recent last.
  const recent = [...target.status.folders].reverse()
  const isOther = (m: MachineView) => { const f = folders[m.machine] ?? ''; return f !== '' && !m.status.folders.includes(f) }
  const [other, setOther] = useState(() => isOther(target))
  const [all, setAll] = useState(false)
  const shown = all ? recent : recent.slice(0, FOLDERS_SHOWN)
  const label = 'text-[14px] uppercase tracking-[0.14em] text-white/50 font-semibold'

  return (
    <Sheet title="Where Claude should work" onClose={onClose}
      footer={(
        <button type="button" onClick={onClose}
          className="w-full min-h-14 rounded-2xl font-bold text-[17px] text-black active:scale-[0.98]" style={{ background: AGENTS_ACCENT }}>
          Done
        </button>
      )}>
      <div className="flex flex-col gap-5 pt-2">
        <div role="radiogroup" aria-label="Computer" className="flex flex-col gap-2">
          <span className={label}>Computer</span>
          {computers.map(m => {
            const can = m.status.canRun
            return (
              <PickRow key={m.machine} on={m.machine === target.machine} off={!can} warn={!can || !m.status.listening}
                title={m.machine} sub={machineFacts(m, now).line}
                onPick={() => { onMachine(m.machine); setOther(isOther(m)); setAll(false) }} />
            )
          })}
        </div>

        <div role="radiogroup" aria-label="Folder" className="flex flex-col gap-2">
          <span className={label}>
            <Folder size={15} className="inline -mt-0.5 mr-1.5" />Folder on <span className="normal-case tracking-normal">{target.machine}</span>
          </span>
          {shown.map(f => (
            <PickRow key={f} on={!other && cwd === f} title={lastSeg(f)} sub={f} mono
              onPick={() => { setOther(false); onFolder(f) }} />
          ))}
          {recent.length > shown.length && (
            <button type="button" onClick={() => setAll(true)}
              className="min-h-11 self-start px-1 text-[15px] font-semibold active:opacity-70" style={{ color: AGENTS_ACCENT }}>
              Show all {recent.length} folders
            </button>
          )}
          <PickRow on={!other && cwd === ''} title="Home folder" sub="Claude starts in that computer's home folder"
            onPick={() => { setOther(false); onFolder('') }} />
          <PickRow on={other} title="Another folder…" sub="Type its full path"
            onPick={() => { if (!other) { setOther(true); onFolder('') } }} />
          {other && (
            <TouchInput value={cwd} onChange={onFolder} plain ariaLabel="Full path of the folder"
              placeholder={target.status.platform === 'win32' ? 'C:\\Users\\me\\project' : '/home/me/project'}
              className="w-full rounded-xl bg-black/40 border border-hairline px-3.5 py-3 text-[16px] text-white font-mono placeholder:text-white/35" />
          )}
        </div>

        <button type="button" role="switch" aria-checked={write} onClick={() => onWrite(!write)}
          className="flex items-center gap-3 min-h-14 text-left">
          <span className={`w-12 h-7 rounded-full p-1 shrink-0 transition-colors ${write ? '' : 'bg-white/15'}`} style={write ? { background: AGENTS_ACCENT } : undefined}>
            <span className={`block w-5 h-5 rounded-full bg-white transition-transform ${write ? 'translate-x-5' : ''}`} />
          </span>
          <span className="min-w-0">
            <span className="block text-[17px] font-semibold text-white leading-snug">Write it up first</span>
            <span className="block text-[15px] text-white/55 leading-snug">
              The assistant's model turns your words into a fuller prompt before Claude gets them. Off sends them exactly as they are.
            </span>
          </span>
        </button>

        <p className="text-[15px] text-white/50 leading-snug">
          Claude Code runs a chat in Auto mode with nobody at that computer, so anything it would have asked permission for is refused rather than done.
        </p>
      </div>
    </Sheet>
  )
}
