// Bars for the forecast: one group of bars per month, side by side or stacked.
// Like LineChart there is no hover on a touchscreen, so a tap or a drag picks
// a month and the legend underneath reads it out. Months already gone are
// solid; months ahead are lighter, after a dashed "today" rule, and a bar may
// carry a thin whisker for its likely range.

import { useLayoutEffect, useRef, useState } from 'react'
import type { ChartPoint } from './parts'

export interface BarSeries {
  key:    string
  label:  string
  color:  string
  values: (number | null)[]
  /** A likely range per point, drawn as a whisker over the bar (side-by-side bars only). */
  lo?:    (number | null)[]
  hi?:    (number | null)[]
  /** Drawn as a line with dots over the bars instead of a bar (e.g. what is left). */
  line?:  boolean
}

function niceStep(span: number): number {
  if (span <= 0) return 1
  const raw = span / 4
  const p = Math.pow(10, Math.floor(Math.log10(raw)))
  const n = raw / p
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * p
}

export function BarChart({ points, series, stacked, format, divider, unit = 'month' }: {
  points:   ChartPoint[]
  series:   BarSeries[]
  stacked?: boolean
  format:   (v: number) => string
  /** The index of the first point that is a forecast; a "today" rule is drawn before it. */
  divider?: number
  unit?:    string
}) {
  const box = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  const [picked, setPicked] = useState<number | null>(null)
  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    setWidth(el.clientWidth)
    const ro = new ResizeObserver(() => setWidth(el.clientWidth))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const n = points.length
  const bars = series.filter(s => !s.line)
  const lines = series.filter(s => s.line)
  const height = width >= 520 ? 260 : 220
  const padL = 6, padR = 6, padT = 14, padB = 4
  const plotW = Math.max(1, width - padL - padR), plotH = height - padT - padB

  // The scale covers stacks or single bars, whiskers and lines, and zero.
  let hi = 0, lo = 0
  for (let i = 0; i < n; i++) {
    if (stacked) {
      let pos = 0, neg = 0
      for (const s of bars) { const v = s.values[i] ?? 0; if (v >= 0) pos += v; else neg += v }
      hi = Math.max(hi, pos); lo = Math.min(lo, neg)
    } else {
      for (const s of bars) { hi = Math.max(hi, s.values[i] ?? 0, s.hi?.[i] ?? 0); lo = Math.min(lo, s.values[i] ?? 0, s.lo?.[i] ?? 0) }
    }
    for (const s of lines) { const v = s.values[i]; if (v !== null && v !== undefined) { hi = Math.max(hi, v); lo = Math.min(lo, v) } }
  }
  const step = niceStep(hi - lo)
  const top = Math.max(step, Math.ceil(hi / step) * step)
  const bottom = lo < 0 ? Math.floor(lo / step) * step : 0
  const y = (v: number) => padT + plotH - ((v - bottom) / (top - bottom)) * plotH
  const slot = plotW / Math.max(1, n)
  const gap = Math.min(10, slot * 0.22)
  const groupW = slot - gap
  const cx = (i: number) => padL + slot * i + slot / 2
  const filled = (i: number) => series.some(s => s.values[i] !== null && s.values[i] !== undefined && s.values[i] !== 0)
  // Start on the first month ahead that has something to read.
  const first = (() => { for (let i = divider ?? n - 1; i < n; i++) if (filled(i)) return i; return n - 1 })()
  const at = picked ?? first
  const ticks: number[] = []
  for (let v = bottom; v <= top + step / 2; v += step) ticks.push(v)
  const labelEvery = Math.max(1, Math.ceil(n / Math.max(1, Math.floor(plotW / 46))))

  const pick = (e: React.PointerEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect()
    const i = Math.floor((e.clientX - rect.left - padL) / slot)
    setPicked(Math.max(0, Math.min(n - 1, i)))
  }
  const totalAt = (i: number) => bars.reduce((t, s) => t + (s.values[i] ?? 0), 0)

  return (
    <div ref={box}>
      <div className="flex items-baseline justify-between gap-3 flex-wrap">
        <div className="text-[13px] text-white/60">
          <span className="text-white/90 font-semibold">{points[at]?.long ?? ''}</span>
          {stacked && bars.length > 1 && <span className="tabular-nums"> · {format(totalAt(at))} in all</span>}
        </div>
        {n > 1 && <span className="text-[12px] text-white/35">Tap or drag the chart to read another {unit}</span>}
      </div>
      {width > 0 && n > 0 && (
        <svg width={width} height={height} className="block mt-2 select-none" style={{ touchAction: 'pan-y' }}
          onPointerDown={pick} onPointerMove={e => { if (e.buttons || e.pointerType !== 'mouse') pick(e) }} role="img"
          aria-label={`${series.map(s => s.label).join(', ')} over ${n} ${unit}s`}>
          {ticks.map(v => (
            <line key={v} x1={padL} x2={width - padR} y1={y(v)} y2={y(v)} stroke={v === 0 ? 'rgba(255,255,255,0.25)' : 'rgba(255,255,255,0.08)'} strokeWidth={1} />
          ))}
          <rect x={padL + slot * at} y={padT} width={slot} height={plotH} fill="rgba(255,255,255,0.06)" rx={6} />
          {divider !== undefined && divider > 0 && divider < n && (
            <g>
              <line x1={padL + slot * divider} x2={padL + slot * divider} y1={padT - 6} y2={padT + plotH} stroke="rgba(255,255,255,0.55)" strokeDasharray="3 4" strokeWidth={1.5} />
              <text x={padL + slot * divider + 4} y={padT + 2} fontSize={11} fill="rgba(255,255,255,0.75)" stroke="#121314" strokeWidth={4} style={{ paintOrder: 'stroke' }}>today →</text>
            </g>
          )}
          {points.map((p, i) => {
            const ahead = divider !== undefined && i >= divider
            const op = ahead ? 0.62 : 1
            if (stacked) {
              let pos = 0, neg = 0
              return (
                <g key={p.key} opacity={op}>
                  {bars.map(s => {
                    const v = s.values[i] ?? 0
                    if (!v) return null
                    const from = v >= 0 ? pos : neg
                    const to = from + v
                    if (v >= 0) pos = to; else neg = to
                    return <rect key={s.key} x={cx(i) - groupW / 2} width={groupW} y={Math.min(y(from), y(to))} height={Math.max(1, Math.abs(y(from) - y(to)))} fill={s.color} />
                  })}
                </g>
              )
            }
            return (
              <g key={p.key}>
                {bars.filter(s => s.values[i] !== null && s.values[i] !== undefined).map((s, k, here) => {
                  const v = s.values[i]!
                  const barW = groupW / Math.max(1, here.length)
                  const x = cx(i) - groupW / 2 + barW * k
                  const l = s.lo?.[i], h = s.hi?.[i]
                  return (
                    <g key={s.key}>
                      <rect x={x + 0.5} width={Math.max(1, barW - 1)} y={Math.min(y(0), y(v))} height={Math.max(1, Math.abs(y(v) - y(0)))} rx={Math.min(3, barW / 4)} fill={s.color} opacity={op} />
                      {l !== null && l !== undefined && h !== null && h !== undefined && barW >= 4 && (
                        <g stroke="rgba(255,255,255,0.75)" strokeWidth={1.25}>
                          <line x1={x + barW / 2} x2={x + barW / 2} y1={y(h)} y2={y(l)} />
                          <line x1={x + barW / 2 - Math.min(4, barW / 3)} x2={x + barW / 2 + Math.min(4, barW / 3)} y1={y(h)} y2={y(h)} />
                          <line x1={x + barW / 2 - Math.min(4, barW / 3)} x2={x + barW / 2 + Math.min(4, barW / 3)} y1={y(l)} y2={y(l)} />
                        </g>
                      )}
                    </g>
                  )
                })}
              </g>
            )
          })}
          {lines.map(s => {
            let d = '', pen = false
            s.values.forEach((v, i) => {
              if (v === null || v === undefined) { pen = false; return }
              d += `${pen ? 'L' : 'M'}${cx(i).toFixed(1)} ${y(v).toFixed(1)}`; pen = true
            })
            return (
              <g key={s.key}>
                <path d={d} fill="none" stroke={s.color} strokeWidth={2.5} strokeLinejoin="round" />
                {s.values.map((v, i) => v === null || v === undefined ? null : <circle key={i} cx={cx(i)} cy={y(v)} r={i === at ? 5 : 3.5} fill={s.color} stroke="#17181a" strokeWidth={2} />)}
              </g>
            )
          })}
          {ticks.slice(1).map(v => (
            <text key={v} x={padL} y={y(v) - 4} fontSize={11} fill="rgba(255,255,255,0.55)" stroke="#121314" strokeWidth={4} style={{ paintOrder: 'stroke' }}>{format(v)}</text>
          ))}
        </svg>
      )}
      <div className="relative h-5 mt-1 text-[11px] text-white/40">
        {points.map((p, i) => (i % labelEvery === 0 || i === at) && (
          <span key={p.key} className={`absolute top-0 whitespace-nowrap -translate-x-1/2 ${i === at ? 'text-white/80' : ''}`}
            style={{ left: `${((padL + slot * i + slot / 2) / Math.max(1, width)) * 100}%` }}>{p.label}</span>
        ))}
      </div>
      <div className="grid gap-1.5 mt-2" style={{ gridTemplateColumns: width < 440 ? '1fr' : 'repeat(auto-fill, minmax(230px, 1fr))' }}>
        {series.map(s => {
          const v = s.values[at]
          const l = s.lo?.[at], h = s.hi?.[at]
          return (
            <div key={s.key} className="min-h-10 px-3 py-1.5 rounded-xl border bg-white/[0.04] border-white/8 flex items-center gap-2">
              <span className={`shrink-0 ${s.line ? 'w-4 h-[3px] rounded-full' : 'w-3 h-3 rounded-[3px]'}`} style={{ background: s.color }} />
              <span className="flex-1 min-w-0 truncate text-[13px] text-white/75">{s.label}</span>
              <span className="text-right shrink-0 leading-tight">
                <span className="block text-[14px] font-semibold text-white tabular-nums">{v === null || v === undefined ? '—' : format(v)}</span>
                {l != null && h != null && <span className="block text-[11px] text-white/45 tabular-nums">{format(l)} – {format(h)}</span>}
              </span>
            </div>
          )
        })}
      </div>
    </div>
  )
}
