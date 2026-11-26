/**
 * Recipes that pictures carry from the tool that made them, read when a picture is imported so it can be made again:
 * - PiCreation's own (`plugins/formats-basic`): the `picreation` JSON in a PNG's text or in XMP as `picreation:recipe`.
 * - A1111 and Forge: the `parameters` text (the description, `Negative prompt: …`, then `Steps: …, Sampler: …` on the
 *   last line), in a PNG's text, in a JPEG's or WebP's EXIF UserComment, or as XMP `dc:description`.
 * - ComfyUI: the API graph as `prompt` JSON in a PNG's text, or else the editor's `workflow` JSON. The first sampler
 *   node's settings are taken, and its inputs followed back to the descriptions, the model and the size.
 * What is found replaces those fields of a recipe the backend would start from; a sampler or scheduler the backend does
 * not offer keeps the backend's, a model it does not have stays as named and shows as unavailable.
 */
import type { Metadata } from 'sharp'
import type { RecipeSource } from './shared/api'
import { recipeSchema, type Recipe } from './shared/image'

export interface FoundRecipe {
  source: RecipeSource
  recipe: Recipe
  /** The picture's name, when the file says it. */
  name?: string
}

/** What another tool says about how a picture was made, before it becomes a recipe. */
interface Fields {
  prompt: string
  negative?: string
  steps?: number
  cfg?: number
  shift?: number
  seed?: number
  width?: number
  height?: number
  model?: string
  sampler?: string
  scheduler?: string
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isText = (v: unknown): v is string => typeof v === 'string' && v.trim() !== ''
const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const parseJson = (text: string | undefined): unknown => {
  if (text === undefined) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined // text that is not JSON carries no recipe
  }
}

const unxml = (text: string) =>
  text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')

/**
 * The UserComment of an EXIF block, where A1111 keeps `parameters` in a JPEG or WebP: eight bytes naming the encoding
 * (`UNICODE`, which A1111 writes as UTF-16 big-endian, or `ASCII`), then the text.
 */
function userComment(exif: Buffer): string | null {
  const base = exif.toString('latin1', 0, 6) === 'Exif\0\0' ? 6 : 0
  const little = exif.toString('latin1', base, base + 2) === 'II'
  const u16 = (at: number) => (little ? exif.readUInt16LE(base + at) : exif.readUInt16BE(base + at))
  const u32 = (at: number) => (little ? exif.readUInt32LE(base + at) : exif.readUInt32BE(base + at))
  const entry = (ifd: number, tag: number) => {
    for (let i = 0, n = u16(ifd); i < n; i++) if (u16(ifd + 2 + i * 12) === tag) return ifd + 2 + i * 12
    return null
  }
  try {
    const pointer = entry(u32(4), 0x8769)
    const comment = pointer === null ? null : entry(u32(pointer + 8), 0x9286)
    if (comment === null) return null
    const count = u32(comment + 4)
    const at = base + (count > 4 ? u32(comment + 8) : comment + 8)
    const code = exif.toString('latin1', at, at + 8)
    const body = exif.subarray(at + 8, at + count)
    if (!code.startsWith('UNICODE')) return body.toString('utf8').replace(/\0+$/, '')
    // Big-endian puts the zero byte of an ASCII character first; some writers use little-endian anyway.
    if (body[0] === 0 || body[1] !== 0) return new TextDecoder('utf-16be').decode(body).replace(/\0+$/, '')
    return body.toString('utf16le').replace(/\0+$/, '')
  } catch (error) {
    // An EXIF block pointing past its end is damaged; the picture still imports, without a recipe.
    if (error instanceof RangeError) return null
    throw error
  }
}

/** The text entries a file carries by keyword: a PNG's text chunks, and what XMP or EXIF hold in their place. */
function textsOf(meta: Pick<Metadata, 'comments' | 'xmp' | 'exif'>): Map<string, string> {
  const texts = new Map((meta.comments ?? []).map((c) => [c.keyword, c.text]))
  const xmp = meta.xmp?.toString('utf8') ?? ''
  const own = xmp.match(/<picreation:recipe>([\s\S]*?)<\/picreation:recipe>/)?.[1]
  if (own && !texts.has('picreation')) texts.set('picreation', unxml(own))
  const description = xmp.match(/<dc:description>[\s\S]*?<rdf:li[^>]*>([\s\S]*?)<\/rdf:li>/)?.[1]
  if (description && !texts.has('parameters')) texts.set('parameters', unxml(description))
  const comment = meta.exif && userComment(meta.exif)
  if (comment && !texts.has('parameters')) texts.set('parameters', comment)
  return texts
}

/** A1111's `key: value` pairs; a value with commas in it is quoted. */
const PAIR = /\s*(\w[\w \-/]+):\s*("(?:\\.|[^\\"])+"|[^,]*)(?:,|$)/g

