// Which graphics chip this is, and whether it is a slow one. Its own file so
// main.tsx can ask at boot without loading three with it.

let slowGpu: boolean | null = null
let gpuName = ''

/** The graphics chip's own name, as far as the browser tells. */
export function gpuRenderer(): string {
  void isSlowGpu()
  return gpuName
}

/** True on a Raspberry Pi's graphics (V3D / VideoCore) and on software
 *  rendering. Asked of WebGL once and kept. */
export function isSlowGpu(): boolean {
  if (slowGpu !== null) return slowGpu
  slowGpu = false
  try {
    const canvas = document.createElement('canvas')
    const gl = (canvas.getContext('webgl2') ?? canvas.getContext('webgl')) as WebGLRenderingContext | null
    if (gl) {
      const ext = gl.getExtension('WEBGL_debug_renderer_info')
      gpuName = String(gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER) ?? '')
      slowGpu = /\bV3D\b|VideoCore|Broadcom|llvmpipe|softpipe|SwiftShader|Software/i.test(gpuName)
      gl.getExtension('WEBGL_lose_context')?.loseContext()
    }
  } catch { /* no WebGL: the avatar will say so itself */ }
  return slowGpu
}

/**
 * A slow chip gets no frosted glass (2026-12-29). The kiosk's own test on the
 * Pi 5: 19 fps as it was, 60 with `backdrop-filter` off everywhere, and 22
 * with the avatar hidden but the blur on. Every blurred card over the canvas
 * makes the compositor re-blur what is behind it each frame, and V3D cannot.
 * index.css does the rest under `:root[data-gpu="slow"]`; `?glass=on|off`
 * overrides for a look at either.
 */
export function applyGlassMode(): void {
  let forced: string | null = null
  try { forced = new URLSearchParams(window.location.search).get('glass') } catch { /* no window */ }
  const off = forced === 'off' || (forced !== 'on' && isSlowGpu())
  if (off) document.documentElement.dataset.gpu = 'slow'
  else delete document.documentElement.dataset.gpu
}

/** True where the frosted glass is off, so a card can be drawn more solid. */
export function glassOff(): boolean {
  try { return document.documentElement.dataset.gpu === 'slow' } catch { return false }
}
