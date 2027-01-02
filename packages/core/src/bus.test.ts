import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { CommandBus, type Broadcast, type BusOptions, type Invocation } from './bus'
import { builtinCommands } from './builtins'
import { defineCommand } from './commands'
import { emptyDocument } from './document'

/** Tests fail loudly on a subscriber error unless they expect one. */
const rethrow = (error: unknown) => {
  throw error
}

function setup(options: Pick<BusOptions, 'authorize' | 'check' | 'basis' | 'prose' | 'shown' | 'onStep' | 'holds'> = {}) {
  let n = 0
  const bus = new CommandBus(builtinCommands, { newId: () => `id${++n}`, onListenerError: rethrow, ...options })
  const run = (command: string, args: unknown, extra: Partial<Invocation> = {}) => bus.execute({ command, args, actor: 'user', ...extra })
  const create = (extra: Partial<Invocation> = {}) => {
    const outcome = run('node.create', { type: 'generate', position: { x: 0, y: 0 } }, extra)
    if (!outcome.ok) throw new Error(outcome.message)
    return (outcome.result as { id: string }).id
  }
  return { bus, run, create }
}

describe('CommandBus', () => {
  it('tells of an undo which nodes kept what someone changed since', () => {
    const kept: unknown[] = []
    const { bus, run, create } = setup({ onStep: (step) => step.kind === 'undo' && kept.push(step.kept) })
    const [node, other] = [create(), create()]
    const agent = { actor: 'agent:a', turn: 't' } as const
    run('node.setParams', { id: node, params: { prompt: 'dusk', seed: 1 } }, agent)
    run('node.setParams', { id: other, params: { seed: 1 } }, agent)
    run('node.setParams', { id: node, params: { prompt: 'mine' } })
    expect(bus.undoParts({ steps: [3] }, { actor: 'user' }, 'keep')).toMatchObject({ ok: true })
    expect([kept, bus.document.nodes[node]!.params]).toEqual([[[node]], { prompt: 'mine' }])
  })

  it('tells of a step under one id as it is made, joined, undone and redone, and not of what the app does', () => {
    const steps: [number, string][] = []
    const { bus, run, create } = setup({ onStep: ({ id, kind }) => steps.push([id, kind]) })
    const node = create({ turn: 't' })
    run('node.setParams', { id: node, params: { prompt: 'a fox' } }, { turn: 't' })
    run('node.setParams', { id: node, params: { seed: 1 } }, { actor: 'system' })
    bus.undo({ actor: 'user' })
    bus.redo({ actor: 'user' })
    expect(steps).toEqual([
      [1, 'done'],
      [1, 'done'],
      [1, 'undo'],
      [1, 'redo'],
    ])
  })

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

  it.each([
    ['a record untouched since', 'a', 2, { ok: true, rev: 4 }],
    ['a record written since', 'b', 2, { ok: false, code: 'stale', rev: 3 }],
    ['a record it creates', 'new', 2, { ok: true, rev: 4 }],
    ['a revision the document never reached', 'a', 9, { ok: false, code: 'stale', rev: 3 }],
  ] as const)('judges a write based on an older revision by what it changes: %s', (_, target, baseRev, outcome) => {
    const { run, create } = setup()
    const ids = { a: create(), b: create() }
    run('node.setParams', { id: ids.b, params: { prompt: 'a fox' } })
    const write =
      target === 'new'
        ? run('node.create', { type: 'generate', position: { x: 0, y: 0 } }, { baseRev })
        : run('node.setParams', { id: ids[target], params: { steps: 20 } }, { baseRev })
    expect(write).toMatchObject(outcome)
  })

  it('refuses what authorize refuses before running it, leaving the document and revision as they were', () => {
    const { bus, run, create } = setup({
      authorize: ({ actor }, { effect }) => (actor !== 'user' && effect === 'destructive' ? 'not allowed' : null),
    })
    const a = create()
    const before = bus.document
    expect(run('node.delete', { ids: [a] }, { actor: 'agent:x' })).toEqual({ ok: false, code: 'denied', message: 'not allowed', rev: 1 })
    expect(bus.document).toBe(before)
  })

  it('refuses a write whose result check refuses, whoever runs it, leaving the document and revision as they were', () => {
    const { bus, run, create } = setup({
      check: (changes) => (changes.some((c) => c.after && 'params' in c.after && c.after.params['size'] === 0) ? 'no size' : null),
    })
    const a = create()
    const before = bus.document
    for (const actor of ['user', 'agent:x', 'system'] as const) {
      expect(run('node.setParams', { id: a, params: { size: 0 } }, { actor })).toEqual({
        ok: false,
        code: 'invalid_args',
        message: 'no size',
        rev: 1,
      })
    }
    expect(bus.document).toBe(before)
  })

  it.each([
    ['undo', 'undo', (bus: CommandBus) => bus.undo({ actor: 'agent:x' })],
    ['redo', 'redo', (bus: CommandBus) => bus.redo({ actor: 'agent:x' })],
    ['undoTurn', 'undo', (bus: CommandBus) => bus.undoTurn('t1', { actor: 'agent:x' })],
    ['undoByActor', 'undo', (bus: CommandBus) => bus.undoByActor('user', { actor: 'agent:x' })],
  ])('asks authorize about %s as the destructive command %s, and leaves the document as it was when refused', (_, id, travel) => {
    const { bus, create } = setup({
      authorize: ({ actor }, command) => (actor !== 'user' && command.effect === 'destructive' ? `${command.id} not allowed` : null),
    })
    create({ turn: 't1' })
    create()
    bus.undo({ actor: 'user' })
    const before = bus.document
    expect(travel(bus)).toEqual({ ok: false, code: 'denied', message: `${id} not allowed`, rev: 3 })
    expect(bus.document).toBe(before)
  })

  it.each(['undo', 'redo'] as const)(
    'counts the records an %s changes as written then, so a write based on an older revision is refused',
    (travel) => {
      const { bus, run, create } = setup()
      const a = create()
      run('node.setParams', { id: a, params: { prompt: 'fox' } })
      bus.undo({ actor: 'user' })
      if (travel === 'redo') bus.redo({ actor: 'user' })
      expect(run('node.setParams', { id: a, params: { steps: 1 } }, { baseRev: bus.rev - 1 })).toMatchObject({ ok: false, code: 'stale' })
    },
  )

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

  it('keeps a later line between the same ports and offers the disconnect again once that line leaves', () => {
    const { bus, run, create } = setup()
    const [a, b] = [{ actor: 'user:a' }, { actor: 'user:b' }] as const
    const line = { from: { node: create(), port: 'out' }, to: { node: create(), port: 'in' } }
    run('edge.connect', line)
    const old = Object.keys(bus.document.edges)[0]!
    run('edge.disconnect', { id: old }, a)
    run('edge.connect', line, b)
    const latest = bus.document
    expect(bus.undoPreview(a)?.conflicts).toEqual([{ table: 'edges', id: old, kind: 'kept' }])
    expect(bus.undoByActor(a.actor, a)).toMatchObject({ ok: false, code: 'conflict' })
    expect(bus.document).toBe(latest)
    expect(bus.undoRevOf(a)).toBeUndefined()
    run('edge.disconnect', { id: Object.keys(latest.edges)[0] }, b)
    expect(bus.undoRevOf(a)).toBeDefined()
    expect(bus.undoByActor(a.actor, a).ok).toBe(true)
    expect(Object.keys(bus.document.edges)).toEqual([old])
    expect(bus.redoByActor(a.actor, a).ok).toBe(true)
    expect(bus.document.edges).toEqual({})
  })

  it('puts a new line in the place of the one at its port, and one undo brings the old line back', () => {
    const { bus, run, create } = setup()
    const [a, b, c] = [create(), create(), create()]
    run('edge.connect', { from: { node: a, port: 'image' }, to: { node: c, port: 'init' } })
    const before = bus.document
    const old = Object.keys(before.edges)[0]
    expect(run('edge.connect', { from: { node: b, port: 'image' }, to: { node: c, port: 'init' }, replace: old })).toMatchObject({
      ok: true,
    })
    expect(Object.values(bus.document.edges).map((e) => e.from.node)).toEqual([b])
    bus.undo({ actor: 'user' })
    expect(bus.document).toEqual(before)
  })

  it('refuses to replace a line that arrives at another port', () => {
    const { bus, run, create } = setup()
    const [a, b, c] = [create(), create(), create()]
    run('edge.connect', { from: { node: a, port: 'image' }, to: { node: c, port: 'reference' } })
    const before = bus.document
    const old = Object.keys(before.edges)[0]
    const replacing = { from: { node: b, port: 'image' }, to: { node: c, port: 'init' }, replace: old }
    expect(run('edge.connect', replacing)).toMatchObject({ ok: false, code: 'failed' })
    expect(bus.document).toBe(before)
  })

  it('undoes one turn as one step, and a person editing in between keeps their edit', () => {
    const { bus, run, create } = setup()
    const agent = { actor: 'plugin:p1', turn: 't1' } as const
    const first = create(agent)
    const mine = create()
    run('node.setParams', { id: mine, params: { prompt: 'mine' } })
    const nodes = [first, create(agent)]
    expect(bus.undo({ actor: 'user' })).toMatchObject({ ok: true, result: { label: '添加卡片', kept: 0, nodes } })
    expect(Object.values(bus.document.nodes)).toMatchObject([{ id: mine, params: { prompt: 'mine' } }])
  })

  describe('a person beside an agent', () => {
    const me = { actor: 'user' } as const
    const agent = { actor: 'external:codex', turn: 't1', turnLabel: 'Codex：换成夜景' } as const

    /** The person wrote a prompt, the agent another over it and made a card, and the person then moved their own. */
    function beside() {
      const made = setup()
      const card = made.create()
      const write = (params: object, by: Partial<Invocation> = {}) => made.run('node.setParams', { id: card, params }, by)
      write({ prompt: 'day', seed: 1 })
      write({ prompt: 'night' }, agent)
      const theirs = made.create(agent)
      made.run('node.move', { moves: [{ id: card, position: { x: 5, y: 5 } }] })
      return { ...made, card, write, theirs, now: () => made.bus.document.nodes[card] }
    }

    it('takes back only their own steps, and none of what the agent wrote over', () => {
      const { bus, theirs, now } = beside()
      bus.undo(me)
      expect(now()).toMatchObject({ position: { x: 0, y: 0 }, params: { prompt: 'night', seed: 1 } })
      expect(bus.undo(me)).toMatchObject({ ok: true, result: { label: '修改', kept: 1 } })
      expect([now()?.params, !!bus.document.nodes[theirs]]).toEqual([{ prompt: 'night' }, true])
    })

    it('has having taken back the agent’s work as a step of their own, among the others in its place', () => {
      const { bus, write } = beside()
      const steps = [bus.document]
      bus.undoTurn('t1', me)
      steps.push(bus.document)
      write({ seed: 2 })
      steps.push(bus.document)
      expect(bus.undoLabel).toBe('修改')
      bus.undo(me)
      expect([bus.document, bus.undoLabel]).toEqual([steps[1], '撤销：Codex：换成夜景'])
      expect(bus.undo(me)).toMatchObject({ ok: true, result: { label: 'Codex：换成夜景', restored: true } })
      expect([bus.document, bus.redoLabel]).toEqual([steps[0], '撤销：Codex：换成夜景'])
      bus.redo(me)
      expect(bus.document).toEqual(steps[1])
      bus.redo(me)
      expect(bus.document).toEqual(steps[2])
    })

    it('has the agent’s work to take back by name again once their undo brought it back', () => {
      const { bus, now } = beside()
      bus.undoTurn('t1', me)
      bus.undo(me)
      expect(bus.undoTurn('t1', me)).toMatchObject({ ok: true })
      expect(now()?.params).toEqual({ prompt: 'day', seed: 1 })
    })

    it('no longer has it to redo after a new step of their own, nor does the agent', () => {
      const { bus, create } = beside()
      bus.undoTurn('t1', me)
      bus.undo(me)
      create()
      expect([bus.redoLabel, bus.redoLabelOf({ actor: 'external:codex' })]).toEqual([undefined, undefined])
    })

    it.each(['keep', 'replace'] as const)('redoes an undo told to %s later changes as it was, unless there are newer ones', (edited) => {
      const { bus, write, now } = beside()
      write({ prompt: 'mine' })
      const whole = bus.document
      bus.undoParts({ steps: bus.stepsOf('t1') }, me, edited)
      const after = bus.document
      bus.undo(me)
      expect(bus.document).toEqual(whole)
      bus.redo(me)
      expect(bus.document).toEqual(after)
      bus.undo(me)
      write({ prompt: 'theirs' }, { actor: 'user:b' })
      bus.redo(me)
      expect(now()?.params.prompt).toBe('theirs')
    })

    it('tells before their undo deletes again a card the agent had deleted, which someone changed since it was put back', () => {
      const { bus, run, card, write } = beside()
      run('node.delete', { ids: [card] }, agent)
      bus.undoTurn('t1', me)
      write({ prompt: 'theirs' }, { actor: 'user:b' })
      expect(bus.undoPreview()).toEqual({
        label: '撤销：Codex：换成夜景',
        conflicts: [{ table: 'nodes', id: card, kind: 'removes-edited' }],
      })
    })

    it('goes back and forth over their own steps to where they were, whatever agents did between', () => {
      for (let seed = 1; seed <= 25; seed++) {
        const { bus, run, create } = setup()
        const random = mulberry32(seed)
        const pick = <T>(items: T[]) => items[Math.floor(random() * items.length)]!
        const shared = [create({ actor: 'system' }), create({ actor: 'system' })]
        for (let i = 0; i < 30; i++) {
          const by: Partial<Invocation> = random() < 0.5 ? {} : { actor: 'agent:s1', turn: pick(['t1', 't2', 't3']) }
          const roll = random()
          if (roll < 0.2) create(by)
          else if (roll < 0.3) bus.undoTurn(pick(['t1', 't2', 't3']), me)
          else if (roll < 0.5) run('node.move', { moves: [{ id: pick(shared), position: { x: i, y: -i } }] }, by)
          else run('node.setParams', { id: pick(shared), params: { [`k${i % 3}`]: i } }, by)
        }
        const end = bus.document
        let presses = 0
        while (bus.undo(me).ok) presses++
        for (; presses > 0; presses--) bus.redo(me)
        expect(bus.document).toEqual(end)
      }
    })
  })

  it('names the nodes a step wrote in its order, when it is undone and when it is redone', () => {
    const { bus, run, create } = setup()
    const nodes = [create(), create(), create()].reverse()
    run('node.move', { moves: nodes.map((id) => ({ id, position: { x: 5, y: 5 } })) })
    for (const travel of ['undo', 'redo'] as const) expect(bus[travel]({ actor: 'user' })).toMatchObject({ ok: true, result: { nodes } })
  })

  it('keeps a later write by someone else to a field the turn wrote, and counts it as kept', () => {
    const { bus, run, create } = setup()
    const agent = { actor: 'plugin:p1', turn: 't1' } as const
    const a = create()
    run('node.setParams', { id: a, params: { prompt: 'fox' } }, agent)
    run('node.setParams', { id: a, params: { prompt: 'cat' } })
    run('node.move', { moves: [{ id: a, position: { x: 5, y: 5 } }] }, agent)
    expect(bus.undo({ actor: 'user' })).toMatchObject({ ok: true, result: { kept: 1 } })
    expect(bus.document.nodes[a]).toMatchObject({ params: { prompt: 'cat' }, position: { x: 0, y: 0 } })
  })

  it.each([
    ['undoing every step', (bus: CommandBus) => undoAll(bus)],
    ['undoing the turn by name first', (bus: CommandBus) => (bus.undoTurn('t1', { actor: 'user' }), undoAll(bus))],
  ])('returns to the start after %s when a person edits a field inside a turn', (_, undo) => {
    const { bus, run, create } = setup()
    const agent = { actor: 'plugin:p1', turn: 't1' } as const
    const a = create({ actor: 'system' })
    const b = create({ actor: 'system' })
    const start = bus.document
    run('node.setParams', { id: a, params: { prompt: 'fox' } }, agent)
    run('node.setParams', { id: a, params: { prompt: 'cat' } })
    run('node.move', { moves: [{ id: b, position: { x: 5, y: 5 } }] }, agent)
    undo(bus)
    expect(bus.document).toEqual(start)
  })

  it.each([
    [
      'the turn wrote the field twice',
      [
        ['plugin:p1', { prompt: 'fox' }],
        ['plugin:p1', { prompt: 'wolf' }],
        ['user', { prompt: 'dog' }],
      ],
      {},
    ],
    [
      'a system write landed in between',
      [
        ['plugin:p1', { prompt: 'fox' }],
        ['system', { seed: 7 }],
        ['user', { prompt: 'cat' }],
      ],
      { seed: 7 },
    ],
  ] as const)('puts back the parameters from before a turn after undoing everything, when %s', (_, writes, start) => {
    const { bus, run, create } = setup()
    const a = create({ actor: 'system' })
    const b = create({ actor: 'system' })
    for (const [actor, params] of writes)
      run('node.setParams', { id: a, params }, actor === 'plugin:p1' ? { actor, turn: 't1' } : { actor })
    run('node.move', { moves: [{ id: b, position: { x: 5, y: 5 } }] }, { actor: 'plugin:p1', turn: 't1' })
    undoAll(bus)
    expect(bus.document.nodes[a]?.params).toEqual(start)
  })

  it('does not bring back a node a turn made and a person then deleted once both are undone', () => {
    const { bus, run, create } = setup()
    const agent = { actor: 'plugin:p1', turn: 't1' } as const
    const a = create(agent)
    run('node.delete', { ids: [a] })
    create(agent)
    undoAll(bus)
    expect(bus.document).toEqual(emptyDocument())
  })

  it('does not count a record the turn made and someone else deleted as kept', () => {
    const { bus, run, create } = setup()
    const agent = { actor: 'plugin:p1', turn: 't1' } as const
    const a = create(agent)
    run('node.setParams', { id: a, params: { prompt: 'fox' } }, agent)
    run('node.delete', { ids: [a] }, { actor: 'system' })
    create(agent)
    expect(bus.undo({ actor: 'user' })).toMatchObject({ ok: true, result: { kept: 0 } })
  })

  it('leaves other steps alone when a turn continues after its step was passed over with nothing to take back', () => {
    const { bus, run, create } = setup()
    const agent = { actor: 'plugin:p1', turn: 't1' } as const
    const a = create()
    run('node.setParams', { id: a, params: { prompt: 'fox' } }, agent)
    run('node.setParams', { id: a, params: { prompt: 'cat' } }, { actor: 'system' })
    expect(bus.undoTurn('t1', { actor: 'user' })).toMatchObject({ ok: false, code: 'nothing_to_undo' })
    create()
    create(agent)
    bus.undo({ actor: 'user' })
    bus.undo({ actor: 'user' })
    expect(Object.keys(bus.document.nodes)).toEqual([a])
  })

  it('undoes a turn that is not the newest step and leaves the steps made after it', () => {
    const { bus, run, create } = setup()
    create({ actor: 'agent:s1', turn: 't1' })
    const mine = create()
    run('node.setParams', { id: mine, params: { prompt: 'mine' } })
    expect(bus.undoTurn('t1', { actor: 'user' })).toMatchObject({ ok: true })
    expect(Object.values(bus.document.nodes)).toMatchObject([{ id: mine, params: { prompt: 'mine' } }])
    expect(bus.undoLabel).toBe('撤销：添加卡片')
    expect(bus.undoTurn('t1', { actor: 'user' })).toMatchObject({ ok: false, code: 'nothing_to_undo' })
  })

  it('brings back a turn undone out of order, after which the turn can be undone by name again', () => {
    const { bus, create } = setup()
    const a = create({ actor: 'agent:s1', turn: 't1' })
    create()
    bus.undoTurn('t1', { actor: 'user' })
    bus.undo({ actor: 'user' })
    expect(bus.document.nodes[a]).toBeDefined()
    expect(bus.undoTurn('t1', { actor: 'user' })).toMatchObject({ ok: true })
    expect(bus.document.nodes[a]).toBeUndefined()
  })

  it("undoByActor reverts one actor's newest step and keeps another's later edit", () => {
    const { bus, run, create } = setup()
    const a = create()
    run('node.setParams', { id: a, params: { prompt: 'fox', steps: 4 } }, { actor: 'external:c1' })
    run('node.setParams', { id: a, params: { steps: 8 } })
    expect(bus.undoByActor('external:c1', { actor: 'user' })).toMatchObject({ ok: true, result: { kept: 1 } })
    expect(bus.document.nodes[a]?.params).toEqual({ steps: 8 })
    expect(bus.undoLabel).toBe('修改')
  })

  it("redoByActor brings back one actor's undone step and leaves another's to redo", () => {
    const { bus, create } = setup()
    const a = create({ actor: 'user:p1' })
    const b = create({ actor: 'user:p2' })
    bus.undoByActor('user:p1', { actor: 'user:p1' })
    bus.undoByActor('user:p2', { actor: 'user:p2' })
    const [p1, p2] = [{ actor: 'user:p1' }, { actor: 'user:p2' }] as const
    expect([bus.redoLabelOf(p1), bus.undoLabelOf(p1)]).toEqual(['添加卡片', undefined])
    expect(bus.redoByActor('user:p1', { actor: 'user:p1' })).toMatchObject({ ok: true })
    expect([bus.document.nodes[a], bus.document.nodes[b]]).toEqual([expect.anything(), undefined])
    expect([bus.redoLabelOf(p1), bus.undoLabelOf(p1), bus.redoLabelOf(p2)]).toEqual([undefined, '添加卡片', '添加卡片'])
  })

  /** A's step, A's agent's turn and B's step after them, each kept under its person's account. */
  function twoPeople() {
    const { bus, run, create } = setup()
    const mine = create({ actor: 'user:a', account: 'a' })
    const agents = create({ actor: 'agent:a', turn: 't1', turnLabel: 'Agent：加一张', account: 'a' })
    const theirs = create({ actor: 'user:b', account: 'b' })
    return { bus, run, create, mine, agents, theirs }
  }

  it("undoByAccount takes back a person's own steps, never another person's or their agent's while it works", () => {
    const { bus, mine, agents, theirs } = twoPeople()
    const undo = () => bus.undoByAccount('a', { actor: 'user:a' })
    expect([undo(), undo()]).toMatchObject([
      { ok: true, result: { label: '添加卡片' } },
      { ok: false, code: 'nothing_to_undo' },
    ])
    expect([mine, agents, theirs].map((id) => bus.document.nodes[id] !== undefined)).toEqual([false, true, true])
  })

  it("redoByAccount brings back a person's undone step and leaves another's to redo", () => {
    const { bus, mine, theirs } = twoPeople()
    bus.undoByAccount('a', { actor: 'user:a' })
    bus.undoByAccount('b', { actor: 'user:b' })
    expect(bus.redoByAccount('a', { actor: 'user:a' })).toMatchObject({ ok: true, result: { label: '添加卡片' } })
    expect([bus.document.nodes[mine] !== undefined, bus.document.nodes[theirs]]).toEqual([true, undefined])
    expect([bus.redoLabelOf({ account: 'a' }), bus.redoLabelOf({ account: 'b' })]).toEqual([undefined, '添加卡片'])
  })

  it('ends the redo of the person a new step is kept under, whichever of their actors made the undone step', () => {
    const { bus, create } = twoPeople()
    bus.undoByAccount('a', { actor: 'user:a' })
    create({ actor: 'user:a', account: 'a' })
    expect(bus.redoByAccount('a', { actor: 'user:a' })).toMatchObject({ ok: false, code: 'nothing_to_redo' })
  })

  it.each([
    ['someone else wrote it since', ['agent:x'], 'agent:x'],
    ['someone else wrote it, then the sender', ['agent:x', 'user:p1'], 'agent:x'],
    ['the newest of two others', ['agent:x', 'user:p2', 'user:p1'], 'user:p2'],
    ['only the sender wrote it since', ['user:p1'], undefined],
    ['only a run stored its results since', ['system'], undefined],
  ] as const)('names who else wrote what a stale write changes: %s', (_, writers, by) => {
    const { run, create } = setup()
    const a = create()
    for (const [i, actor] of writers.entries()) run('node.setParams', { id: a, params: { steps: i } }, { actor })
    const stale = run('node.setParams', { id: a, params: { prompt: 'fox' } }, { actor: 'user:p1', baseRev: 1 })
    expect(stale).toEqual({ ok: false, code: 'stale', message: expect.any(String), rev: 1 + writers.length, ...(by ? { by } : {}) })
  })

  it('runs an invocation sent again under its id once, and answers it as the first time, whatever came after it', () => {
    const { bus, run, create } = setup()
    const a = create()
    const prompted = () => run('node.setParams', { id: a, params: { prompt: 'fox' } }, { id: 'save-1', baseRev: 1 })
    const first = prompted()
    run('node.setParams', { id: a, params: { prompt: 'a red fox' } }, { actor: 'agent:x' })
    expect([prompted(), first]).toEqual([first, { ok: true, result: undefined, rev: 2 }])
    expect([bus.rev, bus.document.nodes[a]?.params]).toEqual([3, { prompt: 'a red fox' }])
  })

  it.each([
    ['the first was refused', 'user', { ok: false, code: 'stale' }],
    ['it is another person’s id', 'user:p2', { ok: true }],
  ] as const)('runs an invocation whose id came before when %s', (_, actor, answer) => {
    const { bus, run, create } = setup()
    const a = create()
    const prompted = (prompt: string, from: Invocation['actor'], baseRev?: number) =>
      run('node.setParams', { id: a, params: { prompt } }, { id: 'save-1', actor: from, ...(baseRev === undefined ? {} : { baseRev }) })
    expect(prompted('fox', actor, answer.ok ? undefined : 9)).toMatchObject(answer)
    expect([prompted('owl', 'user').ok, bus.document.nodes[a]?.params]).toEqual([true, { prompt: 'owl' }])
  })

  it('refuses an id that was another invocation’s, and one so old that nobody knows what came of it', () => {
    const { bus, run, create } = setup()
    const a = create()
    const prompted = (id: string, prompt: string, baseRev: number) => run('node.setParams', { id: a, params: { prompt } }, { id, baseRev })
    prompted('save-1', 'fox', 1)
    expect(prompted('save-1', 'owl', 2)).toMatchObject({ ok: false, code: 'invalid_args' })
    for (let i = 2; i <= 10_002; i++) prompted(`save-${i}`, 'owl', bus.rev)
    const { rev } = bus
    expect(prompted('save-1', 'fox', 1)).toMatchObject({ ok: false, code: 'forgotten', rev })
    expect([prompted('save-10003', 'hen', rev).ok, bus.document.nodes[a]?.params]).toEqual([true, { prompt: 'hen' }])
  })

  it('previews the later writes an undo keeps or deletes without changing the document', () => {
    const { bus, run, create } = setup()
    const agent = { actor: 'agent:s1', turn: 't1', turnLabel: 'Agent：换成夜景' } as const
    const a = create()
    const b = create(agent)
    run('node.setParams', { id: a, params: { prompt: 'night' } }, agent)
    run('node.setParams', { id: a, params: { prompt: 'day' } })
    run('node.setParams', { id: b, params: { prompt: 'mine' } })
    run('edge.connect', { from: { node: a, port: 'image' }, to: { node: b, port: 'reference' } })
    const [edge] = Object.keys(bus.document.edges)
    const { document, rev } = bus
    const preview = bus.undoPreview({ turn: 't1' })
    expect(preview?.label).toBe('Agent：换成夜景')
    expect(preview?.conflicts).toEqual(
      expect.arrayContaining([
        { table: 'nodes', id: a, kind: 'kept' },
        { table: 'nodes', id: b, kind: 'removes-edited' },
        { table: 'edges', id: edge, kind: 'removes-edited' },
      ]),
    )
    expect(preview?.conflicts).toHaveLength(3)
    expect(bus.document).toBe(document)
    expect(bus.rev).toBe(rev)
  })

  /** A turn that made cards `a` and `b` with a line from one to the other, and changed one there was. */
  function task(options: Parameters<typeof setup>[0] = {}) {
    const made = setup(options)
    const agent = { actor: 'agent:s1', turn: 't1' } as const
    const old = made.create()
    made.run('node.setParams', { id: old, params: { prompt: 'day', seed: 1 } })
    const [a, b] = [made.create(agent), made.create(agent)]
    made.run('edge.connect', { from: { node: a, port: 'image' }, to: { node: b, port: 'reference' } }, agent)
    made.run('node.setParams', { id: old, params: { prompt: 'night' } }, agent)
    const [line] = Object.keys(made.bus.document.edges)
    return { ...made, agent, old, a, b, line: line! }
  }
  const undoing = { actor: 'user' } as const

  it('keeps a card an undone step made that the host holds, with the lines the step drew to it, and takes back the rest', () => {
    const { bus, run, agent, old, a, b, line } = task({
      holds: (node, made) => 'image' in node.params && !('image' in (made?.params ?? {})),
    })
    run('node.setParams', { id: b, params: { image: 'x' } }, { actor: 'system' })
    run('node.setParams', { id: b, params: { seed: 7 } }, agent)
    expect(bus.undoTurn('t1', undoing)).toMatchObject({ ok: true, result: { held: [b] } })
    expect(bus.document.nodes).toEqual({
      [old]: expect.objectContaining({ params: { prompt: 'day', seed: 1 } }),
      [b]: expect.objectContaining({ params: { image: 'x', seed: 7 } }),
    })
    expect([bus.document.nodes[a], bus.document.edges[line]]).toEqual([undefined, undefined])
  })

  it('does not put back a line a step had replaced on a card that stays', () => {
    const { bus, run, agent, old, b, line } = task({ holds: (node) => 'image' in node.params })
    run('edge.disconnect', { id: line }, agent)
    run('edge.connect', { from: { node: old, port: 'image' }, to: { node: b, port: 'reference' } }, agent)
    run('node.setParams', { id: b, params: { image: 'x' } }, { actor: 'system' })
    bus.undoTurn('t1', undoing)
    expect(Object.values(bus.document.edges).map((e) => e.from.node)).toEqual([old])
  })

  it('takes back what a turn did to one card, with the lines of one it made, and brings back that alone', () => {
    const { bus, old, a, b, line } = task()
    const [whole, id] = [bus.document, 3]
    expect(bus.undoParts({ steps: [id], nodes: [b] }, undoing)).toMatchObject({ ok: true })
    expect([Object.keys(bus.document.nodes), bus.document.edges, bus.document.nodes[old]!.params.prompt]).toEqual([[old, a], {}, 'night'])
    expect(bus.undo(undoing)).toMatchObject({ ok: true })
    expect(bus.document).toEqual(whole)
    expect(bus.document.edges[line]).toBeDefined()
  })

  it('leaves the rest of a turn to undo once a part of it was taken back', () => {
    const { bus, old, b } = task()
    bus.undoParts({ steps: [3], nodes: [b] }, undoing)
    expect(bus.undoTurn('t1', undoing)).toMatchObject({ ok: true })
    expect(bus.document.nodes).toEqual({ [old]: expect.objectContaining({ params: { prompt: 'day', seed: 1 } }) })
  })

  it('takes back several steps as one, which one undo brings back', () => {
    const steps = new Set<number>()
    const { bus, run, old, agent } = task({ onStep: ({ id }) => steps.add(id) })
    bus.endTurn('t1')
    run('node.setParams', { id: old, params: { prompt: 'dusk' } }, agent)
    const whole = bus.document
    bus.undoParts({ steps: [...steps].slice(-2) }, undoing)
    expect(bus.document.nodes).toEqual({ [old]: expect.objectContaining({ params: { prompt: 'day', seed: 1 } }) })
    bus.undo(undoing)
    expect(bus.document).toEqual(whole)
  })

  it.each([
    ['lets a later edit stand', undefined, 'mine', false],
    ['keeps it and a card the turn made that was edited', 'keep', 'mine', true],
    ['puts back what the turn replaced and deletes the card', 'replace', 'day', false],
  ] as const)('%s, as it is told to, and undone goes back to what there was', (_, edited, prompt, stays) => {
    const { bus, run, old, a, b, line } = task()
    run('node.setParams', { id: old, params: { prompt: 'mine' } })
    run('node.setParams', { id: b, params: { prompt: 'mine' } })
    const whole = bus.document
    expect(bus.undoParts({ steps: [3] }, undoing, edited)).toMatchObject({ ok: true })
    expect([bus.document.nodes[old]!.params.prompt, bus.document.nodes[a], !!bus.document.nodes[b]]).toEqual([prompt, undefined, stays])
    bus.undo(undoing)
    expect(bus.document.nodes).toEqual(whole.nodes)
    expect(bus.document.edges[line]).toBeDefined()
  })

  it('keeps a card the turn made that someone has drawn a line to', () => {
    const { bus, run, old, a } = task()
    run('edge.connect', { from: { node: a, port: 'image' }, to: { node: old, port: 'reference' } })
    bus.undoParts({ steps: [3] }, undoing, 'keep')
    expect([Object.keys(bus.document.nodes), Object.values(bus.document.edges).map((e) => e.to.node)]).toEqual([[old, a], [old]])
  })

  it.each<[string, (made: ReturnType<typeof task>) => void, string[]]>([
    ['a card of the step', ({ run, b }) => run('node.setParams', { id: b, params: { prompt: 'mine' } }), ['b']],
    [
      'the lines drawn to one',
      ({ run, old, b }) => run('edge.connect', { from: { node: b, port: 'image' }, to: { node: old, port: 'reference' } }),
      ['line'],
    ],
  ])('still tells of what others did to %s once the step was undone and brought back', (_, edit, told) => {
    const made = task()
    const { bus, b } = made
    edit(made)
    const met = () => (bus.undoPreview({ turn: 't1' })?.conflicts ?? []).map(({ id, kind }) => [id === b ? 'b' : 'line', kind])
    const wanted = told.map((id) => [id, 'removes-edited'])
    for (let i = 0; i < 2; i++) {
      expect(met()).toEqual(wanted)
      bus.undoTurn('t1', undoing)
      bus.undo(undoing)
    }
    const whole = bus.document
    bus.undoParts({ steps: [3] }, undoing, 'keep')
    expect(bus.document.nodes[b]).toEqual(whole.nodes[b])
  })

  it('tells of a line someone drew to a card that stays however often the step was undone and brought back', () => {
    const { bus, run, agent, a, b, line } = task({ holds: (node) => 'image' in node.params })
    run('edge.disconnect', { id: line }, agent)
    run('edge.connect', { from: { node: a, port: 'image' }, to: { node: b, port: 'init' } })
    const theirs = Object.keys(bus.document.edges)[0]!
    bus.undoParts({ steps: bus.stepsOf('t1') }, undoing)
    bus.undo(undoing)
    run('node.setParams', { id: b, params: { image: 'x' } }, { actor: 'system' })
    for (let i = 0; i < 3; i++) {
      expect(bus.undoPreview({ steps: bus.stepsOf('t1') })?.conflicts).toContainEqual({
        table: 'edges',
        id: theirs,
        kind: 'removes-edited',
      })
      bus.undoParts({ steps: bus.stepsOf('t1') }, undoing)
      bus.undo(undoing)
    }
  })

  it('still keeps words of others that an undo brought back with the step it follows', () => {
    const { bus, run, old } = task({ prose: () => ['prompt'] })
    run('node.setParams', { id: old, params: { prompt: 'mine' } })
    bus.undoParts({ steps: [3] }, undoing, 'replace')
    bus.undo(undoing)
    expect(bus.undoPreview({ turn: 't1' })?.conflicts).toEqual([{ table: 'nodes', id: old, kind: 'kept' }])
    bus.undoTurn('t1', undoing)
    expect(bus.document.nodes[old]!.params).toEqual({ prompt: 'mine', seed: 1 })
  })

  it.each([
    ['puts back the line someone drew to it that the step took away', false],
    ['says so where a line of the step’s has the place of that by now', true],
  ])('keeping a card a step made, %s', (_, replaced) => {
    const { bus, run, agent, old, b, line } = task({ holds: (node) => 'image' in node.params })
    run('edge.disconnect', { id: line }, agent)
    run('node.setParams', { id: b, params: { image: 'x' } }, { actor: 'system' })
    const to = { node: b, port: 'init' }
    run('edge.connect', { from: { node: old, port: 'image' }, to })
    const theirs = Object.keys(bus.document.edges)[0]!
    run('edge.disconnect', { id: theirs }, agent)
    if (replaced) run('edge.connect', { from: { node: old, port: 'image' }, to }, agent)
    expect(bus.undoTurn('t1', undoing)).toMatchObject({ ok: true, result: { kept: replaced ? 1 : 0, held: [b] } })
    expect(Object.keys(bus.document.edges).map((id) => id === theirs)).toEqual([!replaced])
  })

  it('leaves the line from a card that stays to another when only the first is taken back', () => {
    const { bus, run, a, b, line } = task({ holds: (node) => 'image' in node.params })
    for (const id of [a, b]) run('node.setParams', { id, params: { image: 'x' } }, { actor: 'system' })
    bus.undoParts({ steps: [3], nodes: [a] }, undoing)
    expect(Object.keys(bus.document.edges)).toEqual([line])
  })

  it('refuses a write its sender says goes over what it has not seen, by what the write changes', () => {
    const { bus, run, old } = task()
    const unseen: Invocation['unseen'] = (changes) => (changes.some((c) => c.id === old) ? 'not seen' : null)
    const before = bus.document
    expect(run('node.setParams', { id: old, params: { seed: 2 } }, { unseen })).toMatchObject({ code: 'stale', message: 'not seen' })
    expect(bus.document).toBe(before)
  })

  it.each([
    ['undoTurn of another turn', (bus: CommandBus) => bus.undoTurn('t2', { actor: 'user' })],
    ['undoByActor', (bus: CommandBus) => bus.undoByActor('external:c1', { actor: 'user' })],
    ['endTurn', (bus: CommandBus) => bus.endTurn('t1')],
  ])('ends a turn on %s, so its next command is a step of its own', (_, end) => {
    const { bus, create } = setup()
    const agent = { actor: 'agent:s1', turn: 't1' } as const
    create({ actor: 'agent:s1', turn: 't2' })
    create({ actor: 'external:c1' })
    const a = create(agent)
    end(bus)
    create(agent)
    bus.undo({ actor: 'user' })
    expect(bus.document.nodes[a]).toBeDefined()
  })

  it('gives what a turn’s steps wrote oldest first, and leaves out a step of it that was undone', () => {
    const { bus, run, create } = setup()
    const agent = { actor: 'agent:s1', turn: 't1' } as const
    const a = create(agent)
    create()
    // The person's undo ends the turn's step, so what the turn writes next is a step of its own.
    bus.undo({ actor: 'user' })
    run('node.setParams', { id: a, params: { prompt: 'fox' } }, agent)
    const b = create(agent)
    const written = () => bus.turnChanges('t1').map((c) => [c.id, c.before === undefined, c.after === undefined])
    expect(written()).toEqual([
      [a, true, false],
      [a, false, false],
      [b, true, false],
    ])
    bus.undoTurn('t1', { actor: 'user' })
    expect(written()).toEqual([[a, true, false]])
  })

  it('ends only the turn endTurn names', () => {
    const { bus, create } = setup()
    const a = create({ actor: 'plugin:p1', turn: 't1' })
    create({ actor: 'plugin:p2', turn: 't2' })
    bus.endTurn('t1')
    create({ actor: 'plugin:p2', turn: 't2' })
    bus.undo({ actor: 'user' })
    expect(Object.keys(bus.document.nodes)).toEqual([a])
  })

  it.each([
    ['its label when the turn has one', { turnLabel: 'Agent：换成夜景' }, 'Agent：换成夜景'],
    ['its first command otherwise', {}, '添加卡片'],
  ])('names a turn in the undo history after %s', (_, extra, label) => {
    const { bus, run, create } = setup()
    const agent = { actor: 'plugin:p1', turn: 't1', ...extra } as const
    const a = create(agent)
    run('node.setParams', { id: a, params: { prompt: 'fox' } }, agent)
    expect(bus.undoLabel).toBe(label)
  })

  it('keeps a later system write when undoing the edit it landed on', () => {
    const { bus, run, create } = setup()
    const a = create()
    run('node.setParams', { id: a, params: { prompt: 'fox' } })
    run('node.move', { moves: [{ id: a, position: { x: 5, y: 5 } }] }, { actor: 'system' })
    expect(bus.undoLabel).toBe('修改')
    bus.undo({ actor: 'user' })
    expect(bus.document.nodes[a]).toMatchObject({ params: {}, position: { x: 5, y: 5 } })
  })

  it('clears redo after a new edit', () => {
    const { bus, run, create } = setup()
    const a = create()
    run('node.setParams', { id: a, params: { steps: 1 } })
    bus.undo({ actor: 'user' })
    expect(bus.redoLabel).toBe('修改')
    run('node.setParams', { id: a, params: { steps: 2 } })
    expect(bus.redo({ actor: 'user' })).toMatchObject({ ok: false, code: 'nothing_to_redo' })
  })

  it.each(['user', 'user:p2', 'agent:s1'] as const)(
    "keeps a person's redo when %s edits after their undo, and the redo keeps that edit",
    (other) => {
      const { bus, run, create } = setup()
      const a = create()
      run('node.setParams', { id: a, params: { prompt: 'fox' } }, { actor: 'user:p1' })
      bus.undoByActor('user:p1', { actor: 'user:p1' })
      run('node.setParams', { id: a, params: { steps: 8 } }, { actor: other })
      expect(bus.redoByActor('user:p1', { actor: 'user:p1' })).toMatchObject({ ok: true })
      expect(bus.document.nodes[a]?.params).toEqual({ prompt: 'fox', steps: 8 })
    },
  )

  it.each([
    ['user:p2', 'sets its prompt', (a: string) => ({ command: 'node.setParams', args: { id: a, params: { prompt: 'B work' } } })],
    [
      'agent:s1',
      'connects an edge to it',
      (a: string, b: string) => ({ command: 'edge.connect', args: { from: { node: b, port: 'out' }, to: { node: a, port: 'in' } } }),
    ],
  ] as const)("ends a person's redo of a delete when %s %s after the undo, so the redo cannot remove that work", (other, _, step) => {
    const { bus, run, create } = setup()
    const a = create()
    const b = create()
    run('node.delete', { ids: [a] }, { actor: 'user:p1' })
    bus.undoByActor('user:p1', { actor: 'user:p1' })
    const { command, args } = step(a, b)
    run(command, args, { actor: other })
    const after = bus.document
    expect(bus.redoByActor('user:p1', { actor: 'user:p1' })).toMatchObject({ ok: false, code: 'nothing_to_redo' })
    expect(bus.document).toBe(after)
  })

  it("leaves another person's steps out of the owner's undo and redo", () => {
    const { bus, create } = setup()
    const mine = create()
    const theirs = create({ actor: 'user:p1' })
    bus.undoByActor('user:p1', { actor: 'user:p1' })
    expect(bus.redoLabel).toBeUndefined()
    bus.redoByActor('user:p1', { actor: 'user:p1' })
    expect(bus.undo({ actor: 'user' })).toMatchObject({ ok: true })
    expect([bus.document.nodes[mine], bus.document.nodes[theirs]]).toEqual([undefined, expect.anything()])
    expect(bus.undo({ actor: 'user' })).toMatchObject({ ok: false, code: 'nothing_to_undo' })
  })

  it('keeps another write to one parameter when undoing a change to a different parameter', () => {
    const { bus, run, create } = setup()
    const a = create()
    run('node.setParams', { id: a, params: { prompt: 'fox' } })
    run('node.setParams', { id: a, params: { result: 'run1' } }, { actor: 'system' })
    expect(bus.undo({ actor: 'user' })).toMatchObject({ ok: true, result: { label: '修改', kept: 0 } })
    expect(bus.document.nodes[a]?.params).toEqual({ result: 'run1' })
  })

  it('passes over a step that has nothing left to take back instead of reporting it undone', () => {
    const { bus, run, create } = setup()
    const a = create()
    run('node.setParams', { id: a, params: { prompt: 'fox' } })
    run('node.setParams', { id: a, params: { prompt: 'cat' } }, { actor: 'system' })
    expect(bus.undo({ actor: 'user' })).toMatchObject({ ok: true, result: { label: '添加卡片' } })
    expect(bus.document).toEqual(emptyDocument())
  })

  it.each(['undo', 'redo'] as const)('can %s a step it passed over once whoever wrote over it has undone that', (travel) => {
    const { bus, run, create } = setup()
    const [a, b] = [{ actor: 'user:a' }, { actor: 'user:b' }] as const
    const press = () => (travel === 'undo' ? bus.undoByActor('user:a', a) : bus.redoByActor('user:a', a))
    const id = create({ actor: 'system' })
    if (travel === 'undo') create(a)
    run('node.setParams', { id, params: { prompt: 'A' } }, a)
    if (travel === 'redo') {
      create(a)
      bus.undoByActor('user:a', a)
      bus.undoByActor('user:a', a)
    }
    run('node.setParams', { id, params: { prompt: 'B' } }, b)
    expect(press()).toMatchObject({ ok: true, result: { label: '添加卡片' } })
    bus.undoByActor('user:b', b)
    expect(press()).toMatchObject({ ok: true, result: { label: '修改' } })
    expect(bus.document.nodes[id]?.params).toEqual(travel === 'undo' ? {} : { prompt: 'A' })
  })

  /**
   * The person edits a picture's prompt (revision 3) and then removes one of its results (4); a run lands its result in
   * the field the removal wrote (5), so the removal has nothing left to take back.
   */
  function overwritten() {
    const { bus, run, create } = setup()
    const a = create()
    run('node.setParams', { id: a, params: { results: ['old', 'kept'] } }, { actor: 'system' })
    run('node.setParams', { id: a, params: { prompt: 'fox' } })
    run('node.setParams', { id: a, params: { results: ['kept'] } })
    run('node.setParams', { id: a, params: { results: ['kept', 'new'] } }, { actor: 'system' })
    return { bus, a }
  }

  it('names as the step undo takes back the one it would take, not a newer one with nothing left to take back', () => {
    const { bus, run, create } = setup()
    const a = create()
    run('node.setParams', { id: a, params: { prompt: 'fox' } })
    run('node.setParams', { id: a, params: { prompt: 'cat' } }, { actor: 'system' })
    expect([bus.undoLabel, bus.undoRevOf(undefined)]).toEqual(['添加卡片', 1])
  })

  it('names no step to redo when the undone one has nothing left to bring back', () => {
    const { bus, run, create } = setup()
    const a = create()
    run('node.setParams', { id: a, params: { prompt: 'fox' } })
    bus.undo({ actor: 'user' })
    run('node.setParams', { id: a, params: { prompt: 'cat' } }, { actor: 'system' })
    expect(bus.redoLabel).toBeUndefined()
  })

  it('names other steps to undo and redo after each thing that changes which are next', () => {
    const { bus, run, create } = setup()
    const [a, b] = [{ actor: 'user:a' }, { actor: 'user:b' }] as const
    const names = () => [bus.undoLabelOf(a), bus.redoLabelOf(a)]
    const [from, to] = [create(b), create(b)]
    const line = run('edge.connect', { from: { node: from, port: 'out' }, to: { node: to, port: 'in' } }, b)
    create(a)
    expect(names()).toEqual(['添加卡片', undefined])
    run('edge.disconnect', { id: line.ok && (line.result as { id: string }).id }, a)
    expect(names()).toEqual(['断开连线', undefined])
    bus.undoByActor('user:a', a)
    expect(names()).toEqual(['添加卡片', '断开连线'])
    bus.redoByActor('user:a', a)
    expect(names()).toEqual(['断开连线', undefined])
    // The line cannot come back while one of its cards is gone.
    run('node.delete', { ids: [from] }, b)
    expect(names()).toEqual(['添加卡片', undefined])
    bus.undoByActor('user:b', b)
    expect(names()).toEqual(['断开连线', undefined])
    bus.undoByActor('user:a', a)
    expect(names()).toEqual(['添加卡片', '断开连线'])
    create(a)
    expect(names()).toEqual(['添加卡片', undefined])
  })

  it('compares nothing again for the name of one’s next step until a record in one’s steps is written', () => {
    let compared = 0
    const { bus, run, create } = setup({ basis: () => void compared++ })
    const [a, b] = [{ actor: 'user:a' }, { actor: 'user:b' }] as const
    const [mine, other] = [create(a), create(b)]
    run('node.setParams', { id: mine, params: { v: 1 } }, a)
    run('node.setParams', { id: mine, params: { v: 2 } }, b)
    for (let i = 0; i < 50; i++) run('node.setParams', { id: mine, params: { w: i } }, b)
    expect(bus.undoLabelOf(a)).toBe('添加卡片')
    // The versions of the one step someone wrote over, however many edits followed.
    expect(compared).toBe(3)
    run('node.setParams', { id: other, params: { v: 1 } }, b)
    expect(bus.undoLabelOf(a)).toBe('添加卡片')
    expect(compared).toBe(3)
    run('node.setParams', { id: mine, params: { v: 1 } }, b)
    expect(bus.undoLabelOf(a)).toBe('修改')
  })

  it('refuses an undo naming a step with nothing left to take back, and leaves the older step to undo', () => {
    const { bus, a } = overwritten()
    expect(bus.undo({ actor: 'user', baseRev: 5, step: 4 })).toMatchObject({ ok: false, code: 'other_step', rev: 5 })
    expect(bus.document.nodes[a]?.params).toEqual({ results: ['kept', 'new'], prompt: 'fox' })
    expect(bus.undo({ actor: 'user', baseRev: 5, step: 3 })).toMatchObject({ ok: true, rev: 6 })
    expect(bus.document.nodes[a]?.params).toEqual({ results: ['kept', 'new'] })
  })

  it('refuses a redo naming a step that another’s edit has ended, and leaves the older one of the same name to redo', () => {
    const { bus, run, create } = setup()
    const [a, b] = [create(), create()]
    run('node.delete', { ids: [a] })
    run('node.delete', { ids: [b] })
    bus.undo({ actor: 'user' })
    const older = bus.redoRevOf(undefined)
    const undone = bus.undo({ actor: 'user' })
    expect([undone, bus.redoRevOf(undefined)]).toMatchObject([{ ok: true, result: { rev: undone.rev } }, undone.rev])
    run('node.setParams', { id: a, params: { prompt: 'fox' } }, { actor: 'agent:s1' })
    expect(bus.redoRevOf(undefined)).toBe(older)
    expect(bus.redo({ actor: 'user', step: undone.rev })).toMatchObject({ ok: false, code: 'other_step' })
    expect(Object.keys(bus.document.nodes)).toEqual(expect.arrayContaining([a, b]))
  })

  it('takes back the step an undo names under a turn’s with nothing left to take back, which then has something again', () => {
    const { bus, run, create } = setup()
    const agent = { actor: 'agent:s1', turn: 't1' } as const
    const a = create()
    run('node.setParams', { id: a, params: { prompt: 'a' } }, { actor: 'system' })
    run('node.setParams', { id: a, params: { prompt: 'b' } }, agent)
    // The person puts back the prompt the turn changed.
    run('node.setParams', { id: a, params: { prompt: 'a' } })
    run('node.setParams', { id: a, params: { steps: 20 } }, agent)
    run('node.setParams', { id: a, params: { steps: 30 } }, { actor: 'system' })
    expect(bus.undo({ actor: 'user', baseRev: 6, step: 4 })).toMatchObject({ ok: true })
    expect(bus.document.nodes[a]?.params).toEqual({ prompt: 'b', steps: 30 })
    expect(bus.undoTurn('t1', { actor: 'user' })).toMatchObject({ ok: true })
    expect(bus.document.nodes[a]?.params).toEqual({ prompt: 'a', steps: 30 })
  })

  it('refuses an undo based on an older revision', () => {
    const { bus, create } = setup()
    create()
    create()
    expect(bus.undo({ actor: 'agent:s1', baseRev: 1 })).toMatchObject({ ok: false, code: 'stale' })
    expect(bus.undo({ actor: 'agent:s1', baseRev: 2 })).toMatchObject({ ok: true })
  })

  it('tells the revision a record was last written at, by a command or an undo, and 0 for one never written', () => {
    const { bus, run, create } = setup()
    const [a, b] = [create(), create()]
    run('node.setParams', { id: a, params: { prompt: 'a fox' } })
    bus.undo({ actor: 'user' })
    expect([bus.writtenAt('nodes', a), bus.writtenAt('nodes', b), bus.writtenAt('nodes', 'none')]).toEqual([4, 2, 0])
  })

  /** A makes `mine` of the list `start`, then B makes `theirs` of that: the list A's undo leaves, and the records it says it kept. */
  const lists: [string, { start: unknown[]; mine: unknown[]; theirs: unknown[]; left: unknown[]; kept: number }][] = [
    [
      'the key the step changed in an item, beside a later write to another key of it',
      { start: [item('a', 1)], mine: [item('a', 2)], theirs: [item('a', 2, 5)], left: [item('a', 1, 5)], kept: 0 },
    ],
    [
      'an item the step added, beside a later write to another',
      { start: [item('a')], mine: [item('a'), item('b')], theirs: [item('a', 2), item('b')], left: [item('a', 2)], kept: 0 },
    ],
    [
      'nothing of an item the step added that someone changed since, which stays whole',
      { start: [item('a')], mine: [item('a'), item('b')], theirs: [item('a'), item('b', 2)], left: [item('a'), item('b', 2)], kept: 1 },
    ],
    [
      'an item the step removed, after the one it followed',
      {
        start: [item('a'), item('b'), item('c')],
        mine: [item('a'), item('c')],
        theirs: [item('a'), item('x'), item('c')],
        left: [item('a'), item('b'), item('x'), item('c')],
        kept: 0,
      },
    ],
    [
      'nothing of an item someone removed since, which stays gone',
      { start: [item('a', 1), item('b', 1)], mine: [item('a', 2), item('b', 2)], theirs: [item('a', 2)], left: [item('a', 1)], kept: 1 },
    ],
    [
      'the order, with an item added since after the one it follows',
      {
        start: [item('a'), item('b'), item('c')],
        mine: [item('c'), item('a'), item('b')],
        theirs: [item('c'), item('x'), item('a'), item('b')],
        left: [item('a'), item('b'), item('c'), item('x')],
        kept: 0,
      },
    ],
    [
      'its change to an item but not the order, once someone has moved the items since',
      {
        start: [item('a', 1), item('b'), item('c')],
        mine: [item('c'), item('a', 2), item('b')],
        theirs: [item('b'), item('c'), item('a', 2)],
        left: [item('b'), item('c'), item('a', 1)],
        kept: 1,
      },
    ],
    ['nothing of a list of plain values someone changed since', { start: ['a'], mine: ['a', 'b'], theirs: ['b'], left: ['b'], kept: 1 }],
    [
      'nothing of a list whose ids repeat, which tell no item from another',
      { start: [item('a')], mine: [item('a'), item('a', 2)], theirs: [item('a', 3)], left: [item('a', 3)], kept: 1 },
    ],
  ]

  it.each(lists)('undoing a step on a list that someone changed since takes back %s', (_, { start, mine, theirs, left, kept }) => {
    const { bus, run, create } = setup()
    const id = create({ actor: 'system' })
    run('node.setParams', { id, params: { name: 'start', list: start } }, { actor: 'system' })
    run('node.setParams', { id, params: { name: 'A', list: mine } }, { actor: 'user:a' })
    run('node.setParams', { id, params: { list: theirs } }, { actor: 'user:b' })
    expect(bus.undoByActor('user:a', { actor: 'user:a' })).toMatchObject({ ok: true, result: { kept } })
    expect(bus.document.nodes[id]?.params).toEqual({ name: 'start', list: left })
  })

  it.each(['abc', 'acb', 'bac', 'bca', 'cab', 'cba'])(
    'leads back to the start once the steps that added and changed an item are undone, first in the order %s',
    (order) => {
      const { bus, run, create } = setup()
      const id = create({ actor: 'system' })
      run('node.setParams', { id, params: { list: [item('y')] } }, { actor: 'system' })
      const steps = {
        a: { name: 'A', list: [item('x'), item('y')] },
        b: { list: [item('x', 2), item('y')] },
        c: { list: [item('y'), item('x', 2, 5)] },
      }
      for (const [person, params] of Object.entries(steps)) run('node.setParams', { id, params }, { actor: `user:${person}` })
      // Someone whose whole step others changed since has nothing to take back until the others have undone theirs.
      for (const person of order.repeat(2)) bus.undoByActor(`user:${person}`, { actor: `user:${person}` })
      expect(bus.document.nodes[id]?.params).toEqual({ list: [item('y')] })
    },
  )

  /**
   * A node whose `a` and `b` lie at most 1 apart, or its check refuses it, and these people's steps in turn: each writes
   * params to it, or deletes it for null, and makes a card of their own, so that there is always something to take back.
   */
  function pair(start: { a: number; b: number }, ...steps: [person: string, params: Record<string, number> | null][]) {
    const { bus, run, create } = setup({ check: apart })
    const id = create({ actor: 'system' })
    run('node.setParams', { id, params: start }, { actor: 'system' })
    for (const [person, params] of steps) {
      const by = { actor: `user:${person}`, turn: person } as const
      create(by)
      expect(params ? run('node.setParams', { id, params }, by) : run('node.delete', { ids: [id] }, by)).toMatchObject({ ok: true })
    }
    return { undo: (person: string) => bus.undoTurn(person, { actor: 'user' }), params: () => bus.document.nodes[id]?.params }
  }
  const fits = (record: object) => {
    const { a = 0, b = 0 } = 'params' in record ? (record.params as { a?: number; b?: number }) : {}
    return Math.abs(a - b) <= 1
  }
  const apart: BusOptions['check'] = (changes) => (changes.some((c) => c.after && !fits(c.after)) ? 'too far apart' : null)

  it('leaves whole a record that old values beside later ones would make one its check refuses, and counts it as kept', () => {
    const { undo, params } = pair({ a: 5, b: 5 }, ['A', { a: 1, b: 1 }], ['B', { b: 2 }])
    expect(undo('A')).toMatchObject({ ok: true, result: { kept: 1 } })
    expect(params()).toEqual({ a: 1, b: 2 })
    // The first step's values still stand, so taking back the later one leads to them, not to those before both.
    undo('B')
    expect(params()).toEqual({ a: 1, b: 1 })
  })

  it.each(['undo', 'redo'] as const)(
    'says which step an %s could not take for its check, changes nothing and goes on with the next',
    (travel) => {
      const { bus, run, create } = setup({ check: apart })
      const a = { actor: 'user:a' } as const
      const press = () => (travel === 'undo' ? bus.undoByActor('user:a', a) : bus.redoByActor('user:a', a))
      const id = create({ actor: 'system' })
      run('node.setParams', { id, params: { a: 5, b: 5 } }, { actor: 'system' })
      if (travel === 'undo') create(a)
      run('node.setParams', { id, params: { a: 1, b: 1 } }, a)
      if (travel === 'redo') {
        create(a)
        bus.undoByActor('user:a', a)
        bus.undoByActor('user:a', a)
      }
      run('node.setParams', { id, params: { b: travel === 'undo' ? 2 : 4 } }, { actor: 'user:b' })
      const [document, rev] = [bus.document, bus.rev]
      const seen: Broadcast[] = []
      bus.subscribe((broadcast) => seen.push(broadcast))
      expect(press()).toMatchObject({ ok: false, code: 'conflict', label: '修改', rev: rev + 1 })
      expect(bus.document).toBe(document)
      // By this the pages learn that another step is next.
      expect(seen).toEqual([{ rev: rev + 1, actor: 'user:a', command: travel, changes: [] }])
      expect(press()).toMatchObject({ ok: true, result: { label: '添加卡片' } })
    },
  )

  it('checks what taking back an earlier step made of the values a later one goes back to', () => {
    const { undo, params } = pair({ a: 1, b: 1 }, ['A', { a: 2 }], ['C', { b: 3 }], ['B', { b: 2 }])
    undo('A')
    undo('B')
    expect(params()).toEqual({ a: 1, b: 2 })
  })

  it('brings a record back as it was deleted when its check refuses it without what the same turn had changed in it', () => {
    const { undo, params } = pair({ a: 1, b: 1 }, ['A', { a: 2 }], ['C', { b: 3 }], ['A', null])
    undo('A')
    expect(params()).toEqual({ a: 2, b: 3 })
  })

  /** A node whose `at` and `end` are counted at its `rate`, once these people have written their params to it in turn. */
  function rated(...steps: [person: string, params: Record<string, number>][]) {
    const { bus, run, create } = setup({ basis: ({ params }) => params['rate'] })
    const id = create({ actor: 'system' })
    run('node.setParams', { id, params: { rate: 24, at: 10, end: 20 } }, { actor: 'system' })
    for (const [person, params] of steps) run('node.setParams', { id, params }, { actor: `user:${person}` })
    const undo = (person: string) => bus.undoByActor(`user:${person}`, { actor: `user:${person}` })
    return { undo, params: () => bus.document.nodes[id]?.params }
  }

  it.each<[string, Parameters<typeof rated>, object, object]>([
    [
      'takes a changed rate back with all it changed while nobody has written since',
      [['a', { rate: 48, at: 20, end: 40 }]],
      { ok: true },
      { rate: 24, at: 10, end: 20 },
    ],
    [
      'leaves a changed rate and all it changed once someone has written at it',
      [
        ['a', { rate: 48, at: 20, end: 40 }],
        ['b', { end: 60 }],
      ],
      { ok: false, code: 'conflict' },
      { rate: 48, at: 20, end: 60 },
    ],
    [
      'puts back no value counted at a rate someone has changed since',
      [
        ['a', { at: 0 }],
        ['b', { rate: 48, at: 0, end: 40 }],
      ],
      { ok: false, code: 'conflict' },
      { rate: 48, at: 0, end: 40 },
    ],
  ])('%s', (_, steps, outcome, left) => {
    const { undo, params } = rated(...steps)
    expect(undo('a')).toMatchObject(outcome)
    expect(params()).toEqual(left)
  })

  it('brings back no value taken back since with the step that changed the rate and changed it back, and says so', () => {
    const { undo, params } = rated(['a', { at: 12 }], ['b', { rate: 48, at: 24, end: 40 }], ['b', { rate: 24, at: 12, end: 20 }])
    expect([undo('a'), undo('b')]).toMatchObject([{ ok: true }, { ok: false, code: 'conflict' }])
    expect(params()).toEqual({ rate: 24, at: 10, end: 20 })
  })

  it.each<[string, Record<string, string>, Record<string, string> | undefined, object, object | undefined]>([
    [
      'is only shown again once the one person who wrote to it takes that back',
      { title: 'A', text: 'A' },
      undefined,
      { ok: true, result: { kept: 0 } },
      undefined,
    ],
    [
      'goes back to what was shown where nobody has written since',
      { title: 'A', text: 'A' },
      { text: 'B' },
      { ok: true, result: { kept: 1 } },
      { title: '', text: 'B' },
    ],
    [
      'stays as it is, and whoever stored it is told, once someone has written over all they wrote',
      { title: '', text: 'A' },
      { text: 'B' },
      { ok: false, code: 'conflict' },
      { title: '', text: 'B' },
    ],
  ])('a record that was shown before anyone stored it %s', (_, first, then, outcome, left) => {
    const { bus, run } = setup({ shown: (node) => ({ ...node, params: { title: '', text: '' } }) })
    const [a, b] = [{ actor: 'user:a' }, { actor: 'user:b' }] as const
    run('node.create', { type: 'page', position: { x: 0, y: 0 }, params: first }, a)
    if (then) run('node.setParams', { id: 'id1', params: then }, b)
    expect(bus.undoPreview(a)?.conflicts.map(({ kind }) => kind)).toEqual(then ? ['kept'] : [])
    expect(bus.undoByActor('user:a', a)).toMatchObject(outcome)
    expect(bus.document.nodes['id1']?.params).toEqual(left)
    // What B wrote over stands again, and is A's to take back.
    bus.undoByActor('user:b', b)
    expect(bus.document.nodes['id1']?.params).toEqual(then && { title: '', text: 'A' })
    bus.undoByActor('user:a', a)
    expect(bus.document.nodes).toEqual({})
  })

  /** A text people write in: each types something in place of something else, in a step of their own (`a1`) that can go on. */
  function writers(start: string) {
    const { bus, run, create } = setup({ prose: () => ['text'] })
    const id = create({ actor: 'system' })
    run('node.setParams', { id, params: { text: start } }, { actor: 'system' })
    const text = () => bus.document.nodes[id]!.params['text'] as string
    const type = (turn: string, found: string, typed: string) =>
      run('node.setParams', { id, params: { text: text().replace(found, typed) } }, { actor: `user:${turn[0]!}`, turn })
    const travel = (command: 'undoByActor' | 'redoByActor') => (person: string) => {
      const outcome = bus[command](`user:${person}`, { actor: `user:${person}` })
      return outcome.ok ? text() : outcome.code
    }
    return { text, type, undo: travel('undoByActor'), redo: travel('redoByActor') }
  }

  it('takes back only one’s own words of a text and brings them back in their places, wherever others write in it', () => {
    const { type, undo, redo } = writers('海。')
    type('a1', '海', '海上有雾')
    type('b1', '海', '大海')
    type('a1', '。', '。很静。')
    type('b2', '。很', '。灯亮了。很')
    expect(undo('a')).toBe('大海。灯亮了。')
    type('b3', '灯', '塔灯')
    expect(redo('a')).toBe('大海上有雾。塔灯亮了。很静。')
    expect([undo('b'), undo('b'), undo('a'), undo('b')]).toEqual(['大海上有雾。灯亮了。很静。', '大海上有雾。很静。', '大海。', '海。'])
    expect([redo('a'), redo('b')]).toEqual(['海上有雾。很静。', '大海上有雾。很静。'])
  })

  it('says once that someone has written into one’s words, which go back after theirs', () => {
    const { text, type, undo } = writers('海。')
    type('a1', '海', '海上有雾')
    type('b1', '有雾', '没有雾')
    expect([undo('a'), undo('a'), text()]).toEqual(['conflict', 'nothing_to_undo', '海上没有雾。'])
    expect([undo('b'), undo('a')]).toEqual(['海上有雾。', '海。'])
  })

  it('takes back one’s step before when someone has deleted the words of the newest', () => {
    const { type, undo } = writers('海。')
    type('a1', '海', '大海')
    type('a2', '。', '上有雾。')
    type('b1', '上有雾', '')
    expect([undo('a'), undo('b'), undo('a')]).toEqual(['海。', '海上有雾。', '海。'])
  })

  it('never shows words again that a step both wrote and deleted, though the rest of it stays', () => {
    const { text, type, undo, redo } = writers('海。')
    type('a1', '海', '海上有大雾')
    type('a1', '大', '')
    type('b1', '雾', '云雾')
    expect([undo('a'), text()]).toEqual(['conflict', '海上有云雾。'])
    expect([undo('b'), undo('a'), redo('a')]).toEqual(['海上有雾。', '海。', '海上有雾。'])
  })

  it('takes back words one has deleted and typed again since', () => {
    const { type, undo } = writers('海。')
    type('a1', '海', '海雾')
    type('a2', '雾', '')
    type('a2', '海', '海雾')
    expect(undo('a')).toBe('海。')
  })

  it('holds one copy of the parts of a record a write leaves as they were, wherever they stand in a list', () => {
    const { bus, run, create } = setup()
    const id = create()
    const write = (list: unknown[]) => run('node.setParams', { id, params: { list, view: { zoom: 1 } } })
    write([item('a'), item('b')])
    const before = bus.document.nodes[id]!.params as { list: unknown[]; view: unknown }
    write([item('x'), item('a', 2), item('b')])
    const after = bus.document.nodes[id]!.params as typeof before
    expect([after.list[2] === before.list[1], after.view === before.view]).toEqual([true, true])
  })

  it('does not let a turn continue across an undo and redo', () => {
    const { bus, create } = setup()
    const agent = { actor: 'plugin:p1', turn: 't1' } as const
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
    const agent = { actor: 'plugin:p1', turn: 't1' } as const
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
    const write = defineCommand({
      id: 'doc.peek',
      title: 'Peek',
      effect: 'read',
      about: { plumbing: 'a test' },
      args: z.object({}),
      run: (tx) => tx.remove('nodes', 'x'),
    })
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

  it('does not let a turn continue into its step after a person undoes an edit made on top of it', () => {
    const { bus, run, create } = setup()
    const agent = { actor: 'plugin:p1', turn: 't1' } as const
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
      about: { plumbing: 'a test' },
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
      const board = create({ actor: 'system' })
      run('node.setParams', { id: board, params: { list: [item('a'), item('b'), item('c')] } }, { actor: 'system' })
      const start = bus.document
      const random = mulberry32(seed)
      const pick = <T>(items: T[]) => items[Math.floor(random() * items.length)]
      for (let i = 0; i < 40; i++) {
        const ids = Object.keys(bus.document.nodes)
        const edges = Object.keys(bus.document.edges)
        const roll = random()
        // Turns interleave with a person's steps, so a turn's step moves above edits made after its first command.
        const by: Partial<Invocation> = random() < 0.5 ? {} : { actor: 'plugin:p1', turn: pick(['t1', 't2', 't3']) }
        if (roll < 0.25 || ids.length < 2) create(by)
        else if (roll < 0.35) run('node.move', { moves: [{ id: pick(ids), position: { x: i, y: -i } }] }, by)
        else if (roll < 0.45) run('node.setParams', { id: pick(ids), params: { [`k${i % 3}`]: i } }, by)
        else if (roll < 0.7 && bus.document.nodes[board]) {
          // One item of the list goes, stands elsewhere, is changed or makes way for a new one.
          const list = bus.document.nodes[board].params['list'] as ReturnType<typeof item>[]
          const [from, to] = [Math.floor(random() * list.length), Math.floor(random() * list.length)]
          const put = pick([[], list.slice(from, from + 1), [{ ...item('b'), ...list[from], frames: i }], [item(`n${i}`)]]) ?? []
          run('node.setParams', { id: board, params: { list: list.toSpliced(from, 1).toSpliced(to, 0, ...put) } }, by)
        } else if (roll < 0.8) run('edge.connect', { from: { node: pick(ids), port: 'out' }, to: { node: pick(ids), port: 'in' } }, by)
        else if (roll < 0.88 && edges.length > 0) run('edge.disconnect', { id: pick(edges) }, by)
        else run('node.delete', { ids: [pick(ids)] }, by)
      }
      const end = bus.document
      undoAll(bus)
      expect(bus.document).toEqual(start)
      while (bus.redo({ actor: 'user' }).ok);
      expect(bus.document).toEqual(end)
    }
  })
})

/** An item of a list, as a cut's clips are: told apart by its id, whatever place it takes. */
const item = (id: string, frames = 1, volume = 1) => ({ id, frames, volume })

function undoAll(bus: CommandBus) {
  while (bus.undo({ actor: 'user' }).ok);
}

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
