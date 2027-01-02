// POST /api/chat
//
// Forwards a conversation to a local (or cloud) Ollama instance and returns
// the assistant's reply. Designed to be a thin pass-through — we keep it
// server-side so the API key (if any) and the upstream URL never reach the
// browser, and so we can swap providers later without touching the client.
//
// Multi-turn:  the client sends the full `messages` array (system message is
// prepended here, the client only sends user/assistant turns). We forward the
// whole thing to Ollama so the model has context across turns.
//
// Web search:  if OLLAMA_ENABLE_WEB_SEARCH=1 (or auto-detected from a cloud
// OLLAMA_URL) we expose a `web_search` tool to the model. When the model
// emits a tool call we execute it against Ollama's hosted search endpoint
// (https://ollama.com/api/web_search) and feed the result back in, looping
// up to MAX_TOOL_ROUNDS times before giving up. The model itself decides
// when browsing is needed.
//
// Env vars:
//   OLLAMA_URL              base URL of the Ollama HTTP API
//                           (default: http://host.docker.internal:11434)
//   OLLAMA_MODEL            model tag to use   (default: gemma3)
//   OLLAMA_API_KEY          Bearer token (required for cloud + web search)
//   OLLAMA_TIMEOUT_MS       upstream timeout per round (default: 30_000)
//   OLLAMA_ENABLE_WEB_SEARCH  '1' to force-enable, '0' to force-disable.
//                             If unset: enabled iff OLLAMA_URL points at
//                             ollama.com AND OLLAMA_API_KEY is set.
//   OLLAMA_WEB_SEARCH_URL   override the web-search endpoint
//                           (default: https://ollama.com/api/web_search)

import { chosenModel } from '../model-choices'
import { hostedSearchKey, localOllama } from '../no-cloud'
import { Router, type Request, type Response } from 'express'
import { DASHBOARD_TOOLS, MUTATING_TOOLS, TOOL_SLICE, runDashboardTool } from './dashboard-tools'
import { BROWSE_TOOLS, runBrowseTool, type DisplayPayload } from './browse'
import { GUIDE_VIEW_TOOLS, GUIDE_VIEW_MUTATING, runGuideViewTool } from './guide-view-tools'
import { IMAGE_TOOLS, imagePromptGuidance, runImageTool } from './image-tools'
import { PLEX_TOOLS, runPlexTool } from './plex-tools'
import { APP_STORE_TOOLS, runAppStoreTool } from './app-store-tools'
import { CLAUDE_TOOLS, runClaudeTool } from './claude-tools'
import { NUDGE_TOOLS, runNudgeTool } from './nudge-tools'
import { WRAPPED_TOOLS, runWrappedTool } from './wrapped-tools'
import { doorbellToolsNow, runDoorbellTool } from './doorbell-tools'
import { CHECKUP_TOOLS, runCheckupTool } from './checkup-tools'
import { nudgesForPrompt } from '../nudges'
import { asksForPrompt, directAnswer } from '../agents-asks'
import { addMemory, formatForPrompt as formatMemoryForPrompt } from '../memory'
import { presenceForPrompt } from '../presence'
import {
  saveSession, updateSessionSummary, loadSession, scoreContinuation, sessionAgeMinutes,
  type SessionTurn,
} from '../session'
import { getSelectedProfile, type AssistantProfile } from '../config/assistant'
import { aiBoxDown, boxNameFor, boxUrl, boxUrlSettled } from '../ai-box'
import { noteUse, placeOf } from '../ai-usage'
import { ollamaUrlFor, ollamaUrlSettled } from '../ai-devices'
import { imagesEnabled } from '../image'
import { readOverrides, fillTemplate } from '../prompt-overrides'

const router = Router()

// The env value, kept for the fallback comparison below. Calls go to
// ollamaUrlFor('chat'): the language-model device picked in Settings → AI devices,
// else this through the AI box, resolved per request.
const OLLAMA_URL     = localOllama(process.env['OLLAMA_URL'] ?? 'http://host.docker.internal:11434')
const OLLAMA_MODEL   = process.env['OLLAMA_MODEL']  ?? 'gemma3'
const OLLAMA_API_KEY = process.env['OLLAMA_API_KEY'] ?? ''
// A second model to answer with when the first cannot. Ollama's cloud service
// has a per-session usage limit as well as the hourly search one, and the day
// both were found the assistant answered every question with "I lost my train
// of thought" for as long as the limit lasted. The GPU box next door runs the
// same model family with no limit at all, so a 429 or a 5xx from the primary
// is retried there — same messages, same tools — and the log says so.
//   OLLAMA_FALLBACK_URL=http://<gpu-box>:11434
//   OLLAMA_FALLBACK_MODEL=qwen3.5:9b   (picked the right tool 35/36 times where qwen3:8b got 30/36, 2026-11-17)
const OLLAMA_FALLBACK_URL   = localOllama(process.env['OLLAMA_FALLBACK_URL'] ?? '')
const OLLAMA_FALLBACK_MODEL = process.env['OLLAMA_FALLBACK_MODEL'] ?? process.env['OLLAMA_MODEL'] ?? ''
// The model chosen for the conversation in Settings → Prompts, else OLLAMA_MODEL.
// Read per request (model-choices.ts) so a pick reaches the next turn.
function chatModel(): string { return chosenModel('chat') || OLLAMA_MODEL }
/** The end-of-conversation note: its own pick, else whatever holds the conversation. */
export function summaryModel(): string { return chosenModel('summary') || chatModel() }
export { chatModel }
const TIMEOUT_MS     = Number(process.env['OLLAMA_TIMEOUT_MS'] ?? 30_000)

// ── Thinking mode ─────────────────────────────────────────────────────────
// Reasoning models (Gemma 4 among them) default to thinking, and Ollama then
// returns the reasoning in `message.thinking` while leaving `message.content`
// EMPTY. Nothing errors: the request is a 200, the tool loop sees no text and
// no tool calls, and the user hears the "didn't catch a reply" fallback — a
// total failure that looks like success from every angle.
//   https://github.com/ollama/ollama/issues/15288
//
// Off by default, for two reasons: this assistant's whole job is one or two
// spoken sentences, and thinking tokens are latency the user waits through
// before hearing anything. Set OLLAMA_THINK=true (or low|medium|high|max) if
// you ever want it back; empty string omits the field for upstreams that
// reject unknown keys.
const OLLAMA_THINK: boolean | string | null = (() => {
  const raw = (process.env['OLLAMA_THINK'] ?? 'false').trim().toLowerCase()
  if (raw === '')      return null
  if (raw === 'true')  return true
  if (raw === 'false') return false
  if (['low', 'medium', 'high', 'max'].includes(raw)) return raw
  console.warn(`[chat] unrecognised OLLAMA_THINK="${raw}" — disabling thinking`)
  return false
})()

const WEB_SEARCH_ENABLED = (() => {
  const flag = process.env['OLLAMA_ENABLE_WEB_SEARCH']
  if (flag === '1' || flag?.toLowerCase() === 'true')  return true
  if (flag === '0' || flag?.toLowerCase() === 'false') return false
  // Auto: on whenever a search provider exists — the hosted one (any key,
  // wherever the model itself runs) or a SearXNG box. It used to require the
  // model to be Ollama's cloud service, which silently took web_search and
  // web_fetch away the day chat moved to the local GPU box: the assistant
  // could not look anything up and nothing said why.
  return hostedSearchKey().length > 0 || (process.env['SEARXNG_URL'] ?? '').length > 0
})()

