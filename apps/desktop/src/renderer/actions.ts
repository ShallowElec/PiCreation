/**
 * What the user can do to the project, each as the commands it sends to main. Components call these instead of
 * building commands themselves, so every way to do a thing (button, shortcut, drag) does it the same way.
 */
import type { Outcome } from '@picreation/core'
import {
  connectBlocker,
  defaultRecipe,
  fitRecipe,
  IMAGE,
  nameFromPrompt,
  OUT,
  pastBudget,
  projectCost,
  readImage,
  shownResult,
  stillOf,
  type ImageParams,
  type Recipe,
  type Role,
} from '@picreation/kernel/shared/image'
import { importRecipes, RECIPE_EXTENSION, recipeFile } from '@picreation/kernel/shared/recipe'
import type { Step } from '@picreation/kernel/shared/steps'
import { api } from './bridge'
import { assetsOf, placed, type Copied } from './canvas/clipboard'
import type { Rect } from './canvas/camera'
import { besides, bounds, nodeRect, placeAround } from './canvas/geometry'
import type { Source } from './canvas/incoming'
import { FRAME, type FrameParams } from '@picreation/kernel/shared/frame'
import type { ComponentId, ModelCard } from '@picreation/plugin-api'
import { assetUrl, type LibraryMethod, type PictureInfo, type RecipeSource } from '@picreation/kernel/shared/api'
import type { NetSettings } from '@picreation/kernel/shared/models'
import { money } from './labels'
import { pickPath, pickPaths, shell } from './shell'
import { noteSent, type Store } from './store'
import { toast } from './toast'

/** A new picture's width on the canvas, in world units. */
export const NODE_SIZE = 260

/** A failure in words for the user; the core's own messages are for developers and stay in the log. */
function explain(outcome: Extract<Outcome, { ok: false }>): string {
  if (outcome.code === 'invalid_args' && outcome.message.startsWith('图的参数不对')) return outcome.message
  if (outcome.code === 'stale') return '项目刚被改过，请再试一次'
  console.warn('[command]', outcome.code, outcome.message)
  return '没做成，这一步没有生效'
}

/** Says why a call to the kernel or the shell failed, without Electron's "Error invoking remote method" wrapping. */
export function failed(error: unknown): void {
  console.error(error)
  const text = error instanceof Error ? error.message : String(error)
  toast(text.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''))
}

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

async function send(command: string, args: unknown): Promise<Outcome> {
  const outcome = await api.execute({ command, args }).catch((error: unknown) => {
    failed(error)
    return { ok: false, code: 'failed', message: String(error), rev: -1 } as const
  })
  if (!outcome.ok && outcome.rev >= 0) toast(explain(outcome))
  noteSent(outcome.rev)
  return outcome
}

