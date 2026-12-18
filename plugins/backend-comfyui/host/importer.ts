/**
 * ComfyUI workflows brought in by dropping a file: a workflow `.json` in either of ComfyUI's formats, or a picture
 * ComfyUI made, which carries the workflow it ran. A PNG holds it as the text `workflow`, else `prompt`; a WebP as
 * strings of the EXIF's first directory, `workflow:<json>` and `prompt:<json>` (tags 0x010F and 0x0110 as the pinned
 * ComfyUI writes them, found by their prefix). Each workflow is kept once, by the SHA-256 of its text, in the plugin's
 * data folder, with the name it came by beside it.
 */
import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { inflateSync } from 'node:zlib'
import type { ModelRef } from '@picreation/plugin-api'
import { isEditor, linksOf, type Editor } from './editor.ts'
import { isGraph, isLink, type Graph } from './workflows.ts'

/** A workflow a file carries: its text as kept, and what it parses to. */
export interface Carried {
  text: string
  json: Editor | Graph
}

/**
 * How much text the deflated chunks of one PNG may inflate to, together: pictures come from anywhere, and deflated zeros
 * grow about a thousandfold. A real workflow is far smaller.
 */
const INFLATED_LIMIT = 16 * 1024 * 1024

/** A PNG's text chunks by keyword: tEXt as Latin-1, zTXt deflated, iTXt UTF-8 and perhaps deflated. */
function pngTexts(png: Buffer): Map<string, string> {
  const texts = new Map<string, string>()
  let budget = INFLATED_LIMIT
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
    if (zero < 0 || !['tEXt', 'zTXt', 'iTXt'].includes(type)) continue
    const keyword = data.toString('latin1', 0, zero)
    try {
      if (type === 'tEXt') texts.set(keyword, data.toString('latin1', zero + 1))
      else if (type === 'zTXt') texts.set(keyword, inflate(data.subarray(zero + 2)).toString('latin1'))
      else {
        // Compression flag and method, then a language tag and a translated keyword, each ending at a zero byte.
        const language = data.indexOf(0, zero + 3)
        const translated = language < 0 ? -1 : data.indexOf(0, language + 1)
        if (translated < 0) continue
        const body = data.subarray(translated + 1)
        texts.set(keyword, (data[zero + 1] === 1 ? inflate(body) : body).toString('utf8'))
      }
    } catch (error) {
      // A damaged or oversized deflate stream is one chunk that cannot be read; the others still can.
      const code = error instanceof Error && 'code' in error ? String(error.code) : ''
      if (code.startsWith('Z_') || code === 'ERR_BUFFER_TOO_LARGE') continue
      throw error
    }
  }
  return texts
}

/** The `key:value` strings of the first directory of a WebP's EXIF chunk, by key. */
function webpTexts(webp: Buffer): Map<string, string> {
  const texts = new Map<string, string>()
  let exif: Buffer | undefined
  for (let at = 12; at + 8 <= webp.length;) {
    const size = webp.readUInt32LE(at + 4)
    if (webp.toString('latin1', at, at + 4) === 'EXIF') exif = webp.subarray(at + 8, at + 8 + size)
    at += 8 + size + (size & 1)
  }
  if (!exif) return texts
  // Some writers put the JPEG's `Exif\0\0` before the TIFF header.
  const tiff = exif.toString('latin1', 0, 6) === 'Exif\0\0' ? exif.subarray(6) : exif
  const little = tiff.toString('latin1', 0, 2) === 'II'
  const u16 = (at: number) => (little ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at))
  const u32 = (at: number) => (little ? tiff.readUInt32LE(at) : tiff.readUInt32BE(at))
  try {
    const ifd = u32(4)
    for (let i = 0, n = u16(ifd); i < n; i++) {
      const entry = ifd + 2 + i * 12
      // Type 2 is ASCII; a string longer than four bytes is elsewhere, at the offset the entry holds.
      if (u16(entry + 2) !== 2) continue
      const count = u32(entry + 4)
      const from = count > 4 ? u32(entry + 8) : entry + 8
      const text = tiff.toString('utf8', from, from + count).replace(/\0+$/, '')
      const colon = text.indexOf(':')
      if (colon > 0 && !texts.has(text.slice(0, colon))) texts.set(text.slice(0, colon), text.slice(colon + 1))
    }
  } catch (error) {
    // A directory that points past the chunk's end is damaged; the picture carries no workflow that can be read.
    if (error instanceof RangeError) return texts
    throw error
  }
  return texts
}

/**
 * A workflow as ComfyUI's editor saves one, with its links beside its nodes, each node with an id and a class. The node
 * graphs other tools export, such as n8n's (`nodes` and `connections`), are not.
 */
const isSaved = (json: Editor) =>
  Array.isArray(json.links) &&
  json.nodes.length > 0 &&
  json.nodes.every(
    (node: unknown) =>
      typeof node === 'object' &&
      node !== null &&
      'id' in node &&
      (typeof node.id === 'number' || typeof node.id === 'string') &&
      'type' in node &&
      typeof node.type === 'string',
  )

const parsed = (text: string | undefined): Editor | Graph | undefined => {
  if (text === undefined) return undefined
  try {
    const json: unknown = JSON.parse(text)
    return (isEditor(json) && isSaved(json)) || isGraph(json) ? json : undefined
  } catch {
    return undefined // text that is not JSON is no workflow
  }
}

/**
 * The ComfyUI workflow the file `file` of type `mime` is or carries; null when it has none. A text file may start with
 * the byte-order mark some Windows editors write, which JSON does not take.
 */
