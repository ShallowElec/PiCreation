import { describe, expect, it } from 'vitest'
import { CommandBus, type Invocation } from './bus'
import { builtinCommands } from './builtins'

const agent = { actor: 'external:a', turn: 'task', turnLabel: 'My task' } as const
const user = { actor: 'user' } as const
const create = { command: 'node.create', args: { type: 'note', position: { x: 0, y: 0 } } }

function setup() {
  let next = 0
  let mark: symbol | undefined
  const bus = new CommandBus(builtinCommands, {
    newId: () => `node${++next}`,
    batch: () => mark,
    onListenerError(error) {
      throw error
    },
    authorize: ({ actor, grant }, { effect }) => (actor === agent.actor && effect === 'destructive' && grant !== 'yes' ? 'no' : null),
    check: (changes) => (changes.some(({ after }) => after && 'params' in after && after.params['bad']) ? 'bad card' : null),
  })
  const during = <T>(batch: symbol | undefined, run: () => T) => {
    mark = batch
    try {
      return run()
    } finally {
      mark = undefined
    }
  }
  const execute = (invocation: Invocation, batch?: symbol) => {
    const answer = during(batch, () => bus.execute(invocation))
    if (!answer.ok) throw new Error(answer.message)
    return answer.result as { id: string }
  }
  const add = (batch?: symbol) => execute({ ...create, ...agent }, batch).id
  const put = (id: string, params: object, batch?: symbol) =>
    execute({ command: 'node.setParams', args: { id, params }, ...(batch ? agent : user) }, batch)
  return { bus, add, put, execute, during }
}

