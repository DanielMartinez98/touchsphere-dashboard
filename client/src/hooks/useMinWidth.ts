import { useEffect, useState } from 'react'

/** True while a media query matches, following resizes and rotation. */
export function useMedia(query: string): boolean {
  const [on, setOn] = useState(() => typeof window !== 'undefined' && window.matchMedia(query).matches)
  useEffect(() => {
    const m = window.matchMedia(query)
    const change = () => setOn(m.matches)
    change()
    m.addEventListener('change', change)
    return () => m.removeEventListener('change', change)
  }, [query])
  return on
}

/** True from `px` wide up, following resizes and rotation. */
export function useMinWidth(px: number): boolean {
  return useMedia(`(min-width: ${px}px)`)
}
