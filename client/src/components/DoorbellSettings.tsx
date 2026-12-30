// Settings → Check-ins → Doorbell: whether a ring is announced, what she says,
// and a pretend ring to see it. The ring itself comes from Smart Calendar
// (server/src/doorbell.ts), so this card also says whether that feed is up.

import { useCallback, useEffect, useState } from 'react'
import { onServerEvent } from '../hooks/useServerEvents'
import { Card, Hint, Section, SwitchRow } from './settings/ui'
import { TouchInput } from './TouchInput'
import type { DoorbellSettings as Settings } from '../hooks/useDoorbell'

interface View {
  configured: boolean; connected: boolean; error: string | null
  doorbells: { id: string; name: string; lastRing: string | null; available: boolean; hasLive: boolean }[]
  recent: { name: string; at: string; announced: boolean; test?: boolean }[]
  settings: Settings
}

const when = (at: string | null) => {
  if (!at) return 'no ring in the last day'
  const t = new Date(at)
  const today = t.toDateString() === new Date().toDateString()
  return `${today ? 'today' : t.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })} at ${t.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`
}

export function DoorbellSettings() {
  const [view, setView] = useState<View | null>(null)
  const [line, setLine] = useState<string | null>(null)
  const [trying, setTrying] = useState(false)
  const [note, setNote] = useState('')

  const load = useCallback(() => {
    fetch('/api/doorbell').then(r => r.json()).then((j: View) => { if (j && 'configured' in j) setView(j) }).catch(() => {})
  }, [])
  useEffect(() => { load() }, [load])
  useEffect(() => onServerEvent('doorbell', () => load()), [load])

  const save = (patch: Partial<Settings>) => {
    if (view) setView({ ...view, settings: { ...view.settings, ...patch } })
    void fetch('/api/doorbell/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) })
      .then(r => r.json()).then((j: { view?: View }) => { if (j.view) setView(j.view) }).catch(() => {})
  }

  const test = () => {
    setTrying(true); setNote('')
    fetch('/api/doorbell/test', { method: 'POST' })
      .then(async r => { const j = await r.json().catch(() => ({})) as { error?: string }; if (!r.ok) setNote(j.error ?? 'The test ring did not go out.') })
      .catch(() => setNote('The server did not answer.'))
      .finally(() => setTimeout(() => setTrying(false), 1500))
  }

  if (!view) return null
  const s = view.settings
  const status = !view.configured
    ? 'Not connected. Set DOORBELL_URL on the server to Smart Calendar\'s address (for example http://lokloserver:3002).'
    : view.connected ? `Listening to Smart Calendar${view.doorbells.length ? `: ${view.doorbells.map(d => d.name).join(', ')}` : ', which reports no doorbell'}.`
    : `Can't reach Smart Calendar${view.error ? ` (${view.error})` : ''}. Retrying.`

  return (
    <Section title="Doorbell" description="When someone rings, she says so, Plex and videos pause, and the door camera comes up.">
      <Card className="p-4 space-y-2">
        <p className="text-[14px] flex items-start gap-2">
          <span className={`mt-1.5 w-2.5 h-2.5 rounded-full shrink-0 ${view.connected ? 'bg-emerald-400' : view.configured ? 'bg-amber-400' : 'bg-white/25'}`} />
          <span className="text-white/80">{status}</span>
        </p>
        {view.doorbells.map(d => (
          <p key={d.id} className="text-white/50 text-[13px] pl-4.5">{d.name}: last rang {when(d.lastRing)}{d.available ? '' : ' · offline'}</p>
        ))}
      </Card>
      <div className="space-y-2 mt-2">
        <SwitchRow title="Announce rings" description="Off: nothing happens on this dashboard when someone rings." on={s.enabled} onChange={v => save({ enabled: v })} />
        <SwitchRow title="Say it out loud" description="A chime, then she says the line below. Off: just the chime." on={s.speak} disabled={!s.enabled} onChange={v => save({ speak: v })} />
        <SwitchRow title="Show the camera full screen" description="Off: a card at the top with a Look button instead." on={s.showCamera} disabled={!s.enabled} onChange={v => save({ showCamera: v })} />
      </div>
      <Card className="p-4 space-y-3 mt-2">
        <label className="block text-white/70 text-[13px]">What she says ({'{name}'} is the doorbell's name)</label>
        <TouchInput
          value={line ?? s.line}
          onChange={setLine}
          onCommit={v => { setLine(null); save({ line: v }) }}
          ariaLabel="What she says when someone rings"
          className="w-full bg-white/10 text-white rounded-xl px-4 py-3 text-[15px] border border-hairline"
        />
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" disabled={trying || !view.connected} onClick={test}
            className="min-h-11 px-4 rounded-xl bg-amber-500/30 text-amber-50 text-[14px] active:bg-amber-500/45 disabled:opacity-50">
            {trying ? 'Ringing on every screen…' : 'Try a ring'}
          </button>
          {note && <Hint tone="error">{note}</Hint>}
        </div>
        <Hint>The camera closes by itself after {Math.round(s.closeAfterSec / 60 * 10) / 10} min. You can also ask "show me the door" or "did anyone ring?".</Hint>
      </Card>
      {view.recent.length > 0 && (
        <Card className="divide-y divide-white/5 mt-2">
          {view.recent.map((r, i) => (
            <p key={i} className="px-4 py-2.5 text-white/65 text-[13.5px]">{r.name} · {when(r.at)}{r.test ? ' · test' : r.announced ? '' : ' · not announced'}</p>
          ))}
        </Card>
      )}
    </Section>
  )
}
