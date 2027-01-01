// The phone layout: a remote for the kiosk, not a cramped copy of it.
//
// The four-corner dashboard is built for a 7" panel at arm's length. On a
// phone the corners overlap the centre controls and the sphere costs battery
// for nothing, so below the `sm` breakpoint (see useClientRole) the app shows
// THIS instead: a home screen that answers "what is the kiosk doing" — the
// film on it, with pause/stop; what's up next, with "play on the kiosk"; how
// many pictures are drawing — and a tab bar that opens the same full-screen
// panels the corners open (Plex, Draw, Watch/Play, Time) plus Settings, where
// the Server tab lives. The panels are unchanged: they were already full
// screen, which is exactly the shape a phone wants.
//
// "Play on the kiosk" is the one genuinely new thing here, and it goes
// through the server: POST /api/plex/remote → an SSE frame to the KIOSK's
// connection only → its player opens. The phone never streams the film; it
// tells the wall to.

import { useCallback, useEffect, useState } from 'react'
import { Fragment } from 'react'
import { inWrappedSeason, openWrapped, wrappedYear } from '../hooks/useWrapped'
import { Clapperboard, Brush, ListChecks, Settings, Pause, Play, Square, Tv, WifiOff, Radio, Sparkles, Lock, Briefcase, Moon, SendHorizontal, ClipboardCheck, ChartColumn, Mail, Asterisk, ChevronRight, Sofa, Stethoscope } from 'lucide-react'
import { openCouch, useCouchNow } from '../hooks/useCouch'
import { openCheckup, useCheckup } from '../hooks/useCheckup'
import { needsCount } from './Checkup'
import { TouchInput } from './TouchInput'
import { TodayCard } from './widgets/TimeWidget/TodayCard'
import { glassStyle } from './widgets/glass'
import { useClock } from '../hooks/useClock'
import type { AppMode } from '../hooks/useAppMode'
import { openPlexPlayer, plexApi, plexImg, type PlexItem, type PlexStatus } from '../hooks/usePlex'
import { onServerEvent } from '../hooks/useServerEvents'
import type { PlexSummary } from './widgets/PlexWidget/PlexWidget'
import {
  AGENTS_ACCENT, FAILED, STATE_DOT, YOUR_TURN, activeSessions, attention, needsYou, placeName, sessionTitle, stateLine, summary,
  type AgentsState,
} from '../hooks/useAgents'
import { useAssistant } from '../config/assistant'

type OpenWidget = 'time' | 'plex' | 'media' | 'notion' | 'images' | 'mail' | 'apps' | 'agents' | null

/** One of the wall's corners, as a tile on the phone's home screen. */
export interface CornerTile {
  id: Exclude<OpenWidget, null>
  title: string
  icon: React.ReactNode
  accent: string
  /** The corner pill's own body (MailCollapsed and so on), so both say the same thing. */
  body: React.ReactNode
  badge?: React.ReactNode
}

/** The one section heading on the home screen: 18px, white, a dot in the section's colour. */
function SectionHead({ children, colour, aside }: { children: React.ReactNode; colour?: string; aside?: React.ReactNode }) {
  return (
    <h3 className="text-[18px] font-bold text-white mb-2.5 flex items-center gap-2.5">
      <span aria-hidden className="w-2 h-2 rounded-full shrink-0" style={{ background: colour ?? 'rgba(255,255,255,0.4)' }} />
      {children}
      {aside && <span className="ml-auto font-normal text-white/50 text-[14px]">{aside}</span>}
    </h3>
  )
}

export interface NowPlaying {
  key: string
  title: string
  state: 'playing' | 'paused' | 'stopped'
  timeMs: number
  durationMs: number
  at: number
  thumb?: string
}

function greeting(d: Date): string {
  const h = d.getHours()
  return h < 5 ? 'Good night' : h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening'
}