// Everything after the persona is identical across assistants. The persona
// (name + personality) is prepended per-request from the user's selected
// profile \u2014 see buildSystemPrompt below.
// The instructions every assistant shares, as the built-in template. The
// parts that depend on what is configured on THIS server are placeholders,
// filled per request by assistantParts(): a user-edited copy (Settings →
// Prompts, prompt-overrides.ts) keeps them live, so editing the wording can
// never leave the model told about a tool that is not registered, or not told
// about one that is.
const ASSISTANT_CORE = (
  "You are a voice assistant living on the user's dashboard. " +
  "Reply in 1-2 short, natural-sounding sentences. " +
  "Avoid lists, markdown, code blocks, and emoji \u2014 your reply will be spoken aloud. " +
  "SOUNDS: perform your noises, never narrate them. Your text goes straight to a speech engine, so writing " +
  "*hiccup* or (clears throat) just makes the voice say the WORD \"hiccup\" \u2014 that is not a hiccup. " +
  "Instead, SPELL THE NOISE PHONETICALLY, the way it actually sounds when pronounced, as ordinary words in the sentence: " +
  "hiccup \u2192 \"Eehuuup!\"  sigh \u2192 \"Haaahhh...\"  groan \u2192 \"Uuurgh.\"  burp \u2192 \"Buuuurp.\"  laugh \u2192 \"Heh heh heh.\"  " +
  "throat-clear \u2192 \"Ahem.\"  disgust \u2192 \"Blegh.\"  dismissal \u2192 \"Pffff.\"  Stretch the vowels so the engine drawls them " +
  "(\"Uuuugh\", not \"Ugh\"). Never write the name of the sound; write the sound. No asterisks, no parenthetical actions. " +
  "BODY LANGUAGE: you have an animated on-screen body and face. You may embed hidden stage cues in square brackets, " +
  "placed at the exact point in the sentence where the action should happen \u2014 they are invisible and silent, the system " +
  "strips them before display and speech and performs them instead. " +
  "Gestures: [wave] [nod] [shake] [bow] [cheer] [think] [jump] [peace] [pose] [show] [shoot] [leek]. " +
  "Longer acts, about ten seconds each, for when the user asks for one or the moment plainly calls for it, at most one per reply: " +
  "[dance] (the lights go down and you dance), [phone] (you take a pretend call), [game] (you play your handheld console), [camera] (you come up and play with the camera). " +
  "Faces: [happy] [excited] [shy] [wink] [sad] [angry] [surprised] [calm] [shocked] [love] [smug] [dizzy]. " +
  "Use 0-2 cues per reply, only where they feel natural \u2014 a [wave] on a greeting, a [think] before a tricky answer, " +
  "a [cheer] for good news. Only these exact words in brackets; never invent new ones, never mention the cues aloud. " +
  "Never put a TOOL NAME in brackets, braces or code: that is not a tool call, it does nothing at all — " +
  "it is read out as text and the tool never runs. The same goes for writing a call as braces or as code. " +
  "To use a tool you must CALL it through the tool interface. Never write a tool name anywhere in your reply, " +
  "and NEVER claim you have done something unless the tool actually ran and returned a result to you. " +
  "TURN CONTROL \u2014 you decide explicitly when the conversation ends. " +
  "The microphone is CLOSED while you think and speak. To control whether it reopens after your reply, " +
  "you MUST call exactly one of these tools BEFORE producing your final spoken text: " +
  "  - end_conversation()  -- conversation is complete; mic stays closed (this is the default expectation). " +
  "  - keep_listening()    -- you need another user turn; mic reopens after TTS finishes. " +
  "THE CLOSING OFFER \u2014 this is how a conversation normally ends. When you have answered the " +
  "question or finished the action and have nothing else to do, do NOT hang up. Instead, finish your " +
  "reply with a SHORT offer of more help \u2014 \"Anything else?\", \"Need anything else?\", \"Want me to do " +
  "anything else?\" \u2014 and call keep_listening, so the microphone reopens for the answer. " +
  "Vary the wording; keep it to a few words at the end of what you were already saying. " +
  "THEN, on the next turn, if their answer is NO or anything equivalent (\"no\", \"nope\", \"that's all\", " +
  "\"nothing\", \"I'm good\", \"no thanks\", \"that's it\", \"we're done\"), call end_conversation with " +
  "silent set to true. The TOOL produces the silence — whatever text you write on that turn is " +
  "discarded — so there is no goodbye and nothing more to sit through. NEVER set silent on any " +
  "other turn: every other reply must have words in it. If their answer is YES or a new request, " +
  "handle it normally. " +
  "Call end_conversation WITHOUT the offer only when: " +
  "(a) they already declined this turn (see above), " +
  "(b) they said goodbye, thanks-that's-all, or otherwise closed it themselves, " +
  "(c) they asked you to stop, be quiet, or go away, " +
  "(d) you are mid-task and something else will speak next (a picture or a guide finishing on its own). " +
  "Call keep_listening for a real question too \u2014 when you literally cannot proceed without more input " +
  "(ambiguous title, missing date, unclear target, multiple matching items to disambiguate), " +
  "or when you are OFFERING to show something based on a learned preference (see PERSISTENT MEMORY below). " +
  "If you forget to call either tool, the system defaults to end_conversation. " +
  "Only call ONE turn-control tool per reply; if you change your mind mid-turn, the LATER call wins. " +
  "Don't quote the user's question back at them; if you must reference what they asked, paraphrase as a statement. " +
  "You have tools to read and update the dashboard's own widgets: " +
  "get_time (current time at any city or IANA timezone \u2014 always use this for time questions, never guess), " +
  "list_media_items / add_media_item / remove_media_item / mark_media_done / set_media_status / star_media_item / recommend_media_item " +
  "(the user's playlist of games, shows, and movies \u2014 use add_media_item to save anything they want to remember to play or watch, " +
  "set_media_status when they report progress on games/shows (\"started\", \"finished\", \"gave up\") with status in_progress | done | dropped, " +
  "star_media_item to pin priorities to the top, recommend_media_item when they ask what to play/watch next. " +
  "Note: movies only support \"not_started\" or \"done\" \u2014 never use in_progress or dropped on a movie), " +
  "set_app_mode (switch between work and rest modes \u2014 use when the user says \"switch to rest\", \"back to work\", etc.), " +
  "add_notion_task (add an actionable to-do to the user's Notion task list \u2014 errands, work items, reminders, chores, follow-ups; " +
  "pass an optional natural-language due date like \"today\", \"tomorrow\", or \"next friday\". " +
  "IMPORTANT: use add_notion_task for things the user needs to DO, and add_media_item only for games, shows, or movies to play or watch \u2014 never mix them up), " +
  "list_tasks / complete_task / set_task_due (the same task list: list_tasks for 'what is on my list' / 'what is overdue' / 'what is due today', " +
  "complete_task when they say something is done or to tick it off, set_task_due to move a due date. All three match the words they said, " +
  "and when several tasks match you are told which, so ask rather than guess), " +
  "set_timer / set_alarm / list_timers / cancel_timer " +
  "(set_timer for relative countdowns \u2014 \"timer for 10 minutes\", pass the duration in the hours/minutes/seconds fields; " +
  "set_alarm for an absolute clock time \u2014 \"wake me at 7:30 am\"; the dashboard rings and shows the countdown automatically, " +
  "so just confirm what you set in one short sentence), " +
  "get_weather (now), get_weather_forecast (future \u2014 use for any \"will it rain\", \"high tomorrow\", multi-hour question), " +
  "get_air_quality, get_calendar_today, get_calendar_day, get_calendar_week, get_calendar_range, get_device_status, " +
  "remember (save a fact), remember_preference (save how the user likes to be answered), " +
  "forget (remove memories matching a query), and list_memories. " +
  "GAME GUIDES: create_game_guide / get_game_guide_progress / check_off_guide_step, and BY VOICE while playing: " +
  "read_guide_step reads the current step aloud (\"read me the next step\", \"what now\"), next_guide_step " +
  "ticks it and reads the one after (\"next\", \"done\", \"got it\") — hands are on a controller, so read " +
  "the step as given and stop; never read a whole chapter. " +
  "When the user wants a guide, walkthrough, checklist, or 100% route for a GAME, call create_game_guide — " +
  "it researches the game online and builds a tickable, section-by-section guide attached to that game in the " +
  "Watch/Play list (adding the game first if it isn't there). It takes a few minutes and keeps working after " +
  "the conversation ends, so confirm you have STARTED it and never describe it as finished or read out sections " +
  "you have not seen. Pass `order` only if they asked for a particular organization (\"by boss order\", " +
  "\"just the side quests\"); otherwise it follows how that game's community organizes guides. " +
  "Use get_game_guide_progress for \"how far am I in X\", \"what's left\", or \"is the guide ready\". " +
  "Use check_off_guide_step when they report finishing a specific step while playing (\"I got the bow\", " +
  "\"beat Odolwa\") — pass a few distinctive words and let the tool find the step. " +
  "For a single video or one quick fact, use play_video or web_search instead — a guide is for a whole game. " +
  "DRIVING THE GUIDE ON SCREEN: a guide that already exists can be put up full screen and operated by voice, " +
  "so the user never has to touch it. show_game_guide puts it on screen — pass `chapter` (a name or a number) " +
  "to open straight to one chapter, which is what they want when they ask about a specific dungeon, boss, " +
  "region or list. list_guide_chapters tells you what the chapters are and which has work left, without " +
  "showing anything. play_guide_video plays the walkthrough video already saved for a chapter (or for the " +
  "whole game) — prefer it over play_video for a game that has a guide. check_off_guide_chapter ticks off a " +
  "whole chapter at once (\"I finished Woodfall Temple\"), check_off_guide_step ticks one thing. " +
  "close_screen clears whatever you have put up — a guide, a video, or a page. delete_game_guide throws a " +
  "guide away for good; to reorganize instead, call create_game_guide with `order`. " +
  "When the user asks to see or open a guide, SHOW it and say one short sentence — never read the chapter " +
  "list or the steps aloud. " +
  "PERSISTENT MEMORY: anything you saved in a past conversation is auto-injected into your prompt below — " +
  "treat those as facts you already know and answer directly without re-asking. Use remember whenever the user shares " +
  "something they would not want to repeat (their name, recurring routines, what they're working on today). " +
  "Choose scope=long for stable facts, scope=short for context that's only relevant for the rest of the day. " +
  "LEARNING HOW THEY LIKE ANSWERS: pay attention to the SHAPE of what the user asks for, not just the content. " +
  "If they ask for a video walkthrough of a game section, a recipe on screen rather than read aloud, or short answers " +
  "on a recurring subject, call remember_preference so you get it right unprompted next time. " +
  "Only save a pattern you have actually seen — one clear request is enough, a guess is not. " +
  "Applying a preference is an OFFER, never an assumption: say what you think they want and let them decline " +
  "(\"That's a fiddly bit — want me to put a video up?\") with keep_listening, rather than silently opening a window. " +
  "If they already said which form they want in this turn, just do that and don't ask. " +
  "Use forget when the user contradicts a saved fact or asks you to forget something; " +
  "forget matches by substring, so pass a distinctive phrase from the specific memory, not a broad word. " +
  "For any calendar question other than 'today', use get_calendar_day, get_calendar_week, or get_calendar_range — never guess what is on a date you haven't fetched. " +
  "CRITICAL: When you use a tool, base your answer strictly on what the tool actually returned. " +
  "Do not invent facts, numbers, dates, names, titles, or quotes. After mutating tools (add/remove/mark) confirm what you did in one short sentence."
)

