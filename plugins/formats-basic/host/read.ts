/**
 * The recipes pictures carry from the tool that made them, read without decoding the picture:
 * - PiCreation's own (`write.ts`): the `picreation` JSON in a PNG's text or in XMP as `picreation:recipe`.
 * - A1111 and Forge: the `parameters` text (the description, `Negative prompt: …`, then `Steps: …, Sampler: …` on the
 *   last line), in a PNG's text, in a JPEG's or WebP's EXIF UserComment, or as XMP `dc:description`. `Model hash`,
 *   `VAE hash` and `Lora hashes` name the files, and `<lora:name:weight>` in the description the LoRAs. Its other keys
 *   that set how the picture is made, such as `Clip skip`, are named as unread.
 * - ComfyUI: the API graph as `prompt` JSON in a PNG's text, or else the editor's `workflow` JSON. The first sampler
 *   node's settings are taken, and its inputs followed back to the descriptions, the model, its LoRA loaders and the size.
 * - InvokeAI 3 and later: the flat `invokeai_metadata` JSON in a PNG's text.
 */
import { inflateSync } from 'node:zlib'
import type { ImportedRecipe, ImportedSettings, ModelRef } from '@picreation/plugin-api'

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

/** A file name as tools name a model: without its folder and extension. */
const stem = (file: string) => file.replace(/^.*[\\/]/, '').replace(/\.(safetensors|sft|ckpt|pt|pth|gguf|bin)$/i, '')

/** A hash by its length: a whole SHA-256, A1111's AutoV2 for models, or its AutoV3 for safetensors LoRAs. */
function hashed(hash: string | undefined): Pick<ModelRef, 'sha256' | 'autov2' | 'autov3'> {
  const hex = hash?.trim().toLowerCase() ?? ''
  if (!/^[0-9a-f]+$/.test(hex)) return {}
  return hex.length === 64 ? { sha256: hex } : hex.length === 10 ? { autov2: hex } : hex.length === 12 ? { autov3: hex } : {}
}

/** What comes after the first `mark` in `text`, and what comes before it; nothing when it is not there. */
const after = (text: string, mark: string) => (text.includes(mark) ? text.slice(text.indexOf(mark) + mark.length) : '')
const before = (text: string, mark: string) => text.slice(0, Math.max(0, text.indexOf(mark)))

const unxml = (text: string) =>
  text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')

/** The metadata blocks of a picture file, as bytes: its text entries by keyword, its XMP packet and its EXIF block. */
interface Blocks {
  texts: Map<string, string>
  xmp?: string
  exif?: Buffer
}

/**
 * How much text the deflated chunks of one PNG may inflate to, together. Pictures come from anywhere, and deflated
 * zeros grow about a thousandfold, so a 50 MB picture could otherwise ask for tens of gigabytes. Real generation data
 * is far smaller.
 */
export const INFLATED_TEXT_LIMIT = 16 * 1024 * 1024
/** How long XMP or the text of A1111 may be: no tool writes more, and what is longer is passed over. */
export const LONGEST_TEXT = 1024 * 1024

/**
 * A PNG's text chunks (tEXt and zTXt are Latin-1, iTXt UTF-8; the last two may be deflated), its XMP, which is an
 * iTXt of its own keyword, and its eXIf chunk. A deflated chunk past `INFLATED_TEXT_LIMIT` is skipped like a damaged one.
 */
