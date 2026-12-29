// Proves check-ins (the assistant speaking first, src/nudges.ts) against the
// REAL server, with a fake calendar and a pretend kiosk.
//
//   npm run test:nudges        (from server/)
//
// What it checks: nobody there means silence; a meeting about to start is
// offered to the kiosk; only one kiosk may claim it; nothing is repeated; the
// gap between check-ins holds; "welcome back" is built from the calendar and
// says "something" instead of the title when names are off; rest mode, locked
// mode, quiet hours and a snooze each silence it, and say why.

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

function icsTime(d: Date): string { return d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '') }
function calendar(startsInMin: number): string {
  const start = new Date(Date.now() + startsInMin * 60_000)
  const end = new Date(start.getTime() + 30 * 60_000)
  return [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//test//EN',
    'BEGIN:VEVENT', 'UID:standup-1', `DTSTAMP:${icsTime(new Date())}`,
    `DTSTART:${icsTime(start)}`, `DTEND:${icsTime(end)}`, 'SUMMARY:Standup', 'END:VEVENT',
    'END:VCALENDAR', '',
  ].join('\r\n')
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
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-nudges-'))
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

interface Nudge { id: string; source: string; urgency: string; text: string; followUp: boolean }

/** A pretend kiosk: one SSE connection, recording every `nudge` frame. */
async function kiosk(base: string) {
  const frames: (Nudge | null)[] = []
  const ctrl = new AbortController()
  const res = await fetch(`${base}/api/system/events?role=kiosk`, { signal: ctrl.signal })
  void (async () => {
    const reader = res.body!.getReader()
    const dec = new TextDecoder()
    let buf = '', event = ''
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        buf += dec.decode(value, { stream: true })
        let i: number
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1)
          if (line.startsWith('event:')) event = line.slice(6).trim()
          else if (line.startsWith('data:') && event === 'nudge') frames.push((JSON.parse(line.slice(5)) as { nudge: Nudge | null }).nudge)
          else if (!line) event = ''
        }
      }
    } catch { /* aborted */ }
  })()
  return {
    frames,
    async next(timeoutMs: number): Promise<Nudge | null> {
      const start = frames.length
      const until = Date.now() + timeoutMs
      while (Date.now() < until) {
        const hit = frames.slice(start).find(f => f)
        if (hit) return hit
        await sleep(200)
      }
      return null
    },
    close: () => ctrl.abort(),
  }
}

