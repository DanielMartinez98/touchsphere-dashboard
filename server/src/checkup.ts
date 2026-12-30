// The morning server check-up: one card that says what is wrong with the
// servers this morning, and does the fix in one tap.
//
// Everything it says already existed somewhere: the Downloads tab diagnoses
// every torrent (downloads.ts), Sonarr counts what is missing, Sonarr knows how
// full each drive is, the AI box knows whether each GPU PC is on. But each
// answer lived on its own screen, and the library drive filled up to 100%
// before anyone opened the one that would have said so. So this module asks
// all of them once a morning (and whenever Run now is tapped), and writes one
// report: a short list per section, worst first, each item with the fix that
// screen would have offered.
//
// The fixes are never re-derived from what the client sends. Each report
// keeps its own fix plans by id, and a tap names only the id: the rows a fix
// acts on are the rows the person was looking at (the downloads-bulk rule), and
// a fix from a report two refreshes old is refused rather than guessed at.

import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import {
  arrDiskSpace, arrMissingMovies, arrMissingSeries, arrMovieSearch, arrQueue, arrSeasonSearch,
  qbitEnabled, radarrEnabled, sonarrEnabled, stackDownloadHealth, torrents,
  type ArrQueueItem, type Torrent,
} from './media-stack'
import { diagnose, diagnoseStack, type Advice, type DownloadAction } from './downloads'
import { bulkState, isBulkAction, startBulk, type BulkAction } from './downloads-bulk'
import { hostEnabled, startTask } from './host'
import { aiBoxes, aiBoxView, refreshAgentsIfStale, setBoxPower } from './ai-box'
import { listWorkflowStyles, styleNeeds, styleLabel } from './image'
import { localParts, nudgeTimeZone } from './nudges'
import { broadcast } from './routes/system'

export type CheckLevel = 'ok' | 'info' | 'warn' | 'error'
export type SectionId = 'disks' | 'downloads' | 'imports' | 'missing' | 'pcs'

/** What a tap does. `open` is done by the screen; every other kind here. */
export interface Fix {
  id: string
  label: string
  /** A second tap is asked for, with this sentence: the fix deletes something or takes a while. */
  confirm?: string
  /** Done by the screen itself: open the panel that has the details. */
  open?: 'downloads' | 'missing' | 'aibox' | 'server'
  /** Set once it has been done from this report. */
  done?: string
}

export interface CheckItem {
  id: string
  level: CheckLevel
  title: string
  detail: string
  /** Up to a few names under the item: the torrents, the shows, the files. */
  lines?: string[]
  fixes: Fix[]
}

export interface CheckSection {
  id: SectionId
  label: string
  level: CheckLevel
  /** One line for the section's header, e.g. "2 of 3 drives are fine". */
  summary: string
  items: CheckItem[]
}

export interface CheckupReport {
  id: string
  at: string
  kind: 'morning' | 'manual'
  tookMs: number
  level: CheckLevel
  headline: string
  sections: CheckSection[]
}

export interface CheckupSettings {
  enabled: boolean
  /** HH:MM in the person's time zone (the check-ins' one). */
  time: string
}

type Plan =
  | { kind: 'torrents'; action: BulkAction; hashes: string[]; label: string }
  | { kind: 'season'; seriesId: number; season: number }
  | { kind: 'movie'; movieId: number }
  | { kind: 'host'; task: 'disk-clean' }
  | { kind: 'power'; box: string }
  | { kind: 'open' }

interface Store {
  settings: CheckupSettings
  last: CheckupReport | null
  /** The day (YYYY-MM-DD, local) the morning run last happened. */
  morningDay: string
  /** What yesterday looked like, for "40 GB less than yesterday". */
  snapshot: Snapshot | null
}

interface Snapshot {
  at: string
  disks: Record<string, number>   // path → free bytes
  missingEpisodes: number
  stuck: number
}

const DEFAULTS: CheckupSettings = { enabled: true, time: '08:00' }
const GB = 1e9

// ── The store ────────────────────────────────────────────────────────────────

