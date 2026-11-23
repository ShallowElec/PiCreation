import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { CommandBus, type Broadcast, type Invocation } from './bus'
import { builtinCommands } from './builtins'
import { defineCommand } from './commands'
import { emptyDocument } from './document'

/** Tests fail loudly on a subscriber error unless they expect one. */
const rethrow = (error: unknown) => {
  throw error
}

function setup() {
  let n = 0
  const bus = new CommandBus(builtinCommands, { newId: () => `id${++n}`, onListenerError: rethrow })
  const run = (command: string, args: unknown, extra: Partial<Invocation> = {}) => bus.execute({ command, args, actor: 'user', ...extra })
  const create = (extra: Partial<Invocation> = {}) => {
    const outcome = run('node.create', { type: 'generate', position: { x: 0, y: 0 } }, extra)
    if (!outcome.ok) throw new Error(outcome.message)
    return (outcome.result as { id: string }).id
  }
  return { bus, run, create }
}

describe('CommandBus', () => {
  it('applies commands, bumps the revision and broadcasts the changed records', () => {
    const { bus, run, create } = setup()
    const seen: Broadcast[] = []
    bus.subscribe((b) => seen.push(b))
    const a = create()
    run('node.setParams', { id: a, params: { prompt: 'a fox' } })
    expect(bus.rev).toBe(2)
    expect(bus.document.nodes[a]?.params).toEqual({ prompt: 'a fox' })
    expect(seen.map((b) => [b.rev, b.command, b.changes.map((c) => c.id)])).toEqual([
      [1, 'node.create', [a]],
      [2, 'node.setParams', [a]],
    ])
  })

  it.each([
    ['an unknown command', 'node.paint', {}, 'unknown_command'],
    ['arguments that do not match the schema', 'node.create', { type: '' }, 'invalid_args'],
    [
      'a command that fails after its first write',
      'node.move',
      {
        moves: [
          { id: 'id1', position: { x: 9, y: 9 } },
          { id: 'missing', position: { x: 0, y: 0 } },
        ],
      },
      'failed',
    ],
  ])('refuses %s and leaves the document as it was', (_, command, args, code) => {
    const { bus, run, create } = setup()
    create()
    const before = bus.document
    expect(run(command, args)).toMatchObject({ ok: false, code, rev: 1 })
    expect(bus.document).toBe(before)
  })

  it('refuses a write based on an older revision, and accepts one based on the current revision', () => {
    const { run, create } = setup()
    const a = create()
    expect(run('node.setParams', { id: a, params: { steps: 20 } }, { baseRev: 0 })).toMatchObject({ ok: false, code: 'stale' })
    expect(run('node.setParams', { id: a, params: { steps: 20 } }, { baseRev: 1 })).toMatchObject({ ok: true, rev: 2 })
  })

  it('deletes the edges of deleted nodes, and undo brings both back', () => {
    const { bus, run, create } = setup()
    const a = create()
    const b = create()
    run('edge.connect', { from: { node: a, port: 'image' }, to: { node: b, port: 'reference' } })
    const connected = bus.document
    run('node.delete', { ids: [a] })
    expect(bus.document.edges).toEqual({})
    bus.undo({ actor: 'user' })
    expect(bus.document).toEqual(connected)
  })

  it('refuses to connect a node to itself or to connect the same ports twice', () => {
    const { run, create } = setup()
    const a = create()
    const b = create()
    const edge = { from: { node: a, port: 'image' }, to: { node: b, port: 'reference' } }
    expect(run('edge.connect', { from: edge.from, to: { node: a, port: 'x' } })).toMatchObject({ code: 'failed' })
    expect(run('edge.connect', edge)).toMatchObject({ ok: true })
    expect(run('edge.connect', edge)).toMatchObject({ code: 'failed' })
  })

  it('undoes one agent turn as one step, and a person editing in between splits the turn', () => {
    const { bus, run, create } = setup()
    const agent = { actor: 'agent:s1', turn: 't1' } as const
    const a = create(agent)
    const b = create(agent)
    run('node.setParams', { id: a, params: { prompt: 'mine' } })
    create(agent)
    bus.undo({ actor: 'user' })
    bus.undo({ actor: 'user' })
    expect(Object.keys(bus.document.nodes).sort()).toEqual([a, b].sort())
    expect(bus.undo({ actor: 'user' })).toMatchObject({ ok: true })
    expect(bus.document).toEqual(emptyDocument())
  })

  it('keeps a later system write when undoing the edit it landed on', () => {
    const { bus, run, create } = setup()
    const a = create()
    run('node.setParams', { id: a, params: { prompt: 'fox' } })
    run('node.move', { moves: [{ id: a, position: { x: 5, y: 5 } }] }, { actor: 'system' })
    expect(bus.undoLabel).toBe('Change parameters')
    bus.undo({ actor: 'user' })
    expect(bus.document.nodes[a]).toMatchObject({ params: {}, position: { x: 5, y: 5 } })
  })

  it('clears redo after a new edit', () => {
    const { bus, run, create } = setup()
    const a = create()
    run('node.setParams', { id: a, params: { steps: 1 } })
    bus.undo({ actor: 'user' })
    expect(bus.redoLabel).toBe('Change parameters')
    run('node.setParams', { id: a, params: { steps: 2 } })
    expect(bus.redo({ actor: 'user' })).toMatchObject({ ok: false, code: 'nothing_to_redo' })
  })

  it('keeps another write to one parameter when undoing a change to a different parameter', () => {
    const { bus, run, create } = setup()
    const a = create()
    run('node.setParams', { id: a, params: { prompt: 'fox' } })
    run('node.setParams', { id: a, params: { result: 'run1' } }, { actor: 'system' })
    expect(bus.undo({ actor: 'user' })).toMatchObject({ ok: true, result: 'Change parameters' })
    expect(bus.document.nodes[a]?.params).toEqual({ result: 'run1' })
  })

  it('drops a step that has nothing left to take back instead of reporting it undone', () => {
    const { bus, run, create } = setup()
    const a = create()
    run('node.setParams', { id: a, params: { prompt: 'fox' } })
    run('node.setParams', { id: a, params: { prompt: 'cat' } }, { actor: 'system' })
    expect(bus.undo({ actor: 'user' })).toMatchObject({ ok: true, result: 'Add node' })
    expect(bus.document).toEqual(emptyDocument())
  })

  it('refuses an undo based on an older revision', () => {
    const { bus, create } = setup()
    create()
    create()
    expect(bus.undo({ actor: 'agent:s1', baseRev: 1 })).toMatchObject({ ok: false, code: 'stale' })
    expect(bus.undo({ actor: 'agent:s1', baseRev: 2 })).toMatchObject({ ok: true })
  })

  it('does not let an agent turn continue across an undo and redo', () => {
    const { bus, create } = setup()
    const agent = { actor: 'agent:s1', turn: 't1' } as const
    const a = create(agent)
    bus.undo({ actor: 'user' })
    bus.redo({ actor: 'user' })
    create(agent)
    bus.undo({ actor: 'user' })
    expect(Object.keys(bus.document.nodes)).toEqual([a])
  })

  it('does not bring back an edge whose node someone else deleted', () => {
    const { bus, run, create } = setup()
    const a = create()
    const b = create()
    run('edge.connect', { from: { node: a, port: 'out' }, to: { node: b, port: 'in' } })
    bus.undo({ actor: 'user' })
    run('node.delete', { ids: [b] }, { actor: 'system' })
    bus.redo({ actor: 'user' })
    expect(bus.document.edges).toEqual({})
  })

  it('lists each record once in the broadcast of an undo', () => {
    const { bus, run, create } = setup()
    const agent = { actor: 'agent:s1', turn: 't1' } as const
    const a = create(agent)
    run('node.move', { moves: [{ id: a, position: { x: 1, y: 1 } }] }, agent)
    const seen: Broadcast[] = []
    bus.subscribe((b) => seen.push(b))
    bus.undo({ actor: 'user' })
    expect(seen[0]?.changes).toHaveLength(1)
  })

  it('keeps the document out of reach of callers and subscribers', () => {
    const { bus, run } = setup()
    const params = { lora: { name: 'a' } }
    run('node.create', { type: 'generate', position: { x: 0, y: 0 }, params })
    params.lora.name = 'b'
    const node = Object.values(bus.document.nodes)[0]
    expect(node?.params).toEqual({ lora: { name: 'a' } })
    expect(() => ((node?.params['lora'] as { name: string }).name = 'c')).toThrow()
  })

  it('refuses a new record whose id is already taken', () => {
    const bus = new CommandBus(builtinCommands, { newId: () => 'same', onListenerError: rethrow })
    bus.execute({ command: 'node.create', args: { type: 'a', position: { x: 0, y: 0 } }, actor: 'user' })
    expect(() => bus.execute({ command: 'node.create', args: { type: 'b', position: { x: 0, y: 0 } }, actor: 'user' })).toThrow(
      'already has',
    )
    expect(bus.document.nodes['same']?.type).toBe('a')
  })

  it('throws when a read command changes the document', () => {
    const write = defineCommand({ id: 'doc.peek', title: 'Peek', effect: 'read', args: z.object({}), run: (tx) => tx.remove('nodes', 'x') })
    const bus = new CommandBus([...builtinCommands, write], { newId: () => 'x', onListenerError: rethrow })
    bus.execute({ command: 'node.create', args: { type: 'a', position: { x: 0, y: 0 } }, actor: 'user' })
    expect(() => bus.execute({ command: 'doc.peek', args: {}, actor: 'user' })).toThrow('read command')
  })

  it('delivers broadcasts in order when a subscriber runs a command, and to every subscriber when one throws', () => {
    const errors: unknown[] = []
    let n = 0
    const bus = new CommandBus(builtinCommands, { newId: () => `id${++n}`, onListenerError: (e) => errors.push(e) })
    const revs: number[] = []
    bus.subscribe((b) => {
      if (b.command === 'node.create' && b.rev === 1)
        bus.execute({ command: 'node.move', args: { moves: [{ id: 'id1', position: { x: 1, y: 1 } }] }, actor: 'system' })
      throw new Error('boom')
    })
    bus.subscribe((b) => revs.push(b.rev))
    bus.execute({ command: 'node.create', args: { type: 'a', position: { x: 0, y: 0 } }, actor: 'user' })
    expect(revs).toEqual([1, 2])
    expect(errors).toHaveLength(2)
  })

  it('does not let an agent turn continue into its step after a person undoes an edit made on top of it', () => {
    const { bus, run, create } = setup()
    const agent = { actor: 'agent:s1', turn: 't1' } as const
    const a = create(agent)
    run('node.setParams', { id: a, params: { prompt: 'mine' } })
    bus.undo({ actor: 'user' })
    create(agent)
    bus.undo({ actor: 'user' })
    expect(Object.keys(bus.document.nodes)).toEqual([a])
  })

  it('keeps history out of reach of subscribers', () => {
    const { bus, create } = setup()
    bus.subscribe((b) => {
      expect(() => (b.changes as unknown[]).splice(0)).toThrow()
    })
    create()
    expect(bus.undo({ actor: 'user' })).toMatchObject({ ok: true })
  })

  it('freezes the starting document and every table it hands out', () => {
    const start = Object.freeze({ nodes: { n: { id: 'n', type: 'a', position: { x: 0, y: 0 }, params: {} } }, edges: {} })
    const bus = new CommandBus(builtinCommands, { newId: () => 'x', document: start, onListenerError: rethrow })
    expect(() => (start.nodes.n.position.x = 99)).toThrow()
    bus.execute({ command: 'node.create', args: { type: 'b', position: { x: 1, y: 1 } }, actor: 'user' })
    expect(() => Object.assign(bus.document.nodes, { ghost: start.nodes.n })).toThrow()
    expect(() => Object.assign(bus.document, { edges: {} })).toThrow()
  })

  it('copies the arguments of commands whose schema keeps references', () => {
    const store = defineCommand({
      id: 'node.store',
      title: 'Store',
      effect: 'edit',
      args: z.object({ params: z.record(z.string(), z.unknown()) }),
      run: (tx, { params }) => tx.add('nodes', { id: 'n', type: 'a', position: { x: 0, y: 0 }, params }),
    })
    const bus = new CommandBus([store], { newId: () => 'x', onListenerError: rethrow })
    const params = { lora: { name: 'a' } }
    bus.execute({ command: 'node.store', args: { params }, actor: 'user' })
    params.lora.name = 'b'
    expect(bus.document.nodes['n']?.params).toEqual({ lora: { name: 'a' } })
  })

  it('removes the edges someone else connected to a node when undoing its creation, and redo brings both back', () => {
    const { bus, run, create } = setup()
    const a = create()
    const b = create()
    run('edge.connect', { from: { node: a, port: 'out' }, to: { node: b, port: 'in' } }, { actor: 'system' })
    const connected = bus.document
    bus.undo({ actor: 'user' })
    expect(bus.document.edges).toEqual({})
    bus.redo({ actor: 'user' })
    expect(bus.document).toEqual(connected)
  })

  it('returns to exactly the same documents after undoing everything and redoing everything', () => {
    for (let seed = 1; seed <= 25; seed++) {
      const { bus, run, create } = setup()
      const random = mulberry32(seed)
      const pick = <T>(items: T[]) => items[Math.floor(random() * items.length)]
      let steps = 0
      for (let i = 0; i < 40; i++) {
        const ids = Object.keys(bus.document.nodes)
        const edges = Object.keys(bus.document.edges)
        const roll = random()
        const before = bus.rev
        if (roll < 0.3 || ids.length < 2) create()
        else if (roll < 0.45) run('node.move', { moves: [{ id: pick(ids), position: { x: i, y: -i } }] })
        else if (roll < 0.6) run('node.setParams', { id: pick(ids), params: { [`k${i % 3}`]: i } })
        else if (roll < 0.75) run('edge.connect', { from: { node: pick(ids), port: 'out' }, to: { node: pick(ids), port: 'in' } })
        else if (roll < 0.85 && edges.length > 0) run('edge.disconnect', { id: pick(edges) })
        else run('node.delete', { ids: [pick(ids)] })
        if (bus.rev > before) steps++
      }
      const end = bus.document
      for (let i = 0; i < steps; i++) expect(bus.undo({ actor: 'user' }).ok).toBe(true)
      expect(bus.document).toEqual(emptyDocument())
      for (let i = 0; i < steps; i++) expect(bus.redo({ actor: 'user' }).ok).toBe(true)
      expect(bus.document).toEqual(end)
    }
  })
})

/** A small seeded random generator, so a failing sequence can be replayed. */
function mulberry32(seed: number): () => number {
  let a = seed
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
