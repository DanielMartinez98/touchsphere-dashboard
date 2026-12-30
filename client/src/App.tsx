import { useState, useEffect, useRef, useCallback, lazy, Suspense } from 'react'
import { Asterisk, Brush, ChartColumn, Clapperboard, ClipboardCheck, ListChecks, Mail } from 'lucide-react'
import Widget from './components/widgets/Widget'
import ParticleSphere from './components/ParticleSphere/ParticleSphere'
import { useHouseState } from './hooks/useHouseState'
import TimeExpanded from './components/widgets/TimeWidget/TimeExpanded'
import { PlexBadge, PlexCollapsed, usePlexSummary } from './components/widgets/PlexWidget/PlexWidget'
import { Companion, type CornerTile } from './components/Companion'
import { useClientRole } from './hooks/useClientRole'
import { usePresence } from './hooks/usePresence'
import PlexExpanded from './components/widgets/PlexWidget/PlexExpanded'
import { PlexPlayer } from './components/PlexPlayer'
import { isPlexPlayerOpen, onPlexPanelRequest, usePlexStatus } from './hooks/usePlex'
import { couchAutoOn, isCouchOpen, openCouch, useCouchNow } from './hooks/useCouch'
import { CouchOverlay } from './components/couch/CouchOverlay'
import { MediaCollapsed } from './components/widgets/MediaListWidget/MediaListWidget'
import MediaListExpanded from './components/widgets/MediaListWidget/MediaListExpanded'
import { ImageCollapsed } from './components/widgets/ImageWidget/ImageWidget'
import ImageExpanded from './components/widgets/ImageWidget/ImageExpanded'
import { MailCollapsed } from './components/widgets/MailWidget/MailWidget'
import MailExpanded from './components/widgets/MailWidget/MailExpanded'
import { AppStoreCollapsed } from './components/widgets/AppStoreWidget/AppStoreWidget'
import AppStoreExpanded from './components/widgets/AppStoreWidget/AppStoreExpanded'
import { useAppStore } from './hooks/useAppStore'
import { AgentsCollapsed, AgentsExpanded } from './components/widgets/AgentsWidget/AgentsWidget'
import { useAgents, AGENTS_ACCENT } from './hooks/useAgents'
import { useMailUnread } from './hooks/useMail'
import { NotionCollapsed } from './components/widgets/NotionWidget/NotionWidget'
import NotionExpanded from './components/widgets/NotionWidget/NotionExpanded'
import { useMediaList } from './hooks/useMediaList'
import { useGuides } from './hooks/useGuides'
import { useServerEvent } from './hooks/useServerEvents'
import { useNotion } from './hooks/useNotion'
import { useAppMode } from './hooks/useAppMode'
import { useVoice } from './hooks/useVoice'
import { useNudges } from './hooks/useNudges'
import { useBuildReload } from './hooks/useBuildReload'
import { NudgeBanner } from './components/NudgeBanner'
import { DoorbellOverlay } from './components/DoorbellOverlay'
import { listenForDoorbell, onDoorbellRing, playDoorChime, useDoorbell } from './hooks/useDoorbell'
import { CheckupOverlay, CheckupToast } from './components/Checkup'
import { setCheckupPlexHere } from './hooks/useCheckup'
import { useWakeWord } from './hooks/useWakeWord'
import { useTimers } from './hooks/useTimers'
import { useStopwatch } from './hooks/useStopwatch'
import { TopHub } from './components/TopHub'
import { LockScreen } from './components/LockScreen'
import { SettingsPanel } from './components/SettingsPanel'
import { FocusTimer } from './components/FocusTimer'
import { useFocusTimer, isResting } from './hooks/useFocusTimer'
import { DailyBackdrop, DailyVerdictCard } from './components/DailyPicture'
import { HomeDock } from './components/HomeDock'
import { VoiceInterface } from './components/VoiceInterface'
import { BedtimeBanner } from './components/BedtimeBanner'
import { TimersOverlay } from './components/TimersOverlay'
import { BrowserOverlay } from './components/BrowserOverlay'
import { GuideOverlay } from './components/GuideOverlay'
import { ImageOverlay } from './components/ImageOverlay'
import { WrappedOverlay } from './components/Wrapped/WrappedOverlay'
import { openGuide } from './hooks/useGuideOverlay'
import { openImage } from './hooks/useImageOverlay'
import { onDrawPanelRequest } from './hooks/useImagePrompt'
import { useImages, type Orientation } from './hooks/useImages'
import { useAutoMode } from './hooks/useAutoSchedule'
import { useMuted } from './hooks/useMuted'
import { useAvatarEnabled, useAvatarRuntime, useAvatarFraming, useAvatarModelOverride, setAvatarRuntime, noteAvatarFps, useAvatarQuality, loadAvatarFramingFromServer } from './hooks/useAvatar'
import { loadAssistantFromServer, useAssistant, getAvatarModel } from './config/assistant'
import { loadVoicePitchFromServer } from './hooks/useVoicePitch'
import { playStartupSound } from './utils/sound'

