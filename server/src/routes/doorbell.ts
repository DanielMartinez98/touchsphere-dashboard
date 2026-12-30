// /api/doorbell — rings from Smart Calendar, and the door camera on the kiosk.

import { Router, type Request, type Response } from 'express'
import {
  doorbellView, readDoorbellSettings, writeDoorbellSettings, testRing, bellById, upstream,
  doorbellConfigured, LIVE_MAX_MS, type DoorbellSettings,
} from '../doorbell'

const router = Router()

// GET /api/doorbell → whether it is connected, the doorbells, recent rings, settings.
router.get('/', (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store')
  res.json(doorbellView())
})

// POST /api/doorbell/settings { enabled?, speak?, showCamera?, line?, closeAfterSec? }
router.post('/settings', (req: Request, res: Response) => {
  const b = (req.body ?? {}) as Record<string, unknown>
  const patch: Partial<DoorbellSettings> = {}
  for (const k of ['enabled', 'speak', 'showCamera'] as const) if (typeof b[k] === 'boolean') patch[k] = b[k] as boolean
  if (typeof b['line'] === 'string') patch.line = b['line']
  if (typeof b['closeAfterSec'] === 'number') patch.closeAfterSec = b['closeAfterSec']
  res.json({ settings: writeDoorbellSettings(patch), view: doorbellView() })
})

// POST /api/doorbell/test → a pretend ring of the first doorbell, on every screen.
router.post('/test', (_req: Request, res: Response) => {
  const r = testRing()
  if (!r) { res.status(409).json({ error: doorbellConfigured() ? 'No doorbell has been reported yet.' : 'No doorbell is connected (DOORBELL_URL).' }); return }
  res.json({ ring: r })
})

async function pipe(req: Request, res: Response, url: string, maxMs: number) {
  const ctrl = new AbortController()
  req.on('close', () => ctrl.abort())
  const timer = setTimeout(() => ctrl.abort(), maxMs)
  try {
    const r = await fetch(url, { signal: ctrl.signal })
    if (!r.ok || !r.body) { res.status(r.status === 404 ? 404 : 502).end(); return }
    res.set({ 'Content-Type': r.headers.get('content-type') ?? 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' })
    const reader = r.body.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!res.write(Buffer.from(value))) await new Promise(ok => res.once('drain', ok))
    }
  } catch {
    if (!res.headersSent) res.status(502)
  } finally {
    clearTimeout(timer)
    res.end()
  }
}

// GET /api/doorbell/:id/live → the door camera as MJPEG (an <img> plays it).
router.get('/:id/live', async (req: Request, res: Response) => {
  const b = bellById(String(req.params['id']))
  if (!b?.live) { res.status(404).end(); return }
  await pipe(req, res, upstream(`/api/home/mjpeg/${encodeURIComponent(b.live)}`), LIVE_MAX_MS)
})

// GET /api/doorbell/:id/snapshot → the picture the doorbell took when it rang.
router.get('/:id/snapshot', async (req: Request, res: Response) => {
  const b = bellById(String(req.params['id']))
  const cam = b?.snapshot ?? b?.live
  if (!cam) { res.status(404).end(); return }
  await pipe(req, res, upstream(`/api/home/camera/${encodeURIComponent(cam)}`), 15_000)
})

// POST /api/doorbell/:id/open { which: 'gate' | 'door' } → the doorbell's own unlock button.
router.post('/:id/open', async (req: Request, res: Response) => {
  const b = bellById(String(req.params['id']))
  const which = (req.body as { which?: unknown } | undefined)?.which
  const entity = which === 'gate' ? b?.unlockGate : which === 'door' ? b?.unlockDoor : null
  if (!entity) { res.status(404).json({ error: 'This doorbell has no such button.' }); return }
  try {
    const r = await fetch(upstream('/api/home/action'), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ entity, action: 'press' }),
      signal: AbortSignal.timeout(10_000),
    })
    if (!r.ok) { res.status(502).json({ error: `Smart Calendar answered ${r.status}` }); return }
    console.log(`[doorbell] ${b!.name}: ${which} opened from the dashboard`)
    res.json({ ok: true })
  } catch (err) {
    res.status(502).json({ error: (err as Error).message })
  }
})

export { readDoorbellSettings }
export default router
