// /api/nudges — check-ins, the assistant speaking first (see nudges.ts).
//
// The server proposes; the kiosk decides when (it alone knows whether the
// screen is in use) and reports back how it went.

import { Router, type Request, type Response } from 'express'
import {
  nudgesView, writeNudgeSettings, snoozeNudges, claim, finish, noteActivity, testNudge,
  type NudgeOutcome, type NudgeSettings,
} from '../nudges'

const router = Router()
const OUTCOMES: NudgeOutcome[] = ['said', 'shown', 'expired', 'busy', 'dropped']

router.get('/', (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store')
  res.json(nudgesView())
})

// POST /api/nudges/settings — a patch; unknown or bad fields fall back.
router.post('/settings', (req: Request, res: Response) => {
  writeNudgeSettings((req.body ?? {}) as Partial<NudgeSettings>)
  res.json(nudgesView())
})

// POST /api/nudges/snooze { minutes } — 0 lifts it.
router.post('/snooze', (req: Request, res: Response) => {
  const m = Number((req.body as { minutes?: unknown } | undefined)?.minutes)
  if (!Number.isFinite(m) || m < 0) { res.status(400).json({ error: 'minutes must be a number ≥ 0' }); return }
  snoozeNudges(m)
  res.json(nudgesView())
})

// POST /api/nudges/activity — the kiosk saw a touch. Only "someone touched
// the screen", never what was touched; it stands in for the desk sensor.
// { touch: false } only reports the kiosk's time zone ({ tz }), which is what
// quiet hours and "good morning" are measured in.
router.post('/activity', (req: Request, res: Response) => {
  const b = (req.body ?? {}) as { touch?: unknown; tz?: unknown }
  noteActivity(b.touch !== false, b.tz)
  res.json({ ok: true })
})

// POST /api/nudges/:id/claim { client } — the kiosk is about to say it.
router.post('/:id/claim', (req: Request, res: Response) => {
  const client = String((req.body as { client?: unknown } | undefined)?.client ?? 'kiosk').slice(0, 64)
  const n = claim(String(req.params['id']), client)
  if (!n) { res.status(409).json({ error: 'not available' }); return }
  res.json({ nudge: n })
})

// POST /api/nudges/:id/done { outcome, note? }
router.post('/:id/done', (req: Request, res: Response) => {
  const b = (req.body ?? {}) as { outcome?: unknown; note?: unknown }
  const outcome = OUTCOMES.includes(b.outcome as NudgeOutcome) ? b.outcome as NudgeOutcome : 'dropped'
  const note = typeof b.note === 'string' ? b.note.slice(0, 120) : undefined
  res.json({ ok: finish(String(req.params['id']), outcome, note) })
})

// POST /api/nudges/test — "Try one now" in Settings: bypasses the gate.
router.post('/test', async (_req: Request, res: Response) => {
  res.json({ nudge: await testNudge() })
})

export default router
