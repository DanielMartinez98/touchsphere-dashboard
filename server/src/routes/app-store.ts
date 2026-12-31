import { Router, type Request, type Response } from 'express'
import crypto from 'crypto'
import { clearAppStoreConfig, setAppHidden, setAppLink, setAppStoreConfig, setDisplayCurrency, setForecastOverrides, setMonthlyCosts, setMonthlyGoal, syncNow } from '../app-store'
import { appStoreView, buildReport, type Group } from '../app-report'
import { appSummary, summaryGlance } from '../app-summary'
import { appDetail } from '../app-listing'
import { appForecast } from '../app-forecast'
import {
  admobAuthUrl, completeAdmobSignIn, forgetAdmob, forgetUnity, setGoogleApp, setUnityConfig, syncAdsNow,
} from '../ads'
import { forgetAppleAds, newAppleAdsKey, setAppleAdsConfig, syncAppleAdsNow } from '../apple-ads'
import { forgetMetaAds, setMetaAdsConfig, syncMetaAdsNow } from '../meta-ads'
import {
  analyticsAuthUrl, completeAnalyticsSignIn, forgetAnalytics, retentionFor, setServiceAccount, setStreamLink, syncRetentionNow,
  type RetentionSource,
} from '../retention'

// The Apps corner and Settings → App Store: the user's own apps on the App
// Store (app-store.ts), what their ads earned on AdMob and Unity Ads (ads.ts),
// and the report that joins them (app-report.ts). Unlike the Server and AI box
// tabs this one is always present, because the keys are pasted into it: there
// is nothing in .env to make it appear. The view says `configured: false`
// until then.
const router = Router()

/**
 * Where Google sends the browser back after the AdMob sign-in. Derived from
 * the request, the Mail corner's rule: the dashboard is reached on a tailnet
 * name the server has no other way to know. PUBLIC_URL overrides it.
 */
function redirectUri(req: Request): string {
  const base = (process.env['PUBLIC_URL'] ?? '').trim().replace(/\/$/, '')
  return `${base || `${req.protocol}://${req.get('host')}`}/api/app-store/admob/oauth/callback`
}

function view(req: Request) {
  return { ...appStoreView(), glance: summaryGlance(), admobRedirectUri: redirectUri(req) }
}

const fail = (res: Response, err: unknown) => {
  res.status(400).json({ error: err instanceof Error ? err.message : String(err) })
}

// GET /api/app-store — the keys' state, every app (hidden ones too), yesterday for the pill.
router.get('/', (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store')
  res.json(view(req))
})

// GET /api/app-store/report?from=&to=&group=day|week|month&apps=a,b&countries=US,MX&networks=admob&units=admob:…
// Every measure over the range and the range before it, per day/week/month,
// per app, per country, per source and per ad unit. See app-report.ts.
router.get('/report', (req: Request, res: Response) => {
  const q = req.query as Record<string, string | undefined>
  const list = (k: string) => (q[k] ?? '').split(',').map(s => s.trim()).filter(Boolean)
  res.setHeader('Cache-Control', 'no-store')
  res.json(buildReport({
    from: q['from'] ?? '', to: q['to'] ?? '', group: q['group'] as Group | undefined,
    apps: list('apps'), countries: list('countries'), networks: list('networks'), units: list('units'), campaigns: list('campaigns'),
  }))
})

// GET /api/app-store/summary — the corner's first screen: the newest day against
// a usual one, the week, the month's pace, what changed, and a row per app.
// See app-summary.ts.
router.get('/summary', (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store')
  res.json(appSummary())
})

// GET /api/app-store/apps/:id/detail?days=30 — one app's own page: its stars
// and reviews, the version on sale and the one in review, installs against
// uninstalls, where its downloads came from, crashes by version. See app-listing.ts.
router.get('/apps/:id/detail', (req: Request, res: Response) => {
  const d = appDetail(String(req.params['id'] ?? ''), Number(req.query['days']) || 30)
  if (!d) { res.status(404).json({ error: 'No App Store app with that id.' }); return }
  res.setHeader('Cache-Control', 'no-store')
  res.json(d)
})

// GET /api/app-store/forecast?apps=a,b — where the business is heading: the
// year ahead day by day with ranges, this and next month, a player's lifetime
// value and payback per app, advice, and the information still missing.
// See app-forecast.ts.
router.get('/forecast', (req: Request, res: Response) => {
  const apps = String(req.query['apps'] ?? '').split(',').map(s => s.trim()).filter(Boolean).slice(0, 50)
  res.setHeader('Cache-Control', 'no-store')
  res.json(appForecast({ apps: apps.length ? apps : undefined }))
})

