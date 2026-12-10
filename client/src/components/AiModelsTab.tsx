/**
 * Settings → AI models: which language model does each job, its backup, and
 * which one last actually answered — so "why did gemma4 write this prompt?"
 * has an answer on screen. Served by GET /api/ai-models (server/src/ai-usage.ts).
 */
import { useEffect, useState } from 'react'
import { Card, PageIntro, Section } from './settings/ui'

interface AiUse {
  at: number
  model: string
  backup: boolean
  wanted?: string
  why?: string
  ok: boolean
  where?: string
}

interface AiModelRow {
  id: string
  label: string
  what: string
  model: string
  where: string
  backup: string
  backupWhere: string
  note: string
  last: AiUse | null
}

function ago(at: number, now: number): string {
  const s = Math.max(0, Math.round((now - at) / 1000))
  if (s < 60) return 'just now'
  const m = Math.round(s / 60)
  if (m < 60) return `${m} min ago`
  const h = Math.round(m / 60)
  if (h < 48) return `${h} h ago`
  return `${Math.round(h / 24)} days ago`
}

function LastUse({ last, now }: { last: AiUse | null; now: number }) {
  if (!last) return <p className="text-[13px] text-white/40">Not used since the server last started.</p>
  const when = ago(last.at, now)
  if (!last.ok) {
    return (
      <p className="text-[13px] text-red-300/85">
        Last try {when}: nothing answered{last.why ? ` (${last.why})` : ''}.
      </p>
    )
  }
  if (last.backup) {
    return (
      <p className="text-[13px] text-amber-300/90">
        Last used {when}: the backup <b>{last.model}</b> answered, because {last.wanted || 'the main model'} was not available
        {last.why ? ` (${last.why})` : ''}.
      </p>
    )
  }
  return (
    <p className="text-[13px] text-emerald-300/85">
      Last used {when}: <b>{last.model}</b>{last.where ? ` on ${last.where}` : ''}.
    </p>
  )
}

export function AiModelsTab() {
  const [rows, setRows] = useState<AiModelRow[] | null>(null)
  const [error, setError] = useState('')
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    let cancelled = false
    const load = async () => {
      try {
        const r = await fetch('/api/ai-models', { cache: 'no-store' })
        if (!r.ok) throw new Error(`HTTP ${r.status}`)
        const j = await r.json() as { rows: AiModelRow[]; now: number }
        if (!cancelled) { setRows(j.rows); setNow(Date.now()); setError('') }
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err))
      }
    }
    void load()
    const t = setInterval(load, 15_000)
    return () => { cancelled = true; clearInterval(t) }
  }, [])

  return (
    <div className="space-y-5">
      <PageIntro>
        Which AI model does each job. When the main model can't answer, its backup steps in, and the last
        line of each card says which one actually answered.
      </PageIntro>
      {error && <p className="text-[13px] text-red-300/85 px-1">Couldn't load the list: {error}</p>}
      {!rows && !error && <p className="text-[13px] text-white/45 px-1">Loading…</p>}
      {rows && (
        <Section title="Jobs">
          <div className="space-y-2.5">
            {rows.map(r => (
              <Card key={r.id} className="p-4 space-y-1.5">
                <p className="text-[16px] font-semibold text-white/90">{r.label}</p>
                <p className="text-[13px] text-white/50 leading-snug">{r.what}</p>
                <p className="text-[14px] text-white/80">
                  <span className="text-white/45">Main: </span><b>{r.model || 'not set'}</b>{r.where ? <span className="text-white/45"> · {r.where}</span> : null}
                </p>
                <p className="text-[14px] text-white/80">
                  <span className="text-white/45">Backup: </span>
                  {r.backup ? <><b>{r.backup}</b><span className="text-white/45"> · {r.backupWhere}</span></> : <span className="text-white/55">none</span>}
                </p>
                {r.note && <p className="text-[13px] text-white/50 leading-snug">{r.note}</p>}
                <LastUse last={r.last} now={now} />
              </Card>
            ))}
          </div>
        </Section>
      )}
    </div>
  )
}
