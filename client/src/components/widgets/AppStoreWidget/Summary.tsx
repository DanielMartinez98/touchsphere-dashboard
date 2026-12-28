// The Apps panel's first screen: what happened, before anything is asked.
//
// The report behind "Full report" answers any question, and that is what made
// it a poor front door: three rows of controls and six tiles stood between
// opening the corner and learning anything, and nothing on it said that one
// app's ads had stopped or that Mexico had gone quiet. This screen has no
// controls. Top to bottom:
//
//   three figures   the newest day (against a usual one for that weekday),
//                   the last seven days (against the seven before), and the
//                   month so far (with where it is heading)
//   the month       a bar toward the goal, or toward last month when no goal
//                   is set, with the pace marked on it
//   what changed    the server's notes (app-summary.ts), most urgent first
//   each app        one row: the week, yesterday, what a download is worth,
//                   two weeks as a line, its best day and its total so far
//
// Every figure and every row is a way into the report already narrowed to it,
// so the report's own controls are for the question this screen did not answer.

import { useState } from 'react'
import { AlertTriangle, ChevronRight, Target, TrendingDown, TrendingUp } from 'lucide-react'
import type { AppStoreActions, AppSummary, SummaryNote } from '../../../hooks/useAppStore'
import { TouchInput } from '../../TouchInput'
import { SectionCard, Sheet, Spark } from './parts'
import { AppIcon, Stars, VersionChips } from './AppPage'
import { OTHER_COLOR, change, compact, money, prettyDay, revenueOf, shortDay, type PresetId } from './format'

const TONE: Record<SummaryNote['tone'], { icon: typeof AlertTriangle; cls: string }> = {
  warn: { icon: AlertTriangle, cls: 'text-amber-300' },
  bad:  { icon: TrendingDown,  cls: 'text-red-300' },
  good: { icon: TrendingUp,    cls: 'text-emerald-300' },
}

function monthName(ym: string): string {
  return new Date(`${ym.slice(0, 7)}-15T12:00:00`).toLocaleDateString(undefined, { month: 'long' })
}

function Delta({ now, before, suffix }: { now: number; before: number; suffix: string }) {
  const c = change(now, before)
  if (!c) return <span className="text-white/35">no earlier figure</span>
  if (c.flat) return <span className="text-white/45">{c.text} {suffix}</span>
  return <span className={c.up ? 'text-emerald-300' : 'text-red-300'}>{c.up ? '▲' : '▼'} {c.text.replace(/^[+−]/, '')} <span className="text-white/45">{suffix}</span></span>
}

function Figure({ label, value, sub, foot, onOpen, wide }: { label: string; value: string; sub: React.ReactNode; foot: string; onOpen: () => void; wide?: boolean }) {
  // On a phone the newest day spans both columns and the week and month sit
  // under it, so all three are on screen at once. They used to slide sideways
  // with the second one cut off mid-sentence.
  return (
    <button type="button" onClick={onOpen}
      className={`text-left rounded-2xl bg-white/5 border border-white/8 px-3.5 py-3 min-w-0 active:bg-white/10 flex flex-col ${wide ? 'col-span-2 sm:col-span-1' : ''}`}>
      <div className="text-[13px] text-white/55 leading-tight truncate flex items-center gap-1">{label}<ChevronRight size={14} className="text-white/25 ml-auto shrink-0" /></div>
      <div className={`font-semibold font-display text-white leading-tight mt-1 truncate tabular-nums ${wide ? 'text-[30px] sm:text-[26px]' : 'text-[24px] sm:text-[26px]'}`}>{value}</div>
      <div className="text-[13px] leading-snug mt-1">{sub}</div>
      <div className="text-[13px] text-white/45 leading-snug mt-auto pt-1 tabular-nums">{foot}</div>
    </button>
  )
}

