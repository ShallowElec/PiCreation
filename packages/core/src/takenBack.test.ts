/** What becomes of an agent's work a person takes back by name, once they undo that, redo it, and answer again. */
import { describe, expect, it } from 'vitest'
import { builtinCommands } from './builtins'
import { CommandBus, type Edited, type Invocation, type Outcome, type Travel } from './bus'

const agent = { actor: 'external:codex', turn: 't1' } as const
const me = { actor: 'user' } as const

function setup() {
  let n = 0
  const bus = new CommandBus(builtinCommands, {
    newId: () => `id${++n}`,
    prose: () => ['prompt', 'shots.action'],
    onListenerError: (error) => {
      throw error
    },
  })
  const run = (command: string, args: unknown, by: Partial<Invocation> = me) => {
    const outcome = bus.execute({ command, args, ...me, ...by })
    if (!outcome.ok) throw new Error(outcome.message)
    return outcome.result as { id: string }
  }
  const create = (by: Partial<Invocation> = me, params = {}) =>
    run('node.create', { type: 'generate', position: { x: 0, y: 0 }, params }, by).id
  const set = (id: string, params: object, by: Partial<Invocation> = me) => run('node.setParams', { id, params }, by)
  const connect = (from: string, to: string, by: Partial<Invocation> = me) =>
    run('edge.connect', { from: { node: from, port: 'image' }, to: { node: to, port: 'reference' } }, by)
  const takeBack = (edited?: Edited, turn = 't1', by: Travel = me) => bus.undoParts({ steps: bus.stepsOf(turn) }, by, edited)
  return { bus, run, create, set, connect, takeBack }
}

/** Undoes and redoes `times` times, which leaves the document as it was `before` 撤销 and as it left it in turn. */
function backAndForth(bus: CommandBus, before: unknown, times = 3) {
  const after = bus.document
  for (let i = 0; i < times; i++) {
    expect(bus.undo(me)).toMatchObject({ ok: true, result: { restored: true } })
    expect(bus.document).toEqual(before)
    expect(bus.redo(me)).toMatchObject({ ok: true })
    expect(bus.document).toEqual(after)
  }
}

