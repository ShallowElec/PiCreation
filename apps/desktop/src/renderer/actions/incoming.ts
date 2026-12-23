/**
 * Bringing pictures in from files, the clipboard or the web, each with the recipe its file carries, and workflow files,
 * each a card with the recipe it carries and nothing made yet.
 */
import { IMAGE, nameFromPrompt, readImage, replacedLine, type ImageParams, type Role } from '@picreation/kernel/shared/image'
import type { PictureInfo } from '@picreation/kernel/shared/api'
import { SOURCE_BYTES, SOURCE_TOO_LARGE } from '@picreation/kernel/shared/calls/assets'
import { choicesNamed } from '@picreation/kernel/shared/exported'
import { api } from '../bridge'
import type { Rect } from '../canvas/camera'
import { nodeRect, placeAround } from '../canvas/geometry'
import type { Source } from '../canvas/incoming'
import { holds, type Store } from '../store'
import { toast } from '../toast'
import { chooseFile } from './files'
import { connect, failed, send } from './commands'
import { allRects, NODE_SIZE } from './image'

/** The picture formats a project stores. */
const IMPORTABLE = new Set(['image/png', 'image/jpeg', 'image/webp'])

/** A picture as PNG bytes, by drawing it: for formats a project does not store, and for the system clipboard. */
export async function pngOf(blob: Blob): Promise<Uint8Array> {
  const bitmap = await createImageBitmap(blob)
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
  const context = canvas.getContext('2d')
  if (!context) throw new Error('无法读取这张图片')
  context.drawImage(bitmap, 0, 0)
  bitmap.close()
  return new Uint8Array(await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer())
}

/** Stores one picture brought in and returns its asset and the name its file or address suggests. */
async function bring(source: Source): Promise<{ asset: string; name: string }> {
  if ('file' in source) {
    const { file } = source
    if (!file.type.startsWith('image/')) throw new Error(`「${file.name}」不是图片，没有导入`)
    const bytes = IMPORTABLE.has(file.type) ? new Uint8Array(await file.arrayBuffer()) : await pngOf(file)
    // A picture pasted from the clipboard comes as "image.png", which says nothing.
    const stem = file.name.replace(/\.[^.]+$/, '')
    return { asset: await api.importImage(bytes), name: stem && stem !== 'image' ? stem : '导入的图' }
  }
  const { url } = source
  if (url.startsWith('data:')) {
    const type = url.slice(5, url.indexOf(';'))
    const bytes = Uint8Array.from(atob(url.slice(url.indexOf(',') + 1).replace(/\s/g, '')), (c) => c.charCodeAt(0))
    return { asset: await api.importImage(IMPORTABLE.has(type) ? bytes : await pngOf(new Blob([bytes]))), name: '导入的图' }
  }
  const file = decodeURIComponent(new URL(url).pathname.split('/').pop() ?? '').replace(/\.[^.]+$/, '')
  return { asset: await api.importUrl(url), name: file || '网页图片' }
}

/**
 * Replaces the original file of an imported picture while retaining every earlier result and every edit step. The new
 * file becomes the result in use, so the next edit starts from it, and an older original remains selectable below it.
 */
export async function replacePicture(store: Store, id: string): Promise<void> {
  if (!holds(store.state, 'edit')) return
  const documentId = store.state.documentId
  const file = await chooseFile('.png,.jpg,.jpeg,.webp')
  if (!file || !holds(store.state, 'edit') || store.state.documentId !== documentId) return
  try {
    const { asset } = await bring({ file })
    const info = await api.pictureInfo(asset)
    if (!holds(store.state, 'edit') || store.state.documentId !== documentId) return
    // Read immediately before writing, so a local edit made while the file was loading is retained as well.
    const p = readImage(store.state.doc.nodes[id])
    if (!p || p.recipe) return
    const outcome = await send(
      'node.setParams',
      { id, params: { results: [...p.results, { asset, width: info.width, height: info.height }], current: p.results.length } },
      undefined,
      store.state.rev,
      documentId,
    )
    if (!outcome.ok && outcome.code === 'stale') toast('项目刚被改过，请再试一次')
  } catch (error) {
    failed(error)
  }
}

/** Whether `source` is a JSON file, such as a workflow: by its type, or by its name where the system gives it none. */
const isJson = (source: Source): source is { file: File } =>
  'file' in source && (source.file.type === 'application/json' || source.file.name.toLowerCase().endsWith('.json'))

/**
 * The card a JSON file brings: the recipe its importer reads, named as the importer says, else as the file is; null,
 * said, when no importer reads one or the file is too large to keep.
 */
async function workflow(file: File): Promise<{ name: string; info: PictureInfo } | null> {
  // Said before the file is read, since the kernel refuses it anyway.
  if (file.size > SOURCE_BYTES) {
    toast(SOURCE_TOO_LARGE)
    return null
  }
  const found = await api.jsonRecipe(file.name, await file.text())
  if (!found) {
    toast('不是 ComfyUI 工作流')
    return null
  }
  const { recipe, importer, name, unread } = found
  return {
    name: name ?? (file.name.replace(/\.[^.]+$/, '') || nameFromPrompt(recipe.prompt)),
    info: { width: recipe.width, height: recipe.height, recipe, importer, ...(unread ? { unread } : {}) },
  }
}

