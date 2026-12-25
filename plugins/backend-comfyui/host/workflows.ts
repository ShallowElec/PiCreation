/**
 * Workflows in ComfyUI's API format (a map of node id to `{ class_type, inputs }`, an input taking another node's
 * output as `[node id, output index]`): the built-in one a checkpoint runs with, and filling in one the user imported;
 * and the node classes a workflow in that format or in the editor's needs.
 */
import type { Capability, GenerateRequest, JobState, ModelChoice, ModelSetting } from '@picreation/plugin-api'
import { VIRTUAL } from './editor.ts'
import type { Marks } from './marks.ts'

export type Graph = Record<string, { class_type: string; inputs: Record<string, unknown> }>
type Link = [string, number]

/** The input pictures as uploaded to the server, by the names LoadImage takes: a video's are its first and last frames. */
export interface Uploaded {
  image?: string
  mask?: string
  first?: string
  last?: string
  references?: string[]
}

/**
 * What a request asks of a workflow besides its pictures, with the values of the model's own fields by id. The seed is
 * null only in a description: the run picks it.
 */
export type Asked = Pick<GenerateRequest, 'prompt' | 'negative' | 'steps' | 'cfg' | 'width' | 'height' | 'init' | 'duration' | 'fps'> & {
  seed: number | null
  values?: Record<string, JobState>
}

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
 * A node class a workflow uses, and the Comfy Registry pack and version that made it, which ComfyUI's editor records
 * on each node it saves (`properties.cnr_id` and `ver`).
 */
export interface Use {
  type: string
  pack?: { id: string; version: string }
}

/** The editor's modes of a node that the server never runs: muted (2) and bypassed (4). */
const NOT_RUN = new Set([2, 4])
/** The Registry id the editor gives ComfyUI's own nodes, which come with ComfyUI and no pack. */
const CORE = 'comfy-core'

interface EditorNode {
  type?: unknown
  mode?: unknown
  properties?: { cnr_id?: unknown; ver?: unknown }
}

/**
 * The node classes `json` uses, each once: a workflow in API format, or as ComfyUI's editor saves it, whose subgraphs'
 * nodes count and whose subgraph nodes themselves do not, as they are no class of the server's. Null for anything else.
 */
