import { useEffect, useState, useCallback, useRef } from 'react'
import { ChevronLeft, Search, LayoutList, ClipboardCheck, CalendarDays, Users } from 'lucide-react'
import type {
  NotionTask, NotionSchema, TaskFields, ProjectRef, NotionBoard, NotionTeam, CalendarItem, NotionErrorKind, NotionIdentity,
} from '../../../hooks/useNotion'
import { useNotionClient } from '../../../hooks/useNotionClient'
import MyWorkView   from './MyWorkView'
import AgendaView   from './AgendaView'
import TeamsView    from './TeamsView'
import BrowseView   from './BrowseView'
import SearchView   from './SearchView'
import PageView     from './PageView'
import DatabaseView from './DatabaseView'
import GroupsView   from './GroupsView'

interface Props {
  schema:     NotionSchema | null
  schemas:    Record<string, NotionSchema>
  boards:     NotionBoard[]
  teams:      NotionTeam[]
  tasks:      NotionTask[]
  items:      CalendarItem[]
  projects:   Record<string, ProjectRef>
  loading:    boolean
  error:      string | null
  errorKind:  NotionErrorKind | null
  me:         NotionIdentity | null
  onUpdate:   (id: string, fields: TaskFields) => void
  onCreate:   (fields: { title: string; status?: string; priority?: string; due?: string; dbId?: string }) => void
  onArchive?: (id: string) => void
  onRefresh:  () => void
  onRefreshSilent?: () => void
}

// The five tabs. Groups moved inside Browse (2026-09-11): it is a way of
// organising pages, which is what Browse is for, and the slot went to the
// Calendar and Teams. On a phone the label goes under the icon, small, rather
// than away: five bare icons left "which one is Teams" to guesswork.
const TABS: { kind: 'home' | 'calendar' | 'teams' | 'browse' | 'search'; label: string; short?: string; icon: React.ReactElement }[] = [
  { kind: 'home',     label: 'My work',  icon: <ClipboardCheck size={18} /> },
  { kind: 'calendar', label: 'Calendar', icon: <CalendarDays size={18} /> },
  { kind: 'teams',    label: 'Teams',    icon: <Users size={18} /> },
  { kind: 'browse',   label: 'Browse',   icon: <LayoutList size={18} /> },
  { kind: 'search',   label: 'Search',   icon: <Search size={18} /> },
]

const LS_TEAM = 'notion.team'

