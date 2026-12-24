import { useEffect, useState } from 'react'

/** True from `px` wide up, following resizes and rotation. */
export function useMinWidth(px: number): boolean {
  const query = `(min-width: ${px}px)`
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
