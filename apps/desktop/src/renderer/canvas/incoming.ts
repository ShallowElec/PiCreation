/**
 * What a paste or a drop brings to the canvas, read from its data in this order: pictures copied in PiCreation; a
 * project file, imported as a project of its own; picture files (a screenshot, an image copied in a browser or another
 * app, files from the file manager); the images of a copied or dragged part of a web page, or an image's address; a
 * recipe file's text; any other text, as the description of a new picture.
 */
import { BUNDLE_EXTENSION } from '@picreation/kernel/shared/calls/bundle'
import { readCopied, type Copied } from './clipboard'

/** A picture to bring in: a file's bytes, or an address the kernel fetches (a `data:` address the page reads itself). */
export type Source = { file: File } | { url: string }

export type Incoming =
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

/** What `files` and the data read by type through `get` bring, or null when nothing in them is for the canvas. */
export function incoming(files: readonly File[], get: (type: string) => string): Incoming | null {
  const text = get('text/plain').trim()
  const copied = readCopied(text)
  if (copied) return { kind: 'copied', copied }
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