describe('A batch within a turn', () => {
  it('previews a checked draft without making ids, consuming an approval, committing or changing history', () => {
    const { bus, add } = setup()
    const before = bus.document
    expect(bus.preview({ ...create, ...agent })).toMatchObject({ ok: true, changes: [{ after: { type: 'note' } }] })
    expect(bus.document).toBe(before)
    expect(bus.rev).toBe(0)
    expect(bus.stepsOf(agent.turn)).toEqual([])
    const id = add()
    expect(id).toBe('node1')
    const change = { command: 'node.setParams', args: { id, params: { bad: true } }, ...agent }
    expect(bus.preview(change)).toMatchObject({ ok: false, code: 'invalid_args', message: 'bad card' })
    const remove = { command: 'node.delete', args: { ids: [id] }, ...agent }
    expect(bus.preview(remove)).toMatchObject({ ok: true, changes: [{ before: { id } }] })
    expect(bus.execute(remove)).toMatchObject({ ok: false, code: 'denied' })
    expect(bus.document.nodes[id]).toBeDefined()
  })

  it('undoes the call once, separate from earlier and simultaneous writes of the very same task', async () => {
    const { bus, add, put } = setup()
    const start = add()
    let other: string
    await bus.inBatch(agent.actor, async (batch) => {
      const first = add(batch)
      await bus.inBatch(agent.actor, async (concurrent) => {
        other = add(concurrent)
      })
      for (let i = 0; i < 12; i++) put(first, { name: `new ${i}` }, batch)
      put(start, { changed: true }, batch)
    })
    expect(bus.stepsOf(agent.turn)).toHaveLength(3)
    expect(bus.undoTurn(agent.turn, user)).toMatchObject({ ok: true, result: { label: agent.turnLabel } })
    expect(Object.keys(bus.document.nodes)).toEqual([start, other!])
    expect(bus.document.nodes[start]?.params).toEqual({})
    expect(bus.turnChanges(agent.turn).map((c) => c.id)).toEqual([start, other!])
  })

  it('rolls back only the authorized call and does not resurrect it when the person undoes a later edit', async () => {
    const { bus, add, put } = setup()
    const first = add()
    const last = add()
    put(first, { name: 'before' })
    const before = bus.turnChanges(agent.turn)
    await bus.inBatch(agent.actor, async (batch) => {
      put(first, { name: 'temporary', prompt: 'temporary' }, batch)
      put(last, { name: 'temporary' }, batch)
      put(first, { name: 'mine' })
      put(last, { name: 'also mine' })
      expect(bus.rollback(batch, agent)).toMatchObject({ ok: false, code: 'denied' })
      expect(bus.document.nodes[first]?.params['prompt']).toBe('temporary')
      expect(bus.rollback(batch, { ...agent, grant: 'yes' })).toMatchObject({ ok: true })
    })
    expect(bus.document.nodes[first]?.params).toEqual({ name: 'mine' })
    expect(bus.document.nodes[last]?.params).toEqual({ name: 'also mine' })
    expect(bus.turnChanges(agent.turn)).toEqual(before)
    expect(bus.redoLabelOf({ actor: agent.actor })).toBeUndefined()
    bus.undo(user)
    bus.undo(user)
    expect(bus.document.nodes[first]?.params).toEqual({ name: 'before' })
    expect(bus.document.nodes[last]?.params).toEqual({})
  })

  it.each(['undo', 'undoTurn', 'undoTask', 'redo'])('restores the document and history after a batch containing %s fails', async (kind) => {
    const { bus, add, during } = setup()
    const id = add()
    const by = { actor: agent.actor, grant: 'yes' }
    if (kind === 'redo') bus.undoByActor(agent.actor, by)
    const before = bus.document
    await bus.inBatch(agent.actor, async (batch) => {
      const answer = during(batch, () => {
        if (kind === 'undoTask') return bus.undoParts({ steps: bus.stepsOf(agent.turn) }, by)
        if (kind === 'undoTurn') return bus.undoTurn(agent.turn, by)
        if (kind === 'redo') return bus.redoByActor(agent.actor, by)
        return bus.undoByActor(agent.actor, by)
      })
      expect(answer.ok).toBe(true)
      expect(!!bus.document.nodes[id]).toBe(kind === 'redo')
      add(batch)
      expect(bus.rollback(batch, by)).toMatchObject({ ok: true, held: [] })
    })
    expect(bus.document).toEqual(before)
    expect(bus.stepsOf(agent.turn)).toEqual(kind === 'redo' ? [] : [1])
    const next = kind === 'redo' ? bus.redoByActor(agent.actor, by) : bus.undoByActor(agent.actor, by)
    expect(next.ok).toBe(true)
    expect(Object.hasOwn(bus.document.nodes, id)).toBe(kind === 'redo')
  })

  it('reverses history operations in order without taking back an intervening call by the same agent', async () => {
    const { bus, add, during } = setup()
    const prior = add()
    const by = { actor: agent.actor, grant: 'yes' }
    await bus.inBatch(agent.actor, async (batch) => {
      during(batch, () => bus.undoByActor(agent.actor, by))
      during(batch, () => bus.redoByActor(agent.actor, by))
      add(batch)
      during(batch, () => bus.undoByActor(agent.actor, by))
      const other = add()
      expect(bus.rollback(batch, by)).toMatchObject({ ok: true, held: [] })
      expect(Object.keys(bus.document.nodes).sort()).toEqual([prior, other])
      expect(bus.redoLabelOf({ actor: agent.actor })).toBeUndefined()
      bus.undoByActor(agent.actor, by)
      expect(Object.keys(bus.document.nodes)).toEqual([prior])
    })
  })

  it('leaves the older redo available when a failed call redid one step and then wrote another', async () => {
    const { bus, add, during } = setup()
    const by = { actor: agent.actor, grant: 'yes' }
    const first = add()
    bus.endTurn(agent.turn)
    const second = add()
    bus.undoByActor(agent.actor, by)
    bus.undoByActor(agent.actor, by)
    await bus.inBatch(agent.actor, async (batch) => {
      during(batch, () => bus.redoByActor(agent.actor, by))
      add(batch)
      bus.rollback(batch, by)
    })
    expect(bus.document.nodes).toEqual({})
    expect(bus.redoByActor(agent.actor, by).ok).toBe(true)
    expect(Object.keys(bus.document.nodes)).toEqual([first])
    expect(bus.redoByActor(agent.actor, by).ok).toBe(true)
    expect(Object.keys(bus.document.nodes)).toEqual([first, second])
  })

  it('does not discard an earlier call when the failed call undid both as one task', async () => {
    const { bus, add, put, during } = setup()
    const prior = add()
    const by = { actor: agent.actor, grant: 'yes' }
    await bus.inBatch(agent.actor, async (batch) => {
      put(prior, { name: 'temporary' }, batch)
      add(batch)
      const removed = during(batch, () => bus.undoParts({ steps: bus.stepsOf(agent.turn) }, by))
      expect(removed.ok).toBe(true)
      expect(bus.document.nodes).toEqual({})
      expect(bus.rollback(batch, by)).toMatchObject({ ok: true, held: [] })
    })
    expect(Object.keys(bus.document.nodes)).toEqual([prior])
    expect(bus.document.nodes[prior]?.params).toEqual({})
    expect(bus.stepsOf(agent.turn)).toEqual([1])
    expect(bus.undoByActor(agent.actor, by).ok).toBe(true)
    expect(bus.document.nodes).toEqual({})
  })

  it('keeps a later human edit to a card an undo inside the failed call brought back', async () => {
    const { bus, add, during, execute, put } = setup()
    const id = add()
    bus.endTurn(agent.turn)
    const by = { actor: agent.actor, grant: 'yes' }
    execute({ command: 'node.delete', args: { ids: [id] }, ...agent, ...by })
    await bus.inBatch(agent.actor, async (batch) => {
      during(batch, () => bus.undoByActor(agent.actor, by))
      put(id, { name: 'mine' })
      expect(bus.rollback(batch, by)).toMatchObject({ ok: true, held: [id] })
      expect(bus.document.nodes[id]?.params).toEqual({ name: 'mine' })
    })
  })

  it('keeps a card the person has written on, and rolls back only its own other cards after a concurrent undo', async () => {
    const { bus, add, put } = setup()
    await bus.inBatch(agent.actor, async (batch) => {
      const theirs = add(batch)
      put(theirs, { name: 'mine' })
      put(theirs, { name: 'I changed my mind' })
      bus.undo(user)
      add(batch)
      expect(bus.rollback(batch, { ...agent, grant: 'yes' })).toMatchObject({ ok: true, held: [theirs] })
      expect(Object.keys(bus.document.nodes)).toEqual([theirs])
      expect(bus.document.nodes[theirs]?.params).toEqual({ name: 'mine' })
      expect(bus.redo(user)).toMatchObject({ ok: true })
      expect(bus.document.nodes[theirs]?.params).toEqual({ name: 'I changed my mind' })
    })
  })
})
