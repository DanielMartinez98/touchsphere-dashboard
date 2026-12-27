// The collapsed Apps corner: how the apps did yesterday, read at walking speed.
//
// Yesterday, because that is the newest day Apple has published — the pill
// says which day so a number a day old never reads as today's. What they
// earned (sales and ads together) leads, then downloads, across every app
// that is not hidden. The last line is the summary's: an amber sentence when
// something needs attention (a source gone quiet, an app's ads stopped, a
// drop), otherwise how the day stands against a usual one for that weekday.
// With an ad account connected, the second line is what the ads cost that day
// and what was left after them, instead of what the ads in the apps earned.

import type { AppStoreView } from '../../../hooks/useAppStore'
import { compact, money, shortDay } from './format'

interface Props {
  view:  AppStoreView | null
  error: string | null
}

export function AppStoreCollapsed({ view, error }: Props) {
  const y = view?.yesterday
  const connected = !!view && (view.configured || view.ads.admob.connected || view.ads.unity.connected || !!view.appleAds?.connected || !!view.metaAds?.connected)
  const earned = y ? y.proceeds + y.adRevenue : 0

  return (
    <>
      <span className="text-xs font-medium text-white/50 uppercase tracking-[0.14em]">Apps</span>

      {!view ? (
        error
          ? <span className="text-sm text-ink-dim leading-tight">Server offline</span>
          : <span className="w-4 h-4 rounded-full border-2 border-white/20 border-t-indigo-400 animate-spin" />
      ) : !connected ? (
        <span className="text-sm text-ink-dim leading-tight">Set up in Settings → App Store</span>
      ) : !y || y.apps === 0 ? (
        <span className="text-sm text-ink-dim leading-tight">{view.syncing || !view.lastRun ? 'Reading from Apple…' : 'No apps yet'}</span>
      ) : (
        <>
          <span className="flex items-baseline gap-2">
            <span className="text-2xl font-bold font-display tabular-nums text-white leading-none">{money(earned, view.currency)}</span>
            <span className="text-sm text-ink-mid leading-none">earned</span>
          </span>
          <span className="text-[13px] text-indigo-200/90 leading-tight tabular-nums">
            {compact(y.downloads)} download{y.downloads === 1 ? '' : 's'}{y.spend > 0 ? ` · ${money(y.spend, view.currency)} on ads, ${money(earned - y.spend, view.currency)} left` : y.adRevenue > 0 ? ` · ${money(y.adRevenue, view.currency)} ads` : y.impressions !== null ? ` · ${compact(y.impressions)} seen` : ''}
          </span>
          {view.glance?.attention ? (
            <span className="text-[11px] text-amber-300 leading-tight line-clamp-2 text-left">{view.glance.attention}</span>
          ) : (
            <span className="text-[11px] text-white/40 leading-tight">
              {shortDay(view.asOf)}
              {view.glance?.verdict
                ? ` · ${view.glance.verdict === 'usual' ? 'a usual' : `${view.glance.verdict} a usual`} ${view.glance.weekday}`
                : ` · ${y.apps} app${y.apps === 1 ? '' : 's'}`}
            </span>
          )}
        </>
      )}
    </>
  )
}
