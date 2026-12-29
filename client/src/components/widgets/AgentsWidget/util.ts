// Small things the Claude corner's files share that are not components.

/** The last part of a path, Windows or not: the name a person calls the folder. */
export const lastSeg = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p

export const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** Copy to the clipboard, with the old-fashioned way behind it for a page that is refused the new one. */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    let ok = false
    try { ok = document.execCommand('copy') } catch { /* nothing more to try */ }
    ta.remove()
    return ok
  }
}

/**
 * Bring `el` to the top of the panel. By hand rather than scrollIntoView, for
 * TouchInput's reason: that call walks every ancestor, and the app's root can
 * be scrolled by script though not by a finger. This moves only the nearest
 * container a finger could scroll.
 */
export function scrollToInPanel(el: HTMLElement | null, offset = 88): void {
  if (!el) return
  for (let node = el.parentElement; node; node = node.parentElement) {
    const oy = getComputedStyle(node).overflowY
    if ((oy === 'auto' || oy === 'scroll') && node.scrollHeight > node.clientHeight + 1) {
      const delta = el.getBoundingClientRect().top - node.getBoundingClientRect().top - offset
      node.scrollBy({ top: delta, behavior: 'smooth' })
      return
    }
  }
}

/**
 * The command inside a sentence such as "Not signed in. Run `claude auth
 * login` on LOKLO_PC.", so it can be shown on a line of its own to copy.
 * Backticks first, then a quoted program with its arguments, then a bare
 * `claude …` sign-in command. Null when the sentence names none: a guessed
 * command on a wall is worse than the sentence alone.
 */
export function commandIn(sentence: string): string | null {
  const ticked = /`([^`]+)`/.exec(sentence)
  if (ticked) return ticked[1].trim()
  const quoted = /("[^"]*claude[^"]*"(?:\s+[\w/-]+)+)/i.exec(sentence)
  if (quoted) return quoted[1].trim()
  const bare = /\bclaude(?:\.exe)?\s+(?:auth\s+login|\/login|login|setup-token)\b/.exec(sentence)
  return bare ? bare[0] : null
}

/** localStorage that cannot throw (private mode, a full disk, a kiosk profile that forbids it). */
export const local = {
  get(key: string): string | null {
    try { return localStorage.getItem(key) } catch { return null }
  },
  set(key: string, value: string): void {
    try { localStorage.setItem(key, value) } catch { /* remembered for this visit only */ }
  },
}
