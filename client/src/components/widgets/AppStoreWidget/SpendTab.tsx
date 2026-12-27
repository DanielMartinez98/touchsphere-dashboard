// "Spend and return": what advertising the apps cost against what they earned.
//
// Spend comes from Apple Ads and Meta, income from the App Store, AdMob and
// Unity, and the two are only joined by app, country and day: nothing tells
// the dashboard which install came from which ad. So the page says two kinds
// of thing and keeps them apart. The totals (spent, earned, what is left, the
// return) are plain arithmetic and true. Anything per campaign, keyword or
// network is an ESTIMATE: the installs the network credits itself with, each
// valued at what an average download earned in the same stretch. Every such
// figure says "about", and the card under them says why.

import type { PromoSlice, Report } from '../../../hooks/useAppStore'
import { SectionCard, ShareBar } from './parts'
import { compact, countryName, money, percent, profitOf, revenueOf, roiOf } from './format'

const NET_COLOR = '#f97316'

/** "+12%" / "−82%": a return as a signed whole percentage. */
function signed(share: number): string {
  const p = Math.round(share * 100)
  return `${p > 0 ? '+' : p < 0 ? '−' : ''}${Math.abs(p)}%`
}

function Figure({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: 'good' | 'bad' }) {
  return (
    <div className="rounded-xl bg-white/[0.05] px-3 py-2.5 min-w-0">
      <div className="text-[13px] text-white/45 truncate">{label}</div>
      <div className={`text-[20px] font-semibold tabular-nums truncate ${tone === 'bad' ? 'text-red-300' : tone === 'good' ? 'text-emerald-300' : 'text-white'}`}>{value}</div>
      {sub && <div className="text-[12px] text-white/40 truncate">{sub}</div>}
    </div>
  )
}

function SpendRows({ rows, currency, perDl, picked, onPick }: {
  rows: PromoSlice[]; currency: string; perDl: number | null
  picked?: string[]; onPick?: (key: string) => void
}) {
  const max = Math.max(...rows.map(s => s.spend), 0)
  return (
    <div className="space-y-1.5">
      {rows.map(s => {
        const on = picked?.includes(s.key)
        const cpi = s.installs > 0 ? s.spend / s.installs : null
        const back = perDl !== null ? s.installs * perDl : null
        const roas = back !== null && s.spend > 0 ? back / s.spend : null
        const body = (
          <>
            <div className="flex items-baseline justify-between gap-3">
              <span className="text-[15px] font-semibold text-white truncate">{s.label}</span>
              <span className="text-[15px] font-semibold text-white tabular-nums shrink-0">{money(s.spend, currency)}</span>
            </div>
            {s.sub && <div className="text-[13px] text-white/40 truncate">{s.sub}</div>}
            <div className="mt-1.5"><ShareBar value={s.spend} max={max} color={NET_COLOR} /></div>
            <div className="grid grid-cols-[repeat(auto-fill,minmax(120px,1fr))] gap-x-2 gap-y-1 text-[13px] text-white/55 tabular-nums mt-1.5">
              <span><span className="text-white/80">{compact(s.installs)}</span> installs</span>
              <span><span className="text-white/80">{cpi === null ? '—' : money(cpi, currency)}</span> each</span>
              <span><span className="text-white/80">{percent(s.taps, s.impressions)}</span> tapped</span>
              <span>{roas === null ? '' : <>about <span className={roas >= 1 ? 'text-emerald-300' : 'text-red-300'}>{Math.round(roas * 100)}%</span> back</>}</span>
            </div>
          </>
        )
        const cls = `w-full text-left rounded-xl border px-3.5 py-2.5 ${on ? 'bg-orange-500/15 border-orange-400/50' : 'bg-white/[0.04] border-white/8'}`
        return onPick
          ? <button key={s.key} type="button" onClick={() => onPick(s.key)} className={`${cls} active:bg-white/10`}>{body}</button>
          : <div key={s.key} className={cls}>{body}</div>
      })}
    </div>
  )
}

