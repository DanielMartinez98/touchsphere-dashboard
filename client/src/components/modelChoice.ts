/** Types and small helpers shared by the model picker (Prompts) and the AI models list. */

export interface ModelOption {
  name: string
  backend: 'ollama' | 'llama'
  where: string
  size?: number
  params?: string
  quant?: string
  vision?: boolean
  cloud?: boolean
  usable: boolean
}

export interface ModelUse {
  at: number
  model: string
  backup: boolean
  wanted?: string
  why?: string
  ok: boolean
  where?: string
}

export interface ModelChoice {
  task: string
  /** The model this job uses right now. */
  model: string
  /** What was picked by hand; '' = the default. */
  setting: string
  defaultModel: string
  defaultFrom: string
  /** The job is shown pictures, so the model must be able to see. */
  vision: boolean
  /** What answers when the main model fails, '' when nothing does. */
  backup: string
  options: ModelOption[]
  optionsError?: string
  last: ModelUse | null
}

/** "gemma4" and "gemma4:latest" are the same model to Ollama. */
export function sameModel(a: string, b: string): boolean {
  const n = (x: string) => x.trim().toLowerCase().replace(/:latest$/, '')
  return !!a && n(a) === n(b)
}

export function gb(bytes?: number): string {
  if (!bytes) return ''
  return bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`
}

export function ago(at: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - at) / 1000))
  if (s < 60) return 'just now'
  const m = Math.round(s / 60)
  if (m < 60) return `${m} min ago`
  const h = Math.round(m / 60)
  if (h < 48) return `${h} h ago`
  return `${Math.round(h / 24)} days ago`
}

