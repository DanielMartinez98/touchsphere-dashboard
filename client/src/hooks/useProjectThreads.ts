// The project threads that are not resolved, as the server has them
// (/api/agents/threads): the pieces of work in a Claude project that are still
// open, whichever of them is working, waiting for an answer, ready to be
// looked at, or finished and never resolved. The same list carries the
// claude.ai/code sessions that are not archived (`kind: 'cloud'`).
//
// The server cannot ask Claude for this list. A cloud session pushes it, and a
// thread whose own session reports keeps its row current in between, so the
// view says when a whole list last arrived (`listAt`) and the screen says so
// too: a list from yesterday is not what is true now.
//
// One GET, then the `agents-threads` SSE frame, which carries the whole view
// (a handful of rows, and it changes a few times an hour).

import { useCallback, useEffect, useState } from 'react'
import { onServerEvent } from './useServerEvents'
import { api, type ThreadsView } from './useAgents'

export interface ProjectThreadsState {
  view: ThreadsView | null
  error: string | null
  /** Take one off the list by hand. Resolves when the server has done it, throws its sentence when it refuses. */
  remove: (id: string) => Promise<void>
}

const clean = (v: Partial<ThreadsView> | null): ThreadsView => ({
  threads: Array.isArray(v?.threads) ? v.threads : [],
  ...(v?.listAt ? { listAt: v.listAt } : {}),
  ...(v?.cloudAt ? { cloudAt: v.cloudAt } : {}),
  ...(v?.heardAt ? { heardAt: v.heardAt } : {}),
})

export function useProjectThreads(): ProjectThreadsState {
  const [view, setView] = useState<ThreadsView | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    const load = () => api<Partial<ThreadsView>>('/api/agents/threads')
      .then(v => { if (!cancelled) { setView(clean(v)); setError(null) } })
      .catch((e: Error) => { if (!cancelled) setError(e.message) })
    void load()
    const off = onServerEvent('agents-threads', (d: unknown) => { setView(clean((d ?? null) as Partial<ThreadsView> | null)); setError(null) })
    const vis = () => { if (document.visibilityState === 'visible') void load() }
    document.addEventListener('visibilitychange', vis)
    return () => { cancelled = true; off(); document.removeEventListener('visibilitychange', vis) }
  }, [])

  const remove = useCallback(async (id: string) => {
    await api(`/api/agents/threads/${encodeURIComponent(id)}`, { method: 'DELETE' })
    setView(v => v && { ...v, threads: v.threads.filter(t => t.id !== id) })
  }, [])

  return { view, error, remove }
}
