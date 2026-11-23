import { describe, expect, it } from 'vitest'
import { CommandBus, type Broadcast, type Invocation } from './bus'
import { builtinCommands } from './builtins'
import { emptyDocument } from './document'

function setup() {
  let n = 0
  const bus = new CommandBus(builtinCommands, { newId: () => `id${++n}` })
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
    ['a command that fails partway', 'node.delete', { ids: ['missing'] }, 'failed'],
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
    bus.undo('user')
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
    bus.undo('user')
    bus.undo('user')
    expect(Object.keys(bus.document.nodes).sort()).toEqual([a, b].sort())
    expect(bus.undo('user')).toMatchObject({ ok: true })
    expect(bus.document).toEqual(emptyDocument())
  })

  it('keeps a later system write when undoing the edit it landed on', () => {
    const { bus, run, create } = setup()
    const a = create()
    run('node.setParams', { id: a, params: { prompt: 'fox' } })
    run('node.move', { moves: [{ id: a, position: { x: 5, y: 5 } }] }, { actor: 'system' })
    expect(bus.undoLabel).toBe('Change parameters')
    bus.undo('user')
    expect(bus.document.nodes[a]).toMatchObject({ params: {}, position: { x: 5, y: 5 } })
  })

  it('clears redo after a new edit', () => {
    const { bus, run, create } = setup()
    const a = create()
    run('node.setParams', { id: a, params: { steps: 1 } })
    bus.undo('user')
    expect(bus.redoLabel).toBe('Change parameters')
    run('node.setParams', { id: a, params: { steps: 2 } })
    expect(bus.redo('user')).toMatchObject({ ok: false, code: 'nothing_to_undo' })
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
      for (let i = 0; i < steps; i++) expect(bus.undo('user').ok).toBe(true)
      expect(bus.document).toEqual(emptyDocument())
      for (let i = 0; i < steps; i++) expect(bus.redo('user').ok).toBe(true)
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