/** The `parameters` text of A1111 and Forge, which PiCreation writes too; null when its last line is not theirs. */
function parameters(text: string): Fields | null {
  const lines = text.trim().split(/\r?\n/)
  const last = lines.at(-1) ?? ''
  if (!/^Steps: \d/.test(last) && !/, Steps: \d/.test(last)) return null
  const pairs = new Map(
    [...last.matchAll(PAIR)].map((m) => [
      m[1]?.trim() ?? '',
      (m[2] ?? '')
        .trim()
        .replace(/^"(.*)"$/, '$1')
        .replace(/\\(.)/g, '$1'),
    ]),
  )
  const rest = lines.slice(0, -1).join('\n')
  const at = rest.search(/(^|\n)Negative prompt:/)
  const number = (key: string) => (pairs.has(key) ? Number(pairs.get(key)) : undefined)
  const [, width, height] = (pairs.get('Size')?.match(/^(\d+)x(\d+)$/) ?? []).map(Number)
  const scheduler = pairs.get('Schedule type')
  return {
    prompt: (at < 0 ? rest : rest.slice(0, at)).trim(),
    negative: at < 0 ? '' : rest.slice(at).replace(/^\n?Negative prompt:\s*/, ''),
    steps: number('Steps'),
    cfg: number('CFG scale'),
    shift: number('Shift'),
    seed: number('Seed'),
    width,
    height,
    model: pairs.get('Model id') ?? pairs.get('Model'),
    sampler: pairs.get('Sampler'),
    ...(scheduler && scheduler !== 'Automatic' ? { scheduler } : {}),
  }
}

type Graph = Record<string, { class_type?: unknown; inputs?: Record<string, unknown> }>

/** The node an input is linked from: ComfyUI writes a link as `[node id, output index]`. */
const linked = (value: unknown): string | null =>
  Array.isArray(value) && (typeof value[0] === 'string' || typeof value[0] === 'number') ? String(value[0]) : null

/**
 * The first value `accept` takes, from `value` itself or, when it is a link, from the node it comes from: its inputs
 * named `keys`, tried in order and followed back the same way, so a description reaches its sampler through
 * primitive, concatenating or conditioning nodes.
 */
function follow<T>(graph: Graph, value: unknown, keys: string[], accept: (v: unknown) => v is T, seen = new Set<string>()): T | undefined {
  if (accept(value)) return value
  const id = linked(value)
  const inputs = id === null || seen.has(id) ? undefined : graph[id]?.inputs
  if (id === null || !isObject(inputs)) return undefined
  seen.add(id)
  for (const key of keys) {
    const found = follow(graph, inputs[key], keys, accept, seen)
    if (found !== undefined) return found
  }
  return undefined
}

const TEXT_KEYS = [
  'text',
  'text_g',
  'prompt',
  'value',
  'string',
  'positive',
  'negative',
  'conditioning',
  'conditioning_1',
  'conditioning_to',
]
const MODEL_KEYS = ['ckpt_name', 'unet_name', 'model_name', 'model']
const SIZE_KEYS = ['samples', 'latent_image', 'latent', 'pixels', 'image', 'value']

/** ComfyUI's API graph: the sampler node with the lowest id, and what its inputs lead back to. */
function comfyGraph(graph: Graph): Fields | null {
  const sampler = Object.entries(graph)
    .filter(([, n]) => isObject(n) && isObject(n.inputs) && 'positive' in n.inputs && ('steps' in n.inputs || 'sampler_name' in n.inputs))
    .sort(([a], [b]) => Number(a) - Number(b))[0]?.[1].inputs
  if (!sampler) return null
  const number = (key: string) => follow(graph, sampler[key], ['value', key], isNumber)
  const model = follow(graph, sampler['model'], MODEL_KEYS, isText)
  const latent = sampler['latent_image']
  return {
    prompt: follow(graph, sampler['positive'], TEXT_KEYS, isText) ?? '',
    negative: follow(graph, sampler['negative'], TEXT_KEYS, isText) ?? '',
    steps: number('steps'),
    cfg: number('cfg'),
    seed: number('seed') ?? number('noise_seed'),
    width: follow(graph, latent, ['width', ...SIZE_KEYS], isNumber),
    height: follow(graph, latent, ['height', ...SIZE_KEYS], isNumber),
    ...(model ? { model: model.replace(/^.*[\\/]/, '').replace(/\.(safetensors|ckpt|pt|pth|gguf|bin)$/i, '') } : {}),
    ...(isText(sampler['sampler_name']) ? { sampler: sampler['sampler_name'] } : {}),
    ...(isText(sampler['scheduler']) ? { scheduler: sampler['scheduler'] } : {}),
  }
}

/** The widgets of the nodes a recipe comes from, in the order the editor's workflow lists their values. */
const WIDGETS: Record<string, (string | null)[]> = {
  KSampler: ['seed', null, 'steps', 'cfg', 'sampler_name', 'scheduler', 'denoise'],
  KSamplerAdvanced: ['add_noise', 'noise_seed', null, 'steps', 'cfg', 'sampler_name', 'scheduler'],
  CLIPTextEncode: ['text'],
  EmptyLatentImage: ['width', 'height', 'batch_size'],
  EmptySD3LatentImage: ['width', 'height', 'batch_size'],
  CheckpointLoaderSimple: ['ckpt_name'],
  UNETLoader: ['unet_name'],
}