function GoalSheet({ s, store, onClose }: { s: AppSummary; store: AppStoreActions; onClose: () => void }) {
  const [text, setText] = useState(s.month.goal ? String(s.month.goal) : '')
  const amount = Number(text.replace(/[^0-9.]/g, ''))
  const save = (v: number | null) => { void store.setGoal(v).then(ok => { if (ok) onClose() }) }
  const ideas = [...new Set([s.month.last?.total, s.month.projected].filter((v): v is number => !!v && v > 0)
    .flatMap(v => [Math.ceil(v / 50) * 50, Math.ceil((v * 1.25) / 50) * 50]))].sort((a, b) => a - b).slice(0, 4)
  return (
    <Sheet title="A goal for the month" onClose={onClose} footer={
      <div className="flex gap-2">
        {s.month.goal !== null && <button type="button" onClick={() => save(null)} className="h-11 px-4 rounded-xl bg-white/10 text-white/80 text-[14px] font-semibold">No goal</button>}
        <button type="button" disabled={!(amount > 0) || store.busy === 'save'} onClick={() => save(amount)}
          className="flex-1 h-11 rounded-xl bg-indigo-500 text-white text-[14px] font-semibold disabled:opacity-40">Save</button>
      </div>
    }>
      <div data-keyboard-keep className="space-y-3">
        <p className="text-[13px] text-white/55 leading-snug">
          What the apps should earn in a month, in {s.currency}, sales and ads together. The bar on the summary is then measured against it.
        </p>
        <TouchInput value={text} onChange={setText} numeric placeholder="For example 500" ariaLabel="Monthly goal"
          className="w-full h-12 rounded-xl bg-white/[0.07] border border-white/15 px-3.5 text-[18px] text-white tabular-nums" />
        {ideas.length > 0 && (
          <div className="flex gap-2 flex-wrap">
            {ideas.map(v => (
              <button key={v} type="button" onClick={() => setText(String(v))}
                className="h-10 px-4 rounded-full bg-white/5 border border-white/8 text-[13px] font-semibold text-white/70 active:bg-white/10">{money(v, s.currency)}</button>
            ))}
          </div>
        )}
      </div>
    </Sheet>
  )
}

