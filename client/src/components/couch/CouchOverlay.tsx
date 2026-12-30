// Couch mode: the kiosk as a second screen while Plex plays on the TV.
//
// What the screen answers, top to bottom, is the order the questions come up
// on a sofa: what is on and how long is left (with pause, since the remote is
// never where anyone is), who is in it (guest stars marked, because "who is
// that?" is usually about the guest), what comes on after this, what is
// waiting on the Watch/Play list, and — when nobody can decide — the roulette.
//
// THE STACK: 9080, above an expanded corner (9000) so it can be opened from
// the Plex panel, below the guide (9100), the browser window (9200) and the
// Plex player (9300) — a film started here with "Play here" has to cover it.
//
// Opened three ways, all through the useCouch store: by the TV starting
// (`plex-couch` frame, App.tsx, `auto` so it leaves again when the TV stops),
// by the Plex corner's sofa button, and by the voice tools whats_on_tv and
// pick_for_us. A tap anywhere inside turns an automatic screen into a kept one.

import { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { Clapperboard, Loader2, Pause, Play, Sofa, Square, Tv, X } from 'lucide-react'
import {
  closeCouch, couchApi, couchAutoOn, posterFor, refreshCouch, fmtClock, keepCouch, liveOffset, setCouchAuto,
  useCouchNow, useCouchTarget, type CouchListItem, type CouchPick, type CouchSession,
} from '../../hooks/useCouch'
import { plexArt, plexImg } from '../../hooks/usePlex'
import { CouchRoulette } from './CouchRoulette'
import { PickCard, type PlayTarget } from './PickCard'

const AMBER = '#e5a00d'

function useTick(on: boolean, ms = 1000): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!on) return
    const t = setInterval(() => setNow(Date.now()), ms)
    return () => clearInterval(t)
  }, [on, ms])
  return now
}

function endsAt(s: CouchSession, now: number): string | null {
  if (!s.durationMs) return null
  const left = s.durationMs - liveOffset(s, now)
  return new Date(now + Math.max(0, left)).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
}

function Section({ title, children, right }: { title: string; children: React.ReactNode; right?: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-3">
      <div className="flex items-center gap-2">
        <span className="w-2 h-2 rounded-full" style={{ background: AMBER }} />
        <h2 className="text-[18px] font-semibold text-white">{title}</h2>
        <div className="ml-auto">{right}</div>
      </div>
      {children}
    </section>
  )
}