async function main(): Promise<void> {
  const cal = await listen((_req, res) => { res.setHeader('content-type', 'text/calendar'); res.end(calendar(7)) })
  const s = await boot({ CALENDAR_ICAL_URL: `${cal.url}/cal.ics` })
  const call = async (method: string, p: string, b?: unknown) => {
    const res = await fetch(`${s.base}${p}`, {
      method, headers: b === undefined ? {} : { 'content-type': 'application/json' },
      body: b === undefined ? undefined : JSON.stringify(b),
    })
    return { status: res.status, json: await res.json().catch(() => null) as any }
  }
  const view = async () => (await call('GET', '/api/nudges')).json

  try {
    console.log('Gate')
    let v = await view()
    check('defaults to the Important level', v.settings.level === 'important', v.settings)
    // Quiet hours would make this test depend on the clock: switch them off.
    await call('POST', '/api/nudges/settings', { quietFrom: '00:00', quietTo: '00:00' })
    v = await view()
    check('no kiosk connected → silent, and says so', !v.status.ok && /kiosk/i.test(v.status.why), v.status)
    const k = await kiosk(s.base)
    await sleep(300)
    v = await view()
    check('nobody there (no sensor, no touch) → silent', !v.status.ok && /Nobody there/.test(v.status.why), v.status)

    await call('POST', '/api/nudges/activity')
    v = await view()
    check('a touch on the kiosk counts as someone there', v.status.ok && /touched/.test(v.there.how), v)

    // Desk sensor: at the desk from the first report (no "welcome back" for that).
    await call('POST', '/api/presence', { present: true, distanceCm: 60, thresholdCm: 90 })
    v = await view()
    check('the desk sensor is preferred over touches', /desk sensor sees you/.test(v.there.how), v.there)

    console.log('Meeting heads-up')
    const n1 = await k.next(35_000)
    check('a meeting 7 minutes out is offered to the kiosk', !!n1 && n1.source === 'calendar' && n1.urgency === 'urgent', n1 ?? s.log().slice(-1500))
    check('…naming it and when', !!n1 && /Standup starts in 7 minutes/.test(n1.text), n1?.text)
    if (n1) {
      const a = await call('POST', `/api/nudges/${n1.id}/claim`, { client: 'kiosk-a' })
      const b = await call('POST', `/api/nudges/${n1.id}/claim`, { client: 'kiosk-b' })
      check('the first kiosk to claim it gets it', a.status === 200)
      check('a second kiosk does not (said once, not twice)', b.status === 409)
      await call('POST', `/api/nudges/${n1.id}/done`, { outcome: 'said' })
      v = await view()
      check('it is in the log as said, with why', v.log[0]?.outcome === 'said' && /calendar event/.test(v.log[0]?.why), v.log[0])
      check('right after speaking, an ordinary check-in waits', !v.status.ok && /Spoke 0 min ago/.test(v.status.why), v.status)
    }

    console.log('No repeats, and the gap holds')
    // Away and back: a "welcome back" would be ordinary, so the 20-minute gap blocks it.
    await call('POST', '/api/presence', { present: false, distanceCm: 300, thresholdCm: 90 })
    await call('POST', '/api/presence', { present: true, distanceCm: 60, thresholdCm: 90 })
    const n2 = await k.next(72_000)   // past the 8 s settle and the next minute's tick
    check('the same meeting is not said twice, and the gap blocks a welcome back', n2 === null, n2)

    console.log('Welcome back, privately')
    await call('POST', '/api/nudges/settings', { sayNames: false })
    const t = await call('POST', '/api/nudges/test')
    const n3 = t.json?.nudge as Nudge | undefined
    check('"Try one now" builds the welcome back from the calendar', !!n3 && /Next up is|events? today/.test(n3.text), n3)
    check('…and with names off says "something", never the title', !!n3 && /something at/.test(n3.text) && !/Standup/.test(n3.text), n3?.text)
    check('…and asks, with the mic to follow', !!n3 && n3.followUp && /\?$/.test(n3.text), n3)
    const seen = await k.next(3000)
    check('the kiosk receives it', seen?.id === n3?.id)
    if (n3) await call('POST', `/api/nudges/${n3.id}/done`, { outcome: 'busy', note: 'a panel is open' })
    v = await view()
    check('"skipped, screen in use" is logged with the kiosk\'s reason', v.log[0]?.outcome === 'busy' && v.log[0]?.note === 'a panel is open', v.log[0])

    console.log('Silencers')
    await call('POST', '/api/nudges/settings', { minGapMin: 5 })
    await call('POST', '/api/state/mode', { mode: 'rest' })
    v = await view()
    check('rest mode: ordinary check-ins off, the welcome back still allowed', !v.status.ok && /Rest mode/.test(v.status.why) && /welcome back/.test(v.status.why), v.status)
    await call('POST', '/api/state/mode', { mode: 'locked' })
    v = await view()
    check('locked: even urgent ones off', !v.urgentStatus.ok && /locked/.test(v.urgentStatus.why), v.urgentStatus)
    await call('POST', '/api/state/mode', { mode: 'work' })
    // The server's clock is UTC; quiet hours go by the kiosk's time zone. Pick
    // one 14 hours ahead, so the same hour in UTC is never inside the window.
    await call('POST', '/api/nudges/activity', { touch: false, tz: 'Pacific/Kiritimati' })
    v = await view()
    check('the kiosk\'s time zone is what she goes by', v.timeZone === 'Pacific/Kiritimati', v.timeZone)
    const h = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'Pacific/Kiritimati', hour: '2-digit', hourCycle: 'h23' }).format(new Date())) % 24
    await call('POST', '/api/nudges/settings', { quietFrom: `${String(h).padStart(2, '0')}:00`, quietTo: `${String((h + 1) % 24).padStart(2, '0')}:00` })
    v = await view()
    check('quiet hours silence it, by the kiosk\'s clock', !v.urgentStatus.ok && /Quiet hours/.test(v.urgentStatus.why), v.urgentStatus)
    const uh = new Date().getUTCHours()
    await call('POST', '/api/nudges/settings', { quietFrom: `${String(uh).padStart(2, '0')}:00`, quietTo: `${String((uh + 1) % 24).padStart(2, '0')}:00` })
    v = await view()
    check('…and not by the server\'s UTC clock', !/Quiet hours/.test(v.urgentStatus.why), v.urgentStatus)
    // A Pi on its factory clock reports UTC; that must not undo a real zone.
    await call('POST', '/api/nudges/activity', { touch: false, tz: 'UTC' })
    v = await view()
    check('a screen saying UTC does not undo a real time zone', v.timeZone === 'Pacific/Kiritimati', v.timeZone)
    await call('POST', '/api/nudges/settings', { timeZone: 'America/Mexico_City' })
    v = await view()
    check('a time zone picked in Settings wins', v.timeZone === 'America/Mexico_City' && v.settings.timeZone === 'America/Mexico_City', v.timeZone)
    await call('POST', '/api/nudges/settings', { timeZone: '' })
    v = await view()
    check('Auto goes back to the screens\' zone', v.timeZone === 'Pacific/Kiritimati', v.timeZone)
    await call('POST', '/api/nudges/settings', { quietFrom: '00:00', quietTo: '00:00' })
    await call('POST', '/api/nudges/snooze', { minutes: 30 })
    v = await view()
    check('a snooze silences it', !v.urgentStatus.ok && /Snoozed until/.test(v.urgentStatus.why) && !!v.settings.snoozeUntil, v.urgentStatus)
    await call('POST', '/api/nudges/snooze', { minutes: 0 })
    v = await view()
    check('…and lifting it clears it', v.settings.snoozeUntil === null)
    await call('POST', '/api/nudges/settings', { level: 'off' })
    v = await view()
    check('Off is off', !v.urgentStatus.ok && /off/.test(v.urgentStatus.why))
    const bad = await call('POST', '/api/nudges/settings', { level: 'loud', quietFrom: '25:99', minGapMin: -4 })
    check('nonsense settings fall back instead of being stored', bad.json.settings.level === 'off' && bad.json.settings.quietFrom === '00:00' && bad.json.settings.minGapMin === 5, bad.json.settings)

    k.close()
  } finally {
    await s.stop()
    await cal.close()
  }
  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}

main().catch(err => { console.error(err); process.exit(1) })
