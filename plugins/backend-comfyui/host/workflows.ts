/**
 * Workflows in ComfyUI's API format (a map of node id to `{ class_type, inputs }`, an input taking another node's
 * output as `[node id, output index]`): the built-in one a checkpoint runs with, and filling in one the user imported.
 */
import type { Capability, GenerateRequest } from '@picreation/plugin-api'

export type Graph = Record<string, { class_type: string; inputs: Record<string, unknown> }>
type Link = [string, number]

/** The input pictures as uploaded to the server, by the names LoadImage takes. */
export interface Uploaded {
  image?: string
  mask?: string
}

/** What a request asks of a workflow besides its pictures. The seed is null only in a description: the run picks it. */
export type Asked = Pick<GenerateRequest, 'prompt' | 'negative' | 'steps' | 'cfg' | 'width' | 'height' | 'init'> & { seed: number | null }

/** Whether `json` is a workflow in API format; the format ComfyUI saves its editor's graph in has `nodes` and `links`. */
export function isGraph(json: unknown): json is Graph {
  if (typeof json !== 'object' || json === null || Array.isArray(json)) return false
  const nodes = Object.values(json)
  return (
    nodes.length > 0 &&
    nodes.every((n) => typeof n === 'object' && n !== null && typeof n.class_type === 'string' && typeof n.inputs === 'object')
  )
}

/**
 * The workflow a request on checkpoint `r.model` runs: text to image, redrawing `uploaded.image` (scaled to the size
 * asked) or, with a mask, redrawing only inside it. A sampler or scheduler the server does not offer is left to
 * ComfyUI's usual one, since the app may have picked it for another backend.
 */
export function builtIn(
  r: Asked & Pick<GenerateRequest, 'model' | 'loras' | 'vae' | 'sampler' | 'scheduler'>,
  uploaded: Uploaded,
  offers: { samplers: string[]; schedulers: string[] },
): Graph {
  const graph: Graph = {}
  const add = (class_type: string, inputs: Record<string, unknown>): string => {
    const id = String(Object.keys(graph).length + 1)
    graph[id] = { class_type, inputs }
    return id
  }
  const checkpoint = add('CheckpointLoaderSimple', { ckpt_name: r.model })
  let model: Link = [checkpoint, 0]
  let clip: Link = [checkpoint, 1]
  const vae: Link = r.vae ? [add('VAELoader', { vae_name: r.vae }), 0] : [checkpoint, 2]
  for (const lora of r.loras) {
    const id = add('LoraLoader', { model, clip, lora_name: lora.id, strength_model: lora.strength, strength_clip: lora.strength })
    model = [id, 0]
    clip = [id, 1]
  }
  const positive = add('CLIPTextEncode', { text: r.prompt, clip })
  const negative = add('CLIPTextEncode', { text: r.negative, clip })
  let latent: Link
  if (uploaded.image) {
    let pixels: Link = [add('LoadImage', { image: uploaded.image }), 0]
    // An inpaint comes at the picture's own size; a redraw is made at the size asked, whatever its input's.
    if (!uploaded.mask)
      pixels = [add('ImageScale', { image: pixels, upscale_method: 'lanczos', width: r.width, height: r.height, crop: 'center' }), 0]
    latent = [add('VAEEncode', { pixels, vae }), 0]
    if (uploaded.mask) {
      const mask = add('LoadImageMask', { image: uploaded.mask, channel: 'red' })
      latent = [add('SetLatentNoiseMask', { samples: latent, mask: [mask, 0] }), 0]
    }
  } else latent = [add('EmptyLatentImage', { width: r.width, height: r.height, batch_size: 1 }), 0]
  const sampled = add('KSampler', {
    model,
    positive: [positive, 0],
    negative: [negative, 0],
    latent_image: latent,
    seed: r.seed,
    steps: r.steps,
    cfg: r.cfg,
    sampler_name: offers.samplers.includes(r.sampler) ? r.sampler : 'euler',
    scheduler: offers.schedulers.includes(r.scheduler) ? r.scheduler : 'normal',
    denoise: r.init && uploaded.image ? r.init.strength : 1,
  })
  const decoded = add('VAEDecode', { samples: [sampled, 0], vae })
  // A preview is kept in ComfyUI's temp folder, not added to the user's outputs: the app keeps its own copy.
  add('PreviewImage', { images: [decoded, 0] })
  return graph
}

const isLink = (value: unknown): value is Link => Array.isArray(value) && typeof value[0] === 'string'
const byId = (graph: Graph) => Object.keys(graph).sort((a, b) => Number(a) - Number(b) || a.localeCompare(b))
/** Samplers: the nodes that take a positive and a negative conditioning, such as KSampler and KSamplerAdvanced. */
const samplers = (graph: Graph) => Object.values(graph).filter((n) => isLink(n.inputs['positive']) && isLink(n.inputs['negative']))
const sizes = (graph: Graph) =>
  Object.values(graph).filter((n) => ['width', 'height', 'batch_size'].every((key) => typeof n.inputs[key] === 'number'))
const first = (graph: Graph, type: string) => byId(graph).find((id) => graph[id]!.class_type === type)

/** What an imported workflow can do: redraw when it loads a picture, inpaint when it also loads a mask. */
export function capabilitiesOf(graph: Graph): Capability[] {
  if (!first(graph, 'LoadImage')) return ['text-to-image']
  return first(graph, 'LoadImageMask') ? ['image-to-image', 'inpaint'] : ['image-to-image']
}

/**
 * An imported workflow filled in from a request (the README has these rules): each sampler's positive and negative
 * text node gets the description and what must not appear, the sampler its seed, steps and CFG, and with an input
 * picture its denoise; every empty latent the size, one at a time; the first LoadImage the input picture and the first
 * LoadImageMask its mask. Everything else, the model and the sampler's name included, stays as the workflow has it.
 */
export function fill(workflow: Graph, r: Asked, uploaded: Uploaded): Graph {
  const graph = structuredClone(workflow)
  const text = (link: unknown, value: string) => {
    const node = isLink(link) ? graph[link[0]] : undefined
    if (node && typeof node.inputs['text'] === 'string') node.inputs['text'] = value
  }
  for (const sampler of samplers(graph)) {
    const inputs = sampler.inputs
    text(inputs['positive'], r.prompt)
    text(inputs['negative'], r.negative)
    for (const key of ['seed', 'noise_seed']) if (typeof inputs[key] === 'number') inputs[key] = r.seed
    if (typeof inputs['steps'] === 'number') inputs['steps'] = r.steps
    if (typeof inputs['cfg'] === 'number') inputs['cfg'] = r.cfg
    if (r.init && uploaded.image && typeof inputs['denoise'] === 'number') inputs['denoise'] = r.init.strength
  }
  for (const node of sizes(graph)) Object.assign(node.inputs, { width: r.width, height: r.height, batch_size: 1 })
  const image = first(graph, 'LoadImage')
  if (image && uploaded.image) graph[image]!.inputs['image'] = uploaded.image
  const mask = first(graph, 'LoadImageMask')
  if (mask && uploaded.mask) graph[mask]!.inputs['image'] = uploaded.mask
  return graph
}
