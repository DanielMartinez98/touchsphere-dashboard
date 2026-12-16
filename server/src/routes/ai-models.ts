// GET /api/ai-models — which language model does which job, its backup, and
// what last actually answered. See ai-usage.ts for why it exists.

import { Router } from 'express'
import { boxNameFor } from '../ai-box'
import { ollamaUrlFor } from '../ai-devices'
import { lastUse, placeOf, type AiPurpose, type AiUse } from '../ai-usage'
import { claudeModels } from '../claude-jobs'
import { guideModels } from '../guide-generator'
import { editModel, ollamaVisionModel, prompterModel, visionModel } from '../image-prompt'
import { llamaFor, llamaModel, llamaUrl, type LlmJob } from '../llm-backend'
import { chatModels } from './chat'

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
      note: 'No backup: if it fails, your own words are drawn. Chosen in Settings → Drawing.' +
        (qwen && improver !== qwen ? ` It stays on ${improver} on purpose: ${qwen} only tied it in testing.` : ''),
    },
    {
      id: 'vision', label: 'Reading pictures', what: 'Looks at a picture to write a redraw prompt, an animation\'s motion, or where a part is.',
      ...llmRow('vision', visionModel(), ollamaVisionModel(), imageUrl),
      note: 'If nothing answers, your own words are used.',
    },
    {
      id: 'planner', label: 'Planning edits', what: '"Plan it for me": splits a change into steps for the right tools.',
      ...llmRow('vision', visionModel(), ollamaVisionModel(), imageUrl), note: '',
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
      model: chat.model, where: `${place(chatUrl)} (Ollama)`, backup: '', backupWhere: '', note: '',
    },
  ]
  return rows.map(r => ({ ...r, last: lastUse(r.id) ?? null }))
}

const router = Router()
router.get('/', (_req, res) => {
  res.set('Cache-Control', 'no-store')
  res.json({ rows: aiModelRows(), now: Date.now() })
})
export default router
