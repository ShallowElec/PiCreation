import { describe, expect, it } from 'vitest'
import { CommandBus } from './bus'
import { builtinCommands } from './builtins'
import { stacked, type NodeRecord } from './document'

const rethrow = (error: unknown) => {
  throw error
}

/** A node as a project saved before nodes had an order. */
const old = (id: string): NodeRecord => ({ id, type: 'generate', position: { x: 0, y: 0 }, params: {} })

/** A bus on a document of `a` and `b` saved without orders, then `c` and `d` made on it. */
function setup() {
  let n = 0
  const ids = ['c', 'd', 'e']
  const bus = new CommandBus(builtinCommands, {
    newId: () => ids[n++] ?? `id${n}`,
    onListenerError: rethrow,
    document: { nodes: { a: old('a'), b: old('b') }, edges: {} },
  })
  const run = (command: string, args: unknown) => bus.execute({ command, args, actor: 'user' })
  const create = () => run('node.create', { type: 'generate', position: { x: 0, y: 0 } })
  create()
  create()
  const stack = () => stacked(bus.document.nodes).map((node) => node.id)
  return { bus, run, create, stack }
}

describe('stacking order', () => {
  it('stacks nodes without an order in the order they were made, under those made since, also once one is edited', () => {
    const { run, stack } = setup()
    run('node.move', { moves: [{ id: 'a', position: { x: 5, y: 5 } }] })
    expect(stack()).toEqual(['a', 'b', 'c', 'd'])
  })

  it.each([
    ['front', ['b'], ['a', 'c', 'd', 'b']],
    ['back', ['c'], ['c', 'a', 'b', 'd']],
    ['front', ['c', 'a'], ['b', 'd', 'a', 'c']],
    ['back', ['d', 'b'], ['b', 'd', 'a', 'c']],
  ] as const)('puts %s %j, keeping their order among themselves', (to, ids, expected) => {
    const { run, stack } = setup()
    expect(run('node.reorder', { ids, to })).toMatchObject({ ok: true })
    expect(stack()).toEqual(expected)
  })

  it('undoes a reorder as one step', () => {
    const { bus, run, stack } = setup()
    const before = bus.document
    run('node.reorder', { ids: ['d', 'a'], to: 'back' })
    expect(bus.undoLabel).toBe('调整层级')
    bus.undo({ actor: 'user' })
    expect(bus.document).toEqual(before)
    expect(stack()).toEqual(['a', 'b', 'c', 'd'])
  })

  it('refuses a node that is not there and changes nothing', () => {
    const { bus, run } = setup()
    const before = bus.document
    expect(run('node.reorder', { ids: ['a', 'missing'], to: 'front' })).toMatchObject({ ok: false, code: 'failed' })
    expect(bus.document).toBe(before)
  })

  it.each([
    ['front', ['c', 'd']],
    ['back', ['b', 'a']],
  ] as const)('makes no step when the nodes put %s are already there', (to, ids) => {
    const { bus, run } = setup()
    const rev = bus.rev
    run('node.reorder', { ids, to })
    expect(bus.rev).toBe(rev)
    expect(bus.undoLabel).toBe('添加节点')
  })

  it('puts a new node over every node there, one brought to the front too', () => {
    const { run, create, stack } = setup()
    run('node.reorder', { ids: ['a'], to: 'front' })
    create()
    expect(stack()).toEqual(['b', 'c', 'd', 'a', 'e'])
  })
})