export function usesOf(json: unknown): Use[] | null {
  const found = new Map<string, Use>()
  if (isGraph(json)) for (const node of Object.values(json)) found.set(node.class_type, { type: node.class_type })
  else {
    const editor = json as { nodes?: unknown; definitions?: { subgraphs?: { id?: unknown; nodes?: unknown }[] } } | null
    if (typeof editor !== 'object' || editor === null || !Array.isArray(editor.nodes)) return null
    const subgraphs = Array.isArray(editor.definitions?.subgraphs) ? editor.definitions.subgraphs : []
    const inner = new Set(subgraphs.map((s) => s.id))
    const nodes = [editor.nodes, ...subgraphs.map((s) => s.nodes)].flatMap((list) => (Array.isArray(list) ? (list as EditorNode[]) : []))
    for (const { type, mode, properties } of nodes) {
      if (typeof type !== 'string' || VIRTUAL.has(type) || inner.has(type) || NOT_RUN.has(mode as number)) continue
      const { cnr_id: id, ver: version } = properties ?? {}
      const pack = typeof id === 'string' && id !== CORE && typeof version === 'string' ? { id, version } : undefined
      if (!found.get(type)?.pack) found.set(type, { type, ...(pack ? { pack } : {}) })
    }
  }
  return [...found.values()]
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

export const isLink = (value: unknown): value is Link => Array.isArray(value) && typeof value[0] === 'string'
const byId = (graph: Graph) => Object.keys(graph).sort((a, b) => Number(a) - Number(b) || a.localeCompare(b))
/** Samplers: the nodes that take a positive and a negative conditioning, such as KSampler and KSamplerAdvanced. */
const samplers = (graph: Graph) => Object.values(graph).filter((n) => isLink(n.inputs['positive']) && isLink(n.inputs['negative']))
const sizes = (graph: Graph) =>
  Object.values(graph).filter((n) => ['width', 'height', 'batch_size'].every((key) => typeof n.inputs[key] === 'number'))
const first = (graph: Graph, type: string) => byId(graph).find((id) => graph[id]!.class_type === type)

/**
 * The nodes that save a video file the app plays (MP4 or WebM). VideoHelperSuite's also saves GIFs and WebPs, by its
 * `format`; ComfyUI's SaveAnimatedWEBP and SaveAnimatedPNG save animated pictures, which the app takes as pictures.
 */
const VIDEO_SAVERS = new Set(['SaveVideo', 'SaveWEBM', 'VHS_VideoCombine'])
const savesVideo = (graph: Graph) =>
  Object.values(graph).some(
    ({ class_type, inputs: { format } }) =>
      VIDEO_SAVERS.has(class_type) && !(class_type === 'VHS_VideoCombine' && typeof format === 'string' && !format.startsWith('video/')),
  )

/**
 * Why a workflow is offered as no model, if it is not: one whose only saver is a VideoHelperSuite GIF would run as a
 * picture model, sample a whole video on the GPU and then fail, as the app takes neither GIFs as pictures nor as videos.
 */
export function whyNotOffered(graph: Graph): string | undefined {
  const nodes = Object.values(graph)
  const gif = nodes.some(({ class_type, inputs }) => class_type === 'VHS_VideoCombine' && inputs['format'] === 'image/gif')
  if (!gif || savesVideo(graph) || nodes.some(({ class_type }) => class_type === 'SaveImage' || class_type === 'PreviewImage'))
    return undefined
  return '工作流只保存 GIF：应用只收 MP4 和 WebM 视频，请把 VHS_VideoCombine 的 format 改为 video/h264-mp4 或 video/webm'
}

/**
 * The inputs a video's first picture goes to, and its last: by name, or by class and name where a node names it otherwise
 * (WanImageToVideo and WanFirstLastFrameToVideo `start_image` and `end_image`, LTXVImgToVideo `image`).
 */
export const FIRST_FRAME = ['start_image', 'LTXVImgToVideo.image']
export const LAST_FRAME = ['end_image']

/** The LoadImage a picture input of `inputs` comes from, directly or through nodes such as ImageScale. */
function loaderOf(graph: Graph, inputs: string[]): string | undefined {
  for (const id of byId(graph)) {
    const { class_type, inputs: given } = graph[id]!
    for (const [name, link] of Object.entries(given)) {
      if (!isLink(link) || !(inputs.includes(name) || inputs.includes(`${class_type}.${name}`))) continue
      const seen = new Set<string>()
      for (const queue = [link[0]]; queue.length;) {
        const at = queue.shift()!
        if (seen.has(at) || !graph[at]) continue
        seen.add(at)
        if (graph[at].class_type === 'LoadImage') return at
        queue.push(...Object.values(graph[at].inputs).flatMap((v) => (isLink(v) ? [v[0]] : [])))
      }
    }
  }
  return undefined
}

/**
 * Why a video workflow cannot run without a frame the request leaves out, if it cannot: its LoadImage would keep the
 * file named when the workflow was exported, so the video would start or end on a picture nobody chose.
 */
export function frameLacking(graph: Graph, r: Pick<GenerateRequest, 'firstFrame' | 'lastFrame'>): string | undefined {
  if (!r.firstFrame && loaderOf(graph, FIRST_FRAME)) return '这个工作流需要一张首帧'
  if (!r.lastFrame && loaderOf(graph, LAST_FRAME)) return '这个工作流需要一张尾帧'
  return undefined
}

/**
 * The frame count nearest `frames` that a latent video node packing `stride` frames into each latent frame takes: a
 * multiple of the stride plus one, as these models' VAEs encode the first frame on its own.
 */
const snap = (frames: number, stride: number) => Math.max(1, Math.round((frames - 1) / stride) * stride + 1)
/** The latent nodes that count frames in steps of 8 (LTX-Video); the others, Wan's and HunyuanVideo's, count in 4s. */
const STRIDE: Record<string, number> = { EmptyLTXVLatentVideo: 8, LTXVImgToVideo: 8 }
const FRAME_COUNTS = ['length', 'num_frames', 'video_frames']
const FRAME_RATES = ['fps', 'frame_rate']

/**
 * What an imported workflow can do: a video from text when it saves one, from a first frame when a LoadImage feeds its
 * start image, ending on a last one when another feeds its end image; else redraw when it loads a picture, inpaint when
 * it also loads a mask. With marks, only the pictures marked count, and those taken as references add `references`; a
 * marked mask adds `inpaint` to a picture to redraw.
 */
export function capabilitiesOf(graph: Graph, marks?: Marks): Capability[] {
  if (marks) {
    const takes = (picture: Marks['pictures'][number]['picture']) => marks.pictures.some((p) => p.picture === picture)
    const references: Capability[] = takes('reference') ? ['references'] : []
    if (!savesVideo(graph)) {
      if (!takes('init')) return ['text-to-image', ...references]
      return [takes('mask') ? 'inpaint' : 'image-to-image', ...references]
    }
    if (!takes('first')) return ['text-to-video', ...references]
    return [...(takes('last') ? ['image-to-video', 'last-frame'] : ['image-to-video']), ...references]
  }
  if (savesVideo(graph)) {
    if (!loaderOf(graph, FIRST_FRAME)) return ['text-to-video']
    return loaderOf(graph, LAST_FRAME) ? ['image-to-video', 'last-frame'] : ['image-to-video']
  }
  if (!first(graph, 'LoadImage')) return ['text-to-image']
  return first(graph, 'LoadImageMask') ? ['image-to-image', 'inpaint'] : ['image-to-image']
}

/**
 * An imported workflow filled in from a request (the README has these rules): each sampler's positive and negative
 * text node gets the description and what must not appear, the sampler its seed, steps and CFG, and with an input
 * picture its denoise; every empty latent the size, one at a time; the first LoadImage the input picture and the first
 * LoadImageMask its mask; for a video, every frame count and frame rate the length and rate asked, and the LoadImage
 * nodes feeding its start and end images the first and last frames. Everything else, the model and the sampler's name
 * included, stays as the workflow has it.
 */
export function fill(workflow: Graph, r: Asked, uploaded: Uploaded, marks?: Marks): Graph {
  if (marks) return fillMarked(workflow, r, uploaded, marks)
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
  if (r.duration !== undefined && r.fps !== undefined)
    for (const { class_type, inputs } of Object.values(graph)) {
      for (const key of FRAME_COUNTS) if (Number.isInteger(inputs[key])) inputs[key] = snap(r.duration * r.fps, STRIDE[class_type] ?? 4)
      for (const key of FRAME_RATES) if (typeof inputs[key] === 'number') inputs[key] = r.fps
    }
  for (const [inputs, file] of [
    [FIRST_FRAME, uploaded.first],
    [LAST_FRAME, uploaded.last],
  ] as const) {
    const loader = file && loaderOf(graph, inputs)
    if (loader) graph[loader]!.inputs['image'] = file
  }
  return graph
}

/** The recipe settings a workflow may take, in the order the app lists them: all that `fill` writes. */
export const SETTINGS: readonly ModelSetting[] = ['prompt', 'negative', 'seed', 'steps', 'cfg', 'size', 'duration']

/**
 * The recipe settings a run of `graph` sets (`fill`): with marks, those its marked inputs are bound to; else those its
 * samplers, their text nodes, its empty latents and its frame counts hold as values. The rest, the sampler's name, the
 * scheduler, the VAE and the LoRAs included, stays as the workflow has it.
 */
export function takesOf(graph: Graph, marks?: Marks): ModelSetting[] {
  const taken = new Set<ModelSetting>()
  if (marks) for (const { to } of marks.bound) taken.add(to === 'width' || to === 'height' ? 'size' : to)
  else {
    const text = (link: unknown) => isLink(link) && typeof graph[link[0]]?.inputs['text'] === 'string'
    for (const { inputs } of samplers(graph)) {
      if (text(inputs['positive'])) taken.add('prompt')
      if (text(inputs['negative'])) taken.add('negative')
      if (typeof inputs['seed'] === 'number' || typeof inputs['noise_seed'] === 'number') taken.add('seed')
      if (typeof inputs['steps'] === 'number') taken.add('steps')
      if (typeof inputs['cfg'] === 'number') taken.add('cfg')
    }
    if (sizes(graph).length) taken.add('size')
    if (Object.values(graph).some(({ inputs }) => FRAME_COUNTS.some((key) => Number.isInteger(inputs[key])))) taken.add('duration')
  }
  return SETTINGS.filter((s) => taken.has(s))
}

/** A model file's name as people name the model: without its folder and extension. */
export const stem = (file: string) => file.replace(/^.*[\\/]/, '').replace(/\.(safetensors|sft|ckpt|pt|pth|gguf|bin)$/i, '')

/**
 * What `graph` runs with that no request sets: the checkpoint or diffusion model its first sampler's model comes from,
 * through the nodes on the way such as LoRA loaders, and the sampler and scheduler of the first node by id that names
 * one, as a custom sampler's own nodes do. Each is left out where its input is one of `marks`, as an App's checkpoint
 * offered as a field is: a run sets it, and the value the file has is that of the first one dropped.
 */
export function fixedOf(graph: Graph, marks?: Marks): NonNullable<ModelChoice['fixed']> {
  const marked = new Set([...(marks?.bound ?? []), ...(marks?.fields ?? [])].flatMap((m) => m.places.map((p) => `${p.node}\0${p.input}`)))
  /** The name at input `key` of node `id`, unless a mark sets it. */
  const kept = (id: string, key: string) => {
    const value = graph[id]?.inputs[key]
    return typeof value === 'string' && !marked.has(`${id}\0${key}`) ? value : undefined
  }
  const named = (key: string) => {
    const first = byId(graph).find((id) => typeof graph[id]!.inputs[key] === 'string')
    return first === undefined ? undefined : kept(first, key)
  }
  const seen = new Set<string>()
  let model: string | undefined
  for (let link = samplers(graph)[0]?.inputs['model']; isLink(link) && !seen.has(link[0]); link = graph[link[0]]?.inputs['model']) {
    const id = link[0]
    seen.add(id)
    const key = ['ckpt_name', 'unet_name'].find((k) => typeof graph[id]?.inputs[k] === 'string')
    if (key === undefined) continue
    const file = kept(id, key)
    if (file !== undefined) model = stem(file)
    break
  }
  const sampler = named('sampler_name')
  const scheduler = named('scheduler')
  return { ...(model ? { model } : {}), ...(sampler ? { sampler } : {}), ...(scheduler ? { scheduler } : {}) }
}

/** The request's own values `fill` writes, as a workflow has them; the model's fields' values by field id. */
export type Values = Partial<Record<'prompt' | 'negative', string> & Record<'seed' | 'steps' | 'cfg' | 'width' | 'height', number>> & {
  fields?: Record<string, JobState>
}

/**
 * What `graph` is set to, read where `fill` writes the request's values, so a run of it with them changes nothing: at
 * the inputs marked, with the marked fields' values; else at the first sampler, its text nodes and the first empty latent.
 */
export function valuesIn(graph: Graph, marks?: Marks): Values {
  const values: Values = {}
  const at = (place: { node: string; input: string } | undefined) => (place ? graph[place.node]?.inputs[place.input] : undefined)
  if (marks) {
    for (const { to, places } of marks.bound) {
      const value = at(places[0])
      if (to === 'prompt' || to === 'negative') {
        if (typeof value === 'string') values[to] = value
      } else if (to !== 'duration' && typeof value === 'number') values[to] = value
    }
    const fields = marks.fields.flatMap(({ field, places }) => {
      const value = at(places[0])
      return value === undefined || isLink(value) ? [] : [[field.id, value as JobState] as const]
    })
    return { ...values, fields: Object.fromEntries(fields) }
  }
  const sampler = samplers(graph)[0]?.inputs ?? {}
  const text = (link: unknown) => (isLink(link) ? at({ node: link[0], input: 'text' }) : undefined)
  const size = sizes(graph)[0]?.inputs ?? {}
  const found: [keyof Values, unknown][] = [
    ['prompt', text(sampler['positive'])],
    ['negative', text(sampler['negative'])],
    ['seed', typeof sampler['seed'] === 'number' ? sampler['seed'] : sampler['noise_seed']],
    ['steps', sampler['steps']],
    ['cfg', sampler['cfg']],
    ['width', size['width']],
    ['height', size['height']],
  ]
  for (const [key, value] of found)
    if (typeof value === (key === 'prompt' || key === 'negative' ? 'string' : 'number')) Object.assign(values, { [key]: value })
  return values
}

/**
 * A workflow with marks filled in from a request: only the inputs marked are, each with the request's value it is bound
 * to, its field's value when the request has one, or the picture it takes, the references in the order marked. A picture
 * to redraw also sets the `denoise` of the samplers its latent goes to. The request's mask goes to a marked LoadImageMask,
 * or, for a LoadImage whose mask output is used, to a LoadImageMask added in place of that output, since the request's
 * mask is a picture of its own and not the alpha of the one to redraw. Everything else stays as the workflow has it.
 */
function fillMarked(workflow: Graph, r: Asked, uploaded: Uploaded, marks: Marks): Graph {
  const graph = structuredClone(workflow)
  const set = (places: { node: string; input: string }[], value: unknown) => {
    for (const { node, input } of places) graph[node]!.inputs[input] = value
  }
  for (const { to, places } of marks.bound) if (r[to] !== undefined) set(places, r[to])
  for (const { field, places } of marks.fields) if (r.values?.[field.id] !== undefined) set(places, r.values[field.id])
  const references = [...(uploaded.references ?? [])]
  for (const { node, picture, samplers } of marks.pictures) {
    if (picture === 'mask') {
      if (uploaded.mask) maskInto(graph, node, uploaded.mask)
      continue
    }
    const file =
      picture === 'reference' ? references.shift() : { init: uploaded.image, first: uploaded.first, last: uploaded.last }[picture]
    if (file) graph[node]!.inputs['image'] = file
    if (picture !== 'init' || !file || !r.init) continue
    for (const sampler of samplers ?? [])
      if (typeof graph[sampler]!.inputs['denoise'] === 'number') graph[sampler]!.inputs['denoise'] = r.init.strength
  }
  return graph
}

/** Puts `mask` into the LoadImageMask `node`, or in place of the mask output of the LoadImage `node`. */
function maskInto(graph: Graph, node: string, mask: string): void {
  // The app's mask is a grayscale picture, white where to draw again, which LoadImageMask reads from any colour channel.
  const loads = { image: mask, channel: 'red' }
  if (graph[node]!.class_type === 'LoadImageMask') return void Object.assign(graph[node]!.inputs, loads)
  let id = Object.keys(graph).length + 1
  while (graph[String(id)]) id++
  graph[String(id)] = { class_type: 'LoadImageMask', inputs: loads }
  for (const { inputs } of Object.values(graph))
    for (const [name, value] of Object.entries(inputs))
      if (isLink(value) && value[0] === node && value[1] === 1) inputs[name] = [String(id), 0]
}
