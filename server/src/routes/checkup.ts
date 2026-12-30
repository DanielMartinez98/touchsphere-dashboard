// /api/checkup — the morning server check-up (see checkup.ts).

import { Router, type Request, type Response } from 'express'
import { checkupView, runCheckup, runFix, writeCheckupSettings, type CheckupSettings } from '../checkup'

const router = Router()

router.get('/', (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store')
  res.json(checkupView())
})

// POST /api/checkup/run — look again now. Answers once the report is written.
router.post('/run', async (_req: Request, res: Response) => {
  try { await runCheckup('manual'); res.json(checkupView()) }
  catch (err) { res.status(500).json({ error: err instanceof Error ? err.message : String(err) }) }
})

// POST /api/checkup/fix { id } — one fix from the current report, by its id.
router.post('/fix', async (req: Request, res: Response) => {
  const id = (req.body as { id?: unknown } | undefined)?.id
  if (typeof id !== 'string' || !/^f\d{1,9}$/.test(id)) { res.status(400).json({ error: 'id is a fix id from the report' }); return }
  try {
    const r = await runFix(id)
    res.status(r.ok ? 200 : 409).json(r)
  } catch (err) {
    res.status(502).json({ ok: false, detail: err instanceof Error ? err.message : String(err) })
  }
})

// POST /api/checkup/settings { enabled?, time? }
router.post('/settings', (req: Request, res: Response) => {
  res.json({ settings: writeCheckupSettings((req.body ?? {}) as Partial<CheckupSettings>) })
})

export default router
