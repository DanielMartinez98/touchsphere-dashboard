import express from 'express'
import cors from 'cors'
import helmet from 'helmet'
import rateLimit from 'express-rate-limit'
import dotenv from 'dotenv'
import path from 'path'
import fs from 'fs'
import weatherRouter from './routes/weather'
import calendarRouter from './routes/calendar'
import airQualityRouter from './routes/airquality'
import tilesRouter from './routes/tiles'
import geoipRouter from './routes/geoip'
import systemRouter from './routes/system'
import { recordBoot } from './update-history'
import stateRouter from './routes/state'
import deviceRouter from './routes/device'
import audioRouter from './routes/audio'
import ttsRouter, { ttsChainSummary } from './routes/tts'
import sttRouter, { sttSummary, whisperUrl } from './routes/stt'
import chatRouter from './routes/chat'
import aiModelsRouter from './routes/ai-models'
import promptsRouter from './routes/prompts'
import browseRouter from './routes/browse'
import notionRouter from './routes/notion'
import mailRouter from './routes/mail'
import timersRouter from './routes/timers'
import memoryRouter from './routes/memory'
import artworkRouter from './routes/artwork'
import guidesRouter from './routes/guides'
import imageRouter from './routes/image'
import plexRouter from './routes/plex'
import hostRouter from './routes/host'
import deployRouter from './routes/deploy'
import presenceRouter from './routes/presence'
import nudgesRouter from './routes/nudges'
import wrappedRouter from './routes/wrapped'
import { startNudges } from './nudges'
import { startDailyPicture } from './daily-picture'
import dailyPictureRouter from './routes/daily-picture'
import doorbellRouter from './routes/doorbell'
import { startDoorbell } from './doorbell'
import checkupRouter from './routes/checkup'
import { startCheckup } from './checkup'
import agentsRouter, { agentsPublicRouter } from './routes/agents'
import aiBoxRouter from './routes/ai-box'
import aiDevicesRouter from './routes/ai-devices'
import { describeService, ollamaUrlFor } from './ai-devices'
import appStoreRouter from './routes/app-store'
import { elevenLabsKeyState } from './config/keys'
import { sweepInterrupted } from './guides'
import { startPlexWatch } from './plex-watch'
import { startCouchPoll } from './couch'
import { startAiBoxProbe } from './ai-box'
import { startAppStoreSync } from './app-store'
import { startAgentsSweep, flushAgents } from './agents'
import { startAdsSync } from './ads'
import { startRetentionSync } from './retention'
import { startAppleAdsSync } from './apple-ads'
import { startMetaAdsSync } from './meta-ads'
import { SEARCH_PROVIDERS } from './research'

dotenv.config()

// ── Startup diagnostics ───────────────────────────────────────────────────────
// ElevenLabs keys are `sk_…`. Presence alone is not a useful check: a
// wrong-format key still reads as "set", and the failure it causes is silent in
// both directions — TTS quietly degrades to the next voice in its chain, while
// STT on a box with no local Whisper (which then has no fallback at all) 502s
// on every utterance. The dashboard looks perfectly alive and just stops
// responding to speech, so the format is worth asserting here rather than
// leaving it to be discovered from ElevenLabs' 400.
const ELEVEN_KEY = process.env['ELEVENLABS_API_KEY'] ?? ''
const ELEVEN_KEY_MALFORMED = elevenLabsKeyState() === 'malformed'

console.log('[startup] ============================================')
console.log('[startup] TouchSphere server starting')
console.log('[startup] NODE_ENV              :', process.env['NODE_ENV'] ?? 'not set')
console.log('[startup] PORT                  :', process.env['PORT'] ?? '3001 (default)')
console.log('[startup] CACHE_DIR             :', process.env['CACHE_DIR'] ?? '/tmp/touchsphere-cache (default)')
console.log('[startup] LOG_LEVEL             :', process.env['LOG_LEVEL'] ?? 'info (default)')
console.log('[startup] OPENWEATHER_API_KEY   :', process.env['OPENWEATHER_API_KEY'] ? '✓ set' : '✗ MISSING')
console.log('[startup] CALENDAR_ICAL_URL     :', process.env['CALENDAR_ICAL_URL']   ? '✓ set' : '— not set (calendar disabled)')
console.log('[startup] ELEVENLABS_API_KEY    :',
  !ELEVEN_KEY            ? '— not set (no cloud voice; the local providers below carry speech)'
  : ELEVEN_KEY_MALFORMED ? `✗ MALFORMED (starts with "${ELEVEN_KEY.slice(0, 3)}…", expected "sk_")`
  : '✓ set')
