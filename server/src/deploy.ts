// The deploy door: one token-checked call that starts "Update the dashboard"
// (the host's self-update verb) from outside the house.
//
// Why it exists. After a merge, CI publishes a new image, and the box should
// run it. Watchtower polls for that, but a poll can't be asked "do it now"
// and says nothing back, so a merge used to end with "go update the server".
// This lets a GitHub Actions job (and, through it, a Claude session in the
// cloud, which reaches GitHub but not the tailnet) start the update and then
// watch the running commit change.
//
// What it can do is deliberately tiny. It starts exactly one thing, the
// self-update verb that Settings → Server already runs (scripts/host/
// touchsphere-host: git pull --ff-only, pull the image CI built for that
// commit or build it, `docker compose up -d app`). It takes no command, no
// image name, no ref and no file from the caller: a leaked token can make the
// dashboard update itself to what is already on main, and nothing else.
//
// The token is its own (DEPLOY_TOKEN), not the agents token: the agents token
// is handed to every computer that reports to the Claude corner, and those
// computers have no business restarting the dashboard. Unset or short, the
// door is shut (404), the same "absent, not broken" rule as HOST_UPDATE_SSH.
//
// This file holds the rules and no Express, so they can be tested alone;
// routes/deploy.ts wires them to HTTP and to host.ts.

import crypto from 'crypto'

/** Shorter than this is a typo or a placeholder, not a secret: the door stays shut. */
export const MIN_TOKEN_LENGTH = 32
/** One start per this long, whatever the caller says: a retry loop must not restart the box in a loop. */
export const COOLDOWN_MS = 2 * 60_000
/** Wrong tokens tolerated per window before every call is refused for the rest of it. */
export const MAX_BAD_TOKENS = 20
export const BAD_TOKEN_WINDOW_MS = 10 * 60_000

// Read lazily, never at module scope: index.ts calls dotenv.config() after its
// imports are evaluated (see the same note in update-history.ts).
export function deployToken(): string {
  return (process.env['DEPLOY_TOKEN'] ?? '').trim()
}

export function deployEnabled(): boolean {
  return deployToken().length >= MIN_TOKEN_LENGTH
}

/** The token from a Bearer header or x-deploy-token, compared in constant time. */
export function deployTokenOk(authorization: string | undefined, header: string | undefined): boolean {
  const want = deployToken()
  if (want.length < MIN_TOKEN_LENGTH) return false
  const given = header ?? (authorization?.startsWith('Bearer ') ? authorization.slice(7).trim() : undefined)
  if (!given) return false
  // Hash both sides so the comparison is constant-time whatever the lengths.
  const a = crypto.createHash('sha256').update(given).digest()
  const b = crypto.createHash('sha256').update(want).digest()
  return crypto.timingSafeEqual(a, b)
}

/** A commit the caller expects, for the record only. Never passed to the host. */
export function expectedSha(v: unknown): string | undefined {
  return typeof v === 'string' && /^[0-9a-f]{7,40}$/i.test(v) ? v.toLowerCase() : undefined
}

export type GateResult =
  | { ok: true }
  | { ok: false; status: 401 | 404 | 429; error: string; retryAfterS?: number }

/**
 * The rules every call goes through, with the clock passed in so a test can
 * move it. Keeps its own memory of bad tokens and the last start.
 */
export class DeployGate {
  private bad: number[] = []
  private lastStart = 0

  check(authorization: string | undefined, header: string | undefined, now: number): GateResult {
    if (!deployEnabled()) return { ok: false, status: 404, error: 'DEPLOY_TOKEN is not set' }
    this.bad = this.bad.filter(t => now - t < BAD_TOKEN_WINDOW_MS)
    if (this.bad.length >= MAX_BAD_TOKENS) {
      const retry = Math.ceil((this.bad[0]! + BAD_TOKEN_WINDOW_MS - now) / 1000)
      return { ok: false, status: 429, error: 'too many wrong tokens; try again later', retryAfterS: retry }
    }
    if (!deployTokenOk(authorization, header)) {
      this.bad.push(now)
      return { ok: false, status: 401, error: 'bad deploy token' }
    }
    return { ok: true }
  }

  /** May an update start now? Call only after check() passed. */
  mayStart(now: number): GateResult {
    if (this.lastStart && now - this.lastStart < COOLDOWN_MS) {
      const retry = Math.ceil((this.lastStart + COOLDOWN_MS - now) / 1000)
      return { ok: false, status: 429, error: `an update was started ${Math.round((now - this.lastStart) / 1000)} s ago`, retryAfterS: retry }
    }
    return { ok: true }
  }

  started(now: number): void {
    this.lastStart = now
  }
}