export function SpendTab({ r, connected, campaigns, onCampaign }: {
  r: Report; connected: boolean
  campaigns: string[]; onCampaign: (key: string) => void
}) {
  const t = r.totals
  const cur = r.currency
  if (!connected && t.spend === 0) {
    return (
      <SectionCard title="Spend and return">
        <p className="text-[14px] text-white/55 leading-relaxed">
          No ad account is connected yet. Settings → App Store connects <span className="text-white/85">Apple Ads</span> (a key made here,
          pasted into Apple Ads) and <span className="text-white/85">Meta Ads</span> (a system user token that can read the ad account).
          What the ads cost then appears here, beside what the apps earned, with the profit, the return and the cost of each install.
        </p>
      </SectionCard>
    )
  }
  const earned = revenueOf(t)
  const profit = profitOf(t)
  const roi = roiOf(t)
  /** The estimated share of the spend the ads earned back: credited installs, each worth an average download. */
  const paidBack = (m: typeof t) => {
    const dl = m.downloads > 0 ? revenueOf(m) / m.downloads : null
    return dl !== null && m.spend > 0 ? (m.paidInstalls * dl) / m.spend : null
  }
  const cpi = t.paidInstalls > 0 ? t.spend / t.paidInstalls : null
  const perDl = t.downloads > 0 ? earned / t.downloads : null
  const per = (v: number | null) => (v === null ? '—' : money(v, cur))
  const back = paidBack(t)
  const prevBack = paidBack(r.prev)
  const countries = r.byCountry.filter(c => c.spend > 0).sort((a, b) => b.spend - a.spend)

  const verdict = t.spend === 0
    ? 'Nothing was spent on ads in this range.'
    : cpi !== null && perDl !== null
      ? cpi > perDl
        ? `Each paid install cost ${money(cpi, cur)} and a download earned about ${money(perDl, cur)}, so the ads cost more than they are bringing back so far.`
        : `Each paid install cost ${money(cpi, cur)}, under the ${money(perDl, cur)} a download earned: the ads are paying for themselves.`
      : `${money(t.spend, cur)} spent, and the networks credit themselves with no installs yet.`

  return (
    <>
      <SectionCard title="Spend against income" note={verdict}>
        <div className="grid grid-cols-[repeat(auto-fill,minmax(150px,1fr))] gap-2">
          <Figure label="Spent on ads" value={money(t.spend, cur)} sub={r.prev.spend > 0 ? `${money(r.prev.spend, cur)} the stretch before` : undefined} />
          <Figure label="Earned" value={money(earned, cur)} sub="sales and ads" />
          <Figure label="After ad spend" value={money(profit, cur)} tone={t.spend > 0 ? (profit >= 0 ? 'good' : 'bad') : undefined} />
          <Figure label="Ads paid back" value={back === null ? '—' : `about ${Math.round(back * 100)}%`} tone={back === null ? undefined : back >= 1 ? 'good' : 'bad'}
            sub={prevBack !== null ? `${Math.round(prevBack * 100)}% the stretch before` : 'of what they cost, estimated'} />
          <Figure label="Cost per install" value={per(cpi)} sub={`${compact(t.paidInstalls)} paid installs`} />
          <Figure label="A download earns" value={per(perDl)} sub="in this range, on average" />
          <Figure label="Paid share" value={percent(t.paidInstalls, t.downloads)} sub="of downloads, roughly" />
          <Figure label="Tapped" value={percent(t.paidTaps, t.paidImpressions)} sub={`${compact(t.paidImpressions)} ads seen`} />
        </div>
        {roi !== null && (
          <p className="text-[13px] text-white/45 leading-snug">
            All income together came to {signed(roi)} on the spend. That counts every download, paid or not, so it is the money left over,
            not what the ads themselves brought in.
          </p>
        )}
      </SectionCard>

      {r.promo.byNetwork.length > 0 && (
        <SectionCard title="By network">
          <SpendRows rows={r.promo.byNetwork} currency={cur} perDl={perDl} />
        </SectionCard>
      )}
      {r.promo.byCampaign.length > 0 && (
        <SectionCard title="By campaign" note="Tap a campaign to count only its spend on this page.">
          <SpendRows rows={r.promo.byCampaign} currency={cur} perDl={perDl} picked={campaigns} onPick={onCampaign} />
        </SectionCard>
      )}
      {r.promo.byKeyword && r.promo.byKeyword.length > 0 && (
        <SectionCard title="By keyword" note="Apple Ads only: the search words the ads were shown for.">
          <SpendRows rows={r.promo.byKeyword.slice(0, 20)} currency={cur} perDl={perDl} />
        </SectionCard>
      )}
      {countries.length > 0 && (
        <SectionCard title="By country" note="Where the money went, and what the apps earned in that country over the same days.">
          <div className="space-y-1.5">
            {countries.map(c => {
              const there = c.proceeds + c.adRevenue
              const each = c.paidInstalls > 0 ? c.spend / c.paidInstalls : null
              const thereDl = c.downloads > 0 ? there / c.downloads : null
              return (
                <div key={c.code} className="rounded-xl border bg-white/[0.04] border-white/8 px-3.5 py-2.5">
                  <div className="flex items-baseline justify-between gap-3">
                    <span className="text-[15px] text-white truncate"><span className="font-semibold">{countryName(c.code)}</span> <span className="text-white/35 text-[13px]">{c.code}</span></span>
                    <span className="text-[15px] font-semibold text-white tabular-nums shrink-0">{money(c.spend, cur)}</span>
                  </div>
                  <div className="grid grid-cols-[repeat(auto-fill,minmax(120px,1fr))] gap-x-2 gap-y-1 text-[13px] text-white/55 tabular-nums mt-1.5">
                    <span><span className="text-white/80">{compact(c.paidInstalls)}</span> paid installs</span>
                    <span><span className="text-white/80">{per(each)}</span> each</span>
                    <span><span className="text-white/80">{money(there, cur)}</span> earned there</span>
                    <span>{thereDl === null ? '' : <>a download earns <span className="text-white/80">{money(thereDl, cur)}</span></>}</span>
                  </div>
                </div>
              )
            })}
          </div>
        </SectionCard>
      )}

      <SectionCard title="How sure these are">
        <p className="text-[13px] text-white/55 leading-relaxed">
          Spent, earned and what is left after ad spend are exact. The networks cannot say which download came from which ad, so the
          installs here are the ones each network credits itself with, and “back” values each one at what an average download
          earned in these days. Read them as estimates: good for comparing campaigns with each other, not to the cent.
        </p>
      </SectionCard>
    </>
  )
}
