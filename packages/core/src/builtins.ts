import { z } from 'zod'
import { defineCommand } from './commands'
import { orderAbove, stacked } from './document'
import { CommandError } from './transaction'

const position = z.strictObject({ x: z.number(), y: z.number() })
const port = z.strictObject({ node: z.string().min(1), port: z.string().min(1) })

const createNode = defineCommand({
  id: 'node.create',
  title: '添加图',
  effect: 'edit',
  args: z.strictObject({ type: z.string().min(1), position, params: z.record(z.string(), z.json()).optional() }),
  run(tx, { type, position, params }) {
    const id = tx.newId()
    tx.add('nodes', { id, type, position, params: params ?? {} })
    return { id }
  },
})

const moveNodes = defineCommand({
  id: 'node.move',
  title: '移动',
  effect: 'edit',
  args: z.strictObject({ moves: z.array(z.strictObject({ id: z.string(), position })).min(1) }),
  run(tx, { moves }) {
    for (const { id, position } of moves) tx.put('nodes', { ...tx.node(id), position })
  },
})

const setParams = defineCommand({
  id: 'node.setParams',
  title: '修改',
  effect: 'edit',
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

const connect = defineCommand({
  id: 'edge.connect',
  title: '连线',
  effect: 'edit',
  args: z.strictObject({ from: port, to: port }),
  run(tx, { from, to }) {
    tx.node(from.node)
    tx.node(to.node)
    if (from.node === to.node) throw new CommandError('a node cannot connect to itself')
    const same = Object.values(tx.document.edges).find(
      (e) => e.from.node === from.node && e.from.port === from.port && e.to.node === to.node && e.to.port === to.port,
    )
    if (same) throw new CommandError(`these ports are already connected by edge ${same.id}`)
    const id = tx.newId()
    tx.add('edges', { id, from, to })
    return { id }
  },
})

const disconnect = defineCommand({
  id: 'edge.disconnect',
  title: '断开连线',
  effect: 'edit',
  args: z.strictObject({ id: z.string() }),
  run(tx, { id }) {
    tx.edge(id)
    tx.remove('edges', id)
  },
})

/** The document commands the core provides; plugins add theirs beside these. */
export const builtinCommands = [createNode, moveNodes, setParams, deleteNodes, reorderNodes, connect, disconnect]
