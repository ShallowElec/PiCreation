/**
 * What a paste or a drop brings to the canvas, read from its data in this order: a model dragged from the 模型库;
 * pictures copied in PiCreation; settings 复制参数 copied, as the recipe file beside their text; a project file, imported as a project of its own; picture files (a screenshot, an image copied in a browser or another
 * app, files from the file manager), among which a JSON file, such as a workflow, is a card with the recipe it carries; the images of a copied or dragged part of a web page, or an image's address; a
 * recipe file's text; any other text, as the description of a new picture.
 */
import type { ModelRef } from '@picreation/plugin-api'
import { BUNDLE_EXTENSION } from '@picreation/kernel/shared/calls/bundle'
import { modelRefSchema } from '@picreation/kernel/shared/image'
import { readCopied, readRecipes, type Copied } from './clipboard'

/** The type a model dragged from the 模型库 travels under, as the JSON of a `DraggedModel`. */
export const MODEL_TYPE = 'application/x-picreation-model'

/** The type one that only edits travels under instead: a drag tells the canvas its types alone, which refuses it by this. */
export const EDITOR_TYPE = 'application/x-picreation-editor'

/**
 * A model dragged from the 模型库: what it is, as an imported recipe names a model, and the backend's model it is
 * when a backend here runs it.
 */
export interface DraggedModel {
  ref: ModelRef
  model?: string
}

/** A picture to bring in: a file's bytes, or an address the kernel fetches (a `data:` address the page reads itself). */
export type Source = { file: File } | { url: string }

export type Incoming =
  | { kind: 'model'; model: DraggedModel }
  | { kind: 'copied'; copied: Copied }
  | { kind: 'project'; file: File }
  | { kind: 'pictures'; sources: Source[] }
  | { kind: 'recipes'; text: string }
  | { kind: 'text'; text: string }

/** The most pictures taken in at once: a whole web page copied can hold hundreds of images. */
const MOST = 24

const ADDRESS = /^(https?:\/\/\S+|data:image\/[\w.+-]+;base64,[\w+/=\s]+)$/i

const unescape = (text: string) =>
  text
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')

/** The addresses of the images in some HTML, in order and without repeats; relative ones mean nothing here. */
function imagesIn(html: string): string[] {
  const found = [...html.matchAll(/<img\b[^>]*?\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)].map((m) =>
    unescape((m[1] ?? m[2] ?? m[3] ?? '').trim()),
  )
  return [...new Set(found.filter((url) => ADDRESS.test(url)))]
}

const isRecipeFile = (text: string) => {
  try {
    const value = JSON.parse(text) as { app?: unknown; kind?: unknown } | null
    return value?.app === 'PiCreation' && value.kind === 'recipes'
  } catch {
    return false // not JSON, so not a recipe file
  }
}

function readModel(json: string): DraggedModel | null {
  try {
    const { ref, model } = JSON.parse(json) as { ref?: unknown; model?: unknown }
    const parsed = modelRefSchema.safeParse(ref)
    if (!parsed.success || (model !== undefined && typeof model !== 'string')) return null
    return { ref: parsed.data, ...(model === undefined ? {} : { model }) }
  } catch {
    return null // empty or not JSON: no model was dragged
  }
}

/** What `files` and the data read by type through `get` bring, or null when nothing in them is for the canvas. */
export function incoming(files: readonly File[], get: (type: string) => string): Incoming | null {
  const model = readModel(get(MODEL_TYPE))
  if (model) return { kind: 'model', model }
  const copied = readCopied(get('text/html'))
  if (copied) return { kind: 'copied', copied }
  const recipes = readRecipes(get('text/html'))
  if (isRecipeFile(recipes)) return { kind: 'recipes', text: recipes }
  const text = get('text/plain').trim()
  // A system gives the file no type it knows, so its name says what it is.
  const project = files.find((f) => f.name.toLowerCase().endsWith(`.${BUNDLE_EXTENSION}`))
  if (project) return { kind: 'project', file: project }
  if (files.length) return { kind: 'pictures', sources: files.slice(0, MOST).map((file) => ({ file })) }
  const pictures = (urls: string[]): Incoming | null =>
    urls.length ? { kind: 'pictures', sources: urls.slice(0, MOST).map((url) => ({ url })) } : null
  const listed = get('text/uri-list')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => ADDRESS.test(line))
  const found = pictures(imagesIn(get('text/html'))) ?? pictures(listed) ?? (ADDRESS.test(text) ? pictures([text]) : null)
  if (found) return found
  if (isRecipeFile(text)) return { kind: 'recipes', text }
  return text ? { kind: 'text', text } : null
}