// The two halves of the voice loop, as provider chains, with which links are
// local spelled out. "Every AI tool runs on this box" is a claim these two
// lines and the web-search line below either back or refute.
console.log('[startup] speech-to-text        :', sttSummary())
console.log('[startup] text-to-speech        :', ttsChainSummary())
// Each AI service, where it is and why: a machine picked under Settings →
// Devices, else the env var (through the AI box when it names one).
console.log('[startup] language model        :', describeService('chat'))
console.log('[startup] pictures (ComfyUI)    :', describeService('image'))
console.log('[startup] voice out (Kokoro)    :', describeService('tts'))
console.log('[startup] voice in (Whisper)    :', describeService('stt'))
console.log("[startup] Miku's voice (RVC)    :", describeService('rvc'))
console.log('[startup] OLLAMA_MODEL          :', process.env['OLLAMA_MODEL']         ?? 'gemma3 (default)')
console.log('[startup] OLLAMA_NUM_CTX        :', process.env['OLLAMA_NUM_CTX'] ?? '32768 (default)')
console.log('[startup] chat fallback         :', process.env['OLLAMA_FALLBACK_URL']
  ? `${process.env['OLLAMA_FALLBACK_MODEL'] ?? process.env['OLLAMA_MODEL']} at ${process.env['OLLAMA_FALLBACK_URL']}`
  : '— none (a cloud quota error is a failed reply)')
console.log('[startup] guide model           :', `${process.env['OLLAMA_GUIDE_MODEL'] || process.env['OLLAMA_MODEL'] || 'gemma3'} at ${ollamaUrlFor('guide')}`)
console.log('[startup] picture-side models   :', `${process.env['OLLAMA_IMAGE_MODEL'] || process.env['OLLAMA_MODEL'] || 'gemma3'} (improver, planner)` +
  ` / ${process.env['OLLAMA_VISION_MODEL'] || process.env['OLLAMA_IMAGE_MODEL'] || process.env['OLLAMA_MODEL'] || 'gemma3'} (vision)` +
  ` at ${ollamaUrlFor('image')}` +
  (ollamaUrlFor('image') !== ollamaUrlFor('chat') ? '' : ' (same as chat — set OLLAMA_IMAGE_URL to move them)'))
console.log('[startup] llama-server          :', process.env['LLAMA_URL']
  ? `${process.env['LLAMA_MODEL'] || 'qwen4'} at ${process.env['LLAMA_URL']} for ${process.env['LLAMA_JOBS'] || 'vision, guide, writeup'} (Ollama is the fallback)`
  : '— not set (every language-model job goes to Ollama)')
console.log('[startup] AI_BOXES              :', process.env['AI_BOXES'] ? `${process.env['AI_BOXES']} (Settings → AI box picks one)` : '— not set (AI URLs are used exactly as given)')
console.log('[startup] OLLAMA_API_KEY        :', process.env['OLLAMA_API_KEY']       ? '✓ set' : '— not set (no auth header)')
console.log('[startup] YOUTUBE_API_KEY       :', process.env['YOUTUBE_API_KEY']      ? '✓ set' : '— not set (video search falls back to scraping)')
console.log('[startup] NOTION_API_KEY        :', process.env['NOTION_API_KEY']       ? '✓ set' : '— not set (Notion widget disabled)')
console.log('[startup] NOTION_DATABASE_ID    :', process.env['NOTION_DATABASE_ID']   ? '✓ set (first choice for new tasks)' : '— not set (task databases are discovered)')
console.log('[startup] DEFAULT_LAT/LON       :',
  (process.env['DEFAULT_LAT'] && process.env['DEFAULT_LON'])
    ? `${process.env['DEFAULT_LAT']}, ${process.env['DEFAULT_LON']}`
    : '— not set (will use ip-api.com)')
