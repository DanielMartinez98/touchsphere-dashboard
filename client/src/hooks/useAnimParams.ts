// The animator's saved knobs for one style, and what a clip costs at them.
// Shared by the Animate sheet, whose button says how long the clip will take,
// and its Settings, which change that number.

import { useCallback, useEffect, useState } from 'react'
import { DEFAULT_PARAMS, type AnimDefaults, type ImageParams, type ParamsResponse } from './useImages'

/**
 * Only this sheet's knobs back to Auto. Not the server's `reset`, which would
 * also forget this style's negative and prefix overrides from Settings → Prompts.
 */
export const ANIM_RESET: Partial<ImageParams> = {
  steps: 0, highSteps: 0, cfg: 0, shift: 0, videoRes: 0, shotSeconds: 0,
  sampler: '', scheduler: '', seedMode: 'random',
}

const FALLBACK: AnimDefaults = {
  steps: 8, highSteps: 3, cfg: 1, shift: 5, sampler: 'euler', scheduler: 'simple', res: 768, shotSeconds: 5,
}

/** The settings in effect: saved values over the graph's own. Mirrors animSettings() on the server. */
export function effectiveAnim(p: ImageParams, d: AnimDefaults) {
  const steps = (p.steps ?? 0) > 0 ? Math.max(2, p.steps) : d.steps
  const autoHigh = Math.round(steps * d.highSteps / Math.max(1, d.steps))
  return {
    steps,
    highSteps: Math.max(1, Math.min(steps - 1, (p.highSteps ?? 0) > 0 ? p.highSteps! : autoHigh)),
    cfg:       (p.cfg ?? 0) > 0 ? p.cfg : d.cfg,
    shift:     (p.shift ?? 0) > 0 ? p.shift! : d.shift,
    sampler:   p.sampler || d.sampler,
    scheduler: p.scheduler || d.scheduler,
    res:       (p.videoRes ?? 0) > 0 ? p.videoRes! : d.res,
    shot:      (p.shotSeconds ?? 0) > 0 ? p.shotSeconds! : d.shotSeconds,
  }
}

/** True for a MiniMax H3 animator (one pass, with sound, no cfg / shift / expert switch). */
export function isH3(style: string): boolean {
  return style.startsWith('wf:minimax-h3')
}

/** True for a Kandinsky 6 animator (one pass, with sound, 2 to 5 s at 24 fps). */
export function isKandinsky(style: string): boolean {
  return style.startsWith('wf:kandinsky6')
}

/** One pass with sound: no motion-step switch or shift. */
export function isOnePass(style: string): boolean {
  return isH3(style) || isKandinsky(style)
}

/** The lengths a model offers, in seconds. */
export function clipLengths(style: string): number[] {
  if (isKandinsky(style)) return [2, 3, 4, 5]
  if (isH3(style)) return [4, 5, 8, 10]
  return [3, 5, 10, 15, 20]
}

/** A length another model offered, snapped to the nearest this one has. */
export function snapLength(style: string, seconds: number): number {
  const l = clipLengths(style)
  return l.includes(seconds) ? seconds : l.reduce((a, b) => (Math.abs(b - seconds) < Math.abs(a - seconds) ? b : a))
}

export function animatorLabel(id: string): string {
  if (id === 'wf:anisora-v3.2') return 'AniSora'
  if (id === 'wf:minimax-h3') return 'MiniMax H3'
  if (id === 'wf:minimax-h3-turbo') return 'H3 Turbo'
  if (id === 'wf:minimax-h3-fast') return 'FastH3'
  if (id === 'wf:minimax-h3-dasiwa') return 'DaSiWa'
  if (id === 'wf:minimax-h3-eros') return '10Eros-Max'
  if (id === 'wf:kandinsky6-pro') return 'Kandinsky 6 Pro'
  if (id === 'wf:kandinsky6-lite') return 'Kandinsky 6 Lite'
  return id.replace(/^wf:/, '')
}

/** Kandinsky's measured minutes per 5 s at 864×480 and 10 steps. Mirrors the server. */
const K6_MINUTES = { pro: 14, lite: 3 }

/** H3's measured time: 2.5 min of loading plus 0.39 min a step for 5 s at 768×1120. Mirrors the server. */
const H3_FIXED_MINUTES = 2.5
const H3_MINUTES_PER_STEP = 0.39

/** Minutes for a clip, from the measured 10 min per 5 s at the defaults. Mirrors animCost(). */
export function animMinutes(e: ReturnType<typeof effectiveAnim>, seconds: number, style = ''): number {
  const pixels = (e.res * e.res * 1.5) / (768 * 1152)
  if (isKandinsky(style)) {
    const k = K6_MINUTES[style.includes('lite') ? 'lite' : 'pro']
    return Math.max(1, Math.round(k * (e.steps / 10) * (e.res * e.res * 1.5) / (864 * 480) * seconds / 5))
  }
  if (isH3(style)) return Math.max(1, Math.round(H3_FIXED_MINUTES + H3_MINUTES_PER_STEP * e.steps * (pixels * 1152 / 1120) * Math.max(4, seconds) / 5))
  return Math.max(1, Math.round(10 * (e.steps / 8) * pixels * (e.cfg > 1 ? 2 : 1) * seconds / 5))
}

export interface AnimParams {
  p: ImageParams
  d: AnimDefaults
  samplers: string[]
  schedulers: string[]
  save: (patch: Partial<ImageParams>) => Promise<void>
}

/** '' reads nothing: no animator is installed, or the sheet has not been opened. */
export function useAnimParams(style: string): AnimParams {
  const [p, setP] = useState<ImageParams>(DEFAULT_PARAMS)
  const [d, setD] = useState<AnimDefaults>(FALLBACK)
  const [samplers, setSamplers] = useState<string[]>([])
  const [schedulers, setSchedulers] = useState<string[]>([])

  // Cancelled guard: a style switch while the first answer is in flight must
  // not leave the sheet describing (and then saving against) the other style.
  useEffect(() => {
    if (!style) return
    let on = true
    fetch(`/api/image/params?style=${encodeURIComponent(style)}`)
      .then(r => r.json() as Promise<ParamsResponse>)
      .then(j => {
        if (!on) return
        setP({ ...DEFAULT_PARAMS, ...(j.values ?? {}) })
        if (j.anim?.defaults) setD(j.anim.defaults)
        setSamplers(j.anim?.samplers ?? [])
        setSchedulers(j.anim?.schedulers ?? [])
      })
      .catch(() => { /* the defaults stand; a save will report itself */ })
    return () => { on = false }
  }, [style])

  // Optimistic, then the server's normalized answer wins (the Advanced panel's shape).
  const save = useCallback(async (patch: Partial<ImageParams>) => {
    setP(prev => ({ ...prev, ...patch }))
    try {
      const res = await fetch('/api/image/params', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ style, ...patch }),
      })
      const j = await res.json() as ParamsResponse
      if (j.values) setP({ ...DEFAULT_PARAMS, ...j.values })
    } catch { /* kept locally; the next open reloads the truth */ }
  }, [style])

  return { p, d, samplers, schedulers, save }
}
