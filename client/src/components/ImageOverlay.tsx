// The full-screen generated picture.
//
// Opened two ways, which is why it's a top-level overlay driven by a store
// rather than a piece of some widget's state: the assistant being asked out loud
// ("draw me a cat in a spacesuit"), and a tap on an earlier picture.
//
// THE STACK, top to bottom — the four portals that can be on screen together:
//
//   9400/9390  this picture / its backdrop
//   9200/9190  BrowserOverlay window / its backdrop
//   9100       GuideOverlay
//   9000       Widget's expanded overlay
//
// A picture goes on TOP of the browser window on purpose: it is the thing that
// was just asked for, and it can be asked for while a video is playing. The
// guide's 8900 → 9100 fix is the cautionary tale for guessing a band wrong —
// it rendered under the very list it was opened from and read as "nothing
// happened".
//
// The frame goes up BEFORE the picture exists. A render is ten to thirty
// seconds and the overlay opens at the moment the spoken reply is revealed, so
// the empty frame with its phase text IS the feedback that something is
// happening — the alternative is half a minute of silence after "drawing that
// for you now".
//
// Once the picture DOES exist, this is also where everything anyone actually
// does with one lives: step to the picture either side of it, take its prompt
// back to the compose field, or redraw the picture itself with a change. They
// belong here rather than in the gallery grid, because looking at a render full
// size is the moment you decide it's nearly right and want another go at it.

import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import {
  X, AlertTriangle, RefreshCw, ChevronLeft, ChevronRight, Copy, Check, Wand2, Brush, Info, Lasso, GitBranch, Sparkles, Clapperboard} from 'lucide-react'
import { closeImage, openImage, useImageJob, useImageTarget, type ImageJobState } from '../hooks/useImageOverlay'
import { usePlan, type EditPlan } from '../hooks/useEditPlan'
import ImageLineage from './ImageLineage'
import { redrawImage, reuseImagePrompt } from '../hooks/useImagePrompt'
import { animatorStyles, enhanceImage, upscalerStyle } from '../hooks/useImages'
import { onServerEvent } from '../hooks/useServerEvents'
import type { ImproverOutcome, StoredImage } from '../hooks/useImages'
import { ClipControls, ClipVideo } from './ClipVideo'
import { useKeyboardMode } from '../hooks/useKeyboardMode'
import AnimateSheet from './widgets/ImageWidget/AnimateSheet'

/**
 * The gallery entry, whole.
 *
 * It used to be trimmed to the three fields the arrows needed. It carries the
 * render settings now, and those belong to the same fetch: the picture and the
 * account of how it was made are one record, and splitting them would mean a
 * second request to answer a question asked by tapping ⓘ on a picture that is
 * already on screen.
 */
type GalleryEntry = StoredImage

/**
 * The gallery, for the sole purpose of knowing what sits either side of this
 * picture.
 *
 * Fetched here rather than handed in when the overlay opens, because it is
 * opened from three places — a thumbnail, a queue row, and a spoken
 * `generate_image` — and only one of those has the list to hand. One GET when
 * the frame goes up, and another whenever a render finishes, since the picture
 * being watched joins the list at the moment it lands.
 */
