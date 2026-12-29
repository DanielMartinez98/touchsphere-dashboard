// One app's own page: what the App Store says about it, beside what it earned.
//
// The summary and the report are both about money and counts across the apps.
// The questions about ONE app are different ones: what are people saying, is
// the update through review yet, do people keep it or delete it, where do they
// find it, which version crashes. None of those is a column in the report, so
// an app opens here first, and "Full report" is one tap further for the
// figures. Top to bottom:
//
//   header     icon, name, stars, the version on sale and the one on its way
//   the week   earned, downloads, what a download is worth
//   versions   each version's state in words, and what changed lately
//   reviews    the stars, Apple's own summary when it wrote one, then the
//              reviews themselves, low ones and unanswered ones a chip away
//   come back  retention: day 1, 7 and 30, the curve, a row per install day
//   kept       installs against uninstalls on the devices that share analytics
//   found      first downloads by where they came from
//   crashes    by version
//
// A card is absent until Apple has sent the file behind it, with one line at
// the end saying which are still to come, rather than five empty boxes.

import { useMemo, useState } from 'react'
import { ArrowLeft, BarChart3, CornerDownRight, Star } from 'lucide-react'
import { useAppDetail, type AppDetail, type AppReview, type ListingBrief, type SummaryApp, type VersionTone } from '../../../hooks/useAppStore'
import { Chip, LineChart, SectionCard, ShareBar } from './parts'
import { RetentionCard } from './RetentionCard'
import { ago, change, compact, countryName, money, prettyDay, revenueOf, shortDay } from './format'

const STAR = '#f5b83d'

const TONE_CLS: Record<VersionTone, string> = {
  live:    'bg-emerald-500/15 text-emerald-200 border-emerald-400/30',
  waiting: 'bg-amber-500/15 text-amber-200 border-amber-400/30',
  bad:     'bg-red-500/15 text-red-200 border-red-400/35',
  draft:   'bg-white/8 text-white/65 border-white/15',
  old:     'bg-white/5 text-white/45 border-white/10',
}

/** Apple names a review's territory with three letters; everything else here uses two. */
const A3: Record<string, string> = {
  USA: 'US', MEX: 'MX', CAN: 'CA', GBR: 'GB', DEU: 'DE', FRA: 'FR', ESP: 'ES', ITA: 'IT', JPN: 'JP', KOR: 'KR', CHN: 'CN', TWN: 'TW', HKG: 'HK',
  BRA: 'BR', ARG: 'AR', COL: 'CO', CHL: 'CL', PER: 'PE', AUS: 'AU', NZL: 'NZ', IND: 'IN', IDN: 'ID', PHL: 'PH', THA: 'TH', VNM: 'VN', MYS: 'MY',
  SGP: 'SG', TUR: 'TR', SAU: 'SA', ARE: 'AE', ISR: 'IL', EGY: 'EG', ZAF: 'ZA', NGA: 'NG', RUS: 'RU', UKR: 'UA', POL: 'PL', NLD: 'NL', BEL: 'BE',
  SWE: 'SE', NOR: 'NO', DNK: 'DK', FIN: 'FI', CHE: 'CH', AUT: 'AT', PRT: 'PT', IRL: 'IE', GRC: 'GR', CZE: 'CZ', HUN: 'HU', ROU: 'RO', ECU: 'EC',
  GTM: 'GT', CRI: 'CR', DOM: 'DO', VEN: 'VE', URY: 'UY', PAK: 'PK', BGD: 'BD',
}
/** "Rejected by App Review" inside a sentence: only its first letter goes down. */
const lowerFirst = (t: string): string => (t ? t[0]!.toLowerCase() + t.slice(1) : t)
const territoryName = (t: string): string => (A3[t] ? countryName(A3[t]!) : t)

