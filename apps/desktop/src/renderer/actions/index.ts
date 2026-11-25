/**
 * What the user can do to the project, each as the commands it sends to main. Components call these instead of
 * building commands themselves, so every way to do a thing (button, shortcut, drag) does it the same way.
 */
import {
  defaultRecipe,
  fitRecipe,
  IMAGE,
  nameFromPrompt,
  readImage,
  shownResult,
  stillOf,
  type ImageParams,
  type Recipe,
  type Role,
} from '@picreation/kernel/shared/image'
import { importRecipes, RECIPE_EXTENSION, recipeFile } from '@picreation/kernel/shared/recipe'
import { api } from '../bridge'
import type { Rect } from '../canvas/camera'
import { besides, bounds, nodeRect, placeAround } from '../canvas/geometry'
import type { Source } from '../canvas/incoming'
import { FRAME, type FrameParams } from '@picreation/kernel/shared/frame'
import { assetUrl, type PictureInfo, type RecipeSource } from '@picreation/kernel/shared/api'
import { pickPath, shell } from '../shell'
import type { Store } from '../store'
import { toast } from '../toast'
import { runAsked, withinBudget, type Job } from './budget'
import { connect, createdId, failed, send } from './commands'

export {
  connect,
  disconnect,
  failed,
  like,
  move,
  paste,
  redo,
  remove,
  rename,
  rewire,
  setCurrent,
  setRecipe,
  setSteps,
  undo,
} from './commands'
export { run, runSteps } from './budget'
export { components, downloads, library, models } from './library'

/** A new picture's width on the canvas, in world units. */
export const NODE_SIZE = 260

/** Asks for a project folder and opens it; the page loads anew with it. */
export async function openProject(): Promise<void> {
  const dir = await pickPath('folder', '打开项目')
  if (dir) await api.openProject(dir)
}

/** Asks for a new folder for new projects; returns it, or null when the user cancels. */
export async function moveProjects(): Promise<string | null> {
  const dir = await pickPath('folder', '新项目放在哪里')
  return dir && api.moveProjects(dir)
}

/** Asks for a plugin folder or archive and installs it; returns its name, or null when the user cancels. */
export async function installPlugin(kind: 'folder' | 'archive'): Promise<string | null> {
  const source =
    kind === 'archive' ? await pickPath('file', '选择插件压缩包', ['zip', 'tgz', 'gz']) : await pickPath('folder', '选择插件文件夹')
  return source && api.installPlugin(source)
}

/** The recipe a new picture starts from, with the user's defaults and the active backend's choices. */
export const newRecipe = (store: Store, prompt = ''): Recipe => defaultRecipe(store.state.settings, store.state.backend, prompt)

/** A picture not made yet: where its middle will be, its recipe, and the pictures that will feed it. */
export interface Draft {
  at: { x: number; y: number }
  recipe: Recipe
  inputs: { from: string; role: Role }[]
  /** Other models to make it with too, each into a picture of its own. */
  also?: ModelPick[]
}

/** Adds the drafted picture with its inputs and, when `start`, starts making it. */
export async function createPicture(store: Store, draft: Draft, start: boolean): Promise<string | null> {
  const { recipe, at } = draft
  const h = (NODE_SIZE * recipe.height) / recipe.width
  const params: ImageParams = {
    name: nameFromPrompt(recipe.prompt),
    recipe,
    results: [],
    current: 0,
    size: NODE_SIZE,
    steps: [],
    outputs: {},
  }
  const id = createdId(await send('node.create', { type: IMAGE, position: { x: at.x - NODE_SIZE / 2, y: at.y - h / 2 }, params }))
  if (!id) return null
  for (const input of draft.inputs) await connect(store, input.from, id, input.role)
  // The store may not have the node yet, so its recipe comes from the draft.
  if (start) await runAsked(store, [{ id, recipe }])
  return id
}

function allRects(store: Store) {
  const { doc } = store.state
  return Object.values(doc.nodes).flatMap((n) => {
    const p = readImage(n)
    return p ? [nodeRect(n, p)] : []
  })
}

