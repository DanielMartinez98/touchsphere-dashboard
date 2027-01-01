/**
 * Model comparisons — the client half of server/src/image-compare.ts.
 *
 * One list of boards, fetched once and then kept current by the
 * `image-compare` SSE frame the server sends whenever a board changes (a
 * cell lands, a pick is made). The frame is the whole board, so applying it
 * is a replace by id; a deleted board arrives as `{ id, deleted: true }`.
 */
import { useCallback, useEffect, useState } from 'react'
import { onServerEvent } from './useServerEvents'
import type { Orientation } from './useImages'

export type CellStatus = 'pending' | 'queued' | 'running' | 'ready' | 'failed' | 'cancelled'

export interface CompareStyle { id: string; label: string; letter: string }
export interface CompareRow { prompt: number; seed: number }
export interface CompareCell {
  id: string
  row: number
  style: string
  status: CellStatus
  jobId?: string
  imageId?: string
  /** A clip's video file, on a video board. */
  video?: string
  drawn?: string
  error?: string
  ms?: number
}
export type BoardKind = 'picture' | 'video' | 'text-video'

export interface Comparison {
  id: string
  /** 'video' compares animators on one picture, 'text-video' video models on
   *  words alone. Absent means pictures. */
  kind?: BoardKind
  /** A video board's first frame (a gallery id) and clip length. */
  source?: string
  seconds?: number
  name: string
  createdAt: number
  updatedAt: number
  prompts: string[]
  rows: CompareRow[]
  styles: CompareStyle[]
  cells: CompareCell[]
  orientation: Orientation
  width: number
  height: number
  improve: boolean
  promptOption?: string
  blind: boolean
  revealed: boolean
  picks: Record<string, string>
  status: 'running' | 'paused' | 'done' | 'cancelled'
  estimateMs: number
}

export interface CompareRequest {
  kind?: BoardKind
  source?: string
  seconds?: number
  prompts: string[]
  styles: string[]
  seeds: number
  orientation: Orientation
  width: number
  height: number
  improve: boolean
  promptOption?: string
  blind: boolean
  name?: string
}

async function call<T>(path: string, method = 'POST', body?: unknown): Promise<T> {
  const res = await fetch(`/api/image/compare${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  const j = await res.json().catch(() => ({})) as T & { error?: string }
  if (!res.ok) throw new Error(j.error ?? `HTTP ${res.status}`)
  return j
}

export const cellUrl = (c: CompareCell): string | null => c.imageId ? `/api/image/file/${c.imageId}.png` : null
/** A clip cell's video; its `cellUrl` is then the poster (the first frame). */
export const cellVideoUrl = (c: CompareCell): string | null => c.video ? `/api/image/file/${c.video}` : null
/** A board of clips, from a picture or from words. */
export const isVideoBoard = (b: Comparison): boolean => b.kind === 'video' || b.kind === 'text-video'
export const boardKind = (b: Comparison): BoardKind => b.kind ?? 'picture'

/** Wins per style across the rows that have a pick, most first. */
export function tally(b: Comparison): { style: CompareStyle; wins: number }[] {
  const wins = new Map<string, number>()
  for (const s of Object.values(b.picks)) wins.set(s, (wins.get(s) ?? 0) + 1)
  return b.styles
    .map(style => ({ style, wins: wins.get(style.id) ?? 0 }))
    .sort((x, y) => y.wins - x.wins || x.style.letter.localeCompare(y.style.letter))
}

export function progress(b: Comparison): { done: number; total: number; failed: number; drawing: number } {
  let done = 0, failed = 0, drawing = 0
  for (const c of b.cells) {
    if (c.status === 'ready') done++
    else if (c.status === 'failed' || c.status === 'cancelled') failed++
    else if (c.status === 'queued' || c.status === 'running') drawing++
  }
  return { done, total: b.cells.length, failed, drawing }
}

/** Time left, from the board's own estimate scaled by what is still to draw. */
export function remainingMs(b: Comparison): number {
  const { done, total, failed } = progress(b)
  if (total === 0) return 0
  return Math.round(b.estimateMs * (total - done - failed) / total)
}

export function useCompare(active: boolean) {
  const [boards, setBoards] = useState<Comparison[]>([])
  const [loaded, setLoaded] = useState(false)

  useEffect(() => {
    if (!active) return
    let cancelled = false
    fetch('/api/image/compare')
      .then(r => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((j: { boards?: Comparison[] }) => { if (!cancelled) { setBoards(j.boards ?? []); setLoaded(true) } })
      .catch(() => { if (!cancelled) setLoaded(true) })
    const off = onServerEvent('image-compare', data => {
      const d = data as (Comparison & { deleted?: boolean }) | null
      if (!d || typeof d.id !== 'string') return
      setBoards(prev => {
        if (d.deleted) return prev.filter(b => b.id !== d.id)
        const i = prev.findIndex(b => b.id === d.id)
        if (i < 0) return [d, ...prev]
        const next = [...prev]
        next[i] = d
        return next
      })
    })
    return () => { cancelled = true; off() }
  }, [active])

  // Every action answers with the board; applying it at once means a tap
  // changes the screen before its own SSE frame arrives.
  const apply = useCallback((b: Comparison) => {
    setBoards(prev => {
      const i = prev.findIndex(x => x.id === b.id)
      if (i < 0) return [b, ...prev]
      const next = [...prev]
      next[i] = b
      return next
    })
    return b
  }, [])

  return {
    boards, loaded,
    create: useCallback(async (req: CompareRequest) => apply(await call<Comparison>('', 'POST', req)), [apply]),
    estimate: useCallback(async (styles: string[], pictures: number, improve: boolean) =>
      (await call<{ ms: number }>('/estimate', 'POST', { styles, pictures, improve })).ms, []),
    pick: useCallback(async (id: string, row: number, style: string | null) =>
      apply(await call<Comparison>(`/${id}/pick`, 'POST', { row, style })), [apply]),
    reveal: useCallback(async (id: string, revealed: boolean) =>
      apply(await call<Comparison>(`/${id}/reveal`, 'POST', { revealed })), [apply]),
    stop: useCallback(async (id: string) => apply(await call<Comparison>(`/${id}/stop`)), [apply]),
    resume: useCallback(async (id: string) => apply(await call<Comparison>(`/${id}/resume`)), [apply]),
    addStyles: useCallback(async (id: string, styles: string[]) =>
      apply(await call<Comparison>(`/${id}/styles`, 'POST', { styles })), [apply]),
    rename: useCallback(async (id: string, name: string) =>
      apply(await call<Comparison>(`/${id}/name`, 'POST', { name })), [apply]),
    remove: useCallback(async (id: string) => {
      setBoards(prev => prev.filter(b => b.id !== id))
      await call(`/${id}`, 'DELETE')
    }, []),
  }
}