export function Summary({ s, store, colors, onReport, onApp }: {
  /** Open an app's own page (its reviews, versions, uninstalls). */
  onApp: (id: string) => void
  s: AppSummary
  store: AppStoreActions
  colors: Map<string, string>
  /** Open the report on a stretch, narrowed to an app when one is named. */
  onReport: (preset: PresetId, app?: string) => void
}) {
  const [goalOpen, setGoalOpen] = useState(false)
  const cash = (v: number) => money(v, s.currency)
  const day = s.day.totals, week = s.week.totals, m = s.month
  const dayVerdict = !s.dayComplete ? 'Apple has not published this day yet'
    : s.day.verdict === 'above' ? `above a usual ${s.weekday}`
    : s.day.verdict === 'below' ? `below a usual ${s.weekday}`
    : s.day.verdict === 'usual' ? `a usual ${s.weekday}` : ''
  const target = m.goal ?? m.last?.total ?? 0
  const scale = Math.max(target, m.projected, m.soFar, 1)
  const pct = (v: number) => `${Math.min(100, (v / scale) * 100)}%`
  const thisMonth = monthName(m.from)
  const lastMonth = monthName(new Date(new Date(`${m.from}T12:00:00Z`).getTime() - 5 * 86_400_000).toISOString())

  const records = (s.records.bestDay || s.records.bestMonth) && (
        <p className="text-[13px] text-white/40 leading-snug px-1 tabular-nums">
          {[
            s.records.bestDay ? `Best day on record: ${cash(s.records.bestDay.revenue)} on ${prettyDay(s.records.bestDay.date)}` : null,
            s.records.bestMonth ? `best month: ${monthName(`${s.records.bestMonth.month}-01`)} with ${cash(s.records.bestMonth.revenue)}` : null,
          ].filter(Boolean).join(' · ')}.
          {s.approx ? ` Money earned in other currencies is converted to ${s.currency} at today’s rate, so totals are close but not to the cent.` : ''}
        </p>
      )

  return (
    // One column on the kiosk and a phone; on a computer what happened is on
    // the left and the apps on the right, as Draw puts the composer beside
    // the gallery, so nothing a mouse reaches is a scroll away.
    <div className="flex flex-col gap-3 lg:grid lg:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)] lg:gap-5 lg:items-start">
    <div className="flex flex-col gap-3 min-w-0">
      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
        <Figure wide label={prettyDay(s.asOf)} value={cash(revenueOf(day))} onOpen={() => onReport('yesterday')}
          sub={<span className={s.day.verdict === 'above' ? 'text-emerald-300' : s.day.verdict === 'below' ? 'text-red-300' : 'text-white/45'}>{dayVerdict || ' '}</span>}
          foot={`${compact(day.downloads)} download${day.downloads === 1 ? '' : 's'}${s.day.usual ? ` · usually ${cash(s.day.usual.revenue)}` : ''}`} />
        <Figure label="Last 7 days" value={cash(revenueOf(week))} onOpen={() => onReport('7d')}
          sub={<Delta now={revenueOf(week)} before={revenueOf(s.week.prev)} suffix="on the week before" />}
          foot={week.spend > 0
            ? `${cash(week.spend)} on ads · ${cash(revenueOf(week) - week.spend)} after them`
            : `${compact(week.downloads)} downloads · ${cash(week.adRevenue)} ads`} />
        <Figure label={`${thisMonth} so far`} value={cash(m.soFar)} onOpen={() => onReport('month')}
          sub={<span className="text-white/60">on pace for <span className="text-white/90 font-semibold">{cash(m.projected)}</span></span>}
          foot={m.last ? `${lastMonth} ended at ${cash(m.last.total)}` : `day ${m.daysIn} of ${m.daysTotal}`} />
      </div>

      <section className="rounded-2xl bg-white/5 border border-white/8 px-4 py-3">
        <div className="flex items-center justify-between gap-3">
          <p className="text-[13px] text-white/65 leading-snug min-w-0">
            {m.goal !== null
              ? <>Goal for {thisMonth}: <span className="text-white font-semibold">{cash(m.goal)}</span>. {m.projected >= m.goal ? 'On pace to reach it.' : `At this pace it ends ${cash(m.goal - m.projected)} short.`}</>
              : m.last
                ? <>Day {m.daysIn} of {m.daysTotal}. By this day in {lastMonth} it was {cash(m.last.sameDays)}.</>
                : <>Day {m.daysIn} of {m.daysTotal}.</>}
          </p>
          <button type="button" onClick={() => setGoalOpen(true)}
            className="h-10 px-3 rounded-xl bg-white/10 text-white/75 text-[13px] font-semibold flex items-center gap-1.5 active:scale-95 shrink-0">
            <Target size={14} /> {m.goal !== null ? 'Change goal' : 'Set a goal'}
          </button>
        </div>
        <div className="relative h-3 rounded-full bg-white/[0.07] mt-2.5">
          <div className="absolute inset-y-0 left-0 rounded-full bg-white/15" style={{ width: pct(m.projected) }} />
          <div className="absolute inset-y-0 left-0 rounded-full bg-indigo-400" style={{ width: pct(m.soFar) }} />
          {target > 0 && <div className="absolute -inset-y-1 w-0.5 rounded bg-white/80" style={{ left: `calc(${pct(target)} - 1px)` }} />}
        </div>
        <div className="flex justify-between gap-3 text-[12px] text-white/40 mt-1.5 tabular-nums">
          <span><span className="inline-block w-2 h-2 rounded-full bg-indigo-400 mr-1" />so far {cash(m.soFar)}</span>
          <span><span className="inline-block w-2 h-2 rounded-full bg-white/25 mr-1" />pace {cash(m.projected)}</span>
          {target > 0 && <span><span className="inline-block w-0.5 h-2.5 bg-white/80 mr-1 align-[-1px]" />{m.goal !== null ? 'goal' : lastMonth} {cash(target)}</span>}
        </div>
      </section>

      <SectionCard title={s.notes.length ? `What changed · ${s.notes.length}` : 'What changed'} note={s.notes.length ? 'This week against the week before, and anything that stopped reporting.' : undefined}>
        {s.notes.length === 0 ? (
          <p className="text-[14px] text-white/55 leading-snug">
            Nothing unusual. Every app is within a quarter of last week, and every source is reporting.
          </p>
        ) : (
          <div className="space-y-1.5">
            {s.notes.map(n => {
              const T = TONE[n.tone]
              const body = (
                <>
                  <T.icon size={18} className={`${T.cls} shrink-0 mt-0.5`} />
                  <span className="flex-1 min-w-0 text-[14px] text-white/85 leading-snug">{n.text}</span>
                  {n.app && <ChevronRight size={18} className="text-white/30 shrink-0 mt-0.5" />}
                </>
              )
              const cls = `w-full text-left rounded-xl border px-3 py-2.5 flex items-start gap-2.5 ${n.tone === 'warn' ? 'bg-amber-400/[0.08] border-amber-300/25' : 'bg-white/[0.04] border-white/8'}`
              return n.app
                ? <button key={n.id} type="button" onClick={() => (/^(version|review|live):/.test(n.id) ? onApp(n.app!) : onReport('7d', n.app))} className={`${cls} active:bg-white/10`}>{body}</button>
                : <div key={n.id} className={cls}>{body}</div>
            })}
          </div>
        )}
      </SectionCard>

      {records}
    </div>

    <div className="min-w-0">
      <SectionCard title={`Each app · ${s.apps.length}`} note="The last 7 days. Tap an app for its reviews, versions and uninstalls.">
        {s.apps.length === 0 && <p className="text-[14px] text-white/45">Every app is switched off. Settings → App Store brings them back.</p>}
        <div className="grid gap-2 md:grid-cols-2 lg:grid-cols-1 2xl:grid-cols-2">
          {s.apps.map(a => {
            const color = colors.get(a.id) ?? OTHER_COLOR
            const c = change(revenueOf(a.week), revenueOf(a.weekPrev)) ?? change(a.week.downloads, a.weekPrev.downloads)
            return (
              <button key={a.id} type="button" onClick={() => (a.listing ? onApp(a.id) : onReport('7d', a.id))}
                className="text-left rounded-xl bg-white/[0.04] border border-white/8 px-3.5 py-3 active:bg-white/10 min-w-0">
                <div className="flex items-baseline justify-between gap-3">
                  <span className="text-[16px] font-semibold text-white flex items-center gap-2 min-w-0">
                    {a.listing?.icon && <AppIcon listing={a.listing} size={28} />}
                    <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ background: color }} />
                    <span className="truncate">{a.name}</span>
                  </span>
                  <span className="text-[16px] font-semibold text-white tabular-nums shrink-0">{cash(revenueOf(a.week))}</span>
                </div>
                <div className="flex items-baseline justify-between gap-3 text-[13px] mt-0.5 tabular-nums">
                  <span className="text-white/55 truncate">{compact(a.week.downloads)} downloads · {cash(a.week.adRevenue)} ads · {cash(a.week.proceeds)} sales</span>
                  {c && <span className={`shrink-0 ${c.flat ? 'text-white/40' : c.up ? 'text-emerald-300' : 'text-red-300'}`}>{c.flat ? c.text : `${c.up ? '▲' : '▼'} ${c.text.replace(/^[+−]/, '')}`}</span>}
                </div>
                {a.listing && (a.listing.rating || a.listing.live || a.listing.next) && (
                  <div className="flex items-center gap-2 flex-wrap mt-1.5 text-[13px] text-white/60 tabular-nums">
                    {a.listing.rating && <span className="inline-flex items-center gap-1"><Stars value={a.listing.rating.avg} size={12} /> {a.listing.rating.avg.toFixed(1)}</span>}
                    {a.listing.reviews7 > 0 && <span className={a.listing.low7 > 0 ? 'text-red-300' : ''}>{a.listing.reviews7} new review{a.listing.reviews7 === 1 ? '' : 's'}</span>}
                    <VersionChips listing={a.listing} />
                  </div>
                )}
                {a.trend.some(v => v > 0) && <div className="mt-2"><Spark points={a.trend} color={color} /></div>}
                {/* The four facts as label and figure, not one long sentence of dots. */}
                <div className="grid grid-cols-2 gap-x-3 gap-y-1.5 mt-2.5 text-[13px] leading-tight tabular-nums">
                  {([
                    a.perDownload !== null ? ['Per download', cash(a.perDownload)] : null,
                    a.adsPerSession !== null ? ['Ads a session', `about ${a.adsPerSession}`] : null,
                    a.retention && a.retention.d1 !== null
                      ? ['Come back', `${Math.round(a.retention.d1 * 100)}% day 1${a.retention.d7 !== null ? ` · ${Math.round(a.retention.d7 * 100)}% day 7` : ''}`]
                      : null,
                    a.best ? ['Best day', `${cash(a.best.revenue)} · ${shortDay(a.best.date)}`] : null,
                    a.lifetime ? [`Since ${shortDay(a.lifetime.since)}`, `${cash(a.lifetime.revenue)} · ${compact(a.lifetime.downloads)} dl`] : ['So far', 'no figures yet'],
                  ].filter(Boolean) as [string, string][]).map(([k, v]) => (
                    <div key={k} className="min-w-0">
                      <div className="text-white/40 text-[12px] truncate">{k}</div>
                      <div className="text-white/80 truncate">{v}</div>
                    </div>
                  ))}
                </div>
              </button>
            )
          })}
        </div>
      </SectionCard>

    </div>
      {goalOpen && <GoalSheet s={s} store={store} onClose={() => setGoalOpen(false)} />}
    </div>
  )
}
