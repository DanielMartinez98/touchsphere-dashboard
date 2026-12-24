// A comparison board as one picture: the prompt at the top, then each row's
// pictures side by side, each labelled with its letter and (when shown) its
// model, the row's pick marked. The same sheet that used to be made by hand on
// the GPU box, drawn here on a canvas from the pictures already on screen.

import { cellUrl, type Comparison } from '../../../hooks/useCompare'

const COL_W = 360
const PAD = 24
const GAP = 14
const CAPTION = 44

function load(url: string): Promise<HTMLImageElement | null> {
  return new Promise(resolve => {
    const img = new Image()
    img.onload = () => resolve(img)
    img.onerror = () => resolve(null)
    img.src = url
  })
}

function wrap(ctx: CanvasRenderingContext2D, text: string, width: number): string[] {
  const words = text.split(/\s+/)
  const lines: string[] = []
  let line = ''
  for (const w of words) {
    const t = line ? `${line} ${w}` : w
    if (ctx.measureText(t).width > width && line) { lines.push(line); line = w } else line = t
  }
  if (line) lines.push(line)
  return lines.slice(0, 4)
}

export async function renderSheet(b: Comparison, names: boolean): Promise<Blob> {
  const cols = b.styles.length
  const cellH = Math.round(COL_W * (b.height / Math.max(1, b.width)))
  const width = PAD * 2 + cols * COL_W + (cols - 1) * GAP
  const measure = document.createElement('canvas').getContext('2d')!
  measure.font = '600 26px system-ui, sans-serif'
  // One block per prompt: its text, then one line of pictures per seed.
  const blocks = b.prompts.map((p, pi) => ({
    lines: wrap(measure, b.prompts.length > 1 ? `${pi + 1}. ${p}` : p, width - PAD * 2),
    rows: b.rows.map((r, ri) => ({ r, ri })).filter(x => x.r.prompt === pi),
  }))
  const height = PAD + blocks.reduce((h, bl) => h + bl.lines.length * 34 + 14 + bl.rows.length * (cellH + CAPTION + GAP), 0) + PAD
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')!
  ctx.fillStyle = '#111114'
  ctx.fillRect(0, 0, width, height)
  const pics = new Map<string, HTMLImageElement | null>()
  await Promise.all(b.cells.map(async c => { const u = cellUrl(c); if (u) pics.set(c.id, await load(u)) }))

  let y = PAD
  for (const bl of blocks) {
    ctx.fillStyle = '#ffffff'
    ctx.font = '600 26px system-ui, sans-serif'
    for (const l of bl.lines) { ctx.fillText(l, PAD, y + 26); y += 34 }
    y += 14
    for (const { ri } of bl.rows) {
      b.styles.forEach((st, si) => {
        const x = PAD + si * (COL_W + GAP)
        const c = b.cells.find(cc => cc.row === ri && cc.style === st.id)
        const img = c ? pics.get(c.id) : null
        ctx.fillStyle = '#26262b'
        ctx.fillRect(x, y, COL_W, cellH)
        if (img) ctx.drawImage(img, x, y, COL_W, cellH)
        const picked = b.picks[String(ri)] === st.id
        if (picked) { ctx.strokeStyle = '#f472b6'; ctx.lineWidth = 6; ctx.strokeRect(x + 3, y + 3, COL_W - 6, cellH - 6) }
        ctx.fillStyle = picked ? '#f472b6' : '#ffffff'
        ctx.font = '700 24px system-ui, sans-serif'
        const label = names ? `${st.letter} · ${st.label}` : `${st.letter}`
        let text = picked ? `★ ${label}` : label
        while (ctx.measureText(text).width > COL_W && text.length > 4) text = `${text.slice(0, -2)}…`
        ctx.fillText(text, x, y + cellH + 32)
      })
      y += cellH + CAPTION + GAP
    }
  }
  return new Promise((resolve, reject) => canvas.toBlob(bl => (bl ? resolve(bl) : reject(new Error('could not draw the sheet'))), 'image/png'))
}
