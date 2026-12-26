// /api/prompts — every system prompt this app sends, as it stands right now,
// and the one place each of them is edited.
//
// Five different jobs get five different sets of instructions before anything
// is asked of them: the assistant that holds the conversation, the improver
// that rewrites a typed image prompt, the vision model that looks at a picture
// before a redraw, the rewriter for an edit that did nothing, and the planner
// that splits an edit into steps. Each is listed with its editable template,
// the built-in it resets to, and the text it expands to right now — composed
// by the same function the real request uses, so the preview cannot drift from
// what is sent.
//
// The assistant's and the planner's used to be read-only because both carry a
// structural half (the registered tools; the installed tools, the styles and
// the JSON answer contract). That half is now a set of placeholders filled in
// live (prompt-overrides.ts), so the wording is the user's and the structure is
// still the server's.

import { Router, type Request, type Response } from 'express'
import { assistantSystemPrompt, DEFAULT_ASSISTANT_TEMPLATE } from './chat'
import { plannerSystemPrompt, plannerDefaultTemplate } from '../image-plan'
import { animatorStyleId, imagesEnabled, selectedModel, styleImproverGuide, styleLabel, stylePromptLength, stylePromptGuide } from '../image'
import {
  buildSystemPrompt, improverSystemPrompt, readPrompter, writePrompter, prompterModel, visionModel, visionUserMessage,
  editModel, editUserMessage, animateUserMessage, resolvePromptOption, ORIGINAL_OPTION,
  DEFAULT_TEMPLATE, DEFAULT_VISION_TEMPLATE, DEFAULT_EDIT_TEMPLATE, DEFAULT_ANIMATE_TEMPLATE,
  DEFAULT_PRE_TEMPLATE, preUserMessage,
} from '../image-prompt'
import { readOverrides, writeOverride } from '../prompt-overrides'
import { ASSISTANT_PROFILES, getSelectedProfile } from '../config/assistant'
import { broadcast } from './system'
import { catalog, chosenModel, isStoredTask, optionsFor, writeChoice, type CatalogServer, type ModelTask, TASKS } from '../model-choices'
import { lastUse } from '../ai-usage'
import { llamaFor, llamaModel, modelFor } from '../llm-backend'
import { chatModel, summaryModel } from './chat'
import { guideModels } from '../guide-generator'
import { animateModel, plannerModel } from '../image-prompt'
import { claudeModel, claudeSystemPrompt, claudeTemplate, DEFAULT_CLAUDE_TEMPLATE, downloadTemplate, DEFAULT_DOWNLOAD_TEMPLATE } from '../claude-jobs'

const router = Router()

const STYLE_PLACEHOLDERS = [
  { name: 'style',    means: 'the selected drawing style’s name' },
  { name: 'guidance', means: 'that model’s own published advice on how to prompt it' },
]


// ── The model picker every job's card carries ──────────────────────────────────
//
// One shape for every job, so the screen draws one control: the model in use,
// what was picked by hand ('' = the default), the default and where it comes
// from, and the models that job can actually be given — the ones installed on
// its own server, plus llama-server's for the jobs that go there first.

const env = (k: string) => (process.env[k] ?? '').trim()
const OLLAMA_DEFAULT = () => env('OLLAMA_MODEL') || 'gemma3'

interface ModelDefault { model: string; from: string }

function defaultFor(task: ModelTask): ModelDefault {
  const viaLlama = (job: 'vision' | 'guide' | 'writeup', fallback: ModelDefault): ModelDefault =>
    llamaFor(job) ? { model: llamaModel(), from: 'LLAMA_MODEL (llama-server)' } : fallback
  switch (task) {
    case 'chat':     return { model: OLLAMA_DEFAULT(), from: 'OLLAMA_MODEL' }
    case 'summary':  return { model: chatModel(), from: 'the assistant\'s model' }
    case 'writeup':  return viaLlama('writeup', { model: OLLAMA_DEFAULT(), from: 'OLLAMA_MODEL' })
    case 'guide':    return viaLlama('guide', { model: env('OLLAMA_GUIDE_MODEL') || OLLAMA_DEFAULT(), from: env('OLLAMA_GUIDE_MODEL') ? 'OLLAMA_GUIDE_MODEL' : 'OLLAMA_MODEL' })
    case 'improver': return { model: env('OLLAMA_IMAGE_MODEL') || OLLAMA_DEFAULT(), from: env('OLLAMA_IMAGE_MODEL') ? 'OLLAMA_IMAGE_MODEL' : 'OLLAMA_MODEL' }
    case 'prepare':  return { model: prompterModel(), from: 'the improver\'s model' }
    case 'vision':   return viaLlama('vision', {
      model: env('OLLAMA_VISION_MODEL') || prompterModel(), from: env('OLLAMA_VISION_MODEL') ? 'OLLAMA_VISION_MODEL' : 'the improver\'s model',
    })
    case 'edit':
    case 'animate':
    case 'planner':  return { model: visionModel(), from: 'the picture reader\'s model' }
  }
}