const createdId = (outcome: Outcome): string | null => {
  if (!outcome.ok) return null
  const result = outcome.result as { id?: unknown }
  return typeof result.id === 'string' ? result.id : null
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

export async function connect(store: Store, from: string, to: string, role: Role): Promise<void> {
  const blocker = connectBlocker(store.state.doc, from, to, role, store.state.backend)
  if (blocker) {
    toast(blocker)
    return
  }
  await send('edge.connect', { from: { node: from, port: OUT }, to: { node: to, port: role } })
}

export const disconnect = (edge: string) => send('edge.disconnect', { id: edge })

/** Likes (or unlikes) the current result of each of these pictures, as one undo step. */
export async function like(store: Store, ids: string[], liked: boolean): Promise<void> {
  const items = ids.flatMap((id) => {
    const p = readImage(store.state.doc.nodes[id])
    return p?.results[p.current] ? [{ id, index: p.current }] : []
  })
  if (items.length) await send('image.like', { items, liked })
}

/** Replaces picture `id`'s edit steps: adding, changing, moving, turning off and removing one all come here. */
export async function setSteps(store: Store, id: string, steps: Step[]): Promise<void> {
  if (!readImage(store.state.doc.nodes[id])) return
  await send('image.setSteps', { id, steps })
}

/**
 * Runs picture `id`'s edit steps that are out of date, in order; it shows in the runs like making a picture. When what
 * they would cost takes the project past the budget, the user is asked first and may go ahead.
 */
export async function runSteps(store: Store, id: string): Promise<void> {
  if (await withinBudget(store, [], id)) await api.runSteps(id).catch(failed)
}

/** Moves line `edge` to arrive at picture `to` in `role`; the picture it comes from stays. */
export async function rewire(store: Store, edge: string, to: string, role: Role): Promise<void> {
  const from = store.state.doc.edges[edge]?.from.node
  if (!from) return
  const blocker = connectBlocker(store.state.doc, from, to, role, store.state.backend, edge)
  if (blocker) {
    toast(blocker)
    return
  }
  await send('edge.rewire', { id: edge, to: { node: to, port: role } })
}

export async function setRecipe(store: Store, id: string, patch: Partial<Recipe>): Promise<void> {
  const p = readImage(store.state.doc.nodes[id])
  if (!p?.recipe) return
  if (Object.entries(patch).every(([k, v]) => JSON.stringify(p.recipe?.[k as keyof Recipe]) === JSON.stringify(v))) return
  // Only the fields that changed go to main, which merges them into its own copy of the recipe.
  const args: { id: string; recipe: Partial<Recipe>; name?: string } = { id, recipe: patch }
  // The name follows the description until the user names the picture.
  if (patch.prompt !== undefined && p.name === nameFromPrompt(p.recipe.prompt)) args.name = nameFromPrompt(patch.prompt)
  await send('image.setRecipe', args)
}

/**
 * Pastes copied pictures centred on `at`, as one undoable step; pictures copied from another project bring their files
 * over first. Returns the new pictures' ids.
 */
export async function paste(store: Store, copied: Copied, at: { x: number; y: number }): Promise<string[]> {
  if (copied.project !== store.state.project.dir) {
    const missing = await api.adoptAssets(copied.project, assetsOf(copied)).catch((error: unknown) => {
      failed(error)
      return null
    })
    if (missing === null) return []
    if (missing.length) toast(`有 ${missing.length} 张图在原来的项目里找不到了，粘贴过来会是空的`)
  }
  const outcome = await send('canvas.paste', { nodes: placed(copied, at), edges: copied.edges })
  return outcome.ok ? ((outcome.result as { ids: string[] }).ids ?? []) : []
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

export const setCurrent = (id: string, index: number) => send('node.setParams', { id, params: { current: index } })
export const rename = (id: string, name: string) => send('node.setParams', { id, params: { name } })
export const move = (moves: { id: string; position: { x: number; y: number } }[]) => send('node.move', { moves })
export const remove = (ids: string[]) => send('node.delete', { ids })

/**
 * Starts the given pictures; imported ones are skipped, since there is nothing to make. When what they would cost takes
 * the project past the budget, the user is asked first and may go ahead.
 */
export async function run(store: Store, ids: string[]): Promise<void> {
  const runnable = ids.flatMap((id) => {
    const recipe = readImage(store.state.doc.nodes[id])?.recipe
    return recipe ? [{ id, recipe }] : []
  })
  if (runnable.length) await runAsked(store, runnable)
}

async function runAsked(store: Store, jobs: { id: string; recipe: Recipe }[]): Promise<void> {
  if (await withinBudget(store, jobs)) await api.run(jobs.map((j) => j.id)).catch(failed)
}

/**
 * A picture to run, as the budget weighs it. One not added yet has an id of its own making and is checked `on` the
 * picture whose inputs it will take, with its own recipe.
 */
interface Job {
  id: string
  recipe: Recipe
  on?: string
}

/**
 * Whether runs may start as far as the budget goes: what they, the edit steps of picture `steps`, and the runs already
 * queued or running would cost, on top of what the project has spent. Only models with a price are checked, since a
 * backend's check can take seconds (an engine still loading) and a free run cannot take the spend anywhere.
 */
async function withinBudget(store: Store, jobs: Job[], steps?: string): Promise<boolean> {
  const { budget } = store.state.preferences
  if (!budget) return true
  const { doc, runs, backend } = store.state
  const priced = (recipe: Recipe | null | undefined) => !!backend.models.find((m) => m.id === recipe?.model)?.prices?.length
  // A picture already queued or running is not queued again, so it counts once, as under way.
  const going = [...runs.values()].filter((r) => r.state !== 'failed').map((r) => r.node)
  const fresh = jobs.filter((j) => !going.includes(j.id) && priced(j.recipe))
  // An imported picture's steps draw with the recipe a new picture would get.
  const edited = steps === undefined ? undefined : readImage(doc.nodes[steps])
  const editing = steps !== undefined && !going.includes(steps) && !!edited && priced(edited.recipe ?? newRecipe(store))
  if (!fresh.length && !editing) return true
  const under = going.flatMap((id): Job[] => {
    const recipe = readImage(doc.nodes[id])?.recipe
    return recipe && priced(recipe) ? [{ id, recipe }] : []
  })
  const estimate = await Promise.all(
    [...fresh, ...under].map(async ({ id, recipe, on }) => {
      // A check that cannot be made adds nothing; the run itself reports what goes wrong.
      const cost = await api.check(on ?? id, on ? recipe : undefined).then(
        (c) => c.cost,
        () => undefined,
      )
      // A run of several makes each with a request of its own.
      return cost ? [{ ...cost, amount: cost.amount * recipe.count }] : []
    }),
  )
  const stepsCost = editing ? await api.stepsCost(steps).catch(() => []) : []
  const total = pastBudget(budget, projectCost(store.state.doc), [...estimate.flat(), ...stepsCost])
  const verb = editing && !fresh.length ? '运行' : '生成'
  return !total || confirm(`${verb}后，本项目的花费预计达到 ${money(total)}，超出预算 ${money(budget)}。仍要${verb}吗？`)
}

/**
 * What the user can do in the active backend's library; its state comes with the backend (`state.backend.library`).
 * Failures are said in a toast.
 */
const libraryCall = (method: LibraryMethod, args: unknown[] = []) => api.libraryCall(method, args).catch(failed)
export const library = {
  download: (id: string) => libraryCall('download', [id]),
  cancel: (id: string) => libraryCall('cancel', [id]),
  remove: (id: string) => libraryCall('remove', [id]),
  use: (id: string) => libraryCall('use', [id]),
  refresh: () => libraryCall('refresh'),
}

/** The app's model library (`state.models`). Failures are said in a toast. `importPaths` asks for the files or folders first. */
export const models = {
  import: (paths: string[]) => api.importModels(paths).catch(failed),
  importPaths: async (kind: 'file' | 'folder') => {
    const paths = await pickPaths(kind, kind === 'file' ? '导入模型文件' : '导入模型文件夹').catch((error: unknown) => (failed(error), []))
    if (paths.length) await api.importModels(paths).catch(failed)
  },
  forget: (path: string) => api.forgetModels(path).catch(failed),
  remove: (id: string) => api.removeModel(id).catch(failed),
  setCard: (id: string, card: Partial<ModelCard>) => api.setModelCard(id, card).catch(failed),
  rescan: (tools = false) => api.rescanModels(tools).catch(failed),
}

/** The download queue (`state.downloads`). Failures are said in a toast. */
export const downloads = {
  pause: (id: string) => api.pauseDownload(id).catch(failed),
  resume: (id: string) => api.resumeDownload(id).catch(failed),
  cancel: (id: string) => api.cancelDownload(id).catch(failed),
  clear: () => api.clearDownloads().catch(failed),
  save: (net: NetSettings) => api.saveNetSettings(net).catch(failed),
}

/** The runtimes the app provides to plugins; their state is `state.components`. Failures are said in a toast. */
export const components = {
  install: (id: ComponentId) => api.componentInstall(id).catch(failed),
  remove: (id: ComponentId) => api.componentRemove(id).catch(failed),
  check: () => api.componentCheck().catch(failed),
}

export async function undo(): Promise<void> {
  const outcome = await api.undo().catch(failed)
  if (outcome && !outcome.ok && outcome.code !== 'nothing_to_undo') toast(explain(outcome))
}

export async function redo(): Promise<void> {
  const outcome = await api.redo().catch(failed)
  if (outcome && !outcome.ok && outcome.code !== 'nothing_to_redo') toast(explain(outcome))
}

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
