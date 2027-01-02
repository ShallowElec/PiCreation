import { expect, it } from 'vitest'
import { builtinCommands } from './builtins'
import { CommandBus, type Invocation } from './bus'

const me = { actor: 'user' } as const
const pia = { actor: 'agent:builtin' } as const

function setup() {
  let n = 0
  const bus = new CommandBus(builtinCommands, {
    newId: () => `id${++n}`,
    onListenerError: (error) => {
      throw error
    },
    holds: (node) => !!node.params['picture'],
  })
  const run = (command: string, args: unknown, by: Partial<Invocation> = {}) => {
    const outcome = bus.execute({ command, args, ...me, ...by })
    if (!outcome.ok) throw new Error(outcome.message)
    return outcome.result
  }
  const create = (by: Partial<Invocation> = {}) =>
    (run('node.create', { type: 'image', position: { x: 0, y: 0 } }, by) as { id: string }).id
  const write = (id: string, params: object, by: Partial<Invocation> = {}) => run('node.setParams', { id, params }, by)
  const begin = (turn: string, by: Pick<Invocation, 'actor' | 'account'> = pia) => {
    bus.startTurn(turn, by.actor)
    return { ...by, turn, turnLabel: '小派：加几张' }
  }
  const has = (...ids: string[]) => ids.map((id) => !!bus.document.nodes[id])
  return { bus, run, create, write, begin, has }
}

it('takes a turn of the built-in agent back as one of the person’s steps, in order, and brings back all of it', () => {
  const { bus, create, write, begin, has } = setup()
  const before = create()
  const turn = begin('t1')
  const made = [create(turn), create(turn)]
  write(before, { prompt: 'night' }, turn)
  bus.endTurn('t1', '小派：加了 2 张图')
  const whole = bus.document
  const after = create()

  expect(bus.undo(me)).toMatchObject({ result: { label: '添加卡片' } })
  expect([has(before, ...made, after), bus.undoLabel]).toEqual([[true, true, true, false], '小派：加了 2 张图'])
  expect(bus.undo(me)).toMatchObject({ ok: true, result: { label: '小派：加了 2 张图' } })
  expect([has(before, ...made), bus.document.nodes[before]!.params]).toEqual([[true, false, false], {}])
  // It goes on to what came before, and does not bring the turn back as an undo by name would.
  bus.undo(me)
  expect([has(before), bus.undoLabel]).toEqual([[false], undefined])
  bus.redo(me)
  expect(bus.redo(me)).toMatchObject({ ok: true, result: { label: '小派：加了 2 张图' } })
  expect(bus.document).toEqual(whole)
})

it('leaves every turn of the agent alone while it works on one, and takes each as a step of its own after', () => {
  const { bus, create, begin, has } = setup()
  const mine = create()
  const first = create(begin('t1'))
  bus.endTurn('t1')
  const second = create(begin('t2'))
  const label = bus.undoLabel
  bus.undo(me)
  expect([label, has(mine, first, second), bus.undoLabel]).toEqual(['添加卡片', [false, true, true], undefined])
  bus.endTurn('t2')
  bus.undo(me)
  expect(has(first, second)).toEqual([true, false])
  bus.undo(me)
  expect(has(first, second)).toEqual([false, false])
})

it('takes back a turn whole that the person’s undo split while it ran', () => {
  const { bus, create, begin, has } = setup()
  const turn = begin('t1')
  const one = create(turn)
  const mine = create()
  bus.undo(me)
  const two = create(turn)
  bus.endTurn('t1')
  const rev = bus.undoRevOf(undefined)!
  expect(bus.nodesOf('undo', undefined).sort()).toEqual([one, two].sort())
  expect(bus.undo({ ...me, step: rev })).toMatchObject({ ok: true })
  expect([has(one, two, mine), bus.undoLabel]).toEqual([[false, false, false], undefined])
  bus.redo(me)
  expect(has(one, two)).toEqual([true, true])
})

it.each([
  ['an external agent’s task', { actor: 'external:codex' }, undefined],
  ['another person’s agent', { actor: 'agent:b', account: 'b' }, { account: 'a' }],
  ['a page that is not the owner’s', { actor: 'agent:builtin' }, { actor: 'user:b' }],
] as const)('leaves %s out of the undo', (_, by, target) => {
  const { bus, create, begin } = setup()
  create(begin('t1', by))
  bus.endTurn('t1')
  expect([bus.undoLabelOf(target), bus.undoLabelOf({ turn: 't1' })]).toEqual([undefined, '小派：加几张'])
})

