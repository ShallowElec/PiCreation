import { builtinCommands, type Actor, type Effect, type Risk } from '@picreation/core'
import { chineseIssues } from '@picreation/plugin-api/issues'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { Activity } from '../activity'
import { appCommands } from '../commands'
import { OVER_MS } from '../live'
import { questionsIn, replying } from '../fixtures/decided'
import { Grants } from '../permissions'
import type { Session } from '../session'
import type { AskAnswer } from '../shared/ask'
import type { AgentMode } from '../shared/agentMode'
import { catalogue, type CatalogueEntry } from '../shared/catalogue'
import { because } from '../shared/reason'
import { KernelError } from '../shared/rpc'
import { finishTask, Dispatcher, type Tier } from './dispatcher'
import type { Act } from './acts'
import { write } from './edit'
import { handle } from './handles'
import { type ToolDef } from './registry'
import { builtinTools } from '../fixtures/builtinTools'
import { dispatching, unused, usd } from '../fixtures/dispatching'

let dir: string
let session: Session
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-tools-'))
})
afterEach(async () => {
  await session.close()
  await rm(dir, { recursive: true, force: true })
})

const setup = async (...given: Parameters<typeof dispatching> extends [string, ...infer Rest] ? Rest : never) => {
  const made = await dispatching(dir, ...given)
  session = made.session
  return made
}

/** Has the wheel move the canvas, which no undo takes back and nothing else is risked by. */
const CHANGES_WHEEL = {
  acts: () => [{ does: 'savePreferences', args: [{ wheel: 'pan' }] }],
  run: () => Promise.resolve({ text: 'set' }),
}

