/**
 * The model control every job's card in Settings → Prompts carries, the same
 * for every job: which model it uses now, a list of the models its server
 * actually has (so a name can never be a typo), the default it falls back to,
 * and which model last answered. Served as `modelChoice` on /api/prompts
 * (server/src/routes/prompts.ts, server/src/model-choices.ts).
 *
 * The list is rows of buttons rather than a <select>: a native dropdown opens
 * an OS popup TouchKio renders badly. A name can still be typed by hand, for a
 * model the server could not list (a box that is off right now).
 */
import { useState } from 'react'
import { Check, Eye, EyeOff } from 'lucide-react'
import { AutosaveInput } from './AutosaveInput'
import { Hint } from './settings/ui'
import { btn } from './settings/buttons'
import { ago, gb, sameModel, type ModelChoice, type ModelOption, type ModelUse } from './modelChoice'

export function LastUse({ last }: { last: ModelUse | null }) {
  if (!last) return <Hint>Not used since the server last started.</Hint>
  const when = ago(last.at)
  if (!last.ok) return <Hint tone="error">Last try {when}: nothing answered{last.why ? ` (${last.why})` : ''}.</Hint>
  if (last.backup) {
    return (
      <Hint tone="warn">
        Last used {when}: the backup <b>{last.model}</b> answered, because {last.wanted || 'the main model'} was not available
        {last.why ? ` (${last.why})` : ''}.
      </Hint>
    )
  }
  return <p className="text-[12.5px] leading-relaxed text-emerald-300/85">Last used {when}: <b>{last.model}</b>{last.where ? ` on ${last.where}` : ''}.</p>
}

function Row({ on, disabled, onClick, title, detail }: {
  on: boolean; disabled?: boolean; onClick: () => void; title: React.ReactNode; detail?: React.ReactNode
}) {
  return (
    <button type="button" disabled={disabled} onClick={onClick}
      className={`w-full min-h-12 px-3.5 py-2.5 rounded-xl text-left flex items-center gap-3 border transition active:scale-[0.99]
        ${on ? 'bg-cyan-500/15 border-cyan-400/45' : 'bg-white/5 border-transparent'} disabled:opacity-40 disabled:active:scale-100`}>
      <span className="min-w-0 flex-1">
        <span className="block text-[14px] font-semibold text-white/90 break-all">{title}</span>
        {detail && <span className="block text-[12px] text-white/45 mt-0.5">{detail}</span>}
      </span>
      {on && <Check size={18} className="text-cyan-300 shrink-0" />}
    </button>
  )
}

export function ModelPicker({ choice: c, label, onSave }: {
  choice: ModelChoice
  label: string
  onSave: (model: string) => Promise<string> | void
}) {
  const [open, setOpen] = useState(false)
  const [typing, setTyping] = useState(false)
  const [error, setError] = useState('')
  const save = async (model: string) => {
    const err = await onSave(model)
    setError(typeof err === 'string' ? err : '')
  }
  const listed = c.options.some(o => sameModel(o.name, c.model))
  const byWhere = new Map<string, ModelOption[]>()
  for (const o of c.options) byWhere.set(o.where, [...(byWhere.get(o.where) ?? []), o])

  return (
    <div className="space-y-2">
      <div className="flex items-baseline justify-between gap-3">
        <span className="set-label">Model</span>
        <button type="button" onClick={() => setOpen(!open)}
          className="text-[12px] font-semibold text-cyan-300/85 px-2 py-1 rounded-lg active:bg-white/10">
          {open ? 'Done' : 'Change'}
        </button>
      </div>
      <button type="button" onClick={() => setOpen(!open)}
        className="w-full rounded-xl bg-white/5 border border-hairline px-3.5 py-3 text-left active:bg-white/10">
        <span className="block text-[15px] font-semibold text-white/90 break-all">{c.model || 'not set'}</span>
        <span className="block text-[12px] text-white/45 mt-0.5">
          {c.setting ? 'Picked here' : `Default, from ${c.defaultFrom}`}
          {c.backup ? ` · backup: ${c.backup}` : ''}
          {!listed && c.options.length > 0 ? ' · not on its server right now' : ''}
        </span>
      </button>

      {open && (
        <div className="space-y-2 pt-1">
          <Row on={!c.setting} onClick={() => void save('')}
            title={<>Default · {c.defaultModel || 'not set'}</>}
            detail={`Follows ${c.defaultFrom}, so a change on the server reaches this job too.`} />
          {[...byWhere].map(([where, opts]) => (
            <div key={where} className="space-y-1.5">
              <span className="block text-[11px] uppercase tracking-widest text-white/35 font-semibold px-1 pt-1">{where}</span>
              {opts.map(o => (
                <Row key={`${o.backend}-${o.name}`}
                  on={!!c.setting && sameModel(o.name, c.setting)}
                  disabled={!o.usable}
                  onClick={() => void save(o.name)}
                  title={o.name}
                  detail={
                    <span className="inline-flex items-center gap-1.5 flex-wrap">
                      {[o.params, o.quant, gb(o.size), o.cloud ? 'cloud' : '', o.backend === 'llama' ? 'llama-server, Ollama backs it up' : '']
                        .filter(Boolean).join(' · ')}
                      {o.vision === true && <span className="inline-flex items-center gap-1 text-emerald-300/80"><Eye size={12} /> sees pictures</span>}
                      {o.vision === false && c.vision && <span className="inline-flex items-center gap-1 text-amber-300/80"><EyeOff size={12} /> can't see pictures</span>}
                    </span>
                  } />
              ))}
            </div>
          ))}
          {c.options.length === 0 && (
            <Hint tone="warn">No list of models{c.optionsError ? `: ${c.optionsError}` : ''}. You can type a name instead.</Hint>
          )}
          {c.optionsError && c.options.length > 0 && <Hint tone="warn">{c.optionsError}</Hint>}
          {typing ? (
            <AutosaveInput
              value={c.setting}
              onSave={model => { void save(model) }}
              plain
              placeholder={`a model name, or empty for the default (${c.defaultModel})`}
              ariaLabel={`Model for ${label}`}
              className="w-full bg-white/10 text-white rounded-xl px-4 py-3 text-sm placeholder:text-white/30 border border-hairline"
            />
          ) : (
            <button type="button" onClick={() => setTyping(true)} className={`w-full ${btn.secondary}`}>Type a model name</button>
          )}
          {c.vision && <Hint>This job is shown a picture, so it needs a model that can see.</Hint>}
        </div>
      )}
      {error && <Hint tone="error">{error}</Hint>}
      <LastUse last={c.last} />
    </div>
  )
}