// Which provider game-guide research will use. DuckDuckGo needs no key but
// returns no snippets, so a guide built on it leans entirely on page reads.
console.log('[startup] web search            :', SEARCH_PROVIDERS.join(' → ') +
  (SEARCH_PROVIDERS.includes('searxng') ? '' : '  (no SEARXNG_URL — set one for a keyless, unlimited fallback)'))
console.log('[startup] ============================================')

// A render that threw between writing its PNG and filing it leaves a picture
// nothing points at. Adopt those back rather than leaking them on the volume.
void (async () => {
  try {
    const { adoptOrphanImages, dropOrphanPrompts } = await import('./image')
    adoptOrphanImages()
    const { loadBoards } = await import('./image-compare')
    loadBoards()
    void dropOrphanPrompts().catch(() => undefined)
  } catch (err) {
    console.warn('[startup] could not check for orphaned pictures:', err instanceof Error ? err.message : err)
  }
})()

// Guide generation lives in memory and is fire-and-forget, so a restart in the
// middle of one leaves a guide stuck on "generating" — a spinner with nothing
// behind it. Fail those now so the view can offer Retry.
sweepInterrupted()
// The Watch/Play list follows Plex: playing adds and starts a row, finishing
// ticks it. No-op without a Plex URL.
startPlexWatch()
startCouchPoll()
// Which GPU box the local AI goes to (Settings → AI box). No-op without AI_BOXES.
startAiBoxProbe()
// App Store Connect, hourly: a no-op until a key is saved in Settings → App Store.
startAppStoreSync()
startAdsSync()
startRetentionSync()
startAppleAdsSync()
startMetaAdsSync()
// Claude Code sessions reported by hooks: mark quiet ones, expire ended ones.
startAgentsSweep()
startNudges()
// Picture of the day: one render overnight while the GPU is idle (see daily-picture.ts).
startDailyPicture()
startDoorbell()
// The morning server check-up: disks, stuck downloads, imports, missing, AI PCs.
startCheckup()
// Keep the last few seconds of agent state across a restart.
for (const sig of ['SIGTERM', 'SIGINT'] as const) process.once(sig, () => { flushAgents(); process.exit(0) })

// Fail fast if the required API key is missing
if (!process.env['OPENWEATHER_API_KEY']) {
  console.error('[startup] FATAL: OPENWEATHER_API_KEY is not set. Exiting.')
  process.exit(1)
}

// Loud but not fatal: the dashboard is perfectly usable without voice, so a bad
// key shouldn't stop the widgets from coming up — it just has to be impossible
// to miss in the boot log.
if (ELEVEN_KEY_MALFORMED) {
  console.error('[startup] WARNING: ELEVENLABS_API_KEY does not look like an ElevenLabs key.')
  console.error('[startup]          Keys begin with "sk_" — elevenlabs.io → Profile → API Keys.')
  if (whisperUrl()) {
    console.error('[startup]          Until it is fixed ElevenLabs is skipped: voice input stays on the')
    console.error('[startup]          local Whisper and /api/tts on the local voices, so nothing stops.')
  } else {
    console.error('[startup]          Until it is fixed: /api/stt fails on every utterance (voice')
    console.error('[startup]          input will not work at all) and /api/tts falls back to espeak-ng.')
  }
}

const app = express()
// Exactly one proxy sits in front of this process — Caddy in the compose file
// (`reverse_proxy app:3001`), or `tailscale serve` on a box that exposes port
// 3001 directly — and either sets X-Forwarded-For. With `trust proxy` off,
// express-rate-limit keys every request on the proxy's own address and logs a
// ValidationError on each; `1` trusts that single hop and no further, so a
// client-supplied X-Forwarded-For still can't spoof its way past the limiter.
app.set('trust proxy', 1)
const PORT = process.env['PORT'] ?? 3001
const isProd = process.env['NODE_ENV'] === 'production'