/** What was picked by hand for a job, '' when it follows its default. */
function settingFor(task: ModelTask): string {
  const p = readPrompter()
  if (task === 'improver') return p.model
  if (task === 'prepare')  return p.preModel
  if (task === 'edit')     return p.editModel
  return chosenModel(task)
}

/** The model a job uses right now. */
function effectiveFor(task: ModelTask): string {
  switch (task) {
    case 'chat':     return chatModel()
    case 'summary':  return summaryModel()
    case 'writeup':  return claudeModel()
    case 'guide':    return guideModels().model
    case 'improver': return prompterModel()
    case 'prepare':  return readPrompter().preModel || prompterModel()
    case 'vision':   return visionModel()
    case 'edit':     return editModel()
    case 'animate':  return animateModel()
    case 'planner':  return plannerModel()
  }
}

export async function modelChoice(task: ModelTask, servers: CatalogServer[]) {
  const d = defaultFor(task)
  const { options, error } = await optionsFor(task, servers)
  const model = effectiveFor(task)
  const backup = task === 'chat'
    ? (env('OLLAMA_FALLBACK_URL') && (env('OLLAMA_FALLBACK_MODEL') || OLLAMA_DEFAULT())) || ''
    : TASKS[task].llama && llamaFor(TASKS[task].llama!) && model === llamaModel() ? 'its Ollama model' : ''
  return {
    task,
    model,
    setting: settingFor(task),
    defaultModel: d.model,
    defaultFrom: d.from,
    vision: !!TASKS[task].vision,
    backup,
    options,
    ...(error ? { optionsError: error } : {}),
    last: lastUse(task) ?? null,
  }
}

/** The prompt card id for each job, and the job behind each card. */
const TASK_OF: Record<string, ModelTask> = {
  assistant: 'chat', claude: 'writeup', summary: 'summary', guide: 'guide',
  prepare: 'prepare', improver: 'improver', vision: 'vision', edit: 'edit', animate: 'animate', planner: 'planner',
}

export function saveModel(task: ModelTask, model: string): void {
  if (task === 'improver') writePrompter({ model })
  else if (task === 'prepare') writePrompter({ preModel: model })
  else if (task === 'edit') writePrompter({ editModel: model })
  else if (isStoredTask(task)) writeChoice(task, model)
  broadcast('image-prompter', {})
}