function useOnline(): boolean {
  const [online, setOnline] = useState(() => navigator.onLine)
  useEffect(() => {
    const on = () => setOnline(true), off = () => setOnline(false)
    window.addEventListener('online', on); window.addEventListener('offline', off)
    return () => { window.removeEventListener('online', on); window.removeEventListener('offline', off) }
  }, [])
  return online
}

/** What the kiosk is playing: one GET for the backlog, then the `plex-now` frames. */
function useKioskNow(): { now: NowPlaying | null; kiosks: number; refresh: () => void } {
  const [now, setNow] = useState<NowPlaying | null>(null)
  const [kiosks, setKiosks] = useState(0)
  const refresh = useCallback(() => {
    plexApi.now().then(r => { setNow(r.playing); setKiosks(r.kiosks) }).catch(() => {})
  }, [])
  useEffect(() => {
    const t = setTimeout(refresh, 0)
    const poll = setInterval(refresh, 15_000)
    const off = onServerEvent('plex-now', raw => {
      const f = raw as { playing?: NowPlaying | null } | null
      if (f && typeof f === 'object' && 'playing' in f) setNow(f.playing ?? null)
    })
    return () => { clearTimeout(t); clearInterval(poll); off() }
  }, [refresh])
  return { now, kiosks, refresh }
}