it('names the pieces left in undo history together without changing what a redo brings back', () => {
  const { bus, create, begin } = setup()
  const turn = begin('t1')
  const first = create(turn)
  create()
  bus.undo(me)
  const second = create(turn)
  bus.endTurn('t1')
  const name = () => bus.nameTurns((_, changes) => changes.map(({ id }) => id).join(','))
  name()
  expect(bus.undoLabel).toBe(`${first},${second}`)
  bus.undoByActor(pia.actor, me)
  name()
  expect([bus.undoLabel, bus.redoLabel]).toEqual([first, `${first},${second}`])
})

it('takes a turn kept under an account as that person’s step, and for nobody else', () => {
  const { bus, create, begin, has } = setup()
  const made = create(begin('t1', { actor: 'agent:a', account: 'a' }))
  begin('t2', { actor: 'agent:b', account: 'b' })
  bus.endTurn('t1')
  expect(bus.undoByAccount('b', { actor: 'user:b' })).toMatchObject({ code: 'nothing_to_undo' })
  expect(bus.undoByAccount('a', { actor: 'user:a' })).toMatchObject({ ok: true })
  expect(has(made)).toEqual([false])
  expect(bus.redoLabelOf({ account: 'a' })).toBe('小派：加几张')
})

it('goes on to the step before once the person keeps what they changed of a turn', () => {
  const { bus, create, write, begin, has } = setup()
  const mine = create()
  const turn = begin('t1')
  const made = create(turn)
  write(made, { prompt: 'mine' })
  const other = create(turn)
  bus.endTurn('t1')
  expect(bus.undoPreview()).toMatchObject({ agent: true, turn: 't1', conflicts: [{ kind: 'removes-edited', id: made }] })
  expect(bus.undo(me, 'keep')).toMatchObject({ ok: true })
  expect([has(mine, made, other), bus.document.nodes[made]!.params]).toEqual([[true, true, false], { prompt: 'mine' }])
  expect(bus.undoLabel).toBe('修改')
  bus.redo(me)
  expect(has(other)).toEqual([true])
})

it('has the turn’s redo end with the person’s next step, also one they take while the agent works again', () => {
  const { bus, create, begin } = setup()
  create(begin('t1'))
  bus.endTurn('t1')
  bus.undo(me)
  begin('t2')
  create()
  bus.endTurn('t2')
  expect(bus.redoLabel).toBeUndefined()
})

it.each([
  ['as the turn ran', true],
  ['once it was over', false],
])('takes back with a turn of no step what came of it %s, after what the person did since, and brings it back', (_, isEarly) => {
  const { bus, create, write, begin, has } = setup()
  const card = create()
  write(card, { shows: 'old' }, { actor: 'system' })
  begin('t1')
  const draw = () => {
    const before = bus.document.nodes[card]!
    write(card, { shows: 'new' }, { actor: 'system' })
    bus.goesWith('t1', { table: 'nodes', id: card, before, after: bus.document.nodes[card]! }, { label: '小派：重画了 1 张图' })
  }
  if (isEarly) draw()
  const during = create()
  expect(bus.undoLabel).toBe('添加卡片')
  bus.endTurn('t1')
  const since = create()
  if (!isEarly) draw()
  const shows = () => bus.document.nodes[card]?.params['shows']

  bus.undo(me)
  expect([has(during, since), shows(), bus.undoLabel]).toEqual([[true, false], 'new', '小派：重画了 1 张图'])
  bus.undo(me)
  expect([has(during), shows(), bus.undoLabel]).toEqual([[true], 'old', '添加卡片'])
  bus.redo(me)
  expect([has(during, since), shows()]).toEqual([[true, false], 'new'])
})

it('has nothing go with a turn that is not the built-in agent’s', () => {
  const { bus, create } = setup()
  const id = create({ actor: 'external:codex', turn: 't1' })
  const node = bus.document.nodes[id]!
  expect(bus.goesWith('t1', { table: 'nodes', id: node.id, before: node, after: node }, { label: '重画' })).toBeUndefined()
})

it('keeps a card with pictures and then goes on past the turn', () => {
  const { bus, create, write, begin, has } = setup()
  const mine = create()
  const turn = begin('t1')
  const [kept, gone] = [create(turn), create(turn)]
  bus.endTurn('t1')
  write(kept, { picture: 'a' }, { actor: 'system' })
  expect(bus.undo(me)).toMatchObject({ ok: true, result: { held: [kept] } })
  expect(has(mine, kept, gone)).toEqual([true, true, false])
  bus.undo(me)
  expect(has(mine, kept)).toEqual([false, true])
})