// Security headers (CSP disabled — Vite inlines scripts during dev and the SPA
// uses dynamic imports that a strict default-src would block)
//
// referrerPolicy is overridden because Helmet defaults to `no-referrer`, and
// since late 2025 the YouTube embed player REQUIRES a Referer header to
// identify its host — without one it refuses to play and shows "Video player
// configuration error (153)". `strict-origin-when-cross-origin` is the browser
// default and what YouTube expects: it sends only the origin cross-site (so no
// path or query leaks outward) while still identifying us.
app.use(helmet({
  contentSecurityPolicy: false,
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
}))

// LAN kiosks live on a different origin (the Pi) and POST audio here, so allow it.
// Tighten by setting AUDIO_ALLOWED_ORIGIN=http://192.168.1.42 if you want to lock down.
const allowed = process.env['AUDIO_ALLOWED_ORIGIN']
// exposedHeaders: without it the browser hides X-TTS-Provider (and its STT
// twin) from JS on a cross-origin kiosk, and the Debug tab silently loses the
// one field that says which engine actually spoke or listened.
app.use(cors({ origin: allowed ?? '*', exposedHeaders: ['X-TTS-Provider', 'X-STT-Provider'] }))
app.use(express.json())

// Request logger — logs method, path, status code, and response time
app.use((req, res, next) => {
  const start = Date.now()
  const ip = req.headers['x-forwarded-for'] ?? req.ip ?? 'unknown'
  res.on('finish', () => {
    const ms = Date.now() - start
    const level = res.statusCode >= 500 ? 'ERROR' : res.statusCode >= 400 ? 'WARN' : 'INFO'
    console.log(`[request][${level}] ${req.method} ${req.url} status=${res.statusCode} time=${ms}ms ip=${ip}`)
  })
  next()
})

// Rate limiting — prevents API-quota exhaustion and simple DoS
// Tile requests get a higher limit because Leaflet can load many tiles at once
const dataLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, please try again later.' },
})
const tileLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 600,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, please try again later.' },
})
// TTS gets its own budget because a spoken reply is no longer one request: the
// client splits it into sentences and fetches them separately so the first one
// can start playing while the rest are still being synthesised. On the strict
// data budget — which the widgets' polling also draws from — a long reply during
// a busy minute could 429 mid-sentence and simply stop talking. The requests are
// still bounded (MAX_TEXT_LEN per chunk, and a human can only hold so many
// conversations a minute), so a higher ceiling costs nothing.
const ttsLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 240,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, please try again later.' },
})

