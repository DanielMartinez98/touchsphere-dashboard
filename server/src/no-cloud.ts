// ── No Ollama cloud ──────────────────────────────────────────────────────────
//
// Daniel, 2027-01-02: "Stop using ollama.com". Every model runs on an AI box,
// and search runs on SearXNG → DuckDuckGo → Wikipedia. So an OLLAMA_URL (or
// OLLAMA_IMAGE_URL / OLLAMA_GUIDE_URL) still saying https://ollama.com in an
// old .env is read as "the AI box", and Ollama's hosted web_search/web_fetch
// are not called even when OLLAMA_API_KEY is set.
// OLLAMA_ALLOW_CLOUD=1 brings both back.

import { aiBoxes } from './ai-box'

export function cloudAllowed(): boolean {
  return /^(1|true|yes|on)$/i.test((process.env['OLLAMA_ALLOW_CLOUD'] ?? '').trim())
}

/** True for Ollama's hosted service (ollama.com and its subdomains). */
export function isOllamaCloud(url: string): boolean {
  try {
    const h = new URL(url).hostname.toLowerCase()
    return h === 'ollama.com' || h.endsWith('.ollama.com')
  } catch {
    return false
  }
}

/**
 * An Ollama base URL with the cloud taken out: ollama.com becomes the first
 * AI box on Ollama's port, which the AI box then re-points to the selected
 * box per call like any other box-bound URL. Without AI_BOXES it is Ollama on
 * the docker host, the app's oldest default.
 */
export function localOllama(url: string): string {
  if (cloudAllowed() || !isOllamaCloud(url)) return url
  const box = aiBoxes()[0]
  return box ? `http://${box.host}:11434` : 'http://host.docker.internal:11434'
}

/** The key for Ollama's hosted search and fetch: '' unless the cloud is allowed. */
export function hostedSearchKey(): string {
  return cloudAllowed() ? (process.env['OLLAMA_API_KEY'] ?? '') : ''
}