export default function NotionExpanded({
  schema, schemas, boards, teams, tasks, items, projects, loading, error, errorKind, me, onUpdate, onCreate, onArchive, onRefresh, onRefreshSilent,
}: Props) {
  const client = useNotionClient()
  const view   = client.current

  // Real title of the drilled-into page/database, reported up by the view once
  // its data loads. Reset on every navigation so a stale title never lingers.
  const [headerTitle, setHeaderTitle] = useState<string | null>(null)
  useEffect(() => { setHeaderTitle(null) }, [view])

  // The team filter every work view shares. Per device (localStorage): the
  // kiosk on the wall and the phone in a pocket can be looking at different
  // teams. A remembered team that no longer exists reads as "all".
  const [teamRaw, setTeamRaw] = useState<string | null>(() => { try { return localStorage.getItem(LS_TEAM) } catch { return null } })
  const team = teamRaw && teams.some(t => t.id === teamRaw) ? teamRaw : null
  const setTeam = useCallback((id: string | null) => {
    setTeamRaw(id)
    try { if (id) localStorage.setItem(LS_TEAM, id); else localStorage.removeItem(LS_TEAM) } catch { /* quota */ }
  }, [])

  // Where the Calendar opens (a day tapped on My work's strip) and how My
  // work opens when reached from a team card. Keys, so the views remount
  // with the new starting point rather than syncing state in an effect.
  const [agendaDay, setAgendaDay] = useState<string | null>(null)
  const [workFocus, setWorkFocus] = useState<{ project?: string; scope?: 'unassigned' | 'everyone'; key: number } | null>(null)

  // Each tab starts at its top. The views share one scroll container, and a
  // Calendar opened from the bottom of a long task list used to open scrolled
  // to its own bottom.
  const scroller = useRef<HTMLDivElement>(null)
  const viewId = view.kind === 'page' || view.kind === 'database' ? view.id : ''
  useEffect(() => { scroller.current?.scrollTo({ top: 0 }) }, [view.kind, viewId])

  const openDay = useCallback((day: string) => { setAgendaDay(day); client.replace({ kind: 'calendar' }) }, [client])

  const drilled = view.kind === 'page' || view.kind === 'database'
  const title =
    view.kind === 'page'     ? (headerTitle ?? 'Page') :
    view.kind === 'database' ? (headerTitle ?? 'Database') : ''

  return (
    <div className="flex flex-col h-full pt-7 relative">
      {/* Main navigation, in the top row beside the corner's close button
          (pr-16 keeps clear of it) rather than under 64px of empty header.
          A phone gets each tab as an icon over a short label, the way an
          iPhone tab bar reads; wider screens put them side by side. */}
      <div className="flex-shrink-0 pl-4 pr-16 pb-3 w-full max-w-[1400px] mx-auto">
        <div role="tablist" aria-label="Tasks views" className="flex gap-1 p-1 rounded-2xl bg-white/5 border border-hairline">
          {TABS.map(t => {
            const active = view.kind === t.kind || (t.kind === 'browse' && view.kind === 'groups')
            return (
              <button key={t.kind} type="button" role="tab" aria-selected={active}
                onClick={() => t.kind === 'home' ? client.goHome() : client.replace({ kind: t.kind })}
                aria-label={t.label}
                className={`flex-1 min-w-0 h-12 sm:h-11 rounded-xl font-semibold flex flex-col sm:flex-row items-center justify-center gap-0.5 sm:gap-1.5 transition-colors border
                  ${active ? 'bg-green-500/20 text-white border-green-400/40' : 'text-white/60 border-transparent active:bg-white/[0.07]'}`}>
                {t.icon}<span className="text-[11px] sm:text-[14px] leading-none truncate max-w-full">{t.short ?? t.label}</span>
              </button>
            )
          })}
        </div>
      </div>

      {/* Title row: only when drilled into a page/database. */}
      {(drilled || client.canGoBack) && (
        <div className="flex-shrink-0 px-4 pb-2 flex items-center gap-2 w-full max-w-[1400px] mx-auto">
          {client.canGoBack ? (
            <button type="button" onClick={client.back}
              className="h-11 pl-2 pr-4 rounded-full bg-white/[0.07] text-white/80 flex items-center gap-1 text-[14px] font-semibold active:scale-95 shrink-0"
              aria-label="Back"><ChevronLeft size={20} />Back</button>
          ) : null}
          <span className="text-lg font-semibold text-white flex-1 truncate">{title}</span>
        </div>
      )}

      {/* Active view */}
      <div ref={scroller} className="flex-1 min-h-0 overflow-y-auto px-4 pb-6 scroll-fade-y">
        <div className="w-full max-w-[1400px] mx-auto">
        {view.kind === 'home' && (
          <MyWorkView
            key={workFocus?.key ?? 0}
            schema={schema}
            schemas={schemas}
            boards={boards}
            teams={teams}
            tasks={tasks}
            items={items}
            projects={projects}
            loading={loading}
            error={error}
            errorKind={errorKind}
            me={me}
            team={team}
            setTeam={setTeam}
            initialProject={workFocus?.project ?? null}
            initialScope={workFocus?.scope ?? 'mine'}
            client={client}
            onUpdate={onUpdate}
            onCreate={onCreate}
            onArchive={onArchive}
            onRefresh={onRefresh}
            onRefreshSilent={onRefreshSilent}
            onOpenDay={openDay}
          />
        )}
        {view.kind === 'calendar' && (
          <AgendaView
            key={agendaDay ?? 'today'}
            schema={schema}
            schemas={schemas}
            boards={boards}
            teams={teams}
            tasks={tasks}
            items={items}
            projects={projects}
            me={me}
            team={team}
            setTeam={setTeam}
            initialDay={agendaDay}
            client={client}
            onUpdate={onUpdate}
            onArchive={onArchive}
          />
        )}
        {view.kind === 'teams' && (
          <TeamsView
            schemas={schemas}
            boards={boards}
            teams={teams}
            tasks={tasks}
            items={items}
            projects={projects}
            me={me}
            client={client}
            onOpenWork={(teamId, opts) => { setTeam(teamId); setWorkFocus({ ...opts, key: Date.now() }); client.goHome() }}
            onOpenCalendar={teamId => { setTeam(teamId); setAgendaDay(null); client.replace({ kind: 'calendar' }) }}
            onUpdate={onUpdate}
            onArchive={onArchive}
          />
        )}
        {view.kind === 'browse'   && <BrowseView   client={client} />}
        {view.kind === 'search'   && <SearchView   client={client} />}
        {view.kind === 'groups'   && <GroupsView   client={client} />}
        {view.kind === 'page'     && <PageView     pageId={view.id} client={client} onTitle={setHeaderTitle} />}
        {view.kind === 'database' && <DatabaseView dbId={view.id} client={client} onTitle={setHeaderTitle} />}
        </div>
      </div>
    </div>
  )
}