function pngBlocks(png: Buffer): Blocks {
  const blocks: Blocks = { texts: new Map() }
  let budget = INFLATED_TEXT_LIMIT
  const inflate = (deflated: Buffer) => {
    const text = inflateSync(deflated, { maxOutputLength: Math.max(1, budget) })
    budget -= text.length
    return text
  }
  for (let at = 8; at + 12 <= png.length;) {
    const end = at + 12 + png.readUInt32BE(at)
    if (end > png.length) break
    const type = png.toString('latin1', at + 4, at + 8)
    const data = png.subarray(at + 8, end - 4)
    at = end
    const zero = data.indexOf(0)
    if (type === 'eXIf') blocks.exif = data
    if (zero < 0 || !['tEXt', 'zTXt', 'iTXt'].includes(type)) continue
    const keyword = data.toString('latin1', 0, zero)
    let text: string
    try {
      if (type === 'tEXt') text = data.toString('latin1', zero + 1)
      else if (type === 'zTXt') text = inflate(data.subarray(zero + 2)).toString('latin1')
      else {
        // Compression flag and method, then a language tag and a translated keyword, each ending at a zero byte.
        const language = data.indexOf(0, zero + 3)
        const translated = language < 0 ? -1 : data.indexOf(0, language + 1)
        if (translated < 0) continue
        const body = data.subarray(translated + 1)
        text = (data[zero + 1] === 1 ? inflate(body) : body).toString('utf8')
      }
    } catch (error) {
      // A damaged deflate stream, or one that inflates past the limit, is one unreadable chunk; the picture and its
      // other chunks are still fine.
      const code = error instanceof Error && 'code' in error ? String(error.code) : ''
      if (code.startsWith('Z_') || code === 'ERR_BUFFER_TOO_LARGE') continue
      throw error
    }
    if (keyword === 'XML:com.adobe.xmp') blocks.xmp = text
    else if (!blocks.texts.has(keyword)) blocks.texts.set(keyword, text)
  }
  return blocks
}

const EXIF_HEADER = 'Exif\0\0'
const XMP_NAMESPACE = 'http://ns.adobe.com/xap/1.0/\0'

/** A JPEG's EXIF and XMP APP1 segments, which come before the compressed pixels. */
function jpegBlocks(jpeg: Buffer): Blocks {
  const blocks: Blocks = { texts: new Map() }
  for (let at = 2; at + 4 <= jpeg.length && jpeg[at] === 0xff && jpeg[at + 1] !== 0xda;) {
    const end = at + 2 + jpeg.readUInt16BE(at + 2)
    if (jpeg[at + 1] === 0xe1) {
      const data = jpeg.subarray(at + 4, end)
      if (data.toString('latin1', 0, EXIF_HEADER.length) === EXIF_HEADER) blocks.exif = data
      else if (data.toString('latin1', 0, XMP_NAMESPACE.length) === XMP_NAMESPACE) blocks.xmp = data.toString('utf8', XMP_NAMESPACE.length)
    }
    at = end
  }
  return blocks
}

/** A WebP's `EXIF` and `XMP ` chunks. */
function webpBlocks(webp: Buffer): Blocks {
  const blocks: Blocks = { texts: new Map() }
  for (let at = 12; at + 8 <= webp.length;) {
    const size = webp.readUInt32LE(at + 4)
    const type = webp.toString('latin1', at, at + 4)
    const data = webp.subarray(at + 8, at + 8 + size)
    if (type === 'EXIF') blocks.exif = data
    if (type === 'XMP ') blocks.xmp = data.toString('utf8')
    at += 8 + size + (size & 1)
  }
  return blocks
}

/**
 * The UserComment of an EXIF block, where A1111 keeps `parameters` in a JPEG or WebP: eight bytes naming the encoding
 * (`UNICODE`, which A1111 writes as UTF-16 big-endian, or `ASCII`), then the text.
 */
