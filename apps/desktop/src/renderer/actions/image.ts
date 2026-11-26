/**
 * Adding pictures to make, from a draft, as a variant or with several models at once, and starting them. The kernel
 * weighs every run against the budget and asks this page past it; a run not agreed to is refused, and said in a toast.
 */
import {
  defaultRecipe,
  fitRecipe,
  IMAGE,
  nameFromPrompt,
  readImage,
  type ImageParams,
  type Recipe,
  type Role,
} from '@picreation/kernel/shared/image'
import { api } from '../bridge'
import { besides, nodeRect } from '../canvas/geometry'
import type { Store } from '../store'
import { connect, createdId, failed, send } from './commands'

/** A new picture's width on the canvas, in world units. */
export const NODE_SIZE = 260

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
  if (start) await started([id])
  return id
}

/** Where the pictures on the canvas are, so new ones can be placed clear of them. */
export function allRects(store: Store) {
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
    await started([created])
  }
  return created
}

/** A model at one of its tiers, as the model chip offers it. */
export interface ModelPick {
  model: string
  tier: string
}

/**
 * Starts the given pictures, with `options` as the kernel's `run` takes them; null, said in a toast, when the kernel
 * did not take them.
 */
const started = (ids: string[], options?: Parameters<typeof api.run>[1]): Promise<{ grant?: string } | null> =>
  api.run(ids, options).catch((error: unknown) => {
    failed(error)
    return null
  })

/** Starts the given pictures; imported ones are skipped, since there is nothing to make. */
export async function run(store: Store, ids: string[]): Promise<void> {
  const runnable = ids.filter((id) => readImage(store.state.doc.nodes[id])?.recipe)
  if (runnable.length) await started(runnable)
}

/** Runs picture `id`'s edit steps that are out of date, in order; it shows in the runs like making a picture. */
export async function runSteps(id: string): Promise<void> {
  await api.runSteps(id).catch(failed)
}

/**
 * Starts picture `id` and, around it, one picture for each of `others` with the same name, inputs and recipe, fitted
 * to that model; the new pictures and their lines are one undo step, so undo never leaves one waiting without its
 * inputs. The budget weighs them all at once, before any is added: declined, none is. Returns all their ids, `id`
 * first, or none when the user declined past the budget or a run could not be started.
 */
export async function runWithModels(store: Store, id: string, others: ModelPick[]): Promise<string[]> {
  // A picture just drafted, and the lines into it, may not have reached the page's copy yet.
  await store.caughtUp()
  const node = store.state.doc.nodes[id]
  const p = readImage(node)
  if (!node || !p?.recipe) return []
  const recipe = p.recipe
  const source = nodeRect(node, p)
  // All are placed before any is added, so each keeps the next out of its place.
  const taken = allRects(store)
  const planned: { on: string; recipe: Recipe }[] = []
  const nodes = others.map((pick, i) => {
    const fitted = fitRecipe({ ...recipe, ...pick }, store.state.backend)
    planned.push({ on: id, recipe: fitted })
    const size = { w: p.size, h: (p.size * fitted.height) / fitted.width }
    const position = besides(source, size, taken)
    taken.push({ ...position, ...size })
    const params: ImageParams = { name: p.name, recipe: fitted, results: [], current: 0, size: p.size, from: id, steps: [], outputs: {} }
    return { key: `beside-${i}`, type: IMAGE, position, params }
  })
  const first = await started([id], { planned })
  if (!first) return []
  const inputs = Object.values(store.state.doc.edges).filter((e) => e.to.node === id)
  const edges = nodes.flatMap(({ key }) => inputs.map((e) => ({ from: e.from.node, to: key, port: e.to.port, fromPort: e.from.port })))
  const outcome = await send('canvas.paste', { nodes, edges })
  if (!outcome.ok) return [id]
  const ids = (outcome.result as { ids: string[] }).ids
  return (await started(ids, first.grant ? { grant: first.grant } : undefined)) ? [id, ...ids] : []
}
