import { z } from 'zod'
import { defineCommand } from './commands'
import { orderAbove, stacked } from './document'
import { CommandError, type Transaction } from './transaction'

const position = z.strictObject({ x: z.number(), y: z.number() })
const port = z.strictObject({ node: z.string().min(1), port: z.string().min(1) })

const createNode = defineCommand({
  id: 'node.create',
  title: '添加卡片',
  effect: 'edit',
  about: { at: 'canvas', risks: [], note: '提示词片段、便签、画框、保存的视图和图片都这样添加' },
  args: z.strictObject({ type: z.string().min(1), position, params: z.record(z.string(), z.json()).optional() }),
  run(tx, { type, position, params }, { named }) {
    const asked = named?.()
    if (asked !== undefined && tx.document.nodes[asked]) return { id: asked }
    const id = asked ?? tx.newId()
    tx.add('nodes', { id, type, position, params: params ?? {} })
    return { id }
  },
})

const moveNodes = defineCommand({
  id: 'node.move',
  title: '移动',
  effect: 'edit',
  about: { at: 'canvas', risks: [] },
  args: z.strictObject({ moves: z.array(z.strictObject({ id: z.string(), position })).min(1) }),
  run(tx, { moves }) {
    for (const { id, position } of moves) tx.put('nodes', { ...tx.node(id), position })
  },
})

const setParams = defineCommand({
  id: 'node.setParams',
  title: '修改',
  effect: 'edit',
  about: { at: 'canvas', risks: [], note: '改卡片自己的内容：名称、提示词片段和便签的文字、画框的大小、保存的视图' },
  args: z.strictObject({ id: z.string(), params: z.record(z.string(), z.json()) }),
  run(tx, { id, params }) {
    const node = tx.node(id)
    tx.put('nodes', { ...node, params: { ...node.params, ...params } })
  },
})

const deleteNodes = defineCommand({
  id: 'node.delete',
  title: '删除',
  effect: 'destructive',
  about: { at: 'canvas', risks: [], note: '共享项目里删除别人做的图片时，只有删除的人能撤销' },
  args: z.strictObject({ ids: z.array(z.string()).min(1) }),
  run(tx, { ids }) {
    for (const id of ids) tx.node(id)
    for (const edge of Object.values(tx.document.edges)) {
      if (ids.includes(edge.from.node) || ids.includes(edge.to.node)) tx.remove('edges', edge.id)
    }
    for (const id of ids) tx.remove('nodes', id)
  },
})

/**
 * Puts nodes on top of the stack or under it, keeping their order among themselves. When they already lie there it
 * writes nothing, so it leaves no undo step that would change nothing on the canvas.
 */
const reorderNodes = defineCommand({
  id: 'node.reorder',
  title: '调整层级',
  effect: 'edit',
  about: { at: 'canvas', risks: [] },
  args: z.strictObject({ ids: z.array(z.string()).min(1), to: z.enum(['front', 'back']) }),
  run(tx, { ids, to }) {
    for (const id of ids) tx.node(id)
    const moving = new Set(ids)
    const stack = stacked(tx.document.nodes)
    const picked = stack.filter((n) => moving.has(n.id))
    const there = to === 'front' ? stack.slice(-picked.length) : stack.slice(0, picked.length)
    if (there.every((n) => moving.has(n.id))) return
    const rest = stack.filter((n) => !moving.has(n.id))
    const first = to === 'front' ? orderAbove(rest) : Math.min(0, ...rest.map((n) => n.order ?? 0)) - picked.length
    picked.forEach((node, i) => tx.put('nodes', { ...node, order: first + i }))
  },
})

/**
 * Adds a line. With `replace`, a line arriving at the same port goes in the same step, so one undo puts it back: a port
 * that takes one line is given a new one that way.
 */
const connect = defineCommand({
  id: 'edge.connect',
  title: '连线',
  effect: 'edit',
  about: { at: 'canvas', risks: [] },
  args: z.strictObject({ from: port, to: port, replace: z.string().optional() }),
  run(tx, { from, to, replace }) {
    tx.node(from.node)
    tx.node(to.node)
    if (from.node === to.node) throw new CommandError('a node cannot connect to itself')
    if (replace !== undefined) removeAt(tx, replace, to)
    const same = Object.values(tx.document.edges).find(
      (e) => e.from.node === from.node && e.from.port === from.port && e.to.node === to.node && e.to.port === to.port,
    )
    if (same) throw new CommandError(`these ports are already connected by edge ${same.id}`)
    const id = tx.newId()
    tx.add('edges', { id, from, to })
    return { id }
  },
})

/** Removes line `id`, which must arrive at `to`: what a new line there takes the place of. */
export function removeAt(tx: Transaction, id: string, to: { node: string; port: string }): void {
  const edge = tx.edge(id)
  if (edge.to.node !== to.node || edge.to.port !== to.port) throw new CommandError(`edge ${id} does not arrive at ${to.node}:${to.port}`)
  tx.remove('edges', id)
}

const disconnect = defineCommand({
  id: 'edge.disconnect',
  title: '断开连线',
  effect: 'edit',
  about: { at: 'canvas', risks: [] },
  args: z.strictObject({ id: z.string() }),
  run(tx, { id }) {
    tx.edge(id)
    tx.remove('edges', id)
  },
})

/** The document commands the core provides; plugins add theirs beside these. */
export const builtinCommands = [createNode, moveNodes, setParams, deleteNodes, reorderNodes, connect, disconnect]
