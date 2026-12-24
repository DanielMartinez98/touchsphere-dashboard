import { useState, useEffect, useCallback } from 'react'
import { RotateCw } from 'lucide-react'
import type { NotionClient } from '../../../hooks/useNotionClient'
import type { Workspace, WorkspaceItem } from './notion-types'
import Tile from './Tile'
import AddToGroupSheet from './AddToGroupSheet'
import { useNotionGroups } from '../../../hooks/useNotionGroups'
import GroupsView from './GroupsView'
import { Segmented, SectionLabel } from './ui'

export default function BrowseView({ client }: { client: NotionClient }) {
  const [ws,      setWs]      = useState<Workspace | null>(null)
  const [loading, setLoading] = useState(true)
  const [error,   setError]   = useState<string | null>(null)
  const [tab,     setTab]     = useState<'all' | 'databases' | 'pages' | 'groups'>('all')
  // Item targeted by a long-press, opens the bottom sheet.
  const [adding,  setAdding]  = useState<{ item: WorkspaceItem; kind: 'page' | 'database' } | null>(null)

  const groups = useNotionGroups()

  const load = useCallback(async (force = false) => {
    setLoading(true)
    setError(null)
    try { setWs(await client.getWorkspace(force)) }
    catch (e: any) { setError(e.message ?? 'Failed to load workspace') }
    finally { setLoading(false) }
  }, [client])

  useEffect(() => { void load() }, [load])

  if (loading) {
    return <div className="flex justify-center py-12"><span className="w-8 h-8 rounded-full border-2 border-white/20 border-t-green-400 animate-spin" /></div>
  }
  if (error || !ws) {
    return <p className="text-sm text-red-400 px-4 py-6">{error ?? 'No workspace data'}</p>
  }

  // Top-level pages only — anything whose parent is a workspace or another
  // accessible page that's also in our list. We surface root pages first; the
  // rest of the tree is reachable via the page's own child blocks.
  const allParentIds = new Set([...ws.pages.map(p => p.id), ...ws.databases.map(d => d.id)])
  const rootPages = ws.pages.filter(p => {
    const parent = p.parent
    if (!parent) return true
    if (parent.type === 'workspace') return true
    if (parent.type === 'page_id'     && parent.page_id     && !allParentIds.has(parent.page_id))     return true
    if (parent.type === 'database_id' && parent.database_id && !allParentIds.has(parent.database_id)) return true
    return false
  })

  const showDbs   = tab === 'all' || tab === 'databases'
  const showPages = tab === 'all' || tab === 'pages'

  return (
    <div className="flex flex-col gap-3 px-1">
      <div className="flex items-center gap-2">
        <h2 className="text-xl font-bold font-display text-white flex-1">Workspace</h2>
        <button type="button" onClick={() => load(true)} aria-label="Refresh"
          className="w-11 h-11 rounded-full bg-glass-2 text-white/60 flex items-center justify-center active:scale-90"><RotateCw size={18} /></button>
      </div>

      <p className="text-[14px] text-white/55 px-1">Hold any item to add it to a group.</p>

      {/* Groups (the user's own folders of pages and databases) live here since
          2026-09-11 — they are a way of organising the workspace, which is
          what Browse is for; the tab bar slot went to Calendar and Teams. */}
      <Segmented label="What to show" value={tab} onChange={setTab}
        options={[
          { id: 'all',       label: <>All <span className="text-white/50 tabular-nums">{ws.databases.length + rootPages.length}</span></> },
          { id: 'databases', label: <>Databases <span className="text-white/50 tabular-nums">{ws.databases.length}</span></> },
          { id: 'pages',     label: <>Pages <span className="text-white/50 tabular-nums">{rootPages.length}</span></> },
          { id: 'groups',    label: <>Groups <span className="text-white/50 tabular-nums">{groups.groups.length}</span></> },
        ]} />

      {tab === 'groups' && <GroupsView client={client} />}

      {showDbs && ws.databases.length > 0 && (
        <div className="flex flex-col gap-1.5">
          {tab === 'all' && <SectionLabel count={ws.databases.length}>Databases</SectionLabel>}
          <div className="grid gap-1.5 lg:grid-cols-2 xl:grid-cols-3">
          {ws.databases.map(d => (
            <Tile key={d.id} title={d.title} icon={d.icon} kind="database"
                  inGroupCount={groups.groupsContaining(d.id).length}
                  onTap={() => client.navigate({ kind: 'database', id: d.id })}
                  onLongPress={() => setAdding({ item: d, kind: 'database' })} />
          ))}
          </div>
        </div>
      )}

      {showPages && rootPages.length > 0 && (
        <div className="flex flex-col gap-1.5">
          {tab === 'all' && <SectionLabel count={rootPages.length}>Pages</SectionLabel>}
          <div className="grid gap-1.5 lg:grid-cols-2 xl:grid-cols-3">
          {rootPages.map(p => (
            <Tile key={p.id} title={p.title} icon={p.icon} kind="page"
                  inGroupCount={groups.groupsContaining(p.id).length}
                  onTap={() => client.navigate({ kind: 'page', id: p.id })}
                  onLongPress={() => setAdding({ item: p, kind: 'page' })} />
          ))}
          </div>
        </div>
      )}

      {showPages && tab === 'pages' && rootPages.length === 0 && (
        <p className="text-base text-white/45 italic text-center py-6">No top-level pages shared with this integration.</p>
      )}

      {tab !== 'groups' && (
        <p className="text-[14px] text-white/50 text-center pt-3">
          Share more pages or databases with your integration in Notion to see them here.
        </p>
      )}

      {adding && (
        <AddToGroupSheet
          item={adding.item}
          kind={adding.kind}
          groups={groups}
          onClose={() => setAdding(null)}
        />
      )}
    </div>
  )
}