app.use('/api/weather', dataLimiter, weatherRouter)
app.use('/api/calendar', dataLimiter, calendarRouter)
app.use('/api/airquality', dataLimiter, airQualityRouter)
app.use('/api/tiles', tileLimiter, tilesRouter)
app.use('/api/geoip', dataLimiter, geoipRouter)
app.use('/api/system', systemRouter)
app.use('/api/state', dataLimiter, stateRouter)
app.use('/api/device', dataLimiter, deviceRouter)
app.use('/api/audio', audioRouter)
app.use('/api/tts', ttsLimiter, ttsRouter)
app.use('/api/stt', dataLimiter, sttRouter)
app.use('/api/chat', dataLimiter, chatRouter)
app.use('/api/prompts', dataLimiter, promptsRouter)
app.use('/api/browse', dataLimiter, browseRouter)
app.use('/api/notion', dataLimiter, notionRouter)
app.use('/api/mail', dataLimiter, mailRouter)
app.use('/api/timers', dataLimiter, timersRouter)
app.use('/api/memory', dataLimiter, memoryRouter)
app.use('/api/guides', dataLimiter, guidesRouter)
// Settings → Server: updating the host this container runs on. 404s wholesale
// without HOST_UPDATE_SSH (see host.ts).
app.use('/api/host', dataLimiter, hostRouter)
// The deploy door: token-checked "Update the dashboard" for CI. 404 without
// DEPLOY_TOKEN (see deploy.ts). Also on the Funnel listener below.
app.use('/api/deploy', deployRouter)
// The desk sensor on the Pi reports here (a change, plus a heartbeat every
// 30 s) and the screen and the assistant read from it.
app.use('/api/presence', dataLimiter, presenceRouter)
app.use('/api/nudges', dataLimiter, nudgesRouter)
// The year in review: built from what the stores above already keep.
app.use('/api/wrapped', dataLimiter, wrappedRouter)
// Answered from memory and read by every screen at load: the looser budget.
app.use('/api/daily-picture', tileLimiter, dailyPictureRouter)
// The door camera is a held-open MJPEG stream; the rest is light.
app.use('/api/doorbell', tileLimiter, doorbellRouter)
app.use('/api/checkup', dataLimiter, checkupRouter)
// The Agents corner. Hooks post an event per tool call from every Claude Code
// session on every machine, so a busy minute is hundreds of posts: its own
// budget, well above the corners' 60.
const agentsLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 1800,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests, please try again later.' },
})
app.use('/api/agents', agentsLimiter, agentsRouter)
// Settings → AI box. 404s wholesale without AI_BOXES (see ai-box.ts). No limiter,
// like /api/system: every answer is in memory, a check shares one probe run, and
// the 60/min data budget is easily spent by the corners while this tab is open.
app.use('/api/ai-box', aiBoxRouter)
// Settings → AI devices: which machine does each AI service. Its own small store;
// layered over the AI box (see ai-devices.ts).
app.use('/api/ai-devices', dataLimiter, aiDevicesRouter)
app.use('/api/ai-models', dataLimiter, aiModelsRouter)
// Settings → App Store: the user's own apps on the App Store (see app-store.ts).
// Always mounted — the key is pasted into the tab, so there is no env var to
// gate on; it answers `configured: false` until then.
// On the looser limiter: the report is answered from memory and asked again on
// every filter tap, and 60 a minute is a few seconds of tapping through chips.
app.use('/api/app-store', tileLimiter, appStoreRouter)
// Generated images: the gallery pulls a file per thumbnail, so this sits behind
// the generous tile limiter rather than the 60/min data one, same as artwork.
app.use('/api/image', tileLimiter, imageRouter)
// The media stack. Posters and the HLS video stream are fetched by the dozen
// (a segment every few seconds for the length of a film) so they ride the tile
// budget; the rest calls Plex/Seerr/qBittorrent upstream and stays strict.
// The browse reads (libraries, shelves, folders, item pages) ask the Plex
// box on the LAN, not a metered API, and one library page is a dozen of them,
// so they get the tile budget too; only the Seerr and torrent routes — which
// reach upstream services — stay on the strict one.
//
// `/img` has no trailing slash (`/img?path=…`), and a regex that demanded one
// quietly put every poster on the 60-a-minute data budget. The old panel drew
// ~35 posters a screen and stayed just under; a library page draws over a
// hundred and 429'd on the second shelf.
const PLEX_STRICT = /^\/(discover|request|requests|torrents|indexers|couch\/pick)(\/|$)/
app.use('/api/plex', (req, res, next) =>
  PLEX_STRICT.test(req.path) ? dataLimiter(req, res, next) : tileLimiter(req, res, next), plexRouter)
// Artwork is split across both limiters. Cached covers are served off local
// disk and a full list fetches one per item, so they need the tile budget —
// but /search calls TMDB/IGDB upstream, so it stays on the strict data budget
// and can't be used to burn our API quota.
app.use('/api/artwork/search', dataLimiter)
app.use('/api/artwork', tileLimiter, artworkRouter)

app.get('/api/health', (_req, res) => {
  res.json({ ok: true })
})

// /api/config removed — never expose API keys to the client

