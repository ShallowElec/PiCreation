import { builtinCommands, CommandBus, type Invocation } from '@picreation/core'
import { describe, expect, it } from 'vitest'
import type { AskAnswer, AskRequest } from './shared/ask'
import { agentHistory, undoAsking, visitTurn } from './undo'

const rethrow = (error: unknown) => {
  throw error
}
const agent = { actor: 'agent:s1', turn: 't1', turnLabel: 'Agent：换成夜景' } as const

function setup() {
  let ids = 0
  const open = () => new CommandBus(builtinCommands, { newId: () => `id${++ids}`, onListenerError: rethrow })
  let bus = open()
  const asked: AskRequest[] = []
  /** What the person answers; `meanwhile` happens while they read the question. */
  let reply: { answer: AskAnswer; meanwhile?: () => void } = { answer: { action: 'accept', values: {} } }
  const parts = {
    bus: () => bus,
    ask: async (request: AskRequest) => {
      asked.push(request)
      reply.meanwhile?.()
      return reply.answer
    },
  }
  const run = (command: string, args: unknown, extra: Partial<Invocation> = {}) => bus.execute({ command, args, actor: 'user', ...extra })
  const create = (name: string, extra: Partial<Invocation> = {}) => {
    const outcome = run('node.create', { type: 'image', position: { x: 0, y: 0 }, params: { name } }, extra)
    if (!outcome.ok) throw new Error(outcome.message)
    return (outcome.result as { id: string }).id
  }
  /**
   * The agent's turn makes 灯塔; the person edits it and wires their 雾 into it; then the turn goes on, so it is the
   * newest step again.
   */
  const edited = () => {
    const fog = create('雾')
    const tower = create('灯塔', agent)
    run('node.setParams', { id: tower, params: { prompt: 'mine' } })
    run('edge.connect', { from: { node: fog, port: 'image' }, to: { node: tower, port: 'reference' } })
    run('node.move', { moves: [{ id: tower, position: { x: 5, y: 5 } }] }, agent)
    return tower
  }
  return {
    bus: () => bus,
    parts,
    asked,
    run,
    create,
    edited,
    answer: (next: typeof reply) => (reply = next),
    switchProject: () => (bus = open()),
  }
}

describe('the undo of a page after a turn of 小派', () => {
  const over = (s: ReturnType<typeof setup>) => s.bus().endTurn(agent.turn, '小派：改了 2 处')
  const begun = () => {
    const s = setup()
    s.bus().startTurn(agent.turn, agent.actor)
    return s
  }

  it.each([
    ['takes back the rest and keeps it', 'accept', { ok: true, result: { label: '小派：改了 2 处', turn: 't1' } }, 0],
    ['leaves all of it', 'decline', { ok: false, code: 'declined' }, 5],
  ] as const)('asks about what the person changed of it since, and %s', async (_, action, outcome, x) => {
    const s = begun()
    const tower = s.edited()
    const moved = s.create('海')
    s.run('node.move', { moves: [{ id: moved, position: { x: 5, y: 5 } }] }, agent)
    over(s)
    s.answer({ answer: action === 'accept' ? { action, values: {} } : { action } })
    expect(await undoAsking(s.parts, 'user', 'tab-1')).toMatchObject(outcome)
    expect(s.asked).toMatchObject([
      { title: '你之后改过其中 1 处', details: [{ text: '「灯塔」' }], accept: '撤销其余', decline: '取消', client: 'tab-1' },
    ])
    expect([s.bus().document.nodes[tower]?.params['prompt'], s.bus().document.nodes[moved]?.position.x]).toEqual(['mine', x])
  })

  it('takes nothing back once 小派 began again while the question was open, least of all the edit that was to stay', async () => {
    const s = begun()
    const tower = s.create('灯塔', agent)
    over(s)
    s.run('node.setParams', { id: tower, params: { name: 'mine' } })
    s.bus().startTurn('t2', agent.actor)
    s.run('node.move', { moves: [{ id: tower, position: { x: 5, y: 5 } }] }, { ...agent, turn: 't2' })
    s.run('node.setParams', { id: tower, params: { prompt: 'night' } }, { ...agent, turn: 't2' })
    s.bus().endTurn('t2')
    s.run('node.setParams', { id: tower, params: { prompt: 'mine' } }, { actor: 'external:codex' })
    const was = s.bus().document
    s.answer({ answer: { action: 'accept', values: {} }, meanwhile: () => s.bus().startTurn('t3', agent.actor) })
    expect(await undoAsking(s.parts, 'user', undefined)).toMatchObject({ ok: false, message: '小派又开始了，停下后再撤销' })
    expect(s.bus().document).toBe(was)
    // That change was an external agent's, not the person's.
    expect(s.asked.map(({ title }) => title)).toEqual(['其中 1 处之后又改过'])
  })

  it('asks too where the person wrote the same field, and nothing where they changed something else', async () => {
    const s = begun()
    const [fog, sea] = [s.create('雾'), s.create('海')]
    const write = (id: string, params: object, by = {}) => s.run('node.setParams', { id, params }, by)
    write(fog, { prompt: 'night' }, agent)
    write(fog, { seed: 7 })
    write(sea, { prompt: 'night' }, agent)
    over(s)
    await undoAsking(s.parts, 'user', 'tab-1')
    const { nodes } = s.bus().document
    expect([s.asked, nodes[fog]?.params, nodes[sea]?.params]).toEqual([[], { name: '雾', seed: 7 }, { name: '海' }])

    s.bus().startTurn('t2', agent.actor)
    const second = { ...agent, turn: 't2' }
    write(fog, { prompt: 'dawn' }, second)
    write(fog, { prompt: 'mine' })
    write(sea, { prompt: 'dawn' }, second)
    s.bus().endTurn('t2')
    await undoAsking(s.parts, 'user', 'tab-1')
    expect([s.asked.length, s.bus().document.nodes[fog]?.params['prompt']]).toEqual([1, 'mine'])
  })
})

