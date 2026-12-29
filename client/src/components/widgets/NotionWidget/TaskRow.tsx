import { motion } from 'framer-motion'
import { Check } from 'lucide-react'
import type { NotionTask, NotionSchema, ProjectRef } from '../../../hooks/useNotion'
import { colorFg, colorBg } from './notion-colors'
import { fmtDue } from './task-utils'

// One task on the list: the tick, the title with when it is due on the right
// (where an eye scanning a column of them finds it), and one quiet line under
// it: the team dot and board (only when several boards are in play), a status
// only when it is not the default, priority, up to two projects, and whose it
// is. 2026-12-24: the row used to be four or five filled chips on every task,
// "Not started" and a grey due chip included, which made every row look alike.
export default function TaskRow({
  task, schema, projects, sourceTitle, team, onTap, onToggleDone, onTapProject,
}: {
  task:         NotionTask
  schema:       NotionSchema
  projects:     Record<string, ProjectRef>
  // Source board name, shown as a chip only when several boards are aggregated.
  sourceTitle:  string | null
  team:         { name: string; color: string } | null
  onTap:        () => void
  onToggleDone: () => void
  onTapProject: (projectId: string) => void
}) {
  const due       = task.due ? fmtDue(task.due) : null
  const priOpt    = schema.priorityOptions.find(o => o.name === task.priority)
  const statusOpt = schema.statusOptions.find(o => o.name === task.status)
  // Resolve project chips — tasks can belong to multiple projects, but on the
  // narrow row we render at most two to keep the layout scannable.
  const taskProjects = task.projectIds.map(id => projects[id]).filter(Boolean) as ProjectRef[]
  const others = task.assignees.filter(a => a.name).map(a => a.name)

  // The default "to do" status is on nearly every open row and says nothing
  // the empty circle does not already say, so only a status that means
  // something (In progress, Waiting…) earns a chip.
  const showStatus = !!statusOpt && !task.done && !schema.todoStatusNames.includes(statusOpt.name)
  const dueTone = !due ? '' : due.overdue ? 'text-red-300' : due.label === 'Today' ? 'text-amber-200' : 'text-white/55'

  return (
    <motion.div onClick={onTap}
      layoutId={task.id}
      layout
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{
        layout:  { type: 'spring', stiffness: 420, damping: 34 },
        opacity: { duration: 0.2 },
        y:       { duration: 0.2 },
      }}
      className={`flex items-center gap-3 rounded-2xl pl-2.5 pr-4 py-2.5 border transition-all cursor-pointer min-h-[64px]
        ${task.done
          ? 'bg-white/[0.025] border-white/[0.04] opacity-50'
          : 'bg-white/[0.04] border-hairline active:bg-white/[0.09] active:scale-[0.985]'}`}>
      {/* 44px of target around a 30px circle: the tick is the most-used
          control on the screen and the easiest to miss with a thumb. */}
      <button type="button"
        onClick={e => { e.stopPropagation(); onToggleDone() }}
        className="flex-shrink-0 w-11 h-11 rounded-full flex items-center justify-center active:scale-90 transition-transform"
        aria-label={task.done ? 'Mark undone' : 'Mark done'}>
        <span className={`w-[30px] h-[30px] rounded-full border-2 flex items-center justify-center
          ${task.done ? 'bg-green-500/30 border-green-400/60 text-green-300' : due?.overdue ? 'border-red-300/60' : 'border-white/35'}`}>
          {task.done && <Check size={17} strokeWidth={3} />}
        </span>
      </button>
      <div className="flex-1 min-w-0">
        <div className="flex items-baseline gap-3">
          <p className={`flex-1 min-w-0 text-[16px] font-medium leading-snug ${task.done ? 'line-through text-white/40' : 'text-white'}`}>
            {task.title}
          </p>
          {due && !task.done && (
            <span className={`shrink-0 text-[14px] font-semibold tabular-nums ${dueTone}`}>{due.label}</span>
          )}
        </div>
        {(sourceTitle || showStatus || priOpt || taskProjects.length > 0 || (!task.mine && others.length > 0) || task.unassigned) && (
          <div className="flex items-center gap-x-2 gap-y-1 mt-1 flex-wrap text-[13px]">
            {sourceTitle && (
              <span className="inline-flex items-center gap-1.5 text-white/55 max-w-[12rem]">
                {team && <span className="w-2 h-2 rounded-full shrink-0" style={{ background: team.color }} />}
                <span className="truncate">{sourceTitle}</span>
              </span>
            )}
            {showStatus && (
              <span className="font-semibold px-2 py-0.5 rounded-full"
                style={{ color: colorFg(statusOpt!.color), background: colorBg(statusOpt!.color, 0.25) }}>
                {statusOpt!.name}
              </span>
            )}
            {priOpt && (
              <span className="font-semibold px-2 py-0.5 rounded-full"
                style={{ color: colorFg(priOpt.color), background: colorBg(priOpt.color, 0.22) }}>
                {priOpt.name}
              </span>
            )}
            {taskProjects.slice(0, 2).map(p => (
              <button key={p.id} type="button"
                onClick={e => { e.stopPropagation(); onTapProject(p.id) }}
                className="px-2 py-0.5 rounded-full bg-blue-500/15 text-blue-200 active:bg-blue-500/30 max-w-[10rem] truncate">
                {p.icon ? `${p.icon} ` : '📁 '}{p.title}
              </button>
            ))}
            {taskProjects.length > 2 && <span className="text-white/45">+{taskProjects.length - 2}</span>}
            {/* Someone else's, or nobody's: said on the row, since the list can show a team's whole board. */}
            {!task.mine && others.length > 0 && (
              <span className="text-white/55 max-w-[9rem] truncate">👤 {others.join(', ')}</span>
            )}
            {task.unassigned && <span className="text-amber-200/90">Unassigned</span>}
          </div>
        )}
      </div>
    </motion.div>
  )
}
