/**
 * Bringing pictures in from files, the clipboard or the web, each with the recipe its file carries, and workflow files,
 * each a card with the recipe it carries and nothing made yet.
 */
import { equal } from '@picreation/core'
import {
  IMAGE,
  nameFromPrompt,
  OUT,
  readImage,
  replacedLine,
  shownResult,
  type ImageParams,
  type Recipe,
  type Role,
} from '@picreation/kernel/shared/image'
import { relabelled } from '@picreation/kernel/shared/aiLabel'
import type { Drawing } from '@picreation/kernel/shared/drawing'
import type { Worded } from '@picreation/kernel/shared/reason'
import type { PictureInfo } from '@picreation/kernel/shared/api'
import type { StudioMedia } from '@picreation/kernel/shared/studio'
import { SOURCE_BYTES, SOURCE_TOO_LARGE } from '@picreation/kernel/shared/calls/assets'
import { choicesNamed } from '@picreation/kernel/shared/exported'
import { api, randomId } from '../bridge'
import { cardsSaved } from '../film/project'
import type { Rect } from '../canvas/camera'
import { bounds, nodeRect, placeAround } from '../canvas/geometry'
import type { Source } from '../canvas/incoming'
import { holds, personOf, type Store } from '../store'
import { toast } from '../toast'
import { allRects, begin, came, type Begun } from './added'
import { chooseFile } from './files'
import { connect, failed, remove, send, worded } from './commands'
import { NODE_SIZE, type Draft } from './image'

/** The picture formats a project stores. */
const IMPORTABLE = new Set(['image/png', 'image/jpeg', 'image/webp'])

/**
 * A picture as PNG bytes, by drawing it: for formats a project does not store, and for the system clipboard. Of what its
 * file says, the AI label alone stays.
 */
export async function pngOf(blob: Blob): Promise<Uint8Array> {
  const bitmap = await createImageBitmap(blob).catch((cause: unknown) => {
    throw new Error('无法读取这张图片', { cause })
  })
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
  const context = canvas.getContext('2d')
  if (!context) throw new Error('无法读取这张图片')
  context.drawImage(bitmap, 0, 0)
  bitmap.close()
  const bytes = async (b: Blob) => new Uint8Array(await b.arrayBuffer())
  return relabelled(await bytes(await canvas.convertToBlob({ type: 'image/png' })), await bytes(blob))
}

/** The name of a picture brought in: what its file or address suggests. */
function nameOf(source: Source): string {
  if ('file' in source) {
    // A picture pasted from the clipboard comes as "image.png", which says nothing.
    const stem = source.file.name.replace(/\.[^.]+$/, '')
    return stem && stem !== 'image' ? stem : '导入的图'
  }
  if (dataUrl(source.url) !== undefined) return '导入的图'
  try {
    return decodeURIComponent(new URL(source.url).pathname.split('/').pop() ?? '').replace(/\.[^.]+$/, '') || '网页图片'
  } catch {
    return '网页图片' // An address may hold bytes that are no text; it names nothing then, and is fetched all the same.
  }
}

/** Stores one picture brought in and returns its asset. */
async function bring(source: Source): Promise<string> {
  if ('file' in source) {
    const { file } = source
    return api.importImage(IMPORTABLE.has(file.type) ? new Uint8Array(await file.arrayBuffer()) : await pngOf(file))
  }
  const { url } = source
  if (dataUrl(url) === undefined) return api.importUrl(url)
  const type = url.slice(5, url.indexOf(';'))
  const bytes = Uint8Array.from(atob(url.slice(url.indexOf(',') + 1).replace(/\s/g, '')), (c) => c.charCodeAt(0))
  return api.importImage(IMPORTABLE.has(type) ? bytes : await pngOf(new Blob([bytes])))
}

