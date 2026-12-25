import { builtinCommands, type Actor, type Effect, type Risk } from '@picreation/core'
import type { Cost } from '@picreation/plugin-api'
import { chineseIssues } from '@picreation/plugin-api/issues'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { Activity, callUnderWay } from '../activity'
import { Ask } from '../ask'
import { appCommands } from '../commands'
import { KeptRuns } from '../keptRuns'
import { Ledger } from '../ledger'
import { Live, OVER_MS } from '../live'
import { NodeTypes } from '../nodeTypes'
import { keepAnswers } from '../questions'
import { decided, questionsIn, replying } from '../fixtures/decided'
import { Grants } from '../permissions'
import { Project } from '../project'
import { LOCAL_LANE, type RunOrigin } from '../runs'
import { Session, type SessionBackends } from '../session'
import { shownSaid } from '../said'
import type { AskAnswer, AskRequest } from '../shared/ask'
import type { AgentMode } from '../shared/agentMode'
import { catalogue, type CatalogueEntry } from '../shared/catalogue'
import { because } from '../shared/reason'
import type { AgentQuestion } from '../shared/question'
import { KernelError } from '../shared/rpc'
import { SpendGate, type Spending } from '../spend'
import { finishTask, Dispatcher, type Scope, type Tier } from './dispatcher'
import type { Act } from './acts'
import { write } from './edit'
import { handle } from './handles'
import { checkQuestion } from './questions'
import { ToolRegistry, type ToolDef } from './registry'
import { asked } from './asked'
import { builtinTools } from '../fixtures/builtinTools'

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
  registry.register({
    name: 'make_twice',
    title: '生成',
    description: 'Spends on two things, the first of them free.',
    effect: 'run',
    input: items,
    source: 'builtin',
    does: [],
    async run({ items }, ctx) {
      await ctx.spend({ kind: 'spend', title: '准备', estimate: async () => [], spend: async () => [] })
      await ctx.spend({ kind: 'generate', nodes: items })
      ran.push(`make ${items.join(',')}`)
      return { text: 'started' }
    },
  })
}

/**
 * A project of two pictures and a dispatcher whose questions get `answer`; with `pages`, they go to the kernel's own
 * questions instead, with a page open or not, and `reached` hears each a page is shown.
 */
