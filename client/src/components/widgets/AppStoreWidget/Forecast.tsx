// The Apps corner's third screen: where the business is heading, and what a
// player is worth. The figures come from server/src/app-forecast.ts; the
// planner at the bottom is worked out here, from each app's value curve, so
// dragging a number answers at once.
//
// Top to bottom, the order a person asks in:
//   for what        all apps, or one
//   the headline    next 30 days with its range, the trend, how accurate the method was
//   four figures    this month, next month, 90 days, 12 months; each with its range and what is left
//   the chart       the last months and the months ahead, a dashed line in a band
//   month by month  the twelve months ahead: earned, spent, costs, left
//   a player        per app: players a day, what a player-day earns, lifetime value,
//                   what an install costs and when it pays back
//   the planner     "if I spend this much a day at this cost per install…"
//   suggestions     what the numbers point to
//   missing         what information is not there, what it costs, how to add it

import { useMemo, useState } from 'react'
import { AlertTriangle, CircleCheck, Info, Lightbulb, Minus, Plus, TrendingDown, TrendingUp, Wallet, XCircle } from 'lucide-react'
import { useAppForecast, type AppForecast, type AppStoreActions, type ForecastEconomics, type ForecastStretch } from '../../../hooks/useAppStore'
import { TouchInput } from '../../TouchInput'
import { Chip, LineChart, SectionCard, Sheet, type ChartLine, type ChartMark } from './parts'
import { OTHER_COLOR, SALES_COLOR, compact, money, shortDay } from './format'

type Metric = 'revenue' | 'downloads' | 'net'
const FORECAST_COLOR = '#a5b4fc'

const pct = (v: number | null | undefined, digits = 0) => (v === null || v === undefined ? '—' : `${(v * 100).toFixed(digits)}%`)

function TrendWord({ v, what = 'a month' }: { v: number | null; what?: string }) {
  if (v === null) return <span className="text-white/40">no trend yet</span>
  if (Math.abs(v) < 2) return <span className="text-white/60">flat</span>
  return v > 0
    ? <span className="text-emerald-300 inline-flex items-center gap-1"><TrendingUp size={14} /> up {v}% {what}</span>
    : <span className="text-red-300 inline-flex items-center gap-1"><TrendingDown size={14} /> down {Math.abs(v)}% {what}</span>
}

function StretchCard({ s, cash, wide }: { s: ForecastStretch; cash: (v: number) => string; wide?: boolean }) {
  return (
    <div className={`rounded-2xl bg-white/5 border border-white/8 px-3.5 py-3 min-w-0 flex flex-col ${wide ? 'col-span-2 sm:col-span-1' : ''}`}>
      <div className="text-[13px] text-white/55 leading-tight truncate">{s.label}</div>
      <div className="font-semibold font-display text-white leading-tight mt-1 truncate tabular-nums text-[24px] sm:text-[26px]">{cash(s.revenue.value)}</div>
      <div className="text-[12px] text-white/45 leading-snug tabular-nums">likely {cash(s.revenue.lo)} – {cash(s.revenue.hi)}</div>
      {s.actual !== undefined && <div className="text-[12px] text-white/45 leading-snug tabular-nums">{cash(s.actual)} of it already in</div>}
      <div className="text-[13px] leading-snug mt-auto pt-1.5 tabular-nums">
        <span className={s.net.value >= 0 ? 'text-emerald-300' : 'text-red-300'}>{cash(s.net.value)}</span>
        <span className="text-white/45"> left{s.spend > 0 || s.costs > 0 ? ' after ads' : ''}{s.costs > 0 ? ' and costs' : ''}</span>
      </div>
      <div className="text-[12px] text-white/40 tabular-nums">{compact(s.downloads.value)} downloads</div>
    </div>
  )
}

