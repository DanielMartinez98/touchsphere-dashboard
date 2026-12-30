// GET /api/wrapped?year=2026[&fresh=1] — the year in review (wrapped.ts).
import { Router, Request, Response } from 'express'
import { getWrapped, wrappedYear } from '../wrapped'

const router = Router()

router.get('/', async (req: Request, res: Response) => {
  const asked = Number(req.query['year'])
  const now = new Date().getFullYear()
  const year = Number.isInteger(asked) && asked >= 2020 && asked <= now ? asked : wrappedYear()
  try {
    const w = await getWrapped(year, req.query['fresh'] === '1')
    res.set('Cache-Control', 'no-store').json(w)
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) })
  }
})

export default router
