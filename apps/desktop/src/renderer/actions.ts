/**
 * What the user can do to the project, each as the commands it sends to main. Components call these instead of
 * building commands themselves, so every way to do a thing (button, shortcut, drag) does it the same way.
 */
import type { Outcome } from '@picreation/core'
import { connectBlocker, IMAGE, nameFromPrompt, OUT, readImage, type ImageParams, type Recipe, type Role } from '../shared/image'
import { api } from './bridge'
import { besides, nodeRect } from './canvas/geometry'
import type { Store } from './store'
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

/** Says why a call to main failed, without Electron's "Error invoking remote method" wrapping. */
export function failed(error: unknown): void {
  console.error(error)
  const text = error instanceof Error ? error.message : String(error)
  toast(text.replace(/^Error invoking remote method '[^']+': (Error: )?/, ''))
}

async function send(command: string, args: unknown): Promise<Outcome> {
  const outcome = await api.execute({ command, args }).catch((error: unknown) => {
    failed(error)
    return { ok: false, code: 'failed', message: String(error), rev: -1 } as const
  })
  if (!outcome.ok && outcome.rev >= 0) toast(explain(outcome))
  return outcome
}

const createdId = (outcome: Outcome): string | null => {
  if (!outcome.ok) return null
  const result = outcome.result as { id?: unknown }
  return typeof result.id === 'string' ? result.id : null
}

/** The recipe a new picture starts from: the user's defaults and the backend's first choices. */
export function newRecipe(store: Store, prompt = ''): Recipe {
  const { settings, backend } = store.state
  return {
    prompt,
    negative: '',
    loras: [],
    sampler: backend.samplers[0] ?? 'euler',
    scheduler: backend.schedulers[0] ?? 'normal',
    vae: backend.vaes[0]?.id ?? 'auto',
    clipSkip: 1,
    steps: 28,
    cfg: 4.5,
    seed: null,
    strength: 0.6,
    ...settings,
  }
}

/** A picture not made yet: where its middle will be, its recipe, and the pictures that will feed it. */
export interface Draft {
  at: { x: number; y: number }
  recipe: Recipe
  inputs: { from: string; role: Role }[]
}

/** Adds the drafted picture with its inputs and, when `start`, starts making it. */
export async function createPicture(store: Store, draft: Draft, start: boolean): Promise<string | null> {
  const { recipe, at } = draft
  const h = (NODE_SIZE * recipe.height) / recipe.width
  const params: ImageParams = { name: nameFromPrompt(recipe.prompt), recipe, results: [], current: 0, size: NODE_SIZE }
  const id = createdId(await send('node.create', { type: IMAGE, position: { x: at.x - NODE_SIZE / 2, y: at.y - h / 2 }, params }))
  if (!id) return null
  for (const input of draft.inputs) await connect(store, input.from, id, input.role)
  if (start) await api.run([id]).catch(failed)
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
  const params: ImageParams = { name: p.name, recipe: { ...p.recipe, seed: null }, results: [], current: 0, size: p.size, from: id }
  const created = createdId(await send('node.create', { type: IMAGE, position: at, params }))
  if (created) {
    // A variant takes the same inputs as its original.
    for (const edge of Object.values(store.state.doc.edges)) {
      if (edge.to.node === id) await send('edge.connect', { from: edge.from, to: { node: created, port: edge.to.port } })
    }
    await api.run([created]).catch(failed)
  }
  return created
}

/** The picture formats a project stores. */
const IMPORTABLE = new Set(['image/png', 'image/jpeg', 'image/webp'])

/** Brings picture files in as imported pictures, side by side starting at `at`. A file that fails is named and skipped. */
export async function importFiles(files: File[], at: { x: number; y: number }): Promise<void> {
  let x = at.x
  for (const file of files) {
    if (!IMPORTABLE.has(file.type)) {
      toast(`「${file.name}」不是 PNG、JPEG 或 WebP，没有导入`)
      continue
    }
    try {
      await importOne(file, { x, y: at.y })
      x += NODE_SIZE + 40
    } catch (error) {
      failed(error)
    }
  }
}

async function importOne(file: File, at: { x: number; y: number }): Promise<void> {
  const bytes = new Uint8Array(await file.arrayBuffer())
  const bitmap = await createImageBitmap(new Blob([bytes]))
  const { width, height } = bitmap
  bitmap.close()
  const asset = await api.importImage(bytes)
  const name = file.name.replace(/\.[^.]+$/, '') || '导入的图'
  const params: ImageParams = { name, recipe: null, results: [{ asset, width, height }], current: 0, size: NODE_SIZE }
  await send('node.create', { type: IMAGE, position: { x: at.x - NODE_SIZE / 2, y: at.y - (NODE_SIZE * height) / width / 2 }, params })
}

export async function connect(store: Store, from: string, to: string, role: Role): Promise<void> {
  const blocker = connectBlocker(store.state.doc, from, to, role)
  if (blocker) {
    toast(blocker)
    return
  }
  await send('edge.connect', { from: { node: from, port: OUT }, to: { node: to, port: role } })
}

export const disconnect = (edge: string) => send('edge.disconnect', { id: edge })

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

export const setCurrent = (id: string, index: number) => send('node.setParams', { id, params: { current: index } })
export const rename = (id: string, name: string) => send('node.setParams', { id, params: { name } })
export const move = (moves: { id: string; position: { x: number; y: number } }[]) => send('node.move', { moves })
export const remove = (ids: string[]) => send('node.delete', { ids })

/** Starts the given pictures; imported ones are skipped, since there is nothing to make. */
export async function run(store: Store, ids: string[]): Promise<void> {
  const runnable = ids.filter((id) => readImage(store.state.doc.nodes[id])?.recipe)
  if (runnable.length) await api.run(runnable).catch(failed)
}

export async function undo(): Promise<void> {
  const outcome = await api.undo().catch(failed)
  if (outcome && !outcome.ok && outcome.code !== 'nothing_to_undo') toast(explain(outcome))
}

export async function redo(): Promise<void> {
  const outcome = await api.redo().catch(failed)
  if (outcome && !outcome.ok && outcome.code !== 'nothing_to_redo') toast(explain(outcome))
}