function CostsSheet({ f, store, onClose }: { f: AppForecast; store: AppStoreActions; onClose: () => void }) {
  const [text, setText] = useState(f.costs !== null ? String(f.costs) : '')
  const amount = Number(text.replace(/[^0-9.]/g, ''))
  const save = (v: number | null) => { void store.setCosts(v).then(ok => { if (ok) onClose() }) }
  return (
    <Sheet title="Running costs a month" onClose={onClose} footer={
      <div className="flex gap-2">
        {f.costs !== null && <button type="button" onClick={() => save(null)} className="h-11 px-4 rounded-xl bg-white/10 text-white/80 text-[14px] font-semibold">Not entered</button>}
        <button type="button" disabled={text.trim() === '' || !(amount >= 0) || store.busy === 'save'} onClick={() => save(amount)}
          className="flex-1 h-11 rounded-xl bg-indigo-500 text-white text-[14px] font-semibold disabled:opacity-40">Save</button>
      </div>
    }>
      <div data-keyboard-keep className="space-y-3">
        <p className="text-[13px] text-white/55 leading-snug">
          What running the apps costs each month besides advertising, in {f.currency}: Apple's developer programme (99 USD a year is about 8.25 a month),
          Google Play, servers, tools, art. The forecast takes it off what is left. 0 means none.
        </p>
        <TouchInput value={text} onChange={setText} numeric placeholder="For example 20" ariaLabel="Monthly running costs"
          className="w-full h-12 rounded-xl bg-white/[0.07] border border-white/15 px-3.5 text-[18px] text-white tabular-nums" />
      </div>
    </Sheet>
  )
}

/** −/+ around a typed amount, the Draw panel's stepper: a fingertip can't land a slider on 0.35. */
function Stepper({ label, value, onChange, format, factor = 1.25, min = 0 }: {
  label: string; value: number; onChange: (v: number) => void; format: (v: number) => string; factor?: number; min?: number
}) {
  const [text, setText] = useState<string | null>(null)
  const nice = (v: number) => (v >= 100 ? Math.round(v) : v >= 10 ? Math.round(v * 10) / 10 : Math.round(v * 100) / 100)
  return (
    <div className="min-w-0">
      <div className="text-[13px] text-white/55 mb-1">{label}</div>
      <div className="flex items-center gap-1.5">
        <button type="button" aria-label={`Less ${label}`} onClick={() => onChange(Math.max(min, nice(value / factor)))}
          className="w-11 h-11 rounded-xl bg-white/10 flex items-center justify-center text-white/80 active:scale-95 shrink-0"><Minus size={18} /></button>
        <TouchInput value={text ?? String(value)} onChange={setText} numeric ariaLabel={label}
          onCommit={raw => { const v = Number(raw.replace(/[^0-9.]/g, '')); if (raw.trim() !== '' && Number.isFinite(v)) onChange(Math.max(min, v)); setText(null) }}
          className="flex-1 min-w-0 h-11 rounded-xl bg-white/[0.07] border border-white/15 px-3 text-[16px] text-white tabular-nums text-center" />
        <button type="button" aria-label={`More ${label}`} onClick={() => onChange(nice(value > 0 ? value * factor : 1))}
          className="w-11 h-11 rounded-xl bg-white/10 flex items-center justify-center text-white/80 active:scale-95 shrink-0"><Plus size={18} /></button>
      </div>
      <div className="text-[12px] text-white/40 mt-1 tabular-nums">{format(value)}</div>
    </div>
  )
}

