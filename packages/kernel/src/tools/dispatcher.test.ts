import type { Actor, Effect } from '@picreation/core'
import type { Cost } from '@picreation/plugin-api'
import { chineseIssues } from '@picreation/plugin-api/issues'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { Activity, callUnderWay } from '../activity'
import { Ask, type AskVia } from '../ask'
import { KeptRuns } from '../keptRuns'
import { Ledger } from '../ledger'
import { Live, OVER_MS } from '../live'
import { NodeTypes } from '../nodeTypes'
import { Grants } from '../permissions'
import { Project } from '../project'
import { LOCAL_LANE, type RunOrigin } from '../runs'
import { Session, type SessionBackends } from '../session'
import { shownSaid } from '../said'
import type { AskAnswer, AskRequest } from '../shared/ask'
import { because } from '../shared/reason'
import { KernelError } from '../shared/rpc'
import { SpendGate, type Spending } from '../spend'
import { finishTask, Dispatcher, Plans, type ApprovedPlan, type Scope, type Tier } from './dispatcher'
import { write } from './edit'
import { handle } from './handles'
import { ToolRegistry } from './registry'

const usd = (amount: number): Cost => ({ amount, currency: 'USD' })
const unused = () => {
  throw new Error('not used by these tests')
}
const backends: SessionBackends = {
  runner: () => ({ generate: unused }),
  check: unused,
  listed: () => undefined,
  unpriced: () => undefined,
  priceable: async () => undefined,
  blocked: () => null,
  offering: () => ({ models: [], backends: [] }),
  laneOf: () => LOCAL_LANE,
  platforms: { platformOf: () => null, holds: () => false, query: async () => 'unknown' },
  running: () => true,
  steps: { check: unused, run: unused, contribution: unused, settingsProblem: () => null },
  task: unused,
  checkTask: unused,
  named: () => ({}),
  quoted: async (named) => named,
  newRecipe: unused,
  current: () => undefined,
  starting: () => false,
  provenance: () => undefined,
  used: () => undefined,
  embed: unused,
  pipeline: unused,
}

let dir: string
let session: Session
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-tools-'))
})
afterEach(async () => {
  await session.close()
  await rm(dir, { recursive: true, force: true })
})

/** Fixture tools of each effect; each records in `ran` that it ran. */
function register(registry: ToolRegistry, ran: string[]): void {
  const items = z.object({ items: z.array(handle('p')).min(1) })
  registry.register({
    name: 'look',
    title: '查看',
    description: 'Lists the pictures with their handles.',
    effect: 'read',
    input: z.object({ page: z.int().min(1).default(1) }),
    source: 'builtin',
    does: [],
    async run(_args, ctx) {
      ran.push('look')
      const ids = Object.keys(ctx.session.bus.document.nodes)
      return { text: ids.map((id) => ctx.handles.of('p', id)).join(' ') }
    },
  })
  registry.register({
    name: 'rename',
    title: '改名',
    description: 'Renames pictures.',
    effect: 'edit',
    input: items,
    source: 'builtin',
    does: [],
    async run({ items }) {
      ran.push(`rename ${items.join(',')}`)
      return { text: 'renamed' }
    },
  })
  registry.register({
    name: 'remove',
    title: '删除图片',
    description: 'Deletes pictures.',
    effect: 'destructive',
    input: items,
    source: 'builtin',
    does: [],
    targets: ({ items }) => items,
    async run({ items }, ctx) {
      const outcome = ctx.session.bus.execute({
        command: 'node.delete',
        args: { ids: items },
        actor: ctx.actor,
        ...(ctx.turn === undefined ? {} : { turn: ctx.turn }),
        grant: ctx.grant('node.delete'),
      })
      if (!outcome.ok) throw new Error(outcome.message)
      ran.push(`remove ${items.join(',')}`)
      return { text: 'deleted' }
    },
  })
  registry.register({
    name: 'make',
    title: '生成',
    description: 'Starts runs.',
    effect: 'run',
    input: items,
    source: 'builtin',
    does: [],
    async run({ items }, ctx) {
      await ctx.spend({ kind: 'generate', nodes: items })
      ran.push(`make ${items.join(',')}`)
      return { text: 'started' }
    },
  })
}

/**
 * A project of two pictures and a dispatcher whose questions get `answer`; with `via`, they go to the kernel's questions
 * instead, with no page open, and the caller offers `via` to reach the person.
 */