async function view(fresh = false) {
  const style = selectedModel()
  const facts = { label: styleLabel(style), guidance: stylePromptGuide(style), bestPractices: styleImproverGuide(style), length: stylePromptLength(style) }
  const prompter = readPrompter()
  const overrides = readOverrides()
  // The improver's instructions are whichever option the Draw panel has chosen.
  const improver = resolvePromptOption()
  const selected = getSelectedProfile()

  const images = imagesEnabled()
  const servers = await catalog(fresh)
  const pick = (task: ModelTask) => modelChoice(task, servers)
  const [planner, plannerDefault] = images
    ? await Promise.all([
        plannerSystemPrompt().catch(err => `(could not be composed: ${err instanceof Error ? err.message : String(err)})`),
        plannerDefaultTemplate().catch(() => ''),
      ])
    : ['', '']

  return {
    prompts: [
      {
        id: 'assistant',
        group: 'conversation',
        label: 'The assistant',
        what: 'Sent before every spoken or typed conversation: its personality, then how it should ' +
              'answer and which tools it has. Your memories and the desk sensor are added after.',
        modelChoice: await pick('chat'),
        template: overrides.assistant ?? DEFAULT_ASSISTANT_TEMPLATE,
        defaultTemplate: DEFAULT_ASSISTANT_TEMPLATE,
        overridden: overrides.assistant !== null,
        placeholders: [
          { name: 'web',     means: 'web search, when a search provider is set up' },
          { name: 'screen',  means: 'opening pages and videos on screen' },
          { name: 'drawing', means: 'the drawing tools, when an image server is set up' },
          { name: 'plex',    means: 'Plex, when the media stack is set up' },
        ],
        personas: (Object.values(ASSISTANT_PROFILES)).map(p => ({
          id: p.id,
          name: p.name,
          text: overrides.personas[p.id] ?? p.persona,
          defaultText: p.persona,
          overridden: overrides.personas[p.id] !== undefined,
          selected: p.id === selected.id,
        })),
        text: assistantSystemPrompt(),
      },
      {
        id: 'claude',
        group: 'conversation',
        label: 'Writing a prompt for Claude',
        what: 'Ask Claude (the Claude corner, or asking the assistant to send Claude something): turns ' +
              'what you typed or said into the prompt Claude Code is sent on your computer.',
        modelChoice: await pick('writeup'),
        template: claudeTemplate(),
        defaultTemplate: DEFAULT_CLAUDE_TEMPLATE,
        overridden: overrides.claude !== null,
        placeholders: [{ name: 'project', means: 'a line naming the project, when one is picked' }],
        text: claudeSystemPrompt('<project>'),
        followedBy: '<what you typed or said>',
      },
      {
        id: 'claudeDownload',
        group: 'conversation',
        label: 'Have Claude look at a download',
        what: 'The button on a stuck download in Plex → Downloads: this is sent to Claude Code as it is, ' +
              'with the download filled in.',
        model: 'Claude Code',
        template: downloadTemplate(),
        defaultTemplate: DEFAULT_DOWNLOAD_TEMPLATE,
        overridden: overrides.claudeDownload !== null,
        placeholders: [
          { name: 'download', means: 'the download: its name, state, what Sonarr or Radarr says, the diagnosis' },
          { name: 'dashboard', means: 'this dashboard’s address' },
          { name: 'hash', means: 'the download’s hash' },
        ],
        text: downloadTemplate(),
      },
      {
        id: 'summary',
        group: 'conversation',
        label: 'Remembering conversations',
        what: 'At the end of a conversation, writes the one-line note the assistant keeps for the next 24 hours.',
        modelChoice: await pick('summary'),
        modelOnly: true,
        template: '', defaultTemplate: '', overridden: false, placeholders: [], text: '',
      },
      {
        id: 'guide',
        group: 'other',
        label: 'Writing game guides',
        what: 'Turns walkthrough research into a guide\'s chapters, steps and notes, in the background.',
        modelChoice: await pick('guide'),
        modelOnly: true,
        template: '', defaultTemplate: '', overridden: false, placeholders: [], text: '',
      },
      {
          id: 'prepare',
          group: 'pictures',
          label: 'Brief before the improver',
          what: 'Runs first, when "Put my request in the brief format first" is on under Drawing: turns ' +
                'what you typed into the brief format the model tests use (style, characters with their ' +
                'series, look, outfit, action, place, light, shot). "Improve my prompt" then rewrites that ' +
                'brief for the model.',
          modelChoice: await pick('prepare'),
          template: prompter.preTemplate,
          defaultTemplate: DEFAULT_PRE_TEMPLATE,
          overridden: prompter.preTemplate !== DEFAULT_PRE_TEMPLATE,
          placeholders: [],
          text: prompter.preTemplate,
          followedBy: preUserMessage('<what you typed>'),
        },
      {
          id: 'improver',
          group: 'pictures',
          label: 'Improve my prompt',
          what: 'Rewrites what you type in the Draw panel into a prompt for the picture model about ' +
                'to draw it, on a brand new conversation every time.',
          modelChoice: await pick('improver'),
          template: prompter.template,
          defaultTemplate: DEFAULT_TEMPLATE,
          overridden: prompter.template !== DEFAULT_TEMPLATE,
          placeholders: STYLE_PLACEHOLDERS,
          previewName: improver.id === ORIGINAL_OPTION ? '' : improver.name,
          text: improverSystemPrompt(improver.template, facts),
        },
        {
          id: 'vision',
          group: 'pictures',
          label: 'Looking at the picture',
          what: 'Before a redraw, shown the original with what you asked to change, and writes the ' +
                'description of the whole result. Runs when Improve is on, and always for a picture ' +
                'you uploaded.',
          modelChoice: await pick('vision'),
          template: prompter.visionTemplate,
          defaultTemplate: DEFAULT_VISION_TEMPLATE,
          overridden: prompter.visionTemplate !== DEFAULT_VISION_TEMPLATE,
          placeholders: STYLE_PLACEHOLDERS,
          text: buildSystemPrompt(prompter.visionTemplate, facts),
          followedBy: visionUserMessage('<what you typed>'),
        },
        {
          id: 'edit',
          group: 'pictures',
          label: 'Rewriting an edit that did nothing',
          what: 'When an instruction edit comes back almost unchanged, this is shown the picture and ' +
                'says the same change the way the editor can act on it. Only runs with the retry ' +
                'floor set under Drawing.',
          modelChoice: await pick('edit'),
          template: prompter.editTemplate,
          defaultTemplate: DEFAULT_EDIT_TEMPLATE,
          overridden: prompter.editTemplate !== DEFAULT_EDIT_TEMPLATE,
          placeholders: STYLE_PLACEHOLDERS,
          text: buildSystemPrompt(prompter.editTemplate, facts),
          followedBy: editUserMessage('<what you typed>'),
        },
        {
          id: 'animate',
          group: 'pictures',
          label: 'Improve an animation',
          what: 'Shown the picture you are animating with the motion you typed, and rewrites the ' +
                'motion the way the animator follows best. Runs when "Improve my prompt" is on in ' +
                'the Animate sheet.',
          modelChoice: await pick('animate'),
          template: prompter.animateTemplate,
          defaultTemplate: DEFAULT_ANIMATE_TEMPLATE,
          overridden: prompter.animateTemplate !== DEFAULT_ANIMATE_TEMPLATE,
          placeholders: STYLE_PLACEHOLDERS,
          text: buildSystemPrompt(prompter.animateTemplate, {
            label: styleLabel(animatorStyleId()), guidance: stylePromptGuide(animatorStyleId()),
          }),
          followedBy: animateUserMessage('<what you typed>'),
        },
        ...(planner ? [{
          id: 'planner',
          group: 'pictures',
          label: 'Planning an edit',
          what: 'Shown a picture and a request, and splits it into steps, choosing a tool and a ' +
                'style for each ("Plan it for me" in the Draw panel, and the assistant\'s edits).',
          modelChoice: await pick('planner'),
          template: overrides.planner ?? plannerDefault,
          defaultTemplate: plannerDefault,
          overridden: overrides.planner !== null,
          placeholders: [
            { name: 'tools',  means: 'the edit tools installed on the image server' },
            { name: 'styles', means: 'the drawing styles it may pick from' },
            { name: 'answer', means: 'the JSON format its answer is read in' },
          ],
          note: 'The built-in wording follows what is installed. An edited copy keeps your wording ' +
                'if that changes; the three placeholders stay live either way.',
          text: planner,
        }] : []),
    ],
    style: { id: style, label: styleLabel(style) },
  }
}

