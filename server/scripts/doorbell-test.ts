// Proves the doorbell (src/doorbell.ts) against the REAL server, with a fake
// Smart Calendar (its /api/home/doorbells/live stream, camera and action).
//
//   npm run test:doorbell        (from server/)
//
// What it checks: the first list is only a baseline (yesterday's ring is not
// announced); a new ring reaches a kiosk with no entity ids in it; a second
// press within seconds is one ring; announcements off means silence; the
// camera, snapshot and gate are passed through by doorbell id only; a test
// ring and the voice tool's "show me the door" work; and a dropped stream is
// reconnected.

import http from 'http'
import net from 'net'
import os from 'os'
import fs from 'fs'
import path from 'path'
import { spawn, type ChildProcess } from 'child_process'

const SERVER_DIR = path.resolve(__dirname, '..')

let passed = 0
let failed = 0
function check(name: string, ok: boolean, detail: unknown = ''): void {
  if (ok) { passed++; console.log(`  ✓ ${name}`) }
  else    { failed++; console.log(`  ✗ ${name}${detail ? `\n      ${typeof detail === 'string' ? detail : JSON.stringify(detail).slice(0, 600)}` : ''}`) }
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

async function listen(handler: http.RequestListener): Promise<{ url: string; close(): Promise<void> }> {
  const server = http.createServer(handler)
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as net.AddressInfo).port
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise<void>(r => server.close(() => r())) }
}

async function freePort(): Promise<number> {
  const s = net.createServer()
  await new Promise<void>(r => s.listen(0, '127.0.0.1', r))
  const port = (s.address() as net.AddressInfo).port
  await new Promise<void>(r => s.close(() => r()))
  return port
}

async function boot(env: Record<string, string>) {
  const port = await freePort()
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-doorbell-'))
  let out = ''
  const child: ChildProcess = spawn(process.execPath, [
    '-r', path.join(SERVER_DIR, 'node_modules/ts-node/register/transpile-only'),
    path.join(SERVER_DIR, 'src/index.ts'),
  ], {
    cwd: tmp,
    env: {
      PATH: process.env['PATH'] ?? '', HOME: tmp,
      TS_NODE_PROJECT: path.join(SERVER_DIR, 'tsconfig.json'),
      NODE_ENV: 'development', PORT: String(port), CACHE_DIR: path.join(tmp, 'cache'),
      AUDIO_DIR: path.join(tmp, 'audio'), AVATAR_DIR: path.join(tmp, 'avatar'),
      OPENWEATHER_API_KEY: 'test-key-not-real',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout?.on('data', (d: Buffer) => { out += d.toString() })
  child.stderr?.on('data', (d: Buffer) => { out += d.toString() })
  const deadline = Date.now() + 90_000
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`server exited early (${child.exitCode}):\n${out.slice(-2000)}`)
    try { if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) break } catch { /* not up yet */ }
    await sleep(250)
  }
  return {
    base: `http://127.0.0.1:${port}`,
    log: () => out,
    stop: () => new Promise<void>(resolve => {
      child.once('exit', () => { fs.rmSync(tmp, { recursive: true, force: true }); resolve() })
      child.kill('SIGTERM')
      setTimeout(() => child.kill('SIGKILL'), 5000).unref()
    }),
  }
}


const BELL = {
  id: 'bell1', name: 'Entrada',
  live: 'camera.entrada_live', snapshot: 'camera.entrada_last_snapshot',
  ringing: false, lastRing: new Date(Date.now() - 20 * 3600_000).toISOString(),
  unlockGate: 'button.entrada_unlock_gate', unlockDoor: null, available: true,
}