async function setup(answer: AskAnswer['action'] = 'accept', price = 0.5, via?: AskVia, served = false) {
  const grants = new Grants()
  let ids = 0
  session = new Session(
    await Project.open(dir, 'p', '0.1.0'),
    backends,
    {
      update: () => undefined,
      runs: () => undefined,
      llmSpent: () => undefined,
      spent: () => undefined,
      save: () => undefined,
      openRequests: () => undefined,
      error: (e) => expect.fail(String(e)),
    },
    () => `id${++ids}`,
    await KeptRuns.open(join(dir, 'runs.json'), (e) => expect.fail(String(e))),
    grants,
    new NodeTypes([]),
    await Ledger.open(join(dir, 'agent', 'ledger.jsonl'), (e) => expect.fail(e)),
    false,
    await Activity.open(join(dir, 'agent', 'activity.jsonl'), { cut: (text) => shownSaid(text, []), warn: (e) => expect.fail(e) }),
  )
  const add = () => {
    const outcome = session.execute(
      { command: 'node.create', args: { type: 'note', position: { x: 0, y: 0 }, params: { name: '灯塔' } } },
      undefined,
    )
    if (!outcome.ok) throw new Error(outcome.message)
    return (outcome.result as { id: string }).id
  }
  const a = add()
  const b = add()
  const started: { nodes: string[]; origin: RunOrigin }[] = []
  const spending: Spending = {
    bus: session.bus,
    runs: { states: () => [], origin: () => undefined, agreed: () => undefined },
    ledger: session.ledger,
    job: (node, account) => session.job(node, account),
    estimate: async () => ({ cost: [usd(price)], unpriced: [] }),
    priceable: async () => undefined,
    charged: () => [],
    lostJob: () => undefined,
    othersJobs: () => [],
    openCosts: () => [],
    generate: (nodes, origin) => started.push({ nodes, origin }),
    runSteps: unused,
    continueRuns: unused,
  }
  const asked: AskRequest[] = []
  const asks = new Ask({ present: () => false, emit: () => undefined })
  const ask = async (request: AskRequest, ...rest: [AbortSignal?, AskVia?]): Promise<AskAnswer> => {
    asked.push(request)
    if (via) return asks.ask(request, ...rest)
    callUnderWay.getStore()?.answered(answer, 5)
    return answer === 'accept' ? { action: 'accept', values: {} } : { action: answer }
  }
  const errors: string[] = []
  const registry = new ToolRegistry()
  const ran: string[] = []
  register(registry, ran)
  const plans = new Plans()
  const live = new Live({
    open: () => session,
    emit: () => undefined,
    downloads: { underWay: () => false, filesOf: (id) => [id], cancel: () => undefined },
  })
  const dispatcher = new Dispatcher({
    registry,
    live,
    session: () => session,
    grants,
    plans,
    spend: new SpendGate({ session: () => spending, budget: () => null, ask, warn: unused }),
    ask,
    served,
    error: (message) => errors.push(message),
    newId: unused,
  })
  const stop = new AbortController()
  const caller = {
    actor: 'agent:a' as Actor,
    turn: 't1',
    client: 'tab',
    signal: stop.signal,
    progress: () => undefined,
    ...(via ? { via } : {}),
  }
  const call = (name: string, args: unknown, scope: Partial<Scope> = {}, plan?: ApprovedPlan) => {
    if (plan) plans.approve(session, caller.actor, plan)
    return dispatcher.call(name, args, caller, { audience: 'builtin', tier: 'run', allowance: { cap: usd(1), used: () => [] }, ...scope })
  }
  // The model knows the pictures by the handles a read tool gave it.
  await call('look', {})
  ran.length = 0
  return { a, b, call, ran, asked, started, errors, registry, stop, asks, live, dispatcher }
}

