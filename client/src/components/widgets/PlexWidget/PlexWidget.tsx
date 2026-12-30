// Top-left collapsed pill for the Plex library.
//
// What it answers at walking distance: is there something to pick back up,
// and is anything on its way. So the second line is the first "continue
// watching" item when there is one, else the download count, else the newest
// arrival — and "Plex offline" when the server can't be reached, said plainly
// here so the tap doesn't open a panel that can't work.

import { useEffect, useState } from 'react'
import { Download, Play, Sofa } from 'lucide-react'
import { openCouch, type CouchNow } from '../../../hooks/useCouch'
import { openPlexPlayer, plexApi, type PlexItem, type PlexStatus } from '../../../hooks/usePlex'

export interface PlexSummary {
  onDeck: PlexItem | null
  recent: PlexItem | null
  downloading: number
}

/**
 * The little the pill needs, on a slow poll: the panel fetches its own, fresher
 * copy when it opens. Only polled while Plex is reachable — a dead server is
 * already being re-probed by usePlexStatus, and two pollers on one outage is
 * one more than needed.
 */
export function usePlexSummary(status: PlexStatus | null): PlexSummary | null {
  const [summary, setSummary] = useState<PlexSummary | null>(null)
  const ok = !!status?.enabled && status.services.plex.ok
  const torrents = !!status?.features.torrents
  useEffect(() => {
    if (!ok) { setSummary(null); return }
    let cancelled = false
    const load = async () => {
      try {
        const [home, dl] = await Promise.all([
          plexApi.home(),
          torrents ? plexApi.torrents().catch(() => null) : Promise.resolve(null),
        ])
        if (cancelled) return
        setSummary({
          onDeck: home.onDeck[0] ?? null,
          recent: home.recent[0] ?? null,
          downloading: dl ? dl.torrents.filter(t => t.phase === 'downloading' || t.phase === 'stalled' || t.phase === 'queued').length : 0,
        })
      } catch { /* keep the last summary */ }
    }
    void load()
    const t = setInterval(() => { void load() }, 2 * 60_000)
    return () => { cancelled = true; clearInterval(t) }
  }, [ok, torrents])
  return summary
}

function itemLine(i: PlexItem): string {
  if (i.type === 'episode') {
    const se = i.parentIndex !== undefined && i.index !== undefined ? ` S${i.parentIndex}E${i.index}` : ''
    return `${i.grandparentTitle ?? i.title}${se}`
  }
  if (i.type === 'season') return `${i.parentTitle ?? ''} ${i.title}`.trim()
  return i.title
}

/** The Plex corner's header badge: downloads in flight, and Play for up next. */
export function PlexBadge({ summary, couch }: { summary: PlexSummary | null; couch?: CouchNow | null }) {
  const next = summary?.onDeck ?? null
  const onTv = couch?.session ?? null
  const playNext = (e: React.SyntheticEvent) => {
    // The pill itself is the button that opens the corner; this one is
    // inside it and must not open the corner as well.
    e.stopPropagation()
    e.preventDefault()
    if (!next) return
    openPlexPlayer({
      key: next.key,
      title: next.type === 'episode' ? `${next.grandparentTitle ?? ''} ${itemLine(next).replace(next.grandparentTitle ?? '', '').trim()} · ${next.title}`.trim() : next.title,
    })
  }
  return (
    <>
      {summary && summary.downloading > 0 && (
        <span className="flex items-center gap-1 text-[14px] text-[#e5a00d] tabular-nums">
          <Download size={15} className="animate-pulse" />{summary.downloading}
        </span>
      )}
      {/* Up next, one tap from the couch: where they left off starts
          playing without opening the corner, finding the row and tapping
          Play. A span with a role rather than a nested button — the pill
          is already a button, and a button inside a button is invalid. */}
      {/* Something is on the TV: the sofa opens couch mode instead of
          starting up-next here, which would be the wrong screen for it. */}
      {onTv && (
        <span
          role="button"
          tabIndex={0}
          aria-label="Couch mode"
          onClick={e => { e.stopPropagation(); e.preventDefault(); openCouch() }}
          onPointerDown={e => e.stopPropagation()}
          onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openCouch() } }}
          className="w-10 h-10 -my-2 rounded-full bg-[#e5a00d] text-black flex items-center justify-center active:scale-90 shadow-lg"
        >
          <Sofa size={18} />
        </span>
      )}
      {next && !onTv && (
        <span
          role="button"
          tabIndex={0}
          aria-label={`Play ${itemLine(next)}`}
          onClick={playNext}
          onPointerDown={e => e.stopPropagation()}
          onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') playNext(e) }}
          className="w-10 h-10 -my-2 rounded-full bg-[#e5a00d] text-black flex items-center justify-center active:scale-90 shadow-lg"
        >
          <Play size={17} fill="currentColor" className="ml-0.5" />
        </span>
      )}
    </>
  )
}

export function PlexCollapsed({ status, summary, couch }: { status: PlexStatus | null; summary: PlexSummary | null; couch?: CouchNow | null }) {
  const tv = couch?.session ?? null
  return (
    <>
      {tv ? (
        <span className="text-[15px] text-ink-dim leading-tight line-clamp-2">
          <span className="text-white/60">On {tv.player.title}{tv.player.state === 'paused' ? ' (paused)' : ''} · </span>{tv.heading}{tv.label ? ` ${tv.label.replace(' · ', '')}` : ''}
        </span>
      ) : status === null ? (
        <span className="text-[15px] text-ink-dim">…</span>
      ) : !status.enabled ? (
        <span className="text-[15px] text-ink-dim">Not set up</span>
      ) : !status.services.plex.ok ? (
        <span className="text-[15px] text-ink-dim">Plex offline</span>
      ) : summary?.onDeck ? (
        <span className="text-[15px] text-ink-dim leading-tight line-clamp-2">
          <span className="text-white/60">Continue · </span>{itemLine(summary.onDeck)}
        </span>
      ) : summary?.recent ? (
        <span className="text-[15px] text-ink-dim leading-tight line-clamp-2">
          <span className="text-white/60">New · </span>{itemLine(summary.recent)}
        </span>
      ) : (
        <span className="text-[15px] text-ink-dim">Tap to browse</span>
      )}
    </>
  )
}
