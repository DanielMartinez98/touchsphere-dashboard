// The two choosers the Mail panel opens: which account, and which folder.
//
// Both used to be rows of small chips in the panel itself — the accounts as a
// scroller of bare usernames, and "More" unfolding nine more chips over the
// list. They are bottom sheets now, the Draw panel's model picker pattern: one
// button in the panel names what is chosen, the sheet lists the rest with
// their unread counts in rows a fingertip can hit, and nothing native pops up
// (TouchKio draws the OS popups badly).

import type { ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Check, X, Inbox, Star, Tag, Users, Megaphone, MessagesSquare, ShieldAlert, Bell, Flag, type LucideIcon } from 'lucide-react'
import type { MailLabel } from '../../../hooks/useMail'
import { avatarColor, initials } from './mailFormat'

export function Sheet({ title, icon, onClose, children }: {
  title: string
  icon: ReactNode
  onClose: () => void
  children: ReactNode
}) {
  return createPortal(
    <div className="fixed inset-0 z-[9150] flex items-end sm:items-center justify-center bg-black/70" onClick={onClose}>
      <div
        role="dialog"
        aria-label={title}
        onClick={e => e.stopPropagation()}
        className="w-full sm:max-w-lg max-h-[85vh] flex flex-col rounded-t-3xl sm:rounded-3xl bg-zinc-900 border border-hairline"
        style={{ paddingBottom: 'max(1rem, env(safe-area-inset-bottom))' }}
      >
        <div className="flex items-center gap-2 px-4 pt-4 pb-2">
          {icon}
          <h3 className="text-[17px] font-semibold text-white flex-1">{title}</h3>
          <button type="button" onClick={onClose} aria-label="Close" className="w-11 h-11 rounded-full bg-white/10 flex items-center justify-center text-white/70 active:scale-90">
            <X size={18} />
          </button>
        </div>
        <div className="overflow-y-auto px-4 pb-2 flex flex-col gap-2">{children}</div>
      </div>
    </div>,
    document.body,
  )
}

function SheetHeading({ children }: { children: ReactNode }) {
  return <span className="text-[12px] uppercase tracking-widest text-white/45 font-semibold mt-2 first:mt-1">{children}</span>
}

function SheetRow({ on, onClick, lead, label, sub, count, countLoud }: {
  on: boolean
  onClick: () => void
  lead: ReactNode
  label: string
  sub?: string
  count?: number
  countLoud?: boolean
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`w-full min-h-[56px] rounded-xl px-3 py-2 flex items-center gap-3 text-left border active:scale-[0.99] ${
        on ? 'bg-sky-500/20 border-sky-400/40 text-white' : 'bg-white/5 border-transparent text-white/80'}`}
    >
      {lead}
      <span className="min-w-0 flex-1">
        <span className="block text-[15px] font-semibold truncate">{label}</span>
        {sub && <span className="block text-[13px] text-white/45 truncate">{sub}</span>}
      </span>
      {!!count && (
        <span className={`text-[13px] tabular-nums font-semibold shrink-0 ${countLoud ? 'text-sky-300' : 'text-white/40'}`}>
          {count.toLocaleString()}
        </span>
      )}
      {on && <Check size={18} className="text-sky-300 shrink-0" />}
    </button>
  )
}

export function Avatar({ name, email, size = 40 }: { name: string; email: string; size?: number }) {
  return (
    <span
      aria-hidden
      className="rounded-full shrink-0 flex items-center justify-center text-white font-semibold"
      style={{ width: size, height: size, background: avatarColor(email || name), fontSize: Math.round(size * 0.38) }}
    >
      {initials(name || email)}
    </span>
  )
}

export function AccountSheet({ accounts, current, counts, onPick, onClose }: {
  accounts: { email: string }[]
  current: string
  counts: Map<string, number>
  onPick: (email: string) => void
  onClose: () => void
}) {
  return (
    <Sheet title="Which account" icon={<Users size={18} className="text-sky-300" />} onClose={onClose}>
      {accounts.map(a => {
        const n = counts.get(a.email) ?? 0
        return (
          <SheetRow
            key={a.email}
            on={a.email === current}
            onClick={() => onPick(a.email)}
            lead={<Avatar name={a.email} email={a.email} size={36} />}
            label={a.email}
            sub={n > 0 ? `${n.toLocaleString()} unread in Primary` : 'Primary is clear'}
          />
        )
      })}
      <span className="text-[13px] text-white/40 leading-snug mt-2">
        Accounts are added and muted in Settings → Mail.
      </span>
    </Sheet>
  )
}

const ICONS: Record<string, LucideIcon> = {
  CATEGORY_PERSONAL: Inbox, CATEGORY_UPDATES: Bell, STARRED: Star,
  CATEGORY_SOCIAL: Users, CATEGORY_PROMOTIONS: Megaphone, CATEGORY_FORUMS: MessagesSquare,
  SPAM: ShieldAlert, INBOX: Inbox, IMPORTANT: Flag,
}
export function LabelIcon({ id, size = 16, className = '' }: { id: string; size?: number; className?: string }) {
  const I = ICONS[id] ?? Tag
  return <I size={size} className={className} />
}

/** Every folder behind "More", grouped the way they differ. */
export function FolderSheet({ groups, current, onPick, onClose }: {
  groups: { title: string; labels: MailLabel[]; loud?: boolean }[]
  current: string
  onPick: (id: string) => void
  onClose: () => void
}) {
  return (
    <Sheet title="Folders" icon={<Inbox size={18} className="text-sky-300" />} onClose={onClose}>
      {groups.filter(g => g.labels.length > 0).map(g => (
        <div key={g.title} className="flex flex-col gap-2">
          <SheetHeading>{g.title}</SheetHeading>
          {g.labels.map(l => (
            <SheetRow
              key={l.id}
              on={l.id === current}
              onClick={() => onPick(l.id)}
              lead={<span className="w-9 h-9 rounded-xl bg-white/5 flex items-center justify-center text-white/60 shrink-0"><LabelIcon id={l.id} /></span>}
              label={l.name}
              count={l.unread}
              countLoud={g.loud}
            />
          ))}
        </div>
      ))}
    </Sheet>
  )
}