function fmtClock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}` : `${m}:${String(sec).padStart(2, '0')}`
}

function nextLine(i: PlexItem): string {
  if (i.type === 'episode') {
    const se = i.parentIndex !== undefined && i.index !== undefined ? ` S${i.parentIndex}E${i.index}` : ''
    return `${i.grandparentTitle ?? i.title}${se} · ${i.title}`
  }
  return i.title
}

export function Companion({ open, setOpen, plexStatus, plexSummary, mailUnread, tiles = [], timersRunning = 0, agents, agent, setAgent, voice, mode, setMode }: {
  open: OpenWidget
  setOpen: (w: OpenWidget) => void
  plexStatus: PlexStatus | null
  plexSummary: PlexSummary | null
  /** Primary-inbox unread across the Gmail accounts, for the Mail tab's badge. */
  mailUnread?: number
  /** The wall's other corners for this mode (Mail, Tasks, Apps; or Plex, Up next, Draw). */
  tiles?: CornerTile[]
  /** Timers, alarms and a stopwatch running, for the Today card. */
  timersRunning?: number
  /** Claude Code sessions, for the Agents tab and the home screen's card. */
  agents: AgentsState
  /** The Agent tab: App renders the avatar/sphere and the voice UI behind this layout while it is on. */
  agent: boolean
  setAgent: (on: boolean) => void
  voice: { isListening: boolean; isThinking: boolean; isSpeaking: boolean; sendText: (text: string) => void }
  /** The kiosk's mode — shared state, so switching it here switches the wall. */
  mode: AppMode
  setMode: (m: AppMode) => void
}) {
  const [typed, setTyped] = useState('')
  const online = useOnline()
  const checkupReport = useCheckup().report
  const checkupTodo = needsCount(checkupReport)
  // The first thing that wants doing, not the headline (which is the count again).
  const checkupHeadline = checkupReport?.sections.find(x => x.level === 'error' || x.level === 'warn')?.summary ?? ''
  const clock = useClock()
  const { now, kiosks, refresh } = useKioskNow()
  const [queued, setQueued] = useState<number>(0)
  const [busy, setBusy] = useState<string | null>(null)
  const plexOk = !!plexStatus?.enabled && plexStatus.services.plex.ok
  const couch = useCouchNow(plexOk)
  const onTv = couch?.session ?? null

  // How many pictures are drawing on the kiosk: the queue endpoint is the
  // catch-up half of the `image` event; polling it is enough for a badge.
  useEffect(() => {
    const load = () => fetch('/api/image/queue').then(r => (r.ok ? r.json() : null))
      .then((j: { jobs?: unknown[] } | null) => { if (j && Array.isArray(j.jobs)) setQueued(j.jobs.length) })
      .catch(() => {})
    const t = setTimeout(load, 0)
    const poll = setInterval(load, 15_000)
    const off = onServerEvent('image', () => { void load() })
    return () => { clearTimeout(t); clearInterval(poll); off() }
  }, [])

  const remote = async (action: 'play' | 'pause' | 'resume' | 'stop', key?: string, title?: string) => {
    setBusy(action)
    try { await plexApi.remote({ action, ...(key ? { key } : {}), ...(title ? { title } : {}) }); setTimeout(refresh, 800) }
    catch (err) { console.warn('[companion] remote failed:', err) }
    finally { setBusy(null) }
  }

  const next = plexSummary?.onDeck ?? null
  // Staleness is judged by the server (/now drops a report older than 90 s);
  // an SSE frame is fresh by definition.
  const live = now && now.state !== 'stopped' ? now : null

  // Two tabs either side of the assistant button in the middle — the layout a
  // camera app uses for its shutter, because talking to the assistant is the
  // one thing here that isn't "open a panel". Time went: the clock is on the
  // phone's own screen, and its corner is reachable from Settings if wanted.
  const waiting = needsYou(agents.view)
  // Chats sent from the dashboard whose answer (or failure) nobody has read.
  const unread = agents.view?.jobs.unseen ?? []
  const wantsYou = agents.offline ? 0 : attention(agents.view)
  const assistant = useAssistant()
  const TABS: { id: OpenWidget; label: string; icon: React.ReactElement; badge?: number; badgeColor?: string }[] = [
    // Claude agents: the kiosk's top-right corner, in every mode. Its badge is
    // what is waiting for the person there — sessions that need them plus chat
    // outcomes they have not read — in the corner's orange.
    { id: 'agents', label: 'Agents', icon: <Asterisk size={20} />, ...(wantsYou ? { badge: wantsYou, badgeColor: AGENTS_ACCENT } : {}) },
    // The kiosk's top-left rule: Mail while working, Plex while resting. The
    // Plex tab used to stay here in work mode, where App closes the Plex panel
    // the moment it opens, so the tab did nothing.
    mode === 'work'
      ? { id: 'mail', label: 'Mail', icon: <Mail size={20} />, ...(mailUnread ? { badge: mailUnread } : {}) }
      : { id: 'plex', label: 'Plex', icon: <Clapperboard size={20} />, ...(plexSummary?.downloading ? { badge: plexSummary.downloading } : {}) },
    // The kiosk's bottom-left rule: the App Store while working, Draw while resting.
    mode === 'work'
      ? { id: 'apps',   label: 'Apps',   icon: <ChartColumn size={20} /> }
      : { id: 'images', label: 'Draw',   icon: <Brush size={20} />, ...(queued ? { badge: queued } : {}) },
    // The kiosk's own rule for its bottom-right corner: Tasks while working,
    // the Watch/Play list while resting. The phone is where a task actually
    // gets ticked, and it had no way to reach them at all.
    mode === 'work'
      ? { id: 'notion', label: 'Tasks', icon: <ClipboardCheck size={20} /> }
      : { id: 'media',  label: 'List',  icon: <ListChecks size={20} /> },
  ]
  const rest = mode === 'rest'

  const activeTab = open ?? (agent ? 'agent' : null)

  return (
    // In the Agent view this layout goes transparent and lets taps through to
    // the sphere behind it; only the header and the tab bar stay solid.
    <div className={`absolute inset-0 flex flex-col text-white ${agent ? 'bg-transparent pointer-events-none' : 'bg-black'}`}
         style={{ paddingTop: 'env(safe-area-inset-top)', paddingBottom: 'env(safe-area-inset-bottom)' }}>
      {/* Header: two rows. The greeting with Settings beside it, then whether
          the wall is there with the kiosk's mode switch. One row held all four
          and the greeting broke onto two lines on a 390px phone. */}
      <div className="flex flex-col gap-2 px-5 pt-4 pb-3 pointer-events-auto">
        <div className="flex items-center gap-3">
          {/* A greeting rather than the product's name: the name is on the
              icon that opened this, and the greeting says the screen is about
              today. */}
          <span className="min-w-0 truncate text-[28px] font-bold leading-tight tracking-tight">{greeting(clock)}</span>
          {/* Settings moved here from the tab bar when Agents took a tab. */}
          <button type="button" onClick={() => window.dispatchEvent(new CustomEvent('ts:open-settings'))} aria-label="Settings"
            className="ml-auto shrink-0 w-10 h-10 rounded-full bg-white/5 border border-white/10 flex items-center justify-center text-white/70 active:scale-90">
            <Settings size={18} />
          </button>
        </div>
        <div className="flex items-center gap-3">
          <span className="min-w-0 flex items-center gap-1.5 text-[13px] text-white/50 leading-tight">
            {!online
              ? <><WifiOff size={13} className="text-amber-300" /><span className="text-amber-200/80">Offline · last fetched</span></>
              : kiosks > 0
                ? <><Radio size={13} className="text-emerald-300" />Kiosk connected</>
                : <><Radio size={13} className="text-white/30" />No kiosk online</>}
          </span>
          {/* The kiosk's mode. Work and Rest are one shared setting, so this
              switches the wall as well as this screen's colours. Locked is not
              offered from here: unlocking wants the PIN, on the kiosk. */}
          <div className="ml-auto shrink-0">
            {mode === 'locked' ? (
              <span className="h-10 px-3 rounded-full bg-white/5 border border-white/10 flex items-center gap-1.5 text-[13px] text-white/50">
                <Lock size={14} />Kiosk locked
              </span>
            ) : (
              <div role="radiogroup" aria-label="Mode" className="h-10 p-1 rounded-full bg-white/5 border border-white/10 flex">
                <button type="button" role="radio" aria-checked={mode === 'work'} onClick={() => { if (mode !== 'work') setMode('work') }}
                  className={`h-8 px-3.5 rounded-full text-[13px] font-semibold flex items-center gap-1.5 transition ${mode === 'work' ? 'bg-cyan-500/30 text-cyan-100' : 'text-white/45'}`}>
                  <Briefcase size={14} />Work
                </button>
                <button type="button" role="radio" aria-checked={mode === 'rest'} onClick={() => { if (mode !== 'rest') setMode('rest') }}
                  className={`h-8 px-3.5 rounded-full text-[13px] font-semibold flex items-center gap-1.5 transition ${mode === 'rest' ? 'bg-violet-500/30 text-violet-100' : 'text-white/45'}`}>
                  <Moon size={14} />Rest
                </button>
              </div>
            )}
          </div>
        </div>
        {/* What the server check-up still wants done: stays here until it is
            fixed, so closing the report by mistake never loses it. */}
        {checkupTodo > 0 && (
          <button type="button" onClick={openCheckup}
            className="h-14 px-4 rounded-2xl bg-amber-500/15 border border-amber-400/45 flex items-center gap-3 text-left active:scale-[0.98]">
            <Stethoscope size={22} className="text-amber-200 shrink-0" />
            <span className="flex-1 min-w-0">
              <span className="block text-[16px] font-bold leading-tight text-amber-50">{checkupTodo} {checkupTodo === 1 ? 'thing needs' : 'things need'} you</span>
              <span className="block text-[13px] text-amber-100/70 leading-tight truncate">Server check-up · {checkupHeadline}</span>
            </span>
            <ChevronRight size={20} className="text-amber-100/70 shrink-0" />
          </button>
        )}
        {/* The year in review, around New Year only. */}
        {inWrappedSeason() && (
          <button type="button" onClick={() => openWrapped()}
            className="h-14 px-4 rounded-2xl bg-gradient-to-r from-violet-600/70 to-pink-500/70 border border-pink-300/30 flex items-center gap-3 text-left active:scale-[0.98]">
            <Sparkles size={22} className="text-pink-100 shrink-0" />
            <span className="flex-1 min-w-0">
              <span className="block text-[16px] font-bold leading-tight">Your {wrappedYear()} Wrapped</span>
              <span className="block text-[13px] text-white/75 leading-tight">The year on TouchSphere, in a minute</span>
            </span>
            <ChevronRight size={20} className="text-white/70 shrink-0" />
          </button>
        )}
      </div>

      {agent ? (
        <div className="flex-1 min-h-0 flex flex-col items-center justify-end pb-4 gap-3 pointer-events-none">
          <p className="text-[13px] text-white/50 text-center px-8 leading-snug">
            {voice.isListening ? 'Listening…' : voice.isThinking ? 'Thinking…' : voice.isSpeaking ? 'Speaking' : 'Tap the sphere to talk, or type below'}
          </p>
          {/* Typing is the phone's natural way in — a phone is often somewhere
              speaking to it would be odd — and it runs the same turn as speech. */}
          <div data-keyboard-keep className="pointer-events-auto w-full px-4 flex items-end gap-2 kb-room">
            <div className="flex-1 min-w-0">
              <TouchInput
                value={typed}
                onChange={setTyped}
                multiline
                rows={1}
                placeholder="Type to her…"
                ariaLabel="Type a message to the assistant"
                className="w-full bg-white/10 text-white rounded-2xl px-4 py-3 text-[16px] leading-relaxed
                           placeholder:text-white/30 border border-hairline"
              />
            </div>
            <button
              type="button"
              onClick={() => { const t = typed.trim(); if (!t) return; voice.sendText(t); setTyped('') }}
              disabled={!typed.trim()}
              aria-label="Send"
              className="h-12 w-12 rounded-2xl bg-amber-400/25 border border-amber-300/40 text-amber-100
                         flex items-center justify-center active:scale-95 transition disabled:opacity-40"
            >
              <SendHorizontal size={18} />
            </button>
          </div>
        </div>
      ) : (
      <div className="flex-1 min-h-0 overflow-y-auto px-5 pb-4 flex flex-col gap-4">
        {/* Today: the way into the Time panel, which has no tab here. */}
        <TodayCard onOpen={() => setOpen('time')} timersRunning={timersRunning} />

        {/* Claude: what wants you, in its own words; the chats whose outcome
            you have not read; then what is open, by title. Absent until a
            computer has ever reported. Nothing here is under 14px: it is read
            on a phone at a glance, like the wall. */}
        {agents.view && (agents.view.seen || agents.view.machines.length > 0) && (
          <section>
            <SectionHead colour={AGENTS_ACCENT} aside={summary(agents.view, agents.offline).head}>Claude</SectionHead>
            <button type="button" onClick={() => setOpen('agents')}
              className="w-full text-left rounded-[24px] border p-4 flex flex-col gap-3 active:scale-[0.99] transition"
              style={waiting.length && !agents.offline
                ? glassStyle(AGENTS_ACCENT)
                : { borderColor: 'rgba(255,255,255,0.1)', background: 'rgba(255,255,255,0.05)' }}>
              {agents.offline ? (
                // What it last said is not what is true now, so none of it is shown.
                <p className="text-[15px] text-white/60 leading-snug">The dashboard is not answering.</p>
              ) : (
                <>
                  {waiting.slice(0, 1).map(s => (
                    <div key={s.key} className="min-w-0">
                      <p className="text-[14px] uppercase tracking-widest font-semibold" style={{ color: AGENTS_ACCENT }}>Needs you</p>
                      <p className="text-[17px] font-semibold leading-snug line-clamp-2 [overflow-wrap:anywhere]">{sessionTitle(s, agents.now)}</p>
                      <p className="text-[15px] text-white/70 leading-snug line-clamp-3 [overflow-wrap:anywhere]">{stateLine(s, agents.now)} · {placeName(s)}</p>
                    </div>
                  ))}
                  {waiting.length > 1 && <p className="text-[14px] font-semibold" style={{ color: AGENTS_ACCENT }}>+{waiting.length - 1} more need you</p>}
                  {unread.slice(0, 1).map(u => (
                    <div key={u.id} className="min-w-0">
                      <p className="text-[14px] uppercase tracking-widest font-semibold" style={{ color: u.state === 'done' ? YOUR_TURN : FAILED }}>
                        {u.state === 'done' ? 'Claude answered' : 'A chat failed'}
                      </p>
                      <p className="text-[16px] font-semibold leading-snug truncate">{u.title}</p>
                      {u.line ? <p className="text-[15px] text-white/65 leading-snug line-clamp-2 [overflow-wrap:anywhere]">{u.line}</p> : null}
                    </div>
                  ))}
                  {unread.length > 1 && <p className="text-[14px] text-white/55">+{unread.length - 1} more chats to read</p>}
                  {activeSessions(agents.view).slice(0, 2).map(s => (
                    <div key={s.key} className={`flex items-start gap-2.5 min-w-0 ${s.quiet ? 'opacity-55' : ''}`}>
                      <span className="mt-[7px] w-2.5 h-2.5 rounded-full shrink-0" style={{ background: s.known ? STATE_DOT[s.state] : STATE_DOT.ended }} />
                      <span className="min-w-0 flex-1">
                        <span className="block text-[16px] font-medium leading-snug truncate">{sessionTitle(s, agents.now)}</span>
                        <span className="block text-[14px] text-white/55 leading-snug line-clamp-2 [overflow-wrap:anywhere]">{stateLine(s, agents.now)} · {placeName(s)}</span>
                      </span>
                    </div>
                  ))}
                  {waiting.length === 0 && unread.length === 0 && activeSessions(agents.view).length === 0 && (
                    <p className="text-[15px] text-white/50">All quiet.</p>
                  )}
                </>
              )}
              <span className="text-[14px] text-white/45 flex items-center gap-1">Open <ChevronRight size={15} /></span>
            </button>
          </section>
        )}

        {/* The wall's other corners, in the wall's own words: one tile each,
            a tap opens the same panel. They were only badges on the tab bar,
            so "how did the apps do" or "anything overdue" took a tap each. */}
        {tiles.length > 0 && (
          <section>
            <SectionHead>{mode === 'work' ? 'At work' : 'At rest'}</SectionHead>
            <div className="grid grid-cols-2 gap-3">
              {tiles.map((t, i) => (
                <button key={t.id} type="button" onClick={() => setOpen(t.id)}
                  className={`${tiles.length % 2 === 1 && i === tiles.length - 1 ? 'col-span-2' : ''} min-w-0 text-left rounded-[24px] border p-3.5 flex flex-col items-start gap-2 active:scale-[0.98] transition`}
                  style={glassStyle(t.accent)}>
                  <span className="flex items-center gap-2.5 w-full min-h-[32px]">
                    <span className="shrink-0 w-8 h-8 rounded-xl flex items-center justify-center" style={{ color: t.accent, background: `${t.accent}26` }} aria-hidden>{t.icon}</span>
                    <span className="text-[16px] font-semibold leading-none text-white/90">{t.title}</span>
                    {t.badge && <span className="ml-auto flex items-center gap-2">{t.badge}</span>}
                  </span>
                  {t.body}
                </button>
              ))}
            </div>
          </section>
        )}

        {/* Now on the kiosk. With no kiosk online the header already says so,
            so the section only appears when there is a wall to talk to. */}
        {(live || kiosks > 0) && (
        <section>
          <SectionHead>On the kiosk</SectionHead>
          <div className="rounded-[24px] bg-white/5 border border-white/10 p-4">
            {live ? (
              <>
                <div className="flex items-center gap-3">
                  <div className="w-12 h-[72px] rounded-lg overflow-hidden bg-white/5 shrink-0">
                    {live.thumb && <img src={plexImg(live.thumb, 96) ?? ''} alt="" className="w-full h-full object-cover" />}
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="text-[16px] font-semibold leading-snug line-clamp-2">{live.title}</p>
                    <p className="text-[14px] text-white/55 mt-1 tabular-nums">
                      {live.state === 'paused' ? 'Paused' : 'Playing'} · {fmtClock(live.timeMs)}{live.durationMs ? ` / ${fmtClock(live.durationMs)}` : ''}
                    </p>
                    {live.durationMs > 0 && (
                      <div className="h-1 mt-2 bg-white/10 rounded-full overflow-hidden">
                        <div className="h-full bg-[#e5a00d]" style={{ width: `${Math.min(100, (live.timeMs / live.durationMs) * 100)}%` }} />
                      </div>
                    )}
                  </div>
                </div>
                <div className="flex gap-2 mt-3">
                  <button type="button" disabled={busy !== null}
                    onClick={() => void remote(live.state === 'paused' ? 'resume' : 'pause')}
                    className="flex-1 h-12 rounded-xl bg-[#e5a00d] text-black font-semibold flex items-center justify-center gap-2 active:scale-95 disabled:opacity-50">
                    {live.state === 'paused' ? <><Play size={18} fill="currentColor" />Resume</> : <><Pause size={18} fill="currentColor" />Pause</>}
                  </button>
                  <button type="button" disabled={busy !== null} onClick={() => void remote('stop')} aria-label="Stop"
                    className="w-12 h-12 rounded-xl bg-white/10 border border-hairline flex items-center justify-center active:scale-95 disabled:opacity-50">
                    <Square size={16} fill="currentColor" />
                  </button>
                </div>
              </>
            ) : (
              <p className="text-white/50 text-[15px]">Nothing playing on the kiosk.</p>
            )}
          </div>
        </section>
        )}

        {/* Couch mode: the TV's second screen, and the roulette. In rest mode,
            or whenever a TV is playing, since that is when it is wanted. */}
        {plexOk && (rest || onTv) && (
          <section>
            <SectionHead colour="#e5a00d">{onTv ? `On ${onTv.player.title}` : 'Couch'}</SectionHead>
            <button type="button" onClick={() => openCouch()}
              className="w-full text-left rounded-[24px] border p-3 flex items-center gap-3 active:scale-[0.99] transition" style={glassStyle('#e5a00d')}>
              <div className="w-12 h-[72px] rounded-lg overflow-hidden bg-white/5 shrink-0 flex items-center justify-center text-[#e5a00d]">
                {onTv?.thumb ? <img src={plexImg(onTv.thumb, 96) ?? ''} alt="" className="w-full h-full object-cover" /> : <Sofa size={22} />}
              </div>
              <div className="min-w-0 flex-1">
                <p className="text-[16px] font-semibold leading-snug line-clamp-2">
                  {onTv ? `${onTv.heading}${onTv.label ? ` · ${onTv.label}` : ''}` : 'Pick something for us'}
                </p>
                <p className="text-[14px] text-white/60 mt-1">{onTv ? `${onTv.player.state === 'paused' ? 'Paused · ' : ''}Who's in it, up next, pause` : 'Spin through your list and what is trending'}</p>
              </div>
              <ChevronRight size={18} className="text-white/40 shrink-0" />
            </button>
          </section>
        )}

        {/* Up next */}
        {rest && plexOk && next && (
          <section>
            <SectionHead colour="#e5a00d">Continue watching</SectionHead>
            <div className="rounded-[24px] bg-white/5 border border-white/10 p-3 flex items-center gap-3">
              <div className="w-12 h-[72px] rounded-lg overflow-hidden bg-white/5 shrink-0">
                {plexImg(next.thumb ?? next.grandparentThumb, 96) && <img src={plexImg(next.thumb ?? next.grandparentThumb, 96) ?? ''} alt="" className="w-full h-full object-cover" />}
              </div>
              <div className="min-w-0 flex-1">
                <p className="text-[16px] font-semibold leading-snug line-clamp-2">{nextLine(next)}</p>
                {next.viewOffset && next.duration ? <p className="text-[14px] text-white/55 mt-0.5">{Math.round((next.duration - next.viewOffset) / 60000)} min left</p> : null}
                <div className="flex gap-2 mt-2">
                  <button type="button" disabled={busy !== null || kiosks === 0}
                    onClick={() => void remote('play', next.key, nextLine(next))}
                    className="h-11 px-3 rounded-xl bg-[#e5a00d] text-black text-[14px] font-semibold flex items-center gap-1.5 active:scale-95 disabled:opacity-40">
                    <Tv size={15} />On the kiosk
                  </button>
                  <button type="button"
                    onClick={() => openPlexPlayer({ key: next.key, title: nextLine(next) })}
                    className="h-11 px-3 rounded-xl bg-white/10 border border-hairline text-[14px] font-semibold flex items-center gap-1.5 active:scale-95">
                    <Play size={15} fill="currentColor" />Here
                  </button>
                </div>
              </div>
            </div>
          </section>
        )}

        {rest && (
          <p className="text-white/40 text-[14px] leading-relaxed">
            To put a film on the wall, open it in Plex and pick “TouchSphere kiosk” under Play on…
          </p>
        )}
      </div>
      )}

      {/* Tab bar: Agents and Mail/Plex, the assistant, Apps/Draw and Tasks/List. */}
      <div className="shrink-0 border-t border-white/10 bg-black/70 backdrop-blur-xl px-2 pt-2 pb-1 flex items-end pointer-events-auto">
        {TABS.map((t, i) => (
          <Fragment key={t.id}>
            {i === 2 && (
              <div className="flex-1 flex flex-col items-center justify-end -mt-7">
                <button type="button" onClick={() => setAgent(!agent)} aria-pressed={agent} aria-label={assistant.name}
                  className={`w-[68px] h-[68px] rounded-full flex items-center justify-center border-2 transition active:scale-95 shadow-lg ${
                    agent
                      ? rest ? 'bg-violet-500/30 border-violet-300 text-violet-100 shadow-violet-500/30'
                             : 'bg-cyan-500/30 border-cyan-300 text-cyan-100 shadow-cyan-500/30'
                      : 'bg-black border-white/40 text-white/80'}`}>
                  <span className={`w-[52px] h-[52px] rounded-full flex items-center justify-center ${agent ? 'bg-white/10' : 'bg-white/5'}`}>
                    <Sparkles size={26} />
                  </span>
                </button>
                {/* Named after the assistant: with an Agents tab beside it, "Agent" meant two things. */}
                <span className={`text-[12px] font-medium mt-1 ${agent ? (rest ? 'text-violet-200' : 'text-cyan-200') : 'text-white/60'}`}>{assistant.name}</span>
              </div>
            )}
            <button type="button"
              onClick={() => setOpen(t.id)}
              className={`flex-1 h-14 rounded-xl flex flex-col items-center justify-center gap-1 text-[12px] font-medium relative active:bg-white/10 ${
                activeTab === t.id ? (rest ? 'text-violet-200' : 'text-cyan-200') : 'text-white/60'}`}>
              {t.icon}{t.label}
              {t.badge ? <span className="absolute top-1 right-3 min-w-[18px] h-[18px] px-1 rounded-full text-black text-[10px] font-bold flex items-center justify-center" style={{ background: t.badgeColor ?? '#e5a00d' }}>{t.badge}</span> : null}
            </button>
          </Fragment>
        ))}
      </div>
    </div>
  )
}