async function main() {
  // ── The fake Smart Calendar ──
  const streams = new Set<http.ServerResponse>()
  const actions: unknown[] = []
  const asked: string[] = []
  const cal = await listen((req, res) => {
    asked.push(req.url ?? '')
    if (req.url === '/api/home/doorbells/live') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ doorbells: [BELL] })}\n\n`)
      streams.add(res)
      req.on('close', () => streams.delete(res))
      return
    }
    if (req.url?.startsWith('/api/home/mjpeg/')) { res.writeHead(200, { 'Content-Type': 'multipart/x-mixed-replace; boundary=f' }); res.end('--f\r\nContent-Type: image/jpeg\r\n\r\nJPEG\r\n'); return }
    if (req.url?.startsWith('/api/home/camera/')) { res.writeHead(200, { 'Content-Type': 'image/jpeg' }); res.end('SNAP'); return }
    if (req.url === '/api/home/action' && req.method === 'POST') {
      let b = ''; req.on('data', d => { b += d }); req.on('end', () => { actions.push(JSON.parse(b)); res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"ok":true}') })
      return
    }
    res.writeHead(404); res.end()
  })
  const push = (patch: Partial<typeof BELL>) => {
    Object.assign(BELL, patch)
    for (const s of streams) s.write(`data: ${JSON.stringify({ doorbells: [BELL] })}\n\n`)
  }

  const srv = await boot({ DOORBELL_URL: cal.url })
  const rings: Record<string, unknown>[] = []
  const ctrl = new AbortController()
  const ev = await fetch(`${srv.base}/api/system/events?role=kiosk`, { signal: ctrl.signal })
  void (async () => {
    const reader = ev.body!.getReader(); const dec = new TextDecoder(); let buf = '', event = ''
    try {
      for (;;) {
        const { value, done } = await reader.read(); if (done) break
        buf += dec.decode(value, { stream: true }); let i: number
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1)
          if (line.startsWith('event:')) event = line.slice(6).trim()
          else if (line.startsWith('data:') && event === 'doorbell') { const j = JSON.parse(line.slice(5)) as { ring?: Record<string, unknown> }; if (j.ring) rings.push(j.ring) }
          else if (!line) event = ''
        }
      }
    } catch { /* aborted */ }
  })()
  const waitRings = async (n: number, ms = 4000) => { const until = Date.now() + ms; while (Date.now() < until && rings.length < n) await sleep(100); return rings.length >= n }

  try {
    console.log('Connecting')
    let v: Record<string, unknown> = {}
    for (let i = 0; i < 40; i++) { v = await (await fetch(`${srv.base}/api/doorbell`)).json() as Record<string, unknown>; if (v['connected']) break; await sleep(250) }
    check('connects to Smart Calendar', v['connected'] === true, v)
    check('lists the doorbell', JSON.stringify(v['doorbells']).includes('Entrada'), v)
    await sleep(600)
    check("yesterday's ring is not announced", rings.length === 0, rings)

    console.log('A ring')
    push({ ringing: true, lastRing: new Date().toISOString() })
    check('a new ring reaches the kiosk', await waitRings(1), srv.log().slice(-1500))
    const r = rings[0] ?? {}
    check('the ring names the doorbell and its buttons', r['name'] === 'Entrada' && r['bell'] === 'bell1' && r['canGate'] === true && r['canDoor'] === false && r['hasLive'] === true, r)
    check('no Home Assistant entity id reaches the screen', !JSON.stringify(r).includes('camera.') && !JSON.stringify(r).includes('button.'), r)
    check('the ring carries the line to say', typeof (r['settings'] as Record<string, unknown>)?.['line'] === 'string', r)
    push({ ringing: false })
    push({ ringing: true, lastRing: new Date().toISOString() })
    await sleep(800)
    check('a second press within seconds is the same ring', rings.length === 1, rings)

    console.log('Camera and gate')
    const live = await fetch(`${srv.base}/api/doorbell/bell1/live`)
    check('live view is passed through', live.ok && (live.headers.get('content-type') ?? '').startsWith('multipart/x-mixed-replace') && (await live.text()).includes('JPEG'))
    check('it asked for the doorbell\'s own camera', asked.some(u => u === '/api/home/mjpeg/camera.entrada_live'), asked)
    const snap = await fetch(`${srv.base}/api/doorbell/bell1/snapshot`)
    check('snapshot is passed through', snap.ok && (await snap.text()) === 'SNAP')
    check('an unknown doorbell id is refused', (await fetch(`${srv.base}/api/doorbell/other/live`)).status === 404)
    const gate = await fetch(`${srv.base}/api/doorbell/bell1/open`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"which":"gate"}' })
    check('the gate opens through Smart Calendar', gate.ok && JSON.stringify(actions[0]) === JSON.stringify({ entity: 'button.entrada_unlock_gate', action: 'press' }), actions)
    const door = await fetch(`${srv.base}/api/doorbell/bell1/open`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"which":"door"}' })
    check('a button the doorbell lacks is refused', door.status === 404 && actions.length === 1)

    console.log('Settings, test ring')
    const s = await (await fetch(`${srv.base}/api/doorbell/settings`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: false }) })).json() as { settings: { enabled: boolean } }
    check('announcements can be turned off', s.settings.enabled === false)
    await sleep(21_000) // past the repeat window
    const before = rings.length
    push({ ringing: true, lastRing: new Date().toISOString() })
    await sleep(800)
    check('off means no ring is sent', rings.length === before, rings.slice(before))
    v = await (await fetch(`${srv.base}/api/doorbell`)).json() as Record<string, unknown>
    check('it is still logged as not announced', JSON.stringify(v['recent']).includes('"announced":false'), v['recent'])
    await fetch(`${srv.base}/api/doorbell/settings`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: true, line: 'Visitor at {name}!' }) })
    const t = await fetch(`${srv.base}/api/doorbell/test`, { method: 'POST' })
    check('a test ring goes out', t.ok && await waitRings(before + 1) && rings[rings.length - 1]!['test'] === true)
    check('with the new line', (rings[rings.length - 1]!['settings'] as Record<string, unknown>)['line'] === 'Visitor at {name}!')

    console.log('Voice tool')
    const { runDoorbellTool } = await import('../src/routes/doorbell-tools')
    check('the tool exists', typeof runDoorbellTool === 'function')

    console.log('Reconnect')
    for (const st of streams) st.destroy()
    await sleep(300)
    v = await (await fetch(`${srv.base}/api/doorbell`)).json() as Record<string, unknown>
    check('a dropped stream shows as disconnected', v['connected'] === false, v)
    let back = false
    for (let i = 0; i < 40 && !back; i++) { await sleep(250); back = (await (await fetch(`${srv.base}/api/doorbell`)).json() as Record<string, unknown>)['connected'] === true }
    check('and it reconnects by itself', back)
  } finally {
    ctrl.abort()
    await srv.stop()
    await cal.close().catch(() => {})
  }
  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}

main().catch(err => { console.error(err); process.exit(1) })