/** Asks for a file to put in the place of imported picture `id` (`image.replace`), and says what keeps it out. */
export async function replacePicture(store: Store, id: string): Promise<void> {
  if (!holds(store.state, 'edit')) return
  const documentId = store.state.documentId
  const file = await chooseFile('.png,.jpg,.jpeg,.webp')
  if (!file || !holds(store.state, 'edit') || store.state.documentId !== documentId) return
  try {
    const asset = await bring({ file })
    const { width, height } = await api.pictureInfo(asset)
    // Another project may have been opened while the file was read: the kernel refuses a command for this one then.
    await send('image.replace', { id, asset, width, height }, { store, documentId })
  } catch (error) {
    failed(error)
  }
}

/** `url` when it is a picture in itself, which the page can show as it is. */
const dataUrl = (url: string): string | undefined => (url.startsWith('data:') ? url : undefined)

/** Whether `file` is JSON, such as a workflow: by its type, or by its name where the system gives it none. */
const isJson = (file: File): boolean => file.type === 'application/json' || file.name.toLowerCase().endsWith('.json')
const timed = (file: File) => {
  if (file.type.startsWith('video/') || /\.(mp4|webm)$/i.test(file.name)) return 'video'
  if (/\.(wav|mp3)$/i.test(file.name) || /^audio\/(?:mpeg|x-wav|wav)$/i.test(file.type)) return 'audio'
}

/** Why `source` is not for the canvas, as far as its type and size say, which needs no card to tell; null when it may be. */
function unfit(source: Source, landing: Landing): string | null {
  if (!('file' in source)) return null
  const { file } = source
  // Said before the file is read, since the kernel refuses it anyway.
  if (isJson(file)) return file.size > SOURCE_BYTES ? SOURCE_TOO_LARGE : null
  const kind = timed(file)
  if (kind) return 'into' in landing ? `${kind === 'video' ? '视频' : '音频'}不能接到图片端口，请将它放到空白画布上` : null
  return file.type.startsWith('image/') ? null : `「${file.name}」不是图片，没有导入`
}

/** What the kernel keeps of something brought in: a stored picture with what its file says, or a workflow, not made yet. */
interface Brought {
  asset?: string
  media?: StudioMedia
  name: string
  info: PictureInfo
}

/**
 * The card a JSON file brings: the recipe its importer reads, named as the importer says, else as the file is; null when
 * no importer reads one.
 */
async function workflow(file: File): Promise<Brought | null> {
  const found = await api.jsonRecipe(file.name, await file.text())
  if (!found) return null
  const { recipe, importer, name, unread } = found
  return {
    name: name ?? (file.name.replace(/\.[^.]+$/, '') || nameFromPrompt(recipe.prompt)),
    info: { width: recipe.width, height: recipe.height, recipe, importer, ...(unread ? { unread } : {}) },
  }
}

/**
 * A file being brought in, or a picture at an address, on the card that shows it from the drop until its picture stands
 * there, or that says why it does not.
 */
export interface Arriving {
  key: string
  name: string
  /** Where its picture goes. Until its shape is known it is 4:3, as the glow of the drag was: most are wider than tall. */
  rect: Rect
  /** The address the page itself has it at; none for what only the kernel can read, as one on the web or a workflow. */
  src?: string | undefined
  /** How large the page finds it to be, in pixels. */
  shape?: Shape
  /** The kernel was asked to put it on the canvas: a picture that stands in its place is it. */
  asked?: boolean
  begun?: Begun | undefined
  /** Why it did not come in, and what tries again where that may help. */
  notMade?: (Worded & { retry?(): void }) | undefined
}

type Shape = { width: number; height: number }

/** The size of the card of a picture of `width` × `height`. */
const sizeOf = ({ width, height }: Shape) => ({ w: NODE_SIZE, h: (NODE_SIZE * height) / width })

/** Changes the cards `keys` of files being brought in. */
const change = (store: Store, keys: ReadonlySet<string>, patch: Partial<Arriving>) =>
  store.set({ arriving: store.state.arriving.map((a) => (keys.has(a.key) ? { ...a, ...patch } : a)) })