function useGallery(open: boolean): GalleryEntry[] {
  const [gallery, setGallery] = useState<GalleryEntry[]>([])
  const [tick, setTick] = useState(0)

  useEffect(() => {
    if (!open) return
    return onServerEvent('image', data => {
      const d = data as Record<string, unknown> | null
      if (d && d['status'] === 'ready') setTick(t => t + 1)
    })
  }, [open])

  useEffect(() => {
    if (!open) return
    let cancelled = false
    fetch('/api/image')
      .then(r => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((j: { images?: GalleryEntry[] }) => { if (!cancelled) setGallery(j.images ?? []) })
      // No neighbours is a perfectly good outcome: the arrows simply don't
      // appear, and the picture itself is unaffected.
      .catch(() => { if (!cancelled) setGallery([]) })
    return () => { cancelled = true }
  }, [open, tick])

  return gallery
}

export function ImageOverlay() {
  const target = useImageTarget()
  // A re-shown picture arrives with its url already on the payload and needs no
  // job tracking at all — the job it came from may not even exist any more.
  const done = !!target?.url
  // Following an edit plan: the frame's job is whichever step is on the GPU,
  // and while the plan is still being written there is no job at all — the
  // frame shows the planning phase in the same slot a render's phase goes.
  const plan = usePlan(target?.planId ?? null)
  const jobId = plan ? (plan.currentJobId || null) : (target?.jobId || null)
  const liveJob = useImageJob(jobId, done)
  const job: ImageJobState | null = liveJob ?? (plan ? planAsJob(plan) : null)
  const planStep = plan ? plan.steps.find(st => st.jobId === jobId) : undefined

  const url = target?.url ?? job?.url
  // Taken out of the queue before it started. Not an error — nothing went wrong
  // — but the frame must stop pretending a picture is coming, and "try again"
  // is exactly the right offer, since re-queueing is what undoes it.
  const cancelled = job?.status === 'cancelled'
  const failed = job?.status === 'failed' || cancelled
  // Queued behind other renders. Worth its own state: the phase text and the
  // progress bar are both about a render that has not begun.
  const waiting = job?.status === 'queued'

  const allPictures = useGallery(!!target)
  // A picture drawn for a model comparison pages through ITS board; any other
  // picture pages through the gallery without the test pictures in it — the
  // same split the Draw panel's grid makes.
  const openedId = target?.jobId
  const gallery = useMemo(() => {
    const openedCompare = openedId ? allPictures.find(g => g.id === openedId)?.compare : undefined
    return allPictures.filter(g => (openedCompare ? g.compare === openedCompare : !g.compare))
  }, [allPictures, openedId])
  // Closed by default and reset on every open. The details are an answer to a
  // question ("what drew this one?"), not part of looking at a picture — and a
  // panel that stayed open would take a third of the frame off the NEXT
  // picture, which is the one thing a full-screen viewer must not do.
  //
  // Derived from the target's `seq` in the render body rather than reset from an
  // effect — the same "derive state from props" pattern Drawing() below uses,
  // and for the same reason: an effect would paint the previous picture's open
  // panel for one frame before closing it.
  const seq = target?.seq ?? 0
  const [details, setDetails] = useState({ open: false, seq })
  if (details.seq !== seq) setDetails({ open: false, seq })

  const detailsOpen = details.open && details.seq === seq
  // Tapping the picture drops the frame — caption, buttons, border — and
  // shows nothing but the picture, edge to edge; tapping it again brings the
  // frame back. Same derive-from-seq pattern as the details panel, so paging
  // to the next picture with the arrows keeps you in full screen (the seq
  // changes but the state is carried over) while a fresh open starts framed.
  const [fill, setFill] = useState<{ on: boolean; seq: number; carried?: number }>({ on: false, seq })
  const filled = fill.on && (fill.seq === seq || fill.carried === seq)
  // A stored picture keeps the id of the job that drew it (remember() in
  // server/src/image.ts), so one id addresses both halves — which is what lets a
  // render finishing under the frame slot straight into the list without the
  // overlay having to re-point itself at a different id.
  const index = target ? gallery.findIndex(g => g.id === target.jobId) : -1
  const prev = index > 0 ? gallery[index - 1] : undefined
  const next = index >= 0 && index < gallery.length - 1 ? gallery[index + 1] : undefined
  const entry = index >= 0 ? gallery[index] : undefined
  // A clip made with "Animate" plays where the picture would be; its PNG is
  // the poster. From the gallery entry for a re-shown one, from the job for
  // one that has just finished under the frame.
  const videoUrl = entry?.videoUrl ?? job?.videoUrl
  // The <video> on screen, for the clip controls beside it and the space bar.
  const [videoEl, setVideoEl] = useState<HTMLVideoElement | null>(null)
  // The made clips either side of this one, skipping pictures, for the clip
  // bar's ⏮ / ⏭: the side arrows page through everything, these only through
  // clips, which is what "the next video" means.
  const prevClip = index > 0 ? [...gallery.slice(0, index)].reverse().find(g => g.videoUrl) : undefined
  const nextClip = index >= 0 ? gallery.slice(index + 1).find(g => g.videoUrl) : undefined
  // Download only where there is somewhere to keep the file: the kiosk has none.
  const canDownload = useKeyboardMode() === 'native'
  const clipDownload = videoUrl && canDownload
    ? { href: videoUrl, name: clipFileName(target?.prompt ?? '', target?.jobId ?? '') }
    : undefined

  const show = useCallback((entry: GalleryEntry) => {
    // Paging inside full screen stays in full screen: the next open's seq is
    // this one plus one, and the state is stamped with it ahead of time.
    setFill(f => (f.on ? { on: true, seq: f.seq, carried: seq + 1 } : f))
    openImage(entry.id, entry.prompt, entry.url)
  }, [seq])

  // Arrow keys, for the same reason a dialog closes on Escape: free on a desktop
  // browser, invisible on the kiosk.
  useEffect(() => {
    if (!target) return
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null
      // A focused scrub bar takes the arrows for itself (a few seconds back
      // or forward); a field keeps its own keys.
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return
      if (e.key === 'ArrowLeft'  && prev) show(prev)
      if (e.key === 'ArrowRight' && next) show(next)
      // Space pauses a clip, as in every video player.
      if (e.key === ' ' && videoEl) {
        e.preventDefault()
        if (videoEl.paused) void videoEl.play().catch(() => {})
        else videoEl.pause()
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [target, prev, next, show, videoEl])

  // A sideways swipe over the picture pages to the one either side, like the
  // arrows. The controls bar opts out (data-noswipe), so dragging the scrub
  // bar never turns the page, and the click a swipe ends with is swallowed so
  // it does not also fill the screen.
  const swipe = useRef<{ x: number; y: number; id: number } | null>(null)
  const swallowClick = useRef(false)
  const onSwipeStart = (e: ReactPointerEvent) => {
    if ((e.target as HTMLElement).closest('[data-noswipe]')) { swipe.current = null; return }
    swipe.current = { x: e.clientX, y: e.clientY, id: e.pointerId }
  }
  const onSwipeEnd = (e: ReactPointerEvent) => {
    const s0 = swipe.current
    swipe.current = null
    if (!s0 || s0.id !== e.pointerId) return
    const dx = e.clientX - s0.x
    const dy = e.clientY - s0.y
    if (Math.abs(dx) < 60 || Math.abs(dx) < Math.abs(dy) * 1.5) return
    const to = dx < 0 ? next : prev
    if (!to) return
    swallowClick.current = true
    window.setTimeout(() => { swallowClick.current = false }, 400)
    show(to)
  }
  const swipeHandlers = {
    // Vertical drags stay with the browser; sideways ones are ours, or the
    // browser would claim them and cancel the pointer before it lifts.
    style: { touchAction: 'pan-y' as const },
    onPointerDown: onSwipeStart,
    onPointerUp: onSwipeEnd,
    onPointerCancel: () => { swipe.current = null },
    onClickCapture: (e: { preventDefault(): void; stopPropagation(): void }) => {
      if (swallowClick.current) { e.preventDefault(); e.stopPropagation(); swallowClick.current = false }
    },
  }

  const retry = useCallback(() => {
    if (!target) return
    fetch('/api/image/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // A failed redraw is retried AS a redraw — same source, same strength.
      body: JSON.stringify({
        prompt: target.prompt,
        ...(job?.source ? { source: job.source, denoise: job.denoise ?? 0.65 } : {}),
      }),
    })
      .then(r => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      // Re-open on the NEW job id: the overlay follows one job, so pointing it
      // at the retry is what makes the frame start filling in again.
      .then((j: { id: string }) => openImage(j.id, target.prompt))
      .catch(err => console.error('[image] retry failed:', err))
  }, [target, job])

  if (!target) return null

  // ── Full screen: the picture and nothing else ──
  // Its own tree rather than a class toggle on the frame, because nothing of
  // the frame survives: no caption, no actions, no border, no inset, no
  // arrows. Only the close button — the picture, and the way out.
  if (filled && url) {
    return createPortal(
      <div className="fixed inset-0 z-[9400] bg-black flex items-center justify-center" {...swipeHandlers}>
        <button
          type="button"
          onClick={() => setFill({ on: false, seq })}
          aria-label="Back to the framed view"
          className="w-full h-full flex items-center justify-center"
        >
          {videoUrl
            ? <ClipVideo src={videoUrl} poster={url} onElement={setVideoEl} className="max-w-full max-h-full object-contain" />
            : <img src={url} alt={target.prompt} className="max-w-full max-h-full object-contain" />}
        </button>
        {/* A clip keeps its controls in full screen: pausing is the one
            thing everybody needs while looking at it. */}
        {videoUrl && (
          <ClipControls
            video={videoEl}
            onPrev={prevClip ? () => show(prevClip) : undefined}
            onNext={nextClip ? () => show(nextClip) : undefined}
            download={clipDownload}
            className="absolute left-1/2 -translate-x-1/2 w-[min(640px,calc(100%-1.5rem))]"
            style={{ bottom: 'max(1rem, env(safe-area-inset-bottom))' }}
          />
        )}
        {/* Only the way out. No arrows here: full screen is for looking at
            one picture, and the framed view a tap away still pages through
            them (the arrow keys still work from here on a keyboard). */}
        <div className="absolute top-0 right-0" style={{ paddingTop: 'max(0.75rem, env(safe-area-inset-top))', paddingRight: 'max(0.75rem, env(safe-area-inset-right))' }}>
          <CloseImageButton onClick={closeImage} />
        </div>
      </div>,
      document.body,
    )
  }

  return createPortal(
    <>
      {/* Tapping outside the frame closes it — the same gesture as the browser
          window's backdrop, so the two overlays behave identically. */}
      <div className="fixed inset-0 z-[9390] bg-black/70" onClick={closeImage} />

      {/* Insets are max()'d against the safe area so the frame clears a notch and
          a home indicator on a phone, and sits exactly where it always did on
          the kiosk, where every env() is 0. The bottom also clears the on-screen
          keyboard, since the panel under the picture holds a field.

          Two shapes. On a phone and the kiosk the picture is on top and what
          you do with it sits under it, at the thumb. On a computer the picture
          takes the height and the same panel stands beside it. */}
      <div
        className="fixed mx-auto max-w-[880px] lg:max-w-[1500px] z-[9400]
                   bg-[#08080b] rounded-3xl border border-hairline overflow-hidden shadow-2xl
                   grid grid-cols-1 grid-rows-[auto_minmax(0,1fr)_auto]
                   lg:grid-cols-[minmax(0,1fr)_400px] lg:grid-rows-[auto_minmax(0,1fr)]"
        style={{
          left:   'max(0.75rem, env(safe-area-inset-left))',
          right:  'max(0.75rem, env(safe-area-inset-right))',
          top:    'max(1.5rem, env(safe-area-inset-top))',
          bottom: 'max(1.5rem, env(safe-area-inset-bottom), calc(var(--ts-keyboard-h, 0px) + 0.5rem))',
        }}
      >

        {/* ── Header: what was asked for, and the way out ── */}
        <div className="min-w-0 flex items-start gap-3 px-4 pt-4 pb-3 lg:col-start-2 lg:row-start-1 lg:border-l lg:border-hairline">
          <div className="min-w-0 flex-1">
            <p className="text-[13px] text-white/55 font-semibold mb-1">
              {cancelled ? 'Taken out of the queue'
                : failed  ? 'Could not draw this'
                : url     ? `${videoUrl ? 'Clip' : 'Picture'}${index >= 0 ? ` ${index + 1} of ${gallery.length}` : ''}`
                : waiting ? 'In the queue'
                : 'Drawing'}
            </p>
            {plan && (
              <p className="text-[13px] text-pink-200 font-semibold mb-0.5">
                {plan.status === 'planning' ? 'Planning the edit'
                  : plan.status === 'done' ? `Done · ${plan.steps.length} step${plan.steps.length === 1 ? '' : 's'}`
                  : plan.status === 'failed' ? 'Plan failed'
                  : plan.status === 'cancelled' ? 'Plan cancelled'
                  : planStep ? `Step ${planStep.n} of ${plan.steps.length} · ${planStep.mode === 'edit' ? 'instruction edit' : planStep.mode === 'part' ? `changing ${planStep.region ?? 'a part'}` : 'redraw'}`
                  : 'Edit plan'}
              </p>
            )}
            {/* The prompt is the caption: it is what tells one picture from
                another later. Short here; Details prints all of it.
                `selectable-text` opts it out of the app-wide "a tap is never a
                text selection" rule, so a phrase can be lifted out of it with
                a long press on a phone. */}
            <p className="selectable-text text-[15px] text-white/90 leading-snug line-clamp-2 lg:line-clamp-5">
              {planStep ? planStep.prompt : target.prompt}
            </p>
            {/* What the prompt improver did, on the picture itself rather than
                behind the details button: a fallback to the typed words used to
                show only in the passing status line, so a picture the improver
                never reached looked exactly like one it had rewritten. */}
            <ImproverLine outcome={job?.improver ?? entry?.settings?.improver} />
          </div>
          <CloseImageButton onClick={closeImage} />
        </div>

        {/* ── The picture ── */}
        <div className={`min-w-0 min-h-0 flex ${videoUrl && url ? 'flex-col gap-2' : ''} items-center justify-center px-3 pb-2 relative
                        lg:col-start-1 lg:row-start-1 lg:row-span-2 lg:p-3`}
             {...swipeHandlers}>
          {url ? (
            // The picture is a button: tapping it is how the frame gets out of
            // the way (see `filled` above). `contain` rather than `cover`: a
            // picture the user asked for should be shown whole. Cropping the
            // subject out of a portrait render to fill a frame is the one thing
            // that makes it look broken.
            // The button fills the body so the image's max-h-full has a real
            // height to be a fraction of. Sized to content, as it briefly was,
            // the picture took its natural height and pushed the caption and
            // the buttons off the frame on any screen taller than the kiosk.
            <button
              type="button"
              onClick={() => setFill({ on: true, seq })}
              aria-label="Show the picture full screen"
              className="w-full flex-1 h-full min-h-0 flex items-center justify-center"
            >
              {videoUrl
                // Looping: a few seconds of motion is meant to be watched more
                // than once. Sound follows the speaker button (ClipVideo.tsx).
                ? <ClipVideo src={videoUrl} poster={url} onElement={setVideoEl} className="w-full h-full object-contain" />
                : <img src={url} alt={target.prompt} className="w-full h-full object-contain" />}
            </button>
          ) : failed ? (
            <Failed
              message={cancelled
                ? 'You took this one out of the queue before it started.'
                : job?.error ?? 'the render failed'}
              // The server's account of the failure, which usually says what to
              // do about it — the error alone says what went wrong.
              detail={job?.detail ?? ''}
              onRetry={retry}
            />
          ) : (
            <Drawing
              phase={job?.phase ?? 'starting'}
              detail={job?.detail ?? ''}
              etaMs={job?.etaMs ?? 0}
              etaBasis={job?.etaBasis ?? ''}
              waitMs={job?.waitMs ?? 0}
              waiting={waiting}
              elapsedMs={job?.elapsedMs ?? 0}
            />
          )}

          {/* Under the clip rather than over it, so no part of the picture
              is hidden behind the bar. */}
          {url && videoUrl && (
            <ClipControls
              video={videoEl}
              onPrev={prevClip ? () => show(prevClip) : undefined}
              onNext={nextClip ? () => show(nextClip) : undefined}
              download={clipDownload}
              className="w-full max-w-[640px] shrink-0"
            />
          )}

          {/* Stepping between pictures. Over the image rather than in a row under
              it, because the image is sized to fill whatever is left and a row
              beneath would take that height from every picture just to serve the
              ones being paged through. Absent — not disabled — at either end of
              the list: a dead arrow on a touchscreen is a tap that looks broken. */}
          {prev && <NavButton side="left"  label="Previous picture" onClick={() => show(prev)} />}
          {next && <NavButton side="right" label="Next picture"     onClick={() => show(next)} />}
        </div>

        {/* ── What you do with it ──
            Only once there is a picture. While one is drawing, this would offer
            to reuse a prompt that has produced nothing yet. Capped so the
            picture is never squeezed out by what is said about it. */}
        {url && target.prompt !== '' && (
          <div className="min-w-0 min-h-0 flex flex-col max-h-[min(58dvh,calc(100dvh-var(--ts-keyboard-h,0px)-11rem))]
                          lg:max-h-none lg:col-start-2 lg:row-start-2 lg:border-l lg:border-hairline">
            <PictureActions
              prompt={target.prompt}
              // A redraw needs the picture itself, not just its words, and only a
              // picture that is IN the gallery has an id the GPU box can be handed.
              source={index >= 0 ? { id: target.jobId, url, prompt: target.prompt } : null}
              isClip={!!videoUrl}
              // The account of how a picture was drawn lives on its gallery
              // record, so a render the list hasn't caught up with has none yet.
              details={index >= 0 ? detailsOpen : null}
              onDetails={() => setDetails(d => ({ ...d, open: !d.open }))}
            >
              {detailsOpen && entry && (
                <ImageDetails
                  image={entry}
                  // The picture a redraw started from, when it is still in the
                  // gallery. Tapping it walks back up the chain.
                  onOpenSource={() => {
                    const src = gallery.find(g => g.id === entry.settings?.source)
                    if (src) show(src)
                  }}
                  hasSource={gallery.some(g => g.id === entry.settings?.source)}
                />
              )}
            </PictureActions>
          </div>
        )}
        {/* While one is still drawing, the side column on a wide screen keeps its edge. */}
        {!url && <div className="hidden lg:block lg:col-start-2 lg:row-start-2 lg:border-l lg:border-hairline" />}
      </div>
    </>,
    document.body,
  )
}

/**
 * What you do with a finished picture, as one grid of labelled buttons.
 *
 * All of it is here, on the full-screen view, because that is where you decide
 * a picture is nearly right, and it exists to avoid re-typing forty words on an
 * on-screen keyboard. It was a wrapping row of pills in three sizes, two of
 * them icons with no name, that sat above the picture and pushed it down.
 *
 *   • Change is a REDRAW: the picture is the base the next render works from.
 *   • Change a part is the same with the mask editor already up. The panel
 *     hides that mode when the GPU box can't do it, so it lands on the
 *     whole-picture flow there instead of on a dead button.
 *   • Reuse prompt is the same words and a fresh render, a button of its own
 *     because guessing between the two wastes a minute of GPU either way.
 *   • Copy needs a secure context, which Caddy provides, and says what happened.
 *
 * Change and Reuse fill the compose field and open the Draw corner on it, then
 * close this frame: filling a field nobody can see would not be reuse. Sharpen
 * and Animate are absent, not disabled, when their models are not installed.
 */
function PictureActions({
  prompt, source, isClip, details, onDetails, children,
}: {
  prompt:   string
  /** The picture itself, when it is one the server can redraw. */
  source:   { id: string; url: string; prompt: string } | null
  isClip:   boolean
  /** Whether the render details are showing, or null when there are none to show. */
  details:   boolean | null
  onDetails: () => void
  /** The details, shown above the buttons. */
  children?: ReactNode
}) {
  const [copied, setCopied] = useState<'yes' | 'no' | null>(null)
  useEffect(() => {
    if (copied === null) return
    const t = setTimeout(() => setCopied(null), 1600)
    return () => clearTimeout(t)
  }, [copied])
  const copy = useCallback(() => {
    // Undefined outside a secure context, where optional chaining would have
    // made the tap do nothing at all.
    if (!navigator.clipboard) { setCopied('no'); return }
    navigator.clipboard.writeText(prompt)
      .then(() => setCopied('yes'))
      .catch(() => setCopied('no'))
  }, [prompt])

  // "Sharpen ×4" queues a job on this picture and re-targets the frame to it,
  // so the enlargement fills in where the original was.
  const [upscaler, setUpscaler] = useState<string | null>(null)
  useEffect(() => { let on = true; void upscalerStyle().then(s => { if (on) setUpscaler(s) }); return () => { on = false } }, [])
  const [enhancing, setEnhancing] = useState(false)
  const enhance = useCallback(async () => {
    if (!source || !upscaler || enhancing) return
    setEnhancing(true)
    try {
      const id = await enhanceImage(source.id, source.prompt, upscaler)
      openImage(id, source.prompt)
    } catch { /* the queue strip and the frame report the failure */ }
    finally { setEnhancing(false) }
  }, [source, upscaler, enhancing])

  const [animators, setAnimators] = useState<string[]>([])
  useEffect(() => { let on = true; void animatorStyles().then(s => { if (on) setAnimators(s) }); return () => { on = false } }, [])
  const [animOpen, setAnimOpen] = useState(false)
  const animating = animOpen && !!source && animators.length > 0

  return (
    <>
      <AnimateSheet
        open={animating}
        sourceId={source?.id ?? ''}
        animators={animators}
        onClose={() => setAnimOpen(false)}
        onStarted={(id, motion) => { setAnimOpen(false); openImage(id, motion) }}
      />
      {!animating && (
        <>
          {children}
          <div className="shrink-0 grid grid-cols-4 sm:grid-cols-7 lg:grid-cols-3 gap-2 px-4 pt-1 pb-4 lg:order-first">
            {source && (
              <ActionTile main icon={<Brush size={20} />} label="Change" onClick={() => { redrawImage(source); closeImage() }} />
            )}
            {source && (
              <ActionTile icon={<Lasso size={20} />} label="Change a part" onClick={() => { redrawImage(source, { part: true }); closeImage() }} />
            )}
            {source && animators.length > 0 && (
              <ActionTile icon={<Clapperboard size={20} />} label={isClip ? 'Animate again' : 'Animate'} onClick={() => setAnimOpen(true)} />
            )}
            {source && upscaler && (
              <ActionTile icon={<Sparkles size={20} />} label={enhancing ? 'Adding it…' : 'Sharpen ×4'} disabled={enhancing} onClick={() => { void enhance() }} />
            )}
            <ActionTile icon={<Wand2 size={20} />} label="Reuse prompt" onClick={() => { reuseImagePrompt(prompt); closeImage() }} />
            <ActionTile
              icon={copied === 'yes' ? <Check size={20} className="text-green-300" />
                : copied === 'no' ? <X size={20} className="text-amber-300" /> : <Copy size={20} />}
              label={copied === 'yes' ? 'Copied' : copied === 'no' ? "Can't copy" : 'Copy prompt'}
              onClick={copy}
            />
            {details !== null && (
              <ActionTile icon={<Info size={20} />} label="Details" pressed={details} onClick={onDetails} />
            )}
          </div>
        </>
      )}
    </>
  )
}

function ActionTile({ icon, label, onClick, main, pressed, disabled }: {
  icon: ReactNode
  label: string
  onClick: () => void
  /** The one most taps are for. */
  main?: boolean
  pressed?: boolean
  disabled?: boolean
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-pressed={pressed}
      className={`min-h-[68px] min-w-0 rounded-2xl px-1 py-2 flex flex-col items-center justify-center gap-1.5
                  border active:scale-95 transition disabled:opacity-50 ${
        main ? 'bg-pink-500/25 border-pink-400/45 text-white'
        : pressed ? 'bg-white/20 border-white/25 text-white'
        : 'bg-white/[0.06] border-transparent text-white/75'}`}
    >
      {icon}
      <span className="text-[13px] font-semibold leading-tight text-center">{label}</span>
    </button>
  )
}

/**
 * How this picture was drawn.
 *
 * The point is the question nobody could answer before: "that one came out
 * well — what made it?". A gallery of thirty renders across four styles, three
 * quality presets and a per-style knob panel that changes under you is
 * unreproducible without this, and reproducing a good render is most of what
 * anyone does with a picture they like.
 *
 * Everything here is READ BACK from what the server recorded at the moment the
 * picture landed, never recomputed from today's settings — see ImageSettings in
 * server/src/image.ts for why that distinction is the whole feature.
 *
 * Rows are omitted rather than shown empty. A picture from before this was
 * recorded has only its size, seed and date, and says so in one line instead of
 * printing a column of zeros that look like real settings.
 */
function ImageDetails({
  image, onOpenSource, hasSource,
}: {
  image:        GalleryEntry
  onOpenSource: () => void
  hasSource:    boolean
}) {
  // The full history, owned here rather than by the viewer: the button that
  // opens it is in this panel, the panel is already reset per picture by its
  // own `seq` guard, and nothing above needs to know it is open.
  const [history, setHistory] = useState(false)
  const st = image.settings
  const rows: { label: string; value: string; warn?: boolean }[] = []

  // A picture the user added from their own device has no style, no sampler and
  // no seed — it was not drawn here. Saying so once is the whole of its detail
  // panel; printing "Seed 0, Steps —" against a photograph would be inventing a
  // render that never happened.
  const uploaded = image.origin === 'upload' || image.origin === 'web'

  if (uploaded) {
    rows.push({
      label: 'Source',
      value: image.origin === 'web'
        ? `found on the web${image.credit ? ` · ${image.credit}` : ''}`
        : 'added from your device',
    })
  } else {
    const style = st?.styleLabel || image.modelLabel || st?.style || image.model || ''
    if (style) rows.push({ label: 'Style', value: style })
  }
  rows.push({ label: 'Size', value: `${image.width} × ${image.height}` })
  // Steps and cfg are the two numbers anyone actually turns, so they lead.
  if (!uploaded && st?.steps) rows.push({ label: 'Steps', value: String(st.steps) })
  // 0 means the sampler has no cfg input at all (SamplerCustom), which is not
  // the same as cfg 0 — omitting it is the honest rendering of that.
  if (!uploaded && st?.cfg) rows.push({ label: 'Guidance', value: String(st.cfg) })
  if (!uploaded && st?.sampler) {
    rows.push({ label: 'Sampler', value: st.scheduler ? `${st.sampler} · ${st.scheduler}` : st.sampler })
  }
  // Last of the numbers, because it is the one you copy rather than read — it
  // is also what makes every other row above it reproducible.
  if (!uploaded) rows.push({ label: 'Seed', value: String(image.seed) })
  if (st?.lora) {
    rows.push({ label: 'Turbo LoRA', value: `${st.lora} @ ${st.loraStrength ?? 1}` })
  }
  if (st?.source) {
    // As a percentage, because that is what "how much of the original survived"
    // means to anyone who didn't pick the number: 0.65 denoise is 65% redrawn.
    rows.push({
      label: st.mask ? 'Changed part of' : 'Redrawn from',
      value: st.mask
        ? `an earlier picture · ${st.region ? `"${st.region}"` : 'a marked part'} · ${Math.round((st.denoise ?? 0) * 100)}% redrawn inside it`
        : `an earlier picture · ${Math.round((st.denoise ?? 0) * 100)}% changed`,
    })
  }
  if (st?.controlnet) {
    rows.push({ label: 'Pose held by', value: `ControlNet · ${st.controlnet}` })
  }
  // The model's own inpainting patch, when the masked part was painted with
  // one. Named for the same reason the ControlNet is: two masked edits of the
  // same picture can come back very differently depending on whether the
  // file was on the box that day.
  if (st?.inpaintPatch) {
    rows.push({ label: 'Part painted with', value: `inpainting patch · ${st.inpaintPatch}` })
  }
  // The prompt improver, when it ran. Named rather than implied: two models
  // write very different prompts, and "why does this look nothing like what I
  // typed" has exactly one answer and it is this row.
  if (st?.promptOriginal && st.improvedBy) {
    // With the option that asked, when it was one: comparing options is the
    // reason they exist, so a picture says which one it came from.
    rows.push({ label: 'Prompt improved by', value: st.improvedWith ? `${st.improvedBy} · ${st.improvedWith}` : st.improvedBy })
    // What it worked out before writing — who does what, where, in which
    // instant. The answer to "why did it write that".
    if (st.improverNotes) rows.push({ label: 'Improver\'s thinking', value: st.improverNotes })
  } else if (st?.improver && st.improver.state !== 'rewritten') {
    rows.push({
      label: 'Prompt improver',
      value: `${st.improver.state === 'failed' ? 'did not run' : 'skipped'}${st.improver.why ? ` · ${st.improver.why}` : ''}`,
    })
  }
  // Every AI step behind the picture with the model that did it, so "which
  // model wrote this?" is answered here, and a backup that stood in for the
  // main model (Qwen4 down, gemma4 answered) is said outright.
  for (const step of st?.ai ?? []) {
    rows.push(step.backupFor !== undefined
      ? {
          label: 'AI used', warn: true,
          value: `${step.model} (backup, because ${step.backupFor || 'the main model'} was not available${step.backupWhy ? `: ${step.backupWhy}` : ''}) · ${step.purpose}`,
        }
      : { label: 'AI used', value: `${step.model} · ${step.purpose}` })
  }
  const when = new Date(image.at)
  rows.push({
    label: uploaded ? 'Added' : 'Drawn',
    value: `${when.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}${
      st?.tookMs ? ` · took ${(st.tookMs / 1000).toFixed(0)}s` : ''}`,
  })

  return (
    // Scrollable inside a capped panel: a prompt can be five hundred words, and
    // the picture must not be squeezed out of the frame to print it.
    <div className="min-h-0 overflow-y-auto overscroll-contain px-4 pt-1 pb-3">
      <div className="rounded-2xl bg-white/[0.06] border border-hairline px-3.5 py-3">
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-[14px]">
          {rows.map((r, i) => (
            <div key={`${r.label}-${i}`} className="contents">
              <dt className="text-white/50 whitespace-nowrap">{r.label}</dt>
              {/* selectable-text for the same reason the prompt caption has it:
                  a seed is a number someone copies by hand on a phone. */}
              <dd className={`selectable-text tabular-nums break-words min-w-0 ${r.warn ? 'text-amber-300' : 'text-white/80'}`}>{r.value}</dd>
            </div>
          ))}
        </dl>

        {/* All of the prompt: the caption shows its first lines only. */}
        <div className="mt-3 pt-3 border-t border-hairline">
          <p className="text-[13px] text-white/50 font-semibold mb-1">Prompt</p>
          <p className="selectable-text text-[14px] text-white/80 leading-snug break-words">{image.prompt}</p>
        </div>

        {/* The prompt as typed, when the improver replaced it. Above the
            negative because it is the more surprising of the two: the caption
            over the picture is the REWRITTEN prompt (it is what the sampler
            read), so without this there is nowhere to see the sentence that was
            actually asked for. */}
        {st?.promptOriginal && (
          <div className="mt-3 pt-3 border-t border-hairline">
            <p className="text-[13px] text-white/50 font-semibold mb-1">
              You asked for
            </p>
            <p className="selectable-text text-[14px] text-white/65 leading-snug break-words">
              {st.promptOriginal}
            </p>
          </div>
        )}

        {st?.negative && (
          <div className="mt-3 pt-3 border-t border-hairline">
            <p className="text-[13px] text-white/50 font-semibold mb-1">
              Avoided
            </p>
            <p className="selectable-text text-[14px] text-white/65 leading-snug break-words">
              {st.negative}
            </p>
          </div>
        )}

        {/* Walking back up a redraw chain. A button only when the source is
            still there — pruned past the cap or deleted, it is a dead tap, and
            the row above already said the picture was a redraw. */}
        {/* The whole chain, with the measured change per step and a verdict
            when one barely moved. Offered for every picture, not just a
            redraw: "drawn from scratch" is itself the answer to "what did
            this come from". */}
        <button
          type="button"
          onClick={() => setHistory(true)}
          className="mt-3 mr-2 h-11 px-4 rounded-full bg-white/10 border border-hairline text-white/70
                     text-[14px] font-semibold inline-flex items-center gap-2
                     active:scale-95 active:bg-white/20 transition"
        >
          <GitBranch size={14} />
          How it was made
        </button>

        {st?.source && hasSource && (
          <button
            type="button"
            onClick={onOpenSource}
            className="mt-3 h-11 px-4 rounded-full bg-white/10 border border-hairline text-white/70
                       text-[14px] font-semibold inline-flex items-center gap-2
                       active:scale-95 active:bg-white/20 transition"
          >
            <Brush size={14} />
            Show what it started from
          </button>
        )}

        {!st && (
          <p className="mt-3 pt-3 border-t border-hairline text-[13px] text-white/50 leading-snug">
            This picture predates the render details being recorded, so only its
            size, seed and date survive.
          </p>
        )}
      </div>

      {history && <ImageLineage id={image.id} onClose={() => setHistory(false)} />}
    </div>
  )
}

/**
 * One of the two stepping arrows.
 *
 * The same 56px round glass as every other control in this app, pinned to the
 * edge of the image area and vertically centred — where a thumb already expects
 * it from every photo viewer on the device. Sits over the frame's padding rather
 * than the picture for anything but a very wide render, and is translucent so it
 * never hides the middle of one that is.
 */
function NavButton({
  side, label, onClick,
}: {
  side:    'left' | 'right'
  label:   string
  onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      className={`absolute top-1/2 -translate-y-1/2 w-14 h-14 rounded-full
                  bg-black/60 backdrop-blur-md border border-hairline
                  flex items-center justify-center text-white/75
                  active:scale-90 active:bg-white/25 transition ${
        side === 'left' ? 'left-1' : 'right-1'
      }`}
    >
      {side === 'left'
        ? <ChevronLeft  size={28} strokeWidth={2.25} />
        : <ChevronRight size={28} strokeWidth={2.25} />}
    </button>
  )
}

/**
 * The same round 56px glass X as every expanded widget and the game guide.
 * That's the one gesture in this app that already means "done with this screen",
 * and a new overlay inventing its own exit is how a kiosk gets confusing.
 */
function CloseImageButton({ onClick }: { onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} aria-label="Close the picture"
      className="w-14 h-14 shrink-0 rounded-full bg-glass-2 border border-hairline flex items-center
                 justify-center text-white/80 active:scale-90 active:bg-white/25 transition-colors">
      <X size={26} strokeWidth={2.25} />
    </button>
  )
}

/**
 * The waiting state.
 *
 * The bar is honest or it isn't there. ComfyUI's real per-step progress only
 * comes over its WebSocket, which the server doesn't hold open — so with a
 * previous render to compare against we show elapsed-against-that, capped below
 * full because a bar that sits at 100% while nothing happens is worse than no
 * bar. With no history (the first render after a restart, which is also the
 * slowest, because the checkpoint has to load) we show the seconds and say so.
 *
 * `waiting` — queued behind other renders — takes the bar away entirely. There
 * is nothing to measure against: how long this picture waits depends on the
 * ones in front of it, and an elapsed-vs-eta bar would fill to 95% while the
 * GPU had not yet touched it.
 */
function Drawing({
  phase, detail, etaMs, etaBasis, waitMs, waiting, elapsedMs,
}: {
  phase:     string
  detail:    string
  etaMs:     number
  etaBasis:  string
  waitMs:    number
  waiting:   boolean
  elapsedMs: number
}) {
  // SSE frames only arrive on phase changes, which can be twenty seconds apart.
  // The seconds have to tick locally or the screen looks frozen.
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 250)
    return () => clearInterval(t)
  }, [])

  // The clock is anchored to the SERVER's own elapsed figure, never to when
  // this component mounted.
  //
  // It used to start at `Date.now()` inside an effect, which measured how long
  // the OVERLAY had been open rather than how long the picture had been
  // drawing — so closing the frame and reopening it to check on a render
  // restarted the count at 0s every time, and something two minutes in read as
  // five seconds.
  //
  // What's stored is the last figure the server sent plus the local instant it
  // arrived, so the seconds are `server elapsed + time since that frame`. Anchoring
  // to a duration rather than to an absolute start timestamp off the wire means
  // no agreement is needed between the server's clock and the browser's — a
  // phone with a skewed clock still counts from the right place — and re-anchoring
  // on every frame makes it self-correcting rather than free-running.
  //
  // `waiting` is deliberately not part of this any more. The server resets its
  // own `startedAt` when the render actually begins, so elapsedMs is queue time
  // while queued and draw time once drawing — the distinction the old effect
  // tried to recreate locally, and got wrong on every remount.
  //
  // The setState sits in the render body rather than an effect on purpose:
  // that's React's "derive state from props" pattern. `now` rather than a fresh
  // Date.now() because reading the clock during render is impure, and `now` is
  // at most one 250ms tick stale — invisible at whole-second resolution.
  const [frame, setFrame] = useState(() => ({ elapsedMs, at: Date.now() }))
  if (frame.elapsedMs !== elapsedMs) setFrame({ elapsedMs, at: now })
  const elapsed = Math.max(0, frame.elapsedMs + (now - frame.at))

  const pct = !waiting && etaMs > 0 ? Math.min(95, (elapsed / etaMs) * 100) : null
  // What is left of the estimate, counted down rather than up. "about 20s to
  // go" is the thing someone standing at the kiosk actually wants; elapsed
  // seconds are what they can already see happening. Clamped at zero rather
  // than going negative, since the estimate is an estimate.
  const remaining = etaMs > 0 ? Math.max(0, etaMs - elapsed) : 0

  return (
    <div className="w-full max-w-[460px] flex flex-col items-center gap-4">
      <div className="w-full h-1.5 rounded-full bg-white/10 overflow-hidden">
        {pct === null
          ? <div className="h-full w-1/3 rounded-full bg-white/40 animate-pulse" />
          : <div className="h-full rounded-full bg-white/60 transition-[width] duration-300"
                 style={{ width: `${pct}%` }} />}
      </div>

      <div className="text-center">
        <p className="text-sm text-white/70 capitalize">
          {waiting ? (phase || 'waiting for the GPU') : phase}
        </p>

        {/* The clock line. Elapsed on the left because it is the one number that
            is certainly true; the estimate beside it, and only when there is a
            real one behind it. */}
        <p className="text-xs text-white/45 mt-1.5 tabular-nums">
          {humanMs(elapsed)} elapsed
          {waiting && waitMs > 0 && ` · about ${humanMs(waitMs)} before this one starts`}
          {!waiting && etaMs > 0 && (
            remaining > 0
              ? ` · about ${humanMs(remaining)} to go, of roughly ${humanMs(etaMs)}`
              : ` · past the ${humanMs(etaMs)} estimated, finishing up`
          )}
        </p>

        {/* The verbose status: which style, how many steps, at what size, and
            what the wait is actually being spent on. This frame is an empty
            rectangle for half a minute otherwise, and "Drawing" answers none of
            the questions someone watching it has. */}
        {detail !== '' && (
          <p className="text-[12px] text-white/40 leading-relaxed mt-3 max-w-[400px] mx-auto">
            {detail}
          </p>
        )}

        {/* Where the estimate came from. Small, and last, because it only
            matters when the number looks wrong — at which point "a rough guess,
            nothing drawn with this style yet" is the difference between a bug
            and a cold start. */}
        {etaBasis !== '' && (
          <p className="text-[11px] text-white/25 leading-snug mt-2 max-w-[400px] mx-auto">
            Estimate {etaBasis}.
          </p>
        )}
      </div>
    </div>
  )
}

