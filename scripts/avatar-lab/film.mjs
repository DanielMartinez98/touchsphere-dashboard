#!/usr/bin/env node
// Films the 3D avatar from the dev lab page (client/avatar-lab.html) into
// contact sheets and motion traces, so an animation can be reviewed without a
// screen, a GPU or a voice. See README.md beside this file.
//
// Time is not real here: the page's clock is Playwright's fake one, paused
// from before the page loads, and moved one 30 fps frame at a time. A frame
// that takes the software renderer 150 ms is still 1/30 s of animation, and
// two runs of a shot produce the same pictures and the same numbers.

import { createRequire } from 'node:module'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawn } from 'node:child_process'

const FPS = 30
const SETTLE_S = 1.5
// cam is the dashboard's own camera, left where the avatar put it: the view
// that shows a gesture's camera move.
const VIEWS = { front: 0, three: 0.6, side: 1.5708, back: Math.PI, cam: null }

// ── Arguments ────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2)
const flag = (name) => argv.includes(`--${name}`)
const opt = (name, fallback) => { const i = argv.indexOf(`--${name}`); return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback }
const list = (name) => { const v = opt(name); return v ? v.split(',').map(s => s.trim()).filter(Boolean) : [] }

if (flag('help') || argv.length === 0) {
  console.log(`Usage: node scripts/avatar-lab/film.mjs <shots> [options]

Shots (any mix):
  --gesture wave[,peace]     settle 1.5 s, fire the gesture, film its length + 1 s
  --all-gestures             every gesture in motions.ts, one shot each
  --state idle|listen|speak|rest [--seconds 6]
  --transition idle,speak,listen,idle     2 s in each
  --sequence wave,peace,jump              fired 0.8 s apart

Options:
  --video            also write <shot>.mp4 through the dashboard's own camera (needs ffmpeg)
  --trace            also write <shot>.trace.json and print the motion summary
  --out DIR          default /tmp/avatar-lab
  --frames N         columns in the sheet (default 10)
  --views a,b        of front, three, side, back (default front,three,side)
  --url URL          default http://localhost:5173/avatar-lab.html
  --seed N           Math.random seed in the page (default 1)
  --cell PX          width of one sheet cell (default 240)
  --size WxH         render size (default 480x720)
  --zoom Z           1 = the model fills the frame (default 0.8)
  --offset Y         slide the framing up by Y frame heights (face close-up: --zoom 3.4 --offset 1.3)
  --from T           start the sheet's columns T seconds into the shot (to look closely at one moment)
  --in STATE         the state a --gesture shot plays in (default idle; speak for talking gestures)`)
  process.exit(0)
}

const url = opt('url', 'http://localhost:5173/avatar-lab.html')
const outDir = opt('out', '/tmp/avatar-lab')
const cols = Math.max(2, Number(opt('frames', 10)))
const views = (list('views').length ? list('views') : ['front', 'three', 'side'])
const trace = flag('trace')
const video = flag('video')
const [W, H] = opt('size', '480x720').split('x').map(Number)
for (const v of views) if (!(v in VIEWS)) { console.error(`Unknown view "${v}". Use ${Object.keys(VIEWS).join(', ')}.`); process.exit(1) }

// Playwright is installed globally on the machines this runs on; resolve it
// from here first, then from the global folder.
const require = createRequire(import.meta.url)
let chromium
try { ({ chromium } = require('playwright')) } catch {
  console.error('Playwright is not installed (npm i -g playwright).'); process.exit(1)
}

// ── Talking with no audio ────────────────────────────────────────────────────
// A mouth level that looks like speech to the avatar: ~4.5 syllables a second
// of uneven loudness, in phrases with a breath between them. The uneven peaks
// are what set off her beat gestures.
const hash = (n) => { const x = Math.sin(n * 127.1) * 43758.5453; return x - Math.floor(x) }
function speechLevel(t) {
  if (t % 3.2 > 2.6) return 0
  const s = t * 4.5
  return Math.pow(Math.abs(Math.sin(Math.PI * s)), 1.5) * (0.3 + 0.6 * hash(Math.floor(s)))
}