// POST /api/app-store/forecast/overrides { scope, values } — the user's own
// assumptions for the forecast ('' = all apps, else an app id): earnings and
// downloads a day to start from, growth a month, ad spend a day, running
// costs, day 1/7/30 retention, earnings per player-day, cost per install.
// null or {} puts the measured values back. Answers with the forecast for that scope.
router.post('/forecast/overrides', (req: Request, res: Response) => {
  const body = (req.body ?? {}) as { scope?: unknown; values?: unknown }
  const scope = typeof body.scope === 'string' ? body.scope : ''
  try {
    setForecastOverrides(scope, body.values ?? null)
  } catch (err) { fail(res, err); return }
  res.setHeader('Cache-Control', 'no-store')
  res.json(appForecast({ apps: scope ? [scope] : undefined }))
})

// POST /api/app-store/costs { amount } — running costs a month besides ads, in
// the display currency; null takes them away, 0 means "none".
router.post('/costs', (req: Request, res: Response) => {
  const raw = (req.body as { amount?: unknown } | undefined)?.amount
  try {
    setMonthlyCosts(raw === null || raw === undefined || raw === '' ? null : Number(raw))
  } catch (err) { fail(res, err); return }
  res.json(view(req))
})

// POST /api/app-store/goal { amount } — what the apps should earn in a month,
// in the display currency; null or 0 takes the goal away.
router.post('/goal', (req: Request, res: Response) => {
  const raw = (req.body as { amount?: unknown } | undefined)?.amount
  try {
    setMonthlyGoal(raw === null || raw === undefined || raw === '' ? null : Number(raw))
  } catch (err) { fail(res, err); return }
  res.json(view(req))
})

// POST /api/app-store/config { issuerId, keyId, vendorNumber, privateKey? }
// Proves the key against Apple before saving it, so a typo fails here with a
// sentence rather than silently at the next sync.
router.post('/config', async (req: Request, res: Response) => {
  const b = (req.body ?? {}) as Record<string, unknown>
  const s = (k: string) => (typeof b[k] === 'string' ? (b[k] as string) : '')
  try {
    await setAppStoreConfig({ issuerId: s('issuerId'), keyId: s('keyId'), vendorNumber: s('vendorNumber'), privateKey: s('privateKey') || undefined })
  } catch (err) { fail(res, err); return }
  res.json(view(req))
})

// DELETE /api/app-store/config — forget the key. The numbers already gathered stay.
router.delete('/config', (req: Request, res: Response) => {
  clearAppStoreConfig()
  res.json(view(req))
})

// POST /api/app-store/sync — read whatever Apple and the ad networks have
// published since the last run, now. Kicked off, not awaited: the first run
// reads a year of files and a request held open that long is what proxies time
// out on. The `app-store` SSE frame at the end refreshes the screen.
router.post('/sync', (req: Request, res: Response) => {
  void syncNow()
  void syncAdsNow()
  void syncAppleAdsNow()
  void syncMetaAdsNow()
  void syncRetentionNow()
  res.json(view(req))
})

// POST /api/app-store/apps/:id/hidden { hidden } — leave an app out of the
// list, the totals and the assistant's answers (one not released yet), or put it back.
router.post('/apps/:id/hidden', (req: Request, res: Response) => {
  const id = String(req.params['id'] ?? '')
  if (!id || id.length > 200) { res.status(400).json({ error: 'no such app' }); return }
  setAppHidden(id, (req.body as { hidden?: unknown } | undefined)?.hidden === true)
  res.json(view(req))
})

// POST /api/app-store/apps/:id/link { target } — count an ad network's app as
// part of another app (the same game under another name); null splits it off again.
router.post('/apps/:id/link', (req: Request, res: Response) => {
  const id = String(req.params['id'] ?? '')
  const target = (req.body as { target?: unknown } | undefined)?.target
  if (!id || id.length > 200 || (typeof target === 'string' && target.length > 200)) { res.status(400).json({ error: 'no such app' }); return }
  try {
    setAppLink(id, typeof target === 'string' && target ? target : null)
    res.json(view(req))
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) })
  }
})

// POST /api/app-store/currency { currency } — the currency every amount is shown in.
router.post('/currency', (req: Request, res: Response) => {
  try {
    setDisplayCurrency(String((req.body as { currency?: unknown } | undefined)?.currency ?? ''))
  } catch (err) { fail(res, err); return }
  res.json(view(req))
})