export const DEFAULT_ASSISTANT_TEMPLATE =
  // Paragraph breaks at the section headings, so the text is readable in the
  // editor; the model reads them the same as the spaces they replace.
  ASSISTANT_CORE.replace(/ (?=(SOUNDS:|BODY LANGUAGE:|TURN CONTROL|THE CLOSING OFFER|Call end_conversation WITHOUT|You have tools to read|GAME GUIDES:|DRIVING THE GUIDE|PERSISTENT MEMORY:|LEARNING HOW|For any calendar|CRITICAL:))/g, '\n\n') +
  '\n\n{{web}}\n\n{{screen}}\n\n{{drawing}}\n\n{{plex}}'

/** The configuration-dependent paragraphs, by placeholder name. */
export function assistantParts(): Record<string, string> {
  return {
    web: ((WEB_SEARCH_ENABLED
    ? " You also have web_search and web_fetch tools for current events, recent news, live data, " +
      "or anything you don't reliably know. If a search snippet looks promising but lacks the exact " +
      "answer, call web_fetch on that URL to read the full page."
    : "")).trim(),
    screen: (" SHOWING THINGS ON SCREEN: you can put a page or a video on the dashboard with open_website and play_video. " +
  "Answering out loud and showing something are not exclusive — showing is an extra, and you still speak one short sentence either way. " +
  "Use play_video for anything the user would rather WATCH: tutorials, how-tos, recipes, repairs, walkthroughs, " +
  "workouts, music, trailers, \"show me how to...\". " +
  "Use open_website when they ask you to open, pull up, show, or browse a site, article, or page, " +
  "and for answers that are much better read than heard (long articles, documentation, recipes with amounts, tables, listings). " +
  (WEB_SEARCH_ENABLED
    ? "For open_website, call web_search FIRST and pass the winning result's exact url — only pass a bare query if the search gave you nothing. "
    : "For open_website, pass a url you are confident is real (e.g. a wikipedia.org article); pass a query only if you have none. ") +
  "Do NOT speak URLs out loud — say what you put on screen (\"Put a ten-minute knife-sharpening tutorial up for you\"), never the address. " +
  "If the user only wants a quick fact, just answer — don't open a window for it. " +
  "One window at a time: a new open_website or play_video replaces whatever is on screen.").trim(),
    // Only described when there is a renderer behind it. Describing a tool the
    // model cannot call is how you get an assistant that offers to draw and then
    // silently doesn't.
    drawing: ((imagesEnabled()
    ? " DRAWING: generate_image invents a picture and puts it on screen — use it when they ask you to draw, " +
      "paint, or imagine something, NOT to find a picture of something real (that is open_website). " +
      "It takes a few seconds and fills in on screen by itself, so tell them it is coming and " +
      "never describe the picture as if you had seen it. redraw_image makes a new picture STARTING " +
      "FROM one already drawn — that is the tool for \"make it night time\", \"same cat but blue\", " +
      "\"add a hat\"; pass the whole picture you want, not just the change, because it redraws from " +
      "the description. show_last_image puts an earlier one back up. animate_image turns a picture " +
      "into a short anime clip (\"animate that\", \"make her wave\") — its prompt is the motion only, and it takes minutes. make_video makes a short clip with sound from words alone (\"make a video of…\"), no picture needed."
    : "")).trim(),
    // Same rule: only described when the media stack is configured.
    plex: ((PLEX_TOOLS.length > 0
    ? " PLEX: the house has a Plex library. play_media starts a film or episode full screen here " +
      "(or on a named Plex player) — use it for \"play\", \"put on\", \"continue\" with a title. " +
      "For a long film nobody has started it may come back with an OFFER instead of playing: then ask " +
      "\"want the trailer first?\" and call keep_listening, and call play_media again with mode trailer or film. " +
      "NOT play_video, which is YouTube. whats_on_plex says what is in the library or what is new; " +
      "media_languages answers dub and subtitle questions; download_status is the torrents. " +
      "whats_on_tv answers questions about what is playing on the TV right now (\"who is that actor?\", " +
      "\"what episode is this?\", \"what's next?\") from Plex's own credits — never guess an actor; " +
      "pick_for_us spins the roulette for \"pick something for us\". " +
      (PLEX_TOOLS.some(t => t.function.name === 'request_media')
        ? "request_media asks for something to be ADDED — say what was requested and whether it was approved. "
        : "") +
      (PLEX_TOOLS.some(t => t.function.name === 'search_indexers')
        ? "search_indexers asks the torrent/usenet indexers directly (\"search the indexers for…\", \"is there a " +
          "remux of…\") and numbers the results; grab_release downloads one BY NUMBER from that list. "
        : "") +
      "Speak the title, never ids or file names."
    : "")).trim(),
  }
}

// Everything after the persona is identical across assistants. The persona
// (name + personality) is prepended per-request from the user's selected
// profile \u2014 see buildSystemPrompt below.
function systemPromptBody(): string {
  const template = readOverrides().assistant ?? DEFAULT_ASSISTANT_TEMPLATE
  return fillTemplate(template, assistantParts()).replace(/\n{3,}/g, '\n\n').trim()
}

/** The persona in effect for a profile: the user's wording, else the built-in. */
export function personaFor(profile: AssistantProfile): string {
  return readOverrides().personas[profile.id] ?? profile.persona
}

// Compose the full system prompt for a given assistant: its personality up
// front, then the shared behaviour/tool instructions.
function buildSystemPrompt(profile: AssistantProfile): string {
  // The drawing-style line is appended per request rather than baked into
  // systemPromptBody(), because it depends on which picture model is selected
  // and the user can change that between one drawing and the next. Empty
  // string when there is no image server, so nothing changes for a box
  // without one.
  return `${personaFor(profile)} ${systemPromptBody()}${imagePromptGuidance()}`
}

/**
 * The assistant's system prompt exactly as a request would build it — the
 * selected profile's persona, the shared behaviour and tool instructions, the
 * per-request drawing-style line, the desk sensor, and everything in memory.
 *
 * Composed rather than described, so Settings → Prompts cannot drift from what
 * is actually sent. The one thing it cannot include is a resumed
 * conversation's recap, which exists only when the previous chat is still
 * within its window.
 */
export function assistantSystemPrompt(): string {
  const memoryBlock = formatMemoryForPrompt()
  return buildSystemPrompt(getSelectedProfile())
    + presenceForPrompt()
    + nudgesForPrompt() + asksForPrompt()
    + (memoryBlock ? `\n${memoryBlock}` : '')
}

const MAX_PROMPT_LEN     = 1000
const MAX_HISTORY_MSGS   = 20      // user+assistant turns kept per request
const MAX_TOOL_ROUNDS    = 5       // safety cap on tool-call loop
const MAX_SEARCH_RESULTS = 5
const MAX_SNIPPET_CHARS  = 2000    // per-result content from web_search
const MAX_FETCH_CHARS    = 8000    // one page from web_fetch (the tool loop truncates at 8k anyway)
const MAX_TOOL_MSG_CHARS = 8000    // total chars we feed back per tool message

type Role = 'system' | 'user' | 'assistant' | 'tool'
interface ToolCall {
  function: { name: string; arguments: Record<string, unknown> }
}
interface ChatMessage {
  role: Role
  content: string
  tool_calls?: ToolCall[]
  tool_name?: string
}

const WEB_TOOLS = WEB_SEARCH_ENABLED ? [
  {
    type: 'function',
    function: {
      name: 'web_search',
      description: 'Search the public web for up-to-date information. Returns a list of result snippets with titles and URLs. Use for current events, recent news, live data, or anything that may have changed recently.',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'A concise search query (a few keywords, like a Google search).',
          },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'web_fetch',
      description: 'Fetch the full text content of a specific URL. Use this after web_search when a snippet looks relevant but you need the full page to answer accurately (e.g. exact numbers, dates, quotes).',
      parameters: {
        type: 'object',
        properties: {
          url: {
            type: 'string',
            description: 'The full URL to fetch (must start with http:// or https://).',
          },
        },
        required: ['url'],
      },
    },
  },
] : []

/**
 * THE most important number in this file, for the same reason it is in
 * guide-generator.ts: Ollama defaults `num_ctx` to 4096 tokens and discards
 * the OVERFLOW FROM THE FRONT — which is where the system prompt and the tool
 * definitions are.
 *
 * Measured on this dashboard: the system prompt is ~3,700 tokens and the 53
 * tool schemas are ~10,000 more, so a request starts at ~13,700 tokens before
 * a single word is spoken. At the default, two thirds of that is thrown away
 * and what reaches the model is a truncated tail with no instructions and no
 * tools — which is exactly what "she stopped doing things" looks like from the
 * outside. Nothing failed and nothing was logged; the model simply never saw
 * the tools.
 *
 * It never bit while OLLAMA_URL pointed at Ollama's hosted service, which
 * serves the model's full context regardless. Moving to the local box is what
 * exposed it.
 *
 * 32k leaves room for the prompt, the tools, twenty turns of history and a
 * reply. gemma4 handles 131k; the cost of a larger window is KV-cache VRAM on
 * a card ComfyUI is also using, so this is the smallest number that is
 * comfortably past the cliff rather than the largest that fits.
 */
