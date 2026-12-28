// "Do people come back?" on an app's page.
//
// Three readings of one cohort table, biggest first:
//   * day 1, day 7 and day 30 as tiles: the share of players who came back,
//     WITH the count beside it ("48 of 171"), because at a small app's scale a
//     percentage alone hides that it is six people, and against the targets
//     a games studio usually holds an ad-funded game to (day 1 at 25%, day 7
//     at 10%);
//   * the whole curve, day 0 to 30, so the shape (a cliff after day 1, a slow
//     slide) is visible;
//   * one row per install day, newest first, each cell tinted by how many
//     stayed, so a bad build or a bad campaign shows up as a band of days.
// A day too recent to have a figure yet is a dash, never a zero.
//
// It says which source it is (Firebase counts every player; Apple only the
// devices that share analytics), and offers the other when both have figures.

import { useEffect, useState } from 'react'
import type { Retention, RetentionSource } from '../../../hooks/useAppStore'
import { Chip, LineChart, SectionCard } from './parts'
import { prettyDay, shortDay } from './format'

const MILESTONES = [1, 3, 7, 14, 30]
/** What an ad-funded game is usually held to. Shown as a target, not a verdict. */
const TARGET: Record<number, number> = { 1: 0.25, 7: 0.1, 30: 0.03 }
const SOURCE_NAME: Record<RetentionSource, string> = { firebase: 'Firebase', apple: 'App Store' }

const pct = (r: number | null | undefined): string => (r === null || r === undefined ? '—' : `${Math.round(r * 100)}%`)

function useOtherSource(appId: string, source: RetentionSource | null, days: number): Retention | null {
  const [got, setGot] = useState<{ key: string; r: Retention | null } | null>(null)
  const key = `${appId}|${source}|${days}`
  useEffect(() => {
    if (!source) return
    let cancelled = false
    fetch(`/api/app-store/retention?apps=${encodeURIComponent(appId)}&source=${source}&days=${days}`, { cache: 'no-store' })
      .then(res => res.json() as Promise<{ retention: Retention | null }>)
      .then(j => { if (!cancelled) setGot({ key, r: j.retention }) })
      .catch(() => { if (!cancelled) setGot({ key, r: null }) })
    return () => { cancelled = true }
  }, [appId, source, days, key])
  return source && got?.key === key ? got.r : null
}

/** A cell's background: the more who stayed, the stronger the colour. Scaled to the day, since day 30 is always small. */
function tint(rate: number | null, day: number, color: string): string | undefined {
  if (rate === null) return undefined
  const top = day <= 1 ? 0.5 : day <= 7 ? 0.25 : 0.12
  const a = Math.max(0.06, Math.min(0.85, rate / top) * 0.85)
  return `color-mix(in srgb, ${color} ${Math.round(a * 100)}%, transparent)`
}