describe('Dispatcher', () => {
  type Expect = 'runs' | 'asks' | 'refused'
  const plan =
    (turn: string, destructive: string[]): ((ids: string[]) => ApprovedPlan) =>
    (ids) => ({
      turn,
      cap: usd(1),
      destructive: destructive.map((d) => ids[Number(d)] ?? d),
    })
  it.each<[string, Expect, Effect, Tier, ((ids: string[]) => ApprovedPlan) | undefined, number]>([
    ['read with a read scope', 'runs', 'read', 'read', undefined, 0.5],
    ['edit with a read scope', 'refused', 'edit', 'read', undefined, 0.5],
    ['edit with an edit scope', 'runs', 'edit', 'edit', undefined, 0.5],
    ['delete with a read scope', 'refused', 'destructive', 'read', plan('t1', ['0', '1']), 0.5],
    ['delete with no plan', 'asks', 'destructive', 'edit', undefined, 0.5],
    ['delete planned for both', 'runs', 'destructive', 'edit', plan('t1', ['0', '1']), 0.5],
    ['delete planned for one of the two', 'asks', 'destructive', 'edit', plan('t1', ['0']), 0.5],
    ['delete planned in another turn', 'asks', 'destructive', 'edit', plan('t2', ['0', '1']), 0.5],
    ['run with an edit scope', 'refused', 'run', 'edit', undefined, 0.5],
    ['run within the allowance', 'runs', 'run', 'run', undefined, 0.5],
    ['run past the allowance', 'asks', 'run', 'run', undefined, 2],
  ])('%s: %s', async (_, expected, effect, tier, planOf, price) => {
    const { a, b, call, ran, asked } = await setup('accept', price)
    const name = { read: 'look', edit: 'rename', destructive: 'remove', run: 'make' }[effect]
    const result = await call(name, effect === 'read' ? {} : { items: ['p1', 'p2'] }, { tier }, planOf?.([a, b]))
    expect({ ran: ran.length > 0, asked: asked.length > 0, isError: result.isError === true }).toEqual({
      ran: expected !== 'refused',
      asked: expected === 'asks',
      isError: expected === 'refused',
    })
  })

  it('asks in the name of the external agent, so of several the person knows which', async () => {
    const { registry, dispatcher, asked } = await setup()
    registry.register({
      name: 'burn',
      title: '烧掉',
      description: 'Burns.',
      effect: 'destructive',
      input: z.object({}),
      source: 'builtin',
      does: [],
      run: () => Promise.resolve({ text: 'gone' }),
    })
    const codex = { actor: 'external:codex' as Actor, name: 'Codex', signal: new AbortController().signal, progress: () => undefined }
    await dispatcher.call('burn', {}, codex, { audience: 'mcp', tier: 'run' })
    expect(asked.map(({ title }) => title)).toEqual(['Codex 想烧掉'])
  })

  it('ends the call of an agent a person stops, and refuses its next with a sentence it can pass on', async () => {
    const { registry, dispatcher, live, ran } = await setup()
    registry.register({
      name: 'wait',
      title: '等待',
      description: 'Waits.',
      effect: 'read',
      input: z.object({}),
      source: 'builtin',
      does: [],
      run: (_args, ctx) => new Promise((_, reject) => ctx.signal.addEventListener('abort', () => reject(new Error('aborted')))),
    })
    const codex = { actor: 'external:codex' as Actor, name: 'Codex', signal: new AbortController().signal, progress: () => undefined }
    const call = (name: string) => dispatcher.call(name, {}, codex, { audience: 'mcp', tier: 'run' })
    const waiting = call('wait')
    live.stop('external:codex', { actor: 'user' })
    expect(await waiting).toMatchObject({ isError: true, text: expect.stringContaining('用户停止了你在这里的工作，等用户点「继续」') })
    ran.length = 0
    expect(await call('look')).toMatchObject({ isError: true, text: expect.stringContaining('用户停止了你在这里的工作，等用户点「继续」') })
    expect(ran).toEqual([])
    expect(session.activity!.list(1).entries[0]).toMatchObject({ outcome: 'refused', reason: '用户停止了这个 Agent' })
    live.resume('external:codex', { actor: 'user' })
    expect(await call('look')).not.toHaveProperty('isError')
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
    ['one nobody answered', 'remove', { items: ['p1'] }, 'timeout', { outcome: 'unanswered', reason: '超时没有回答' }],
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
      registry,
      session: unused,
      own: async () => own,
      grants: new Grants(),
      plans: new Plans(),
      spend: { run: unused },
      ask: unused,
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

  it('runs no delete the person declined, and the pictures stay', async () => {
    const { a, call, ran } = await setup('decline')
    const result = await call('remove', { items: ['p1'] }, { tier: 'edit' })
    expect(result).toMatchObject({ isError: true, text: expect.stringContaining('declined') })
    expect(ran).toEqual([])
    expect(session.bus.document.nodes[a]).toBeDefined()
  })

  it('deletes with a grant the bus accepts once the person agrees, asking the calling page about the named pictures', async () => {
    const { a, call, asked } = await setup('accept')
    expect(await call('remove', { items: ['p1'] }, { tier: 'edit' })).toEqual({ text: 'deleted' })
    expect(session.bus.document.nodes[a]).toBeUndefined()
    expect(asked[0]).toMatchObject({ danger: true, client: 'tab', origin: { kind: 'agent', node: a }, details: [{ text: '「灯塔」' }] })
  })

  it.each<[string, AskAnswer | null, boolean, string]>([
    ['a yes', { action: 'accept', values: {} }, true, 'started'],
    ['a no', { action: 'decline' }, false, '没有同意这笔花费'],
    ['a way that cannot carry it', null, false, '需要确认花费'],
  ])(
    'with no page, asks about a run past the allowance the caller’s way, and runs it only on a yes (%s)',
    async (_, answer, runs, text) => {
      const reached: string[] = []
      const { call, ran } = await setup('accept', 2, (ask) => {
        reached.push(ask.title)
        return answer && Promise.resolve(answer)
      })
      const result = await call('make', { items: ['p1'] })
      expect({ reached, ran: ran.length > 0, text: result.text }).toEqual({
        reached: ['Agent 想生成'],
        ran: runs,
        text: expect.stringContaining(text),
      })
    },
  )

  it.each<[string, string, string, object]>([
    ['a run within its allowance', 'make', '', { within: 'allowance' }],
    ['a run within its plan', 'make', 't1', { within: 'plan' }],
    ['a delete its plan names', 'remove', 't1', { within: 'plan' }],
  ])('has the activity say what let %s through, as nobody was asked', async (_, name, turn, how) => {
    const { a, call, asked } = await setup()
    await call(name, { items: ['p1'] }, {}, turn ? { turn, cap: usd(1), destructive: [a] } : undefined)
    expect(asked).toEqual([])
    expect(session.activity!.list(20).entries.find((e) => e.tool === name)).toMatchObject(how)
  })

  it('withdraws the question about a run past the allowance once its caller gives up, and starts nothing', async () => {
    let reached!: () => void
    const asking = new Promise<void>((resolve) => (reached = resolve))
    const { call, ran, started, stop, asks } = await setup('accept', 2, () => {
      reached()
      return new Promise<never>(() => undefined)
    })
    const result = call('make', { items: ['p1'] })
    await asking
    stop.abort()
    expect(asks.pending()).toEqual([])
    expect(await result).toMatchObject({ isError: true })
    expect({ ran, started }).toEqual({ ran: [], started: [] })
  })

  it('with no page, deletes once the person agrees the caller’s way', async () => {
    const { a, call } = await setup('accept', 0.5, () => Promise.resolve({ action: 'accept', values: {} }))
    expect(await call('remove', { items: ['p1'] }, { tier: 'edit' })).toEqual({ text: 'deleted' })
    expect(session.bus.document.nodes[a]).toBeUndefined()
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
        dispatcher.call(name, args, { ...codex, ...(turn === undefined ? {} : { turn }) }, { audience: 'mcp', tier: 'run' })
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
      if (stopped) live.stop(codex.actor, { actor: 'user' })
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

  it('cuts a long result to 8000 characters and 2 images, saying how to get the rest', async () => {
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
      run: async () => ({ text: 'x'.repeat(9000), images: [image, image, image] }),
    })
    const result = await call('dump', { page: 1 })
    expect(result.text.startsWith('x'.repeat(8000) + '\n')).toBe(true)
    expect(result.text).toContain('1000 more characters and 1 more images left out. Call dump again with page: 2')
    expect(result.images).toHaveLength(2)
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
    confirm: () => ({ title: '下载 Pixel？', accept: '下载' }),
    async run() {
      ran.push('fetch')
      return { text: 'queued' }
    },
  })

  it.each(['accept', 'decline', 'cancel', 'timeout', 'unavailable'] as const)(
    'runs a tool that confirms only on a yes, asking the calling page as the agent (%s)',
    async (answer) => {
      const { call, ran, asked, registry } = await setup(answer)
      registry.register(fetchTool(ran))
      const result = await call('fetch_model', {}, { admin: true })
      expect(asked).toMatchObject([{ title: '下载 Pixel？', client: 'tab', origin: { kind: 'agent', label: 'Agent' } }])
      expect({ ran, isError: result.isError === true }).toEqual({ ran: answer === 'accept' ? ['fetch'] : [], isError: answer !== 'accept' })
    },
  )

  it('lets only a caller that holds admin call an admin tool, and asks only a page that holds admin', async () => {
    const { call, ran, asked, registry } = await setup('accept')
    registry.register(fetchTool(ran))
    expect(await call('fetch_model', {})).toMatchObject({ isError: true, text: expect.stringContaining('may not do') })
    expect({ ran, asked }).toEqual({ ran: [], asked: [] })
    await call('fetch_model', {}, { admin: true })
    expect(asked).toEqual([expect.objectContaining({ scope: 'admin' })])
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