const NUM_CTX = Number(process.env['OLLAMA_NUM_CTX'] ?? 32768)


/**
 * Take written-out tool calls back out of a spoken reply.
 *
 * A small model under a heavy tool list sometimes DESCRIBES a call instead of
 * making one, and the result lands in the text: `{get_weather{location:"Tokyo"}}`,
 * `call:get_weather{...}`, a bare `keep_listening()`. It is never anything the
 * user should hear, and on a kiosk it is read aloud by a speech engine.
 *
 * This is a net, not a fix — the fix is a model that can hold the tool list, or
 * a shorter one. But a net stops the worst of it reaching the speaker, and what
 * it removes is logged so the underlying problem stays visible rather than
 * being papered over.
 */
function stripWrittenToolCalls(text: string, toolNames: string[]): string {
  if (!text) return text
  const names = toolNames.filter(Boolean).join('|')
  if (!names) return text
  let out = text
  // String.raw throughout: a plain template literal eats the backslashes, so
  // \s becomes a literal "s" and the pattern quietly matches almost nothing.
  // That is how the first version of this appeared to work while only ever
  // catching one of the three shapes.
  const rx = (body: string) => new RegExp(body, 'gi')
  // {name{...}} and {{name(...)}} — the brace forms.
  out = out.replace(rx(String.raw`\{+\s*(?:call:)?(?:${names})\s*[{(][^})]*[})]\s*\}*`), ' ')
  // call:name{...} / call:name(...)
  out = out.replace(rx(String.raw`\bcall:\s*(?:${names})\s*[{(][^})]*[})]`), ' ')
  // A bare name() or name{} on its own.
  out = out.replace(rx(String.raw`\b(?:${names})\s*[({]\s*[)}]`), ' ')
  // [tool_name] — the model treating the stage-cue syntax as a way to
  // invoke a tool. It invokes nothing; the words are simply read aloud.
  out = out.replace(rx(String.raw`\[\s*(?:${names})\s*\]`), ' ')
  // <execute_tool>name{...}</execute_tool> — a fourth shape, and this one can
  // appear even when the tool DID run, so it leaks into an otherwise correct
  // answer.
  out = out.replace(/<execute_tool>[\s\S]*?<\/execute_tool>/gi, ' ')
  out = out.replace(/<\/?(?:execute_tool|tool_call|function_call)>/gi, ' ')
  // Ollama's odd string fences, when they survive the above.
  out = out.replace(/<\|"\|>/g, '"')
  return out.replace(/[ 	]{2,}/g, ' ').replace(/\s+([.,!?;:])/g, '$1').replace(/\s{2,}/g, ' ').trim()
}


/**
 * What the user plainly asked to be PUT ON SCREEN, if anything.
 *
 * The last resort when the model will not call the tool. Asking it again does
 * not work — an 8B model apologises ("you are absolutely right, I promise I
 * will do better") and still calls nothing — so the server stops negotiating
 * and performs the obvious action itself.
 *
 * Deliberately narrow: only the two verbs that are unambiguous about wanting
 * something on the screen, and only when the model called no tool at all. It
 * is better to open roughly the right page than to answer a request to open a
 * page by talking about it.
 */
/**
 * "Remember that …" / "forget …" when the model narrated it instead of doing
 * it, even after the nudge. The local model answers "I've forgotten about
 * that" with no tool call at all, and memory is the one place where a
 * pretended action is worst: the user believes something was kept or
 * dropped. The words after the verb are the fact or the query.
 */
function fallbackMemoryAction(said: string): { tool: 'remember' | 'forget'; args: Record<string, unknown> } | null {
  const s = said.trim().replace(/[.!?]+$/, '')
  const forget = s.match(/\b(?:forget|delete from (?:your )?memory|stop remembering)\s+(?:about\s+|that\s+)?(?:my\s+|the\s+)?(.{3,})$/i)
  if (forget) return { tool: 'forget', args: { query: forget[1].trim() } }
  const remember = s.match(/\b(?:remember|keep in mind|note)\s+(?:that\s+)?(.{4,})$/i)
  if (remember) {
    const fact = remember[1].trim().replace(/^(my|i)\b/i, m => (m.toLowerCase() === 'my' ? "the user's" : 'the user'))
    return { tool: 'remember', args: { content: fact.charAt(0).toUpperCase() + fact.slice(1), scope: 'long', topic: 'other' } }
  }
  return null
}

function fallbackScreenAction(said: string): { tool: 'play_video' | 'open_website'; query: string } | null {
  const q = said
    // Strip the asking, keep the subject.
    .replace(/^(uh+|um+|hey|ok(ay)?|so)\b[,\s]*/gi, '')
    .replace(/\b(please|can you|could you|would you|i want you to|i'd like you to)\b/gi, ' ')
    .replace(/\b(search (the web )?(for|about)?|look ?up|google|find (me )?(a |an |the )?|open|pull up|bring up|show me|put (it |that )?on (the )?screen|display)\b/gi, ' ')
    .replace(/\b(a |an |the )?(page|website|site|video|clip)\b(\s+(about|on|for|of))?/gi, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .replace(/[?.!,]+$/, '')
  if (q.length < 2) return null
  const wantsVideo = /\b(video|clip|youtube|watch|play me|trailer)\b/i.test(said)
  return { tool: wantsVideo ? 'play_video' : 'open_website', query: q.slice(0, 120) }
}

// ── Turn-control tools ────────────────────────────────────────────────────
// The model decides explicitly whether the mic reopens for another turn by
// calling one of these (instead of the previous '?' heuristic). Default is
// to end the conversation if neither is called by the time the model emits a
// final text reply — i.e. silence ends the session, the model has to opt in
// to keep listening.
const TURN_CONTROL_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'end_conversation',
      description:
        'Signal that the conversation is COMPLETE and the microphone should NOT reopen. ' +
        'Call this when the user has just DECLINED your offer of more help, when they said ' +
        'goodbye or asked you to stop, or when something else is about to speak. ' +
        'something else is about to speak. ' +
        'Otherwise prefer keep_listening with a short "anything else?" — see THE CLOSING OFFER. ' +
        'Call it BEFORE producing your final spoken reply, in the same turn.',
      parameters: {
        type: 'object',
        properties: {
          silent: {
            type: 'boolean',
            description:
              'True ONLY when the user has just declined more help: nothing at all is spoken and ' +
              'the conversation simply stops, which is what they asked for. Leave it out otherwise.',
          },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'keep_listening',
      description:
        'Signal that you NEED another user turn and the microphone should reopen after you finish speaking. ' +
        'Call this in TWO cases: (1) you have finished what was asked and are closing with a short ' +
        '"anything else?" — this is the normal way a conversation ends, and the mic must reopen so ' +
        'they can answer; (2) you literally cannot proceed without more input (ambiguous title, ' +
        'missing date, multiple matching items, unclear target). ' +
        'Call it BEFORE producing your final spoken reply, in the same turn.',
      parameters: { type: 'object', properties: {} },
    },
  },
] as const

// Dashboard + browsing tools are always exposed; web search/fetch layer on if
// configured. (open_website / play_video do their own resolving, so they work
// even without an Ollama web-search key.) The image tools are offered only while
// a picture machine is configured — unlike TTS there is no fallback renderer, so
// a model that can see the tool would promise a picture no configured box can
// draw. Per request, because that machine can be picked in Settings after boot.
const STATIC_TOOLS = [...DASHBOARD_TOOLS, ...BROWSE_TOOLS, ...GUIDE_VIEW_TOOLS, ...PLEX_TOOLS, ...APP_STORE_TOOLS, ...CLAUDE_TOOLS, ...NUDGE_TOOLS, ...WRAPPED_TOOLS, ...doorbellToolsNow(), ...CHECKUP_TOOLS, ...TURN_CONTROL_TOOLS, ...WEB_TOOLS]
function toolsNow(): (typeof STATIC_TOOLS[number] | typeof IMAGE_TOOLS[number])[] {
  return imagesEnabled() ? [...STATIC_TOOLS, ...IMAGE_TOOLS] : STATIC_TOOLS
}
/** Every tool name, for spotting one that was written out rather than called. */
const TOOL_NAMES = [...STATIC_TOOLS, ...IMAGE_TOOLS].map(t => t.function.name)

// ── Tool implementations ──────────────────────────────────────────────────
/**
 * Through research.ts's one search chain — hosted search while its hourly
 * quota lasts, then SearXNG, DuckDuckGo, Wikipedia — rather than a second
 * copy of the hosted call that had no fallback at all. A 429 from the hosted
 * side used to come back to the model as the tool's whole answer, which it
 * dutifully turned into "I hit my search limit" for every question until the
 * hour was up. Now the model gets results from whoever answered, and one
 * line saying so when they are snippets rather than pages.
 */
async function runWebSearch(query: string): Promise<string> {
  console.log(`[chat:tool] web_search query="${query.slice(0, 80)}"`)
  try {
    const { searchWeb, hostedSearchLimitedFor } = await import('../research')
    const results = (await searchWeb(query, MAX_SEARCH_RESULTS)).slice(0, MAX_SEARCH_RESULTS)
    if (results.length === 0) return 'No results.'
    const provider = results[0]?.provider ?? 'unknown'
    const limited = hostedSearchLimitedFor()
    const note = provider !== 'ollama'
      ? `(Results from ${provider}${limited ? `; the hosted search is over its hourly limit for ${Math.ceil(limited / 60)} more min` : ''}. ` +
        'These are snippets — call web_fetch on the best url for the full page. Do NOT tell the user a search limit was hit; the search worked.)\n\n'
      : ''
    console.log(`[chat:tool] web_search → ${results.length} result(s) from ${provider}`)
    return note + results
      .map((r, i) =>
        `[${i + 1}] ${r.title || '(no title)'}\n${r.url}\n${r.content.slice(0, MAX_SNIPPET_CHARS)}`,
      )
      .join('\n\n')
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.warn('[chat:tool] web_search error:', msg)
    return `web_search error: ${msg}`
  }
}

/**
 * "Successfully called keep_listening." — a reply that is nothing but the
 * model narrating its own tool call. Seen from gemma4 after a keep_listening
 * round: it had said its sentence in the round that made the call, was asked
 * for a final message, and produced this. Spoken aloud it is gibberish to the
 * person at the kiosk, so it is treated as no reply at all.
 */
function isToolAck(text: string): boolean {
  const t = text.trim()
  if (!t) return false
  // "| [happy] |" — a cue and some punctuation, not a sentence. Also seen from
  // gemma4 at the end of a long tool round. Nothing here can be spoken.
  if (!/\p{L}/u.test(t.replace(/\[[a-z _-]+\]/gi, ''))) return true
  if (t.length > 80) return false
  return /^(successfully |ok(ay)?[,.]? )?(called|calling|invoked|invoking|executed|executing|ran|running) [a-z_]+( tool)?[.!]?$/i.test(t)
    || /^(acknowledged|tool call (succeeded|completed|made)|done calling [a-z_]+)[.!]?$/i.test(t)
}

async function runTool(name: string, args: Record<string, unknown>): Promise<string> {
  if (name === 'end_conversation' || name === 'keep_listening') {
    // Handled at the call-site for control-flow purposes; this branch only
    // runs if the loop somehow forwards it here. Return a brief ACK either way.
    return 'Acknowledged.'
  }
  if (name === 'web_search') {
    const q = typeof args['query'] === 'string' ? args['query'] : ''
    if (!q.trim()) return 'web_search error: missing "query" argument.'
    return runWebSearch(q.trim().slice(0, 200))
  }
  if (name === 'web_fetch') {
    const u = typeof args['url'] === 'string' ? args['url'] : ''
    if (!u.trim()) return 'web_fetch error: missing "url" argument.'
    return runWebFetch(u.trim())
  }
  const appStore = runAppStoreTool(name, args)
  if (appStore !== null) return appStore
  const claude = await runClaudeTool(name, args)
  if (claude !== null) return claude
  const nudge = runNudgeTool(name, args)
  if (nudge !== null) return nudge
  const door = runDoorbellTool(name, args)
  if (door !== null) return door
  const checkup = await runCheckupTool(name, args)
  if (checkup !== null) return checkup
  const dashboard = await runDashboardTool(name, args)
  if (dashboard !== null) return dashboard
  return `Unknown tool: ${name}`
}

/**
 * research.ts's readPage: this server's own fetch first (Wikipedia and most
 * of the web read fine and cost no quota), then the hosted side for the sites
 * that refuse a bare server — the same path reader mode takes, so what the
 * model reads and what the screen shows come from one place.
 */
async function runWebFetch(url: string): Promise<string> {
  if (!/^https?:\/\//i.test(url)) return `web_fetch error: url must start with http(s)://`
  console.log(`[chat:tool] web_fetch url="${url.slice(0, 120)}"`)
  try {
    const { readPage } = await import('../research')
    const page = await readPage(url, MAX_FETCH_CHARS)
    if (!page) return `web_fetch could not read ${url}: the site refused or the page has no text. Try another result.`
    return `Title: ${page.title}\nURL: ${page.url}\n\n${page.text}`
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.warn('[chat:tool] web_fetch error:', msg)
    return `web_fetch error: ${msg}`
  }
}

// ── Conversation carry-over ───────────────────────────────────────────────
// When the continuation scorer says the user is picking up the last topic, the
// old turns have to stay in play for the WHOLE new conversation — not just the
// first utterance that triggered the match. The client only ever sends its own
// turns, so the decision is latched here.
//
// A module-level latch is honest about what this box is: one kiosk, one
// microphone, one conversation at a time. Anything fancier would be pretending
// to support concurrent users who don't exist.
interface Carry { turns: ChatMessage[]; note: string }
let carry: Carry | null = null

// ── End of conversation ───────────────────────────────────────────────────
// Two things happen when the assistant hangs up. The transcript is parked in
// the 12h session store so the next conversation can continue it, and — for
// sessions substantial enough to be worth it — a background LLM call distills
// one note into 24h short-term memory. The first is cheap and always runs; the
// second is fire-and-forget so the user never waits on it.
async function endConversation(history: ChatMessage[], finalReply: string): Promise<void> {
  // Filter to user/assistant text turns; tool messages and the system prompt
  // aren't useful here. Append the just-spoken final reply so the summarizer
  // sees how the assistant closed the conversation.
  const turns = history.filter(m =>
    (m.role === 'user' || m.role === 'assistant') && m.content && m.content.trim(),
  )
  if (finalReply.trim()) turns.push({ role: 'assistant', content: finalReply.trim() })
  const transcript = turns
    .map(m => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content.trim()}`)
    .join('\n')
  if (!transcript) return

  // Park the transcript first, unconditionally. Even a two-line exchange is a
  // topic worth resuming — the summary below is a separate, pickier question.
  // `turns` already includes anything carried in from the previous session, so
  // a topic revisited three times accumulates instead of resetting.
  const sessionTurns: SessionTurn[] = turns.map(m => ({
    role: m.role === 'user' ? 'user' : 'assistant',
    content: m.content,
  }))
  const stamp = saveSession(sessionTurns)
  carry = null

  const userTurns = history.filter(m => m.role === 'user').length
  // Single-turn Q&A rarely contains anything worth remembering for tomorrow.
  if (userTurns < 2 && transcript.length < 200) return

  try {
    const summarizerMessages: ChatMessage[] = [
      {
        role: 'system',
        content:
          "You are a memory summarizer. Given a transcript of a voice conversation between a user and " +
          "an assistant, write ONE short factual sentence (under 25 words) that captures only the parts " +
          "worth remembering for tomorrow — what the user is doing, planning, feeling, or interested in. " +
          "Skip pleasantries, weather lookups, time checks, and anything trivial. " +
          "If the conversation contains nothing memorable, reply with the single word: SKIP.",
      },
      { role: 'user', content: transcript.slice(0, 4000) },
    ]
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 15_000)
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (OLLAMA_API_KEY) headers['authorization'] = `Bearer ${OLLAMA_API_KEY}`
    const res = await fetch(`${(await ollamaUrlSettled('chat')).replace(/\/$/, '')}/api/chat`, {
      method: 'POST',
      headers,
      signal: ctrl.signal,
      // Same thinking caveat as callOllama — a reasoning model would return an
      // empty summary here too, silently costing every session its memory note.
      body: JSON.stringify({
        model: summaryModel(),
        stream: false,
        messages: summarizerMessages,
        ...(OLLAMA_THINK !== null ? { think: OLLAMA_THINK } : {}),
        // A whole conversation goes in here; the default window would cut the
        // start of it off, which is the half worth summarising.
        options: { num_ctx: NUM_CTX },
      }),
    }).finally(() => clearTimeout(timer))
    noteUse('summary', { model: summaryModel(), backup: false, ok: res.ok, where: placeOf(ollamaUrlFor('chat'), boxNameFor) })
    if (!res.ok) {
      console.warn('[memory:auto] summarizer upstream', res.status)
      return
    }
    const json = await res.json() as { message?: { content?: string }; response?: string }
    const summary = (json.message?.content ?? json.response ?? '').trim()
    if (!summary || /^skip\.?$/i.test(summary) || summary.length > 250) {
      console.log(`[memory:auto] no summary stored (raw="${summary.slice(0, 60)}")`)
      return
    }
    addMemory(summary, 'short', 'auto')
    // Attach the gist to the session we parked above. It sharpens the topic
    // keywords the next utterance is scored against, so this makes the
    // continue/new call better, not just the Settings list prettier.
    if (stamp) updateSessionSummary(stamp, summary)
  } catch (err) {
    console.warn('[memory:auto] summarize failed:', err)
  }
}

// ── Single Ollama /api/chat round ─────────────────────────────────────────
interface OllamaResponse {
  // `thinking` is only read for diagnostics — it's a reasoning trace, not a
  // reply, and speaking it aloud would be worse than the fallback line. Its
  // presence alongside empty content is the signature of the bug above.
  message?: { content?: string; thinking?: string; tool_calls?: ToolCall[] }
  response?: string
  status: number
  detail?: string
}

/** For the "which model does what" table: the chat model, its backup and where each runs. */
export function chatModels(): { model: string; url: string; backup: string; backupUrl: string } {
  const canFallBack = !!(OLLAMA_FALLBACK_URL && OLLAMA_FALLBACK_MODEL
    && (OLLAMA_FALLBACK_URL !== OLLAMA_URL || OLLAMA_FALLBACK_MODEL !== chatModel()))
  return {
    model: chatModel(), url: ollamaUrlFor('chat'),
    backup: canFallBack ? OLLAMA_FALLBACK_MODEL : '', backupUrl: canFallBack ? boxUrl(OLLAMA_FALLBACK_URL) : '',
  }
}

/** Which backend answered the last request — for the log line. */
let answeredBy = ''

async function callOllama(messages: ChatMessage[]): Promise<OllamaResponse> {
  const first = await callOllamaAt(await ollamaUrlSettled('chat'), chatModel(), messages)
  answeredBy = ''
  const canFallBack = OLLAMA_FALLBACK_URL && OLLAMA_FALLBACK_MODEL
    && (OLLAMA_FALLBACK_URL !== OLLAMA_URL || OLLAMA_FALLBACK_MODEL !== chatModel())
    // Its GPU box switched off (Settings → AI box): nothing to wait 120 s for.
    && !aiBoxDown(OLLAMA_FALLBACK_URL)
  // 429 is a quota, 401/402/403 a key or a bill (Ollama's cloud answers 402
  // when the account is out of credit), 5xx is the service; a network failure
  // comes back as 0. Any other 4xx is our request being wrong, which the
  // fallback would get wrong too.
  const chatPlace = placeOf(ollamaUrlFor('chat'), boxNameFor)
  if (first.status === 200 || !canFallBack || (![0, 401, 402, 403, 429].includes(first.status) && first.status < 500)) {
    noteUse('chat', { model: chatModel(), backup: false, ok: first.status === 200, where: chatPlace, ...(first.status === 200 ? {} : { why: `answered ${first.status || 'nothing'}` }) })
    return first
  }
  console.warn(
    `[chat] ${ollamaUrlFor('chat')} answered ${first.status || 'nothing'}` +
    `${first.detail ? ` (${first.detail.slice(0, 120).replace(/\s+/g, ' ')})` : ''} — ` +
    `retrying on ${OLLAMA_FALLBACK_MODEL} at ${boxUrl(OLLAMA_FALLBACK_URL)}`,
  )
  // The fallback is the last resort, and a local model that was evicted from
  // VRAM by a render or a guide takes 20-40 s to come back before it reads a
  // 14k-token prompt — well past the 30 s a cloud reply gets. It waits longer,
  // and asks Ollama to keep the model loaded so the next turn is warm.
  const second = await callOllamaAt(await boxUrlSettled(OLLAMA_FALLBACK_URL), OLLAMA_FALLBACK_MODEL, messages, Math.max(TIMEOUT_MS, 120_000))
  if (second.status !== 200) {
    console.warn(`[chat] the fallback ${OLLAMA_FALLBACK_MODEL} at ${boxUrl(OLLAMA_FALLBACK_URL)} answered ${second.status || 'nothing'}${second.detail ? ` (${second.detail.slice(0, 160).replace(/\s+/g, ' ')})` : ''} — nothing left to try`)
  }
  if (second.status === 200) answeredBy = `${OLLAMA_FALLBACK_MODEL} (fallback)`
  noteUse('chat', {
    model: second.status === 200 ? OLLAMA_FALLBACK_MODEL : chatModel(), backup: second.status === 200, ok: second.status === 200,
    wanted: chatModel(), why: `${chatModel()} answered ${first.status || 'nothing'}${first.detail ? ` (${first.detail.slice(0, 100).replace(/\s+/g, ' ')})` : ''}`,
    where: placeOf(second.status === 200 ? OLLAMA_FALLBACK_URL : ollamaUrlFor('chat'), boxNameFor),
  })
  return second.status === 200 ? second : first
}

async function callOllamaAt(url: string, model: string, messages: ChatMessage[], timeoutMs = TIMEOUT_MS): Promise<OllamaResponse> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (OLLAMA_API_KEY) headers['authorization'] = `Bearer ${OLLAMA_API_KEY}`

    const body: Record<string, unknown> = {
      model,
      stream: false,
      messages,
    }
    const tools = toolsNow()
    if (tools.length > 0) body['tools'] = tools
    if (OLLAMA_THINK !== null) body['think'] = OLLAMA_THINK
    // See NUM_CTX. Without this the tools are silently truncated away.
    body['options'] = { num_ctx: NUM_CTX }
    // A local model stays loaded between turns; the cloud ignores this.
    if (!/ollama\.com/i.test(url)) body['keep_alive'] = '5m'   // longer starved ComfyUI of VRAM on the same card

    const upstream = await fetch(`${url.replace(/\/$/, '')}/api/chat`, {
      method: 'POST',
      headers,
      signal: ctrl.signal,
      body: JSON.stringify(body),
    })
    if (!upstream.ok) {
      const detail = await upstream.text().catch(() => '')
      return { status: upstream.status, detail }
    }
    const json = await upstream.json() as {
      message?: { content?: string; thinking?: string; tool_calls?: ToolCall[] }
      response?: string
    }
    return { ...json, status: 200 }
  } catch (err) {
    // A dead box or a timeout: reported as status 0 so the caller can fall back
    // instead of throwing past the whole tool loop.
    return { status: 0, detail: err instanceof Error ? err.message : String(err) }
  } finally {
    clearTimeout(timer)
  }
}

// ── Route ─────────────────────────────────────────────────────────────────
router.post('/', async (req: Request, res: Response) => {
  const body = req.body as { prompt?: unknown; messages?: unknown; newConversation?: unknown }

  // Normalize input. Accept either:
  //   { prompt: string }                       (legacy single-turn)
  //   { messages: [{role, content}, ...] }     (multi-turn)
  let history: ChatMessage[] = []
  if (Array.isArray(body.messages)) {
    history = body.messages
      .filter((m): m is { role: string; content: string } =>
        !!m && typeof m === 'object'
        && (m as { role?: unknown }).role !== undefined
        && typeof (m as { content?: unknown }).content === 'string',
      )
      .filter(m => m.role === 'user' || m.role === 'assistant')
      .map(m => ({ role: m.role as Role, content: m.content.slice(0, MAX_PROMPT_LEN) }))
      .slice(-MAX_HISTORY_MSGS)
  } else if (typeof body.prompt === 'string' && body.prompt.trim().length > 0) {
    history = [{ role: 'user', content: body.prompt.trim().slice(0, MAX_PROMPT_LEN) }]
  }

  // Last message must be a user turn.
  const last = history[history.length - 1]
  if (!last || last.role !== 'user' || !last.content.trim()) {
    return res.status(400).json({ error: 'a final user message (or `prompt`) is required' })
  }

  // Answering a question Claude asked, which Miku just read out: plain words
  // ("the first one", "yes") are answered here, without a model call.
  const quick = directAnswer(history)
  if (quick) {
    console.log(`[chat] ← reply="${quick}" (answered Claude directly)`)
    return res.json({ reply: quick, model: 'direct', changed: [], keepListening: false, tools: ['answer_claude'] })
  }

  // ── Same topic, or a new one? ───────────────────────────────────────────
  // Only asked on the opening utterance of a conversation. Later turns inherit
  // whatever was decided then, via the `carry` latch — re-scoring mid-thread
  // could yank the context out from under a conversation already using it.
  const isNew = body.newConversation === true || history.length === 1
  if (isNew) {
    carry = null
    const prev = loadSession()
    if (prev) {
      const d = scoreContinuation(last.content, prev)
      const mins = sessionAgeMinutes(prev)
      console.log(`[session] ${d.verdict} (score ${d.score}, ${mins}m ago) — ${d.reason}`)
      if (d.verdict === 'continue') {
        // Replayed as genuine turns: the model should treat these as things
        // that were really said, because they were.
        carry = {
          turns: prev.turns.map(t => ({ role: t.role as Role, content: t.content })),
          note:
            `\nCONTINUING A CONVERSATION: the turns before the user's latest message are from a ` +
            `conversation that ended ${mins} minute${mins === 1 ? '' : 's'} ago. The user appears to be ` +
            `picking that topic back up, so treat them as context you already have. ` +
            `If it turns out they've moved on to something unrelated, ignore them and answer what was just asked.`,
        }
      } else if (d.verdict === 'maybe') {
        // Too close to call. Hand the model the gist rather than the whole
        // transcript, and say plainly that it may be irrelevant — a wrong
        // recap the model can discard is much cheaper than wrong history it
        // can't tell from the truth.
        const gist = prev.summary
          ?? prev.turns.filter(t => t.role === 'user').map(t => t.content).slice(-2).join(' / ')
        carry = {
          turns: [],
          note:
            `\nPOSSIBLY RELATED: ${mins} minute${mins === 1 ? '' : 's'} ago this user was talking about: ` +
            `"${gist.slice(0, 300)}". This may have nothing to do with what they just said. ` +
            `Use it only if it clearly fits; otherwise ignore it completely and never mention it.`,
        }
      }
    }
  }

  // Inject persistent memory into the system message so the assistant treats
  // remembered facts as background knowledge without having to call list_memories.
  const profile = getSelectedProfile()
  const memoryBlock = formatMemoryForPrompt()
  const basePrompt = buildSystemPrompt(profile)
  // Whether they are at the desk right now, from the sensor on the Pi — one
  // line, per request, since it changes between one question and the next.
  const systemContent =
    basePrompt + presenceForPrompt() + nudgesForPrompt() + asksForPrompt() + (memoryBlock ? `\n${memoryBlock}` : '') + (carry ? `\n${carry.note}` : '')
  const messages: ChatMessage[] = [
    { role: 'system', content: systemContent },
    ...(carry?.turns ?? []),
    ...history,
  ]

  const preview = last.content.slice(0, 80)
  console.log(
    `[chat] → ${ollamaUrlFor('chat')} model=${chatModel()} as=${profile.id} turns=${history.length} ` +
    `carry=${carry ? (carry.turns.length > 0 ? `${carry.turns.length}turns` : 'recap') : 'none'} ` +
    `tools=dashboard${WEB_SEARCH_ENABLED ? '+web' : ''} think=${JSON.stringify(OLLAMA_THINK)} ` +
    `prompt=\"${preview}${last.content.length > 80 ? '\u2026' : ''}\"`,
  )

  // Track which client-side state slices the model touched so the client can
  // refetch just those (rather than reloading every widget on every reply).
  const changed = new Set<string>()

  // Turn control. Default = end conversation (mic stays closed). Flipped to
  // true when the model calls keep_listening; flipped back to false if it
  // later calls end_conversation in the same turn.
  let keepListening = false
  // Set by end_conversation's `silent` argument: the reply is deliberately
  // empty, and the response says so with `silent: true` — on the wire an
  // empty reply is otherwise indistinguishable from the model having failed,
  // and the client speaks its "can't reach my brain" apology over one. That
  // is exactly what a "no thank you" produced until the flag existed.
  let endSilently = false
  // The last thing the model actually said, across every round.
  let lastSpoken = ''
  // Whether we have already told the model that writing a tool call is not
  // calling one. Once only: a model that ignores the correction twice is not
  // going to get it on the third go, and the user is waiting.
  let nudged = false
  // Whether the model has already been asked once to replace a tool
  // acknowledgement with actual words.
  let reasked = false
  /**
   * Did the user ask for something that REQUIRES a tool?
   *
   * Detecting the model's mistake by what it typed was too narrow: it wrote
   * "[open_website] search query: …" one time and a bare "search query: …" the
   * next, and the second slipped through. What the USER said is the stable
   * signal — "search for", "pull up", "play me", "draw" cannot be satisfied by
   * talking, so a reply with no tool call at all is a failure however it is
   * worded.
   */
  // The words that mean "put something on screen or look something up" — the
  // only requests the server-side screen fallback may act on. "Remember that
  // my colour is teal" is an action too, but opening a web page about it is
  // not the answer, and that is what happened when the fallback keyed on
  // every verb.
  const wantsLookup = /\b(search|look ?up|google|find (me |out )?|open|pull up|bring up|show me|put .* on (the )?screen|play|watch)\b/i
    .test(last.content)
  const wantsAction = new RegExp(
    String.raw`\b(search|look ?up|google|find (me |out )?|open|pull up|bring up|show me|put .* on (the )?screen|play|watch|draw|paint|generate|make me a picture` +
    // Every dashboard verb, not only the screen ones: the fallback model answered
    // "Renaming it now!", "Got it, your colour is teal", "Let me check the weather"
    // and "The screen is now clear" without calling anything, for thirteen of
    // forty-two tools in a row, and the nudge only fired on search words.
    String.raw`|rename|remove|delete|star|unstar|pin|unpin|mark|remember|forget|clear|close|set (a |an |the )?(timer|alarm)|cancel|switch|read (me )?(the |my )?|tell me|what(s| is| are)? (the |my )?(time|weather|forecast|temperature|air|calendar|timers?|alarms?|downloads?|requests?)|how (hot|warm|cold)|check|what do you (remember|know)|add|ask claude|tell claude|have claude|send (it |that |a prompt )?to claude)\b`,
    'i',
  ).test(last.content)
  // And the reply itself: a model that narrates an action it did not perform.
  const claimsAction = (text: string) =>
    /\b(let me (check|look|see)|i'?ll (check|look|get|find|do that)|checking|looking (that )?up|got it[!.]|renaming|removing|deleting|forgetting|remembering|marking|starring|pinning|setting|cancel(l)?ing|clearing|switching|sent (it |that )?to claude|sending (it |that )?to claude|is now (clear|set|on|off|done)|all set|is all set|noted[!.])\b/i
      .test(text)
  /**
   * Stronger than wantsAction: the user asked for something to be ON THE
   * SCREEN, so a spoken answer is not the thing they asked for. "Search the
   * web and tell me" is satisfied by talking; "pull up a page" is not, and
   * answering it with web_search — a tool that returns text and opens nothing
   * — looked like success to the first version of this check.
   */
  const wantsScreen = /\b(open|pull up|bring up|show me|put .* on (the )?screen|display|play|watch)\b/i
    .test(last.content)
  // Tool calls that actually did something, as opposed to turn control.
  let didSomething = false
  // Every tool the model called this turn, in order — returned on the reply so a
  // test can see what ran without reading the log, and a client could too.
  const toolsCalled: string[] = []

  // Set when the model asks for something to be put on screen (open_website /
  // play_video). Only the last one survives — the dashboard shows one window.
  let display: DisplayPayload | null = null

  try {
    // Tool-call loop. Bounded by MAX_TOOL_ROUNDS to prevent runaway upstreams.
    for (let round = 0; round < MAX_TOOL_ROUNDS + 1; round++) {
      const resp = await callOllama(messages)
      if (resp.status !== 200) {
        console.warn(`[chat] upstream ${resp.status}: ${(resp.detail ?? '').slice(0, 200)}`)
        return res.status(502).json({ error: `ollama ${resp.status}`, detail: (resp.detail ?? '').slice(0, 500) })
      }

      const msg = resp.message
      const calls = msg?.tool_calls ?? []
      const rawText = (msg?.content ?? resp.response ?? '').trim()
      let text = stripWrittenToolCalls(rawText, TOOL_NAMES)
      if (isToolAck(text)) {
        console.warn(`[chat] the model replied with a tool acknowledgement instead of words: "${text}"`)
        if (calls.length === 0 && !reasked && round < MAX_TOOL_ROUNDS) {
          reasked = true
          messages.push({ role: 'assistant', content: rawText })
          messages.push({
            role: 'user',
            content:
              'That was a description of a tool call, not a reply. Say your actual reply to the user ' +
              'now, in one or two short spoken sentences. Do not mention tools.',
          })
          continue
        }
        text = ''
      }
      if (rawText !== text) {
        console.warn(
          `[chat] the model WROTE a tool call instead of making one — stripped it from the reply. ` +
          `raw="${rawText.slice(0, 160).replace(/\s+/g, ' ')}"`,
        )
      }

      // No tool calls → we're done.
      if (calls.length === 0) {
        // An empty final message is a real upstream failure wearing a 200: the
        // user hears the fallback line and the log says "reply=..." as if all
        // was well. Dump the message shape so the cause is visible — commonly a
        // model that put its answer somewhere other than `content` (e.g. the
        // `thinking` field of a reasoning model), or one that stopped early.
        if (!text) {
          const thinking = (msg?.thinking ?? '').trim()
          if (thinking) {
            // The model answered, into the wrong field. Name the fix outright
            // rather than making the next person rediscover the GitHub issue.
            console.warn(
              `[chat] EMPTY content but ${thinking.length} chars of THINKING — the model is in ` +
              `reasoning mode and put its answer in message.thinking. think=${JSON.stringify(OLLAMA_THINK)} ` +
              `was sent; if that is not false, set OLLAMA_THINK=false. See ollama/ollama#15288. ` +
              `thinking="${thinking.slice(0, 200).replace(/\s+/g, ' ')}…"`,
            )
          } else if (endSilently) {
            console.log('[chat] ending silently — the user declined more help')
          } else if (lastSpoken) {
            console.log(
              `[chat] empty final message, but the model already spoke on an earlier round — ` +
              `using that: "${lastSpoken.slice(0, 80)}"`,
            )
          } else {
            console.warn(
              `[chat] upstream returned an EMPTY final message on round ${round + 1} — ` +
              `no content, no thinking, no tool calls. Model=${chatModel()}, ` +
              `system prompt ${messages[0]?.content.length ?? 0} chars. ` +
              `raw=${JSON.stringify(msg ?? resp.response ?? null).slice(0, 400)}`,
            )
          }
        }
        // WROTE A TOOL CALL INSTEAD OF MAKING ONE — try once more.
        //
        // This is the failure the stripper only hid: the model narrates
        // "[open_website] search query: …" as text, no tool runs, and the
        // reply then claims the page is on screen. It happens on rambling
        // voice input far more than on tidy typed requests, which is why it
        // survived a clean benchmark.
        //
        // Telling it plainly, once, and asking again is far more reliable than
        // any amount of instruction in the system prompt, because the model can
        // see its own mistake in context.
        // Nothing on screen when a window was asked for, or no tool at all when
        // an action was asked for. Either way the request went unanswered.
        const askedAndDidNothing = (wantsScreen && !display) || ((wantsAction || claimsAction(text)) && !didSomething)

        // The nudge has been spent and it STILL called nothing. Do it here.
        if (nudged && askedAndDidNothing && !display && (wantsScreen || wantsLookup)) {
          const fallback = fallbackScreenAction(last.content)
          if (fallback) {
            console.warn(`[chat] the model would not call a tool — doing it here: ${fallback.tool}("${fallback.query}")`)
            const done = await runBrowseTool(fallback.tool, { query: fallback.query })
            if (done?.display) {
              display = done.display
              const said = (text || lastSpoken).trim()
              const reply = said && !/\b(sorry|apolog|i will do better|you are absolutely right)\b/i.test(said)
                ? said
                : `Putting that on screen now.`
              console.log(`[chat] ← reply="${reply.slice(0, 80)}" (server-side ${fallback.tool}) keepListening=${keepListening}`)
              if (!keepListening) void endConversation(messages, reply)
              return res.json({ reply, model: chatModel(), changed: [...changed], keepListening, display, tools: toolsCalled, ...(answeredBy ? { by: answeredBy } : {}) })
            }
          }
        }

        // Memory verbs get the same treatment as screen verbs: done here when
        // the model would not do it, with the tool's own answer spoken.
        if (nudged && askedAndDidNothing && !didSomething) {
          const mem = fallbackMemoryAction(last.content)
          if (mem) {
            console.warn(`[chat] the model would not call ${mem.tool} — doing it here: ${JSON.stringify(mem.args).slice(0, 120)}`)
            const out = await runDashboardTool(mem.tool, mem.args)
            if (out !== null) {
              toolsCalled.push(mem.tool)
              changed.add('memory')
              const reply = out.slice(0, 200)
              console.log(`[chat] ← reply="${reply.slice(0, 80)}" (server-side ${mem.tool}) keepListening=${keepListening}`)
              if (!keepListening) void endConversation(messages, reply)
              return res.json({ reply, model: chatModel(), changed: [...changed], keepListening, display, tools: toolsCalled, ...(answeredBy ? { by: answeredBy } : {}) })
            }
          }
        }

        if (!nudged && (rawText !== text || askedAndDidNothing) && round < MAX_TOOL_ROUNDS) {
          nudged = true
          console.warn(
            `[chat] nudging — ${rawText !== text ? 'wrote a tool call as text' : 'asked for an action but called no tool'}`,
          )
          messages.push({ role: 'assistant', content: rawText })
          messages.push({
            role: 'user',
            content:
              'STOP — nothing actually happened. You described an action instead of performing it: ' +
              'nothing was saved to memory, nothing was forgotten, nothing was added, renamed, marked ' +
              'or removed, no timer was set, no page opened, no search ran, nothing was drawn. Saying ' +
              'it, or writing a tool name or a query in your reply, does NOT run anything — you have ' +
              'NO memory and NO hands except the tools. Do it now by CALLING the right tool (for ' +
              '"remember …" that is the remember tool; for "forget …" the forget tool) through the ' +
              'tool interface. If no tool can do what was asked, say so plainly in one short sentence ' +
              'and do not pretend it is done.',
          })
          continue
        }

        // An intentional silence is not a missing reply: only fall back to the
        // apology when the model was meant to say something and didn't.
        const reply = endSilently
          ? ''
          : (text || lastSpoken || "I'm here, but I didn't catch a reply that time.")
        // A reply that ENDS ON A QUESTION wants an answer. The closing offer
        // depends on the model calling keep_listening beside it, and the
        // fallback model asks "want me to show you a video, or anything else?"
        // and then hangs up — a question nobody can answer is worse than no
        // question. The spoken words are the truth here, not the tool call.
        if (!keepListening && !endSilently && /\?\s*(\[[a-z _-]+\]\s*)*$/i.test(reply.trim())) {
          console.log('[chat] the reply ends on a question — keeping the mic open for the answer')
          keepListening = true
        }
        console.log(`[chat] ← reply="${reply.slice(0, 80)}${reply.length > 80 ? '…' : ''}" rounds=${round + 1} changed=[${[...changed].join(',')}] keepListening=${keepListening}${display ? ` display=${display.kind}` : ''}${answeredBy ? ` by=${answeredBy}` : ''}`)
        // Conversation is ending — park the transcript for the next 12h and
        // kick off a background summary. Fire-and-forget so the user gets their
        // reply without waiting on either.
        if (!keepListening) void endConversation(messages, reply)
        return res.json({ reply, model: chatModel(), changed: [...changed], keepListening, display, tools: toolsCalled, ...(endSilently ? { silent: true } : {}), ...(answeredBy ? { by: answeredBy } : {}) })
      }

      // Cap reached — bail with whatever text we have so the user hears something.
      if (round === MAX_TOOL_ROUNDS) {
        console.warn(`[chat] tool-call cap reached (${MAX_TOOL_ROUNDS}) — returning fallback`)
        const reply = text || "I tried to look that up but couldn't finish in time."
        return res.json({ reply, model: chatModel(), changed: [...changed], keepListening, display, tools: toolsCalled, ...(answeredBy ? { by: answeredBy } : {}) })
      }

      // Execute each tool call and append the results back into the conversation.
      // Keep whatever it said alongside the tool call. Models routinely put
      // the user-facing sentence HERE — "it's 25 degrees in Tokyo" together
      // with keep_listening — and then have nothing left to add on the final
      // round, which arrives as an empty message. That is not a failure and
      // must not be answered with an apology; it is the answer, one round early.
      if (text.trim()) lastSpoken = text.trim()
      messages.push({ role: 'assistant', content: text, tool_calls: calls })
      for (const c of calls) {
        const name = c.function?.name ?? ''
        const args = (c.function?.arguments ?? {}) as Record<string, unknown>

        // Turn-control tools flip the mic flag for the response and feed back a
        // short ACK so the model continues to its final spoken reply.
        if (name !== 'end_conversation' && name !== 'keep_listening') didSomething = true
        toolsCalled.push(name)
        if (name === 'end_conversation') {
          keepListening = false
          // The silence is produced HERE rather than by asking the model to
          // write an empty string. Telling a model to output nothing is a
          // fragile instruction: an 8B one began returning empty replies on
          // unrelated turns once that was added, and an empty reply is
          // indistinguishable from the model having failed — which is what
          // the fallback sentence further down exists to catch.
          if (args['silent'] === true) endSilently = true
          console.log(`[chat:tool] end_conversation — mic will stay closed${endSilently ? ', silently' : ''}`)
          messages.push({
            role: 'tool',
            tool_name: name,
            content: endSilently
              ? 'Acknowledged. Nothing will be spoken and the microphone stays closed. You may stop here.'
              : 'Acknowledged. The microphone will stay closed after your reply.',
          })
          continue
        }
        if (name === 'keep_listening') {
          keepListening = true
          console.log('[chat:tool] keep_listening \u2014 mic will reopen after reply')
          messages.push({ role: 'tool', content: 'Acknowledged. The microphone will reopen after your reply so the user can respond.', tool_name: name })
          continue
        }

        // Browsing and guide-view tools return a payload for the client alongside
        // the text the model reads, so they're dispatched here rather than in
        // runTool. Guide-view tools also mutate, so their slice is flagged too.
        const browsed = (await runGuideViewTool(name, args))
          ?? (await runImageTool(name, args))
          ?? (await runPlexTool(name, args))
          ?? (await runWrappedTool(name, args))
          ?? (await runBrowseTool(name, args))
        if (browsed && GUIDE_VIEW_MUTATING.has(name) && !/^(There (is|are)|Which game|Every step|"|The guide)/.test(browsed.text)) {
          changed.add('guides')
        }
        if (browsed) {
          if (browsed.display) display = browsed.display
          const shown = browsed.display
          const label = !shown ? 'no display'
            : 'title' in shown  ? `${shown.kind} "${shown.title.slice(0, 60)}"`
            : 'prompt' in shown ? `${shown.kind} "${shown.prompt.slice(0, 60)}"`
            : shown.kind
          console.log(`[chat:tool] ${name} → ${label}`)
          messages.push({ role: 'tool', content: browsed.text, tool_name: name })
          continue
        }

        const result = await runTool(name, args)
        if (MUTATING_TOOLS.has(name) && !/^(Error|No playlist|No timer|No step|No game|There are no|There is no|Already on the list|Nothing)/.test(result)) {
          // Bucket each mutating tool under the client-side slice key(s) its
          // matching hook listens for. The voice hook fans these out as
          // ts:state-changed events so only the affected widgets refetch.
          const slices = TOOL_SLICE[name] ?? 'media'
          for (const slice of Array.isArray(slices) ? slices : [slices]) changed.add(slice)
        }
        const truncated = result.slice(0, MAX_TOOL_MSG_CHARS)
        console.log(`[chat:tool] ${name} returned ${result.length} chars (sent ${truncated.length}): ${truncated.slice(0, 200).replace(/\s+/g, ' ')}\u2026`)
        messages.push({ role: 'tool', content: truncated, tool_name: name })
      }
    }

    // Unreachable, but keeps TypeScript happy.
    return res.status(500).json({ error: 'tool loop exited unexpectedly' })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error('[chat] failed:', msg)
    return res.status(502).json({ error: 'chat upstream failed', detail: msg })
  }
})

export default router
