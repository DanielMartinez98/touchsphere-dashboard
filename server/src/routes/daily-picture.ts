// /api/daily-picture — the overnight rest-mode backdrop (see daily-picture.ts).

import { Router, type Request, type Response } from 'express'
import { dailyView, paintNow, vote, writeDailySettings, type DailySettings } from '../daily-picture'

const router = Router()

router.get('/', (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store')
  res.json(dailyView())
})

// POST /api/daily-picture/settings — a patch; bad fields fall back.
router.post('/settings', (req: Request, res: Response) => {
  writeDailySettings((req.body ?? {}) as Partial<DailySettings>)
  res.json(dailyView())
})

// POST /api/daily-picture/now — "Paint one now": skips the 4 AM window and the
// idle check, and replaces today's picture.
router.post('/now', async (_req: Request, res: Response) => {
  const r = await paintNow({ force: true })
  res.status(r.ok ? 200 : 409).json({ ...dailyView(), ok: r.ok, why: r.why })
})

// POST /api/daily-picture/:day/verdict { verdict: 'kept' | 'skipped' }
router.post('/:day/verdict', (req: Request, res: Response) => {
  const v = (req.body as { verdict?: unknown } | undefined)?.verdict
  if (v !== 'kept' && v !== 'skipped') { res.status(400).json({ error: 'verdict must be kept or skipped' }); return }
  const e = vote(String(req.params['day']), v)
  if (!e) { res.status(404).json({ error: 'no finished picture for that day' }); return }
  res.json(dailyView())
})

export default router
