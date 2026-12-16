// /api/deploy — the deploy door (see deploy.ts for why and what it may do).
//
//   POST /api/deploy   Authorization: Bearer <DEPLOY_TOKEN>   {"sha": "<commit>"}?
//        202 {started, running, expected}   the update is under way; this
//            container will be replaced in a few minutes and the call that
//            started it gets no further word, so the caller watches GET.
//        409 another host task is running   429 too soon / too many bad tokens
//   GET  /api/deploy   (same token)
//        200 {running, builtAt, host}       running = the commit this
//            container was built from; when it equals the commit you merged,
//            the update is done.
//
// Mounted on the main app (tailnet) and on the agents listener that Tailscale
// Funnel publishes (AGENTS_FUNNEL_PORT), which is how GitHub Actions reaches
// it. 404 everywhere while DEPLOY_TOKEN or HOST_UPDATE_SSH is unset.

import { Router, type Request, type Response } from 'express'
import { DeployGate, deployEnabled, expectedSha } from '../deploy'
import { hostEnabled, hostState, startTask } from '../host'
import { buildTime, gitSha } from '../update-history'

const gate = new DeployGate()
const router = Router()

router.use((req: Request, res: Response, next) => {
  res.setHeader('Cache-Control', 'no-store')
  if (!deployEnabled() || !hostEnabled()) {
    res.status(404).json({ error: 'not found' })
    return
  }
  const r = gate.check(req.ip ?? '', req.header('authorization'), req.header('x-deploy-token'), Date.now())
  if (!r.ok) {
    if (r.retryAfterS) res.setHeader('Retry-After', String(r.retryAfterS))
    res.status(r.status).json({ error: r.error })
    return
  }
  next()
})

router.get('/', (_req: Request, res: Response) => {
  const s = hostState()
  res.json({
    running: gitSha() || null,
    builtAt: buildTime(),
    // State only, never the log lines: those stay on the tailnet.
    host: { running: s.running, startedAt: s.startedAt, last: s.last ? { task: s.last.task, ok: s.last.ok, endedAt: s.last.endedAt } : null },
  })
})

router.post('/', (req: Request, res: Response) => {
  const now = Date.now()
  const may = gate.mayStart(now)
  if (!may.ok) {
    if (may.retryAfterS) res.setHeader('Retry-After', String(may.retryAfterS))
    res.status(may.status).json({ error: may.error })
    return
  }
  const expected = expectedSha((req.body as Record<string, unknown> | undefined)?.['sha'])
  const r = startTask('self-update')
  if (!r.ok) {
    res.status(409).json({ error: r.error })
    return
  }
  gate.started(now)
  console.log(`[deploy] self-update started from ${req.ip}${expected ? ` for ${expected.slice(0, 7)}` : ''}`)
  res.status(202).json({ started: true, running: gitSha() || null, expected: expected ?? null })
})

export default router
