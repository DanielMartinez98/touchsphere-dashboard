// Small pieces of text and colour the Mail panel draws from: the time on a row,
// the day a group of rows belongs to, the size of a file, and the round
// initials beside a sender.

/** Relative for the last day, then the date: a mail list is scanned, not read. */
export function when(iso: string): string {
  if (!iso) return ''
  const d = new Date(iso)
  const mins = (Date.now() - d.getTime()) / 60_000
  if (mins < 1) return 'now'
  if (mins < 60) return `${Math.round(mins)}m`
  if (mins < 24 * 60) return `${Math.round(mins / 60)}h`
  const days = mins / (24 * 60)
  if (days < 7) return d.toLocaleDateString([], { weekday: 'short' })
  return d.toLocaleDateString([], { day: 'numeric', month: 'short' })
}

/** The heading a row sits under. Gmail returns newest first, so runs are contiguous. */
export function dayGroup(iso: string): string {
  if (!iso) return 'Older'
  const d = new Date(iso)
  const start = new Date(); start.setHours(0, 0, 0, 0)
  const day = 24 * 60 * 60 * 1000
  const t = d.getTime()
  if (t >= start.getTime()) return 'Today'
  if (t >= start.getTime() - day) return 'Yesterday'
  if (t >= start.getTime() - 6 * day) return 'This week'
  if (d.getFullYear() === start.getFullYear()) return d.toLocaleDateString([], { month: 'long' })
  return String(d.getFullYear())
}

/** "Dec 21, 5:53 PM" for this year, the year added otherwise. */
export function fullDate(iso: string): string {
  if (!iso) return ''
  const d = new Date(iso)
  const sameYear = d.getFullYear() === new Date().getFullYear()
  return d.toLocaleString([], {
    month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }),
    hour: 'numeric', minute: '2-digit',
  })
}

export function fmtSize(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

/** One or two letters for the round badge beside a sender. */
export function initials(name: string): string {
  const clean = name.replace(/["<>]/g, '').replace(/@.*/, '').trim()
  const words = clean.split(/[\s._-]+/).filter(w => /\p{L}|\p{N}/u.test(w))
  if (words.length === 0) return '?'
  const first = [...words[0]][0] ?? ''
  const second = words.length > 1 ? [...words[words.length - 1]][0] ?? '' : ''
  return (first + second).toUpperCase()
}

// Muted hues that read on black and keep white text legible. The same sender
// always gets the same one, so a name is found by colour on the second visit.
const HUES = ['#2f6f9f', '#6a4c9c', '#2f8a6a', '#9c5a2f', '#8a2f5a', '#4c6a9c', '#5a8a2f', '#9c2f3f']
export function avatarColor(key: string): string {
  let h = 0
  for (const ch of key.toLowerCase()) h = (h * 31 + ch.charCodeAt(0)) >>> 0
  return HUES[h % HUES.length]
}

/** "daniel" from "daniel@example.com": what fits on a button. */
export function shortAccount(email: string): string {
  return email.split('@')[0] || email
}