/** Makes another picture from the same recipe with a fresh seed, beside the original, and starts it. */
export async function createVariant(store: Store, id: string): Promise<string | null> {
  const node = store.state.doc.nodes[id]
  const p = readImage(node)
  if (!node || !p?.recipe) return null
  const source = nodeRect(node, p)
  const at = besides(source, { w: source.w, h: source.h }, allRects(store))
  const recipe = { ...p.recipe, seed: null }
  const params: ImageParams = {
    name: p.name,
    recipe,
    results: [],
    current: 0,
    size: p.size,
    from: id,
    steps: [],
    outputs: {},
  }
  const created = createdId(await send('node.create', { type: IMAGE, position: at, params }))
  if (created) {
    // A variant takes the same inputs as its original.
    for (const edge of Object.values(store.state.doc.edges)) {
      if (edge.to.node === id) await send('edge.connect', { from: edge.from, to: { node: created, port: edge.to.port } })
    }
    await runAsked(store, [{ id: created, recipe }])
  }
  return created
}

/** A model at one of its tiers, as the model chip offers it. */
export interface ModelPick {
  model: string
  tier: string
}

/** Starts the given pictures; false, said in a toast, when the kernel did not take them. */
const started = (ids: string[]): Promise<boolean> =>
  api.run(ids).then(
    () => true,
    (error: unknown) => {
      failed(error)
      return false
    },
  )

/**
 * Starts picture `id` and, around it, one picture for each of `others` with the same name, inputs and recipe, fitted
 * to that model; the new pictures and their lines are one undo step, so undo never leaves one waiting without its
 * inputs. The budget weighs them all at once, before any is added or run. Returns all their ids, `id` first, or none
 * when the user declined past the budget or a run could not be started.
 */
export async function runWithModels(store: Store, id: string, others: ModelPick[]): Promise<string[]> {
  // A picture just drafted, and the lines into it, may not have reached the page's copy yet.
  await store.caughtUp()
  const node = store.state.doc.nodes[id]
  const p = readImage(node)
  if (!node || !p?.recipe) return []
  const recipe = p.recipe
  const source = nodeRect(node, p)
  const jobs: Job[] = [{ id, recipe }]
  // All are placed before any is added, so each keeps the next out of its place.
  const taken = allRects(store)
  const nodes = others.map((pick, i) => {
    const key = `beside-${i}`
    const fitted = fitRecipe({ ...recipe, ...pick }, store.state.backend)
    jobs.push({ id: key, recipe: fitted, on: id })
    const size = { w: p.size, h: (p.size * fitted.height) / fitted.width }
    const position = besides(source, size, taken)
    taken.push({ ...position, ...size })
    const params: ImageParams = { name: p.name, recipe: fitted, results: [], current: 0, size: p.size, from: id, steps: [], outputs: {} }
    return { key, type: IMAGE, position, params }
  })
  if (!(await withinBudget(store, jobs)) || !(await started([id]))) return []
  const inputs = Object.values(store.state.doc.edges).filter((e) => e.to.node === id)
  const edges = nodes.flatMap(({ key }) => inputs.map((e) => ({ from: e.from.node, to: key, port: e.to.port, fromPort: e.from.port })))
  const outcome = await send('canvas.paste', { nodes, edges })
  if (!outcome.ok) return [id]
  const ids = (outcome.result as { ids: string[] }).ids
  return (await started(ids)) ? [id, ...ids] : []
}

/** The picture formats a project stores. */
const IMPORTABLE = new Set(['image/png', 'image/jpeg', 'image/webp'])

/** A picture as PNG bytes, by drawing it: for formats a project does not store, and for the system clipboard. */
async function pngOf(blob: Blob): Promise<Uint8Array> {
  const bitmap = await createImageBitmap(blob)
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
  const context = canvas.getContext('2d')
  if (!context) throw new Error('无法读取这张图片')
  context.drawImage(bitmap, 0, 0)
  bitmap.close()
  return new Uint8Array(await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer())
}

