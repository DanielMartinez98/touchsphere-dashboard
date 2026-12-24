// An edit plan as a list of steps: what each will do, with which tool, and why.

import { Ban, ListChecks, Loader2, Play, X } from 'lucide-react'
import { openImage } from '../../../hooks/useImageOverlay'
import type { EditPlan, PlanStep } from '../../../hooks/useEditPlan'

const MODE_LABEL: Record<PlanStep['mode'], string> = {
  edit:  'Instruction edit',
  part:  'Change a part',
  whole: 'Redraw',
}

/**
 * The plan as a list of steps, in the state each one is in.
 *
 * Ready: every step with its tool and reason, and Run / Discard. Running: the
 * same list with a dot per step, tapping a step that has a picture opens it.
 * Done: the result. The wording of each step is the planner's own — showing
 * it is what makes a wrong plan arguable before a minute of GPU goes on it.
 */
export function PlanCard({ plan, onRun, onDrop, onOpenStep, onMore }: {
  plan: EditPlan
  onRun: () => void
  onDrop: () => void
  onOpenStep: (st: PlanStep) => void
  /** Re-plan the same request with at least one more step. Absent when it can't. */
  onMore?: () => void
}) {
  const busy = plan.status === 'planning' || plan.status === 'running'
  const dot = (st: PlanStep) =>
    st.status === 'done' ? 'bg-emerald-400 text-black'
    : st.status === 'running' ? 'bg-pink-400 text-black animate-pulse'
    : st.status === 'queued' ? 'bg-amber-300 text-black'
    : st.status === 'failed' ? 'bg-red-400 text-black'
    : 'bg-white/10 text-white/75'
  return (
    <div className="flex flex-col gap-2 rounded-xl bg-black/30 border border-hairline p-3">
      <div className="flex items-center gap-2">
        <ListChecks size={14} className="text-pink-300 shrink-0" />
        <span className="text-[15px] text-white font-semibold flex-1 min-w-0 truncate">
          {plan.status === 'planning' ? 'Looking at the picture…'
            : plan.status === 'ready' ? `${plan.steps.length} step${plan.steps.length === 1 ? '' : 's'} planned`
            : plan.status === 'running' ? 'Running the plan'
            : plan.status === 'done' ? 'Done'
            : plan.status === 'failed' ? 'Plan failed'
            : 'Plan stopped'}
        </span>
        {plan.status === 'planning' && <Loader2 size={14} className="animate-spin text-white/50" />}
        <button
          type="button"
          onClick={onDrop}
          aria-label={busy ? 'Stop the plan' : 'Discard the plan'}
          className="w-11 h-11 rounded-xl bg-white/5 border border-hairline flex items-center justify-center
                     text-white/60 active:scale-90 active:bg-red-500/40"
        >
          {busy ? <Ban size={14} /> : <X size={14} />}
        </button>
      </div>
      {plan.summary && plan.status !== 'planning' && (
        <p className="text-[13px] text-white/60 leading-snug">{plan.summary}</p>
      )}
      {plan.error && (
        <p className="text-[13px] text-red-300 leading-snug">{plan.error}</p>
      )}
      {plan.steps.length > 0 && (
        <ol className="flex flex-col gap-1.5">
          {plan.steps.map(st => (
            <li key={st.n}>
              <button
                type="button"
                disabled={!st.jobId && !st.imageId}
                onClick={() => onOpenStep(st)}
                className="w-full text-left flex items-start gap-3 rounded-xl px-3 py-2.5 bg-white/[0.05]
                           active:bg-white/10 disabled:active:bg-white/[0.04]"
              >
                <span className={`mt-0.5 w-6 h-6 rounded-full shrink-0 text-[13px] font-semibold flex items-center justify-center ${dot(st)}`}>{st.n}</span>
                <span className="min-w-0 flex-1">
                  <span className="text-[14px] text-white/90 leading-snug block">{st.prompt}</span>
                  <span className="text-[13px] text-white/55 leading-snug block mt-0.5">
                    {[MODE_LABEL[st.mode], st.region, st.mode !== 'edit' ? st.strength : '', st.styleLabel].filter(Boolean).join(' · ')}
                  </span>
                  {st.why && st.status === 'pending' && (
                    <span className="text-[13px] text-white/50 leading-snug block">{st.why}</span>
                  )}
                  {(st.attempts ?? 0) > 1 && st.status !== 'failed' && (
                    <span className="text-[13px] text-amber-200/70 leading-snug block">first try came back unchanged, so it was tried again, harder</span>
                  )}
                  {st.error && (
                    <span className="text-[13px] text-red-300 leading-snug block">{st.error}</span>
                  )}
                </span>
              </button>
            </li>
          ))}
        </ol>
      )}
      {plan.status === 'ready' && (
        <div className="flex gap-2">
          <button
            type="button"
            onClick={onRun}
            className="flex-1 h-12 rounded-xl bg-pink-500/25 border border-pink-400/40 text-white text-[14px] font-semibold
                       flex items-center justify-center gap-2 active:scale-[0.98]"
          >
            <Play size={15} /> Run {plan.steps.length === 1 ? 'it' : `all ${plan.steps.length} steps`}
          </button>
          {/* The plan is the model's opinion of how fine to go; this is the
              user's. Re-plans the same request with at least one more step. */}
          {onMore && (
            <button
              type="button"
              onClick={onMore}
              className="h-12 px-3 rounded-xl bg-white/5 border border-hairline text-white/70 text-[13px] font-semibold
                         flex items-center justify-center gap-1.5 active:scale-[0.98]"
            >
              <ListChecks size={14} /> More steps
            </button>
          )}
        </div>
      )}
      {plan.status === 'done' && plan.resultId && (
        <button
          type="button"
          onClick={() => openImage(plan.resultId, plan.request, plan.resultUrl)}
          className="h-12 rounded-xl bg-white/10 border border-hairline text-white text-[14px] font-semibold
                     flex items-center justify-center gap-2 active:scale-[0.98]"
        >
          Open the result
        </button>
      )}
    </div>
  )
}