describe('undoAsking', () => {
  it.each(['undo', 'undoTurn'])('asks about what %s would destroy through the agent gate, never again at the page', async (id) => {
    const { parts, bus, asked, edited } = setup()
    const tower = edited()
    const turn = id === 'undoTurn' ? agent.turn : undefined
    const risk = agentHistory(bus(), agent.actor, id, turn ? [turn] : [])
    expect(risk.rev).toBe(bus().rev)
    expect(risk.targets).toContain(tower)
    expect(risk.facts.join(' ')).toContain('「灯塔」')
    expect(risk.facts.join(' ')).toContain('「雾」到「灯塔」的连线')
    expect(await undoAsking({ ...parts, grant: () => 'approved' }, agent.actor, undefined, turn)).toMatchObject({ ok: true })
    expect(asked).toEqual([])
    expect(bus().document.nodes[tower]).toBeUndefined()
  })

  it('includes the conflict in an agent’s task undo only if the line would replace the later work', () => {
    const { bus, edited } = setup()
    edited()
    const risk = (choice: 'keep' | 'replace') =>
      agentHistory(bus(), agent.actor, 'undoTask', [{ task: agent.turn, edited: { choice, rev: bus().rev } }])
    expect(risk('keep').facts).toEqual([])
    expect(risk('replace').facts.join(' ')).toContain('「灯塔」')
  })

  it('does not fall back to a page confirmation once the dispatcher withdraws its approval', async () => {
    const { parts, bus, asked, edited } = setup()
    const tower = edited()
    const stop = new AbortController()
    stop.abort()
    const grant = () => {
      stop.signal.throwIfAborted()
      return 'approved'
    }
    await expect(undoAsking({ ...parts, grant }, agent.actor, undefined)).rejects.toMatchObject({ name: 'AbortError' })
    expect(asked).toEqual([])
    expect(bus().document.nodes[tower]).toBeDefined()
  })

  it('asks the page that undoes before a turn deletes what the person edited since, naming each thing', async () => {
    const { parts, asked, edited } = setup()
    edited()
    await undoAsking(parts, 'user', 'tab-1', 't1')
    expect(asked).toEqual([
      {
        title: '撤销这一轮会删掉你之后改过的 2 处',
        details: [
          { type: 'text', text: '「灯塔」' },
          { type: 'text', text: '「雾」到「灯塔」的连线' },
        ],
        accept: '仍要撤销',
        decline: '保留',
        danger: true,
        origin: { kind: 'undo', label: 'Agent：换成夜景' },
        client: 'tab-1',
      },
    ])
  })

  it.each([
    ['agrees', { action: 'accept', values: {} }, { ok: true, result: { label: 'Agent：换成夜景', kept: 0 } }, false],
    ['keeps it', { action: 'decline' }, { ok: false, code: 'declined' }, true],
    ['does not answer', { action: 'timeout' }, { ok: false, code: 'declined' }, true],
  ] as const)('undoes a turn that deletes an edited picture only when the person agrees: %s', async (_, answer, outcome, stays) => {
    const { bus, parts, edited, answer: answering } = setup()
    const tower = edited()
    answering({ answer })
    const before = bus().document
    expect(await undoAsking(parts, 'user', 'tab-1', 't1')).toMatchObject(outcome)
    expect(bus().document.nodes[tower] !== undefined).toBe(stays)
    expect(bus().document === before).toBe(stays)
  })

  it.each([
    ['the document changed', (s: ReturnType<typeof setup>) => s.create('新图'), 'stale'],
    ['another project opened', (s: ReturnType<typeof setup>) => s.switchProject(), 'stale'],
  ] as const)('does not undo what the person agreed to once %s while they were asked', async (_, meanwhile, code) => {
    const s = setup()
    const tower = s.edited()
    const bus = s.bus()
    s.answer({ answer: { action: 'accept', values: {} }, meanwhile: () => meanwhile(s) })
    expect(await undoAsking(s.parts, 'user', 'tab-1', 't1')).toMatchObject({ ok: false, code })
    expect(bus.document.nodes[tower]).toBeDefined()
  })

  it('asks before one’s own undo deletes again what an agent had deleted and someone edited since it was put back', async () => {
    const { bus, parts, asked, run, create, answer: answering } = setup()
    const tower = create('灯塔')
    run('node.delete', { ids: [tower] }, agent)
    await undoAsking(parts, 'user', 'tab-1', 't1')
    run('node.setParams', { id: tower, params: { prompt: 'theirs' } }, { actor: 'user:p1' })
    answering({ answer: { action: 'decline' } })
    expect(await undoAsking(parts, 'user', 'tab-1')).toMatchObject({ ok: false, code: 'declined' })
    expect(asked.map((a) => a.title)).toEqual(['撤销这一步会删掉别人之后改过的 1 处'])
    expect(bus().document.nodes[tower]).toBeDefined()
  })

  it('asks nothing and undoes nothing when the page names another step than the one undo would take back', async () => {
    const { bus, parts, asked, edited } = setup()
    const tower = edited()
    expect(await undoAsking(parts, 'user', 'tab-1', undefined, bus().rev, 1)).toMatchObject({ ok: false, code: 'other_step' })
    expect(asked).toEqual([])
    expect(bus().document.nodes[tower]).toBeDefined()
  })

  it('undoes a turn that is not the newest step without asking when it deletes nothing edited, and reports the edits kept', async () => {
    const { bus, parts, asked, run, create } = setup()
    const fog = create('雾')
    run('node.setParams', { id: fog, params: { prompt: 'night', steps: 20 } }, agent)
    run('node.setParams', { id: fog, params: { prompt: 'day' } })
    const later = create('后来')
    expect(await undoAsking(parts, 'user', 'tab-1', 't1')).toMatchObject({ ok: true, result: { label: 'Agent：换成夜景', kept: 1 } })
    expect(asked).toEqual([])
    expect(bus().document.nodes[fog]?.params).toEqual({ name: '雾', prompt: 'day' })
    expect(bus().document.nodes[later]).toBeDefined()
  })

  it.each([
    ['a person agrees', 'user:p1', 'user', { action: 'accept', values: {} }, false],
    ['a person keeps it', 'user:p1', 'user', { action: 'decline' }, true],
    ['the owner keeps it', 'user', 'user:p1', { action: 'decline' }, true],
  ] as const)('asks before one’s own undo deletes what someone else edited since: %s', async (_, actor, other, answer, stays) => {
    const { bus, parts, asked, run, create, answer: answering } = setup()
    const tower = create('灯塔', { actor })
    run('node.setParams', { id: tower, params: { prompt: 'mine' } }, { actor: other })
    answering({ answer })
    await undoAsking(parts, actor, 'tab-1')
    expect(asked.map((a) => a.title)).toEqual(['撤销这一步会删掉别人之后改过的 1 处'])
    expect(bus().document.nodes[tower] !== undefined).toBe(stays)
  })

  it('speaks of a stay in a field as of a step of one’s own, not as of a turn of someone else’s', async () => {
    const { parts, asked, run, create } = setup()
    const page = create('大纲', { turn: visitTurn('v1') })
    run('node.setParams', { id: page, params: { text: 'theirs' } }, { actor: 'user:p1' })
    await undoAsking(parts, 'user', 'tab-1')
    expect(asked.map((a) => a.title)).toEqual(['撤销这一步会删掉别人之后改过的 1 处'])
  })

  it('undoes a plain step at once, even one deleting a picture a run wrote results into since', async () => {
    const { bus, parts, asked, run, create } = setup()
    const fog = create('雾')
    run('node.setParams', { id: fog, params: { results: ['a'] } }, { actor: 'system' })
    expect(await undoAsking(parts, 'user', 'tab-1')).toMatchObject({ ok: true, result: { label: '添加卡片', kept: 0 } })
    expect(asked).toEqual([])
    expect(bus().document.nodes).toEqual({})
  })

  it('undoes a turn without asking when only a run wrote results into its picture since', async () => {
    const { bus, parts, asked, run, create } = setup()
    const tower = create('灯塔', agent)
    // The turn writes the picture again after making it, so the turn's own writes do not count as someone else's either.
    run('node.setParams', { id: tower, params: { prompt: 'night' } }, agent)
    run('node.setParams', { id: tower, params: { results: ['a'] } }, { actor: 'system' })
    expect(await undoAsking(parts, 'user', 'tab-1', 't1')).toMatchObject({ ok: true, result: { label: 'Agent：换成夜景', kept: 0 } })
    expect(asked).toEqual([])
    expect(bus().document.nodes).toEqual({})
  })
})