/** The editor's workflow as an API graph: each node's widget values by name, and its linked inputs as links. */
function workflowGraph(workflow: unknown): Graph | null {
  if (!isObject(workflow) || !Array.isArray(workflow['nodes']) || !Array.isArray(workflow['links'])) return null
  const sources = new Map<number, string>()
  for (const l of workflow['links'] as unknown[]) if (Array.isArray(l) && isNumber(l[0])) sources.set(l[0], String(l[1]))
  const graph: Graph = {}
  for (const node of workflow['nodes'] as unknown[]) {
    if (!isObject(node) || typeof node['type'] !== 'string') continue
    const inputs: Record<string, unknown> = {}
    const values = Array.isArray(node['widgets_values']) ? node['widgets_values'] : []
    WIDGETS[node['type']]?.forEach((name, i) => name && (inputs[name] = values[i]))
    for (const input of Array.isArray(node['inputs']) ? node['inputs'] : []) {
      const from = isObject(input) && isNumber(input['link']) ? sources.get(input['link']) : undefined
      if (from !== undefined && typeof input['name'] === 'string') inputs[input['name']] = [from, 0]
    }
    graph[String(node['id'])] = { class_type: node['type'], inputs }
  }
  return graph
}

/** A1111's sampler names as the ComfyUI-style ids backends list: `DPM++ 2M Karras` is `dpmpp_2m` with `karras`. */
function samplerId(name: string): { sampler: string; scheduler?: string } {
  const schedule = name.match(/ (Karras|Exponential)$/)?.[1]
  const id = name
    .replace(/ (Karras|Exponential)$/, '')
    .trim()
    .toLowerCase()
    .replace(/\+\+/g, 'pp')
    .replace(/ a$/, '_ancestral')
    .replace(/[\s-]+/g, '_')
  const renamed: Record<string, string> = { unipc: 'uni_pc', dpm2: 'dpm_2', dpm2_ancestral: 'dpm_2_ancestral' }
  return { sampler: renamed[id] ?? id, ...(schedule ? { scheduler: schedule.toLowerCase() } : {}) }
}

const within = (v: number | undefined, min: number, max: number, whole = false) =>
  v === undefined || !Number.isFinite(v) ? undefined : Math.min(max, Math.max(min, whole ? Math.round(v) : v))

function toRecipe(f: Fields, base: Recipe, offers: { samplers: string[]; schedulers: string[] }): Recipe {
  const named = f.sampler ? samplerId(f.sampler) : null
  const scheduler = (f.scheduler ?? named?.scheduler)?.toLowerCase().replace(/\s+/g, '_')
  const seed = f.seed !== undefined && Number.isInteger(f.seed) && f.seed >= 0 && f.seed <= 2 ** 32 - 1 ? f.seed : base.seed
  return recipeSchema.parse({
    ...base,
    prompt: f.prompt,
    negative: f.negative ?? '',
    model: f.model?.trim() || base.model,
    steps: within(f.steps, 1, 200, true) ?? base.steps,
    cfg: within(f.cfg, 0, 30) ?? base.cfg,
    shift: within(f.shift, 0, 20) ?? base.shift,
    seed,
    width: within(f.width, 64, 4096, true) ?? base.width,
    height: within(f.height, 64, 4096, true) ?? base.height,
    sampler: named && offers.samplers.includes(named.sampler) ? named.sampler : base.sampler,
    scheduler: scheduler && offers.schedulers.includes(scheduler) ? scheduler : base.scheduler,
  })
}

/**
 * The recipe a picture file carries, as a whole recipe built on `base` with what the backend `offers`; null when it
 * carries none that PiCreation reads.
 */
export function embeddedRecipe(
  meta: Pick<Metadata, 'comments' | 'xmp' | 'exif'>,
  base: Recipe,
  offers: { samplers: string[]; schedulers: string[] },
): FoundRecipe | null {
  const texts = textsOf(meta)
  const own = parseJson(texts.get('picreation'))
  if (isObject(own) && own['app'] === 'PiCreation') {
    const recipe = recipeSchema.safeParse(own['recipe'])
    const name = isText(own['name']) ? { name: own['name'] } : {}
    // The seed the picture was made with, so making it again gives the same picture even if the recipe drew a new one.
    if (recipe.success)
      return { source: 'PiCreation', recipe: { ...recipe.data, seed: isNumber(own['seed']) ? own['seed'] : recipe.data.seed }, ...name }
  }
  const text = texts.get('parameters')
  const a1111 = text === undefined ? null : parameters(text)
  if (a1111) return { source: own ? 'PiCreation' : 'A1111', recipe: toRecipe(a1111, base, offers) }
  const prompt = parseJson(texts.get('prompt'))
  const graph = isObject(prompt) ? (prompt as Graph) : workflowGraph(parseJson(texts.get('workflow')))
  const comfy = graph && comfyGraph(graph)
  return comfy ? { source: 'ComfyUI', recipe: toRecipe(comfy, base, offers) } : null
}
