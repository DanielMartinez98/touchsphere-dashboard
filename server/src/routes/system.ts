import { Router, Request, Response } from 'express'
import { elevenLabsKeyState } from '../config/keys'
import { sttProviders, sttSummary, whisperUrl } from './stt'
import { ttsChainSummary } from './tts'
import { aiBoxView, aiBoxesEnabled, boxUrl } from '../ai-box'
import { ollamaUrlFor, resolveAll, serviceUrl } from '../ai-devices'
import { SEARCH_PROVIDERS, SEARCH_LOCAL_FIRST, BROWSER_READER } from '../research'
import { buildTime, gitSha, updateHistory } from '../update-history'

const router = Router()

// ── Version / update check ──────────────────────────────────────────────────
// Watchtower replaces the image out from under the device, and the kiosk has no
// shell, so "what am I running and is it current?" can only be answered by the
// app itself. Identity is stamped into the image at build time (see Dockerfile)
// and compared here against the repo's HEAD on GitHub.

// Read lazily, never at module scope: index.ts calls dotenv.config() *after*
// its imports have been evaluated, so anything captured at import time misses
// everything in server/.env. Harmless under Docker (env_file puts it all in the
// real process env) and silently wrong under `npm run dev`.
const githubRepo   = () => process.env['GITHUB_REPO']   ?? 'DanielMartinez98/touchsphere-dashboard'
const githubBranch = () => process.env['GITHUB_BRANCH'] ?? 'main'
// Optional. Unauthenticated GitHub API calls are limited to 60/hour per IP,
// which the 5-minute cache below keeps us far beneath — a token is only worth
// setting if this server shares an outbound IP with other API consumers.
const githubToken  = () => process.env['GITHUB_TOKEN'] ?? ''
// Only ever changed by the test script, which stands a fake GitHub up locally.
const githubApi    = () => (process.env['GITHUB_API'] ?? 'https://api.github.com').replace(/\/+$/, '')

// gitSha() and buildTime() (what this image is) live in update-history.ts,
// which also records when it started running here.

interface GitHubCommit { sha: string; date: string | null; message: string }

// The update check is behind a button, but a kiosk left on the Debug tab and a
// user tapping it repeatedly would both burn the hourly GitHub budget for no
// new information — commits don't land that fast.
const REMOTE_TTL_MS = 5 * 60 * 1000
// A tap on "Check" asks GitHub again rather than repeating what it said up to
// five minutes ago — which, in the minutes after a merge, was "up to date" and
// read as the dashboard not seeing the merge at all. Still never more often
// than this, so a finger on the button cannot spend the hour's budget.
const FRESH_MIN_MS = 15_000
let remoteCache: { at: number; commit: GitHubCommit } | null = null

function githubHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    accept: 'application/vnd.github+json',
    'user-agent': 'touchsphere-dashboard',
  }
  if (githubToken()) headers['authorization'] = `Bearer ${githubToken()}`
  return headers
}

async function fetchLatestCommit(fresh = false): Promise<GitHubCommit> {
  const ttl = fresh ? FRESH_MIN_MS : REMOTE_TTL_MS
  if (remoteCache && Date.now() - remoteCache.at < ttl) return remoteCache.commit
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 10_000)
  try {
    const url = `${githubApi()}/repos/${githubRepo()}/commits/${encodeURIComponent(githubBranch())}`
    const res = await fetch(url, { headers: githubHeaders(), signal: ctrl.signal })
    if (!res.ok) {
      const detail = await res.text().catch(() => '')
      throw new Error(`GitHub ${res.status}${res.status === 403 ? ' (rate limited)' : ''}: ${detail.slice(0, 160)}`)
    }
    const json = await res.json() as {
      sha?: string
      commit?: { message?: string; committer?: { date?: string } }
    }
    const commit: GitHubCommit = {
      sha:     json.sha ?? '',
      date:    json.commit?.committer?.date ?? null,
      // Commit bodies are irrelevant on a 7" screen; the subject line is not.
      message: (json.commit?.message ?? '').split('\n')[0]!.slice(0, 120),
    }
    remoteCache = { at: Date.now(), commit }
    return commit
  } finally {
    clearTimeout(timer)
  }
}

