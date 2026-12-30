// One title the couch screen is offering: what the roulette landed on, or a
// poster tapped in "On your list". Its buttons are what anyone does next:
// put it on the TV, play it here, or — for something not in the library —
// ask Seerr for it.

import { useState } from 'react'
import { Check, Loader2, Monitor, Plus, RotateCw, Tv } from 'lucide-react'
import { couchApi, closeCouch, posterFor, type CouchPick } from '../../hooks/useCouch'
import { openPlexPlayer, plexApi, type PlexPlayerInfo } from '../../hooks/usePlex'

/** The TV the couch screen is about, when one is playing. */
export interface PlayTarget { id: string; title: string }


export function PickCard({ pick, tv, onTouch, onAgain }: {
  pick: CouchPick
  tv: PlayTarget | null
  onTouch: () => void
  onAgain?: () => void
}) {
  const [busy, setBusy] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const [players, setPlayers] = useState<PlexPlayerInfo[] | null>(null)
  const [requested, setRequested] = useState(!!pick.requested)
  const [broken, setBroken] = useState(false)
  const src = broken ? null : posterFor(pick, 300)

  const run = async (what: string, fn: () => Promise<void>) => {
    onTouch()
    setBusy(what); setNote(null)
    try { await fn() } catch (e) { setNote(e instanceof Error ? e.message : String(e)) }
    finally { setBusy(null) }
  }

  const playOn = (player: PlayTarget) => run('tv', async () => {
    const r = await couchApi.play(pick.plexKey!, player.id)
    setNote(`Starting ${r.title} on ${player.title}.`)
    setPlayers(null)
  })

  const onTv = () => {
    if (tv) { void playOn(tv); return }
    void run('players', async () => {
      const r = await plexApi.players()
      if (!r.players.length) throw new Error('No Plex TV app is announcing itself right now. Open Plex on the TV first.')
      if (r.players.length === 1) { const p = r.players[0]!; await playOn({ id: p.id, title: p.name }); return }
      setPlayers(r.players)
    })
  }

  const playHere = () => run('here', async () => {
    const r = await couchApi.play(pick.plexKey!)
    closeCouch()
    openPlexPlayer({ key: r.key, title: r.title })
  })

  const request = () => run('request', async () => {
    await plexApi.request(pick.mediaType!, pick.tmdbId!)
    setRequested(true)
    setNote('Requested. It will show up in Plex once it has downloaded.')
  })

  return (
    <div className="rounded-3xl bg-white/[0.06] border border-white/10 p-4 flex gap-4">
      <div className="w-28 shrink-0 rounded-2xl overflow-hidden bg-white/5 aspect-[2/3]">
        {src
          ? <img src={src} alt="" className="w-full h-full object-cover" onError={() => setBroken(true)} />
          : <div className="w-full h-full flex items-center justify-center p-2 text-center text-[15px] text-white/70 leading-tight">{pick.title}</div>}
      </div>
      <div className="min-w-0 flex-1 flex flex-col gap-2">
        <div>
          <div className="text-[22px] font-semibold leading-tight text-white">{pick.title}</div>
          <div className="text-[15px] text-white/60 mt-0.5">
            {[pick.year, pick.type === 'show' ? 'Show' : 'Film', pick.source === 'list' ? 'From your list' : 'Trending this week'].filter(Boolean).join(' · ')}
          </div>
        </div>
        {pick.summary && <p className="text-[15px] text-white/75 leading-snug line-clamp-3">{pick.summary}</p>}
        <div className="flex flex-wrap gap-2 mt-1">
          {pick.plexKey && (
            <button type="button" onClick={onTv} disabled={!!busy}
              className="h-12 px-4 rounded-full bg-[#e5a00d] text-black text-[16px] font-semibold flex items-center gap-2 active:scale-95 disabled:opacity-60">
              {busy === 'tv' || busy === 'players' ? <Loader2 size={18} className="animate-spin" /> : <Tv size={18} />}
              {tv ? `Play on ${tv.title}` : 'Play on the TV'}
            </button>
          )}
          {pick.plexKey && (
            <button type="button" onClick={playHere} disabled={!!busy}
              className="h-12 px-4 rounded-full bg-white/10 border border-white/15 text-white text-[16px] flex items-center gap-2 active:scale-95 disabled:opacity-60">
              <Monitor size={18} /> Play here
            </button>
          )}
          {!pick.plexKey && pick.tmdbId && pick.mediaType && (
            requested
              ? <span className="h-12 px-4 rounded-full bg-white/5 text-white/70 text-[16px] flex items-center gap-2"><Check size={18} /> Requested</span>
              : <button type="button" onClick={request} disabled={!!busy}
                  className="h-12 px-4 rounded-full bg-[#e5a00d] text-black text-[16px] font-semibold flex items-center gap-2 active:scale-95 disabled:opacity-60">
                  {busy === 'request' ? <Loader2 size={18} className="animate-spin" /> : <Plus size={18} />} Request it
                </button>
          )}
          {!pick.plexKey && !pick.tmdbId && (
            <span className="text-[15px] text-white/60 self-center">Not in the Plex library yet.</span>
          )}
          {onAgain && (
            <button type="button" onClick={onAgain} disabled={!!busy}
              className="h-12 px-4 rounded-full bg-white/10 border border-white/15 text-white text-[16px] flex items-center gap-2 active:scale-95 disabled:opacity-60">
              <RotateCw size={18} /> Spin again
            </button>
          )}
        </div>
        {players && (
          <div className="flex flex-wrap gap-2">
            {players.map(p => (
              <button key={p.id} type="button" onClick={() => void playOn({ id: p.id, title: p.name })}
                className="h-11 px-4 rounded-full bg-white/10 border border-white/15 text-[15px] text-white active:bg-white/20">
                {p.name}
              </button>
            ))}
          </div>
        )}
        {note && <div className="text-[15px] text-white/80">{note}</div>}
      </div>
    </div>
  )
}
