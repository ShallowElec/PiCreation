/** Commands the app adds to the core's: edits to pictures, and edits of several records that undo as one step. */
import { CommandError, defineCommand, removeAt, type Transaction } from '@picreation/core'
import { z } from 'zod'
import { readImage } from './shared/image'

/** Puts `recipe`'s fields over those of picture `id`'s recipe as the kernel's document has it, and names it `name` if given. */
function mergeRecipe(tx: Transaction, id: string, recipe: Record<string, unknown>, name?: string): void {
  const node = tx.node(id)
  const p = readImage(node)
  if (!p?.recipe) throw new CommandError('this picture has no recipe')
  tx.put('nodes', { ...node, params: { ...node.params, recipe: { ...p.recipe, ...recipe }, ...(name === undefined ? {} : { name }) } })
}

/**
 * Changes some fields of a picture's recipe and keeps the rest as they are in the kernel's document, so two quick edits made
 * from the page's slightly older copy never undo each other.
 */
const setRecipe = defineCommand({
  id: 'image.setRecipe',
  title: '修改参数',
  effect: 'edit',
  args: z.strictObject({ id: z.string(), recipe: z.record(z.string(), z.json()), name: z.string().optional() }),
  run(tx, { id, recipe, name }) {
    mergeRecipe(tx, id, recipe, name)
  },
})

/** Changes fields of several pictures' recipes, each as `image.setRecipe` does, as one undo step: an edit of a selection. */
const setRecipes = defineCommand({
  id: 'image.setRecipes',
  title: '修改参数',
  effect: 'edit',
  args: z.strictObject({ items: z.array(z.strictObject({ id: z.string(), recipe: z.record(z.string(), z.json()) })).min(1) }),
  run(tx, { items }) {
    for (const { id, recipe } of items) mergeRecipe(tx, id, recipe)
  },
})

/**
 * Replaces a picture's edit steps; adding, changing, moving, turning off and removing one are all this, so each is one
 * undo step. Outputs stay: a step put back by undo finds its output current again. Main checks the steps themselves.
 */
const setSteps = defineCommand({
  id: 'image.setSteps',
  title: '修改编辑步骤',
  effect: 'edit',
  args: z.strictObject({ id: z.string(), steps: z.array(z.json()) }),
  run(tx, { id, steps }) {
    const node = tx.node(id)
    if (!readImage(node)) throw new CommandError('this node is not a picture')
    tx.put('nodes', { ...node, params: { ...node.params, steps } })
  },
})

/**
 * Shows another of the variants an edit step's last run made: its fields become the output's own, which is what the
 * picture, the steps after it and every line leaving it read. What the run cost stays, since every variant was paid for.
 */
const chooseVariant = defineCommand({
  id: 'image.chooseVariant',
  title: '选择变体',
  effect: 'edit',
  args: z.strictObject({ id: z.string(), step: z.string(), variant: z.int().min(0) }),
  run(tx, { id, step, variant }) {
    const node = tx.node(id)
    const p = readImage(node)
    if (!p) throw new CommandError('this node is not a picture')
    const output = p.outputs[step]
    const chosen = output?.variants?.[variant]
    if (!output || !chosen) throw new CommandError(`this step's output has no variant ${variant}`)
    const { seed, cost: _cost, ...media } = chosen
    const { seed: _seed, ...made } = output.made
    const next = { ...media, made: { ...made, ...(seed === undefined ? {} : { seed }) }, variants: output.variants }
    tx.put('nodes', { ...node, params: { ...node.params, outputs: { ...p.outputs, [step]: next } } })
  },
})

/** Shows another of a picture's results: an undo step of its own, named for what the person did rather than 修改. */
const setCurrent = defineCommand({
  id: 'image.setCurrent',
  title: '设为当前',
  effect: 'edit',
  args: z.strictObject({ id: z.string(), index: z.int().min(0) }),
  run(tx, { id, index }) {
    const node = tx.node(id)
    const p = readImage(node)
    if (!p) throw new CommandError('this node is not a picture')
    if (!p.results[index]) throw new CommandError(`this picture has no result ${index}`)
    tx.put('nodes', { ...node, params: { ...node.params, current: index } })
  },
})

/** Likes or unlikes results of one or more pictures, as one undo step: liking a whole selection is one action. */
const like = defineCommand({
  id: 'image.like',
  title: '标记喜欢',
  effect: 'edit',
  args: z.strictObject({ items: z.array(z.strictObject({ id: z.string(), index: z.int().min(0) })).min(1), liked: z.boolean() }),
  run(tx, { items, liked }) {
    for (const { id, index } of items) {
      const node = tx.node(id)
      const p = readImage(node)
      if (!p) throw new CommandError('this node is not a picture')
      if (!p.results[index]) throw new CommandError(`this picture has no result ${index}`)
      const results = p.results.map((r, i) => (i === index ? { ...r, liked } : r))
      tx.put('nodes', { ...node, params: { ...node.params, results } })
    }
  },
})

const position = z.strictObject({ x: z.number(), y: z.number() })

/**
 * Adds copied pictures and the connections among them, as one step: undo takes the whole paste back. Each pasted
 * picture has a `key` that the connections use to name it, since its id is only made here. A connection may also come
 * from or go to a node already there, by its id, so pictures made beside another can take its inputs in the same step,
 * and a text made for a picture can give it its description. With `replace`, the line already arriving where a connection
 * goes leaves in the same step, as `edge.connect` replaces one.
 */
const paste = defineCommand({
  id: 'canvas.paste',
  title: '粘贴',
  effect: 'edit',
  args: z.strictObject({
    nodes: z.array(z.strictObject({ key: z.string(), type: z.string().min(1), position, params: z.record(z.string(), z.json()) })).min(1),
    edges: z.array(
      z.strictObject({
        from: z.string(),
        to: z.string(),
        port: z.string().min(1),
        fromPort: z.string().min(1),
        replace: z.string().optional(),
      }),
    ),
  }),
  run(tx, { nodes, edges }) {
    const ids = new Map<string, string>()
    for (const { key, type, position, params } of nodes) {
      const id = tx.newId()
      ids.set(key, id)
      tx.add('nodes', { id, type, position, params })
    }
    for (const edge of edges) {
      const from = ids.get(edge.from) ?? tx.node(edge.from).id
      const to = ids.get(edge.to) ?? tx.node(edge.to).id
      if (edge.replace !== undefined) removeAt(tx, edge.replace, { node: to, port: edge.port })
      tx.add('edges', { id: tx.newId(), from: { node: from, port: edge.fromPort }, to: { node: to, port: edge.port } })
    }
    return { ids: [...ids.values()] }
  },
})

/**
 * Moves the end of a line to another picture or role, as one step, so undo puts it back rather than taking it away.
 * With `replace`, the line already there goes in the same step, as `edge.connect` replaces one.
 */
const rewire = defineCommand({
  id: 'edge.rewire',
  title: '改接连线',
  effect: 'edit',
  args: z.strictObject({
    id: z.string(),
    to: z.strictObject({ node: z.string(), port: z.string().min(1) }),
    replace: z.string().optional(),
  }),
  run(tx, { id, to, replace }) {
    const edge = tx.edge(id)
    tx.node(to.node)
    if (edge.from.node === to.node) throw new CommandError('a node cannot connect to itself')
    if (replace === id) throw new CommandError('a line cannot replace itself')
    if (replace !== undefined) removeAt(tx, replace, to)
    tx.put('edges', { ...edge, to })
  },
})

export const appCommands = [setRecipe, setRecipes, setSteps, chooseVariant, setCurrent, paste, rewire, like]