/**
 * "45s", "1m 20s", "12m" — mirrors humanMs() in server/src/image-timing.ts.
 *
 * Duplicated rather than sent as a formatted string, because this one counts
 * down between SSE frames: the server's sentences are written once when a phase
 * changes, and the seconds have to keep moving in between or the screen looks
 * frozen.
 */
function humanMs(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000))
  if (total < 60) return `${total}s`
  const m = Math.floor(total / 60)
  const s = total % 60
  return s === 0 ? `${m}m` : `${m}m ${s}s`
}

function Failed({ message, detail, onRetry }: {
  message: string
  detail:  string
  onRetry: () => void
}) {
  return (
    <div className="flex flex-col items-center gap-4 text-center px-6">
      <AlertTriangle size={40} className="text-amber-400/80" />
      {/* The real reason, not "something went wrong". These failures are almost
          always one of two boring things — the GPU box is off, or the workflow
          references a checkpoint that isn't installed — and both are fixable in
          a minute IF the message says which. */}
      <p className="text-sm text-white/70 leading-relaxed max-w-[380px] break-words">{message}</p>
      {/* What to do about it, when the server has something to add. Kept
          separate from the error itself: one says what went wrong, the other
          says what it means and what fixes it. */}
      {detail !== '' && detail !== message && (
        <p className="text-[12px] text-white/40 leading-relaxed max-w-[400px]">{detail}</p>
      )}
      <button type="button" onClick={onRetry}
        className="px-6 h-12 rounded-full bg-white/15 border border-white/25 text-white text-sm
                   font-semibold flex items-center gap-2 active:scale-95 active:bg-white/30 transition">
        <RefreshCw size={18} />
        Try again
      </button>
    </div>
  )
}