// ── AdMob: a Google sign-in ──────────────────────────────────────────────────

/**
 * Short-lived one-time states, so a stray callback cannot connect an account.
 * Each remembers what the sign-in was for: AdMob and Google Analytics share
 * one Google app and one redirect address, so the user adds it only once.
 */
type SignIn = 'admob' | 'analytics'
const pending = new Map<string, { until: number; kind: SignIn }>()
function newState(kind: SignIn = 'admob'): string {
  const s = crypto.randomBytes(16).toString('hex')
  pending.set(s, { until: Date.now() + 10 * 60_000, kind })
  for (const [k, v] of pending) if (v.until < Date.now()) pending.delete(k)
  return s
}

// POST /api/app-store/admob/app { clientId, clientSecret } — a Google app for
// this sign-in, for a dashboard whose Mail corner has none to share.
router.post('/admob/app', (req: Request, res: Response) => {
  const b = (req.body ?? {}) as { clientId?: unknown; clientSecret?: unknown }
  try {
    setGoogleApp(String(b.clientId ?? ''), String(b.clientSecret ?? ''))
  } catch (err) { fail(res, err); return }
  res.json(view(req))
})

// GET /api/app-store/admob/oauth/start — off to Google. A browser navigates here.
router.get('/admob/oauth/start', (req: Request, res: Response) => {
  try {
    res.redirect(admobAuthUrl(redirectUri(req), newState()))
  } catch (err) {
    done(res, false, err instanceof Error ? err.message : String(err))
  }
})

const esc = (s: string) => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!))

/** A finished sign-in, as a page rather than JSON: a browser is looking at it. */
function done(res: Response, ok: boolean, message: string, what = 'AdMob'): void {
  res.status(ok ? 200 : 400).type('html').send(`<!doctype html>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${ok ? `${what} connected` : 'Sign-in failed'}</title>
<style>
  body { margin:0; min-height:100dvh; display:grid; place-items:center; background:#0e1113;
         color:#e7ebee; font:16px/1.5 system-ui, sans-serif; padding:24px; }
  .card { max-width:26rem; text-align:center; }
  h1 { font-size:22px; margin:0 0 8px; color:${ok ? '#3ad9b2' : '#ff8b8b'}; }
  p { margin:0; color:#98a2a9; }
</style>
<div class="card">
  <h1>${ok ? `${esc(what)} connected` : 'That did not work'}</h1>
  <p>${esc(message)}</p>
</div>`)
}

// GET /api/app-store/admob/oauth/callback — Google sends the browser back here.
router.get('/admob/oauth/callback', async (req: Request, res: Response) => {
  const { code, state, error } = req.query as Record<string, string | undefined>
  if (error) { done(res, false, `Google said: ${error}. Nothing was connected.`); return }
  const started = state ? pending.get(state) : undefined
  if (!code || !state || !started || started.until < Date.now()) {
    done(res, false, 'That sign-in link was not one this dashboard started, or it has expired. Try again from Settings.')
    return
  }
  pending.delete(state)
  if (started.kind === 'analytics') {
    try {
      const n = await completeAnalyticsSignIn(code, redirectUri(req))
      done(res, true, n > 0
        ? `It can see ${n} app stream${n === 1 ? '' : 's'}. Retention is read in a minute; you can close this tab.`
        : 'Signed in, but that Google account can see no Firebase app in Google Analytics. Sign in with the account that owns the Firebase project.', 'Google Analytics')
    } catch (err) {
      done(res, false, err instanceof Error ? err.message : String(err))
    }
    return
  }
  try {
    const publisher = await completeAdmobSignIn(code, redirectUri(req))
    done(res, true, `Account ${publisher} is connected. The first read takes a minute; you can close this tab.`)
  } catch (err) {
    done(res, false, err instanceof Error ? err.message : String(err))
  }
})

// DELETE /api/app-store/admob — forget the sign-in. The figures already read stay.
router.delete('/admob', (req: Request, res: Response) => {
  forgetAdmob()
  res.json(view(req))
})

// ── Retention: Firebase through Google Analytics ─────────────────────────────