// How far behind, when both ends are real commits GitHub knows about. Best
// effort: a locally-built image can be running a commit that was never pushed,
// and GitHub answers 404 for it — that's a "behind, count unknown", not an error.
// Cached per pair: the answer for two fixed commits never changes, and the
// Debug and Server tabs both ask.
const behindCache = new Map<string, number>()
async function fetchBehindBy(base: string, head: string): Promise<number | null> {
  const key = `${base}...${head}`
  const hit = behindCache.get(key)
  if (hit !== undefined) return hit
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 10_000)
  try {
    const url = `${githubApi()}/repos/${githubRepo()}/compare/${base}...${head}`
    const res = await fetch(url, { headers: githubHeaders(), signal: ctrl.signal })
    if (!res.ok) return null
    const json = await res.json() as { ahead_by?: number }
    // base=running, head=branch tip → ahead_by counts commits the tip has that
    // the running build doesn't. That is what "behind" means from here.
    if (typeof json.ahead_by !== 'number') return null
    if (behindCache.size > 50) behindCache.clear()
    behindCache.set(key, json.ahead_by)
    return json.ahead_by
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

// Whether CI has published the image for a commit yet. A merge is on GitHub
// the moment it lands, but the image Watchtower installs is about ten minutes
// of building behind it, and until it exists there is nothing any update can
// pull — "behind" alone, in those minutes, reads as the dashboard failing to
// find the merge. The publish workflow's run for that exact commit answers it:
// still building, published (so Watchtower's next look installs it), failed
// (so nothing will until the next push), or never run.
type ImageState = 'published' | 'building' | 'failed' | 'none' | 'unknown'
interface ImageBuild {
  state:      ImageState
  startedAt:  string | null
  finishedAt: string | null
  conclusion: string | null   // GitHub's word for a finished run: success, failure, cancelled, timed_out…
  url:        string | null
}
const PUBLISH_WORKFLOW = 'docker-publish.yml'
// A published image is final. Anything else can still change — a build in
// progress finishes, and a failed one can be re-run — so it is asked about
// again after this, or after FRESH_MIN_MS when someone taps Check.
const BUILDING_TTL_MS  = 30_000
const buildCache = new Map<string, { at: number; build: ImageBuild }>()

async function fetchImageBuild(sha: string, fresh = false): Promise<ImageBuild> {
  const hit = buildCache.get(sha)
  const ttl = fresh ? FRESH_MIN_MS : hit?.build.state === 'building' ? BUILDING_TTL_MS : REMOTE_TTL_MS
  if (hit && (hit.build.state === 'published' || Date.now() - hit.at < ttl)) return hit.build
  const empty: ImageBuild = { state: 'unknown', startedAt: null, finishedAt: null, conclusion: null, url: null }
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 10_000)
  let build = empty
  try {
    const url = `${githubApi()}/repos/${githubRepo()}/actions/workflows/${PUBLISH_WORKFLOW}/runs?head_sha=${encodeURIComponent(sha)}&per_page=5`
    const res = await fetch(url, { headers: githubHeaders(), signal: ctrl.signal })
    if (res.ok) {
      const json = await res.json() as { workflow_runs?: {
        status?: string; conclusion?: string | null; run_started_at?: string; updated_at?: string; html_url?: string
      }[] }
      // Newest first, so a re-run after a failure is the one that counts.
      const run = json.workflow_runs?.[0]
      if (!run) build = { ...empty, state: 'none' }
      else {
        const finished = run.status === 'completed'
        build = {
          state:      !finished ? 'building' : run.conclusion === 'success' ? 'published' : 'failed',
          startedAt:  run.run_started_at ?? null,
          finishedAt: finished ? (run.updated_at ?? null) : null,
          conclusion: finished ? (run.conclusion ?? null) : null,
          url:        run.html_url ?? null,
        }
      }
    }
  } catch {
    // unknown: the line is left off rather than guessed at
  } finally {
    clearTimeout(timer)
  }
  if (buildCache.size > 20) buildCache.clear()
  buildCache.set(sha, { at: Date.now(), build })
  return build
}

// GET /api/system/version — what this container is, no network required.
router.get('/version', (_req: Request, res: Response) => {
  const sha = gitSha()
  res.json({
    sha:      sha || null,
    shortSha: sha ? sha.slice(0, 7) : null,
    builtAt:  buildTime(),
    repo:     githubRepo(),
    branch:   githubBranch(),
  })
})

// GET /api/system/version/history — when this server last changed build, and
// what became of the last "Update the dashboard". No network; see
// update-history.ts.
router.get('/version/history', (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store')
  res.json(updateHistory())
})