/** The tools whose recipes a picture file can carry, as the user knows them. */
const SOURCE_NAMES: Record<RecipeSource, string> = { PiCreation: 'PiCreation', A1111: 'A1111 / Forge', ComfyUI: 'ComfyUI' }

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

/** Where pictures brought in go: around a point, or beside picture `into`, feeding it in `role`. */
export type Landing = { at: { x: number; y: number } } | { into: string; role: Role }

/** The top-left corners pictures of `sizes` brought in take: around the point, or to the left of the picture they feed. */
export function placeIncoming(store: Store, sizes: { w: number; h: number }[], landing: Landing, view?: Rect): { x: number; y: number }[] {
  let at = 'at' in landing ? landing.at : null
  if ('into' in landing) {
    const node = store.state.doc.nodes[landing.into]
    const p = readImage(node)
    const r = node && p ? nodeRect(node, p) : null
    // Far enough left that the new picture's bar, wider than the picture, leaves the target's own words clear.
    at = r && { x: r.x - 160 - NODE_SIZE / 2, y: r.y + r.h / 2 }
  }
  return at ? placeAround(sizes, at, allRects(store), view) : []
}

/**
 * Brings pictures in, side by side where `landing` says, clear of the pictures there and inside `view` when there is
 * room, as one undo step. A picture whose file carries its recipe gets it, so it can be made again; one that fails is
 * named and skipped. Returns the new pictures' ids.
 */
export async function importPictures(store: Store, sources: Source[], landing: Landing, view?: Rect): Promise<string[]> {
  const brought: { asset: string; name: string; info: PictureInfo }[] = []
  for (const source of sources) {
    try {
      const { asset, name } = await bring(source)
      brought.push({ asset, name, info: await api.pictureInfo(asset) })
    } catch (error) {
      failed(error)
    }
  }
  if (!brought.length) return []
  const sizes = brought.map(({ info }) => ({ w: NODE_SIZE, h: (NODE_SIZE * info.height) / info.width }))
  const places = placeIncoming(store, sizes, landing, view)
  if (!places.length) return []
  const nodes = brought.map(({ asset, name, info }, i) => {
    const { recipe, width, height } = info
    // Made with a known seed: the picture is what its recipe gives, until the recipe changes.
    const made = recipe && recipe.seed !== null ? { made: { recipe, inputs: [], seed: recipe.seed } } : {}
    const params: ImageParams = {
      name: info.name ?? (recipe ? nameFromPrompt(recipe.prompt) : name),
      recipe,
      results: [{ asset, width, height, ...made }],
      current: 0,
      size: NODE_SIZE,
      steps: [],
      outputs: {},
    }
    return { key: String(i), type: IMAGE, position: places[i], params }
  })
  const outcome = await send('canvas.paste', { nodes, edges: [] })
  if (!outcome.ok) return []
  const ids = (outcome.result as { ids: string[] }).ids
  if ('into' in landing) for (const id of ids) await connect(store, id, landing.into, landing.role)
  const read = brought.flatMap((b) => (b.info.recipe ? [b.info.recipe] : []))
  const from = [...new Set(brought.flatMap((b) => (b.info.source ? [SOURCE_NAMES[b.info.source]] : [])))].join('、')
  const models = new Set(store.state.backend.models.map((m) => m.id))
  const missing = read.filter((r) => !models.has(r.model)).length
  const unavailable = missing ? `，${read.length === 1 ? '' : `其中 ${missing} 张`}所用的模型在当前后端不可用` : ''
  if (read.length) toast(`${brought.length === 1 ? '已读取配方' : `已读取 ${read.length} 张图的配方`}（来源：${from}）${unavailable}`)
  return ids
}

/** Puts the given pictures in a new frame around them, named after how many frames there are. */
export async function group(store: Store, rects: { x: number; y: number; w: number; h: number }[]): Promise<string | null> {
  const box = bounds(rects)
  if (!box) return null
  const pad = 40
  const count = Object.values(store.state.doc.nodes).filter((n) => n.type === FRAME).length
  const params: FrameParams = { name: `分组 ${count + 1}`, w: box.w + pad * 2, h: box.h + pad * 2, collapsed: false }
  return createdId(await send('node.create', { type: FRAME, position: { x: box.x - pad, y: box.y - pad }, params }))
}