/**
 * The pictures brought in here that the page still has in memory, by asset, for their cards on the canvas to show until
 * they have them from the kernel (`seenFromKernel`): without, each would go blank as it takes its waiting card's place.
 */
const memory = new Map<string, string>()

/** Where the page has picture `asset` in memory, if it was brought in here a moment ago. */
export const inMemory = (asset: string | undefined): string | undefined => (asset === undefined ? undefined : memory.get(asset))

/** The page shows `asset` as the kernel serves it, so what it kept of the file can go. */
export function seenFromKernel(asset: string): void {
  const src = memory.get(asset)
  if (src === undefined) return
  memory.delete(asset)
  URL.revokeObjectURL(src)
}

/** Takes the cards `keys` of files being brought in off the canvas, with what the page keeps only for them. */
function leave(store: Store, keys: ReadonlySet<string>): void {
  const kept = new Set(memory.values())
  for (const { key, src } of store.state.arriving) if (keys.has(key) && src && !kept.has(src)) URL.revokeObjectURL(src)
  store.set({ arriving: store.state.arriving.filter((a) => !keys.has(a.key)) })
}

/** Gives up a file that did not come in. */
export const giveUp = (store: Store, key: string): void => leave(store, new Set([key]))

/** How large the picture at `src` is as the page draws it, or null when it cannot. */
const shapeOf = (src: string): Promise<Shape | null> =>
  new Promise((resolve) => {
    const image = new Image()
    image.onload = () => {
      const { naturalWidth: width, naturalHeight: height } = image
      resolve(width && height ? { width, height } : null)
    }
    image.onerror = () => resolve(null)
    image.src = src
  })

/**
 * Has the cards `keys` take the shapes now known of them, `shapes`: where that changes one, they go together around
 * where they are, clear of the others on the canvas.
 */
function reshape(store: Store, keys: ReadonlySet<string>, shapes: ReadonlyMap<string, Shape>, view?: Rect): void {
  const own = store.state.arriving.filter((a) => keys.has(a.key))
  const sizes = own.map(({ key, rect }) => {
    const shape = shapes.get(key)
    return shape ? sizeOf(shape) : { w: rect.w, h: rect.h }
  })
  const around = bounds(own.map((a) => a.rect))
  if (!around || own.every((a, i) => a.rect.h === sizes[i]?.h)) return
  const others = allRects(store).filter((r) => !own.some((a) => a.rect === r))
  const places = placeAround(sizes, { x: around.x + around.w / 2, y: around.y + around.h / 2 }, others, view)
  own.forEach(({ key, rect }, i) => change(store, new Set([key]), { rect: { ...rect, ...sizes[i], ...places[i] } }))
}

