// Small helpers shared by the Time panel's tabs (kept out of parts.tsx so that
// file exports components only, for fast refresh).

/** The Time panel's accent: the hub card's yellow. */
export const TIME_ACCENT = '#facc15'

/** Remembered per device, like the Draw tab's own choices. */
export function loadPref<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  try {
    const v = localStorage.getItem(key)
    return v && (allowed as readonly string[]).includes(v) ? (v as T) : fallback
  } catch { return fallback }
}
export function savePref(key: string, value: string) {
  try { localStorage.setItem(key, value) } catch { /* private mode */ }
}