function NowCard({ s, now, onTouch, refresh }: { s: CouchSession; now: number; onTouch: () => void; refresh: () => void }) {
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [confirmStop, setConfirmStop] = useState(false)
  const pos = liveOffset(s, now)
  const pct = s.durationMs ? Math.min(100, (pos / s.durationMs) * 100) : 0
  const ends = endsAt(s, now)
  const paused = s.player.state === 'paused'
  const poster = plexImg(s.thumb, 300)

  const send = async (action: 'pause' | 'play' | 'stop') => {
    onTouch()
    setBusy(action); setError(null)
    try { await couchApi.tv(s.player.id, action); setTimeout(refresh, 1200) }
    catch (e) { setError(e instanceof Error ? e.message : String(e)) }
    finally { setBusy(null); setConfirmStop(false) }
  }

  return (
    <div className="rounded-[28px] bg-white/[0.06] border border-white/10 p-4 flex gap-4">
      <div className="w-[84px] sm:w-[120px] shrink-0 rounded-2xl overflow-hidden bg-white/5 aspect-[2/3] self-start">
        {poster && <img src={poster} alt="" className="w-full h-full object-cover" />}
      </div>
      <div className="min-w-0 flex-1 flex flex-col gap-1.5">
        <div className="text-[22px] sm:text-[26px] font-semibold leading-tight text-white line-clamp-2">{s.heading}</div>
        {s.type === 'episode' && (
          <div className="text-[18px] text-white/85 leading-snug line-clamp-2">
            {s.label && <span style={{ color: AMBER }}>{s.label} · </span>}{s.title}
          </div>
        )}
        <div className="text-[15px] text-white/55">
          {[s.year, ...(s.genres ?? []), s.contentRating, s.rating ? `★ ${s.rating.toFixed(1)}` : null].filter(Boolean).join(' · ')}
        </div>
        <div className="mt-2">
          <div className="h-2 rounded-full bg-white/10 overflow-hidden">
            <div className="h-full rounded-full transition-[width] duration-1000 ease-linear" style={{ width: `${pct}%`, background: AMBER }} />
          </div>
          <div className="flex justify-between text-[15px] text-white/65 mt-1.5 tabular-nums">
            <span>{fmtClock(pos)}{s.durationMs ? ` / ${fmtClock(s.durationMs)}` : ''}</span>
            <span>{paused ? 'Paused' : ends ? `Ends ${ends}` : ''}</span>
          </div>
        </div>
        <div className="flex flex-wrap gap-2 mt-2">
          <button type="button" onClick={() => void send(paused ? 'play' : 'pause')} disabled={!!busy}
            className="h-12 px-5 rounded-full text-black text-[16px] font-semibold flex items-center gap-2 active:scale-95 disabled:opacity-60" style={{ background: AMBER }}>
            {busy === 'pause' || busy === 'play' ? <Loader2 size={18} className="animate-spin" /> : paused ? <Play size={18} fill="currentColor" /> : <Pause size={18} fill="currentColor" />}
            {paused ? 'Resume' : 'Pause'}
          </button>
          {confirmStop ? (
            <button type="button" onClick={() => void send('stop')} disabled={!!busy}
              className="h-12 px-5 rounded-full bg-red-500/80 text-white text-[16px] font-semibold flex items-center gap-2 active:scale-95">
              <Square size={16} fill="currentColor" /> Tap again to stop
            </button>
          ) : (
            <button type="button" onClick={() => { onTouch(); setConfirmStop(true); setTimeout(() => setConfirmStop(false), 4000) }}
              className="h-12 px-5 rounded-full bg-white/10 border border-white/15 text-white text-[16px] flex items-center gap-2 active:scale-95">
              <Square size={16} /> Stop
            </button>
          )}
        </div>
        {error && <div className="text-[15px] text-red-300">{error}</div>}
      </div>
    </div>
  )
}

function Cast({ s, onTouch }: { s: CouchSession; onTouch: () => void }) {
  const [all, setAll] = useState(false)
  const guests = s.cast.filter(p => p.guest).length
  const shown = all ? s.cast : s.cast.slice(0, 9)
  if (!s.cast.length) return <p className="text-[16px] text-white/60">Plex has no cast for this one.</p>
  return (
    <>
      <div className="grid grid-cols-[repeat(auto-fill,minmax(104px,1fr))] sm:grid-cols-[repeat(auto-fill,minmax(150px,1fr))] gap-3">
        {shown.map(p => {
          const img = plexImg(p.thumb, 200)
          return (
            <div key={`${p.name}-${p.role ?? ''}`} className="rounded-2xl bg-white/[0.05] border border-white/10 p-3 flex flex-col items-center text-center gap-1.5">
              <div className="w-[72px] h-[72px] sm:w-[84px] sm:h-[84px] rounded-full overflow-hidden bg-white/10 flex items-center justify-center text-[24px] text-white/60">
                {img ? <img src={img} alt="" className="w-full h-full object-cover" /> : p.name.split(' ').map(w => w[0]).slice(0, 2).join('')}
              </div>
              <div className="text-[16px] font-semibold text-white leading-tight line-clamp-2">{p.name}</div>
              {p.role && <div className="text-[14px] text-white/60 leading-tight line-clamp-2">{p.role}</div>}
              {p.guest && <span className="text-[13px] px-2 py-0.5 rounded-full" style={{ background: `${AMBER}33`, color: AMBER }}>Guest star</span>}
            </div>
          )
        })}
      </div>
      {s.cast.length > shown.length || all ? (
        <button type="button" onClick={() => { onTouch(); setAll(a => !a) }}
          className="h-11 self-start px-4 rounded-full bg-white/10 border border-white/15 text-[15px] text-white active:bg-white/20">
          {all ? 'Show fewer' : `Show all ${s.cast.length}${guests ? ` · ${guests} guest${guests === 1 ? '' : 's'}` : ''}`}
        </button>
      ) : null}
      {s.directors.length > 0 && <p className="text-[15px] text-white/55">Directed by {s.directors.join(', ')}</p>}
    </>
  )
}

