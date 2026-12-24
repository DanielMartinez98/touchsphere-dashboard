import { useState, useEffect, useMemo } from 'react'
import { RotateCw, Mic, Plus, Check, ChevronRight, ChevronDown, UserRound, SlidersHorizontal, X } from 'lucide-react'
import type {
  NotionTask, NotionSchema, TaskFields, ProjectRef, NotionBoard, NotionTeam, CalendarItem, NotionErrorKind, NotionIdentity,
} from '../../../hooks/useNotion'
import type { NotionClient } from '../../../hooks/useNotionClient'
import { useVoiceCapture } from '../../../hooks/useVoiceCapture'
import TaskRow from './TaskRow'
import TaskSheet from './TaskSheet'
import CreateTaskSheet from './CreateTaskSheet'
import TeamChips from './TeamChips'
import IdentityPicker from './IdentityPicker'
import { Segmented, SectionLabel, Sheet } from './ui'
import { byUrgency, bucketOf, BUCKET_ORDER, BUCKET_LABELS, isoInDays, todayKey, fmtDay, dayDiff, kindGlyph, type Bucket } from './task-utils'
import { buildEntries, groupByDay, useGoogleMonths, monthKeys, ALL_LAYERS } from './agenda'

// ── My work ──────────────────────────────────────────────────────────────────
// The answer to "what do I have to do next", across every team: my tasks,
// grouped overdue / today / next 7 days / later / no date, urgent first; a
// strip of the next seven days on the calendars; the team's unassigned pile
// one tap away. Team chips narrow everything; the focus strip narrows the
// list to one group.

type Scope = 'mine' | 'everyone' | 'unassigned'

interface Props {
  schema:    NotionSchema | null
  schemas:   Record<string, NotionSchema>
  boards:    NotionBoard[]
  teams:     NotionTeam[]
  tasks:     NotionTask[]
  items:     CalendarItem[]
  projects:  Record<string, ProjectRef>
  loading:   boolean
  error:     string | null
  errorKind: NotionErrorKind | null
  me:        NotionIdentity | null
  team:      string | null
  setTeam:   (id: string | null) => void
  // Where the view opens when it is reached from the Teams tab.
  initialProject?: string | null
  initialScope?:   Scope
  client:    NotionClient
  onUpdate:  (id: string, fields: TaskFields) => void
  onCreate:  (fields: { title: string; status?: string; priority?: string; due?: string; dbId?: string }) => void
  onArchive?: (id: string) => void
  onRefresh: () => void
  // The quiet refetch — no spinner — run when the panel opens, since the
  // list on the pill may be up to a minute old.
  onRefreshSilent?: () => void
  onOpenDay: (day: string) => void
}