export const setFrame = (id: string, params: Partial<FrameParams>) => send('node.setParams', { id, params })

/** Hands the user a file: a browser downloads it, the desktop app asks where to save it. */
export function download(url: string, name = ''): void {
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.click()
}

/** Saves the recipes of the pictures among `ids` as a recipe file; imported pictures have none and are left out. */
export function exportRecipeFile(store: Store, ids: string[]): void {
  const { doc, backend, project } = store.state
  const file = recipeFile(doc, ids, backend.models)
  if (!file) {
    toast('所选的图都是导入的图，没有配方可导出')
    return
  }
  const url = URL.createObjectURL(new Blob([JSON.stringify(file, null, 2)], { type: 'application/json' }))
  download(url, `${file.pictures.length === 1 ? (file.pictures[0]?.name ?? '') : project.name}${RECIPE_EXTENSION}`)
  // The download has its own copy once it starts; the address is only needed until then.
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
  toast(`已导出 ${file.pictures.length} 张图的配方`)
}

/** Lets the user choose one file; null when they cancel. In the desktop app the chooser is the system's own. */
function chooseFile(accept: string): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = accept
    input.addEventListener('change', () => resolve(input.files?.[0] ?? null))
    input.addEventListener('cancel', () => resolve(null))
    input.click()
  })
}

/**
 * Adds the pictures of a recipe file's `text` centred on `at`, not made yet, with the lines among them, as one undo
 * step. A model the backend does not have is kept and shows as unavailable on its picture. Returns the new pictures' ids.
 */
export async function pasteRecipes(store: Store, text: string, at: { x: number; y: number }): Promise<string[]> {
  const plan = importRecipes(text, at)
  if (typeof plan === 'string') {
    toast(plan)
    return []
  }
  const outcome = await send('canvas.paste', plan)
  if (!outcome.ok) return []
  const models = new Set(store.state.backend.models.map((m) => m.id))
  const missing = plan.nodes.filter((n) => n.params.recipe && !models.has(n.params.recipe.model)).length
  const count = plan.nodes.length
  toast(missing ? `已导入 ${count} 张图的配方，其中 ${missing} 张所用的模型在当前后端不可用。` : `已导入 ${count} 张图的配方，尚未生成。`)
  return (outcome.result as { ids: string[] }).ids
}

/** Asks for a recipe file and adds its pictures centred on `at` as `pasteRecipes` does. */
export async function importRecipeFile(store: Store, at: { x: number; y: number }): Promise<string[]> {
  const file = await chooseFile(`${RECIPE_EXTENSION},.json,application/json`)
  return file ? pasteRecipes(store, await file.text(), at) : []
}

/**
 * Puts picture `id`'s image, as it shows, on the system clipboard as a PNG for other apps, with `text` beside it: through
 * the desktop app's shell, or where a browser allows a page to write pictures.
 */
export async function copyImage(store: Store, id: string, text: string): Promise<void> {
  const p = readImage(store.state.doc.nodes[id])
  const shown = p && shownResult(p)
  // A video goes on the clipboard as its poster, the picture other apps can take.
  const still = shown && stillOf(shown)
  if (!still) return
  const png = fetch(assetUrl(still)).then(async (res) => pngOf(await res.blob()))
  if (shell) return shell.copyImage(await png, text)
  // Without a secure origin (a kernel reached over the network by its address) the browser keeps the clipboard to text.
  if (!navigator.clipboard?.write) return
  // The picture is handed over as a promise, so the write starts while the copy still counts as the user's.
  const item = new ClipboardItem({
    'image/png': png.then((b) => new Blob([b as Uint8Array<ArrayBuffer>], { type: 'image/png' })),
    'text/plain': new Blob([text], { type: 'text/plain' }),
  })
  await navigator.clipboard.write([item])
}