describe('an agent’s work taken back by name', () => {
  it.each([
    ['prose', { prompt: 'dawn' }, { prompt: 'AGENT' }, { prompt: 'MINE' }],
    ['a shot’s prose', { shots: [{ id: 's', action: 'a' }] }, { shots: [{ id: 's', action: 'b' }] }, { shots: [{ id: 's', action: 'c' }] }],
    ['a choice', { seed: 1 }, { seed: 2 }, { seed: 3 }],
  ])('keeps what a person wrote over it when told to, after having put back %s and undone that', (_, start, theirs, mine) => {
    const { bus, create, set, takeBack } = setup()
    const card = create({ actor: 'system' }, start)
    set(card, theirs, agent)
    set(card, mine)
    takeBack('replace')
    expect(bus.document.nodes[card]!.params).toEqual(start)
    bus.undo(me)
    expect(takeBack('keep')).toMatchObject({ ok: false, code: 'conflict' })
    expect(bus.document.nodes[card]!.params).toEqual(mine)
  })

  it('is taken back again by a redo that puts back what it replaced, though nothing else of it is left', () => {
    const { bus, create, set, takeBack } = setup()
    const card = create({ actor: 'system' }, { prompt: 'dawn' })
    set(card, { prompt: 'AGENT' }, agent)
    set(card, { prompt: 'MINE' })
    const before = bus.document
    expect(takeBack('replace')).toMatchObject({ ok: true })
    backAndForth(bus, before)
  })

  it('is told from what others wrote between two of its steps, however often that is undone and redone', () => {
    const { bus, create, set, takeBack } = setup()
    const card = create({ actor: 'system' }, { prompt: 'dawn' })
    set(card, { prompt: 'AGENT' }, agent)
    set(card, { prompt: 'MINE' })
    set(card, { seed: 1 }, agent)
    const before = bus.document
    expect(takeBack('replace')).toMatchObject({ ok: true })
    backAndForth(bus, before)
  })

  it('goes with a line the person drew from its card, also once they have undone and redone their own steps before', () => {
    const { bus, create, connect, takeBack } = setup()
    const made = create(agent)
    connect(made, create())
    const before = bus.document
    takeBack('replace')
    const after = bus.document
    for (let i = 0; i < 3; i++) bus.undo(me)
    expect(bus.redo(me).ok && bus.redo(me).ok).toBe(true)
    expect(bus.document).toEqual(before)
    expect(bus.redo(me)).toMatchObject({ ok: true })
    expect([bus.document, bus.redoLabel]).toEqual([after, undefined])
  })

  it('can be taken back again, by a redo or by name, once the card it was done to was undone and redone', () => {
    const { bus, create, set, takeBack } = setup()
    const card = create()
    set(card, { seed: 2 }, agent)
    takeBack()
    bus.undo(me)
    bus.undo(me)
    expect(bus.document.nodes[card]).toBeUndefined()
    bus.redo(me)
    expect(bus.document.nodes[card]!.params).toEqual({ seed: 2 })
    expect([bus.redoLabel, bus.stepsOf('t1')]).toEqual(['撤销：修改', [2]])
    bus.redo(me)
    expect(bus.document.nodes[card]!.params).toEqual({})
  })

  it('still asks of what a person did to its card once that was deleted with it and brought back', () => {
    const { bus, create, set, takeBack } = setup()
    const card = create(agent)
    set(card, { a: 1 })
    set(card, { b: 2 }, agent)
    takeBack('replace')
    bus.undo(me)
    expect(bus.undoPreview({ steps: bus.stepsOf('t1') })?.conflicts).toEqual([{ table: 'nodes', id: card, kind: 'removes-edited' }])
    bus.undo(me)
    expect(bus.document.nodes[card]!.params).toEqual({ b: 2 })
  })

  it('still asks of a card it made and deleted, once that is back with what a person did to it', () => {
    const { bus, run, create, set, takeBack } = setup()
    const card = create(agent)
    set(card, { a: 1 })
    run('node.delete', { ids: [card] }, agent)
    takeBack('keep')
    takeBack('replace')
    bus.undo(me)
    expect(bus.undoPreview({ steps: bus.stepsOf('t1') })?.conflicts).toEqual([{ table: 'nodes', id: card, kind: 'removes-edited' }])
    takeBack('keep')
    expect(bus.document.nodes[card]!.params).toEqual({ a: 1 })
  })

  it('leaves the person’s own steps in the order they were made, once undone, though a step of theirs had gone with its card', () => {
    const { bus, create, set, takeBack } = setup()
    const other = create({ actor: 'system' })
    const card = create(agent)
    set(card, { a: 1 })
    set(other, { b: 1 })
    set(other, { b: 2 })
    takeBack('replace')
    bus.undo(me)
    const seen = [1, 2, 3].map(() => {
      bus.undo(me)
      return [card, other].map((id) => bus.document.nodes[id]!.params)
    })
    expect(seen).toEqual([
      [{ a: 1 }, { b: 1 }],
      [{ a: 1 }, {}],
      [{}, {}],
    ])
  })

  it('has the line a person drew to a card it deleted there again after they undid and redid their steps before', () => {
    const { bus, run, create, connect, takeBack } = setup()
    const [from, to] = [create(), create()]
    connect(from, to)
    const before = bus.document
    run('node.delete', { ids: [from] }, agent)
    takeBack()
    expect(bus.document).toEqual(before)
    for (const way of ['undo', 'undo', 'redo', 'redo'] as const) expect(bus[way](me)).toMatchObject({ ok: true })
    expect(bus.document).toEqual(before)
  })

  describe.each([
    ['one person', [{ actor: 'user' }]],
    [
      'two people',
      [
        { actor: 'user', account: 'a' },
        { actor: 'user:b', account: 'b' },
      ],
    ],
  ] as [string, Travel[]][])('with %s', (_, people) => {
    // In thirds, so that a machine that stalls for a moment does not run out the time of all of them.
    it.each([1, 21, 41])('loses nobody’s work untold and goes back and forth exactly, histories from %i', (first) => {
      for (let seed = first; seed < first + 20; seed++) {
        const { bus, run, create, takeBack, connect } = setup()
        const random = mulberry32(seed)
        const pick = <T>(items: readonly T[]) => items[Math.floor(random() * items.length)]!
        const own = (who: Travel) => (who.account === undefined ? undefined : { account: who.account })
        const travel = (way: 'undo' | 'redo', who: Travel): Outcome =>
          who.account === undefined
            ? bus[way](who)
            : way === 'undo'
              ? bus.undoByAccount(who.account, who)
              : bus.redoByAccount(who.account, who)
        create({ actor: 'system' }, { prompt: 'start', shots: [{ id: 's1', action: 'one' }] })
        /** Every value a card's choice has had, by the card. */
        const had = new Map<string, Set<unknown>>()
        /** The words people wrote that are there, with who wrote each. */
        const said = () => [...JSON.stringify(bus.document.nodes).matchAll(/([pq])\d+;/g)].map(([word]) => word)
        /** The words that taking an agent's work back brought back. */
        const brought = new Set<string>()
        const log: string[] = []
        const check = (what: string, isRight: boolean) => expect(isRight, `seed ${seed}: ${what}\n${log.join('\n')}`).toBe(true)
        const isSame = (what: string, wanted: unknown) => expect(bus.document, `seed ${seed}: ${what}\n${log.join('\n')}`).toEqual(wanted)
        const note = (what: string) => {
          log.push(`${what} ${JSON.stringify(Object.values(bus.document.nodes).map(({ id, params }) => [id, params]))}`)
          for (const { from, to } of Object.values(bus.document.edges))
            check('no line hangs loose', !!bus.document.nodes[from.node] && !!bus.document.nodes[to.node])
          for (const { id, params } of Object.values(bus.document.nodes))
            check('no value a field never had', params.seed === undefined || !!had.get(id)?.has(params.seed))
        }
        for (let i = 0; i < 60; i++) {
          const who = pick(people)
          const turn = pick(['t1', 't2'])
          const isPerson = random() < 0.5
          const by: Partial<Invocation> = isPerson
            ? who
            : { actor: `external:${turn}`, turn, ...own(people[turn === 't1' ? 0 : people.length - 1]!) }
          const word = `${isPerson ? (who === people[0] ? 'p' : 'q') : 'g'}${i};`
          const nodes = Object.values(bus.document.nodes)
          const roll = random()
          const into = (text: string) => pick([word, text + word, word + text, text.slice(0, 3) + word + text.slice(3)])
          if (!nodes.length || roll < 0.12) note(`${by.actor} makes ${create(by)}`)
          else if (roll < 0.55) {
            const { id, params } = pick(nodes)
            const shots = (params.shots ?? []) as { id: string; action: string }[]
            const kind = random()
            if (kind < 0.35) had.set(id, (had.get(id) ?? new Set()).add(i))
            const patch =
              kind < 0.35
                ? { seed: i }
                : kind < 0.7
                  ? { prompt: into(String(params.prompt ?? '')) }
                  : kind < 0.85 || !shots.length
                    ? { shots: [...shots, { id: `s${i}`, action: word }] }
                    : { shots: shots.map((shot, at) => (at ? shot : { ...shot, action: into(shot.action) })) }
            run('node.setParams', { id, params: patch }, by)
            note(`${by.actor} ${id}`)
          } else if (roll < 0.62 && nodes.length > 1) {
            const [from, to] = [pick(nodes), pick(nodes)]
            const isJoined = Object.values(bus.document.edges).some((edge) => edge.from.node === from.id && edge.to.node === to.id)
            if (from !== to && !isJoined) connect(from.id, to.id, by)
          } else if (roll < 0.8) {
            const [before, words, told] = [bus.document, said(), bus.undoPreview(own(who))?.conflicts.length]
            const agents = () => [...JSON.stringify(bus.document.nodes).matchAll(/g(\d+);/g)].map(([, at]) => Number(at))
            const had = agents()
            const outcome = travel('undo', who)
            note(`${who.actor} undo`)
            if (!outcome.ok) continue
            const { restored } = outcome.result as { restored?: true }
            // An agent's edit that is brought back replaces again what it had replaced.
            const since = restored ? Math.max(-1, ...agents().filter((at) => !had.includes(at))) : -1
            const lost = words.filter((one) => !one.startsWith(who === people[0] ? 'p' : 'q') && !said().includes(one))
            // Words that were there only since a 撤销 brought them back go as that is undone.
            const isLedBack = (one: string) => parseInt(one.slice(1)) < since || (!!restored && brought.has(one))
            check('no word of another’s is lost untold', !!told || lost.every(isLedBack))
            check(`what was undone is there to redo${restored ? ', 撤销 too' : ''}`, travel('redo', who).ok)
            isSame('undo and redo lead back', before)
          } else {
            const steps = { steps: bus.stepsOf(turn) }
            const edited = bus.undoPreview(steps)?.conflicts.length ? pick(['keep', 'replace'] as const) : undefined
            const [before, words] = [bus.document, said()]
            const outcome = takeBack(edited, turn, who)
            note(`${who.actor} takes back ${turn}, ${edited}`)
            if (!outcome.ok) {
              isSame('a refusal changes nothing', before)
              continue
            }
            const after = bus.document
            for (const one of said()) if (!words.includes(one)) brought.add(one)
            if (edited !== 'replace')
              check(
                'what is kept is there',
                words.every((one) => said().includes(one)),
              )
            for (let press = 0; press < 2; press++) {
              check('撤销 is undone', travel('undo', who).ok)
              isSame('撤销 undone leads back', before)
              check('撤销 is redone', travel('redo', who).ok)
              isSame('撤销 redone does the same', after)
            }
          }
        }
      }
    })
  })
})

function mulberry32(a: number) {
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
