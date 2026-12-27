// GET /api/ai-models — which language model does which job, its backup, and
// what last actually answered. See ai-usage.ts for why it exists.

import { Router } from 'express'
import { boxNameFor } from '../ai-box'
import { ollamaUrlFor } from '../ai-devices'
import { lastUse, placeOf, type AiPurpose, type AiUse } from '../ai-usage'
import { claudeModels } from '../claude-jobs'
import { guideModels } from '../guide-generator'
import { animateModel, editModel, ollamaVisionModel, plannerModel, prompterModel, readPrompter, visionModel } from '../image-prompt'
import { catalog, sameModel } from '../model-choices'
import { llamaFor, llamaModel, llamaUrl, type LlmJob } from '../llm-backend'
import { chatModels, summaryModel } from './chat'

export interface AiModelRow {
  id:          AiPurpose
  label:       string
  /** What the job is, in a sentence. */
  what:        string
  model:       string
  where:       string
  /** The model used when the main one fails; '' when there is none. */
  backup:      string
  backupWhere: string
  /** What happens when nothing answers, or why this model was chosen. */
  note:        string
  last:        AiUse | null
}

const place = (url: string) => placeOf(url, boxNameFor)

/** Main model and backup for a job that may go to llama-server first. */
function llmRow(job: LlmJob, main: string, ollamaModel: string, ollamaUrl: string): Pick<AiModelRow, 'model' | 'where' | 'backup' | 'backupWhere'> {
  const viaLlama = llamaFor(job) && main === llamaModel()
  return viaLlama
    ? { model: main, where: `${place(llamaUrl())} (llama-server)`, backup: ollamaModel, backupWhere: `${place(ollamaUrl)} (Ollama)` }
    : { model: main, where: `${place(ollamaUrl)} (Ollama)`, backup: '', backupWhere: '' }
}

export function aiModelRows(): AiModelRow[] {
  const chat = chatModels()
  const imageUrl = ollamaUrlFor('image')
  const guideUrl = ollamaUrlFor('guide')
  const chatUrl = ollamaUrlFor('chat')
  const guide = guideModels()
  const writeup = claudeModels()
  const improver = prompterModel()
  const qwen = llamaUrl() ? llamaModel() : ''
  const rows: Omit<AiModelRow, 'last'>[] = [
    {
      id: 'chat', label: 'Talking to you', what: 'The assistant you speak or type to, with its tools.',
      model: chat.model, where: `${place(chat.url)} (Ollama)`, backup: chat.backup, backupWhere: chat.backup ? `${place(chat.backupUrl)} (Ollama)` : '',
      note: chat.backup ? '' : 'No backup is set, so a failed answer is a spoken apology.',
    },
    {
      id: 'improver', label: 'Improving picture prompts', what: 'Rewrites what you typed in Draw for the picture model, when "Improve my prompt" is on.',
      model: improver, where: `${place(imageUrl)} (Ollama)`, backup: '', backupWhere: '',
      note: 'No backup: if it fails, your own words are drawn.' +
        (qwen && improver !== qwen ? ` It stays on ${improver} on purpose: ${qwen} only tied it in testing.` : ''),
    },
    {
      id: 'prepare', label: 'Writing the brief first', what: 'Puts your request in the brief format before the improver, when that is on under Drawing.',
      model: readPrompter().preModel || improver, where: `${place(imageUrl)} (Ollama)`, backup: '', backupWhere: '', note: '',
    },
    {
      id: 'vision', label: 'Reading pictures', what: 'Looks at a picture to write a redraw prompt, an animation\'s motion, or where a part is.',
      ...llmRow('vision', visionModel(), ollamaVisionModel(), imageUrl),
      note: 'If nothing answers, your own words are used.',
    },
    {
      id: 'planner', label: 'Planning edits', what: '"Plan it for me": splits a change into steps for the right tools.',
      ...llmRow('vision', plannerModel(), ollamaVisionModel(), imageUrl), note: '',
    },
    {
      id: 'animate', label: 'Writing an animation\'s motion', what: '"Improve my prompt" in the Animate sheet, shown the first frame.',
      ...llmRow('vision', animateModel(), ollamaVisionModel(), imageUrl), note: '',
    },
    {
      id: 'edit', label: 'Rewriting an edit that did nothing', what: 'Retries an editor instruction that left the picture unchanged.',
      ...llmRow('vision', editModel(), ollamaVisionModel(), imageUrl), note: '',
    },
    {
      id: 'guide', label: 'Writing game guides', what: 'Turns walkthrough research into chapters and steps.',
      ...llmRow('guide', guide.model, guide.backup || guide.model, guideUrl), note: '',
    },
    {
      id: 'writeup', label: 'Writing up requests for Claude', what: '"Write it up first" in the Claude corner.',
      ...llmRow('writeup', writeup.model, writeup.backup || writeup.model, chatUrl),
      note: 'If nothing answers, your words are sent as typed.',
    },
    {
      id: 'summary', label: 'Remembering conversations', what: 'Writes a one-line note at the end of a conversation.',
      model: summaryModel(), where: `${place(chatUrl)} (Ollama)`, backup: '', backupWhere: '', note: '',
    },
  ]
  return rows.map(r => ({ ...r, last: lastUse(r.id) ?? null }))
}

const router = Router()
// The models there are, on each server a job can reach, and which jobs use
// each one. Choosing a model for a job is done in Settings → Prompts; this is
// only the list. ?fresh=1 asks the servers again past the minute's cache.
router.get('/', async (req, res) => {
  res.set('Cache-Control', 'no-store')
  const rows = aiModelRows()
  const servers = await catalog(req.query['fresh'] === '1')
  const used = (name: string, where: string, backend: 'ollama' | 'llama') => {
    const at = backend === 'llama' ? where : `${where} (Ollama)`
    return rows
      .filter(r => (sameModel(r.model, name) && r.where === at) || (sameModel(r.backup, name) && r.backupWhere === at))
      .map(r => ({ id: r.id, label: r.label, as: sameModel(r.model, name) && r.where === at ? 'main' as const : 'backup' as const, last: r.last }))
  }
  res.json({
    servers: servers.map(s => ({ ...s, models: s.models.map(m => ({ ...m, usedBy: used(m.name, s.where, s.backend) })) })),
    // A job whose model is on no server it can reach: worth saying out loud.
    missing: rows.filter(r => r.model && !servers.some(s => s.ok && s.models.some(m => sameModel(m.name, r.model))))
      .map(r => ({ id: r.id, label: r.label, model: r.model })),
    rows,
    now: Date.now(),
  })
})
export default router