// Someone talking to her: phrases of uneven length with pauses between, as a
// microphone level. The pauses are what set off her listening nods.
function listenLevel(t) {
  const u = t % 5.3
  if (u > 4.4 || (u > 1.9 && u < 2.5)) return 0.03
  return 0.3 + 0.25 * Math.abs(Math.sin(t * 7.1)) * hash(Math.floor(t * 3))
}

const STATES = {
  idle:   { mode: 'work', listening: false, speaking: false, volume: 0 },
  rest:   { mode: 'rest', listening: false, speaking: false, volume: 0 },
  listen: { mode: 'work', listening: true,  speaking: false, volume: 0.4 },
  speak:  { mode: 'work', listening: false, speaking: true,  volume: 0.5 },
}

// ── Shots ────────────────────────────────────────────────────────────────────
// A shot is a length, the state she starts (and settles) in, and timed events:
// { t, state } switches stance, { t, gesture } fires a cue. t = 0 is the first
// filmed frame; the settle before it is not filmed.
function buildShots(durations) {
  const shots = []
  // A name plus L is the same gesture on the other hand (gestureNamed()).
  const base = (g) => (g in durations || !g.endsWith('L') ? g : g.slice(0, -1))
  const known = (g) => { if (!(base(g) in durations)) { console.error(`No gesture "${g}". Have: ${Object.keys(durations).join(', ')}`); process.exit(1) } return g }
  const gestures = flag('all-gestures') ? Object.keys(durations) : list('gesture').map(known)
  for (const g of gestures) {
    const start = opt('in', 'idle')
    if (!STATES[start]) { console.error(`No state "${start}".`); process.exit(1) }
    shots.push({ name: `gesture-${g}`, start, seconds: durations[base(g)] + 1, events: [{ t: 0, gesture: g }] })
  }
  for (const s of list('state')) {
    if (!STATES[s]) { console.error(`No state "${s}". Use ${Object.keys(STATES).join(', ')}.`); process.exit(1) }
    shots.push({ name: `state-${s}`, start: s, seconds: Number(opt('seconds', 6)), events: [] })
  }
  const tr = list('transition')
  if (tr.length) {
    for (const s of tr) if (!STATES[s]) { console.error(`No state "${s}".`); process.exit(1) }
    shots.push({ name: `transition-${tr.join('-')}`, start: tr[0], seconds: tr.length * 2, events: tr.slice(1).map((s, i) => ({ t: (i + 1) * 2, state: s })) })
  }
  const seq = list('sequence').map(known)
  if (seq.length) {
    shots.push({ name: `sequence-${seq.join('-')}`, start: 'idle', seconds: (seq.length - 1) * 0.8 + durations[base(seq.at(-1))] + 1, events: seq.map((g, i) => ({ t: i * 0.8, gesture: g })) })
  }
  return shots
}

// ── One shot, in a fresh page ────────────────────────────────────────────────
// A page per shot, so a shot films the same whichever others were asked for:
// same random stream, no gesture left over from the one before.
async function openLab(browser) {
  const context = await browser.newContext({ viewport: { width: W, height: H } })
  const page = await context.newPage()
  page.on('pageerror', (e) => console.error('  page error:', e.message))
  await page.clock.install({ time: 0 })
  await page.clock.pauseAt(1000)
  const u = new URL(url)
  u.searchParams.set('w', W); u.searchParams.set('h', H)
  u.searchParams.set('seed', opt('seed', '1')); u.searchParams.set('zoom', opt('zoom', '0.8'))
  u.searchParams.set('offset', opt('offset', '0'))
  if (opt('quality', 'full') === 'light') u.searchParams.set('quality', 'light')
  await page.goto(u.href)
  // Polled from here: the page's own timers are stopped.
  const deadline = Date.now() + 120_000
  for (;;) {
    const st = await page.evaluate(() => window.__lab ? { ready: window.__lab.isReady, error: window.__lab.error() } : null)
    if (st?.ready) break
    if (st?.error) throw new Error(`The avatar did not load: ${st.error}`)
    if (Date.now() > deadline) throw new Error('The avatar did not load within 2 minutes. Is client/public/miku-nt.vrm there?')
    await new Promise(r => setTimeout(r, 150))
  }
  await page.evaluate(() => window.__lab.freeze())
  return { context, page }
}