export default function MyWorkView({
  schema, schemas, boards, teams, tasks, items, projects, loading, error, errorKind, me, team, setTeam,
  initialProject = null, initialScope = 'mine', client, onUpdate, onCreate, onArchive, onRefresh, onRefreshSilent, onOpenDay,
}: Props) {
  useEffect(() => {
    const t = setTimeout(() => { onRefreshSilent?.() }, 0)
    return () => clearTimeout(t)
  }, [onRefreshSilent])

  const [editing,       setEditing]       = useState<string | null>(null)
  const [creating,      setCreating]      = useState(false)
  const [pickingMe,     setPickingMe]     = useState(false)
  const [bucket,        setBucket]        = useState<Bucket | null>(null)
  const [projectFilter, setProjectFilter] = useState<string | null>(initialProject)
  const [scope,         setScope]         = useState<Scope>(initialScope)
  const [showDone,      setShowDone]      = useState(false)
  const [filtering,     setFiltering]     = useState(false)
  const voice = useVoiceCapture()

  const boardById = useMemo(() => new Map(boards.map(b => [b.id, b])), [boards])
  const teamById  = useMemo(() => new Map(teams.map(t => [t.id, t])), [teams])
  const teamOfBoard = (dbId: string) => { const b = boardById.get(dbId); return b?.conn ? teamById.get(b.conn.id) ?? null : null }

  // Everything below is inside the chosen team. Nobody picked means every row
  // is "mine" (the server cannot tell), so the scope control has no meaning
  // and is hidden.
  const inTeam   = tasks.filter(t => !team || teamOfBoard(t.dbId)?.id === team)
  const scoped   = inTeam.filter(t => scope === 'mine' ? t.mine : scope === 'unassigned' ? t.unassigned : true)
  const filtered = scoped
    .filter(t => bucket === null || t.done || bucketOf(t.due) === bucket)
    .filter(t => projectFilter === null ? true
              : projectFilter === '__none__' ? t.projectIds.length === 0
              : t.projectIds.includes(projectFilter))
  const pending = filtered.filter(t => !t.done).sort(byUrgency)
  const done    = filtered.filter(t =>  t.done).sort(byUrgency)

  // Group the open ones by when they are due, in the order a wall wants.
  const groups = BUCKET_ORDER.map(b => ({ bucket: b, tasks: pending.filter(t => bucketOf(t.due) === b) })).filter(g => g.tasks.length > 0)

  // The focus numbers count MY open tasks in the team, whatever the scope
  // and bucket filter say — they are the glance, not the list.
  const mineOpen = inTeam.filter(t => t.mine && !t.done)
  const focus: Record<Bucket, number> = { overdue: 0, today: 0, week: 0, later: 0, nodate: 0 }
  for (const t of mineOpen) focus[bucketOf(t.due)]++

  // Per-team counts for the chips and the unassigned lines.
  const teamCounts: Record<string, number> = { all: tasks.filter(t => t.mine && !t.done).length }
  const unassignedByTeam: { team: NotionTeam; count: number }[] = []
  for (const tm of teams) {
    const own = tasks.filter(t => teamOfBoard(t.dbId)?.id === tm.id && !t.done)
    teamCounts[tm.id] = own.filter(t => t.mine).length
    const u = own.filter(t => t.unassigned).length
    if (u > 0 && (!team || team === tm.id)) unassignedByTeam.push({ team: tm, count: u })
  }

  // Project chips — derived from the tasks in view, most-used first.
  const projectsInUse = (() => {
    const counts = new Map<string, number>()
    let unassigned = 0
    // Open tasks only, so the counts agree with the "Show N tasks" button.
    for (const t of scoped) {
      if (t.done) continue
      if (t.projectIds.length === 0) unassigned++
      for (const id of t.projectIds) counts.set(id, (counts.get(id) ?? 0) + 1)
    }
    const list = Array.from(counts.entries())
      .map(([id, count]) => ({ project: projects[id], count, id }))
      .filter(x => !!x.project) as { project: ProjectRef; count: number; id: string }[]
    list.sort((a, b) => b.count - a.count)
    return { list, unassigned }
  })()
  const hasProjects = projectsInUse.list.length > 0

  // The next seven days on the calendars: my due dates, my content dates,
  // Google. Tapping a day opens the Calendar tab on it.
  const today = todayKey()
  const weekEnd = isoInDays(6)
  const { events: google } = useGoogleMonths(monthKeys(today, weekEnd))
  const week = useMemo(() => {
    const entries = buildEntries({ tasks, items, boards, teams, google, layers: ALL_LAYERS, onlyMine: !!me, team })
    const byDay = groupByDay(entries)
    return Array.from({ length: 7 }, (_, i) => { const day = isoInDays(i); return { day, entries: byDay.get(day) ?? [] } })
  }, [tasks, items, boards, teams, google, me, team])

  const showSource = boards.filter(b => b.role === 'tasks').length > 1
  const anyTaskBoard = boards.some(b => b.role === 'tasks' && !b.unavailable)

  async function dictateTask() {
    if (!voice.supported || !schema) return
    const text = await voice.start()
    if (!text) return
    const defaultStatus = schema.statusOptions.find(o => schema.todoStatusNames.includes(o.name))?.name
    onCreate({ title: text, status: defaultStatus })
  }

  function toggleDone(task: NotionTask) {
    // Use the task's own DB schema so we set a status that database actually
    // has (its done/todo option names may differ from other task DBs).
    const sch = schemas[task.dbId] ?? schema
    if (!sch) return
    if (task.done) onUpdate(task.id, { status: sch.todoStatusNames[0] ?? null })
    else onUpdate(task.id, { status: sch.doneStatusNames[0] ?? 'Done' })
  }

  const row = (task: NotionTask) => {
    const sch = schemas[task.dbId] ?? schema
    if (!sch) return null
    const tm = teamOfBoard(task.dbId)
    return (
      <TaskRow
        key={task.id}
        task={task}
        schema={sch}
        projects={projects}
        sourceTitle={showSource ? (boardById.get(task.dbId)?.title ?? null) : null}
        team={tm ? { name: tm.name, color: tm.color } : null}
        onTap={() => setEditing(task.id)}
        onToggleDone={() => toggleDone(task)}
        onTapProject={id => setProjectFilter(projectFilter === id ? null : id)}
      />
    )
  }

  const teamName = team ? teamById.get(team)?.name : null
  const filtersOn = (scope !== 'mine' ? 1 : 0) + (projectFilter !== null ? 1 : 0)
  const projectLabel = projectFilter === '__none__' ? 'No project' : projectFilter ? (projects[projectFilter]?.title ?? 'Project') : null
  const ready = !loading && !error

  // The glance: my open tasks by when. Tapping one narrows the list to it.
  const focusStrip = (
    <div className="grid grid-cols-4 gap-1.5">
      {(['overdue', 'today', 'week', 'nodate'] as Bucket[]).map(b => {
        const n = focus[b]
        const active = bucket === b
        const hot = b === 'overdue' && n > 0
        return (
          <button key={b} type="button" onClick={() => { setBucket(active ? null : b); setScope('mine') }}
            aria-pressed={active}
            className={`h-[60px] rounded-2xl flex flex-col items-center justify-center leading-none transition-colors border
              ${active ? 'bg-green-500/20 border-green-400/40' : hot ? 'bg-red-500/10 border-red-500/30 active:bg-red-500/20' : 'bg-white/[0.04] border-hairline active:bg-white/10'}`}>
            <span className={`text-[22px] font-bold tabular-nums font-display ${hot ? 'text-red-300' : n > 0 ? 'text-white' : 'text-white/35'}`}>{n}</span>
            <span className={`text-[13px] mt-1 ${hot ? 'text-red-200' : 'text-white/60'}`}>{b === 'week' ? '7 days' : BUCKET_LABELS[b]}</span>
          </button>
        )
      })}
    </div>
  )

  // The next seven days, compact: a day per cell with its dots and a count.
  // The first entry's title used to be squeezed in as ten characters
  // ("Reel: c"), which named nothing; the Calendar tab is one tap away.
  const weekStrip = (
    <div className="flex flex-col gap-1.5">
      <SectionLabel right={<button type="button" onClick={() => onOpenDay(today)} className="h-9 px-2 text-[14px] text-white/60 active:text-white">Calendar →</button>}>Coming up</SectionLabel>
      <div className="grid grid-cols-7 gap-1">
        {week.map(({ day, entries }) => {
          const d = new Date(day + 'T12:00')
          const isToday = day === today
          return (
            <button key={day} type="button" onClick={() => onOpenDay(day)} aria-label={`${fmtDay(day)}: ${entries.length} things`}
              className={`rounded-xl py-2 flex flex-col items-center gap-1.5 border active:bg-white/10
                ${isToday ? 'bg-green-500/10 border-green-400/30' : 'bg-white/[0.03] border-hairline'}`}>
              <span className={`text-[12px] leading-none font-semibold ${isToday ? 'text-green-300' : 'text-white/55'}`}>{d.toLocaleDateString([], { weekday: 'short' })}</span>
              <span className={`text-[17px] font-semibold leading-none tabular-nums ${isToday ? 'text-white' : 'text-white/80'}`}>{d.getDate()}</span>
              <span className="flex items-center gap-0.5 h-2">
                {entries.slice(0, 3).map(e => <span key={e.key} className="w-2 h-2 rounded-full" style={{ background: e.color }} />)}
                {entries.length > 3 && <span className="text-[11px] text-white/60 leading-none ml-0.5">+{entries.length - 3}</span>}
              </span>
            </button>
          )
        })}
      </div>
    </div>
  )

  // On a computer the side column has room to say what is on each day.
  const weekList = (
    <div className="flex flex-col gap-1.5">
      <SectionLabel right={<button type="button" onClick={() => onOpenDay(today)} className="h-9 px-2 text-[14px] text-white/60 active:text-white">Calendar →</button>}>Coming up</SectionLabel>
      {week.map(({ day, entries }) => (
        <button key={day} type="button" onClick={() => onOpenDay(day)}
          className="text-left rounded-xl px-3 py-2 bg-white/[0.03] border border-hairline active:bg-white/10 flex gap-3">
          <span className={`w-24 shrink-0 text-[14px] font-semibold ${day === today ? 'text-green-300' : 'text-white/70'}`}>{dayDiff(day) <= 1 ? fmtDay(day) : new Date(day + 'T12:00').toLocaleDateString([], { weekday: 'short', day: 'numeric' })}</span>
          <span className="flex-1 min-w-0 flex flex-col gap-0.5">
            {entries.length === 0 && <span className="text-[14px] text-white/35">Nothing</span>}
            {entries.slice(0, 3).map(e => (
              <span key={e.key} className="flex items-center gap-2 text-[14px] text-white/85 min-w-0">
                <span className="w-2 h-2 rounded-full shrink-0" style={{ background: e.color }} />
                <span className="truncate">{kindGlyph(e.kind)} {e.title}</span>
              </span>
            ))}
            {entries.length > 3 && <span className="text-[13px] text-white/50">+{entries.length - 3} more</span>}
          </span>
        </button>
      ))}
    </div>
  )

  const unassignedLine = unassignedByTeam.length > 0 && scope !== 'unassigned' && me ? (
    <button type="button" onClick={() => { setScope('unassigned'); setBucket(null) }}
      className="w-full text-left rounded-xl px-3.5 py-2.5 bg-amber-500/[0.08] border border-amber-400/20 text-[14px] text-amber-100 active:bg-amber-500/15 flex items-center gap-2">
      <span className="flex-1 min-w-0 truncate">
        {unassignedByTeam.map(u => `${u.count} nobody has picked up${teams.length > 1 ? ` on ${u.team.name}` : ''}`).join(' · ')}
      </span>
      <ChevronRight size={16} className="shrink-0 text-amber-200/70" />
    </button>
  ) : null

  return (
    // One column on the kiosk and the phone. On a computer the list gets the
    // room and the glance (counts, the week, the unassigned pile) sits in a
    // side column that stays put while the list scrolls.
    <div className="flex flex-col gap-3 px-1 relative lg:grid lg:grid-cols-[minmax(0,1fr)_360px] lg:gap-8 lg:items-start">
      <div className="flex flex-col gap-3 min-w-0">
        {/* Toolbar: which team, the filters, who I am. Each is one tap. */}
        <div className="flex items-center gap-2">
          <div className="flex-1 min-w-0">
            {teams.length > 1
              ? <TeamChips teams={teams} value={team} onChange={id => { setTeam(id); setBucket(null); setProjectFilter(null) }} counts={teamCounts} />
              : <h2 className="text-xl font-bold font-display text-white px-1">My work</h2>}
          </div>
          {ready && (
            <button type="button" onClick={() => setFiltering(true)} aria-label="Filter"
              className={`h-11 px-3.5 rounded-full flex items-center gap-1.5 text-[14px] font-semibold active:scale-95 shrink-0 border
                ${filtersOn ? 'bg-green-500/20 text-white border-green-400/40' : 'bg-white/[0.06] text-white/75 border-hairline'}`}>
              <SlidersHorizontal size={17} /><span className="hidden min-[420px]:inline">Filter</span>
              {filtersOn > 0 && <span className="w-5 h-5 rounded-full bg-green-400 text-black text-[12px] font-bold flex items-center justify-center">{filtersOn}</span>}
            </button>
          )}
          <button type="button" onClick={() => setPickingMe(v => !v)} aria-label={me ? `Signed in as ${me.name}. Change` : 'Pick who you are'}
            className={`w-11 h-11 rounded-full flex items-center justify-center text-[15px] font-bold active:scale-95 shrink-0 border
              ${pickingMe ? 'bg-green-500/25 text-green-100 border-green-400/40' : me ? 'bg-white/[0.12] text-white border-hairline' : 'bg-amber-500/20 text-amber-100 border-amber-400/40'}`}>
            {me ? (me.name || '?')[0]?.toUpperCase() : <UserRound size={18} />}
          </button>
        </div>

        {(pickingMe || (ready && !me && tasks.length > 0)) && (
          <IdentityPicker onDone={() => setPickingMe(false)} />
        )}

        {ready && me && <div className="lg:hidden">{focusStrip}</div>}

        {/* What the list is narrowed to, said in words with a way out. */}
        {ready && (filtersOn > 0 || bucket) && (
          <div className="flex items-center gap-2 px-1 text-[14px]">
            <span className="flex-1 min-w-0 truncate text-white/75">
              Showing {[bucket ? BUCKET_LABELS[bucket].toLowerCase() : null,
                        scope === 'everyone' ? "everyone's" : scope === 'unassigned' ? 'unassigned' : 'my',
                        'tasks', projectLabel ? `in ${projectLabel}` : null].filter(Boolean).join(' ')}
            </span>
            <button type="button" onClick={() => { setBucket(null); setScope('mine'); setProjectFilter(null) }}
              className="h-9 px-3 rounded-full bg-white/[0.07] text-white/80 font-semibold flex items-center gap-1 active:bg-white/15">
              <X size={14} />Clear
            </button>
          </div>
        )}

        {ready && <div className="lg:hidden">{unassignedLine}</div>}
        {ready && <div className="lg:hidden">{weekStrip}</div>}

        {/* The list. */}
        <div className="flex flex-col gap-2 pb-4">
          {loading && (
            <div className="flex items-center justify-center h-40">
              <span className="w-9 h-9 rounded-full border-2 border-white/20 border-t-green-400 animate-spin" />
            </div>
          )}
          {!loading && error && tasks.length === 0 && (
            <div className="flex flex-col items-center gap-2 py-10 text-center px-4">
              <p className="text-white/80 text-base">{error}</p>
              <p className="text-white/55 text-[14px] mt-1">
                {errorKind === 'unconfigured' ? 'Connect a Notion workspace in Settings → Notion and share your boards with the integration.'
                 : errorKind === 'auth'      ? 'A workspace token no longer works. Check Settings → Notion → Teams.'
                 : errorKind === 'access'    ? 'In Notion, open the database, tap ··· → Connections, and add this integration.'
                 : errorKind === 'rate'      ? 'Too many requests in a short time. It clears itself; try again in a minute.'
                 : errorKind === 'offline'   ? 'The dashboard server is not answering. Check that it is running.'
                 : 'Tap Try again.'}
              </p>
              <button type="button" onClick={onRefresh}
                className="mt-3 h-12 px-6 rounded-2xl bg-white/10 text-white/90 text-[14px] font-semibold active:bg-white/15">
                Try again
              </button>
            </div>
          )}
          {!loading && error && tasks.length > 0 && (
            <p className="text-[14px] text-amber-200/90 px-1">{error} · showing the last list that loaded</p>
          )}
          {ready && !anyTaskBoard && (
            <p className="text-[14px] text-white/60 px-1 py-4 text-center">
              No to-do board yet. In Settings → Notion, add a board or set one's role to Tasks.
            </p>
          )}
          {ready && anyTaskBoard && pending.length === 0 && (
            <div className="flex flex-col items-center gap-2 py-8">
              {bucket || projectFilter || scope !== 'mine'
                ? <p className="text-white/60 text-base">{scope === 'unassigned' ? 'Nothing unassigned.' : 'No tasks match the current filter.'}</p>
                : <><Check size={40} className="text-green-400" /><p className="text-green-400 font-semibold mt-1">All done!</p></>}
            </div>
          )}
          {ready && groups.map(g => (
            <div key={g.bucket} className="flex flex-col gap-2">
              <SectionLabel tone={g.bucket === 'overdue' ? 'red' : g.bucket === 'today' ? 'amber' : 'plain'} count={g.tasks.length}>
                {BUCKET_LABELS[g.bucket]}
              </SectionLabel>
              {g.tasks.map(row)}
            </div>
          ))}
          {/* Completed tasks live behind a collapsed header so the active queue
              stays short; the count still gives the day's sense of progress. */}
          {ready && done.length > 0 && (
            <>
              <button type="button" onClick={() => setShowDone(v => !v)}
                className="h-11 flex items-center gap-2 px-1 mt-1 active:opacity-70">
                {showDone ? <ChevronDown size={16} className="text-white/55" /> : <ChevronRight size={16} className="text-white/55" />}
                <span className="text-[13px] font-semibold uppercase tracking-widest text-white/60">Done</span>
                <span className="text-[13px] text-white/45 tabular-nums">{done.length}</span>
              </button>
              {showDone && done.map(row)}
            </>
          )}
        </div>

        {/* Adding is the one action on this screen, so it is a real button,
            pinned to the bottom of the list as Draw pins its Draw button. It
            replaces two floating circles that sat on top of the rows. */}
        {ready && schema && anyTaskBoard && (
          <div className="sticky bottom-0 z-10 -mx-1 px-1 pt-3 pb-1 bg-gradient-to-t from-[#07090d] via-[#07090d]/90 to-transparent">
            {voice.listening && (
              <div className="mb-2 bg-blue-500/20 backdrop-blur-md border border-blue-500/40 rounded-2xl px-4 py-2.5">
                <p className="text-[13px] font-semibold text-blue-200 uppercase tracking-widest">Listening…</p>
                <p className="text-[15px] text-white min-h-[1.4em]">{voice.interim || 'Say the task'}</p>
              </div>
            )}
            <div className="flex gap-2">
              <button type="button" onClick={() => setCreating(true)}
                className="flex-1 h-14 rounded-2xl bg-green-500 text-black text-[16px] font-bold flex items-center justify-center gap-2 active:scale-[0.98] shadow-lg shadow-green-500/20">
                <Plus size={22} strokeWidth={2.6} />Add a task
              </button>
              {voice.supported && (
                <button type="button" onClick={voice.listening ? voice.stop : dictateTask}
                  aria-label={voice.listening ? 'Stop listening' : 'Say a task'}
                  className={`w-14 h-14 rounded-2xl flex items-center justify-center active:scale-95 border
                    ${voice.listening ? 'bg-red-500 text-white border-red-400 animate-pulse' : 'bg-white/[0.08] text-white/85 border-hairline'}`}>
                  <Mic size={22} />
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {/* The side column, on a computer only. */}
      {ready && (
        <aside className="hidden lg:flex flex-col gap-4 lg:sticky lg:top-0">
          {me && (
            <div className="flex flex-col gap-1.5">
              <SectionLabel>My tasks{teamName ? ` · ${teamName}` : ''}</SectionLabel>
              {focusStrip}
            </div>
          )}
          {unassignedLine}
          {weekList}
        </aside>
      )}

      {filtering && (
        <Sheet title="Filter tasks" onClose={() => setFiltering(false)}
          footer={
            <div className="flex gap-2">
              <button type="button" onClick={() => { setScope('mine'); setProjectFilter(null); setBucket(null) }}
                className="h-12 px-5 rounded-2xl bg-white/[0.07] text-white/80 text-[14px] font-semibold active:bg-white/15">Reset</button>
              <button type="button" onClick={() => { onRefresh(); setFiltering(false) }}
                className="h-12 px-4 rounded-2xl bg-white/[0.07] text-white/80 text-[14px] font-semibold flex items-center gap-1.5 active:bg-white/15">
                <RotateCw size={16} />Reload
              </button>
              <button type="button" onClick={() => setFiltering(false)}
                className="flex-1 h-12 rounded-2xl bg-green-500 text-black text-[15px] font-bold active:bg-green-400">
                Show {pending.length} {pending.length === 1 ? 'task' : 'tasks'}
              </button>
            </div>
          }>
          {me && (
            <div className="flex flex-col gap-2">
              <span className="text-[13px] font-semibold uppercase tracking-widest text-white/60">Whose</span>
              <Segmented label="Whose tasks" value={scope}
                onChange={s => { setScope(s); if (s !== 'mine') setBucket(null) }}
                options={[{ id: 'mine', label: 'Mine' }, { id: 'everyone', label: 'Everyone' }, { id: 'unassigned', label: 'Unassigned' }]} />
            </div>
          )}
          {hasProjects && (
            <div className="flex flex-col gap-2">
              <span className="text-[13px] font-semibold uppercase tracking-widest text-white/60">Project</span>
              <div className="flex flex-col gap-1.5">
                {[{ id: null as string | null, icon: '🗂️', title: 'All projects', count: scoped.filter(t => !t.done).length },
                  ...projectsInUse.list.map(p => ({ id: p.id as string | null, icon: p.project.icon ?? '📁', title: p.project.title, count: p.count })),
                  ...(projectsInUse.unassigned > 0 ? [{ id: '__none__' as string | null, icon: '·', title: 'No project', count: projectsInUse.unassigned }] : []),
                ].map(p => {
                  const on = projectFilter === p.id
                  return (
                    <button key={p.id ?? 'all'} type="button" onClick={() => setProjectFilter(p.id)}
                      className={`h-12 px-4 rounded-2xl flex items-center gap-3 text-left text-[15px] border transition-colors
                        ${on ? 'bg-green-500/20 border-green-400/40 text-white' : 'bg-white/[0.04] border-hairline text-white/80 active:bg-white/10'}`}>
                      <span className="w-6 text-center">{p.icon}</span>
                      <span className="flex-1 min-w-0 truncate font-medium">{p.title}</span>
                      <span className="text-white/50 tabular-nums text-[14px]">{p.count}</span>
                      {on && <Check size={18} className="text-green-300" />}
                    </button>
                  )
                })}
              </div>
            </div>
          )}
          {!me && !hasProjects && <p className="text-[14px] text-white/60">Pick who you are to filter by whose tasks they are.</p>}
        </Sheet>
      )}

      {creating && schema && (
        <CreateTaskSheet schema={schema} schemas={schemas} boards={boards} teams={teams} onSave={onCreate} onClose={() => setCreating(false)} />
      )}
      {editing && (() => {
        // Read the task fresh from the list on every render, so the sheet
        // shows the optimistic update the moment a chip is tapped.
        const task = tasks.find(t => t.id === editing)
        if (!task) return null
        const sch = schemas[task.dbId] ?? schema
        if (!sch) return null
        const tm = teamOfBoard(task.dbId)
        return (
          <TaskSheet
            task={task}
            schema={sch}
            projects={projects}
            sourceTitle={showSource ? (boardById.get(task.dbId)?.title ?? null) : null}
            team={tm ? { name: tm.name, color: tm.color } : null}
            me={me}
            onUpdate={fields => onUpdate(task.id, fields)}
            onArchive={onArchive ? () => onArchive(task.id) : undefined}
            onOpenPage={() => { setEditing(null); client.navigate({ kind: 'page', id: task.id }) }}
            onClose={() => setEditing(null)}
          />
        )
      })()}
    </div>
  )
}
