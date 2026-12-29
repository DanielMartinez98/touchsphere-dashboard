/**
 * Settings → AI models: only the list. The language models installed on each
 * server a job can reach (Ollama's own list, and llama-server's model), with
 * which jobs use each one and when it last answered. Choosing which model does
 * a job is in Settings → Prompts, on that job's card, the same way for every
 * job (Daniel, 2026-12-26). Served by GET /api/ai-models.
 */
import { useEffect, useState } from 'react'
import { Eye, RefreshCw } from 'lucide-react'
import { Card, Hint, Section } from './settings/ui'
import { btn } from './settings/buttons'
import { ago, gb, type ModelOption, type ModelUse } from './modelChoice'

interface UsedBy { id: string; label: string; as: 'main' | 'backup'; last: ModelUse | null }
type ListedModel = Omit<ModelOption, 'usable'> & { usedBy: UsedBy[] }
interface Server {
  serves: Array<'chat' | 'guide' | 'image' | 'llama'>
  backend: 'ollama' | 'llama'
  where: string
  ok: boolean
  error?: string
  models: ListedModel[]
}
interface View { servers: Server[]; missing: Array<{ id: string; label: string; model: string }> }

const SERVES: Record<string, string> = { chat: 'conversation', guide: 'game guides', image: 'pictures', llama: 'picture reading, guides, write-ups' }

function lastOf(m: ListedModel): ModelUse | null {
  let best: ModelUse | null = null
  for (const u of m.usedBy) {
    const l = u.last
    if (l && l.ok && (l.model === m.name || l.model === m.name.replace(/:latest$/, '')) && (!best || l.at > best.at)) best = l
  }
  return best
}

export function AiModelsTab() {
  const [view, setView] = useState<View | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const [tick, setTick] = useState(0)
  const [fresh, setFresh] = useState(false)

  useEffect(() => {
    let cancelled = false
    const load = async (askAgain: boolean) => {
      try {
        const r = await fetch(`/api/ai-models${askAgain ? '?fresh=1' : ''}`, { cache: 'no-store' })
        if (!r.ok) throw new Error(`HTTP ${r.status}`)
        const j = await r.json() as View
        if (!cancelled) { setView(j); setError('') }
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err))
      } finally {
        if (!cancelled) { setBusy(false); setFresh(false) }
      }
    }
    void load(fresh)
    const t = setInterval(() => void load(false), 30_000)
    return () => { cancelled = true; clearInterval(t) }
  }, [tick, fresh])
  const refresh = () => { setBusy(true); setFresh(true); setTick(n => n + 1) }

  const openPrompts = () => window.dispatchEvent(new CustomEvent('ts:open-settings', { detail: { tab: 'prompts' } }))

  return (
    <div className="space-y-5">
      <div className="flex gap-2">
        <button type="button" onClick={openPrompts} className={`flex-1 ${btn.primary}`}>Choose models in Prompts</button>
        <button type="button" onClick={refresh} disabled={busy} className={btn.secondary} aria-label="Ask the servers again">
          <RefreshCw size={16} className={busy ? 'animate-spin' : ''} />
        </button>
      </div>
      {error && <Hint tone="error">Couldn't load the list: {error}</Hint>}
      {!view && !error && <Hint>Loading…</Hint>}
      {view && view.missing.length > 0 && (
        <Card className="p-4 space-y-1">
          <p className="text-[14px] font-semibold text-amber-200/90">Not on any server right now</p>
          {view.missing.map(m => (
            <p key={m.id} className="text-[13px] text-white/60">{m.label}: <b className="text-white/80">{m.model}</b></p>
          ))}
          <Hint>The server may be off, or the model not downloaded. Pick another one in Prompts.</Hint>
        </Card>
      )}
      {view?.servers.map(s => (
        <Section key={`${s.backend}-${s.where}`} title={s.where}
          description={`${s.backend === 'llama' ? 'llama-server' : 'Ollama'} · used for ${s.serves.map(x => SERVES[x] ?? x).join(', ')}`}>
          {!s.ok && <Hint tone="warn">Didn't answer{s.error ? ` (${s.error})` : ''}.{s.models.length ? '' : ' Its models are not listed.'}</Hint>}
          {s.ok && s.models.length === 0 && <Hint>No models on this server.</Hint>}
          <div className="space-y-2">
            {s.models.map(m => {
              const last = lastOf(m)
              return (
                <Card key={m.name} className="p-3.5 space-y-1">
                  <p className="text-[15px] font-semibold text-white/90 break-all">{m.name}</p>
                  <p className="text-[12.5px] text-white/45 flex items-center gap-1.5 flex-wrap">
                    {[m.params, m.quant, gb(m.size), m.cloud ? 'cloud' : ''].filter(Boolean).join(' · ')}
                    {m.vision && <span className="inline-flex items-center gap-1 text-emerald-300/80"><Eye size={12} /> sees pictures</span>}
                  </p>
                  {m.usedBy.length > 0
                    ? <p className="text-[13px] text-white/70">Used for: {m.usedBy.map(u => u.as === 'backup' ? `${u.label} (backup)` : u.label).join(', ')}</p>
                    : <p className="text-[13px] text-white/35">Not used by any job.</p>}
                  {last && <p className="text-[12.5px] text-emerald-300/80">Last answered {ago(last.at)}.</p>}
                </Card>
              )
            })}
          </div>
        </Section>
      ))}
    </div>
  )
}