// GET /api/app-store/retention?apps=a,b&from=&to=&days=30&source=firebase|apple
// Day 1, 3, 7, 14, 30 for the players who started in the stretch, the whole
// curve, and a row per install day. See retention.ts.
router.get('/retention', (req: Request, res: Response) => {
  const q = req.query as Record<string, string | undefined>
  const apps = (q['apps'] ?? '').split(',').map(s => s.trim()).filter(Boolean)
  const source = q['source'] === 'firebase' || q['source'] === 'apple' ? q['source'] as RetentionSource : undefined
  res.setHeader('Cache-Control', 'no-store')
  res.json({ retention: apps.length ? retentionFor(apps, { from: q['from'], to: q['to'], days: Number(q['days']) || 30, source }) : null })
})

// POST /api/app-store/analytics { serviceAccount } — a service account's JSON
// key, proven by listing the properties it can see before it is saved.
router.post('/analytics', async (req: Request, res: Response) => {
  const raw = (req.body as { serviceAccount?: unknown } | undefined)?.serviceAccount
  try {
    const n = await setServiceAccount(typeof raw === 'string' ? raw : JSON.stringify(raw ?? ''))
    res.json({ ...view(req), streamsFound: n })
  } catch (err) { fail(res, err) }
})

// GET /api/app-store/analytics/oauth/start — the other way in: a Google sign-in. A browser navigates here.
router.get('/analytics/oauth/start', (req: Request, res: Response) => {
  try {
    res.redirect(analyticsAuthUrl(redirectUri(req), newState('analytics')))
  } catch (err) {
    done(res, false, err instanceof Error ? err.message : String(err), 'Google Analytics')
  }
})

// POST /api/app-store/analytics/link { stream, app } — which app a Firebase stream is ('' leaves it out, null goes back to automatic).
router.post('/analytics/link', (req: Request, res: Response) => {
  const b = (req.body ?? {}) as { stream?: unknown; app?: unknown }
  try {
    setStreamLink(String(b.stream ?? ''), typeof b.app === 'string' ? b.app.slice(0, 200) : null)
  } catch (err) { fail(res, err); return }
  res.json(view(req))
})

router.delete('/analytics', (req: Request, res: Response) => {
  forgetAnalytics()
  res.json(view(req))
})

// ── Unity Ads: an organization id and a key ──────────────────────────────────

// POST /api/app-store/unity { orgId, apiKey? } — proven with a one-day request before it is saved.
router.post('/unity', async (req: Request, res: Response) => {
  const b = (req.body ?? {}) as { orgId?: unknown; apiKey?: unknown }
  try {
    await setUnityConfig(String(b.orgId ?? ''), typeof b.apiKey === 'string' ? b.apiKey : '')
  } catch (err) { fail(res, err); return }
  res.json(view(req))
})

router.delete('/unity', (req: Request, res: Response) => {
  forgetUnity()
  res.json(view(req))
})

// ── Apple Ads: a key pair made here, and three ids from Apple ────────────────

// POST /api/app-store/apple-ads/key — make a key pair; answers the public half
// to paste into Apple Ads → Account Settings → API. Disconnects an existing key.
router.post('/apple-ads/key', (req: Request, res: Response) => {
  const publicKey = newAppleAdsKey()
  res.json({ ...view(req), publicKey })
})

// POST /api/app-store/apple-ads { clientId, teamId, keyId, privateKey?, adAccountId? } — proven before it is saved.
router.post('/apple-ads', async (req: Request, res: Response) => {
  const b = (req.body ?? {}) as Record<string, unknown>
  const s = (k: string) => (typeof b[k] === 'string' ? (b[k] as string) : '')
  try {
    await setAppleAdsConfig({ clientId: s('clientId'), teamId: s('teamId'), keyId: s('keyId'), privateKey: s('privateKey') || undefined, adAccountId: s('adAccountId') || undefined })
  } catch (err) { fail(res, err); return }
  res.json(view(req))
})

router.delete('/apple-ads', (req: Request, res: Response) => {
  forgetAppleAds()
  res.json(view(req))
})

// ── Meta Ads: a system user token and the ad account ─────────────────────────

// POST /api/app-store/meta-ads { token?, adAccountId? } — proven against the account before it is saved.
router.post('/meta-ads', async (req: Request, res: Response) => {
  const b = (req.body ?? {}) as { token?: unknown; adAccountId?: unknown }
  try {
    await setMetaAdsConfig({ token: typeof b.token === 'string' ? b.token : '', adAccountId: typeof b.adAccountId === 'string' ? b.adAccountId : '' })
  } catch (err) { fail(res, err); return }
  res.json(view(req))
})

router.delete('/meta-ads', (req: Request, res: Response) => {
  forgetMetaAds()
  res.json(view(req))
})

export default router