export function Stars({ value, size = 14 }: { value: number; size?: number }) {
  return (
    <span className="inline-flex items-center gap-[1px] align-middle" role="img" aria-label={`${value} of 5 stars`}>
      {[1, 2, 3, 4, 5].map(i => (
        <Star key={i} size={size} strokeWidth={0} fill={i <= Math.round(value) ? STAR : 'rgba(255,255,255,0.16)'} />
      ))}
    </span>
  )
}

/** The app's icon from the App Store, or its colour when there is none (or the kiosk is offline). */
export function AppIcon({ listing, size }: { listing: ListingBrief | null; size: number }) {
  const [broken, setBroken] = useState(false)
  if (listing?.icon && !broken) {
    return <img src={listing.icon} alt="" width={size} height={size} loading="lazy" onError={() => setBroken(true)}
      className="shrink-0 bg-white/10" style={{ width: size, height: size, borderRadius: size * 0.225 }} />
  }
  // No stand-in: the app's colour dot beside its name already says which app this is.
  return null
}

/** "2.4 live" and, when one is on its way, "2.5 waiting for review". */
export function VersionChips({ listing }: { listing: ListingBrief }) {
  if (!listing.live && !listing.next) return null
  return (
    <span className="inline-flex flex-wrap gap-1.5">
      {listing.live && <span className={`px-2 h-6 inline-flex items-center rounded-full border text-[13px] font-semibold ${TONE_CLS.live}`}>{listing.live} live</span>}
      {listing.next && <span className={`px-2 h-6 inline-flex items-center rounded-full border text-[13px] font-semibold ${TONE_CLS[listing.next.tone]}`}>{listing.next.version} {lowerFirst(listing.next.text)}</span>}
    </span>
  )
}

function ReviewCard({ r }: { r: AppReview }) {
  return (
    <article className="rounded-xl bg-white/[0.04] border border-white/8 px-3.5 py-3">
      <div className="flex items-center justify-between gap-3">
        <Stars value={r.rating} />
        <span className="text-[13px] text-white/40 shrink-0 tabular-nums">{ago(r.at)}</span>
      </div>
      {r.title && <h4 className="text-[15px] font-semibold text-white mt-1.5 leading-snug selectable-text">{r.title}</h4>}
      {r.body && <p className="text-[14px] text-white/75 leading-snug mt-1 whitespace-pre-line selectable-text">{r.body}</p>}
      <p className="text-[13px] text-white/40 mt-1.5 truncate">{[r.name, territoryName(r.territory)].filter(Boolean).join(' · ')}</p>
      {r.reply && (
        <div className="mt-2 flex gap-2 text-[13px] text-white/60 leading-snug">
          <CornerDownRight size={14} className="shrink-0 mt-0.5 text-white/35" />
          <p className="min-w-0"><span className="text-white/80 font-semibold">You answered: </span>{r.reply}</p>
        </div>
      )}
    </article>
  )
}

type Which = 'all' | 'low' | 'open'