async function setup(answer: AskAnswer['action'] = 'accept', price = 0.5, pages?: { open: boolean; reached?(): void }, served = false) {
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
    undefined,
    undefined,
    await questionsIn(dir),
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
  const waited: AgentQuestion[] = []
  const asks = new Ask({ present: () => pages?.open ?? false, emit: (list) => list.length && pages?.reached?.() })
  const ask = async (request: AskRequest, signal?: AbortSignal): Promise<AskAnswer> => {
    asked.push(request)
    if (pages) return asks.ask(request, signal)
    callUnderWay.getStore()?.answered(answer, 5)
    return answer === 'accept' ? { action: 'accept', values: {} } : { action: answer }
  }
  const errors: string[] = []
  const registry = new ToolRegistry()
  const ran: string[] = []
  register(registry, ran)
  const live = new Live({
    open: () => session,
    emit: () => undefined,
    keepStopped: async () => undefined,
    downloads: { underWay: () => false, filesOf: (id) => [id], cancel: () => undefined },
  })
  const dispatcher = new Dispatcher({
    missing: async () => null,
    turnCap: () => ({ amount: 1, currency: 'USD' }),
    registry,
    live,
    session: () => session,
    grants,
    spend: new SpendGate({ session: () => spending, budget: () => null, ask, warn: unused }),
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
  }
  const call = (name: string, args: unknown, scope: Partial<Scope> = {}) => {
    const once = () =>
      dispatcher.call(name, args, caller, { audience: 'builtin', tier: 'run', allowance: { cap: usd(1), used: () => [] }, ...scope })
    return decided(session, once, answer === 'accept', waited)
  }
  // The model knows the pictures by the handles a read tool gave it.
  await call('look', {})
  ran.length = 0
  return { a, b, call, ran, asked, waited, started, errors, registry, stop, asks, live, dispatcher }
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

  it('in 全部审核, asks about harmless changes of a task in one question, and about a deletion by itself', async () => {
    const { registry, dispatcher } = await setup()
    const codex = { actor: 'external:codex' as Actor, turn: 't1', signal: new AbortController().signal, progress: () => undefined }
    const call = (name: string, args: object) => dispatcher.call(name, args, codex, { audience: 'mcp', tier: 'run', mode: 'review' })
    registry.register({
      ...{ name: 'write', title: '修改文本', description: '', effect: 'edit', source: 'builtin', does: ['node.setParams'] },
      input: z.object({
        words: asked('文字', z.string()),
        word: z.string().meta({ writeOnly: true }).optional(),
        passphrase: z.string().optional(),
      }),
      run: () => Promise.resolve({ text: 'written' }),
    })
    await call('look', {})
    await call('write', { words: '夜景' })
    await call('remove', { items: ['p1'] })
    await call('write', { words: '长'.repeat(200), word: 'sesame', passphrase: 'mustard' })
    const questions = session
      .questions!.pending()
      .map(({ lines }) => lines.map((l) => [l.title, l.objects.map((o) => o.name), l.gives, l.irreversible]))
    expect(questions).toEqual([
      [
        ['修改文本', [], [{ title: '文字', value: '夜景' }], false],
        [
          '修改文本',
          [],
          [
            { title: '文字', value: `${'长'.repeat(120)}…（共 200 字）` },
            { title: 'word', value: '••••' },
            // A tool that takes a secret in a field of its own marks it.
            { title: 'passphrase', value: 'mustard' },
          ],
          false,
        ],
      ],
      [['删除图片', ['灯塔'], [{ title: 'items', value: '「灯塔」' }], true]],
    ])
  })

  it('writes neither a secret of a call nor its bare hash down, and asks about another secret as another call', async () => {
    const { registry, dispatcher } = await setup()
    registry.register({
      ...{ name: 'log_in', title: '登录', description: '', effect: 'edit', source: 'builtin', does: ['saveCredential'] },
      input: z.object({ site: z.string(), key: z.string().meta({ writeOnly: true }) }),
      run: () => Promise.resolve({ text: 'done' }),
    })
    const codex = { actor: 'external:codex' as Actor, signal: new AbortController().signal, progress: () => undefined }
    for (const [site, key] of [
      ['a.test', 'sesame'],
      ['a.test', 'mustard'],
      ['b.test', 'sesame'],
    ])
      await dispatcher.call('log_in', { site, key }, codex, { audience: 'mcp', tier: 'run' })
    expect(session.questions!.pending()).toHaveLength(3)
    const kept = await readFile(join(dir, 'questions.json'), 'utf8')
    expect(kept).not.toMatch(/sesame|mustard/)
    expect(kept).not.toContain(createHash('sha256').update(JSON.stringify('sesame')).digest('hex'))
  })

  it('asks in the name of the external agent, so of several the person knows which', async () => {
    const { registry, dispatcher } = await setup()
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
    expect(session.questions!.pending()).toMatchObject([{ agent: 'Codex', lines: [{ title: '烧掉', irreversible: true }] }])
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
    void live.stop('external:codex', { actor: 'user' })
    expect(await waiting).toMatchObject({ isError: true, text: expect.stringContaining('用户停止了你在这里的工作，等用户点「继续」') })
    ran.length = 0
    expect(await call('look')).toMatchObject({ isError: true, text: expect.stringContaining('用户停止了你在这里的工作，等用户点「继续」') })
    expect(ran).toEqual([])
    expect(session.activity!.list(1).entries[0]).toMatchObject({ outcome: 'refused', reason: '用户停止了这个 Agent' })
    void live.resume('external:codex', { actor: 'user' })
    expect(await call('look')).not.toHaveProperty('isError')
  })

  /** An external agent with a tool that needs a yes, and the tools that tell it what became of that. */
  async function codexAsking() {
    const { registry, dispatcher, live, ran } = await setup()
    registry.register({
      name: 'burn',
      title: '烧掉',
      description: 'Burns.',
      effect: 'destructive',
      input: z.object({}),
      source: 'builtin',
      does: [],
      run: async () => (ran.push('burn'), { text: 'gone' }),
    })
    registry.register(checkQuestion)
    const codex = { actor: 'external:codex' as Actor, name: 'Codex', signal: new AbortController().signal, progress: () => undefined }
    const call = async (name: string, args: object = {}) =>
      (await dispatcher.call(name, args, codex, { audience: 'mcp', tier: 'run' })).text.split('\n')[0]
    const answer = async (yes: boolean) => {
      const [{ id, account, lines }] = session.questions!.pending() as [AgentQuestion]
      await session.questions!.answer(id, replying(lines, yes), { account, admin: true })
    }
    return { call, answer, live, ran }
  }
  const WAITS = (q: string) => `Not done yet: it waits for the person to say yes (${q}: 烧掉).`

  it('takes back what a stopped agent asked, which 继续 does not bring back, and asks anew when it calls again', async () => {
    const { call, answer, live, ran } = await codexAsking()
    expect(await call('burn')).toBe(WAITS('q1'))
    await answer(true)
    await live.stop('external:codex', { actor: 'user' })
    await live.resume('external:codex', { actor: 'user' })
    expect(session.questions!.pending()).toEqual([])
    expect(await call('check_question', { question: 'q1' })).toContain('q1 is over')
    expect(await call('burn')).toBe(WAITS('q2'))
    expect(ran).toEqual([])
  })

  it('holds a no past 停止 and 继续, whichever the agent was told first', async () => {
    const { call, answer, live, ran } = await codexAsking()
    await call('burn')
    await answer(false)
    await live.stop('external:codex', { actor: 'user' })
    await live.resume('external:codex', { actor: 'user' })
    await call('burn')
    expect([session.questions!.pending(), ran]).toEqual([[], []])
  })

  it.each<[AgentMode, AgentMode, number]>([
    ['bypass', 'review', 1],
    ['bypass', 'auto', 1],
    ['auto', 'bypass', 0],
  ])('goes by the mode the person set while the call went on: from %s to %s', async (from, to, asks) => {
    const { registry, live, started, a, dispatcher } = await setup()
    registry.register({
      ...{ name: 'slow', title: '生成', description: '', effect: 'run', source: 'builtin', does: [] },
      input: z.object({}),
      async run(_args, ctx) {
        live.modeSet('agent:owner', { is: to })
        await ctx.spend({ kind: 'generate', nodes: [a] })
        return { text: 'started' }
      },
    })
    const caller = { actor: 'agent:a' as Actor, turn: 't1', signal: new AbortController().signal, progress: () => undefined }
    await dispatcher.call('slow', {}, caller, {
      audience: 'builtin',
      tier: 'run',
      mode: from,
      allowance: { cap: usd(0.1), used: () => [] },
    })
    expect([session.questions!.pending().length, started.length]).toEqual([asks, 1 - asks])
  })

  it('tells an agent that does not look what the person answered with its next call, once', async () => {
    const { call, answer } = await codexAsking()
    await call('burn')
    await answer(true)
    expect(await call('look')).toBe('The person said yes to q1 (烧掉): make that same call again now, it will go through once.')
    expect(await call('look')).toBe('p1 p2')
  })

  it.each([
    [true, 'unanswered', '已允许'],
    [false, 'declined', '不允许'],
  ])('has the activity of a call that waited say what the person answered (%s)', async (yes, outcome, reason) => {
    const { call, answer } = await codexAsking()
    await call('burn')
    const waiting = session.activity!.list(1).entries[0]!
    expect(waiting).toMatchObject({ outcome: 'unanswered', reason: '等待决定' })
    keepAnswers(session.questions!, session.activity!)
    await answer(yes)
    expect(session.activity!.list(1).entries[0]).toMatchObject({ id: waiting.id, outcome, reason })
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

  it.each<[AgentMode, string]>([
    ['auto', 'asks'],
    ['bypass', 'does it'],
  ])('in %s, once the agent read words from outside, a change of a setting %s', async (mode, then) => {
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
    await call('wheel', {}, { mode })
    await call('page', {}, { mode })
    expect(waited).toEqual([])
    expect(await call('wheel', {}, { mode })).toEqual({ text: 'set' })
    expect(waited.flatMap((q) => q.lines.map((line) => line.facts))).toEqual(then === 'asks' ? [['Agent 读过外部内容：docs.example']] : [])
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
      { agent: 'Agent', node: a, lines: [{ title: '删除图片', objects: [{ id: a, name: '灯塔' }], irreversible: true }] },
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
      expect(waited).toMatchObject([{ agent: 'Agent', lines: [{ title: '下载', facts: ['Pixel'] }] }])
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