export function RetentionCard({ appId, main, others, color, days }: {
  appId: string
  main: Retention
  others: RetentionSource[]
  color: string
  days: number
}) {
  const [pick, setPick] = useState<RetentionSource | null>(null)
  const other = useOtherSource(appId, pick, days)
  const r = pick && other ? other : main
  const [all, setAll] = useState(false)
  const rows = all ? r.rows : r.rows.slice(0, 10)

  const shown = r.curve.filter(p => p.day >= 1 && p.rate !== null)
  const tiles = [1, 7, 30].map(day => ({ day, now: r.points.find(p => p.day === day) ?? null, was: r.prev.find(p => p.day === day) ?? null }))

  return (
    <SectionCard title="Do people come back?"
      note={<>Players who installed {shortDay(r.from)} – {shortDay(r.to)}, from {r.label}. {r.note}</>}
      action={others.length > 0 ? (
        <div className="flex gap-1.5 shrink-0">
          <Chip tone="plain" on={!pick} onClick={() => setPick(null)}>{SOURCE_NAME[main.source]}</Chip>
          {others.map(o => <Chip key={o} tone="plain" on={pick === o} onClick={() => setPick(o)}>{SOURCE_NAME[o]}</Chip>)}
        </div>
      ) : undefined}>
      <div className="grid grid-cols-3 gap-2">
        {tiles.map(({ day, now, was }) => {
          const goal = TARGET[day]
          const meets = now?.rate !== null && now?.rate !== undefined && goal !== undefined ? now.rate >= goal : null
          const delta = now?.rate != null && was?.rate != null ? Math.round((now.rate - was.rate) * 100) : null
          return (
            <div key={day} className="rounded-xl bg-white/[0.04] border border-white/8 px-3 py-2.5 min-w-0">
              <div className="text-[13px] text-white/55 leading-tight">Day {day}</div>
              <div className={`text-[24px] font-semibold font-display leading-tight mt-0.5 tabular-nums ${meets === null ? 'text-white' : meets ? 'text-emerald-200' : 'text-amber-200'}`}>{pct(now?.rate)}</div>
              <div className="text-[13px] text-white/50 leading-tight mt-0.5 tabular-nums">
                {now && now.rate !== null ? `${now.kept.toLocaleString()} of ${now.of.toLocaleString()}` : 'too new yet'}
              </div>
              <div className="text-[12px] leading-tight mt-1 tabular-nums">
                {delta !== null && delta !== 0
                  ? <span className={delta > 0 ? 'text-emerald-300' : 'text-red-300'}>{delta > 0 ? '▲' : '▼'} {Math.abs(delta)} pts</span>
                  : <span className="text-white/35">{delta === 0 ? 'same as before' : ' '}</span>}
                {goal !== undefined && <span className="text-white/35"> · aim {Math.round(goal * 100)}%</span>}
              </div>
            </div>
          )
        })}
      </div>
      {r.thin && <p className="text-[13px] text-amber-200/80 leading-snug">Fewer than 100 players behind day 1, so a few people either way move these a lot.</p>}

      {shown.length >= 2 && (
        <LineChart unit="day after install" format={v => `${Math.round(v)}%`}
          points={shown.map(p => ({ key: String(p.day), label: `${p.day}`, long: `Day ${p.day} · ${p.kept.toLocaleString()} of ${p.of.toLocaleString()}` }))}
          lines={[{ key: 'kept', label: 'Came back', color, values: shown.map(p => Math.round((p.rate ?? 0) * 1000) / 10) }]} />
      )}

      {r.rows.length > 0 && (
        <div className="overflow-x-auto -mx-1">
          <table className="w-full text-[13px] tabular-nums border-separate border-spacing-[3px]">
            <thead>
              <tr className="text-white/45 text-left">
                <th className="font-normal px-1.5">Installed</th>
                <th className="font-normal px-1.5 text-right">Players</th>
                {MILESTONES.map(d => <th key={d} className="font-normal px-1.5 text-center">Day {d}</th>)}
              </tr>
            </thead>
            <tbody>
              {rows.map(row => (
                <tr key={row.date}>
                  <td className="px-1.5 py-1 text-white/75 whitespace-nowrap" title={prettyDay(row.date)}>{shortDay(row.date)}</td>
                  <td className="px-1.5 py-1 text-white/75 text-right">{row.users.toLocaleString()}</td>
                  {row.days.map((v, i) => (
                    <td key={i} className={`px-1.5 py-1 text-center rounded-md ${v === null ? 'text-white/25' : 'text-white'}`}
                      style={{ background: tint(v, MILESTONES[i]!, color) }}>{pct(v)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {r.rows.length > rows.length && (
        <button type="button" onClick={() => setAll(true)}
          className="h-11 w-full rounded-xl bg-white/8 text-white/75 text-[14px] font-semibold active:scale-[0.99]">Show all {r.rows.length} install days</button>
      )}
    </SectionCard>
  )
}