// GET /api/system/version/check — compare against the repo's HEAD.
//
// Two ways to be sure, in order of confidence:
//   1. gitSha() is stamped in  → compare commits directly (exact, gives a count)
//   2. only buildTime() exists → a build predating the newest commit is behind
// Neither available (dev server) → 'unknown', reported honestly rather than
// guessed at.
router.get('/version/check', async (req: Request, res: Response) => {
  const sha   = gitSha()
  const built = buildTime()
  const fresh = req.query['fresh'] === '1'
  try {
    const latest = await fetchLatestCommit(fresh)

    let status: 'up-to-date' | 'behind' | 'unknown' = 'unknown'
    let behindBy: number | null = null
    let basis: 'sha' | 'build-time' | 'none' = 'none'

    if (sha && latest.sha) {
      basis  = 'sha'
      status = sha === latest.sha ? 'up-to-date' : 'behind'
      if (status === 'behind') behindBy = await fetchBehindBy(sha, latest.sha)
    } else if (built && latest.date) {
      basis  = 'build-time'
      const builtMs     = Date.parse(built)
      const committedMs = Date.parse(latest.date)
      status = Number.isFinite(builtMs) && Number.isFinite(committedMs)
        ? (builtMs >= committedMs ? 'up-to-date' : 'behind')
        : 'unknown'
    }

    // Only worth asking when there is something newer to install.
    const image = status === 'behind' && latest.sha ? await fetchImageBuild(latest.sha, fresh) : null

    console.log(`[system] version check: ${status} (basis=${basis}${behindBy !== null ? `, behind ${behindBy}` : ''}${image ? `, image ${image.state}` : ''})`)
    res.json({
      status,
      basis,
      behindBy,
      image,
      current: { sha: sha || null, shortSha: sha ? sha.slice(0, 7) : null, builtAt: built },
      latest:  { ...latest, shortSha: latest.sha.slice(0, 7) },
      repo:    githubRepo(),
      branch:  githubBranch(),
    })
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    console.warn('[system] version check failed:', detail)
    res.status(502).json({ error: 'update check failed', detail })
  }
})

// GET /api/system/check/elevenlabs — is the key actually accepted?
//
// The shape check in config/keys.ts only catches a key pasted from the wrong
// place. Revoked keys, deleted accounts and exhausted quota all look perfectly
// well-formed and fail identically at request time — and because TTS silently
// falls through to espeak while STT has no fallback at all, the first symptom
// is "she stopped hearing me" with nothing anywhere saying why. So this asks
// ElevenLabs directly. /v1/user is the cheapest authenticated endpoint they
// expose: no synthesis, no quota consumed, no audio required.
router.get('/check/elevenlabs', async (_req: Request, res: Response) => {
  const key = (process.env['ELEVENLABS_API_KEY'] ?? '').trim()
  if (!key) {
    return res.status(502).json({
      error: whisperUrl()
        ? 'ELEVENLABS_API_KEY not set — cloud voice is off; speech runs on the local Whisper and Kokoro'
        : 'ELEVENLABS_API_KEY not set — voice input is disabled',
    })
  }
  if (elevenLabsKeyState() === 'malformed') {
    return res.status(502).json({ error: `malformed key (starts with "${key.slice(0, 3)}…", expected "sk_")` })
  }
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 10_000)
  try {
    const upstream = await fetch(`${(process.env['ELEVENLABS_API_URL'] ?? 'https://api.elevenlabs.io').replace(/\/+$/, '')}/v1/user`, {
      headers: { 'xi-api-key': key },
      signal: ctrl.signal,
    })
    if (!upstream.ok) {
      const body = await upstream.text().catch(() => '')
      // ElevenLabs nests the useful bit; surface it rather than a bare status.
      let reason = `HTTP ${upstream.status}`
      let status: string | undefined
      let msg: string | undefined
      try {
        const j = JSON.parse(body) as { detail?: { message?: string; status?: string } | string }
        msg = typeof j.detail === 'string' ? j.detail : j.detail?.message
        status = typeof j.detail === 'string' ? undefined : j.detail?.status
        if (msg) reason += ` — ${msg}`
      } catch { /* non-JSON body */ }
      // A restricted key (ElevenLabs lets each key be limited to chosen
      // permissions) that was not given "User: Read" is refused here with
      // missing_permissions, while a wrong or revoked key is refused as
      // invalid. The first is an authentic key that may well speak and hear
      // fine, so it is a pass with a note, not a red row: reading the quota
      // is the only thing it cannot do.
      if (upstream.status === 401 && (status === 'missing_permissions' || /missing the permission/i.test(msg ?? ''))) {
        return res.json({
          ok: true,
          restricted: true,
          tier: null,
          charactersUsed: null,
          characterLimit: null,
          quotaExhausted: false,
          detail: 'key accepted (restricted key without User: Read, so the quota cannot be shown)',
        })
      }
      console.warn(`[system] elevenlabs check failed: ${reason}`)
      return res.status(502).json({ error: reason })
    }
    const json = await upstream.json() as {
      subscription?: { tier?: string; character_count?: number; character_limit?: number }
    }
    const sub = json.subscription
    const used = sub?.character_count
    const cap  = sub?.character_limit
    // Quota is reported, not judged: a key at 100% is authentic but will still
    // fail every synthesis, and that distinction matters when reading this.
    res.json({
      ok: true,
      tier: sub?.tier ?? null,
      charactersUsed: used ?? null,
      characterLimit: cap ?? null,
      quotaExhausted: typeof used === 'number' && typeof cap === 'number' && used >= cap,
    })
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    console.warn('[system] elevenlabs check error:', detail)
    res.status(502).json({ error: `unreachable — ${detail}` })
  } finally {
    clearTimeout(timer)
  }
})

