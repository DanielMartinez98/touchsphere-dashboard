import type { CSSProperties } from 'react'
import { glassOff } from '../../utils/gpu'

/**
 * The surface every card on the home screen shares: dark frosted glass with
 * the card's own colour washed in from the top-left corner and a soft coloured
 * shadow under it, rather than a neon halo around a black box.
 */
export function glassStyle(accent?: string): CSSProperties {
  if (!accent) return {}
  // With no blur behind it (a slow graphics chip) the card has to carry its
  // own contrast, so the same wash sits on a nearly solid layer there.
  const wash = `linear-gradient(140deg, ${accent}2e 0%, ${accent}0d 42%, rgba(8,10,18,0.62) 100%)`
  return {
    background: glassOff() ? `${wash}, rgba(8,10,18,0.84)` : wash,
    borderColor: `${accent}40`,
    boxShadow: `0 18px 40px -18px ${accent}66, inset 0 1px 0 rgba(255,255,255,0.06)`,
  }
}

export const GLASS = 'bg-black/55 backdrop-blur-xl border border-white/10'
