// Every conversation on each computer, as that computer's own list has it
// (/api/agents/conversations): the Claude app's sidebar plus the ones started
// in a terminal, whether or not one is open right now. The board (useAgents)
// only knows a session while it runs.
//
// Each computer's helper posts its whole list when it changes, so there is one
// GET and then the `agents-conversations` SSE frame, which carries ONE
// computer's list (or says that computer is gone).

import { useEffect, useState } from 'react'
import { onServerEvent } from './useServerEvents'
import { api, type ConversationsView, type MachineConversations } from './useAgents'

export interface ConversationsState {
  machines: MachineConversations[]
  /** false until the first answer: nothing is drawn before that, so the section does not flash "none". */
  loaded: boolean
}

/** A conversation's key on the board and in the conversation log: its computer, then the session's id. */
export const conversationKey = (machine: string, id: string) => `${machine}:${id}`

/** The keys of every listed conversation: "Ended in the last day" leaves those to the conversations section. */
export const conversationKeys = (conv: ConversationsState): string[] =>
  conv.machines.flatMap(m => m.rows.map(c => conversationKey(m.machine, c.id)))

const cleanOne = (m: Partial<MachineConversations> | null | undefined): MachineConversations | null =>
  m && typeof m.machine === 'string'
    ? { machine: m.machine, at: typeof m.at === 'number' ? m.at : 0, rows: Array.isArray(m.rows) ? m.rows : [], ...(m.gone ? { gone: true } : {}) }
    : null

export function useConversations(): ConversationsState {
  const [machines, setMachines] = useState<MachineConversations[]>([])
  const [loaded, setLoaded] = useState(false)

  useEffect(() => {
    let cancelled = false
    const load = () => api<Partial<ConversationsView>>('/api/agents/conversations')
      .then(v => {
        if (cancelled) return
        setMachines((Array.isArray(v?.machines) ? v.machines : []).map(cleanOne).filter((m): m is MachineConversations => !!m))
        setLoaded(true)
      })
      // An older server has no such list: the section stays away, which is the truth.
      .catch(() => { if (!cancelled) setLoaded(true) })
    void load()
    const off = onServerEvent('agents-conversations', (d: unknown) => {
      const m = cleanOne(d as Partial<MachineConversations> | null)
      if (!m) return
      setMachines(list => {
        const rest = list.filter(x => x.machine.toLowerCase() !== m.machine.toLowerCase())
        return m.gone ? rest : [...rest, m].sort((a, b) => a.machine.localeCompare(b.machine))
      })
    })
    const vis = () => { if (document.visibilityState === 'visible') void load() }
    document.addEventListener('visibilitychange', vis)
    return () => { cancelled = true; off(); document.removeEventListener('visibilitychange', vis) }
  }, [])

  return { machines, loaded }
}