// All active SSE clients waiting for server events.
/**
 * Every open dashboard, with what kind of screen it is. `kiosk` is the wall
 * (or any full dashboard); `companion` is a phone acting as its remote. The
 * role rides on the connection URL (see client useServerEvents) so a frame
 * meant for the wall — "play this", "pause" — never reaches the phone that
 * asked for it.
 */
export type ClientRole = 'kiosk' | 'companion'
const sseClients = new Map<Response, ClientRole>()

/** How many kiosks are listening — the phone shows "no kiosk online" from this. */
export function kioskCount(): number {
  let n = 0
  for (const role of sseClients.values()) if (role === 'kiosk') n++
  return n
}

// GET /api/system/events?role=  — SSE stream for real-time server → client signals.
router.get('/events', (req: Request, res: Response) => {
  const role: ClientRole = req.query['role'] === 'companion' ? 'companion' : 'kiosk'
  res.setHeader('Content-Type', 'text/event-stream')
  res.setHeader('Cache-Control', 'no-cache')
  res.setHeader('Connection', 'keep-alive')
  res.flushHeaders()
  // Which build this is, on every (re)connection: a page that was loaded from
  // an older build reloads itself when it hears a different one (useBuildReload).
  res.write(`event: hello\ndata: ${JSON.stringify({ sha: gitSha() || null })}\n\n`)

  // Heartbeat every 25 s to keep the connection alive through proxies.
  const heartbeat = setInterval(() => res.write(': ping\n\n'), 25_000)

  sseClients.set(res, role)

  req.on('close', () => {
    clearInterval(heartbeat)
    sseClients.delete(res)
  })
})

/**
 * Push a named event to every connected dashboard. Used for anything the server
 * finishes on its own schedule and the client can't know to ask about — the
 * restart signal below, and guide generation progress (see guide-generator.ts).
 * Silently drops clients whose socket has already gone away.
 */
export function broadcast(event: string, data: unknown = {}, only?: ClientRole): void {
  if (sseClients.size === 0) return
  const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
  for (const [client, role] of sseClients) {
    if (only && role !== only) continue
    try { client.write(frame) } catch { sseClients.delete(client) }
  }
}