// Both avatar renderers pull in heavy, single-purpose dependencies (three-vrm;
// PIXI + Live2D Cubism) that most sessions never touch — the sphere is the
// default. Loading them lazily keeps both out of the boot path entirely unless
// the setting is actually on.
const Avatar = lazy(() => import('./components/Avatar/Avatar'))
const Live2DAvatar = lazy(() => import('./components/Avatar/Live2DAvatar'))

// 'time' is the merged calendar+clock corner; 'images' is the ComfyUI corner.
type OpenWidget = 'time' | 'plex' | 'media' | 'notion' | 'images' | 'mail' | 'apps' | 'agents' | null

// Distinct glowing accent colour per corner.
const ACCENT = {
  plex:    '#e5a00d', // Plex amber (library, downloads, requests)
  time:    '#facc15', // yellow (calendar, clock and now the weather)
  media:   '#ef4444', // red  (collection)
  notion:  '#22c55e', // green (work tasks)
  images:  '#ec4899', // pink (drawing)
  mail:    '#38bdf8', // sky (work mail)
  apps:    '#818cf8', // indigo (the App Store, work)
  agents:  AGENTS_ACCENT, // orange (Claude agents, both modes)
} as const

function App() {
  const [open, setOpen] = useState<OpenWidget>(null)
  // Bumped on each orb tap; used as a React key so the burst ring remounts and
  // replays its one-shot animation every time.
  const [orbBurst, setOrbBurst] = useState(0)
  const toggle = (w: OpenWidget) => setOpen(prev => prev === w ? null : w)
  const { items, nextItem, addItem, removeItem, markDone, toggleStar, setStatus, setCover, renameItem } = useMediaList()
  const {
    images, enabled: imagesEnabled, busy: imageBusy,
    styles: imageStyles, model: imageModel, setModel: setImageModel,
    quality: imageQuality, setQuality: setImageQuality,
    params: imageParams, defaults: imageDefaults, loras: imageLoras,
    autoLora: imageAutoLora, inpaintPatchInfo: imageInpaintPatchInfo,
    setParams: setImageParams, resetParams: resetImageParams,
    generate: generateImage, remove: removeImage, clear: clearImages,
    queue: imageQueue, queueMax: imageQueueMax, drawError: imageDrawError,
    cancel: cancelImage,
    drawingEtaMs: imageEtaMs, drawingElapsedMs: imageElapsedMs,
    prompter: imagePrompter, upload: uploadImage,
    setActivePrompt: setImagePromptOption,
    capabilities: imageCapabilities, structure: imageStructure,
  } = useImages()

  // Drawing from the widget opens the same full-screen frame the assistant's
  // generate_image opens, on the same job. Without this the picture would land
  // silently in the grid behind the panel — and the twenty seconds it takes are
  // exactly when someone needs to see that something is happening.
  const drawImage = useCallback(async (
    prompt: string, orientation: Orientation, source: string, denoise: number, improve: boolean,
    mask = '', region = '', structure?: boolean,
    hold?: { mode?: 'lines' | 'body' | 'pose'; strength?: number; detail?: 'fine' | 'normal' | 'coarse' },
    promptOption?: string,
  ) => {
    const id = await generateImage(prompt, orientation, source, denoise, improve, mask, region, structure, hold, promptOption)
    // The prompt handed to the frame is the one the user typed. When the
    // improver is on, the server replaces it a second later and the frame picks
    // the new one up off the job's own SSE frames — so what is on screen while
    // it thinks is still recognisably the request that was made.
    if (id) openImage(id, prompt)
  }, [generateImage])
  const { byItem: guides } = useGuides()
  // Announcement for a guide that finished while the user was doing something
  // else — generation takes minutes, so nobody is watching the widget for it.
  const [guideReady, setGuideReady] = useState<{ itemId: string; title: string } | null>(null)
  const { mode, hasCred, setMode, createPassword, verifyPassword, unlock } = useAppMode()
  // Polled only while the Tasks corner exists: a rest-mode kiosk makes no
  // Notion calls at all, the same rule the mail corner follows.
  const {
    schema:      notionSchema,
    schemas:     notionSchemas,
    boards:      notionBoards,
    teams:       notionTeams,
    tasks:       notionTasks,
    items:       notionItems,
    projects:    notionProjects,
    me:          notionMe,
    loading:     notionLoading,
    error:       notionError,
    errorKind:   notionErrorKind,
    refresh:     notionRefresh,
    refreshSilent: notionRefreshSilent,
    createTask:  notionCreate,
    updateTask:  notionUpdate,
    archiveTask: notionArchive,
  } = useNotion(mode === 'work')
  // Mail is polled only while the work corner exists, so a rest-mode kiosk
  // makes no Gmail calls at all.
  const mail = useMailUnread(mode === 'work')
  // The App Store corner is the work-mode bottom-left; a rest-mode kiosk
  // makes no App Store calls at all, the same rule.
  const appStore = useAppStore(mode === 'work')
  // Claude Code sessions on every machine: in both modes, since sessions keep
  // running while the wall is on rest and "something wants you" is the point.
  const agents = useAgents(open === 'agents')
  // What the sphere shows without a word: rain coming, a record app day,
  // Claude waiting, the server unwell.
  const house = useHouseState(agents.view)
  const voice = useVoice()
  const muted = useMuted()
  // The assistant owns its own face: it names a model from the catalogue, so
  // changing assistant changes the avatar along with the voice. The user can
  // override that choice per assistant in Settings.
  const assistant     = useAssistant()
  const avatarEnabled = useAvatarEnabled()
  const avatarRuntime = useAvatarRuntime()
  const modelOverride = useAvatarModelOverride(assistant.id)
  // Fall back to the profile default if the override names a model that no
  // longer exists (e.g. one removed from the catalogue after being selected).
  const avatarModel   = getAvatarModel(modelOverride ?? assistant.defaultModelId)
                     ?? getAvatarModel(assistant.defaultModelId)!
  const avatarSpec    = avatarModel.spec
  // Framing is keyed by MODEL, not assistant: it describes how that particular
  // model sits in frame, so two assistants wearing the same face share it.
  const avatarFraming = useAvatarFraming(avatarModel.id)
  const avatarQuality = useAvatarQuality()
  const showAvatar    = avatarEnabled && avatarSpec.kind !== 'sphere'
  const timers = useTimers()
  const stopwatch = useStopwatch()
  const startupPlayedRef = useRef(false)

  // Drives automatic work/rest mode switching and the bedtime alert
  // based on the user's configured schedule (Settings → Schedule tab).
  useAutoMode(mode, setMode)

  // Wake-word listener — fully offline, runs in a Web Worker. When the user
  // says the wake word ("Martin" — see config/assistant.ts) the orb starts
  // listening just like a manual tap. Paused
  // while the assistant itself is talking or already capturing audio so we
  // don't trigger on the TTS reply or fight for the mic device.
  useWakeWord({
    pause:  voice.isListening || voice.isSpeaking || voice.isTranscribing || voice.isThinking,
    onWake: () => {
      if (!startupPlayedRef.current) {
        startupPlayedRef.current = true
        void playStartupSound()
      }
      voice.startListening()
    },
  })

  // Reconcile the selected assistant (name/wake word/persona/voice) and each
  // avatar's framing with the server on mount — the server is the source of
  // truth across devices/reloads, so framing dialled in on a laptop shows up
  // on the kiosk.
  useEffect(() => {
    loadAssistantFromServer()
    loadAvatarFramingFromServer()
    loadVoicePitchFromServer()
  }, [])

  // Server-sent events, over one shared connection (see useServerEvents).
  useServerEvent('reload', useCallback(() => window.location.reload(), []))
  useServerEvent('guide', useCallback((raw: unknown) => {
    const e = (raw ?? {}) as { status?: string; title?: string; itemId?: string }
    if (e.status !== 'ready' || !e.title || !e.itemId) return
    setGuideReady({ itemId: e.itemId, title: e.title })
    // Long enough to notice from across the room, short enough to not sit on the
    // sphere. Tapping it opens that guide.
    window.setTimeout(() => setGuideReady(null), 20_000)
  }, []))

  // "Use as prompt" in the full-screen picture viewer. It has already put the
  // prompt in the compose field; the Draw corner has to come up on it, because a
  // field nobody can see is not a prompt anyone can edit. A subscription rather
  // than a piece of derived state, because this is an event — asking twice in a
  // row has to open the panel twice, and nothing should reopen it at boot.
  // Only while the Draw corner exists (rest mode): in work mode that slot is
  // the App Store, and opening a panel with no corner behind it shows nothing.
  const modeRef = useRef(mode)
  useEffect(() => { modeRef.current = mode }, [mode])
  useEffect(() => onDrawPanelRequest(() => { if (modeRef.current !== 'work') setOpen('images') }), [])
  useEffect(() => onPlexPanelRequest(() => setOpen('plex')), [])
  // The check-up's "Open Downloads" needs the Plex corner, which is the rest-mode one.
  useEffect(() => { setCheckupPlexHere(mode === 'rest') }, [mode])

  const plexStatus = usePlexStatus()
  const plexSummary = usePlexSummary(plexStatus)
  // A phone gets the companion layout: a remote for the kiosk instead of the
  // four corners around a sphere it has no room for. The panels the corners
  // open are shared; only the home screen differs. See components/Companion.
  const companion = useClientRole() === 'companion'
  // A wall screen follows the server onto a new build by itself.
  useBuildReload(!companion, voice.isListening || voice.isSpeaking || voice.isThinking || voice.isTranscribing || open !== null)
  // The desk sensor: dim the kiosk after a while away. A touch lifts the dim
  // for a couple of minutes on its own, so a sensor pointed the wrong way
  // can never leave someone tapping at a dark screen.
  const { shouldDim, now: presenceNow } = usePresence()
  const [touchedAt, setTouchedAt] = useState(0)
  useEffect(() => {
    if (companion) return
    const on = () => setTouchedAt(Date.now())
    window.addEventListener('pointerdown', on, { passive: true })
    return () => window.removeEventListener('pointerdown', on)
  }, [companion])
  // `presenceNow` is the hook's once-a-minute tick, so this is pure per render.
  const dimmed = !companion && shouldDim && presenceNow - touchedAt > 120_000
  // The phone's Agent view: the avatar (or sphere) full screen with tap-to-
  // talk, exactly the kiosk's centre. On by default — the app opens on the
  // agent, and the remote is one tap away on the bar.
  const [agentView, setAgentView] = useState(true)
  const showCentre = !companion || agentView

  // Close the mode-dependent widget when mode changes so stale panels don't
  // linger. That pair lives in the bottom-RIGHT corner now (it moved when the
  // merged Time corner freed the slot), but the rule is unchanged.
  useEffect(() => {
    if (mode === 'work' && open === 'media')   setOpen(null)
    if (mode !== 'work' && open === 'notion')  setOpen(null)
    // The top-left corner is two different widgets by mode now, so the same
    // rule applies to it: a panel whose corner just went away must not stay up.
    if (mode === 'work' && open === 'plex')    setOpen(null)
    if (mode !== 'work' && open === 'mail')    setOpen(null)
    // And bottom-left: the App Store while working, Draw while resting.
    if (mode === 'work' && open === 'images')  setOpen(null)
    if (mode !== 'work' && open === 'apps')    setOpen(null)
  }, [mode])

  // Couch mode: when something starts on a TV, the wall becomes its second
  // screen — only on a wall screen, only in rest mode, and only when nobody is
  // using it (a panel open, a voice turn, the kiosk's own player). The first
  // answer after a load is the state, not a start, so a reload mid-film does
  // not throw the screen up again.
  const plexOk = !!plexStatus?.enabled && plexStatus.services.plex.ok
  const couch = useCouchNow(plexOk)
  const couchSig = couch ? (couch.session ? `${couch.session.key}|${couch.session.player.id}` : '') : null
  const couchSeen = useRef<string | null>(null)
  const couchBusy = useRef(false)
  const screenBusy = open !== null || voice.isListening || voice.isThinking || voice.isSpeaking
  useEffect(() => { couchBusy.current = screenBusy }, [screenBusy])
  useEffect(() => {
    if (couchSig === null) return
    const first = couchSeen.current === null
    const started = !!couchSig && couchSig !== couchSeen.current
    couchSeen.current = couchSig
    if (first || !started || companion || mode !== 'rest') return
    if (!couchAutoOn() || couchBusy.current || isPlexPlayerOpen() || isCouchOpen()) return
    openCouch({ auto: true })
  }, [couchSig, companion, mode])

  // Check-ins: the assistant speaking first. The server proposes; this
  // decides when, from what only the kiosk can see (is the screen in use).
  const nudges = useNudges({ voice, panelOpen: open !== null, enabled: !companion && mode !== 'locked' })

  // The doorbell (server/src/doorbell.ts): a ring opens the door camera on
  // every screen; the kiosk also chimes and Miku says so, cutting off whatever
  // she was saying, since a visitor outranks a sentence. Video and Plex hold
  // (below) for as long as the camera is up.
  const door = useDoorbell()
  const voiceRef = useRef(voice)
  useEffect(() => { voiceRef.current = voice })
  useEffect(() => {
    listenForDoorbell()
    if (companion) return
    return onDoorbellRing(r => {
      playDoorChime()
      if (!r.settings.speak) return
      const v = voiceRef.current
      if (v.isSpeaking || v.isThinking) v.stopSpeaking()
      if (v.isListening || v.isTranscribing) v.cancelListening()
      const line = `[surprised] ${r.settings.line.replace(/\{name\}/g, r.name)} [show]`
      // After the chime, and once the voice loop has let go of the turn it was in.
      let tries = 0
      const go = () => {
        const now = voiceRef.current
        if ((now.isSpeaking || now.isThinking || now.isListening || now.isTranscribing) && tries++ < 8) { setTimeout(go, 400); return }
        void now.speakFirst(line, false)
      }
      setTimeout(go, 1300)
    })
  }, [companion])

  const isRest = mode === 'rest' || mode === 'locked'
  // The work/rest timer under the sphere turns the backdrop green from the
  // alarm that ends a work round until the rest after it is over.
  const focus = useFocusTimer()
  const focusResting = mode === 'work' && isResting(focus)

  /**
   * Central orb tap — primary voice trigger now that the mic button is gone.
   * On the very first activation in this session we also play a startup chime
   * (a generated C-major arpeggio — see `utils/sound.ts`).
   */
  async function handleSphereTap() {
    // Fire a one-shot ring the instant the orb is tapped. The mic-permission /
    // getUserMedia round-trip adds latency before the listening ring appears,
    // so this burst confirms the primary voice trigger landed right away.
    setOrbBurst(n => n + 1)
    // Muted — startListening() will surface the "mic is muted" toast for us.
    // Bail before the startup chime so a tap that can't do anything stays quiet.
    if (muted) {
      voice.startListening()
      return
    }
    if (!startupPlayedRef.current) {
      startupPlayedRef.current = true
      try { await playStartupSound() } catch { /* ignore audio errors */ }
    }
    if (voice.isListening) voice.stopListening()
    else voice.startListening()
  }

  // What each corner says when collapsed. Built once and shown twice: in the
  // corner pills on the wall, and as the tiles on the phone's home screen, so
  // the phone answers "how is it going" in exactly the wall's words.
  const mailPill  = <MailCollapsed counts={mail.counts} total={mail.total} enabled={mail.enabled} />
  const plexPill  = <PlexCollapsed status={plexStatus} summary={plexSummary} couch={couch} />
  const plexBadge = <PlexBadge summary={plexSummary} couch={couch} />
  const appsPill  = <AppStoreCollapsed view={appStore.view} error={appStore.error} />
  const drawPill  = (
    <ImageCollapsed
      images={images}
      enabled={imagesEnabled}
      busy={imageBusy}
      queued={Math.max(0, imageQueue.length - 1)}
      etaMs={imageEtaMs}
      elapsedMs={imageElapsedMs}
    />
  )
  const drawBadge = images.length > 0 ? <span className="text-[14px] text-ink-dim tabular-nums">{images.length}</span> : undefined
  const tasksPill = <NotionCollapsed tasks={notionTasks} boards={notionBoards} loading={notionLoading} error={notionError} errorKind={notionErrorKind} />
  const listPill  = <MediaCollapsed nextItem={nextItem} guide={nextItem ? guides[nextItem.id] : undefined} />
  const ICON = { size: 20, strokeWidth: 2.25 }
  const tiles: CornerTile[] = mode === 'work'
    ? [
        { id: 'mail',   title: 'Mail',    icon: <Mail {...ICON} />,           accent: ACCENT.mail,   body: mailPill },
        { id: 'notion', title: 'Tasks',   icon: <ClipboardCheck {...ICON} />, accent: ACCENT.notion, body: tasksPill },
        { id: 'apps',   title: 'Apps',    icon: <ChartColumn {...ICON} />,    accent: ACCENT.apps,   body: appsPill },
      ]
    : [
        { id: 'plex',   title: 'Plex',    icon: <Clapperboard {...ICON} />,   accent: ACCENT.plex,   body: plexPill, badge: plexBadge },
        { id: 'images', title: 'Draw',    icon: <Brush {...ICON} />,          accent: ACCENT.images, body: drawPill, badge: drawBadge },
        // Last, so it gets the full-width row: a poster and a title need it.
        { id: 'media',  title: 'Up next', icon: <ListChecks {...ICON} />,     accent: ACCENT.media,  body: listPill },
      ]

  return (
    // h-dvh, not h-screen: on iOS Safari 100vh counts the URL bar as visible
    // space, so the bottom row of widgets sits permanently below the fold and
    // the "fixed" canvas is taller than the window. dvh tracks the bar as it
    // hides and shows. Identical to 100vh on the kiosk, which has no chrome.
    <div className={`relative w-screen h-dvh bg-black overflow-hidden ${isRest ? '[--accent:#8b5cf6]' : focusResting ? '[--accent:#10b981]' : '[--accent:#06b6d4]'}`}>
      {/* Background gradient — blue tint for work, purple tint for rest/locked */}
      <div
        className={`absolute inset-0 ${
          isRest
            ? 'bg-[radial-gradient(ellipse_at_center,#16082e_0%,#000000_70%)]'
            : focusResting
              ? 'bg-[radial-gradient(ellipse_at_center,#0f6b44_0%,#04271a_55%,#010805_100%)]'
              : 'bg-[radial-gradient(ellipse_at_center,#0a0f2e_0%,#000000_70%)]'
        }`}
      />
      {/* Picture of the day — painted overnight, behind the rest screen only.
          Under the drift layer so the room still breathes over it. */}
      {!companion && <DailyBackdrop show={mode === 'rest'} />}
      {/* Ambient drift — a second hue breathing in over ~90s so the backdrop
          feels alive without costing the Pi anything (opacity-only animation) */}
      <div
        aria-hidden
        className={`absolute inset-0 bg-drift ${
          isRest
            ? 'bg-[radial-gradient(ellipse_at_center,#2a0a3e_0%,transparent_70%)]'
            : focusResting
              ? 'bg-[radial-gradient(ellipse_at_center,#13804f_0%,transparent_70%)]'
              : 'bg-[radial-gradient(ellipse_at_center,#062434_0%,transparent_70%)]'
        }`}
      />

      {/* Centre visual — the VRM avatar when enabled in Settings, otherwise the
          particle sphere. The sphere also stays up while the avatar is still
          loading, and permanently if its model is missing or fails to parse, so
          a bad/absent .vrm can never leave the kiosk staring at a blank centre.
          Note the Avatar stays mounted on failure (it just stops rendering) —
          unmounting it on 'error' would remount it and retry in a loop. */}
      {showCentre && (<>
      {showAvatar && (
        <Suspense fallback={null}>
          {/* Keyed by model URL so switching assistant tears the old scene down
              and loads the new face, rather than trying to reuse the scene. */}
          {avatarSpec.kind === 'live2d' ? (
            <Live2DAvatar
              key={avatarSpec.model}
              mode={mode}
              voiceListening={voice.isListening}
              voiceSpeaking={voice.isSpeaking}
              voiceVolume={voice.volume}
              modelUrl={avatarSpec.model}
              zoom={avatarFraming.zoom}
              offsetY={avatarFraming.offsetY}
              onStatus={setAvatarRuntime}
              onFps={noteAvatarFps}
            />
          ) : (
            <Avatar
              key={`${avatarSpec.model}:${avatarQuality}`}
              quality={avatarQuality}
              mode={mode}
              voiceListening={voice.isListening}
              voiceSpeaking={voice.isSpeaking}
              voiceVolume={voice.volume}
              modelUrl={avatarSpec.model}
              animUrl={avatarSpec.anim}
              motions={avatarSpec.motions}
              zoom={avatarFraming.zoom}
              offsetY={avatarFraming.offsetY}
              onStatus={setAvatarRuntime}
              onFps={noteAvatarFps}
              house={house}
            />
          )}
        </Suspense>
      )}

      {(!showAvatar || avatarRuntime.status !== 'ready') && (
        <ParticleSphere
          mode={mode}
          voiceListening={voice.isListening}
          voiceSpeaking={voice.isSpeaking}
          voiceVolume={voice.volume}
          house={house}
        />
      )}

      {/* Central tap target — invisible circle covering the orb that toggles voice */}
      <button
        type="button"
        onClick={handleSphereTap}
        aria-label={voice.isListening ? 'Stop listening' : 'Start voice input'}
        className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 z-10 w-[360px] h-[360px] max-w-[60vmin] max-h-[60vmin] rounded-full bg-transparent active:scale-95 transition-transform focus:outline-none"
      />

      {/* Orb tap burst — one-shot ring in the active accent, replays per tap */}
      {orbBurst > 0 && (
        <span
          key={orbBurst}
          aria-hidden
          className="orb-burst absolute left-1/2 top-1/2 z-10 w-40 h-40 rounded-full border-2 pointer-events-none"
          style={{ borderColor: 'var(--accent)' }}
        />
      )}
      </>)}
      {/* Top-Left — Mail in work mode, Plex in rest. Along with the
          bottom-right pair, this is what makes the mode switch change what the
          screen is FOR rather than only how it looks: the corners that are not
          the clock are the mode. */}
      {mode === 'work' ? (
        <Widget
          pill={!companion}
          position="top-left"
          accent={ACCENT.mail}
          title="Mail"
          icon={<Mail size={20} strokeWidth={2.25} />}
          isOpen={open === 'mail'}
          onToggle={() => toggle('mail')}
          collapsed={mailPill}
          expanded={<MailExpanded open={open === 'mail'} />}
        />
      ) : (<Widget
          pill={!companion}
          position="top-left"
          accent={ACCENT.plex}
          title="Plex"
          icon={<Clapperboard size={20} strokeWidth={2.25} />}
          badge={plexBadge}
          isOpen={open === 'plex'}
          onToggle={() => toggle('plex')}
          collapsed={plexPill}
          expanded={<PlexExpanded status={plexStatus} />}
        />)}

      {/* Time: calendar, clock and weather (yellow glow). Its card is in the
          top-centre hub with the work/rest switch now (TopHub, below), which
          leaves the top-right corner free for the agents' status. This Widget
          only carries the full-screen panel; the phone opens it from its tab
          bar, the kiosk from the hub. */}
      <Widget
        pill={false}
        position="top-center"
        accent={ACCENT.time}
        isOpen={open === 'time'}
        onToggle={() => toggle('time')}
        collapsed={null}
        expanded={<TimeExpanded timers={timers} stopwatch={stopwatch} />}
      />

      {/* Top-Right — Claude agents (orange), in every mode: the Claude Code
          sessions on Daniel's machines and the subagents they started, with a
          solid orange bar when one is waiting for him. */}
      <Widget
        pill={!companion}
        position="top-right"
        accent={ACCENT.agents}
        title="Claude"
        icon={<Asterisk size={20} strokeWidth={2.25} />}
        isOpen={open === 'agents'}
        onToggle={() => toggle('agents')}
        collapsed={<AgentsCollapsed agents={agents} />}
        expanded={<AgentsExpanded agents={agents} />}
      />

      {/* Bottom-Left — the App Store in work mode (indigo glow), Draw in rest
          (pink). The third corner to change with the mode: how the apps did
          is a working question, a picture is not. Draw's tap half of
          generate_image is unchanged; it is simply not on the wall while the
          screen is set to work. */}
      {mode === 'work' ? (
        <Widget
          pill={!companion}
          position="bottom-left"
          accent={ACCENT.apps}
          title="Apps"
          icon={<ChartColumn size={20} strokeWidth={2.25} />}
          isOpen={open === 'apps'}
          onToggle={() => toggle('apps')}
          collapsed={appsPill}
          expanded={<AppStoreExpanded store={appStore} />}
        />
      ) : (
        <Widget
          pill={!companion}
          position="bottom-left"
          accent={ACCENT.images}
          title="Draw"
          icon={<Brush size={20} strokeWidth={2.25} />}
          badge={drawBadge}
          isOpen={open === 'images'}
          onToggle={() => toggle('images')}
          collapsed={drawPill}
          expanded={
            <ImageExpanded
              images={images}
              enabled={imagesEnabled}
              busy={imageBusy}
              queue={imageQueue}
              queueMax={imageQueueMax}
              drawError={imageDrawError}
              styles={imageStyles}
              capabilities={imageCapabilities}
              keepPoseDefault={imageStructure ? imageStructure.enabled : null}
              holdDefaults={imageStructure}
              model={imageModel}
              quality={imageQuality}
              params={imageParams}
              defaults={imageDefaults}
              loras={imageLoras}
              autoLora={imageAutoLora}
              inpaintPatchInfo={imageInpaintPatchInfo}
              onModel={setImageModel}
              onQuality={setImageQuality}
              onParams={setImageParams}
              onResetParams={resetImageParams}
              onGenerate={drawImage}
              onDelete={removeImage}
              onClear={clearImages}
              onCancel={cancelImage}
              improveDefault={imagePrompter ? imagePrompter.enabled : null}
              promptChoices={imagePrompter
                ? [{ id: imagePrompter.originalId, name: imagePrompter.originalName }, ...imagePrompter.options.map(o => ({ id: o.id, name: o.name }))]
                : []}
              activePrompt={imagePrompter?.active ?? ''}
              onPromptOption={id => { void setImagePromptOption(id) }}
              onUpload={uploadImage}
            />
          }
        />
      )}

      {/* Bottom-Right — Notion tasks in work mode, Media collection in
          rest/locked. This pair moved here from bottom-left when the merged
          Time corner freed the slot; the mode switch between them is unchanged. */}
      {mode === 'work' ? (
        <Widget
          pill={!companion}
          position="bottom-right"
          accent={ACCENT.notion}
          title="Tasks"
          icon={<ClipboardCheck size={20} strokeWidth={2.25} />}
          isOpen={open === 'notion'}
          onToggle={() => toggle('notion')}
          collapsed={tasksPill}
          expanded={
            <NotionExpanded
              schema={notionSchema}
              schemas={notionSchemas}
              boards={notionBoards}
              teams={notionTeams}
              tasks={notionTasks}
              items={notionItems}
              projects={notionProjects}
              loading={notionLoading}
              error={notionError}
              errorKind={notionErrorKind}
              me={notionMe}
              onUpdate={notionUpdate}
              onCreate={notionCreate}
              onArchive={notionArchive}
              onRefresh={notionRefresh}
              onRefreshSilent={notionRefreshSilent}
            />
          }
        />
      ) : (
        <Widget
          pill={!companion}
          position="bottom-right"
          accent={ACCENT.media}
          title="Up next"
          icon={<ListChecks size={20} strokeWidth={2.25} />}
          isOpen={open === 'media'}
          onToggle={() => toggle('media')}
          collapsed={listPill}
          expanded={<MediaListExpanded items={items} addItem={addItem} removeItem={removeItem} markDone={markDone} toggleStar={toggleStar} setStatus={setStatus} setCover={setCover} renameItem={renameItem} guides={guides} />}
        />
      )}

      {/* The phone's home screen — in place of the sphere, the corners and the
          mode bar, none of which fit or make sense on a remote. */}
      {companion && <Companion open={open} setOpen={setOpen} plexStatus={plexStatus} plexSummary={plexSummary} mailUnread={mail.counts.reduce((n, c) => n + c.unread, 0)} tiles={tiles} timersRunning={timers.timers.length + (stopwatch.running ? 1 : 0)} agents={agents} agent={agentView} setAgent={setAgentView} voice={voice} mode={mode} setMode={setMode} />}

      {/* Top-Center — the work/rest switch with the clock, date, weather and
          next event under it (beside it in landscape). */}
      {!companion && <TopHub
        mode={mode}
        hasCred={hasCred}
        setMode={setMode}
        createPassword={createPassword}
        timers={timers}
        stopwatch={stopwatch}
        onOpenTime={() => toggle('time')}
      />}

      {/* Work/rest timer — under the sphere, above Settings and the mic. Work
          mode only, and out of the way during a voice turn, whose transcript
          and Stop button use the same slot (unless it is ringing). */}
      {!companion && (mode === 'work' || focus.ringing) && (focus.ringing || !(voice.isListening || voice.isThinking || voice.isSpeaking)) && <FocusTimer />}

      {/* Keep or skip the picture of the day — rest mode's use of that slot. */}
      {!companion && mode === 'rest' && <DailyVerdictCard hidden={open !== null || voice.isListening || voice.isThinking || voice.isSpeaking} />}

      {/* Bottom-Center — the dock: Settings, the mic mute and typing. The
          settings panel itself opens on the dock's event (and the phone's gear). */}
      <SettingsPanel hideButton />
      {!companion && <HomeDock />}

      {/* Voice interface — transcript + reply overlays (mic button removed; tap the orb) */}
      {showCentre && <VoiceInterface voice={voice} typing={!companion} />}

      {/* Bedtime alert toast — driven by the schedule in settings */}
      <BedtimeBanner />

      {/* A game guide finished researching. Generation runs for minutes in the
          background, so this is the only moment the user is told — tapping opens
          the list, where the game now carries its progress bar. */}
      {guideReady && (
        <button
          type="button"
          onClick={() => { openGuide(guideReady.itemId); setGuideReady(null) }}
          className="fixed top-4 left-1/2 -translate-x-1/2 z-[600] max-w-[92%] w-[480px] bg-cyan-500/20 border border-cyan-400/45 backdrop-blur-md rounded-2xl px-5 py-4 shadow-xl flex items-center gap-4 text-left active:scale-[0.98] transition-transform"
        >
          <span className="w-10 h-10 rounded-xl bg-cyan-400/25 flex items-center justify-center flex-shrink-0 text-cyan-100">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M9 6h11M9 12h11M9 18h11" /><path d="M4 6h1v1H4zM4 12h1v1H4zM4 18h1v1H4z" />
            </svg>
          </span>
          <span className="flex-1 min-w-0">
            <span className="block text-cyan-50 text-sm font-semibold truncate">Guide ready</span>
            <span className="block text-cyan-100/80 text-xs mt-0.5 truncate">{guideReady.title} — tap to open</span>
          </span>
        </button>
      )}

      {/* An urgent check-in that met a busy screen, shown instead of spoken */}
      {nudges.banner && <NudgeBanner nudge={nudges.banner} onHear={nudges.hearBanner} onDismiss={nudges.dismissBanner} />}

      {/* The morning server check-up: a note when it is in, and the card it opens. */}
      {mode !== 'locked' && <CheckupToast />}
      <CheckupOverlay />

      {/* Countdown timers & alarms — glanceable pills + ringing banner */}
      <TimersOverlay timers={timers} stopwatch={stopwatch} pills={!companion} />

      {/* Browser window — pages and videos the assistant put on screen. `hold`
          keeps a video paused for as long as she has the floor, so playback and
          the voice loop never talk over each other. */}
      <BrowserOverlay hold={voice.isListening || voice.isThinking || voice.isSpeaking || !!door.ring} />

      {/* Plex playback — a film or episode playing on the kiosk, from a tap in
          the Plex corner or a spoken play_media. Same `hold` as the browser
          window: it pauses while the assistant has the floor. Above the browser
          window and the guide, below a generated picture. */}
      <PlexPlayer hold={voice.isListening || voice.isThinking || voice.isSpeaking || !!door.ring} />

      {/* Game guide — opened by a tap in the Watch/Play list or by the assistant
          (show_game_guide). Top-level so it can be up with every widget closed. */}
      <CouchOverlay />
      <GuideOverlay />

      {/* Above the browser window and the guide — a picture is the thing that
          was just asked for, and it can be asked for while a video is playing. */}
      <ImageOverlay />

      {/* The year in review: from the dock in late December and January, or
          "show me my year". Under a generated picture, over everything else. */}
      <WrappedOverlay
        voice={{ speak: (t: string) => voice.speakFirst(t, false), stop: voice.stopSpeaking, speaking: voice.isSpeaking }}
        companion={companion}
      />

      {/* Away — the desk has been empty for a while: dim the whole screen
          (over every overlay, under the lock) and let the first tap through. */}
      {/* The door camera: above every window and the away-dim, under the lock. */}
      <DoorbellOverlay />

      {dimmed && <div aria-hidden className="fixed inset-0 z-[9700] bg-black/85 pointer-events-none transition-opacity duration-1000" />}

      {/* Lock screen — covers everything when mode is 'locked' */}
      {mode === 'locked' && (
        <LockScreen verifyPassword={verifyPassword} unlock={unlock} />
      )}
    </div>
  )
}

export default App