async function film(browser, shot) {
  const { context, page } = await openLab(browser)
  const total = Math.round(shot.seconds * FPS) + 1            // filmed frames, t = 0 … seconds
  const settle = Math.round(SETTLE_S * FPS)
  const picked = new Map()                                     // frame → column
  // --from T: the sheet covers T..end (the trace still covers everything).
  const first = Math.min(total - 2, Math.max(0, Math.round(Number(opt('from', 0)) * FPS)))
  for (let c = 0; c < cols; c++) picked.set(first + Math.round(c * (total - 1 - first) / (cols - 1)), c)

  await page.evaluate(([s, title, rows, n, cellW]) => {
    window.__lab.set(s)
    window.__lab.sheetBegin(title, rows, n, cellW)
  }, [STATES[shot.start], `${shot.name}   (${shot.seconds.toFixed(1)} s, rows: ${views.join(', ')})`, views.length, cols, Number(opt('cell', 240))])

  // --video: every filmed frame goes to ffmpeg as a JPEG, at the real rate.
  const videoPath = join(outDir, `${shot.name}.mp4`)
  const ff = video ? spawn('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'image2pipe', '-framerate', String(FPS), '-i', '-',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '20', '-movflags', '+faststart', videoPath], { stdio: ['pipe', 'inherit', 'inherit'] }) : null
  let state = shot.start
  let clockMs = 0
  const pending = [...shot.events].sort((a, b) => a.t - b.t)
  const frames = []
  for (let f = -settle; f < total; f++) {
    const t = f / FPS
    // The fake clock counts whole milliseconds; rounding the running total
    // keeps the average at exactly 30 fps (steps of 33, 33, 34).
    const want = Math.round((f + settle + 1) * 1000 / FPS)
    await page.clock.runFor(want - clockMs)
    clockMs = want

    const due = []
    while (pending.length && pending[0].t <= t + 1e-9) due.push(pending.shift())
    for (const e of due) if (e.state) state = e.state
    const col = f >= 0 ? picked.get(f) : undefined
    const bones = await page.evaluate(([events, mouth, snaps, label, volume]) => {
      const lab = window.__lab
      for (const e of events) {
        if (e.state) lab.set(e.state)
        if (e.gesture) lab.gesture(e.gesture)
      }
      lab.mouth(mouth)
      if (volume !== null) lab.set({ volume })
      // Only the frames that go on the sheet are drawn; the rest still animate.
      const b = lab.tick(false)
      for (const [yaw, row, c, name] of snaps) lab.snap(yaw, row, c, c === 0 ? `${name}  ${label}` : label)
      return b
    }, [
      due.map(e => ({ state: e.state ? STATES[e.state] : undefined, gesture: e.gesture })),
      state === 'speak' ? speechLevel(Math.max(0, t + SETTLE_S)) : null,
      col === undefined ? [] : views.map((v, row) => [VIEWS[v], row, col, v]),
      `${t.toFixed(2)}s`,
      state === 'listen' ? Number(listenLevel(Math.max(0, t + SETTLE_S)).toFixed(3)) : null,
    ])
    if (f >= 0) frames.push({ t: Number(t.toFixed(4)), ...bones })
    if (ff && f >= 0) {
      const jpg = await page.evaluate(() => window.__lab.frame())
      if (!ff.stdin.write(Buffer.from(jpg.split(',')[1], 'base64'))) await new Promise(r => ff.stdin.once('drain', r))
    }
  }
  if (ff) { ff.stdin.end(); await new Promise(r => ff.on('close', r)); console.log(`  video → ${videoPath}`) }

  const jpeg = await page.evaluate(() => window.__lab.sheetEnd())
  await context.close()
  const sheetPath = join(outDir, `${shot.name}.jpg`)
  writeFileSync(sheetPath, Buffer.from(jpeg.split(',')[1], 'base64'))
  return { sheetPath, frames }
}

// ── Trace summary ────────────────────────────────────────────────────────────
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const len = (a) => Math.hypot(a[0], a[1], a[2])
const BONES = ['head', 'chest', 'hips', 'shoulderL', 'shoulderR', 'elbowL', 'elbowR', 'handL', 'handR', 'tipL', 'tipR', 'kneeL', 'kneeR', 'footL', 'footR']
/** A foot within this of its lowest point in the shot counts as on the floor. */
const FLOOR_EPS = 0.02
const BODY_AXIS_R = 0.06
/** A forearm or hand this far inside a body capsule is through it, not resting on it. */
const CLIP_GATE = 0.035

function summarise(frames) {
  const dt = 1 / FPS
  const out = { peaks: {}, jump: { m: 0 }, feet: {}, hands: {} }
  for (const b of ['handL', 'handR', 'head', 'hips']) {
    let speed = { v: 0, t: 0 }, accel = { v: 0, t: 0 }
    for (let i = 1; i < frames.length; i++) {
      const v1 = sub(frames[i][b], frames[i - 1][b]).map(x => x / dt)
      if (len(v1) > speed.v) speed = { v: len(v1), t: frames[i].t }
      if (i > 1) {
        const v0 = sub(frames[i - 1][b], frames[i - 2][b]).map(x => x / dt)
        const a = len(sub(v1, v0)) / dt
        if (a > accel.v) accel = { v: a, t: frames[i].t }
      }
    }
    out.peaks[b] = { speed, accel }
  }
  for (const b of BONES) {
    for (let i = 1; i < frames.length; i++) {
      const m = len(sub(frames[i][b], frames[i - 1][b]))
      if (m > out.jump.m) out.jump = { m, bone: b, t: frames[i].t }
    }
  }
  for (const b of ['footL', 'footR']) {
    const floor = Math.min(...frames.map(f => f[b][1]))
    let slide = 0, lifted = 0
    for (let i = 1; i < frames.length; i++) {
      const p = frames[i][b], q = frames[i - 1][b]
      if (p[1] - floor > FLOOR_EPS) lifted++
      else if (q[1] - floor <= FLOOR_EPS) slide += Math.hypot(p[0] - q[0], p[2] - q[2])
    }
    out.feet[b] = { slide, lifted: lifted * dt }
  }
  // Hand through the body, roughly: the body is a 6 cm rod from hips to chest
  // (straight down below the hips), and a wrist inside it below chest height
  // is counted. A hand resting ON the chest or hip reads well outside this.
  let minH = { y: Infinity }
  let through = { frames: 0 }
  for (const f of frames) {
    for (const b of ['handL', 'handR']) {
      const [x, y, z] = f[b]
      if (y < minH.y) minH = { y, hand: b, t: f.t }
      if (y >= f.chest[1]) continue
      const k = Math.min(1, Math.max(0, (y - f.hips[1]) / Math.max(1e-6, f.chest[1] - f.hips[1])))
      const d = Math.hypot(x - (f.hips[0] + (f.chest[0] - f.hips[0]) * k), z - (f.hips[2] + (f.chest[2] - f.hips[2]) * k))
      if (d < BODY_AXIS_R) { through.frames++; through.first ??= f.t; through.hand ??= b; through.closest = Math.min(through.closest ?? 1, d) }
    }
  }
  out.hands = { min: minH, through }
  // Forearms and hands inside the body capsules (clip() in avatarLab.tsx):
  // the deepest moment per part, and how long it lasted over the gate.
  out.clip = {}
  for (const part of ['torso', 'head', 'skirt', 'arms']) {
    let worst = { m: 0, t: 0 }, over = 0
    for (const f of frames) {
      const m = f.clip?.[part] ?? 0
      if (m > worst.m) worst = { m, t: f.t }
      if (m > CLIP_GATE) over++
    }
    out.clip[part] = { ...worst, seconds: over * dt }
  }
  return out
}

function printSummary(s) {
  const at = (p, unit) => `${p.v.toFixed(2)} ${unit} @ ${p.t.toFixed(2)}s`
  for (const [b, p] of Object.entries(s.peaks)) {
    console.log(`    ${b.padEnd(6)} peak speed ${at(p.speed, 'm/s').padEnd(22)} peak accel ${at(p.accel, 'm/s²')}`)
  }
  console.log(`    largest one-frame jump: ${(s.jump.m * 100).toFixed(1)} cm (${s.jump.bone} @ ${s.jump.t?.toFixed(2)}s)`)
  for (const [b, f] of Object.entries(s.feet)) {
    console.log(`    ${b} slid ${(f.slide * 100).toFixed(1)} cm on the floor${f.lifted ? `, off the floor ${f.lifted.toFixed(2)} s` : ''}`)
  }
  const { min, through } = s.hands
  console.log(`    lowest hand: ${min.y.toFixed(2)} m (${min.hand} @ ${min.t.toFixed(2)}s)`)
  console.log(through.frames
    ? `    HAND THROUGH BODY? ${through.hand} within ${(through.closest * 100).toFixed(1)} cm of the body axis below the chest, ${through.frames} frames from ${through.first.toFixed(2)}s`
    : '    no hand within 6 cm of the body axis below the chest')
  for (const [part, c] of Object.entries(s.clip ?? {})) {
    if (c.m > 0.005) console.log(`    ${c.m > CLIP_GATE ? 'CLIP' : 'touch'} ${part.padEnd(5)} ${(c.m * 100).toFixed(1)} cm deep @ ${c.t.toFixed(2)}s${c.seconds ? `, over the gate for ${c.seconds.toFixed(2)} s` : ''}`)
  }
}

// ── Main ─────────────────────────────────────────────────────────────────────
mkdirSync(outDir, { recursive: true })
const browser = await chromium.launch()
try {
  const first = await openLab(browser).catch((e) => {
    console.error(`${e.message}\nStart the dev server first: cd client && npm run dev   (lab page: ${url})`)
    process.exit(1)
  })
  const durations = await first.page.evaluate(() => window.__lab.gestures())
  await first.context.close()
  const shots = buildShots(durations)
  if (!shots.length) { console.error('Nothing to film. Try --gesture wave (see --help).'); process.exit(1) }

  const began = Date.now()
  for (const shot of shots) {
    const t0 = Date.now()
    const { sheetPath, frames } = await film(browser, shot)
    console.log(`${shot.name}: ${frames.length} frames in ${((Date.now() - t0) / 1000).toFixed(1)} s → ${sheetPath}`)
    if (trace) {
      const summary = summarise(frames)
      const tracePath = join(outDir, `${shot.name}.trace.json`)
      writeFileSync(tracePath, JSON.stringify({ shot: shot.name, fps: FPS, seconds: shot.seconds, events: shot.events, summary, frames }))
      console.log(`  trace → ${tracePath}`)
      printSummary(summary)
    }
  }
  console.log(`${shots.length} shot${shots.length === 1 ? '' : 's'} in ${((Date.now() - began) / 1000).toFixed(1)} s`)
} finally {
  await browser.close()
}