// GET /api/system/debug — runtime + config summary for the in-app Debug panel.
// Secrets are reported as booleans only; never echo key material.
router.get('/debug', (_req: Request, res: Response) => {
  const env = process.env

  // Config problems a presence check can't see. A green "set" chip next to a
  // key the upstream rejects is worse than no chip at all — it actively steers
  // debugging away from the actual fault.
  const warnings: string[] = []
  if (elevenLabsKeyState() === 'malformed') {
    warnings.push(whisperUrl()
      ? 'ELEVENLABS_API_KEY is set but malformed — ElevenLabs keys start with "sk_". It is skipped: voice input stays on the local Whisper and TTS on the local voices.'
      : 'ELEVENLABS_API_KEY is set but malformed — ElevenLabs keys start with "sk_". Voice input (STT) will fail on every utterance; TTS falls back to espeak-ng.')
  }
  if (sttProviders().length === 0) {
    warnings.push('No speech-to-text provider is configured — pick a voice-in machine under Settings → AI devices, set WHISPER_URL (local Whisper, the `whisper` compose service), or set ELEVENLABS_API_KEY. Voice input is disabled until then.')
  }

  res.json({
    warnings,
    uptimeSec: Math.floor(process.uptime()),
    node:      process.version,
    platform:  `${process.platform}/${process.arch}`,
    nodeEnv:   env['NODE_ENV'] ?? 'development',
    cacheDir:  env['CACHE_DIR'] ?? '(default)',
    config: {
      OPENWEATHER_API_KEY: !!env['OPENWEATHER_API_KEY'],
      CALENDAR_ICAL_URL:   !!env['CALENDAR_ICAL_URL'],
      // Deliberately validity, not presence — a malformed key is not "set" in
      // any sense the reader of this panel cares about.
      ELEVENLABS_API_KEY:  elevenLabsKeyState() === 'ok',
      NOTION_API_KEY:      !!env['NOTION_API_KEY'],
      NOTION_DATABASE_ID:  !!env['NOTION_DATABASE_ID'],
      OLLAMA_API_KEY:      !!env['OLLAMA_API_KEY'],
      DEFAULT_LAT_LON:     !!(env['DEFAULT_LAT'] && env['DEFAULT_LON']),
      // Cover art. TMDB drives movies/shows; IGDB (which needs BOTH the Twitch
      // client id and secret) drives games. A missing IGDB secret is invisible
      // otherwise: films still get posters, games silently get none.
      TMDB_API_KEY:        !!env['TMDB_API_KEY'],
      IGDB_CREDENTIALS:    !!(env['IGDB_CLIENT_ID'] && env['IGDB_CLIENT_SECRET']),
      // The local AI services. Each is "set" when a URL points at it; whether
      // it answers is what the connection checks below are for.
      // "Set" from a machine picked under Settings → AI devices or from the env var.
      WHISPER_URL:         !!serviceUrl('stt'),
      KOKORO_URL:          !!serviceUrl('tts'),
      RVC_URL:             !!serviceUrl('rvc'),
      COMFYUI_URL:         !!serviceUrl('image'),
      SEARXNG_URL:         !!env['SEARXNG_URL'],
    },
    ollama: {
      url:   ollamaUrlFor('chat'),
      model: env['OLLAMA_MODEL'] ?? 'gemma3 (default)',
    },
    // Which engines answer, in the order they are tried, with the local ones
    // marked. This is the panel's answer to "is anything still going to the
    // cloud?" — a booleans table can't say which of two configured providers
    // actually comes first.
    chains: {
      stt:    sttSummary(),
      tts:    ttsChainSummary(),
      search: SEARCH_PROVIDERS.map(p => p === 'ollama' ? 'ollama hosted (cloud)' : p === 'searxng' ? 'searxng (local)' : p).join(' → ')
        + (SEARCH_LOCAL_FIRST ? ' (local first)' : '')
        + (BROWSER_READER ? '; pages it cannot fetch: crawl4ai (local)' : ''),
      chat:   `${env['OLLAMA_MODEL'] ?? 'gemma3 (default)'} at ${ollamaUrlFor('chat')}`
        + (env['OLLAMA_FALLBACK_URL'] ? ` → ${env['OLLAMA_FALLBACK_MODEL'] ?? env['OLLAMA_MODEL'] ?? ''} at ${boxUrl(env['OLLAMA_FALLBACK_URL'])}` : ''),
    },
    // Where each box-bound service is going right now (Settings → AI box).
    aiBox: aiBoxesEnabled() ? aiBoxView() : null,
    // Which machine each AI service is on and how that was decided: a device
    // picked under Settings → AI devices, else the env var (through the AI box).
    devices: resolveAll().map(r => ({ id: r.id, label: r.label, url: r.url, source: r.source, device: r.device?.name ?? null, box: r.box ?? null })),
  })
})

// POST /api/system/client-log — a line from a browser's console, into this log.
//
// The kiosk is an Electron window on a Pi with no keyboard, and its console
// was unreachable: a spoken reply that stopped half-way left no trace anywhere
// but the screen. The voice loop now reports its milestones here (reply
// received, first audio, a clip that failed, the turn ending and why), so
// `docker logs` tells the whole story of a turn from both ends.
const CLIENT_LOG_MAX = 400
router.post('/client-log', (req: Request, res: Response) => {
  const body = req.body as { role?: unknown; level?: unknown; message?: unknown }
  const role = typeof body.role === 'string' ? body.role.slice(0, 16) : 'client'
  const level = body.level === 'warn' || body.level === 'error' ? body.level : 'info'
  const message = typeof body.message === 'string' ? body.message.replace(/\s+/g, ' ').slice(0, CLIENT_LOG_MAX) : ''
  if (!message) { res.status(400).json({ error: 'message is required' }); return }
  const line = `[client:${role}] ${message}`
  if (level === 'error') console.error(line)
  else if (level === 'warn') console.warn(line)
  else console.log(line)
  res.json({ ok: true })
})

// POST /api/system/restart  — broadcast reload event to all connected clients.
// The server itself keeps running; each browser tab reloads itself.
router.post('/restart', (_req: Request, res: Response) => {
  res.json({ ok: true })
  setTimeout(() => {
    console.log('[system] restart requested via API — broadcasting reload to clients')
    broadcast('reload')
  }, 100)
})

export default router