router.get('/', async (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store')
  // ?fresh=1 asks each server again for what it has, past the minute's cache.
  res.json(await view(req.query['fresh'] === '1'))
})

// POST /api/prompts/:id { text?: string|null, profile?: string, model?: string }
// text null or '' resets to the built-in. `profile` edits that assistant's
// personality instead of the shared instructions.
router.post('/:id', async (req: Request, res: Response) => {
  const id = String(req.params['id'])
  const body = (req.body ?? {}) as { text?: unknown; profile?: unknown; model?: unknown }
  const text = typeof body.text === 'string' ? body.text : body.text === null ? null : undefined
  const model = typeof body.model === 'string' ? body.model : undefined
  try {
    // The model, the same way for every job.
    const task = TASK_OF[id]
    if (model !== undefined) {
      if (!task) { res.status(400).json({ error: 'this one has no model to choose' }); return }
      saveModel(task, model)
    }
    if (text === undefined && model !== undefined) {
      // only the model changed
    } else if (id === 'assistant' && text !== undefined) {
      if (typeof body.profile === 'string') writeOverride('persona', text, body.profile)
      else writeOverride('assistant', text)
    } else if (id === 'planner' && text !== undefined) {
      writeOverride('planner', text)
    } else if ((id === 'claude' || id === 'claudeDownload') && text !== undefined) {
      writeOverride(id, text)
    } else if (id === 'prepare') {
      const patch: Record<string, string> = {}
      if (text !== undefined) patch['preTemplate'] = text ?? ''
      writePrompter(patch)
      broadcast('image-prompter', {})
    } else if (id === 'improver' || id === 'vision' || id === 'edit' || id === 'animate') {
      const field = id === 'improver' ? 'template' : id === 'vision' ? 'visionTemplate'
        : id === 'animate' ? 'animateTemplate' : 'editTemplate'
      const patch: Record<string, string> = {}
      // '' is "reset" in the prompter store too.
      if (text !== undefined) patch[field] = text ?? ''
      writePrompter(patch)
      broadcast('image-prompter', {})
    } else {
      res.status(400).json({ error: 'nothing to change' })
      return
    }
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) })
    return
  }
  res.json(await view())
})

export default router
