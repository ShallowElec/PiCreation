import type { Capability, GenerateRequest, ModelChoice, ModelSetting } from '@picreation/plugin-api'
import { imageFile } from './media.ts'

type Card = Record<string, unknown> & { id: string }

// TI2I and TI2V accept an image but do not require one. Send the advertised enum, not an inferred alias.
function tasks(card: Card) {
  const advertised = card['supported_task_types'] ?? [card['task_type']]
  const supported = new Set<string>()
  if (Array.isArray(advertised)) {
    for (const name of advertised) if (typeof name === 'string') supported.add(name.trim().toUpperCase())
  }
  const pick = (single: string, mixed: string) => (supported.has(single) ? single : supported.has(mixed) ? mixed : undefined)
  return { draw: pick('T2I', 'TI2I'), edit: pick('I2I', 'TI2I'), video: pick('T2V', 'TI2V'), animate: pick('I2V', 'TI2V') }
}

export function model(card: Card): ModelChoice | undefined {
  const { draw, edit, video, animate } = tasks(card)
  const capabilities: Capability[] = []
  if (draw) capabilities.push('text-to-image')
  if (edit) capabilities.push('image-to-image', 'references', 'instruct-edit')
  if (video) capabilities.push('text-to-video')
  if (animate) capabilities.push('image-to-video')
  if (!capabilities.length) return undefined
  const takes: ModelSetting[] = ['prompt', 'negative', 'seed', 'steps', 'cfg', 'size']
  if (video || animate) takes.push('duration')
  return {
    id: card.id,
    name: card.id,
    tiers: [],
    capabilities,
    takes,
    // The edits endpoint accepts lists, but the model card does not say which pipelines can use several images.
    ...(edit ? { imageInputs: { mode: 'source', maxImages: 1, strength: false } } : {}),
  }
}

export async function body(card: Card, r: GenerateRequest, seed: number): Promise<Record<string, unknown> | FormData> {
  const task = tasks(card)
  const video = r.kind === 'video'
  const path = video ? r.firstFrame : (r.init?.path ?? r.references?.[0])
  const fields = {
    model: card.id,
    task_type: video ? (path ? task.animate : task.video) : path ? task.edit : task.draw,
    prompt: r.prompt,
    negative_prompt: r.negative,
    size: `${r.width}x${r.height}`,
    num_inference_steps: r.steps,
    guidance_scale: r.cfg,
    seed,
    ...(video ? { seconds: r.duration, fps: r.fps } : { response_format: 'b64_json', output_format: 'png' }),
  }
  if (!path) return fields
  const form = new FormData()
  for (const [key, value] of Object.entries(fields)) if (value !== undefined) form.set(key, String(value))
  form.set(video ? 'input_reference' : 'image', await imageFile(path))
  return form
}