function listPick(i: CouchListItem): CouchPick {
  return {
    id: `list:${i.id}`, title: i.title, type: i.type, source: 'list',
    ...(i.plexKey ? { plexKey: i.plexKey } : {}),
    ...(i.cover ? { cover: i.cover } : {}),
    ...(i.thumb ? { thumb: i.thumb } : {}),
  }
}

export function CouchOverlay() {
  const target = useCouchTarget()
  const open = !!target
  const data = useCouchNow(open, 20_000)
  const now = useTick(open && data?.session?.player.state === 'playing')
  const [auto, setAuto] = useState(couchAutoOn)
  // Which list poster is open, for this opening only.
  const [picked, setPicked] = useState<{ seq: number; pick: CouchPick } | null>(null)
  const chosen = picked && picked.seq === target?.seq ? picked.pick : null
  const setChosen = (p: CouchPick | null) => setPicked(p && target ? { seq: target.seq, pick: p } : null)
  const [refreshing, setRefreshing] = useState(false)
  const touch = keepCouch

  const refresh = () => {
    setRefreshing(true)
    void refreshCouch().finally(() => setRefreshing(false))
  }

  const s = data?.session ?? null
  const tv: PlayTarget | null = s ? { id: s.player.id, title: s.player.title } : null
  const art = plexArt(s?.art, 1280)
  const spin = useMemo(() => target?.spin ? { ...target.spin, seq: target.seq } : undefined, [target])

  // Leave with the TV when it opened by itself.
  useEffect(() => {
    if (target?.auto && data && !data.session) closeCouch()
  }, [target?.auto, data])

  if (!target) return null

  return createPortal(
    <div className="fixed inset-0 z-[9080] bg-[#07080d] text-white" onPointerDown={touch}>
      {art && (
        <div className="absolute inset-0 pointer-events-none">
          <img src={art} alt="" className="w-full h-full object-cover opacity-30 blur-[2px]" />
          <div className="absolute inset-0 bg-gradient-to-b from-[#07080d]/60 via-[#07080d]/85 to-[#07080d]" />
        </div>
      )}
      <button
        type="button"
        onClick={closeCouch}
        aria-label="Close"
        className="absolute z-10 w-14 h-14 rounded-full bg-glass-2 border border-hairline flex items-center justify-center text-white/80 active:scale-90 active:bg-white/25"
        style={{ top: 'calc(0.75rem + env(safe-area-inset-top))', right: 'calc(0.75rem + env(safe-area-inset-right))' }}
      >
        <X size={26} strokeWidth={2.25} />
      </button>

      <div className="relative h-full overflow-y-auto overscroll-contain">
        <div className="max-w-[1200px] mx-auto px-5 pb-10 flex flex-col gap-6" style={{ paddingTop: 'calc(1rem + env(safe-area-inset-top))' }}>
          <header className="flex items-center gap-3 pr-16 min-h-14">
            <span className="w-11 h-11 rounded-2xl flex items-center justify-center" style={{ background: `${AMBER}26`, color: AMBER }}><Sofa size={22} /></span>
            <div className="min-w-0">
              <div className="text-[22px] font-semibold leading-tight">Couch mode</div>
              <div className="text-[15px] text-white/60 truncate flex items-center gap-1.5">
                {s ? <><Tv size={15} /> On {s.player.title}{s.user ? ` · ${s.user}` : ''}</> : data ? 'Nothing is playing on a TV' : 'Looking for the TV…'}
                {refreshing && <Loader2 size={14} className="animate-spin" />}
              </div>
            </div>
          </header>

          {data === null && (
            <div className="flex items-center gap-2 text-white/60 text-[16px]"><Loader2 size={18} className="animate-spin" /> Asking Plex what's on…</div>
          )}

          <div className="grid lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-6 items-start">
            <div className="flex flex-col gap-6 min-w-0">
              {s && <NowCard s={s} now={now} onTouch={touch} refresh={refresh} />}
              {s && (
                <Section title="Who's in it">
                  <Cast s={s} onTouch={touch} />
                </Section>
              )}
              {data?.upNext && (
                <Section title="Up next">
                  <div className="rounded-3xl bg-white/[0.06] border border-white/10 overflow-hidden flex gap-4 p-3">
                    <div className="w-40 shrink-0 rounded-2xl overflow-hidden bg-white/5 aspect-video">
                      {data.upNext.thumb && <img src={plexArt(data.upNext.thumb, 320) ?? ''} alt="" className="w-full h-full object-cover" />}
                    </div>
                    <div className="min-w-0 flex-1 flex flex-col gap-1">
                      {data.upNext.label && <div className="text-[15px]" style={{ color: AMBER }}>{data.upNext.label}</div>}
                      <div className="text-[18px] font-semibold leading-tight line-clamp-2">{data.upNext.title}</div>
                      {data.upNext.summary && <p className="text-[15px] text-white/65 leading-snug line-clamp-2">{data.upNext.summary}</p>}
                    </div>
                  </div>
                  <PickCardButton next={data.upNext} tv={tv} onTouch={touch} />
                </Section>
              )}
              {data && data.others.length > 0 && (
                <p className="text-[15px] text-white/55">Also playing: {data.others.map(o => `${o.title} on ${o.player}`).join(' · ')}</p>
              )}
            </div>

            <div className="flex flex-col gap-6 min-w-0">
              {data && data.list.length > 0 && (
                <Section title="On your list">
                  <div className="flex gap-3 overflow-x-auto pb-1 -mx-1 px-1 snap-x">
                    {data.list.map(i => {
                      const p = listPick(i)
                      const active = chosen?.id === p.id
                      return (
                        <button key={i.id} type="button" onClick={() => { touch(); setChosen(active ? null : p) }}
                          className={`snap-start shrink-0 w-[108px] text-left flex flex-col gap-1.5 ${active ? '' : 'opacity-90'}`}>
                          <div className={`w-full aspect-[2/3] rounded-2xl overflow-hidden bg-white/5 border-2 ${active ? '' : 'border-transparent'}`} style={active ? { borderColor: AMBER } : undefined}>
                            {posterFor(p, 220)
                              ? <img src={posterFor(p, 220)!} alt="" className="w-full h-full object-cover" />
                              : <div className="w-full h-full flex items-center justify-center p-2 text-center text-[14px] text-white/60"><Clapperboard size={22} /></div>}
                          </div>
                          <span className="text-[14px] leading-tight text-white/85 line-clamp-2">{i.title}</span>
                        </button>
                      )
                    })}
                  </div>
                  {chosen && <PickCard key={chosen.id} pick={chosen} tv={tv} onTouch={touch} />}
                </Section>
              )}

              <Section title="Pick for us">
                <CouchRoulette key={target.seq} autoSpin={spin} onTouch={touch} tv={tv} />
              </Section>

              <label className="flex items-center gap-3 rounded-2xl bg-white/[0.04] border border-white/10 px-4 py-3">
                <input
                  type="checkbox"
                  checked={auto}
                  onChange={e => { setAuto(e.target.checked); setCouchAuto(e.target.checked) }}
                  className="w-6 h-6 accent-[#e5a00d]"
                />
                <span className="text-[16px] text-white/80 leading-snug">Open by itself on this screen when something starts on the TV</span>
              </label>
            </div>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  )
}

/** "Play next on the TV" for the up-next episode, through the same card buttons. */
function PickCardButton({ next, tv, onTouch }: { next: { key: string; title: string }; tv: PlayTarget | null; onTouch: () => void }) {
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<string | null>(null)
  if (!tv) return null
  const go = async () => {
    onTouch(); setBusy(true); setNote(null)
    try { await couchApi.play(next.key, tv.id); setNote(`Starting it on ${tv.title}.`) }
    catch (e) { setNote(e instanceof Error ? e.message : String(e)) }
    finally { setBusy(false) }
  }
  return (
    <div className="flex items-center gap-3 flex-wrap">
      <button type="button" onClick={() => void go()} disabled={busy}
        className="h-12 px-5 rounded-full bg-white/10 border border-white/15 text-white text-[16px] flex items-center gap-2 active:scale-95 disabled:opacity-60">
        {busy ? <Loader2 size={18} className="animate-spin" /> : <Play size={18} />} Play it now on {tv.title}
      </button>
      {note && <span className="text-[15px] text-white/75">{note}</span>}
    </div>
  )
}