function Economy({ e, cash, color }: { e: ForecastEconomics; cash: (v: number) => string; color: string }) {
  const cpi = e.ads?.cpi ?? null
  const verdict = cpi === null || !e.ltv ? null
    : e.ads!.paybackDay !== null && e.ads!.paybackDay <= 90 ? 'good' : e.ads!.paybackDay !== null ? 'warn' : 'bad'
  return (
    <div className="rounded-2xl bg-white/[0.04] border border-white/8 p-3.5 space-y-2.5">
      <div className="flex items-center gap-2">
        <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ background: color }} />
        <span className="text-[15px] font-semibold text-white truncate flex-1">{e.name}</span>
        <span className={`text-[12px] px-2 py-0.5 rounded-full border ${e.confidence === 'good' ? 'text-emerald-200 border-emerald-400/30 bg-emerald-500/10' : e.confidence === 'rough' ? 'text-amber-200 border-amber-400/30 bg-amber-500/10' : 'text-white/50 border-white/10'}`}>
          {e.confidence === 'good' ? 'solid figures' : e.confidence === 'rough' ? 'rough figures' : 'no retention'}
        </span>
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[13px]">
        <Fact label="New players a day" value={compact(e.installsPerDay)} sub={e.installsFrom === 'firebase' ? 'Firebase, all platforms' : 'App Store downloads'} />
        <Fact label="Players a day" value={e.playersPerDay === null ? '—' : compact(e.playersPerDay)} sub={e.playDays !== null ? `each plays ~${e.playDays} days in a year` : 'needs retention'} />
        <Fact label="Per player a day" value={e.perPlayerDay ? cash(e.perPlayerDay.total) : '—'}
          sub={e.perPlayerDay ? `ads ${cash(e.perPlayerDay.ads)} · sales ${cash(e.perPlayerDay.sales)}` : ''} />
        <Fact label="Ads a player a day" value={e.adLoad?.perPlayerDay != null ? String(e.adLoad.perPlayerDay) : '—'} sub={e.adLoad?.ecpm != null ? `${cash(e.adLoad.ecpm)} per 1,000` : ''} />
      </div>
      {e.ltv ? (
        <div>
          <div className="text-[13px] text-white/55 mb-1">What one new player is worth, by day</div>
          <div className="grid grid-cols-5 gap-1.5">
            {([['7', e.ltv.d7], ['30', e.ltv.d30], ['90', e.ltv.d90], ['180', e.ltv.d180], ['365', e.ltv.d365]] as const).map(([d, v]) => (
              <div key={d} className="rounded-xl bg-white/5 px-2 py-1.5 text-center min-w-0">
                <div className="text-[11px] text-white/45">day {d}</div>
                <div className="text-[14px] font-semibold text-white tabular-nums truncate">{cash(v)}</div>
              </div>
            ))}
          </div>
          <div className="text-[12px] text-white/40 mt-1">
            Comes back: day 1 {pct(e.retention?.d1)} · day 7 {pct(e.retention?.d7)} · day 30 {pct(e.retention?.d30, 1)}
            {e.retention ? ` · ${compact(e.retention.players)} players, ${e.retention.source === 'firebase' ? 'Firebase' : "Apple's sample"}` : ''}
          </div>
        </div>
      ) : (
        <p className="text-[13px] text-white/50">
          Without retention for this app, its lifetime value can't be worked out.{e.perInstall !== null ? ` Simple figure: the last 28 days earned ${cash(e.perInstall)} per new player.` : ''}
        </p>
      )}
      {e.ads && (
        <div className={`rounded-xl px-3 py-2 text-[13px] leading-snug border ${verdict === 'good' ? 'bg-emerald-500/10 border-emerald-400/25 text-emerald-50' : verdict === 'warn' ? 'bg-amber-500/10 border-amber-400/25 text-amber-50' : verdict === 'bad' ? 'bg-red-500/10 border-red-400/25 text-red-50' : 'bg-white/5 border-white/10 text-white/80'}`}>
          Last 90 days on ads: {cash(e.ads.spend)} for {compact(e.ads.installs)} installs{cpi !== null ? <>, <b>{cash(cpi)}</b> each</> : ''}.
          {e.ltv && cpi !== null && (e.ads.paybackDay !== null
            ? ` Pays back in about ${e.ads.paybackDay} days.`
            : ` Doesn't pay back within a year (a player earns ${cash(e.ltv.d365)}).`)}
          {e.maxCpi && <> To pay back in 90 days an install must cost under <b>{cash(e.maxCpi.d90)}</b>; within a year, under {cash(e.maxCpi.d365)}.</>}
          {e.ads.roas30 !== null && <span className="text-white/60"> Return by day 30: {pct(e.ads.roas30)}, by a year: {pct(e.ads.roas365)}.</span>}
        </div>
      )}
      {!e.ads && e.maxCpi && (
        <p className="text-[12px] text-white/45">If you advertise it: an install pays back in 90 days under {cash(e.maxCpi.d90)}, within a year under {cash(e.maxCpi.d365)}.</p>
      )}
    </div>
  )
}

function Fact({ label, value, sub }: { label: string; value: string; sub: string }) {
  return (
    <div className="rounded-xl bg-white/5 px-2.5 py-2 min-w-0">
      <div className="text-[12px] text-white/50 truncate">{label}</div>
      <div className="text-[16px] font-semibold text-white tabular-nums truncate">{value}</div>
      {sub && <div className="text-[11px] text-white/40 truncate">{sub}</div>}
    </div>
  )
}

// ── The planner ──────────────────────────────────────────────────────────────