// ── Avatar assets (Live2D model + Cubism Core runtime) ───────────────────────
// Licensed art and a proprietary Live2D runtime. Deliberately NOT committed (see
// .gitignore) and therefore NOT baked into the image — they're bind-mounted from
// the host instead, which also means the model can be swapped without a rebuild.
//
// Serves the same paths the client already asks for in dev (where Vite serves
// them out of client/public):
//   /live2dcubismcore.min.js
//   /live2d/<model>/<model>.model3.json  (+ .moc3, textures)
//   /avatar.vrm
//
// Registered before the SPA catch-all, or index.html would swallow these and the
// client would try to parse HTML as a .moc3. If the directory isn't mounted we
// simply don't serve it: the client's load fails, and the UI falls back to the
// particle sphere — the correct behaviour on a host with no model installed.
const AVATAR_DIR = process.env['AVATAR_DIR'] ?? '/data/avatar'
if (fs.existsSync(AVATAR_DIR)) {
  // maxAge 0 + ETag: the browser revalidates each load and gets a cheap 304 when
  // nothing changed, but picks up a swapped model immediately. A long max-age
  // here pins a stale texture in the kiosk's disk cache, where no amount of
  // reloading dislodges it — which is exactly what happened while debugging.
  app.use(express.static(AVATAR_DIR, { maxAge: 0, etag: true }))
  console.log(`[startup] avatar assets      : serving from ${AVATAR_DIR}`)
} else {
  console.log(`[startup] avatar assets      : none at ${AVATAR_DIR} — dashboard will use the sphere`)
}

// Serve the Vite-built React app in production
// The client dist folder is copied into the image at /app/client/dist
if (isProd) {
  const clientDist = path.join(__dirname, '../../client/dist')
  app.use(express.static(clientDist))
  // SPA fallback — any non-API path returns index.html so client-side routing
  // works. But a request that plainly names a *file* (it has an extension) and
  // wasn't matched by either static handler is a genuinely missing asset, and
  // must 404. Serving index.html for it "succeeds" with a 200 full of HTML,
  // which then blows up somewhere far away as a parse error — e.g. a missing
  // /avatar.vrm surfacing as "Unexpected token '<'" inside the model loader.
  app.get('/{*path}', (req, res) => {
    if (/\.[a-z0-9]+$/i.test(req.path)) {
      return res.status(404).json({ error: 'not found', path: req.path })
    }
    res.sendFile(path.join(clientDist, 'index.html'))
  })
}

// The Agents corner's public door (AGENTS_FUNNEL_PORT): a second listener that
// carries ONLY the token-checked event post, the reporter scripts and the
// token-checked deploy door, for
// Tailscale Funnel to publish, so Claude Code sessions in Anthropic's cloud can
// report. Same idea as smart-calendar's sign-in-only listener: Funnel publishes
// a port, never a path, so the port itself must carry nothing else.
const agentsFunnelPort = Number(process.env['AGENTS_FUNNEL_PORT'] ?? 0)
if (agentsFunnelPort > 0) {
  const pub = express()
  pub.set('trust proxy', 1)
  pub.disable('x-powered-by')
  pub.use(helmet())
  pub.use(rateLimit({
    windowMs: 60 * 1000,
    max: 1800,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many requests, please try again later.' },
  }))
  pub.use(express.json({ limit: '64kb' }))
  pub.use('/api/agents', agentsPublicRouter)
  // Token-checked, one fixed action (see deploy.ts): how GitHub Actions
  // starts the update after a merge without being on the tailnet.
  pub.use('/api/deploy', deployRouter)
  pub.use((_req, res) => { res.status(404).json({ error: 'not found' }) })
  pub.listen(agentsFunnelPort, () => {
    console.log(`[startup] agents event listener (public, events only) on :${agentsFunnelPort}`)
  })
}

app.listen(PORT, () => {
  recordBoot()
  console.log(`[startup] server listening on http://localhost:${PORT}`)
  console.log('[startup] routes: /api/weather /api/calendar /api/airquality /api/tiles /api/geoip /api/system /api/state /api/device /api/health')
})