/**
 * A plan that has no render yet, or has finished, shown in the frame's job
 * slot. The render phases and the planning phase are the same kind of
 * sentence to the person watching the frame, so they go in the same place.
 */
function planAsJob(plan: EditPlan): ImageJobState | null {
  const base = { elapsedMs: 0, etaMs: 0, etaBasis: '', waitMs: 0, plannedSteps: 0, warm: false }
  if (plan.status === 'planning') {
    return {
      ...base, status: 'queued', phase: 'planning the edit',
      detail: 'A model is looking at the picture and splitting the request into steps, choosing ' +
              'an instruction edit, a repaint of one part, or a whole redraw for each. The first ' +
              'render starts as soon as the plan exists.',
    }
  }
  if (plan.status === 'ready') {
    return {
      ...base, status: 'queued', phase: 'plan ready',
      detail: `${plan.steps.length} step${plan.steps.length === 1 ? '' : 's'} planned. ` +
              (plan.summary || 'Waiting to be run from the Draw panel.'),
    }
  }
  if (plan.status === 'failed') {
    return { ...base, status: 'failed', phase: 'failed', detail: plan.error, error: plan.error }
  }
  if (plan.status === 'cancelled') {
    return { ...base, status: 'cancelled', phase: 'cancelled', detail: 'The plan was stopped.' }
  }
  if (plan.status === 'done') {
    return { ...base, status: 'ready', phase: 'done', detail: plan.summary, ...(plan.resultUrl ? { url: plan.resultUrl } : {}) }
  }
  return null
}