interface PlanResult {
  installs: number; spend: number; earned: number; net: number; breakEvenDay: number | null
  lifetime: number
  months: { label: string; spend: number; installs: number; earned: number; cumulative: number }[]
  points: { day: number; spent: number; earned: number }[]
}

/**
 * Buy `budget / cpi` installs every day for `days` days; each install earns
 * `curve[t]` on its t-th day (scaled by the lifts). Earnings on day d are the
 * installs × the curve's running total up to d, so the whole run is O(days).
 */
function plan(curve: number[], budget: number, cpi: number, days: number, retLift: number, earnLift: number): PlanResult | null {
  if (!curve.length || cpi <= 0) return null
  const v = curve.map((x, t) => x * (1 + earnLift) * (t >= 1 ? 1 + retLift : 1))
  const cum: number[] = []
  v.reduce((a, x, t) => (cum[t] = a + x), 0)
  const full = cum[cum.length - 1]!
  const perDay = budget / cpi
  let earned = 0, spent = 0, breakEvenDay: number | null = null
  const months: PlanResult['months'] = []
  const points: PlanResult['points'] = []
  let m = { spend: 0, installs: 0, earned: 0 }
  for (let d = 0; d < days; d++) {
    const today = perDay * cum[Math.min(d, cum.length - 1)]!
    earned += today; spent += budget
    m.spend += budget; m.installs += perDay; m.earned += today
    if (breakEvenDay === null && budget > 0 && earned >= spent) breakEvenDay = d + 1
    if (d % 7 === 6 || d === days - 1) points.push({ day: d + 1, spent, earned })
    if ((d + 1) % 30 === 0 || d === days - 1) {
      months.push({ label: `Month ${months.length + 1}`, spend: m.spend, installs: m.installs, earned: m.earned, cumulative: earned - spent })
      m = { spend: 0, installs: 0, earned: 0 }
    }
  }
  return { installs: perDay * days, spend: spent, earned, net: earned - spent, breakEvenDay, lifetime: perDay * days * full, months, points }
}

