import type { ImageStyle } from '../../../hooks/useImages'

/** A raw checkpoint filename made readable; a workflow style already has a label. */
export function styleName(st: ImageStyle | undefined): string {
  if (!st) return ''
  if (st.kind === 'workflow') return st.label
  return st.label
    .replace(/\.(safetensors|ckpt|sft)$/i, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .map(w => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ')
}