/** Where pictures brought in go: around a point, or beside picture `into`, feeding it in `role`. */
export type Landing = { at: { x: number; y: number } } | { into: string; role: Role; draft?: Rect }

/** The top-left corners pictures of `sizes` brought in take: around the point, or to the left of the picture they feed. */
export function placeIncoming(store: Store, sizes: { w: number; h: number }[], landing: Landing, view?: Rect): { x: number; y: number }[] {
  let at = 'at' in landing ? landing.at : null
  if ('into' in landing) {
    const node = store.state.doc.nodes[landing.into]
    const p = readImage(node)
    const r = landing.draft ?? (node && p ? nodeRect(node, p) : null)
    // Far enough left that the new picture's bar, wider than the picture, leaves the target's own words clear.
    at = r && { x: r.x - 160 - NODE_SIZE / 2, y: r.y + r.h / 2 }
  }
  const taken = allRects(store)
  if ('into' in landing && landing.draft) taken.push(landing.draft)
  return at ? placeAround(sizes, at, taken, view) : []
}

/**
 * Brings pictures in, side by side where `landing` says, clear of the pictures there and inside `view` when there is
 * room, as one undo step. A picture whose file carries its recipe gets it, so it can be made again; one that fails is
 * named and skipped. A JSON file, such as a workflow, is a card with the recipe it carries, still to be made. Returns
 * the new cards' ids.
 */
export async function importPictures(store: Store, sources: Source[], landing: Landing, view?: Rect): Promise<string[]> {
  const { documentId, doc } = store.state
  const before = 'into' in landing && !landing.draft ? replacedLine(doc, landing.into, landing.role)?.id : undefined
  const brought: { asset?: string; name: string; info: PictureInfo }[] = []
  for (const source of sources) {
    try {
      if (isJson(source)) {
        const card = await workflow(source.file)
        if (card) brought.push(card)
        continue
      }
      const { asset, name } = await bring(source)
      brought.push({ asset, name, info: await api.pictureInfo(asset) })
    } catch (error) {
      failed(error)
    }
  }
  if (!brought.length || store.state.documentId !== documentId) return []
  const sizes = brought.map(({ info }) => ({ w: NODE_SIZE, h: (NODE_SIZE * info.height) / info.width }))
  const places = placeIncoming(store, sizes, landing, view)
  if (!places.length) return []
  const nodes = brought.map(({ asset, name, info }, i) => {
    const { recipe, width, height } = info
    // Made with a known seed: the picture is what its recipe gives, until the recipe changes.
    const made = recipe && recipe.seed !== null ? { made: { recipe, inputs: [], seed: recipe.seed } } : {}
    const params: ImageParams = {
      name: info.name ?? (recipe && asset !== undefined ? nameFromPrompt(recipe.prompt) : name),
      recipe,
      results: asset === undefined ? [] : [{ asset, width, height, ...made }],
      current: 0,
      size: NODE_SIZE,
      steps: [],
      outputs: {},
    }
    // A ControlNet the file names by its file's name is the choice of that name here; a picture brings no steps.
    return {
      key: String(i),
      type: IMAGE,
      position: places[i],
      params: { ...params, ...choicesNamed(params, store.state.backend, () => null) },
    }
  })
  const outcome = await send('canvas.paste', { nodes, edges: [] })
  if (!outcome.ok) return []
  const ids = (outcome.result as { ids: string[] }).ids
  // A pasted card may not have reached the renderer by the time the command returns. Never feed a different project
  // or replace a line someone else connected while a file was being read.
  if ('into' in landing) {
    if (!(await store.received(documentId, outcome.rev))) return []
    if (!landing.draft) {
      if (replacedLine(store.state.doc, landing.into, landing.role)?.id !== before) toast('输入已更改，图片已导入')
      else for (const id of ids) await connect(store, id, landing.into, landing.role)
    }
  }
  const read = brought.flatMap((b) => (b.info.recipe ? [b.info.recipe] : []))
  const from = [...new Set(brought.flatMap((b) => (b.info.importer ? [b.info.importer] : [])))].join('、')
  const models = new Set(store.state.backend.models.map((m) => m.id))
  // The refs are what no backend here offers; a PiCreation recipe names its model by id instead.
  const missing = read.reduce((n, r) => n + r.refs.length + (r.refs.some((ref) => ref.kind === 'model') || models.has(r.model) ? 0 : 1), 0)
  const unavailable = missing ? `，缺 ${missing} 个模型` : ''
  if (read.length)
    toast(`${brought.length === 1 ? '已读取参数' : `已读取 ${read.length} 张图片的参数`}（${from}）${unreadText(brought)}${unavailable}`)
  return ids
}

/** The most settings the import notice names that the files set and no recipe took; it counts the rest. */
const UNREAD_NAMED = 3

/** What files `brought` set that their recipes do not take, as the import notice says it, after what was read. */
function unreadText(brought: { info: PictureInfo }[]): string {
  const unread = [...new Set(brought.flatMap((b) => b.info.unread ?? []))]
  if (!unread.length) return ''
  const more = unread.length > UNREAD_NAMED ? ` 等 ${unread.length} 项` : ''
  return `，未读取 ${unread.slice(0, UNREAD_NAMED).join('、')}${more}`
}