/** Has the cards of `batch` take the shapes the page finds their pictures to have, all at once; one it cannot draw shows none. */
async function measure(store: Store, batch: readonly Arriving[], view?: Rect): Promise<void> {
  const found = await Promise.all(batch.map(async ({ key, src }) => ({ key, src, shape: src === undefined ? null : await shapeOf(src) })))
  const shapes = new Map<string, Shape>()
  for (const { key, src, shape } of found) {
    if (src === undefined) continue
    if (shape) shapes.set(key, shape)
    else URL.revokeObjectURL(src)
    change(store, new Set([key]), shape ? { shape } : { src: undefined })
  }
  // Asked for by now, their places are the kernel's too.
  if (!store.state.arriving.some((a) => a.asked && shapes.has(a.key))) reshape(store, new Set(batch.map((a) => a.key)), shapes, view)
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

/** A drawn control map is project media, not the photo used to trace it. Replacing it never edits the original. */
export async function applyMap(
  store: Store,
  target: string | { draft: Draft; rect: Rect; change(update: (draft: Draft) => Draft): void },
  recipe: Recipe,
  previous: { key: string; still: string | undefined } | undefined,
  file: File,
  control: Recipe['control'],
  drawing?: Drawing,
): Promise<void> {
  const operation = store.operation()
  const { width, height, model } = recipe
  const current = (other: Recipe | null | undefined) =>
    other?.model === model && other.width === width && other.height === height && equal(other.control, recipe.control)
  const changed = '卡片或构图已更改，请重新打开构图工具'
  const check = () => {
    if (!operation.here() || !store.state.online || !holds(store.state, 'edit')) throw new Error('页面、连接或编辑权限已更改，未应用构图')
    if (typeof target !== 'string') return
    const { doc } = store.state
    const line = replacedLine(doc, target, 'control')
    const source = line && readImage(doc.nodes[line.from.node])
    if (
      !current(readImage(doc.nodes[target])?.recipe) ||
      line?.id !== previous?.key ||
      (source ? shownResult(source)?.asset : undefined) !== previous?.still
    )
      throw new Error(changed)
  }
  if (typeof target === 'string') await cardsSaved(store, [target])
  const bytes = new Uint8Array(await file.arrayBuffer())
  check()
  const asset = await api.importImage(bytes)
  check()
  const landing: Landing =
    typeof target === 'string' ? { into: target, role: 'control' } : { into: 'draft', role: 'control', draft: target.rect }
  const [position] = placeIncoming(store, [{ w: NODE_SIZE, h: (NODE_SIZE * height) / width }], landing)
  if (!position) throw new Error(changed)
  const params: ImageParams = {
    name: file.name.replace(/\.png$/i, ''),
    recipe: null,
    results: [{ asset, width, height, ...(drawing && { drawing }) }],
    current: 0,
    size: NODE_SIZE,
    steps: [],
    outputs: {},
  }
  const key = randomId()
  const nodes = [{ key, type: IMAGE, position, params }]
  const edges =
    typeof target === 'string'
      ? [{ from: key, fromPort: OUT, to: target, port: 'control', control, ...(previous && { replace: previous.key }) }]
      : []
  let problem: string | undefined
  const outcome = await send('canvas.paste', { nodes, edges }, { ...store.operation(), id: key, refused: (why) => (problem = why.message) })
  if (!outcome.ok) throw new Error(problem ?? changed)
  if (typeof target === 'string') return
  await store.caughtUp()
  if (!operation.here()) return
  const {
    ids: [from],
  } = outcome.result as { ids: [string] }
  target.change((d) => {
    if (d.at !== target.draft.at || d.inputs !== target.draft.inputs || !current(d.recipe) || !store.state.doc.nodes[from]) {
      toast('草稿已更改，未连接新构图')
      return d
    }
    return { ...d, recipe: { ...d.recipe, control }, inputs: [...d.inputs.filter((i) => i.role !== 'control'), { from, role: 'control' }] }
  })
}

/**
 * Brings pictures in, side by side where `landing` says, clear of the pictures there and inside `view` when there is
 * room, as one undo step. Each stands there on a card from the start, as the page itself shows its file (`Arriving`).
 * A picture whose file carries its recipe gets it, so it can be made again. One that fails says why on its card and
 * keeps none of the others back; asked for again there, what it brings is handed to `again`. A JSON file, such as a
 * workflow, is a card with the recipe it carries, still to be made. Returns the new cards' ids.
 */
export async function importPictures(
  store: Store,
  sources: Source[],
  landing: Landing,
  view?: Rect,
  again: (made: Promise<string[]>) => void = () => undefined,
): Promise<string[]> {
  const { project, doc } = store.state
  const person = personOf(store.state)
  // The same person's files still belong here after a kernel restart, even with a new document id.
  const sameProject = () => store.state.project.dir === project.dir && personOf(store.state) === person
  const before = 'into' in landing && !landing.draft ? replacedLine(doc, landing.into, landing.role)?.id : undefined
  const fit = sources.filter((source) => {
    const why = unfit(source, landing)
    if (why) toast(why)
    return !why
  })
  let begun = begin(store)
  const size = { w: NODE_SIZE, h: NODE_SIZE * 0.75 }
  const places = placeIncoming(store, new Array<typeof size>(fit.length).fill(size), landing, view)
  if (!places.length) return []
  const files = fit.map((source, i) => {
    const file = 'file' in source ? source.file : undefined
    const src = 'url' in source ? dataUrl(source.url) : file && !isJson(file) && !timed(file) ? URL.createObjectURL(file) : undefined
    return { source, card: { key: randomId(), name: nameOf(source), rect: { ...places[i]!, ...size }, src, begun } }
  })
  store.set({ arriving: [...store.state.arriving, ...files.map((f) => f.card)] })
  void measure(
    store,
    files.map((f) => f.card),
    view,
  )

  type Dropped = (typeof files)[number]
  const keysOf = (these: readonly Dropped[]) => new Set(these.map((f) => f.card.key))
  const waiting = ({ card }: Dropped) => store.state.arriving.some((a) => a.key === card.key)
  /** Has the cards of `these` say why they did not come in; 重试 on one asks again for all of them not closed since. */
  const refuse = (these: readonly Dropped[], why: Worded, retry: () => Promise<string[]>) => {
    const anew = () => {
      begun = begin(store)
      change(store, keysOf(these), { begun })
      again(retry())
    }
    change(store, keysOf(these), { notMade: { ...why, retry: anew } })
  }

  /** Puts files read, `brought`, on the canvas in one step, asked for as `id`, or asked for `again`. */
  const paste = async (brought: readonly (Brought & { file: Dropped; node: object })[], id: string, again = false): Promise<string[]> => {
    const stored = brought.map((b) => b.file)
    const closed = stored.map((file) => !waiting(file))
    const { documentId } = store.state
    /** Asks for those not closed since, as another step. */
    const anew = () =>
      paste(
        brought.filter((b) => waiting(b.file)),
        randomId(),
      )
    /** No answer came, so they may be there all the same. */
    let unheard = false
    change(store, keysOf(stored), { asked: true, notMade: undefined })
    const args = { nodes: brought.map((b) => b.node), edges: [] }
    const outcome = await send('canvas.paste', args, {
      store,
      id,
      // In the same words then, those closed since too, so that nothing comes in twice.
      refused: (why) => refuse(stored, why, () => (unheard ? paste(brought, id, true) : anew())),
    })
    unheard = !outcome.ok && (outcome.rev < 0 || outcome.code === 'unsaved')
    if (!outcome.ok) return []
    const { ids } = outcome.result as { ids: string[] }
    void store.caughtUp().then(() => {
      if (personOf(store.state) !== person) return
      // The answer may be that of the first time, or the kernel have stopped before it had them in the project's file.
      const isOld = again || store.state.documentId !== documentId
      if (isOld && !ids.some((made) => store.state.doc.nodes[made])) return refuse(stored, { message: '图片已被删除，请重试' }, anew)
      leave(store, keysOf(stored))
      const unwanted = ids.filter((_, i) => closed[i])
      if (unwanted.length) void remove(store, unwanted)
    })
    // A pasted card may not have reached the renderer by the time the command returns. Never feed a different project
    // or replace a line someone else connected while a file was being read.
    if ('into' in landing) {
      await store.caughtUp()
      if (!sameProject()) return []
      if (!landing.draft) {
        if (replacedLine(store.state.doc, landing.into, landing.role)?.id !== before) toast('输入已更改，图片已导入')
        else for (const added of ids) await connect(store, added, landing.into, landing.role)
      }
    }
    void store.caughtUp().then(() => came(store, begun))
    tellRead(store, brought)
    return ids
  }

  /** Reads `some` of the files and puts those that can be read on the canvas. */
  const bringAll = async (some: readonly Dropped[]): Promise<string[]> => {
    change(store, keysOf(some), { notMade: undefined })
    const read: (Brought & { file: Dropped })[] = []
    for (const file of some) {
      const { source, card } = file
      if (!sameProject()) {
        leave(store, keysOf(some))
        return []
      }
      try {
        if ('file' in source && isJson(source.file)) {
          const found = await workflow(source.file)
          if (found) read.push({ file, ...found })
          // Asked again, it is still none.
          else change(store, keysOf([file]), { notMade: { message: '不是 ComfyUI 工作流' } })
        } else if ('file' in source && timed(source.file)) {
          const asset = await api.importMedia(source.file)
          if (!waiting(file) || !sameProject()) continue
          const media = await api.studioMediaInfo(asset)
          if (media.kind !== timed(source.file)) throw new Error('音视频内容与文件格式不符，请检查文件')
          read.push({ file, asset, name: card.name, info: { width: media.width, height: media.height, recipe: null }, media })
        } else {
          const asset = await bring(source)
          read.push({ file, asset, name: card.name, info: await api.pictureInfo(asset) })
        }
      } catch (error) {
        console.error(error)
        refuse([file], worded(error, 'canvas'), () => bringAll([file]))
      }
    }
    // Another project's by now, the canvas gets none of them.
    if (!sameProject()) leave(store, keysOf(some))
    reshape(store, keysOf(some), new Map(read.map((b) => [b.file.card.key, b.info])), view)
    const cards = new Map(store.state.arriving.map((a) => [a.key, a]))
    // None waits here any more once someone else has signed in.
    const brought = read.flatMap((b, i) => {
      const card = cards.get(b.file.card.key)
      if (!card) return []
      const { asset, name, info } = b
      const { recipe, width, height } = info
      if (asset !== undefined && card.src !== undefined && !memory.has(asset)) memory.set(asset, card.src)
      // Made with a known seed: the picture is what its recipe gives, until the recipe changes.
      const made = recipe && recipe.seed !== null ? { made: { recipe, inputs: [], seed: recipe.seed } } : {}
      const params: ImageParams = {
        name: info.name ?? (recipe && asset !== undefined ? nameFromPrompt(recipe.prompt) : name),
        recipe,
        results: b.media ? [b.media] : asset === undefined ? [] : [{ asset, width, height, ...made }],
        current: 0,
        size: NODE_SIZE,
        steps: [],
        outputs: {},
      }
      // A ControlNet the file names by its file's name is the choice of that name here; a picture brings no steps.
      const chosen = { ...params, ...choicesNamed(params, store.state.backend, () => null) }
      return [{ ...b, node: { key: String(i), type: IMAGE, position: { x: card.rect.x, y: card.rect.y }, params: chosen } }]
    })
    return brought.length ? paste(brought, randomId()) : []
  }
  return bringAll(files)
}

/** Says what settings the files `brought` carried, and what they lack here, when any did. */
function tellRead(store: Store, brought: readonly { info: PictureInfo }[]): void {
  const read = brought.flatMap((b) => (b.info.recipe ? [b.info.recipe] : []))
  if (!read.length) return
  const from = [...new Set(brought.flatMap((b) => (b.info.importer ? [b.info.importer] : [])))].join('、')
  const models = new Set(store.state.backend.models.map((m) => m.id))
  // The refs are what no backend here offers; a PiCreation recipe names its model by id instead.
  const missing = read.reduce((n, r) => n + r.refs.length + (r.refs.some((ref) => ref.kind === 'model') || models.has(r.model) ? 0 : 1), 0)
  const unavailable = missing ? `，缺 ${missing} 个模型` : ''
  toast(`${brought.length === 1 ? '已读取参数' : `已读取 ${read.length} 张图片的参数`}（${from}）${unreadText(brought)}${unavailable}`)
}

/** The most settings the import notice names that the files set and no recipe took; it counts the rest. */
const UNREAD_NAMED = 3

/** What files `brought` set that their recipes do not take, as the import notice says it, after what was read. */
function unreadText(brought: readonly { info: PictureInfo }[]): string {
  const unread = [...new Set(brought.flatMap((b) => b.info.unread ?? []))]
  if (!unread.length) return ''
  const more = unread.length > UNREAD_NAMED ? ` 等 ${unread.length} 项` : ''
  return `，未读取 ${unread.slice(0, UNREAD_NAMED).join('、')}${more}`
}