function Planner({ f, cash, colors }: { f: AppForecast; cash: (v: number) => string; colors: Map<string, string> }) {
  const able = f.economics.filter(e => e.curve.length > 0)
  const [id, setId] = useState<string>(() => (able.find(e => e.ads?.cpi) ?? able[0])?.id ?? '')
  const e = able.find(x => x.id === id) ?? able[0]
  const startCpi = e?.ads?.cpi ?? e?.maxCpi?.d90 ?? 1
  const startBudget = e?.ads && e.ads.spend > 0 ? Math.round((e.ads.spend / 90) * 100) / 100 : Math.round(startCpi * 10 * 100) / 100
  const [budget, setBudget] = useState<number | null>(null)
  const [cpi, setCpi] = useState<number | null>(null)
  const [months, setMonths] = useState(6)
  const [retLift, setRetLift] = useState(0)
  const [earnLift, setEarnLift] = useState(0)
  const b = budget ?? startBudget, c = cpi ?? startCpi
  const r = useMemo(() => (e ? plan(e.curve, b, c, months * 30, retLift, earnLift) : null), [e, b, c, months, retLift, earnLift])
  if (!e) {
    return (
      <SectionCard title="If I advertise…" note="Needs a retention curve for at least one app (Firebase or Apple's analytics).">
        <p className="text-[13px] text-white/50">Once retention arrives, this works out what a daily ad budget buys and when it pays back.</p>
      </SectionCard>
    )
  }
  const lines: ChartLine[] = r ? [
    { key: 'spent', label: 'Spent', color: '#f97316', values: r.points.map(p => p.spent) },
    { key: 'earned', label: 'Earned back', color: colors.get(e.id) ?? SALES_COLOR, values: r.points.map(p => p.earned) },
  ] : []
  return (
    <SectionCard title="If I advertise…" note="Pick an app, a daily budget and what an install costs; the figures follow at once. Earnings come from that app's own players: what a player-day earns × how long players stay.">
      {able.length > 1 && (
        <div className="flex gap-2 overflow-x-auto pb-1 -mx-1 px-1" style={{ scrollbarWidth: 'none' }}>
          {able.map(x => <Chip key={x.id} tone="plain" on={x.id === e.id} onClick={() => { setId(x.id); setBudget(null); setCpi(null) }}>{x.name}</Chip>)}
        </div>
      )}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <Stepper label={`Budget a day (${f.currency})`} value={b} onChange={setBudget} format={v => `${cash(v * 30)} a month`} />
        <Stepper label={`Cost per install (${f.currency})`} value={c} onChange={v => setCpi(Math.max(0.01, v))} min={0.01} factor={1.1}
          format={v => (e.ads?.cpi ? `now ${cash(e.ads.cpi)}` : e.maxCpi ? `pays back in 90 days under ${cash(e.maxCpi.d90)}` : cash(v))} />
      </div>
      <div className="space-y-2">
        <Row label="For">{[3, 6, 12].map(m => <Chip key={m} tone="plain" on={months === m} onClick={() => setMonths(m)}>{m} months</Chip>)}</Row>
        <Row label="If more players come back">{[0, 0.1, 0.25].map(v => <Chip key={v} tone="plain" on={retLift === v} onClick={() => setRetLift(v)}>{v ? `+${v * 100}%` : 'as now'}</Chip>)}</Row>
        <Row label="If a player-day earns more">{[0, 0.1, 0.25].map(v => <Chip key={v} tone="plain" on={earnLift === v} onClick={() => setEarnLift(v)}>{v ? `+${v * 100}%` : 'as now'}</Chip>)}</Row>
      </div>
      {r && (
        <>
          <div className={`rounded-xl px-3.5 py-2.5 text-[14px] leading-snug border ${r.net >= 0 ? 'bg-emerald-500/10 border-emerald-400/25' : 'bg-red-500/10 border-red-400/25'} text-white`}>
            {months} months at {cash(b)} a day buys about <b>{compact(r.installs)}</b> players for {cash(r.spend)}. They earn {cash(r.earned)} inside those months,
            so <b className={r.net >= 0 ? 'text-emerald-300' : 'text-red-300'}>{cash(r.net)}</b> {r.net >= 0 ? 'ahead' : 'behind'}
            {r.breakEvenDay !== null ? `, even from about day ${r.breakEvenDay}` : ''}.
            {' '}Over each player's first year they bring {cash(r.lifetime)} in all, {r.lifetime >= r.spend ? `${cash(r.lifetime - r.spend)} more than` : `${cash(r.spend - r.lifetime)} less than`} the spend.
          </div>
          <LineChart points={r.points.map(p => ({ key: String(p.day), label: `day ${p.day}`, long: `Day ${p.day}` }))} lines={lines} format={cash} unit="week" />
          <div className="overflow-x-auto">
            <table className="w-full text-[13px] tabular-nums">
              <thead><tr className="text-white/45 text-left"><th className="py-1 font-medium">Month</th><th className="font-medium text-right">Spent</th><th className="font-medium text-right">Players</th><th className="font-medium text-right">Earned</th><th className="font-medium text-right">Total so far</th></tr></thead>
              <tbody>
                {r.months.map(m => (
                  <tr key={m.label} className="border-t border-white/5">
                    <td className="py-1.5 text-white/75">{m.label}</td>
                    <td className="text-right text-white/75">{cash(m.spend)}</td>
                    <td className="text-right text-white/75">{compact(m.installs)}</td>
                    <td className="text-right text-white/75">{cash(m.earned)}</td>
                    <td className={`text-right font-semibold ${m.cumulative >= 0 ? 'text-emerald-300' : 'text-red-300'}`}>{cash(m.cumulative)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="text-[12px] text-white/40 leading-snug">
            Assumes the cost per install holds as the budget grows (it usually rises), and that bought players behave like the app's average player.
            These come on top of the forecast above, which already includes today's ad spend.
          </p>
        </>
      )}
    </SectionCard>
  )
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center gap-2 overflow-x-auto" style={{ scrollbarWidth: 'none' }}>
      <span className="text-[13px] text-white/55 shrink-0 w-40 sm:w-48">{label}</span>
      {children}
    </div>
  )
}

// ── The screen ───────────────────────────────────────────────────────────────

const GAP_ICON = { bad: XCircle, warn: AlertTriangle, info: Info }
const GAP_CLS = { bad: 'text-red-300', warn: 'text-amber-300', info: 'text-white/45' }
const ADVICE_CLS = { good: 'text-emerald-300', warn: 'text-amber-300', bad: 'text-red-300' }

export function Forecast({ store, colors, apps, wide }: {
  store: AppStoreActions
  colors: Map<string, string>
  apps: { id: string; name: string }[]
  wide: boolean
}) {
  const [pick, setPick] = useState('')
  const [metric, setMetric] = useState<Metric>('revenue')
  const [span, setSpan] = useState(90)
  const [costsOpen, setCostsOpen] = useState(false)
  const { forecast: f, stale, error } = useAppForecast(true, pick ? [pick] : [])

  if (!f) return <p className="text-white/45 text-[15px] rounded-2xl bg-white/5 border border-white/8 p-4">{error ? `The forecast could not be loaded: ${error}` : 'Working it out…'}</p>
  const cash = (v: number) => money(v, f.currency)
  const st = f.stretches
  const costsDay = (f.costs ?? 0) * 12 / 365

  // The chart: the last 90 days as they happened, then the days ahead.
  const hist = f.history.slice(-90)
  const ahead = f.ahead.slice(0, span)
  const pts = [...hist.map(h => h.date), ...ahead.map(a => a.date)]
  const points = pts.map(d => ({ key: d, label: shortDay(d), long: d > f.asOf ? `${shortDay(d)} (forecast)` : shortDay(d) }))
  const actualOf = (h: AppForecast['history'][number]) => metric === 'revenue' ? h.revenue : metric === 'downloads' ? h.downloads : h.revenue - h.spend - costsDay
  const aheadOf = (a: AppForecast['ahead'][number], k: 'mid' | 'lo' | 'hi') => {
    if (metric === 'downloads') return k === 'mid' ? a.downloads : k === 'lo' ? a.dlLo : a.dlHi
    const v = k === 'mid' ? a.revenue : k === 'lo' ? a.lo : a.hi
    return metric === 'revenue' ? v : v - a.spend - costsDay
  }
  // Weekly averages read better than daily wiggles over a year.
  const smooth = (vals: (number | null)[]) => vals.map((v, i) => {
    if (v === null) return null
    const w = vals.slice(Math.max(0, i - 3), i + 4).filter((x): x is number => x !== null)
    return w.reduce((a, b) => a + b, 0) / w.length
  })
  const blankH = hist.map(() => null), blankA = ahead.map(() => null)
  const histLine = smooth(hist.map(actualOf))
  const lastActual = histLine.length ? histLine[histLine.length - 1]! : null
  const color = pick ? colors.get(pick) ?? SALES_COLOR : SALES_COLOR
  const lines: ChartLine[] = [
    { key: 'actual', label: 'What happened (weekly average)', color, values: [...histLine, ...blankA] },
    {
      key: 'ahead', label: 'Forecast', color: FORECAST_COLOR, dashed: true,
      values: [...blankH.slice(1), lastActual, ...smooth(ahead.map(a => aheadOf(a, 'mid')))],
      band: { lo: [...blankH, ...smooth(ahead.map(a => aheadOf(a, 'lo')))], hi: [...blankH, ...smooth(ahead.map(a => aheadOf(a, 'hi')))] },
    },
  ]
  if (metric === 'net' && hist.some(h => h.spend > 0)) {
    lines.push({ key: 'spend', label: 'Spent on ads', color: '#f97316', values: [...hist.map(h => h.spend), ...ahead.map(a => a.spend)] })
  }
  const marks: ChartMark[] = [{ key: f.asOf, label: 'today', color: 'rgba(255,255,255,0.6)' }]
  const fmt = metric === 'downloads' ? compact : cash
  const pickName = pick ? apps.find(a => a.id === pick)?.name ?? '' : ''

  const headline = (
    <section className="rounded-2xl bg-gradient-to-br from-indigo-500/15 to-white/[0.03] border border-indigo-400/20 p-4 space-y-1.5">
      <div className="text-[13px] text-white/55">{pickName || 'All apps'} · next 30 days</div>
      <div className="flex items-baseline gap-3 flex-wrap">
        <span className="text-[32px] font-semibold font-display text-white tabular-nums leading-none">{cash(st.next30.revenue.value)}</span>
        <span className="text-[14px] text-white/55 tabular-nums">likely {cash(st.next30.revenue.lo)} – {cash(st.next30.revenue.hi)}</span>
      </div>
      <div className="text-[14px] flex flex-wrap gap-x-3 gap-y-1">
        <span className="text-white/70">Earnings <TrendWord v={f.trend.revenuePerMonth} /></span>
        <span className="text-white/70">Downloads <TrendWord v={f.trend.downloadsPerMonth} /></span>
        <span className="text-white/55 tabular-nums">today's pace: {cash(f.runRate.monthly)} a month, {cash(f.runRate.yearly)} a year</span>
      </div>
      <p className="text-[12px] text-white/45 leading-snug">{f.accuracy.detail}</p>
      {f.goal && (
        <p className="text-[13px] text-white/75">
          Goal {cash(f.goal.amount)} this month: <b className={f.goal.chance >= 0.6 ? 'text-emerald-300' : f.goal.chance >= 0.3 ? 'text-amber-300' : 'text-red-300'}>about a {Math.round(f.goal.chance * 100)}% chance</b>.
        </p>
      )}
    </section>
  )

  const figures = (
    <div className="grid grid-cols-2 xl:grid-cols-4 gap-2">
      <StretchCard s={st.restOfMonth} cash={cash} />
      <StretchCard s={st.nextMonth} cash={cash} />
      <StretchCard s={st.next90} cash={cash} />
      <StretchCard s={st.next365} cash={cash} />
    </div>
  )

  const chart = (
    <SectionCard title="Behind and ahead" note="The solid line is what happened; the dashed one is the forecast, inside the range 8 out of 10 outcomes should land in.">
      <div className="flex gap-2 overflow-x-auto pb-1" style={{ scrollbarWidth: 'none' }}>
        {([['revenue', 'Earnings'], ['downloads', 'Downloads'], ['net', 'Left after ads']] as const).map(([id, label]) => (
          <Chip key={id} tone="plain" on={metric === id} onClick={() => setMetric(id)}>{label}</Chip>
        ))}
        <span className="w-px bg-white/10 mx-1 shrink-0" />
        {[90, 180, 365].map(d => <Chip key={d} tone="plain" on={span === d} onClick={() => setSpan(d)}>{d === 365 ? '12 months' : `${d / 30} months`}</Chip>)}
      </div>
      <LineChart points={points} lines={lines} format={fmt} unit="day" marks={marks} />
    </SectionCard>
  )

  const monthsTable = (
    <SectionCard title="Month by month" note={f.costs !== null ? `Running costs of ${cash(f.costs)} a month are taken off.` : 'Running costs are not entered, so "left" counts only ad spend.'}
      action={<button type="button" onClick={() => setCostsOpen(true)} className="h-9 px-3 rounded-lg bg-white/10 text-white/80 text-[13px] font-semibold shrink-0 flex items-center gap-1.5 active:scale-95"><Wallet size={14} /> {f.costs !== null ? 'Costs' : 'Add costs'}</button>}>
      <div className="overflow-x-auto -mx-1 px-1">
        <table className="w-full text-[13px] tabular-nums">
          <thead>
            <tr className="text-white/45 text-left">
              <th className="py-1 font-medium">Month</th><th className="font-medium text-right">Earned</th><th className="font-medium text-right hidden sm:table-cell">Likely</th>
              <th className="font-medium text-right">Ads</th><th className="font-medium text-right">Left</th><th className="font-medium text-right hidden sm:table-cell">Downloads</th>
            </tr>
          </thead>
          <tbody>
            {[st.restOfMonth, ...f.months].map(m => (
              <tr key={m.from} className="border-t border-white/5">
                <td className="py-1.5 text-white/80 whitespace-nowrap">{m.label.replace(/ \d{4}$/, '')}{m.actual !== undefined ? ' (so far + rest)' : ''}</td>
                <td className="text-right text-white">{cash(m.revenue.value)}</td>
                <td className="text-right text-white/45 hidden sm:table-cell whitespace-nowrap">{cash(m.revenue.lo)} – {cash(m.revenue.hi)}</td>
                <td className="text-right text-white/60">{m.spend ? cash(m.spend) : '—'}</td>
                <td className={`text-right font-semibold ${m.net.value >= 0 ? 'text-emerald-300' : 'text-red-300'}`}>{cash(m.net.value)}</td>
                <td className="text-right text-white/60 hidden sm:table-cell">{compact(m.downloads.value)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </SectionCard>
  )

  const byApp = !pick && f.apps.length > 1 && (
    <SectionCard title="Each app, next 30 days">
      <div className="space-y-1.5">
        {f.apps.map(a => (
          <button key={a.id} type="button" onClick={() => setPick(a.id)} className="w-full flex items-center gap-2 rounded-xl bg-white/[0.04] border border-white/8 px-3 h-12 text-left active:bg-white/10">
            <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ background: colors.get(a.id) ?? OTHER_COLOR }} />
            <span className="flex-1 min-w-0 truncate text-[14px] text-white/85">{a.name}</span>
            <span className="text-[12px] hidden sm:inline"><TrendWord v={a.trendPerMonth} /></span>
            <span className="text-[14px] font-semibold text-white tabular-nums w-24 text-right">{cash(a.next30.value)}</span>
            <span className="text-[12px] text-white/40 tabular-nums w-12 text-right">{Math.round(a.share * 100)}%</span>
          </button>
        ))}
      </div>
    </SectionCard>
  )

  const economics = f.economics.length > 0 && (
    <SectionCard title="What a player is worth" note="Players a day are rebuilt from installs × who is still playing; each player's value is what a player-day earns × the days they are expected to play.">
      <div className="space-y-2">{f.economics.map(e => <Economy key={e.id} e={e} cash={cash} color={colors.get(e.id) ?? OTHER_COLOR} />)}</div>
    </SectionCard>
  )

  const advice = f.advice.length > 0 && (
    <SectionCard title="What the numbers suggest">
      <ul className="space-y-2">
        {f.advice.map(a => (
          <li key={a.id} className="flex gap-2.5 text-[14px] leading-snug text-white/85">
            <Lightbulb size={16} className={`shrink-0 mt-0.5 ${ADVICE_CLS[a.tone]}`} />
            <span>{a.text}</span>
          </li>
        ))}
      </ul>
    </SectionCard>
  )

  const gaps = (
    <SectionCard title="Information that would sharpen this" note={f.gaps.length ? 'Most important first. Each says what it costs the figures above and how to add it.' : undefined}>
      {f.gaps.length === 0 ? (
        <p className="text-[14px] text-emerald-200 flex items-center gap-2"><CircleCheck size={16} /> Everything the forecast can use is connected.</p>
      ) : (
        <ul className="space-y-2.5">
          {f.gaps.map(g => {
            const Icon = GAP_ICON[g.tone]
            return (
              <li key={g.id} className="flex gap-2.5">
                <Icon size={16} className={`shrink-0 mt-0.5 ${GAP_CLS[g.tone]}`} />
                <div className="min-w-0 text-[13px] leading-snug">
                  <div className="text-[14px] text-white/90 font-semibold">{g.title}</div>
                  <div className="text-white/60">{g.why}</div>
                  <div className="text-white/45 mt-0.5">→ {g.fix}</div>
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </SectionCard>
  )

  const method = <p className="text-[12px] text-white/35 leading-snug px-1">How it is worked out: {f.method} Figures up to {shortDay(f.asOf)}.</p>

  return (
    <div className={`space-y-3 transition-opacity ${stale ? 'opacity-60' : ''}`}>
      {apps.length > 1 && (
        <div className="flex gap-2 overflow-x-auto pb-1 -mx-4 px-4 lg:mx-0 lg:px-0" style={{ scrollbarWidth: 'none' }}>
          <Chip tone="plain" on={!pick} onClick={() => setPick('')}>All apps</Chip>
          {apps.map(a => <Chip key={a.id} tone="plain" on={pick === a.id} onClick={() => setPick(a.id)}>{a.name}</Chip>)}
        </div>
      )}
      {wide ? (
        <div className="grid grid-cols-[minmax(0,1fr)_420px] xl:grid-cols-[minmax(0,1fr)_480px] gap-4 items-start">
          <div className="space-y-3 min-w-0">{headline}{figures}{chart}{monthsTable}<Planner key={pick} f={f} cash={cash} colors={colors} /></div>
          <div className="space-y-3 min-w-0">{advice}{byApp}{economics}{gaps}{method}</div>
        </div>
      ) : (
        <>{headline}{figures}{advice}{chart}{byApp}{monthsTable}{economics}<Planner key={pick} f={f} cash={cash} colors={colors} />{gaps}{method}</>
      )}
      {costsOpen && <CostsSheet f={f} store={store} onClose={() => setCostsOpen(false)} />}
    </div>
  )
}