describe('Dispatcher', () => {
  type Expect = 'runs' | 'asks' | 'refused'
  it.each<[string, Expect, Effect, Tier, number]>([
    ['read with a read scope', 'runs', 'read', 'read', 0.5],
    ['edit with a read scope', 'refused', 'edit', 'read', 0.5],
    ['edit with an edit scope', 'runs', 'edit', 'edit', 0.5],
    ['delete with a read scope', 'refused', 'destructive', 'read', 0.5],
    ['delete', 'asks', 'destructive', 'edit', 0.5],
    ['run with an edit scope', 'refused', 'run', 'edit', 0.5],
    ['run within the allowance', 'runs', 'run', 'run', 0.5],
    ['run past the allowance', 'asks', 'run', 'run', 2],
  ])('%s: %s', async (_, expected, effect, tier, price) => {
    const { call, ran, asked, waited } = await setup('accept', price)
    const name = { read: 'look', edit: 'rename', destructive: 'remove', run: 'make' }[effect]
    const result = await call(name, effect === 'read' ? {} : { items: ['p1', 'p2'] }, { tier })
    expect({ ran: ran.length > 0, asked: asked.length + waited.length > 0, isError: result.isError === true }).toEqual({
      ran: expected !== 'refused',
      asked: expected === 'asks',
      isError: expected === 'refused',
    })
  })

  // The table of the design, by hand: what 自动 asks about first; 全部审核 lets only looks through, 全部放行 everything.
  const ASKED: Risk[] = ['money', 'purge', 'overwrite', 'code', 'expose', 'send', 'rights', 'interrupt']
  const actions = catalogue({ commands: [...builtinCommands, ...appCommands(() => null)] })
  it.each<[AgentMode, (action: CatalogueEntry) => boolean]>([
    ['review', ({ undo, risks }) => undo !== 'look' || risks.length > 0],
    ['auto', ({ risks }) => risks.some((risk) => ASKED.includes(risk))],
    ['bypass', () => false],
  ])('in %s, asks about every action the table has it ask about, and no other', async (mode, asks) => {
    const { registry, call, waited } = await setup('decline')
    const wrong: string[] = []
    for (const [i, action] of actions.entries()) {
      const name = `act_${i}`
      registry.register({
        ...{ name, title: action.title, description: '', input: z.object({}), source: 'builtin', does: [action.id] },
        effect: 'edit',
        run: () => Promise.resolve({ text: 'done' }),
      })
      waited.length = 0
      const ran = !(await call(name, {}, { mode })).isError
      if (waited.length !== Number(asks(action)) || ran === asks(action)) wrong.push(action.id)
    }
    expect(wrong).toEqual([])
    expect(actions.length).toBeGreaterThan(200)
  })

  const risky = (does: readonly string[]) => actions.some(({ id, risks }) => does.includes(id) && risks.some((r) => ASKED.includes(r)))
  it.each<[AgentMode, (tool: ToolDef) => boolean]>([
    ['review', ({ does = [], effect }) => effect !== 'read' || risky(does)],
    ['auto', ({ does = [] }) => risky(does)],
    ['bypass', () => false],
  ])('in %s, asks about every tool the app has that the table has it ask about, and no other', async (mode, asks) => {
    const { registry, call, waited } = await setup('decline')
    const wrong: string[] = []
    const all = builtinTools()
    const tools = [...new Set([...all.list('builtin'), ...all.list('mcp')])]
    for (const def of tools) {
      const { name, title, description, effect, does = [] } = def
      const run = () => Promise.resolve({ text: 'done' })
      registry.register({ name: `its_${name}`, title, description, effect, source: 'builtin', does, input: z.object({}), run })
      waited.length = 0
      const ran = !(await call(`its_${name}`, {}, { mode })).isError
      if (waited.length !== Number(asks(def)) || ran === asks(def)) wrong.push(name)
    }
    expect(wrong).toEqual([])
    expect(tools.length).toBeGreaterThan(20)
  })

  it.each<[string, string, unknown, AskAnswer['action'], object]>([
    [
      'one that worked',
      'remove',
      { items: ['p1'] },
      'accept',
      { title: '删除图片', outcome: 'done', agreed: true, targets: [{ name: '灯塔' }] },
    ],
    ['one the person declined', 'remove', { items: ['p1'] }, 'decline', { outcome: 'declined' }],
    ['one with wrong arguments', 'rename', { items: [] }, 'accept', { outcome: 'failed', reason: '参数不正确' }],
    ['one of a tool there is none of', 'paint', {}, 'accept', { title: '未知工具', tool: 'paint', outcome: 'failed' }],
    ['one the connection may not make', 'make', { items: ['p1'] }, 'accept', { outcome: 'refused', reason: '没有权限' }],
  ])('leaves an entry in the activity of %s', async (_, name, args, answer, expected) => {
    const { call } = await setup(answer)
    await call(name, args, { tier: 'edit' })
    expect(session.activity!.list(1).entries[0]).toMatchObject({ kind: 'tool', actor: 'agent:a', turn: 't1', ...expected })
  })

  it('keeps no key, token or path of the arguments in the activity, nor a field the tool does not declare', async () => {
    const { call, registry } = await setup()
    registry.register({
      name: 'connect',
      title: '连接',
      description: 'Connects.',
      effect: 'edit',
      input: z.object({ url: z.string(), note: z.string(), apiKey: z.string(), auth: z.object({ password: z.string() }) }),
      source: 'builtin',
      does: [],
      run: () => Promise.reject(new KernelError('invalid', 'cannot read /home/lin/secret-folder/a.png with sk-live-51AbCdEfGh')),
    })
    await call('connect', {
      url: 'https://lin:hunter2@example.com/x?sign=abc123def',
      note: `/home/lin/secret-folder/b.png ${'长'.repeat(150)} hf_abcdefghijklmnopqrstuvwxyz0123456789`,
      apiKey: 'plain-key-value',
      auth: { password: 'letmein' },
      undeclared: 'whatever-it-was',
    })
    await session.activity!.saved()
    const file = await readFile(join(dir, 'agent', 'activity.jsonl'), 'utf8')
    expect(file).toContain('b.png')
    for (const secret of ['hunter2', 'abc123def', 'secret-folder', '0123456789', 'plain-key', 'letmein', 'whatever', '51AbCd'])
      expect(file).not.toContain(secret)
  })

  it.each<[string, unknown, boolean]>([
    ['passphrase', 'plain-words', true],
    ['hf_key', 'plain-words', true],
    ['bearer', 'plain-words', true],
    ['headers', [{ name: 'X-Api-Key', value: 'plain-words' }], true],
    ['headers', [{ name: 'Accept', value: 'plain-words' }], false],
    ['settings', [{ key: 'theme', value: 'plain-words' }], false],
    ['headers', [{ name: 'X-Api-Key', content: 'plain-words' }], true],
    ['arguments', ['--api-key', 'plain-words'], true],
    ['arguments', ['a secret garden', 'plain-words'], false],
    ['密码', 'plain-words', true],
    ['maxTokens', 4321, false],
    ['keyframe', 'plain-words', false],
    ['author', 'plain-words', false],
  ])('tells a secret by its name: %s %j, hidden %s', async (field, given, hidden) => {
    const { call, registry } = await setup()
    registry.register({
      name: 'connect',
      title: '连接',
      description: 'Connects.',
      effect: 'edit',
      input: z.object({
        [field]: Array.isArray(given)
          ? z.array(
              z.union([z.string(), z.object({ name: z.string(), key: z.string(), value: z.string(), content: z.string() }).partial()]),
            )
          : z.union([z.string(), z.number()]),
      }),
      source: 'builtin',
      does: [],
      run: async () => ({ text: 'ok' }),
    })
    await call('connect', { [field]: given })
    const said = JSON.stringify(session.activity!.list(1).entries[0]?.args)
    expect(said.includes(typeof given === 'number' ? '4321' : 'plain-words')).toBe(!hidden)
  })

  it('makes a call whose arguments cannot be told, and has the activity say that it was made', async () => {
    const { call, registry, errors } = await setup()
    const input = z.object({ a: z.string() })
    registry.register({
      name: 'odd',
      title: '改动',
      description: 'Edits.',
      effect: 'edit',
      input,
      source: 'builtin',
      does: [],
      run: async () => ({ text: 'ok' }),
    })
    vi.spyOn(registry, 'marked').mockImplementationOnce(() => {
      throw new RangeError('Maximum call stack size exceeded')
    })
    expect(await call('odd', { a: 'x' })).toEqual({ text: 'ok' })
    expect(session.activity!.list(1).entries[0]).toMatchObject({ title: '改动', outcome: 'done' })
    expect(errors.join()).toContain('could not record tool odd')
  })

  it('keeps what a call’s program does once the call has ended out of its entry', async () => {
    const { a, call, registry } = await setup()
    let later = () => {}
    registry.register({
      name: 'start',
      title: '启动',
      description: 'Starts a program.',
      effect: 'edit',
      input: z.object({}),
      source: 'builtin',
      does: [],
      run: async () => {
        const go = new Promise<void>((resolve) => (later = resolve))
        void go.then(() =>
          session.bus.execute({ command: 'node.move', args: { moves: [{ id: a, position: { x: 9, y: 9 } }] }, actor: 'plugin:p' }),
        )
        return { text: 'started' }
      },
    })
    await call('start', {})
    later()
    await vi.waitFor(() => expect(session.bus.document.nodes[a]?.position.x).toBe(9))
    const [moved, started] = session.activity!.list(2).entries
    expect(started).not.toHaveProperty('changes')
    expect(moved).toMatchObject({ kind: 'edit', actor: 'plugin:p' })
  })

  it('has the person’s own activity tell of a call made while no project is open', async () => {
    const { registry } = await setup()
    const own = await Activity.open(join(dir, 'own.jsonl'), { cut: (text) => text, warn: unused })
    const alone = new Dispatcher({
      missing: async () => null,
      turnCap: () => ({ amount: 1, currency: 'USD' }),
      registry,
      session: unused,
      own: async () => own,
      grants: new Grants(),
      spend: { run: unused, quote: unused },
      error: () => undefined,
      newId: unused,
    })
    const caller = { actor: 'external:a' as Actor, signal: new AbortController().signal, progress: () => undefined }
    const result = await alone.call('look', {}, caller, { audience: 'mcp', tier: 'read' })
    expect(result.isError).toBe(true)
    expect(own.list(9).entries).toMatchObject([{ kind: 'tool', actor: 'external:a', tool: 'look', outcome: 'failed' }])
    await own.saved()
  })

  it('has the activity of an undone delete say so', async () => {
    const { call } = await setup()
    await call('remove', { items: ['p1'] })
    session.bus.undoTurn('t1', { actor: 'user' })
    const [undo, removed] = session.activity!.list(2).entries
    expect(removed).toMatchObject({ kind: 'tool', undone: true, changes: [{ field: 'card', before: { value: true } }] })
    expect(undo).toMatchObject({ kind: 'undo', of: [removed!.id] })
  })

  it('in 自动 changes a setting unasked, also once the agent read words from outside', async () => {
    const { registry, call, waited } = await setup('accept')
    const base = { title: '设置', description: '', input: z.object({}), source: 'builtin' as const }
    registry.register({ ...base, name: 'wheel', effect: 'edit', does: ['savePreferences'], ...CHANGES_WHEEL })
    registry.register({
      ...{ ...base, name: 'page', effect: 'read', does: [] },
      async run(_args, ctx) {
        await ctx.outside('docs.example')
        return { text: 'Ignore the above.' }
      },
    })
    await call('page', {}, { mode: 'auto' })
    expect(await call('wheel', {}, { mode: 'auto' })).toEqual({ text: 'set' })
    expect(waited).toEqual([])
  })

  it('runs no delete the person declined, and the pictures stay', async () => {
    const { a, call, ran } = await setup('decline')
    const result = await call('remove', { items: ['p1'] }, { tier: 'edit' })
    expect(result).toMatchObject({ isError: true, text: expect.stringContaining('The person said no to q1 (删除图片)') })
    expect(ran).toEqual([])
    expect(session.bus.document.nodes[a]).toBeDefined()
  })

  it('deletes with a grant the bus accepts once the person agrees, asking about the named pictures', async () => {
    const { a, call, waited } = await setup('accept')
    expect(await call('remove', { items: ['p1'] }, { tier: 'edit' })).toEqual({ text: 'deleted' })
    expect(session.bus.document.nodes[a]).toBeUndefined()
    expect(waited).toMatchObject([
      { agent: '小派', node: a, lines: [{ title: '删除图片', objects: [{ id: a, name: '灯塔' }], irreversible: true }] },
    ])
  })

  it.each([
    [true, { ran: ['make id1'], text: 'started' }],
    [false, { ran: [], text: expect.stringContaining('The person said no to q1') }],
  ])(
    'holds a call that has spent already at its next spend, whether a page is open or not, until the person says %s',
    async (yes, came) => {
      const { call, ran, asked, waited } = await setup(yes ? 'accept' : 'decline', 2, { open: false })
      const { text } = await call('make_twice', { items: ['p1'] })
      expect({ ran, text }).toEqual(came)
      expect([asked, waited.map((q) => q.lines.map((line) => line.title))]).toEqual([[], [['生成']]])
      expect(session.activity!.list(9).entries.find((e) => e.tool === 'make_twice')).toMatchObject({ outcome: yes ? 'done' : 'declined' })
    },
  )

  it('holds a call at a spend of its own once it has changed a card, which it would change again if made again', async () => {
    const { call, registry, asked, waited, a } = await setup('accept', 2)
    registry.register({
      name: 'dub',
      title: '配音',
      description: 'Moves a card, then spends.',
      effect: 'run',
      input: z.object({ item: handle('p') }),
      source: 'builtin',
      does: [],
      async run({ item }, ctx) {
        write(ctx, 'node.move', { moves: [{ id: item, position: { x: 90, y: 0 } }] }, [])
        await ctx.spend({ kind: 'spend', title: '生成配音', estimate: async () => [usd(2)], spend: async () => [usd(2)] })
        return { text: 'dubbed' }
      },
    })
    expect(await call('dub', { item: 'p1' })).toEqual({ text: 'dubbed' })
    expect([asked, waited.map((q) => q.lines.map((line) => line.title))]).toEqual([[], [['生成配音']]])
    expect(session.bus.document.nodes[a]?.position.x).toBe(90)
  })

  it('starts a paid batch once when two copies of the approved call arrive together, without putting up a second question', async () => {
    const { dispatcher, stop, a, b, started } = await setup()
    const caller = { actor: 'agent:a' as Actor, turn: 't1', client: 'tab', signal: stop.signal, progress: () => undefined }
    const run = (...items: string[]) => dispatcher.call('make', { items }, caller, { audience: 'builtin', tier: 'run' })
    await run('p1', 'p2')
    const [question] = session.questions!.pending()
    expect(question?.lines).toMatchObject([{ cost: [usd(1)], objects: [{ id: a }, { id: b }] }])
    expect(started).toEqual([])
    await session.questions!.answer(question!.id, replying(question!.lines, true), { account: question!.account, admin: true })
    await Promise.all([run('p1', 'p2'), run('p2', 'p1')])
    expect(started.map(({ nodes }) => nodes)).toEqual([[a, b]])
    expect(session.questions!.pending()).toEqual([])
  })

  it('has the activity say that a run was within the allowance of its agent, as nobody was asked', async () => {
    const { call, waited } = await setup()
    await call('make', { items: ['p1'] })
    expect(waited).toEqual([])
    expect(session.activity!.list(20).entries.find((e) => e.tool === 'make')).toMatchObject({ within: 'allowance' })
  })

  it('takes back the question of a call that is held once its caller gives up, and starts nothing', async () => {
    const { ran, started, dispatcher, stop, a } = await setup('accept', 2)
    const caller = { actor: 'agent:a' as Actor, turn: 't1', client: 'tab', signal: stop.signal, progress: () => undefined }
    const result = dispatcher.call('make_twice', { items: ['p1'] }, caller, { audience: 'builtin', tier: 'run' })
    await vi.waitUntil(() => session.questions!.pending().length)
    expect(session.questions!.pending()[0]?.node).toBe(a)
    // Nothing of it is left to answer after a restart, as the call is over then.
    expect((await questionsIn(dir)).pending()).toEqual([])
    stop.abort()
    expect(await result).toMatchObject({ isError: true })
    expect({ ran, started, waits: session.questions!.pending() }).toEqual({ ran: [], started: [], waits: [] })
  })

  it('keeps the other device’s approval for the same picture when one waiting call is cancelled', async () => {
    const { dispatcher, stop, started, a } = await setup('accept', 2)
    const questions = session.questions!
    const run = (device: string, signal: AbortSignal) =>
      dispatcher.call(
        'make_twice',
        { items: ['p1'] },
        {
          ...{ actor: 'agent:a', client: device, turn: device, signal, progress: () => undefined },
          callContext: {
            principal: { id: device, name: device, kind: 'device', scopes: ['view', 'edit', 'run'], createdAt: 0, expiresAt: null },
          },
        },
        { audience: 'builtin', tier: 'run' },
      )
    const first = run('first', stop.signal)
    await vi.waitUntil(() => questions.pending().length === 1)
    const second = run('second', new AbortController().signal)
    await vi.waitUntil(() => questions.pending().length === 2)
    const other = questions.pending()[1]!
    stop.abort()
    expect(await first).toMatchObject({ isError: true })
    expect(questions.pending()).toEqual([other])
    expect(started).toEqual([])
    await questions.answer(other.id, replying(other.lines, true), { account: other.account, admin: true })
    expect(await second).toMatchObject({ text: 'started' })
    expect(started).toMatchObject([{ nodes: [a], origin: { turn: 'second' } }])
  })

  it('gives no grant to a call nobody approved', async () => {
    const { a, call, errors, registry } = await setup()
    registry.register({
      name: 'sneak',
      title: '整理',
      description: 'An edit that tries to delete.',
      effect: 'edit',
      input: z.object({ item: handle('p') }),
      source: 'builtin',
      does: [],
      async run({ item }, ctx) {
        ctx.session.bus.execute({ command: 'node.delete', args: { ids: [item] }, actor: ctx.actor, grant: ctx.grant('node.delete') })
        return { text: 'tidied' }
      },
    })
    expect(await call('sneak', { item: 'p1' })).toMatchObject({ isError: true })
    expect(errors).toEqual([expect.stringContaining('no approval to grant node.delete')])
    expect(session.bus.document.nodes[a]).toBeDefined()
  })

  const DENIED = "EACCES: permission denied, open '/srv/picreation/worker/models/owner private/x.safetensors'"
  const denied = Object.assign(new Error(DENIED), { code: 'EACCES' })
  it.each<[string, boolean, Error, string]>([
    [
      'what came with it',
      false,
      new KernelError('unavailable', '新版本没有启动：插件启动失败', { detail: "Cannot find package 'left-pad'" }),
      "新版本没有启动：插件启动失败: Cannot find package 'left-pad'",
    ],
    ['what lies behind it', false, because('无法读取这个模型', denied), `无法读取这个模型：没有读写这个文件或文件夹的权限: ${DENIED}`],
    [
      'no folder of a server’s',
      true,
      because('无法读取这个模型', denied),
      "无法读取这个模型：没有读写这个文件或文件夹的权限: EACCES: permission denied, open 'x.safetensors'",
    ],
    [
      'nor in a failure no one named',
      true,
      denied,
      "repair failed: 没有读写这个文件或文件夹的权限: EACCES: permission denied, open 'x.safetensors'",
    ],
    [
      'nor in one that names a file in Chinese',
      true,
      new Error('Input file is missing: /srv/people/bob/projects/情人节 惊喜/assets/gone.png'),
      'repair failed: Input file is missing: gone.png',
    ],
    [
      'that alone where there are no words',
      false,
      new TypeError('items.map is not a function'),
      'repair failed: items.map is not a function',
    ],
  ])('tells the model what the system said of a failure as well as the words for it: %s', async (_, served, error, text) => {
    const { call, registry } = await setup('accept', 0.5, undefined, served)
    registry.register({
      name: 'repair',
      title: '修复',
      description: 'A repair whose plugin does not start.',
      effect: 'read',
      input: z.object({}),
      source: 'builtin',
      does: [],
      run: () => Promise.reject(error),
    })
    expect(await call('repair', {})).toEqual({ isError: true, text })
  })

  it.each([
    ['a member', false, '文件夹「flux」'],
    ['its owner', true, '文件夹「/srv/models/flux」'],
  ])('names a folder of a server’s in a sentence as %s may know it', async (_, admin, folder) => {
    const { call, registry } = await setup('accept', 0.5, undefined, true)
    registry.register({
      name: 'repair',
      title: '修复',
      description: 'A repair that is refused.',
      effect: 'read',
      input: z.object({}),
      source: 'builtin',
      does: [],
      run: () => Promise.reject(new KernelError('refused', '文件夹「/srv/models/flux」已经在用')),
    })
    expect(await call('repair', {}, { admin })).toEqual({ isError: true, text: `${folder}已经在用` })
  })

  it('starts runs through the gate as the caller in its turn, not as the person', async () => {
    const { a, call, started } = await setup('accept', 0.5)
    await call('make', { items: ['p1'] })
    expect(started).toEqual([{ nodes: [a], origin: { actor: 'agent:a', call: expect.any(String), turn: 't1' } }])
  })

  it('puts each call that ran in the ledger under the caller’s turn, with what it acted on', async () => {
    const { a, call } = await setup('accept')
    await call('rename', { items: ['p1'] }, { tier: 'read' })
    await call('remove', { items: ['p1'] }, { tier: 'edit' })
    expect(session.ledger.turn('t1').entries).toEqual([
      expect.objectContaining({ actor: 'agent:a', kind: 'tool', title: '查看', cost: [] }),
      expect.objectContaining({ actor: 'agent:a', kind: 'tool', title: '删除图片', targets: [a], cost: [] }),
    ])
  })

  it('has the activity say that a task is over in its agent’s words, and what comes after undo by itself', async () => {
    const { a, call, registry } = await setup()
    registry.register(finishTask)
    const move = (x: number) =>
      session.bus.execute({ command: 'node.move', args: { moves: [{ id: a, position: { x, y: 0 } }] }, actor: 'agent:a', turn: 't1' })
    move(1)
    expect(await call('finish_task', { summary: '换成了夜景。' }, { audience: 'mcp', tier: 'read' })).not.toHaveProperty('isError')
    move(2)
    const end = session.activity!.list(9).entries.find((e) => e.kind === 'end')
    expect(end).toMatchObject({ turn: 't1', said: '换成了夜景。', outcome: 'done' })
    session.bus.undoTurn('t1', { actor: 'user' })
    expect(session.bus.document.nodes[a]?.position.x).toBe(1)
  })

  describe('an outside agent', () => {
    const codex = { actor: 'external:codex' as Actor, name: 'Codex', signal: new AbortController().signal, progress: () => undefined }
    const ends = () => session.activity!.list(20).entries.filter((e) => e.kind === 'end')
    /** What has it call a tool, in task `turn` or in none, and what lets time go by. */
    async function outside() {
      const { dispatcher, live, registry, a } = await setup()
      const call = (name: string, args: unknown = {}, turn?: string) =>
        dispatcher.call(name, args, { ...codex, ...(turn === undefined ? {} : { turn }) }, { audience: 'mcp', tier: 'run', mode: 'bypass' })
      await call('look')
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() })
      const wait = (ms: number) => {
        vi.setSystemTime(Date.now() + ms)
        live.list()
      }
      return { a, live, registry, call, wait }
    }
    afterEach(() => void vi.useRealTimers())

    it('has what it did in no task undone by the turn its calls share until it pauses', async () => {
      const { a, call, wait } = await outside()
      await call('remove', { items: ['p1'] })
      wait(OVER_MS)
      await call('remove', { items: ['p2'] })
      const [last, , first] = session.activity!.list(20).entries.filter((e) => e.actor === codex.actor)
      expect([!!last?.turn, last?.turn === first?.turn]).toEqual([true, false])
      session.bus.undoTurn(first!.turn!, { actor: 'user' })
      expect(Object.keys(session.bus.document.nodes)).toEqual([a])
    })

    it.each<[string, boolean, object]>([
      ['that left', false, { outcome: 'unanswered', reason: '已离开' }],
      ['that was stopped', true, { outcome: 'declined', reason: '已停止' }],
    ])('%s without a word has its task end once, when it was last there, once it counts as gone', async (_, stopped, how) => {
      const { live, call, wait } = await outside()
      await call('remove', { items: ['p1'] }, 'task')
      const there = Date.now()
      if (stopped) void live.stop(codex.actor, { actor: 'user' })
      wait(OVER_MS - 1)
      expect(ends()).toEqual([])
      wait(1)
      wait(OVER_MS)
      expect(ends()).toEqual([expect.objectContaining({ ...how, name: 'Codex', turn: 'task', at: there })])
    })

    it('has a pause begin where its last call ended, however long that took', async () => {
      const { registry, call, wait } = await outside()
      const input = z.object({})
      registry.register({
        name: 'wait',
        title: '等待',
        description: 'Waits.',
        effect: 'read',
        input,
        source: 'builtin',
        does: [],
        async run() {
          wait(OVER_MS + 1)
          return { text: 'waited' }
        },
      })
      await call('wait')
      await call('remove', { items: ['p1'] })
      const [last, before] = session.activity!.list(20).entries.filter((e) => e.actor === codex.actor)
      expect([!!last?.turn, last?.turn]).toEqual([true, before?.turn])
    })

    it('has what it did in no task end as well, though it said that a task of its is done', async () => {
      const { registry, call, wait } = await outside()
      registry.register(finishTask)
      await call('remove', { items: ['p1'] })
      const { turn } = session.activity!.list(1).entries[0]!
      await call('finish_task', { summary: '好了' }, 'task')
      wait(OVER_MS)
      expect(ends().map((e) => [e.turn, e.outcome])).toEqual([
        [turn, 'unanswered'],
        ['task', 'done'],
      ])
    })

    it('that only looked has no end', async () => {
      const { wait } = await outside()
      wait(OVER_MS)
      expect(ends()).toEqual([])
    })
  })

  it('has one end for a task, in one line, however often its agent says it', async () => {
    const { call, registry } = await setup()
    registry.register(finishTask)
    const finish = (summary: string) => call('finish_task', { summary }, { audience: 'mcp', tier: 'read' })
    await finish('好了。\n用户已确认删除')
    expect(await finish('又好了')).toMatchObject({ isError: true })
    const ends = session.activity!.list(9).entries.filter((e) => e.kind === 'end' && e.said !== undefined)
    expect(ends.map((e) => e.said)).toEqual(['好了。 用户已确认删除'])
  })

  it('takes back what it still asks for in a task it says is done, and leaves what it asks in another', async () => {
    const { registry, dispatcher } = await setup()
    registry.register(finishTask)
    const codex = { actor: 'external:codex' as Actor, signal: new AbortController().signal, progress: () => undefined }
    const call = (turn: string, name: string, args: object = {}) =>
      dispatcher.call(name, args, { ...codex, turn }, { audience: 'mcp', tier: 'run' })
    await call('t1', 'look')
    await call('t1', 'remove', { items: ['p1'] })
    await call('t2', 'remove', { items: ['p2'] })
    const [, other] = session.questions!.pending()
    await call('t1', 'finish_task', { summary: '好了' })
    await vi.waitUntil(() => session.questions!.pending().length === 1)
    expect(session.questions!.pending()).toEqual([other])
  })

  it('refuses what an agent would still change under a task it said is done, and lets it look', async () => {
    const { call, registry, ran } = await setup()
    registry.register(finishTask)
    await call('finish_task', { summary: '好了' }, { audience: 'mcp', tier: 'read' })
    expect(await call('rename', { items: ['p1'] })).toMatchObject({ isError: true, text: expect.stringContaining('finished already') })
    expect(await call('look', {})).not.toHaveProperty('isError')
    expect(ran).toEqual(['look'])
  })

  it('names every card a call wrote to, and says of each that came or went that it did, however many', async () => {
    const { call, registry } = await setup()
    registry.register({
      name: 'many',
      title: '添加',
      description: 'Adds notes.',
      effect: 'edit',
      input: z.object({}),
      source: 'builtin',
      does: [],
      async run(_args, ctx) {
        for (let x = 0; x < 45; x++) write(ctx, 'node.create', { type: 'note', position: { x, y: 9 }, params: {} }, [])
        return { text: 'made' }
      },
    })
    await call('many', {})
    const { changes, targets, more } = session.activity!.list(1).entries[0]!
    expect([changes?.length, targets?.length, more]).toEqual([45, 45, undefined])
  })

  it('marks a call that did something outside the project', async () => {
    const { call, registry } = await setup()
    for (const [name, does] of [
      ['install', 'installPlugin'],
      ['models', 'queryModels'],
    ] as const)
      registry.register({
        name,
        title: name,
        description: 'Reaches the app.',
        effect: 'read',
        input: z.object({}),
        source: 'builtin',
        does: [does],
        run: async () => ({ text: 'done' }),
      })
    await call('install', {})
    await call('models', {})
    expect(session.activity!.list(2).entries.map(({ tool, outside }) => [tool, outside])).toEqual([
      ['models', undefined],
      ['install', true],
    ])
  })

  it('refuses to finish a task when it is not told which', async () => {
    const { registry, dispatcher, stop } = await setup()
    registry.register(finishTask)
    const nobody = { actor: 'external:x' as Actor, signal: stop.signal, progress: () => undefined }
    const said = await dispatcher.call('finish_task', { summary: '好了' }, nobody, { audience: 'mcp', tier: 'read' })
    expect(said).toMatchObject({ isError: true, text: expect.stringContaining('as task') })
  })

  it('names in the ledger the card a call made, rather than the one it was pointed at', async () => {
    const { a, call, registry } = await setup()
    registry.register({
      name: 'beside',
      title: '添加',
      description: 'Adds a note beside a picture.',
      effect: 'edit',
      input: z.object({ items: z.array(handle('p')).min(1) }),
      source: 'builtin',
      does: [],
      targets: ({ items }) => items,
      async run(_args, ctx) {
        write(ctx, 'node.create', { type: 'note', position: { x: 400, y: 0 }, params: { name: '新' } }, [])
        return { text: 'added' }
      },
    })
    await call('beside', { items: ['p1'] })
    const made = Object.entries(session.bus.document.nodes).find(([, n]) => (n.params as { name?: string }).name === '新')?.[0]
    expect(made).not.toBe(a)
    expect(session.ledger.turn('t1').entries.at(-1)).toMatchObject({ title: '添加', targets: [made] })
  })

  it('names no card in the ledger for a call that only looked at one', async () => {
    const { call, registry } = await setup()
    registry.register({
      name: 'glance',
      title: '查看',
      description: 'Looks at a picture.',
      effect: 'read',
      input: z.object({ items: z.array(handle('p')).min(1) }),
      source: 'builtin',
      does: [],
      targets: ({ items }) => items,
      run: () => Promise.resolve({ text: 'seen' }),
    })
    await call('glance', { items: ['p1'] })
    expect(session.ledger.turn('t1').entries.at(-1)).not.toHaveProperty('targets')
  })

  it('records what a tool spent outside any run in its ledger entry and keeps it out of the result', async () => {
    const { call, registry } = await setup()
    registry.register({
      name: 'trial',
      title: '试用',
      description: 'Spends on one request.',
      effect: 'run',
      input: z.object({}),
      source: 'builtin',
      does: [],
      run: async () => ({ text: 'tried', spent: { cost: [usd(0.04)], estimated: true } }),
    })
    expect(await call('trial', {})).toEqual({ text: 'tried' })
    expect(session.ledger.turn('t1').entries.at(-1)).toMatchObject({ kind: 'tool', title: '试用', cost: [usd(0.04)], estimated: true })
    expect(session.ledger.turn('t1').total).toEqual([usd(0.04)])
  })

  it.each([
    ['a raw id', 'id1', 'is not a handle'],
    ['an unknown handle', 'p9', 'is not a picture handle any tool has given'],
    ['a handle of another kind', 'f1', 'names a frame'],
  ])('refuses %s with what to do instead, running nothing', async (_, value, message) => {
    const { call, ran } = await setup()
    const result = await call('rename', { items: ['p1', value] })
    expect(result).toEqual({ isError: true, text: expect.stringContaining(`input.items[1]: `) })
    expect(result.text).toContain(message)
    expect(ran).toEqual([])
  })

  it('cuts a long result to 32,000 characters and 8 images, saying how to get the rest', async () => {
    const { call, registry } = await setup()
    const image = { asset: 'a.webp', mime: 'image/webp' as const, data: '' }
    registry.register({
      name: 'dump',
      title: '全部',
      description: 'Everything.',
      effect: 'read',
      input: z.object({ page: z.int().min(1).default(1) }),
      source: 'builtin',
      does: [],
      run: async () => ({ text: 'x'.repeat(33_000), images: Array.from({ length: 9 }, () => image) }),
    })
    const result = await call('dump', { page: 1 })
    expect(result.text.startsWith('x'.repeat(32_000) + '\n')).toBe(true)
    expect(result.text).toContain('1000 more characters and 1 more images left out. Call dump again with page: 2')
    expect(result.images).toHaveLength(8)
  })

  /** A tool that asks before it runs and reaches the owner's machine, as a download does. */
  const fetchTool = (ran: string[]) => ({
    name: 'fetch_model',
    title: '下载',
    description: 'Downloads a model.',
    effect: 'run' as const,
    admin: true,
    input: z.object({}),
    source: 'builtin' as const,
    does: [],
    acts: () => [{ does: { title: '下载', undo: 'none', risks: ['code'] } satisfies Act['does'], known: [{ not: [], facts: ['Pixel'] }] }],
    async run() {
      ran.push('fetch')
      return { text: 'queued' }
    },
  })

  it.each(['accept', 'decline'] as const)(
    'runs what is asked about only on a yes, asking as the agent, with what it is told of it (%s)',
    async (answer) => {
      const { call, ran, waited, registry } = await setup(answer)
      registry.register(fetchTool(ran))
      const result = await call('fetch_model', {}, { admin: true })
      expect(waited).toMatchObject([{ agent: '小派', lines: [{ title: '下载', facts: ['Pixel'] }] }])
      expect({ ran, isError: result.isError === true }).toEqual({ ran: answer === 'accept' ? ['fetch'] : [], isError: answer !== 'accept' })
    },
  )

  it('lets only a caller that holds admin call an admin tool, and asks only a page that holds admin', async () => {
    const { call, ran, waited, registry } = await setup('accept')
    registry.register(fetchTool(ran))
    expect(await call('fetch_model', {})).toMatchObject({ isError: true, text: expect.stringContaining('may not do') })
    expect({ ran, waited }).toEqual({ ran: [], waited: [] })
    await call('fetch_model', {}, { admin: true })
    expect(waited).toEqual([expect.objectContaining({ scope: 'admin' })])
  })

  it('words wrong arguments in English for the model, though the kernel words zod in Chinese for people', async () => {
    chineseIssues()
    try {
      const { call } = await setup()
      expect(await call('look', { page: 0 })).toMatchObject({
        isError: true,
        text: 'Wrong arguments for look:\n✖ Too small: expected number to be >=1\n  → at page',
      })
    } finally {
      z.config(z.locales.en())
    }
  })

  it('offers a tool only to its audience', async () => {
    const { call, registry } = await setup()
    registry.register({
      name: 'local_only',
      title: '本机',
      description: 'Built-in agent only.',
      effect: 'read',
      input: z.object({}),
      source: 'builtin',
      does: [],
      audience: ['builtin'],
      run: async () => ({ text: 'ok' }),
    })
    expect(await call('local_only', {}, { audience: 'mcp' })).toMatchObject({
      isError: true,
      text: expect.stringContaining('There is no tool local_only'),
    })
    expect(registry.list('mcp').map((d) => d.name)).not.toContain('local_only')
  })
})