function Reviews({ d }: { d: AppDetail }) {
  const [which, setWhich] = useState<Which>('all')
  const [more, setMore] = useState(false)
  const low = d.reviews.filter(r => r.rating <= 2)
  const open = d.reviews.filter(r => !r.reply)
  const list = which === 'low' ? low : which === 'open' ? open : d.reviews
  const shown = more ? list : list.slice(0, 4)
  const r = d.listing.rating
  const written = d.stars.reduce((n, v) => n + v, 0)
  const top = Math.max(1, ...d.stars)
  const others = d.ratings.filter(x => x.cc !== r?.cc)
  return (
    <SectionCard title="Ratings and reviews"
      note={r ? `The stars are what the App Store shows in ${countryName(r.cc)}. Reviews are the written ones, from every country.` : 'Nobody has rated it yet in the countries checked.'}>
      {r && (
        <div className="flex items-center gap-4 flex-wrap">
          <div className="shrink-0">
            <div className="text-[34px] leading-none font-semibold font-display text-white tabular-nums">{r.avg.toFixed(1)}</div>
            <div className="mt-1"><Stars value={r.avg} size={15} /></div>
            <div className="text-[13px] text-white/50 mt-1 tabular-nums">{r.count.toLocaleString()} ratings</div>
          </div>
          {written > 0 && (
            <div className="flex-1 min-w-[180px] space-y-1">
              {d.stars.map((n, i) => (
                <div key={i} className="flex items-center gap-2 text-[13px] text-white/50 tabular-nums">
                  <span className="w-3 text-right">{5 - i}</span>
                  <div className="flex-1"><ShareBar value={n} max={top} color={STAR} /></div>
                  <span className="w-6 text-right">{n}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
      {(d.newRatings !== null || others.length > 0) && (
        <p className="text-[13px] text-white/50 leading-snug tabular-nums">
          {[
            d.newRatings !== null && d.newRatings > 0 ? `${d.newRatings.toLocaleString()} new ratings since ${shortDay(d.ratingTrend.find(t => t.date >= d.from)?.date ?? d.from)}` : null,
            ...others.map(o => `${countryName(o.cc)} ${o.avg.toFixed(1)} (${o.count.toLocaleString()})`),
          ].filter(Boolean).join(' · ')}
        </p>
      )}
      {d.summary && (
        <div className="rounded-xl bg-white/[0.04] border border-white/8 px-3.5 py-3">
          <div className="text-[13px] text-white/45">Apple’s summary of the reviews</div>
          <p className="text-[14px] text-white/80 leading-snug mt-1 selectable-text">{d.summary}</p>
        </div>
      )}
      {d.reviews.length === 0
        ? <p className="text-[14px] text-white/45">No written reviews yet.</p>
        : (
          <>
            {(low.length > 0 || open.length < d.reviews.length) && (
              <div className="flex gap-2 flex-wrap">
                <Chip on={which === 'all'} onClick={() => { setWhich('all'); setMore(false) }} tone="plain">All {d.reviews.length}</Chip>
                {low.length > 0 && <Chip on={which === 'low'} onClick={() => { setWhich('low'); setMore(false) }} tone="plain">1 or 2 stars · {low.length}</Chip>}
                {open.length < d.reviews.length && open.length > 0 && <Chip on={which === 'open'} onClick={() => { setWhich('open'); setMore(false) }} tone="plain">Not answered · {open.length}</Chip>}
              </div>
            )}
            <div className="grid gap-2">{shown.map(x => <ReviewCard key={x.id} r={x} />)}</div>
            {list.length > shown.length && (
              <button type="button" onClick={() => setMore(true)}
                className="h-11 w-full rounded-xl bg-white/8 text-white/75 text-[14px] font-semibold active:scale-[0.99]">Show {list.length - shown.length} more</button>
            )}
            {d.reviewsKept > d.reviews.length && <p className="text-[13px] text-white/35">The newest {d.reviews.length} of {d.reviewsKept} kept.</p>}
          </>
        )}
    </SectionCard>
  )
}

function Versions({ d }: { d: AppDetail }) {
  if (d.versions.length === 0 && d.releases.length === 0) return null
  const lastOut = d.releases[d.releases.length - 1]
  return (
    <SectionCard title="Versions" note="Where each version stands with App Review. Checked every hour.">
      <div className="grid gap-1.5">
        {d.versions.map(v => (
          <div key={`${v.version}-${v.state}`} className="flex items-center justify-between gap-3 min-h-10 px-3 py-1.5 rounded-xl bg-white/[0.04] border border-white/8">
            <span className="text-[15px] font-semibold text-white tabular-nums">{v.version}</span>
            <span className={`px-2.5 min-h-6 py-0.5 inline-flex items-center rounded-full border text-[13px] font-semibold text-right ${TONE_CLS[v.tone]}`}>{v.text}</span>
          </div>
        ))}
      </div>
      {(d.stateLog.length > 0 || lastOut) && (
        <ul className="text-[13px] text-white/50 leading-relaxed">
          {d.stateLog.slice(0, 4).map((c, i) => <li key={i}>{c.version}: {lowerFirst(c.text)} · {ago(c.at)}</li>)}
          {lastOut && <li>{lastOut.version} reached its first devices on {prettyDay(lastOut.date)}</li>}
        </ul>
      )}
    </SectionCard>
  )
}

function Kept({ d }: { d: AppDetail }) {
  const k = d.installs
  if (!k) return null
  const per = k.installs > 0 ? Math.round((k.deletions / k.installs) * 100) : null
  const perWas = k.prevInstalls > 0 ? Math.round((k.prevDeletions / k.prevInstalls) * 100) : null
  const points = k.days.map(x => ({ key: x.date, label: shortDay(x.date), long: prettyDay(x.date) }))
  return (
    <SectionCard title="Kept or deleted"
      note="Counted only on devices whose owner shares analytics with developers, so compare the two lines with each other, not with downloads.">
      <p className="text-[15px] text-white/85 leading-snug">
        {per === null
          ? 'No installs counted in the last 30 days.'
          : <><span className="text-white font-semibold tabular-nums">{per} uninstalls for every 100 installs</span> over the last 30 days{perWas !== null && perWas !== per ? <span className="text-white/55">, {per > perWas ? 'up' : 'down'} from {perWas} the 30 days before</span> : null}.</>}
      </p>
      <LineChart points={points} unit="day" format={v => compact(v)}
        lines={[
          { key: 'in', label: 'Installs', color: '#3987e5', values: k.days.map(x => x.installs) },
          { key: 'out', label: 'Uninstalls', color: '#d95926', values: k.days.map(x => x.deletions) },
        ]}
        marks={d.releases.map(x => ({ key: x.date, label: x.version, color: 'rgba(255,255,255,0.7)' }))} />
    </SectionCard>
  )
}

function Rows({ rows, color }: { rows: { label: string; value: number; sub?: string }[]; color: string }) {
  const top = Math.max(1, ...rows.map(r => r.value))
  const all = rows.reduce((n, r) => n + r.value, 0)
  return (
    <div className="grid gap-2">
      {rows.map(r => (
        <div key={r.label}>
          <div className="flex items-baseline justify-between gap-3 text-[14px]">
            <span className="text-white/80 truncate">{r.label}</span>
            <span className="text-white font-semibold tabular-nums shrink-0">{compact(r.value)}<span className="text-white/40 font-normal"> · {r.sub ?? `${all ? Math.round((r.value / all) * 100) : 0}%`}</span></span>
          </div>
          <div className="mt-1"><ShareBar value={r.value} max={top} color={color} /></div>
        </div>
      ))}
    </div>
  )
}

export function AppPage({ app, color, currency, days, onBack, onReport }: {
  app: SummaryApp
  color: string
  currency: string
  days: number
  onBack: () => void
  onReport: () => void
}) {
  const { detail: d, error } = useAppDetail(app.id, days)
  const listing = d?.listing ?? app.listing
  const cash = (v: number) => money(v, currency)
  const c = change(revenueOf(app.week), revenueOf(app.weekPrev))
  const cd = change(app.week.downloads, app.weekPrev.downloads)
  const missing = useMemo(() => !d ? [] : [
    d.retention ? null : 'who comes back (or connect Firebase in Settings → App Store)',
    d.installs ? null : 'installs and uninstalls',
    d.sources ? null : 'where downloads came from',
    d.crashes ? null : 'crashes by version',
  ].filter((x): x is string => !!x), [d])

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <button type="button" onClick={onBack}
          className="h-11 pl-3 pr-4 rounded-xl bg-white/10 text-white/80 text-[14px] font-semibold flex items-center gap-1.5 active:scale-95">
          <ArrowLeft size={16} /> Summary
        </button>
        <button type="button" onClick={onReport}
          className="h-11 px-4 rounded-xl bg-white/10 text-white/80 text-[14px] font-semibold flex items-center gap-1.5 active:scale-95">
          <BarChart3 size={16} /> Full report
        </button>
      </div>

      <section className="rounded-2xl bg-white/5 border border-white/8 p-4 flex items-center gap-3.5">
        <AppIcon listing={listing} size={64} />
        <div className="min-w-0 flex-1">
          <h2 className="text-[20px] font-semibold font-display text-white leading-tight truncate flex items-center gap-2">
            <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ background: color }} />
            <span className="truncate">{app.name}</span>
          </h2>
          <div className="text-[13px] text-white/60 mt-1 tabular-nums">
            {listing?.rating
              ? <><Stars value={listing.rating.avg} /> <span className="text-white/90 font-semibold">{listing.rating.avg.toFixed(1)}</span> · {listing.rating.count.toLocaleString()} ratings</>
              : 'No ratings yet'}
          </div>
          {listing && <div className="mt-1.5"><VersionChips listing={listing} /></div>}
        </div>
      </section>

      <div className="grid grid-cols-3 gap-2">
        {[
          { label: 'Earned', value: cash(revenueOf(app.week)), c },
          { label: 'Downloads', value: compact(app.week.downloads), c: cd },
          { label: 'Per download', value: app.perDownload !== null ? cash(app.perDownload) : '—', c: null },
        ].map(t => (
          <div key={t.label} className="rounded-2xl bg-white/5 border border-white/8 px-3 py-2.5 min-w-0">
            <div className="text-[13px] text-white/55 leading-tight truncate">{t.label}</div>
            <div className="text-[20px] font-semibold font-display text-white leading-tight mt-0.5 truncate tabular-nums">{t.value}</div>
            <div className="text-[13px] leading-tight mt-0.5 min-h-[15px] truncate">
              {t.c
                ? <><span className={t.c.flat ? 'text-white/40' : t.c.up ? 'text-emerald-300' : 'text-red-300'}>{t.c.flat ? t.c.text : `${t.c.up ? '▲' : '▼'} ${t.c.text.replace(/^[+−]/, '')}`}</span><span className="text-white/40"> · 7 days</span></>
                : <span className="text-white/40">{t.label === 'Per download' ? 'over 30 days' : '7 days'}</span>}
            </div>
          </div>
        ))}
      </div>

      {error && <p className="text-[13px] text-red-300 rounded-xl bg-red-500/10 border border-red-400/30 px-3 py-2">{error}</p>}
      {!d && !error && <p className="text-white/45 text-[15px] rounded-2xl bg-white/5 border border-white/8 p-4">Reading its page…</p>}

      {d && (
        <div className="grid gap-3 lg:grid-cols-2 lg:items-start">
          <div className="space-y-3 min-w-0">
            <Versions d={d} />
            <Reviews d={d} />
          </div>
          <div className="space-y-3 min-w-0">
            {d.retention && <RetentionCard appId={d.id} main={d.retention} others={d.retentionOthers ?? []} color={color} days={Math.min(days, 90)} />}
            <Kept d={d} />
            {d.sources && d.sources.length > 0 && (
              <SectionCard title="Where downloads came from" note="First-time downloads over the last 30 days, by where the person was when they tapped Get.">
                <Rows color={color} rows={d.sources.map(s => ({ label: s.source === 'Unavailable' ? 'Not recorded' : s.source, value: s.downloads }))} />
              </SectionCard>
            )}
            {d.crashes && d.crashes.length > 0 && (
              <SectionCard title="Crashes by version" note="Over the last 30 days, on devices that share analytics.">
                <Rows color="#e66767" rows={d.crashes.map(v => ({ label: `Version ${v.version}`, value: v.crashes, sub: v.version === d.listing.live ? 'live now' : 'older' }))} />
              </SectionCard>
            )}
            {(missing.length > 0 || d.problems.length > 0) && (
              <p className="text-[13px] text-white/40 leading-snug px-1">
                {missing.length > 0 && `Still to come from Apple: ${missing.join(', ')}. It starts sending these a day or two after the dashboard first asks.`}
                {d.problems.length > 0 && ` Could not be read last time: ${d.problems.join('; ')}.`}
              </p>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