function file(): string {
  return path.join(process.env['CACHE_DIR'] ?? '/tmp/touchsphere-cache', 'checkup.json')
}

let store: Store | null = null
function load(): Store {
  if (store) return store
  try {
    const raw = JSON.parse(fs.readFileSync(file(), 'utf8')) as Partial<Store>
    store = {
      settings: cleanSettings(raw.settings),
      last: raw.last ?? null,
      morningDay: typeof raw.morningDay === 'string' ? raw.morningDay : '',
      snapshot: raw.snapshot ?? null,
    }
  } catch {
    store = { settings: { ...DEFAULTS }, last: null, morningDay: '', snapshot: null }
  }
  return store
}
function save(): void {
  if (!store) return
  try {
    fs.mkdirSync(path.dirname(file()), { recursive: true })
    const tmp = `${file()}.${process.pid}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(store))
    fs.renameSync(tmp, file())
  } catch (err) {
    console.warn('[checkup] could not save:', err instanceof Error ? err.message : err)
  }
}

export function cleanSettings(raw: Partial<CheckupSettings> | null | undefined, d: CheckupSettings = DEFAULTS): CheckupSettings {
  const time = typeof raw?.time === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(raw.time) ? raw.time : d.time
  return { enabled: typeof raw?.enabled === 'boolean' ? raw.enabled : d.enabled, time }
}

export function checkupSettings(): CheckupSettings { return load().settings }
export function writeCheckupSettings(patch: Partial<CheckupSettings>): CheckupSettings {
  const s = load()
  s.settings = cleanSettings(patch, s.settings)
  save()
  broadcast('checkup', { settings: s.settings })
  return s.settings
}

// ── Helpers ──────────────────────────────────────────────────────────────────

const worst = (levels: CheckLevel[]): CheckLevel =>
  levels.includes('error') ? 'error' : levels.includes('warn') ? 'warn' : levels.includes('info') ? 'info' : 'ok'
const RANK: Record<CheckLevel, number> = { error: 0, warn: 1, info: 2, ok: 3 }
const byLevel = (a: { level: CheckLevel }, b: { level: CheckLevel }) => RANK[a.level] - RANK[b.level]
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e))
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
const gb = (bytes: number) => bytes >= 1e12 ? `${(bytes / 1e12).toFixed(1)} TB` : `${Math.round(bytes / GB)} GB`
const listNames = (names: string[], max = 5) => names.length <= max ? names : [...names.slice(0, max), `and ${names.length - max} more`]

/** Plans of this report and the one before, so a tap that crosses a refresh still lands. */
let plans = new Map<string, Plan>()
let olderPlans = new Map<string, Plan>()
let planSeq = 0
function fix(label: string, plan: Plan, extra: Partial<Fix> = {}): Fix {
  const id = `f${++planSeq}`
  plans.set(id, plan)
  return { id, label, ...extra }
}

const FIX_LABEL: Partial<Record<DownloadAction, string>> = {
  'reannounce': 'Ask the trackers again',
  'recheck': 'Recheck the files',
  'force-start': 'Force start',
  'resume': 'Resume',
  'refresh-import': 'Try the import again',
  'replace': 'Replace with another release',
  'remove': 'Remove from the list (keep files)',
  'remove-data': 'Delete with its files',
}
const CONFIRM: Partial<Record<DownloadAction, string>> = {
  'replace': 'This deletes the download and its files, blocklists the release and searches for another.',
  'remove-data': 'This deletes the download and its files.',
}

// ── Disks ────────────────────────────────────────────────────────────────────

async function disks(snap: Snapshot | null, next: Snapshot): Promise<CheckSection> {
  const items: CheckItem[] = []
  if (!sonarrEnabled() && !radarrEnabled()) {
    return { id: 'disks', label: 'Disk space', level: 'info', summary: 'Sonarr or Radarr is needed to read the drives', items }
  }
  let list: Awaited<ReturnType<typeof arrDiskSpace>>
  try { list = await arrDiskSpace() } catch (err) {
    return { id: 'disks', label: 'Disk space', level: 'warn', summary: `Could not read the drives: ${msg(err)}`, items }
  }
  // A mergerfs pool and its branches, or the same disk mounted twice, report
  // the same numbers: show each disk once, under the shortest path.
  const seen = new Map<string, typeof list[number]>()
  for (const d of list.sort((a, b) => a.path.length - b.path.length)) {
    const k = `${d.totalBytes}:${Math.round(d.freeBytes / 1e8)}`
    if (!seen.has(k)) seen.set(k, d)
  }
  let fine = 0
  for (const d of seen.values()) {
    next.disks[d.path] = d.freeBytes
    const usedPct = 100 * (1 - d.freeBytes / d.totalBytes)
    const freeGB = d.freeBytes / GB
    const system = d.path === '/'
    const name = system ? 'System disk' : d.label && d.label !== d.path ? `${d.label} (${d.path})` : d.path
    const level: CheckLevel = freeGB < 10 || usedPct >= 98 ? 'error' : freeGB < 50 || usedPct >= 90 ? 'warn' : 'ok'
    const before = snap?.disks[d.path]
    const change = before !== undefined ? d.freeBytes - before : 0
    const trend = before !== undefined && Math.abs(change) >= 5 * GB
      ? ` ${change < 0 ? `${gb(-change)} less` : `${gb(change)} more`} than at the last check-up.`
      : ''
    if (level === 'ok') { fine++ }
    const fixes: Fix[] = []
    if (level !== 'ok') {
      if (system && hostEnabled()) {
        fixes.push(fix('Clean up the system disk', { kind: 'host', task: 'disk-clean' }, {
          confirm: 'Clears Docker build cache, unused images, old logs and apt downloads. Nothing in the library is touched.',
        }))
      } else if (!system) {
        fixes.push(fix('See the downloads', { kind: 'open' }, { open: 'downloads' }))
      }
    }
    items.push({
      id: `disk:${d.path}`,
      level,
      title: `${name}: ${gb(d.freeBytes)} free`,
      detail: `${Math.round(usedPct)}% of ${gb(d.totalBytes)} used.${trend}${
        level === 'error' && !system ? ' At this level new downloads and imports fail to write.' : ''}${
        level === 'error' && system ? ' At this level Docker, logs and updates start failing.' : ''}`,
      fixes,
    })
  }
  items.sort(byLevel)
  const n = seen.size
  return {
    id: 'disks', label: 'Disk space', level: worst(items.map(i => i.level)),
    summary: fine === n ? `${plural(n, 'drive')}, all with room` : `${n - fine} of ${plural(n, 'drive')} getting full`,
    items,
  }
}

// ── Downloads and imports ────────────────────────────────────────────────────

const IMPORT = /import|library/i

async function downloadsAndImports(next: Snapshot): Promise<[CheckSection, CheckSection]> {
  const empty = (id: 'downloads' | 'imports', label: string, level: CheckLevel, summary: string): CheckSection =>
    ({ id, label, level, summary, items: [] })
  if (!qbitEnabled()) {
    return [empty('downloads', 'Downloads', 'info', 'qBittorrent is not connected'), empty('imports', 'Imports', 'info', 'qBittorrent is not connected')]
  }
  let list: Torrent[], arr: Map<string, ArrQueueItem>, health: Awaited<ReturnType<typeof stackDownloadHealth>>
  try {
    [list, arr, health] = await Promise.all([torrents(), arrQueue(), stackDownloadHealth()])
  } catch (err) {
    return [empty('downloads', 'Downloads', 'warn', `Could not ask qBittorrent: ${msg(err)}`), empty('imports', 'Imports', 'info', 'Unknown while qBittorrent does not answer')]
  }

  // Group the rows that want attention by verdict, the way the Downloads tab
  // does: a hundred rows are usually four situations, each with one answer.
  const groups = new Map<string, { advice: Advice; rows: { t: Torrent; a: Advice }[] }>()
  let running = 0
  for (const t of list) {
    const a = diagnose({ torrent: t, arr: arr.get(t.hash), stack: health })
    if (t.phase === 'downloading' && t.dlspeed > 0) running++
    if (a.level !== 'warn' && a.level !== 'error') continue
    const g = groups.get(a.headline) ?? { advice: a, rows: [] }
    g.rows.push({ t, a })
    groups.set(a.headline, g)
  }

  const dl: CheckItem[] = []
  const im: CheckItem[] = []
  for (const [headline, g] of groups) {
    const rows = g.rows
    // Only what EVERY row in the group accepts, the bulk rule.
    // Keeping the files comes before deleting them: a release that is
    // "already in the library" was often imported by hand, and that copy is
    // what Plex plays.
    const common = [...g.advice.actions].sort((a, b) => Number(a === 'remove-data' && b === 'remove') - Number(a === 'remove' && b === 'remove-data'))
      .filter(act => rows.every(r => r.a.actions.includes(act)))
      .filter((act): act is BulkAction => isBulkAction(act) && act !== 'pause')
    const hashes = rows.map(r => r.t.hash)
    const fixes = common.slice(0, 2).map(act => fix(
      rows.length > 1 ? `${FIX_LABEL[act] ?? act} (${rows.length})` : FIX_LABEL[act] ?? act,
      { kind: 'torrents', action: act, hashes, label: headline },
      CONFIRM[act] ? { confirm: rows.length > 1 ? CONFIRM[act]!.replace('the download', `all ${rows.length} downloads`).replace('its files', 'their files') : CONFIRM[act]! } : {},
    ))
    fixes.push(fix('Open Downloads', { kind: 'open' }, { open: 'downloads' }))
    const item: CheckItem = {
      id: `dl:${headline}`,
      level: rows.some(r => r.a.level === 'error') ? 'error' : 'warn',
      title: rows.length > 1 ? `${headline} (${rows.length})` : headline,
      detail: g.advice.detail,
      lines: listNames(rows.map(r => r.t.label || r.t.name)),
      fixes,
    }
    ;(IMPORT.test(headline) ? im : dl).push(item)
  }
  // The faults that explain many rows at once go first: fixing the port is
  // the fix for twenty "cannot reach seeders" rows.
  for (const s of diagnoseStack(health, list)) {
    if (/download disk|system disk/.test(s.headline)) continue   // the Disks section says it
    dl.unshift({ id: `stack:${s.headline}`, level: s.level === 'error' ? 'error' : s.level === 'warn' ? 'warn' : 'info', title: s.headline, detail: s.detail, fixes: [fix('Open Downloads', { kind: 'open' }, { open: 'downloads' })] })
  }
  dl.sort(byLevel); im.sort(byLevel)

  const stuck = [...groups.values()].filter(g => !IMPORT.test(g.advice.headline)).reduce((n, g) => n + g.rows.length, 0)
  const importStuck = [...groups.values()].filter(g => IMPORT.test(g.advice.headline)).reduce((n, g) => n + g.rows.length, 0)
  next.stuck = stuck + importStuck
  return [
    {
      id: 'downloads', label: 'Downloads', level: worst(dl.map(i => i.level)),
      summary: stuck ? `${plural(stuck, 'download')} stuck, ${running} moving` : list.length ? `${running} moving, nothing stuck` : 'Nothing downloading',
      items: dl,
    },
    {
      id: 'imports', label: 'Imports', level: worst(im.map(i => i.level)),
      summary: importStuck ? `${plural(importStuck, 'download')} not imported` : 'Every finished download was imported',
      items: im,
    },
  ]
}

// ── Missing episodes and films ───────────────────────────────────────────────

async function missing(snap: Snapshot | null, next: Snapshot): Promise<CheckSection> {
  const items: CheckItem[] = []
  if (!sonarrEnabled() && !radarrEnabled()) {
    return { id: 'missing', label: 'Missing', level: 'info', summary: 'Sonarr or Radarr is not connected', items }
  }
  const [series, movies] = await Promise.all([
    arrMissingSeries().catch(err => { items.push({ id: 'missing:sonarr', level: 'warn', title: 'Could not ask Sonarr', detail: msg(err), fixes: [] }); return [] }),
    arrMissingMovies().catch(err => { items.push({ id: 'missing:radarr', level: 'warn', title: 'Could not ask Radarr', detail: msg(err), fixes: [] }); return [] }),
  ])
  const total = series.reduce((n, s) => n + s.missing, 0)
  next.missingEpisodes = total
  const was = snap?.missingEpisodes
  const delta = was !== undefined && was !== total ? ` (${total > was ? `${total - was} more` : `${was - total} fewer`} than at the last check-up)` : ''
  // Sonarr never searches old missing episodes on its own, so each show gets
  // a search for its worst season: the one that wants the most episodes.
  for (const s of series.filter(x => x.monitored).slice(0, 6)) {
    const seasons = s.seasons.filter(x => x.monitored && x.missing > 0 && x.season > 0)
    const worstSeason = [...seasons].sort((a, b) => b.missing - a.missing)[0]
    const where = seasons.length
      ? seasons.slice(0, 4).map(x => x.missing === x.episodes ? `all of season ${x.season}` : `${x.missing} in season ${x.season}`).join(', ')
      : `${s.missing} specials`
    items.push({
      id: `missing:series:${s.id}`,
      level: 'info',
      title: `${s.title}: ${plural(s.missing, 'episode')} missing`,
      detail: `${where}${seasons.length > 4 ? ', and more' : ''}.`,
      fixes: [
        ...(worstSeason ? [fix(`Search season ${worstSeason.season}`, { kind: 'season', seriesId: s.id, season: worstSeason.season })] : []),
        fix('See every gap', { kind: 'open' }, { open: 'missing' }),
      ],
    })
  }
  const out = movies.filter(m => m.available)
  for (const m of out.slice(0, 3)) {
    items.push({
      id: `missing:movie:${m.id}`, level: 'info',
      title: `${m.title}${m.year ? ` (${m.year})` : ''} is out and not in the library`,
      detail: 'Radarr is watching for it.',
      fixes: [fix('Search for it', { kind: 'movie', movieId: m.id })],
    })
  }
  const shows = series.length
  return {
    id: 'missing', label: 'Missing episodes', level: worst(items.map(i => i.level)),
    summary: total || out.length
      ? `${plural(total, 'episode')} across ${plural(shows, 'show')}${delta}${out.length ? `, ${plural(out.length, 'film')}` : ''}`
      : 'Nothing aired is missing',
    items,
  }
}

// ── The AI PCs ───────────────────────────────────────────────────────────────

const LOADERS: Record<string, [string, string]> = {
  diffusion_models: ['UNETLoader', 'unet_name'],
  text_encoders: ['CLIPLoader', 'clip_name'],
  vae: ['VAELoader', 'vae_name'],
  checkpoints: ['CheckpointLoaderSimple', 'ckpt_name'],
  loras: ['LoraLoaderModelOnly', 'lora_name'],
  upscale_models: ['UpscaleModelLoader', 'model_name'],
  model_patches: ['ModelPatchLoader', 'name'],
}

async function getJson(url: string, ms = 6000): Promise<unknown> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), ms)
  try {
    const r = await fetch(url, { signal: ctrl.signal })
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    return await r.json()
  } finally { clearTimeout(timer) }
}

function portOf(env: string, fallback: number): number {
  try { const u = new URL(process.env[env] ?? ''); return Number(u.port) || fallback } catch { return fallback }
}

interface BoxModels { styles: { id: string; label: string; missing: string[] }[]; ollama: string[] | null; comfy: boolean }

/** Which Draw styles and language models one PC can run, asked of that PC directly. */
async function boxModels(host: string): Promise<BoxModels> {
  const comfyBase = `http://${host}:${portOf('COMFYUI_URL', 8188)}`
  const ollamaBase = `http://${host}:${portOf('OLLAMA_URL', 11434)}`
  const workflows = listWorkflowStyles()
  const needs = new Set(workflows.flatMap(w => styleNeeds(w.id)))
  const folders = new Set([...needs].map(n => n.slice(0, n.indexOf('/'))).filter(f => f in LOADERS))
  const nodes = [...needs].filter(n => n.startsWith('nodes/')).map(n => n.slice(6))
  let comfy = true
  const installed = new Map<string, string[]>()
  const haveNode = new Map<string, boolean>()
  try {
    await Promise.all([
      ...[...folders].map(async f => {
        const [node, input] = LOADERS[f]!
        const j = await getJson(`${comfyBase}/object_info/${node}`) as Record<string, { input?: { required?: Record<string, unknown[]> } }>
        const spec = j[node]?.input?.required?.[input]
        const raw = Array.isArray(spec?.[0]) ? spec[0]
          : spec?.[0] === 'COMBO' ? ((spec[1] as { options?: unknown[] } | undefined)?.options ?? []) : []
        installed.set(f, raw.filter((x): x is string => typeof x === 'string'))
      }),
      ...nodes.map(async cls => {
        const j = await getJson(`${comfyBase}/object_info/${encodeURIComponent(cls)}`) as object
        haveNode.set(cls, Object.keys(j).length > 0)
      }),
    ])
  } catch { comfy = false }
  const styles = comfy ? workflows.map(w => ({
    id: w.id, label: w.label,
    missing: styleNeeds(w.id).filter(n => {
      const slash = n.indexOf('/')
      const folder = n.slice(0, slash), name = n.slice(slash + 1)
      if (folder === 'nodes') return haveNode.get(name) === false
      const have = installed.get(folder)
      if (!have) return false
      return !have.some(h => h === name || h.endsWith(`/${name}`) || h.endsWith(`\\${name}`))
    }),
  })) : []
  let ollama: string[] | null = null
  try {
    const j = await getJson(`${ollamaBase}/api/tags`) as { models?: { name?: string }[] }
    ollama = (j.models ?? []).map(m => m.name ?? '').filter(Boolean)
  } catch { ollama = null }
  return { styles, ollama, comfy }
}

async function pcs(): Promise<CheckSection> {
  const items: CheckItem[] = []
  const boxes = aiBoxes()
  if (!boxes.length) return { id: 'pcs', label: 'AI PCs', level: 'info', summary: 'No AI PCs are set up (AI_BOXES)', items }
  await refreshAgentsIfStale(0).catch(() => undefined)
  const view = aiBoxView()
  const models = await Promise.all(boxes.map(b => boxModels(b.host).catch(() => ({ styles: [], ollama: null, comfy: false }) as BoxModels)))
  const readyOn = (m: BoxModels) => new Set(m.styles.filter(s => !s.missing.length).map(s => s.id))
  let fine = 0

  boxes.forEach((b, i) => {
    const m = models[i]!
    const v = view.boxes.find(x => x.id === b.id)
    const power = v?.power ?? null
    const phase = power?.status?.phase
    const fixes: Fix[] = []
    const lines: string[] = []
    let level: CheckLevel = 'ok'
    let title = `${b.name}: ready`
    let detail = ''

    if (power && power.reach === 'offline') {
      level = 'info'; title = `${b.name} is off or asleep`
      detail = 'It did not answer, so its models could not be checked. That is fine if it was switched off on purpose.'
    } else if (power && power.reach === 'agent-down') {
      level = 'warn'; title = `${b.name} is on, but its power agent is not running`
      detail = 'The PC answered and the TouchSphere agent on it did not, so it cannot be switched on or off from here. Starting the agent on that PC (start-agent.vbs) fixes it.'
    } else if (phase === 'off' || phase === 'stopping') {
      level = 'info'; title = `${b.name}: AI is switched off`
      detail = 'Its GPU is free for other things. Turn it on to draw or chat on it.'
      fixes.push(fix(`Turn ${b.name}'s AI on`, { kind: 'power', box: b.id }))
    } else if (!m.comfy && m.ollama === null) {
      level = 'warn'; title = `${b.name}: ComfyUI and Ollama are not answering`
      detail = phase === 'starting' ? 'It is still starting up.' : 'The PC is reachable but neither service answered on its port.'
    } else {
      const ready = m.styles.filter(s => !s.missing.length)
      const parts: string[] = []
      if (m.comfy) {
        parts.push(ready.length ? `${plural(ready.length, 'picture model')} ready` : 'no picture model has all its files')
        if (!ready.length) level = 'error'
      } else {
        parts.push('ComfyUI is not answering')
        level = 'warn'
      }
      if (m.ollama) parts.push(`${plural(m.ollama.length, 'language model')} in Ollama`)
      else { parts.push('Ollama is not answering'); if (level === 'ok') level = 'warn' }

      // The useful comparison: what the other PC can do that this one cannot.
      const others = models.filter((_, j) => j !== i)
      const lacking = m.comfy ? m.styles.filter(s => s.missing.length && others.some(o => readyOn(o).has(s.id))) : []
      for (const s of lacking.slice(0, 4)) lines.push(`${styleLabel(s.id)}: needs ${s.missing.map(x => x.split('/').pop()).slice(0, 2).join(', ')}`)
      if (lacking.length) {
        if (level === 'ok') level = 'warn'
        parts.push(`${plural(lacking.length, 'model')} the other PC has ${lacking.length === 1 ? 'is' : 'are'} missing here`)
      }
      const llmLacking = m.ollama ? [...new Set(others.flatMap(o => o.ollama ?? []))].filter(n => !m.ollama!.includes(n)) : []
      if (llmLacking.length) lines.push(`Ollama lacks ${listNames(llmLacking, 3).join(', ')}`)
      const failed = power?.status?.models.failed ?? []
      if (failed.length) {
        if (level === 'ok') level = 'warn'
        lines.push(`Downloads that failed: ${listNames(failed, 3).join(', ')}`)
      }
      title = `${b.name}: ${parts[0]}`
      detail = `${parts.join(', ')}.`
      if (power?.status?.gpu) detail += ` GPU memory ${Math.round(power.status.gpu.usedMb / 1024)} of ${Math.round(power.status.gpu.totalMb / 1024)} GB in use.`
    }
    if (level === 'ok') fine++
    if (level !== 'ok' && !fixes.length) fixes.push(fix('Open AI box', { kind: 'open' }, { open: 'aibox' }))
    items.push({ id: `pc:${b.id}`, level, title, detail, ...(lines.length ? { lines } : {}), fixes })
  })
  items.sort(byLevel)
  return {
    id: 'pcs', label: 'AI PCs', level: worst(items.map(i => i.level)),
    summary: fine === boxes.length ? (boxes.length === 2 ? 'Both PCs ready' : `${plural(boxes.length, 'PC')} ready`) : `${fine} of ${plural(boxes.length, 'PC')} ready`,
    items,
  }
}

// ── Running it ───────────────────────────────────────────────────────────────

let running: Promise<CheckupReport> | null = null

export function runCheckup(kind: 'morning' | 'manual' = 'manual'): Promise<CheckupReport> {
  if (running) return running
  running = (async () => {
    const started = Date.now()
    const s = load()
    olderPlans = plans
    plans = new Map()
    const next: Snapshot = { at: new Date().toISOString(), disks: {}, missingEpisodes: 0, stuck: 0 }
    const snap = s.snapshot
    const guard = (id: SectionId, label: string, p: Promise<CheckSection>) => p.catch(err => ({
      id, label, level: 'warn' as const, summary: `Could not check: ${msg(err)}`, items: [],
    }))
    const [d, [dl, im], mi, pc] = await Promise.all([
      guard('disks', 'Disk space', disks(snap, next)),
      downloadsAndImports(next).catch(err => [
        { id: 'downloads' as const, label: 'Downloads', level: 'warn' as const, summary: `Could not check: ${msg(err)}`, items: [] },
        { id: 'imports' as const, label: 'Imports', level: 'info' as const, summary: 'Unknown', items: [] },
      ] as [CheckSection, CheckSection]),
      guard('missing', 'Missing episodes', missing(snap, next)),
      guard('pcs', 'AI PCs', pcs()),
    ])
    const sections = [d, dl, im, mi, pc]
    const needs = sections.flatMap(x => x.items).filter(i => i.level === 'error' || i.level === 'warn')
    const level = worst(sections.map(x => x.level))
    const report: CheckupReport = {
      id: crypto.randomBytes(6).toString('hex'),
      at: new Date().toISOString(),
      kind,
      tookMs: Date.now() - started,
      level,
      headline: needs.length
        ? `${plural(needs.length, 'thing needs', 'things need')} you`
        : 'Everything looks fine',
      sections,
    }
    s.last = report
    // Yesterday's numbers move only on the morning run, so "less than at the
    // last check-up" means since this morning, not since a tap a minute ago.
    if (kind === 'morning' || !s.snapshot) s.snapshot = next
    save()
    broadcast('checkup', { report })
    console.log(`[checkup] ${kind}: ${report.headline} (${report.tookMs} ms)`)
    return report
  })().finally(() => { running = null })
  return running
}

export function checkupView() {
  const s = load()
  return { report: s.last, settings: s.settings, running: running !== null, timeZone: nudgeTimeZone() }
}

/** Do one fix from the current report. Resolves with a sentence for the screen. */
export async function runFix(id: string): Promise<{ ok: boolean; detail: string }> {
  const plan = plans.get(id) ?? olderPlans.get(id)
  if (!plan) return { ok: false, detail: 'This check-up has been refreshed since. Look at the new one and tap again.' }
  let detail = ''
  switch (plan.kind) {
    case 'open': return { ok: true, detail: '' }
    case 'torrents': {
      const refused = startBulk(plan.action, plan.hashes, plan.label)
      if (refused) return { ok: false, detail: `Not started: ${refused}.` }
      const b = bulkState()
      detail = `Started on ${plural(b.total, 'download')}. Progress shows in Downloads.`
      break
    }
    case 'season': detail = `${await arrSeasonSearch(plan.seriesId, plan.season)} is searching season ${plan.season}. Anything it finds goes into Downloads.`; break
    case 'movie': detail = `${await arrMovieSearch(plan.movieId)} is searching for it.`; break
    case 'host': {
      const r = startTask(plan.task)
      if (!r.ok) return { ok: false, detail: r.error }
      detail = 'Cleaning up. Settings → Server shows it working.'
      break
    }
    case 'power': await setBoxPower(plan.box, true); detail = 'Turning on. It takes a minute or two for every service to answer.'; break
  }
  // Mark it on the report so every screen shows it as done, and look again a
  // little later, when the fix has had time to change something.
  const s = load()
  for (const sec of s.last?.sections ?? []) for (const it of sec.items) for (const f of it.fixes) if (f.id === id) f.done = detail
  save()
  broadcast('checkup', { report: s.last })
  scheduleRefresh()
  return { ok: true, detail }
}

let refreshTimer: NodeJS.Timeout | null = null
function scheduleRefresh(): void {
  if (refreshTimer) clearTimeout(refreshTimer)
  refreshTimer = setTimeout(() => { refreshTimer = null; void runCheckup('manual').catch(() => undefined) }, 90_000)
  refreshTimer.unref?.()
}

// ── The morning ──────────────────────────────────────────────────────────────

function today(): string {
  const p = localParts()
  return `${p.y}-${String(p.mo).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`
}

/** Called every minute: the first tick at or after the chosen time runs the morning check-up. */
export async function morningTick(now = new Date()): Promise<boolean> {
  const s = load()
  if (!s.settings.enabled) return false
  const p = localParts(now)
  const [h, m] = s.settings.time.split(':').map(Number)
  if (p.h * 60 + p.m < (h ?? 8) * 60 + (m ?? 0)) return false
  // Not after noon: a server that was down all morning should not greet the
  // evening with "good morning".
  if (p.h >= 12 && (h ?? 8) < 12) return false
  const day = today()
  if (s.morningDay === day) return false
  s.morningDay = day
  save()
  await runCheckup('morning')
  return true
}

export function startCheckup(): void {
  const t = setInterval(() => { void morningTick().catch(err => console.warn('[checkup] morning run failed:', msg(err))) }, 60_000)
  t.unref?.()
}