export async function carried(file: string, mime: string): Promise<Carried | null> {
  const bytes = await readFile(file)
  const texts =
    mime === 'image/png'
      ? pngTexts(bytes)
      : mime === 'image/webp'
        ? webpTexts(bytes)
        : new Map([['workflow', bytes.toString('utf8').replace(/^\uFEFF/, '')]])
  for (const key of ['workflow', 'prompt']) {
    const text = texts.get(key)
    const json = parsed(text)
    if (json) return { text: text!, json }
  }
  return null
}

const SHA = /^[0-9a-f]{64}$/

/** A workflow kept: its SHA-256, the file it is in, and its name. */
export interface Stored {
  sha: string
  path: string
  name: string
}

/** The workflows dropped, each `<sha>.json` with its name in `<sha>.name`, in folder `dir`. */
export class Dropped {
  readonly dir: string

  constructor(dir: string) {
    this.dir = dir
  }

  /**
   * Keeps `text`, a workflow that came named `name`, unless it is kept already, and resolves to it as `list` gives it.
   * One kept keeps the name it first came by, which the cards made from it show.
   */
  async keep(text: string, name: string | undefined): Promise<Stored> {
    const sha = createHash('sha256').update(text).digest('hex')
    const file = join(this.dir, `${sha}.json`)
    const known = await stat(file).then(
      () => true,
      (error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
        throw error
      },
    )
    if (!known) {
      await mkdir(this.dir, { recursive: true })
      if (name) await writeFile(join(this.dir, `${sha}.name`), name)
      // Written whole beside it first, so a refresh meanwhile never reads half a workflow.
      await writeFile(`${file}.part`, text)
      await rename(`${file}.part`, file)
    }
    return this.#kept(sha)
  }

  /** Each workflow kept. */
  async list(): Promise<Stored[]> {
    const files = await readdir(this.dir).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    })
    const shas = files.flatMap((f) => (f.endsWith('.json') && SHA.test(f.slice(0, -5)) ? [f.slice(0, -5)] : [])).sort()
    return Promise.all(shas.map((sha) => this.#kept(sha)))
  }

  async #kept(sha: string): Promise<Stored> {
    return {
      sha,
      path: join(this.dir, `${sha}.json`),
      // One that came without a name of its own, as in a picture, goes by the start of its hash.
      name: await readFile(join(this.dir, `${sha}.name`), 'utf8').catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return `工作流 ${sha.slice(0, 8)}`
        throw error
      }),
    }
  }

  /** Deletes the workflow kept as `sha`; anything that is not a SHA-256 names no file here, so nothing outside it is touched. */
  async remove(sha: string): Promise<void> {
    if (!SHA.test(sha)) return
    await rm(join(this.dir, `${sha}.json`), { force: true })
    await rm(join(this.dir, `${sha}.name`), { force: true })
  }
}

/** A file name as ComfyUI names a model, without its folder and extension. */
const stem = (file: string) => file.replace(/^.*[\\/]/, '').replace(/\.(safetensors|sft|ckpt|pt|pth|gguf|bin)$/i, '')

/**
 * The models `graph` runs with, as another tool's picture names them: the checkpoint or diffusion model its first sampler's
 * model comes from, and the LoRA loaders on the way, nearest the checkpoint first. The app finds them in its library
 * when the workflow is not one ComfyUI lists.
 */
export function refsIn(graph: Graph): ModelRef[] {
  const sampler = Object.values(graph).find((n) => isLink(n.inputs['positive']) && isLink(n.inputs['negative']))
  const refs: ModelRef[] = []
  const seen = new Set<string>()
  for (let link = sampler?.inputs['model']; isLink(link) && !seen.has(link[0]); link = graph[link[0]]?.inputs['model']) {
    seen.add(link[0])
    const { class_type: type, inputs } = graph[link[0]] ?? { class_type: '', inputs: {} }
    const model = inputs['ckpt_name'] ?? inputs['unet_name']
    if (typeof model === 'string') return [{ kind: 'model', name: stem(model) }, ...refs]
    const lora = inputs['lora_name']
    const strength = inputs['strength_model']
    if (type.startsWith('LoraLoader') && typeof lora === 'string')
      refs.unshift({ kind: 'lora', name: stem(lora), strength: typeof strength === 'number' ? strength : 1 })
  }
  return refs
}

/** The widgets of the core nodes `rough` reads, in the order the editor saves their values. */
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

/**
 * The core nodes of an editor workflow that cannot be converted yet, as ComfyUI is not reached or lacks some of its
 * nodes, in the API format: each with its widgets' values by name and its links, those inside a subgraph under ids that
 * start with the subgraph's. Enough to read the settings a workflow was saved with, as the picture importers do.
 */
export function rough(editor: Editor): Graph {
  const graph: Graph = {}
  const scopes = [{ prefix: '', nodes: editor.nodes, links: editor.links }]
  for (const s of editor.definitions?.subgraphs ?? []) scopes.push({ prefix: `${s.id}:`, nodes: s.nodes ?? [], links: s.links })
  for (const { prefix, nodes, links } of scopes) {
    const byId = linksOf(links)
    for (const node of nodes) {
      const names = WIDGETS[node.type]
      if (!names) continue
      const values = node.widgets_values
      const inputs: Record<string, unknown> = {}
      names.forEach((name, i) => {
        const value = Array.isArray(values) ? values[i] : values?.[name ?? '']
        if (name && value !== undefined) inputs[name] = value
      })
      for (const input of node.inputs ?? []) {
        const link = typeof input.link === 'number' ? byId.get(input.link) : undefined
        if (link && input.name) inputs[input.name] = [`${prefix}${link.origin}`, link.slot]
      }
      graph[`${prefix}${node.id}`] = { class_type: node.type, inputs }
    }
  }
  return graph
}