/**
 * One line under the caption saying what the prompt improver did. Nothing when
 * it was off; amber when it failed, because that is the case that used to be
 * silent and is the one worth noticing.
 */
function ImproverLine({ outcome }: { outcome: ImproverOutcome | undefined }) {
  if (!outcome) return null
  const text = outcome.state === 'rewritten' ? 'Prompt improved'
    : outcome.state === 'skipped' ? `Prompt used as typed${outcome.why ? ` · ${outcome.why}` : ''}`
    : `Prompt not improved${outcome.why ? ` · ${outcome.why}` : ''}`
  const tone = outcome.state === 'failed' ? 'text-amber-300/90'
    : outcome.state === 'rewritten' ? 'text-violet-300/80' : 'text-white/40'
  return (
    <p className={`selectable-text flex items-start gap-1.5 mt-1 text-[12px] leading-snug ${tone}`}>
      <Wand2 size={12} className="shrink-0 mt-[2px]" />
      <span className="min-w-0 break-words">{text}</span>
    </p>
  )
}

/** A file name for a downloaded clip: the first words of its prompt. */
function clipFileName(prompt: string, id: string): string {
  const words = prompt.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean).slice(0, 6).join('-')
  return `${words || 'clip'}-${id.slice(0, 6) || 'video'}.mp4`
}
