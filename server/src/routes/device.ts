import { Router, Request, Response } from 'express'
import fs from 'fs'
import os from 'os'

const router = Router()

// ── Helpers for Raspberry Pi / Linux hardware metrics ────────────────────────

function readFileSafe(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, 'utf8').trim()
  } catch {
    return null
  }
}

/** CPU temperature in °C.  Pi 5: /sys/class/thermal/thermal_zone0/temp (milli-°C) */
function getCpuTempC(): number | null {
  const raw = readFileSafe('/sys/class/thermal/thermal_zone0/temp')
  if (raw === null) {
    console.warn('[device] /sys/class/thermal/thermal_zone0/temp not available')
    return null
  }
  const milliC = parseInt(raw, 10)
  if (isNaN(milliC)) {
    console.warn(`[device] unexpected thermal value: "${raw}"`)
    return null
  }
  return parseFloat((milliC / 1000).toFixed(1))
}

/** Memory stats from Node's os module (works everywhere). */
function getMemoryStats(): { totalMB: number; availableMB: number; usedPct: number } {
  const totalBytes = os.totalmem()
  const freeBytes  = os.freemem()
  const totalMB    = Math.round(totalBytes / 1024 / 1024)
  const availableMB= Math.round(freeBytes  / 1024 / 1024)
  const usedPct    = parseFloat(((1 - freeBytes / totalBytes) * 100).toFixed(1))
  return { totalMB, availableMB, usedPct }
}

/** System uptime in seconds (Node built-in). */
function getUptimeSeconds(): number {
  return Math.floor(os.uptime())
}

/** CPU load averages (1 min, 5 min, 15 min) — Linux/Pi native. */
function getLoadAverages(): { load1: number; load5: number; load15: number } {
  const [load1, load5, load15] = os.loadavg()
  return {
    load1:  parseFloat(load1.toFixed(2)),
    load5:  parseFloat(load5.toFixed(2)),
    load15: parseFloat(load15.toFixed(2)),
  }
}

/** Number of logical CPUs — used to interpret load averages. */
function getCpuCount(): number {
  return os.cpus().length
}

// ── GET /api/device ───────────────────────────────────────────────────────────
router.get('/', (_req: Request, res: Response) => {
  const start = Date.now()

  const cpuTempC   = getCpuTempC()
  const memory     = getMemoryStats()
  const load       = getLoadAverages()
  const cpuCount   = getCpuCount()
  const uptime     = getUptimeSeconds()
  const platform   = os.platform()
  const arch       = os.arch()
  const hostname   = os.hostname()

  const elapsed = Date.now() - start

  console.log(
    `[device] metrics collected in ${elapsed}ms — ` +
    `temp=${cpuTempC ?? 'n/a'}°C ` +
    `mem=${memory.availableMB}/${memory.totalMB}MB (${memory.usedPct}% used) ` +
    `load=${load.load1}/${load.load5}/${load.load15} ` +
    `uptime=${uptime}s`
  )

  res.json({
    cpuTempC,
    memTotalMB:     memory.totalMB,
    memAvailableMB: memory.availableMB,
    memUsedPct:     memory.usedPct,
    loadAvg1:       load.load1,
    loadAvg5:       load.load5,
    loadAvg15:      load.load15,
    cpuCount,
    uptimeSeconds:  uptime,
    platform,
    arch,
    hostname,
    collectedMs:    elapsed,
  })
})

// ── GET /api/device/health ───────────────────────────────────────────────────
// Whether the server is unwell, in a sentence per reason. The particle sphere
// dims slowly while this has reasons (the "house state" in ParticleSphere),
// so a threshold here is a promise that something is really wrong: a full
// volume, a box that has been flat out for five minutes, memory nearly gone,
// a chip running hot. Cheap: a statfs, /proc/meminfo and the load averages.

const DISK_MIN_FREE_PCT = 5
const DISK_MIN_FREE_GB  = 1
const LOAD_PER_CPU_MAX  = 1.5
const MEM_MIN_AVAIL_PCT = 5
const TEMP_MAX_C        = 80

/** MemAvailable (what Linux can hand out without swapping), not MemFree, which counts the page cache as used. */
function memAvailablePct(): number | null {
  const raw = readFileSafe('/proc/meminfo')
  if (!raw) return null
  const kb = (key: string) => { const m = raw.match(new RegExp(`^${key}:\\s+(\\d+)`, 'm')); return m ? Number(m[1]) : null }
  const total = kb('MemTotal'), avail = kb('MemAvailable')
  return total && avail !== null ? (avail / total) * 100 : null
}

export function serverHealth(): { ok: boolean; reasons: string[]; checkedAt: number } {
  const reasons: string[] = []
  try {
    const st = fs.statfsSync(process.env['CACHE_DIR'] ?? '/tmp/touchsphere-cache')
    const freeGb  = (st.bavail * st.bsize) / 1024 ** 3
    const freePct = st.blocks > 0 ? (st.bavail / st.blocks) * 100 : 100
    if (freePct < DISK_MIN_FREE_PCT || freeGb < DISK_MIN_FREE_GB) {
      reasons.push(`The dashboard's disk is almost full: ${freeGb.toFixed(1)} GB left.`)
    }
  } catch { /* no volume to measure: say nothing rather than guess */ }
  const cpus = Math.max(1, os.cpus().length)
  const load5 = os.loadavg()[1]
  if (load5 / cpus > LOAD_PER_CPU_MAX) reasons.push(`The server has been flat out for five minutes (load ${load5.toFixed(1)} on ${cpus} cores).`)
  const mem = memAvailablePct()
  if (mem !== null && mem < MEM_MIN_AVAIL_PCT) reasons.push(`The server is nearly out of memory (${mem.toFixed(0)}% free).`)
  const rawTemp = readFileSafe('/sys/class/thermal/thermal_zone0/temp')
  const temp = rawTemp && !isNaN(parseInt(rawTemp, 10)) ? parseInt(rawTemp, 10) / 1000 : null
  if (temp !== null && temp > TEMP_MAX_C) reasons.push(`The server is running hot (${temp?.toFixed(0)} °C).`)
  return { ok: reasons.length === 0, reasons, checkedAt: Date.now() }
}

router.get('/health', (_req: Request, res: Response) => {
  res.set('Cache-Control', 'no-store')
  res.json(serverHealth())
})

export default router
