/**
 * The stand-in's model with fields of its own, and the workflow files its importer `fake-workflow` reads, as an engine
 * whose user marks a workflow's inputs and saves it would have them: `{ "kind": "fake-workflow", "prompt": "…",
 * "fields": { "<field id>": value } }`, which comes in as settings on that model with those values.
 */
import { readFile } from 'node:fs/promises'
import type { ImportedRecipe, JobState, ModelChoice } from '@picreation/plugin-api'

export const FLOW = 'fake-flow'

/** A model with one field of each type a model's field can be, which the pretend engine's page opens (`edit`). */
export const FLOW_MODEL: ModelChoice = {
  id: FLOW,
  name: '演示工作流',
  tiers: ['standard'],
  capabilities: ['text-to-image'],
  opensInEngine: true,
  fields: [
    {
      id: 'style',
      title: '风格',
      group: '画面',
      field: {
        type: 'choice',
        title: '风格',
        options: [
          { value: 'ink', title: '水墨' },
          { value: 'oil', title: '油画' },
        ],
        default: 'ink',
      },
    },
    { id: 'caption', title: '题字', group: '画面', field: { type: 'text', title: '题字', default: '' } },
    { id: 'duration', title: '时长', field: { type: 'number', title: '时长', min: 1, max: 10, step: 1, integer: true, default: 4 } },
    { id: 'grain', title: '颗粒', field: { type: 'boolean', title: '颗粒', default: false } },
  ],
}

const isRecord = (value: unknown): value is Record<string, JobState> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** The settings the workflow file `file` holds; null for a file that is no such workflow. */
export async function readWorkflow(file: string): Promise<ImportedRecipe | null> {
  const text = await readFile(file, 'utf8')
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    // Text that is not JSON is no workflow, as a picture without one carries no recipe.
    return null
  }
  if (!isRecord(json) || json['kind'] !== 'fake-workflow') return null
  const { prompt, fields } = json
  return {
    settings: {
      prompt: typeof prompt === 'string' ? prompt : '',
      model: { backend: 'fake', id: FLOW },
      plugins: isRecord(fields) ? fields : {},
    },
    refs: [],
  }
}