function userComment(exif: Buffer): string | null {
  const base = exif.toString('latin1', 0, 6) === EXIF_HEADER ? 6 : 0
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

/**
 * The text entries a picture file of type `mime` carries by keyword: a PNG's text chunks, and what XMP or EXIF hold in
 * their place.
 */
export function textsOf(file: Buffer, mime: string): Map<string, string> {
  const {
    texts,
    xmp = '',
    exif,
  } = mime === 'image/png'
    ? pngBlocks(file)
    : mime === 'image/jpeg'
      ? jpegBlocks(file)
      : mime === 'image/webp'
        ? webpBlocks(file)
        : { texts: new Map<string, string>() }
  const packet = xmp.length > LONGEST_TEXT ? '' : xmp
  const own = before(after(packet, '<picreation:recipe>'), '</picreation:recipe>')
  if (own && !texts.has('picreation')) texts.set('picreation', unxml(own))
  const description = before(after(after(after(packet, '<dc:description>'), '<rdf:li'), '>'), '</rdf:li>')
  if (description && !texts.has('parameters')) texts.set('parameters', unxml(description))
  const comment = exif && userComment(exif)
  if (comment && !texts.has('parameters')) texts.set('parameters', comment)
  return texts
}

/** PiCreation's own JSON, whole; the app checks the recipe in it. */
function picreation(texts: Map<string, string>): ImportedRecipe | null {
  const own = parseJson(texts.get('picreation'))
  if (!isObject(own) || own['app'] !== 'PiCreation' || !('recipe' in own)) return null
  return {
    recipe: own['recipe'],
    ...(isNumber(own['seed']) ? { seed: own['seed'] } : {}),
    ...(isText(own['name']) ? { name: own['name'] } : {}),
  }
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

/** A schedule as backends name it: `Karras` is `karras`, `SGM Uniform` is `sgm_uniform`. */
const scheduleId = (name: string) => name.toLowerCase().replace(/\s+/g, '_')

/** A1111's keys a recipe takes; `Schedule type` and the hashes go with the sampler and the files they name. */
const READ = new Set([
  'Steps',
  'Sampler',
  'Schedule type',
  'CFG scale',
  'Shift',
  'Seed',
  'Size',
  'Model',
  'Model id',
  'Model hash',
  'VAE',
  'VAE hash',
  'Lora hashes',
])
/**
 * A1111's keys that set nothing a picture is made with: the WebUI's version, the styles the description was built from,
 * and the hashes of files the description names, such as its embeddings, which come along with its words.
 */
const ABOUT = new Set(['Version', 'Template', 'Negative Template', 'TI hashes', 'Hashes'])

// What reads a text of a picture begins only where what it looks for can begin. A pattern that begins anew at each sign of a
// long run looks through the rest of the run each time, which takes minutes in half a megabyte.
/** A1111's `key: value` pairs; a value with commas in it is quoted. */
const PAIR = /(?<![\w \-/])\s?[ \-/]*(\w[\w \-/]+):\s*("(?:\\.|[^\\"])+"|[^,]*)(?:,|$)/g
/** A LoRA in an A1111 description: `<lora:name>`, `<lora:name:weight>`, or with a second weight for the text encoder. */
const LORA_TAG = /<lora:([^:<>]+)(?::(-?[\d.]+))?(?::[^<>]*)?>/g

/** The `parameters` text of A1111 and Forge, which PiCreation writes too; null when its last line is not theirs. */
function a1111(texts: Map<string, string>): ImportedRecipe | null {
  const text = texts.get('parameters') ?? ''
  const lines = text.length > LONGEST_TEXT ? [] : text.trim().split(/\r?\n/)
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
  const described = (at < 0 ? rest : rest.slice(0, at)).trim()
  const number = (key: string) => {
    const n = Number(pairs.get(key) ?? NaN)
    return Number.isFinite(n) ? n : undefined
  }
  const [, width, height] = (pairs.get('Size')?.match(/^(\d+)x(\d+)$/) ?? []).map(Number)
  const named = pairs.has('Sampler') ? samplerId(pairs.get('Sampler') ?? '') : null
  const schedule = pairs.get('Schedule type')
  const scheduler = schedule && schedule !== 'Automatic' ? scheduleId(schedule) : named?.scheduler
  const settings: ImportedSettings = {
    // The tags only say which LoRAs ran; left in, a backend would read them as words.
    prompt: described
      .replace(LORA_TAG, '')
      .replace(/[ \t]{2,}/g, ' ')
      .replace(/[ \t]?,[ \t]?(,[ \t]?)+/g, ', ')
      .replace(/^[\s,]+|(?<![\s,])[\s,]+$/g, ''),
    negative: at < 0 ? '' : rest.slice(at).replace(/^\n?Negative prompt:\s*/, ''),
    steps: number('Steps'),
    cfg: number('CFG scale'),
    shift: number('Shift'),
    seed: number('Seed'),
    width,
    height,
    ...(named ? { sampler: named.sampler } : {}),
    ...(scheduler ? { scheduler } : {}),
  }
  const unread = [...pairs.keys()].filter((key) => key && !READ.has(key) && !ABOUT.has(key))
  if (unread.length) settings.unread = unread
  const refs: ModelRef[] = []
  const model = pairs.get('Model id') ?? pairs.get('Model')
  if (model) refs.push({ kind: 'model', name: model, ...hashed(pairs.get('Model hash')) })
  const vae = pairs.get('VAE')
  if (vae) refs.push({ kind: 'vae', name: stem(vae), ...hashed(pairs.get('VAE hash')) })
  const loraHashes = new Map(
    (pairs.get('Lora hashes') ?? '').split(',').flatMap((entry) => {
      const [name, hash] = entry.split(/:(?=[^:]*$)/).map((s) => s.trim())
      return name && hash ? [[name, hash] as const] : []
    }),
  )
  for (const [, name = '', weight] of described.matchAll(LORA_TAG)) {
    const strength = weight === undefined ? 1 : Number(weight)
    refs.push({ kind: 'lora', name, strength: Number.isFinite(strength) ? strength : 1, ...hashed(loraHashes.get(name)) })
  }
  return { settings, refs }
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

/** The LoRA loaders on the way from a sampler's model input back to the checkpoint, nearest the checkpoint first. */
function loraLoaders(graph: Graph, model: unknown): ModelRef[] {
  const refs: ModelRef[] = []
  const seen = new Set<string>()
  for (let id = linked(model); id !== null && !seen.has(id); id = linked(graph[id]?.inputs?.['model'])) {
    seen.add(id)
    const node = graph[id]
    const name = node?.inputs?.['lora_name']
    if (typeof node?.class_type === 'string' && node.class_type.startsWith('LoraLoader') && isText(name)) {
      const strength = node.inputs?.['strength_model']
      refs.unshift({ kind: 'lora', name: stem(name), strength: isNumber(strength) ? strength : 1 })
    }
  }
  return refs
}

/** ComfyUI's API graph: the sampler node with the lowest id, and what its inputs lead back to. */
function comfyGraph(graph: Graph): ImportedRecipe | null {
  const sampler = Object.entries(graph)
    .filter(([, n]) => isObject(n) && isObject(n.inputs) && 'positive' in n.inputs && ('steps' in n.inputs || 'sampler_name' in n.inputs))
    .sort(([a], [b]) => Number(a) - Number(b))[0]?.[1].inputs
  if (!sampler) return null
  const number = (key: string) => follow(graph, sampler[key], ['value', key], isNumber)
  const model = follow(graph, sampler['model'], MODEL_KEYS, isText)
  const latent = sampler['latent_image']
  const settings: ImportedSettings = {
    prompt: follow(graph, sampler['positive'], TEXT_KEYS, isText) ?? '',
    negative: follow(graph, sampler['negative'], TEXT_KEYS, isText) ?? '',
    steps: number('steps'),
    cfg: number('cfg'),
    seed: number('seed') ?? number('noise_seed'),
    width: follow(graph, latent, ['width', ...SIZE_KEYS], isNumber),
    height: follow(graph, latent, ['height', ...SIZE_KEYS], isNumber),
    ...(isText(sampler['sampler_name']) ? { sampler: sampler['sampler_name'] } : {}),
    ...(isText(sampler['scheduler']) ? { scheduler: sampler['scheduler'] } : {}),
  }
  const refs: ModelRef[] = [...(model ? [{ kind: 'model' as const, name: stem(model) }] : []), ...loraLoaders(graph, sampler['model'])]
  return { settings, refs }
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
  LoraLoader: ['lora_name', 'strength_model', 'strength_clip'],
  LoraLoaderModelOnly: ['lora_name', 'strength_model'],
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

/** ComfyUI's API graph, or else its editor workflow. */
function comfyui(texts: Map<string, string>): ImportedRecipe | null {
  const prompt = parseJson(texts.get('prompt'))
  const graph = isObject(prompt) ? (prompt as Graph) : workflowGraph(parseJson(texts.get('workflow')))
  return graph && comfyGraph(graph)
}

/** InvokeAI's schedulers as a sampler and a schedule: `dpmpp_2m_k` is `dpmpp_2m` with `karras`, `euler_a` is ancestral. */
function invokeScheduler(name: string): { sampler: string; scheduler?: string } {
  const karras = name.endsWith('_k')
  const id = name
    .replace(/_k$/, '')
    .replace(/_a$/, '_ancestral')
    .replace(/^kdpm_2/, 'dpm_2')
  return { sampler: id === 'unipc' ? 'uni_pc' : id, ...(karras ? { scheduler: 'karras' } : {}) }
}

/**
 * A model InvokeAI names: `{ name, hash, base }` since 4.0, `{ model_name, base_model }` before. Its hashes are
 * `blake3:<hex>` by default, `sha256:<hex>` when set so; its bases are the app's families with dashes (`sd-1`).
 */
function invokeModel(kind: ModelRef['kind'], model: unknown): ModelRef | null {
  if (!isObject(model)) return null
  const name = model['name'] ?? model['model_name']
  if (!isText(name)) return null
  const base = model['base'] ?? model['base_model']
  const [algorithm, hex] = isText(model['hash']) ? model['hash'].toLowerCase().split(':') : []
  const hash = hex && /^[0-9a-f]+$/.test(hex) && (algorithm === 'blake3' || algorithm === 'sha256') ? { [algorithm]: hex } : {}
  return { kind, name: stem(name), ...hash, ...(isText(base) ? { family: base.replace(/-/g, '') } : {}) }
}

/** InvokeAI's `invokeai_metadata`. */
function invoke(texts: Map<string, string>): ImportedRecipe | null {
  const m = parseJson(texts.get('invokeai_metadata'))
  if (!isObject(m) || !isText(m['positive_prompt'])) return null
  const num = (key: string) => (isNumber(m[key]) ? m[key] : undefined)
  const named = isText(m['scheduler']) ? invokeScheduler(m['scheduler']) : null
  const settings: ImportedSettings = {
    prompt: m['positive_prompt'],
    negative: isText(m['negative_prompt']) ? m['negative_prompt'] : '',
    steps: num('steps'),
    cfg: num('cfg_scale'),
    seed: num('seed'),
    width: num('width'),
    height: num('height'),
    ...named,
  }
  const loras = Array.isArray(m['loras']) ? m['loras'] : []
  const refs = [
    invokeModel('model', m['model']),
    invokeModel('vae', m['vae']),
    // Each is `{ model, weight }` since 4.0, `{ lora, weight }` before.
    ...loras.map((l) => {
      const ref = isObject(l) ? invokeModel('lora', l['model'] ?? l['lora']) : null
      return ref && isObject(l) && isNumber(l['weight']) ? { ...ref, strength: l['weight'] } : ref
    }),
  ].filter((r): r is ModelRef => r !== null)
  return { settings, refs }
}

/** The reader of each importer the manifest declares. */
export const READERS: Record<string, (texts: Map<string, string>) => ImportedRecipe | null> = {
  a1111,
  comfyui,
  invoke,
  picreation,
}
