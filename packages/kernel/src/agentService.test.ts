import type { AgentModels, AgentSecrets } from '@picreation/agent'
import { fauxAgentModels, fauxAssistantMessage, fauxToolCall, type FauxResponseStep } from '@picreation/agent/testing'
import type { Kind } from '@picreation/plugin-api'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { Activity, callUnderWay } from './activity'
import { AgentLearning } from './agentLearning'
import { AgentService } from './agentService'
import { Ask } from './ask'
import { fakeAgentModels } from './fakeAgent'
import { computeCatalog } from './fixtures/computeCatalog'
import { questionsIn, replying } from './fixtures/decided'
import { OWNER } from './auth'
import { KeptRuns } from './keptRuns'
import { Ledger, type LedgerEntry } from './ledger'
import { NodeTypes } from './nodeTypes'
import { askerOf } from './questions'
import { Grants } from './permissions'
import { Project } from './project'
import { privateProjectFolder } from './projectFiles'
import { bindCalls } from './routes'
import { agentRoutes } from './routes/agent'
import { Session, type SessionBackends } from './session'
import type { Receipt } from './shared/agent'
import type { CutDesk, DeskAction } from './shared/cutDesk'
import { filmEdit, filmId, readFilm } from './shared/film'
import { followCut, storedCut } from './shared/followCut'
import { defaultRecipe, IMAGE, NOTHING_OFFERED } from './shared/image'
import { emptyCut, type Cut } from './shared/timeline'
import type { Principal } from './shared/auth'
import type { Contribution } from './shared/api'
import type { AgentMode } from './shared/agentMode'
import type { AskReply, PendingAsk } from './shared/ask'
import { agentCalls } from './shared/calls/agent'
import type { AgentQuestion } from './shared/question'
import { reserveDownload } from './tools/compute'
import { Dispatcher } from './tools/dispatcher'
import { registerFilmTools } from './tools/film'
import { learn } from './tools/learn'
import { readSkill } from './tools/readSkill'
import { ToolRegistry } from './tools/registry'
import { registerRunTools } from './tools/run'
import { LOCAL_LANE } from './runs'
import { undoAsking, undoTask } from './undo'

const unused = () => {
  throw new Error('not used by these tests')
}
/** A local backend that makes each picture at once and charges nothing for it. */
const backends: SessionBackends = {
  runner: () => ({
    generate: async (job, hooks) => {
      const file = join(dir, 'made.png')
      await writeFile(file, Uint8Array.of(0x89, 0x50, 0x4e, 0x47))
      const { width, height } = job.recipe
      await hooks.made(0, { outputs: [{ kind: 'image', file, mime: 'image/png', width, height }], seed: 0 })
    },
    edit: unused,
    passes: unused,
  }),
  check: unused,
  listed: () => undefined,
  unpriced: () => undefined,
  priceable: async () => undefined,
  blocked: () => null,
  keepPlace: () => undefined,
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
  embed: async () => undefined,
  pipeline: unused,
}
const PROMPT = '在画布上加两张便签，一张灯塔一张海，然后排好'
const holder = (id: string): Principal => ({ id, name: id, kind: 'person', scopes: ['view', 'edit', 'run'], createdAt: 0, expiresAt: null })

/** A reply that says whether the model was sent `text`, as a steer reaches it. */
const replySeeing =
  (text: string): FauxResponseStep =>
  (context) =>
    fauxAssistantMessage(JSON.stringify(context.messages).includes(text) ? `看到了：${text}` : '好')

let dir: string
let sessions: Session[] = []
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-agent-'))
})
afterEach(async () => {
  await Promise.all(sessions.map((s) => s.close()))
  sessions = []
  await rm(dir, { recursive: true, force: true })
})

/** A project opened in the folder `at`. */
async function openSession(at: string, grants: Grants): Promise<Session> {
  let ids = 0
  await mkdir(at, { recursive: true })
  const opened = new Session(
    await Project.open(at, 'p', '0.1.0'),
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
    () => `node-${++ids}`,
    await KeptRuns.open(join(at, 'runs.json'), (e) => expect.fail(String(e))),
    grants,
    new NodeTypes([]),
    await Ledger.open(join(at, 'agent', 'ledger.jsonl'), (e) => expect.fail(e)),
    false,
    await Activity.open(join(at, 'agent', 'activity.jsonl'), { cut: (text) => text, warn: (e) => expect.fail(e) }),
    undefined,
    undefined,
    await questionsIn(at),
  )
  sessions.push(opened)
  return opened
}

/** A response that calls the tools named, with their arguments. */
const calls = (...tools: [string, Parameters<typeof fauxToolCall>[1]][]): FauxResponseStep =>
  fauxAssistantMessage(
    tools.map(([name, args]) => fauxToolCall(name, args)),
    { stopReason: 'toolUse' },
  )

/**
 * A service over a project with fixture tools: `canvas_view` reads, `add_note` adds a note under the caller's turn,
 * `rename` renames a node in it, `remove` deletes one in it once the person agrees, `generate` starts a run of a picture for it,
 * `pay` puts 2 CNY for a run of the turn in the ledger, `ask_page` asks the turn's page as the spend gate does, without
 * the turn's signal, and `hold` waits for `release`, taking no signal as the spend gate's weighing does, then pays as
 * `pay` does. `reply` answers each question as it is asked; `use` opens another project in the first one's place.
 */
async function setup(
  o: {
    models?: AgentModels
    make?: (secrets: AgentSecrets) => AgentModels
    reply?: (ask: PendingAsk) => AskReply
    error?: (message: string) => void
    warn?: (message: string) => void
    mode?: AgentMode
    present?: (client: string, account: string) => boolean
    holdRun?: boolean
  } = {},
) {
  const grants = new Grants()
  const opened = await openSession(dir, grants)
  let current = opened
  const asked: PendingAsk[] = []
  const asks: Ask = new Ask({
    present: () => true,
    emit: (list) => {
      for (const ask of list.filter((a) => !asked.some((b) => b.id === a.id))) {
        asked.push(ask)
        const { reply } = o
        if (reply) queueMicrotask(() => asks.answer(ask.id, reply(ask), ask.client ?? 'tab'))
      }
    },
  })
  const registry = new ToolRegistry()
  const none = z.object({})
  registry.register({
    name: 'canvas_view',
    title: '看画布',
    description: 'What the person sees.',
    effect: 'read',
    input: none,
    source: 'builtin',
    does: [],
    run: async () => ({ text: 'Nothing is selected.' }),
  })
  registry.register({
    name: 'add_note',
    title: '添加便签',
    description: 'Adds a note.',
    effect: 'edit',
    input: z.object({ name: z.string() }),
    source: 'builtin',
    does: [],
    async run({ name }, ctx) {
      const outcome = ctx.session.bus.execute({
        command: 'node.create',
        args: { type: 'note', position: { x: 0, y: 0 }, params: { name } },
        actor: ctx.actor,
        ...(ctx.turn === undefined ? {} : { turn: ctx.turn }),
        ...(ctx.turnLabel === undefined ? {} : { turnLabel: ctx.turnLabel }),
      })
      if (!outcome.ok) throw new Error(outcome.message)
      return { text: 'added' }
    },
  })
  registry.register({
    name: 'rename',
    title: '改名',
    description: 'Renames a node.',
    effect: 'edit',
    input: z.object({ id: z.string(), name: z.string() }),
    source: 'builtin',
    does: [],
    async run({ id, name }, ctx) {
      const outcome = ctx.session.bus.execute({
        command: 'node.setParams',
        args: { id, params: { name } },
        actor: ctx.actor,
        ...(ctx.turn === undefined ? {} : { turn: ctx.turn }),
      })
      if (!outcome.ok) throw new Error(outcome.message)
      return { text: 'renamed' }
    },
  })
  registry.register({
    name: 'remove',
    title: '删除',
    description: 'Deletes a node.',
    effect: 'destructive',
    input: z.object({ id: z.string() }),
    source: 'builtin',
    does: [],
    async run({ id }, ctx) {
      const outcome = ctx.session.bus.execute({
        command: 'node.delete',
        args: { ids: [id] },
        actor: ctx.actor,
        grant: ctx.grant('node.delete'),
        ...(ctx.turn === undefined ? {} : { turn: ctx.turn }),
      })
      if (!outcome.ok) throw new Error(outcome.message)
      return { text: 'removed' }
    },
  })
  registry.register({
    name: 'generate',
    title: '生成',
    description: 'Starts a run.',
    effect: 'run',
    input: z.object({ id: z.string() }),
    source: 'builtin',
    does: [],
    async run({ id }, ctx) {
      const call = callUnderWay.getStore()!.id
      ctx.session.generate([id], { actor: ctx.actor, call, ...(ctx.turn === undefined ? {} : { turn: ctx.turn }) })
      return { text: 'started' }
    },
  })
  registry.register({
    name: 'ask_page',
    title: '询问',
    description: 'Asks the person.',
    effect: 'read',
    input: none,
    source: 'builtin',
    does: [],
    async run(_args, ctx) {
      const answer = await asks.ask({ title: '要继续吗', accept: '继续', origin: { kind: 'agent', label: 'Agent' }, client: ctx.client })
      return { text: answer.action }
    },
  })
  let release = () => {}
  const held = new Promise<void>((resolve) => (release = resolve))
  registry.register({
    name: 'hold',
    title: '等待',
    description: 'Waits.',
    effect: 'read',
    input: none,
    source: 'builtin',
    does: [],
    async run(_args, ctx) {
      await held
      await ctx.session.ledger.add({
        at: 0,
        actor: ctx.actor,
        turn: ctx.turn,
        kind: o.holdRun ? 'run' : 'llm',
        title: o.holdRun ? '生成' : '对话',
        cost: [{ amount: 2, currency: o.holdRun ? 'CNY' : 'USD' }],
        estimated: false,
      })
      return { text: 'paid' }
    },
  })
  const dispatcher = new Dispatcher({
    missing: async () => null,
    turnCap: () => ({ amount: 1, currency: 'USD' }),
    registry,
    session: () => current,
    grants,
    spend: { run: unused, quote: unused },
    error: (message) => expect.fail(message),
    newId: unused,
  })
  let turns = 0
  // Each account's vault, kept here.
  const vaults = new Map<string, Record<string, Record<string, string>>>()
  const vaultOf = (account: string): AgentSecrets => ({
    get: async (namespace) => vaults.get(account)?.[namespace] ?? {},
    set: async (namespace, entries) => void vaults.set(account, { ...vaults.get(account), [namespace]: entries }),
  })
  const agent = new AgentService({
    dataDir: dir,
    open: () => current,
    ...(o.present && { present: o.present }),
    secrets: (account) => vaultOf(account),
    models: (_providers, secrets) => o.make?.(secrets) ?? o.models ?? fauxAgentModels([]),
    registry,
    dispatcher,
    asks,
    preferences: () => ({ provider: null, model: null, effort: 'medium', turnCap: { amount: 1, currency: 'USD' } }),
    mode: () => ({ is: o.mode ?? 'auto' }),
    systemPrompt: 'You keep notes on a canvas.',
    emit: () => undefined,
    tell: () => undefined,
    newId: () => `turn-${++turns}`,
    warn: o.warn ?? ((message) => expect.fail(message)),
    error: o.error ?? ((message) => expect.fail(message)),
  })
  opened.questions!.listen(({ answered }) => answered && agent.answered(opened, answered))
  /** The receipt of `turn`, once it ended, as `account`, whose turn it was, is shown it. */
  const receipt = async (turn: string, account = OWNER): Promise<Receipt> => {
    const find = async () => (await agent.state(account)).receipts.find((r) => r.turn === turn)
    await expect.poll(find).toBeDefined()
    return (await find())!
  }
  const use = (next: Session) => {
    current = next
  }
  return { agent, session: opened, asks, asked, receipt, release, use, grants, registry }
}

async function filmAgent(models: AgentModels, mode: AgentMode = 'auto') {
  const service = await setup({ models, mode })
  const catalog = computeCatalog()
  let ids = 0
  registerFilmTools(service.registry, {
    views: { active: () => undefined, of: () => undefined },
    newId: () => `story-${++ids}`,
    now: Date.now,
    catalog: () => catalog,
    newRecipe: (prompt) => defaultRecipe({ model: 'cloud', tier: 'high', width: 320, height: 180, count: 1 }, catalog, prompt),
    keptSource: async () => undefined,
    routes: {
      checkFilm: unused,
      cancelFilm: unused,
      exportFilm: unused,
      finishFilm: unused,
      composeFilm: unused,
      transcribeFilmSound: unused,
      filmHasSound: unused,
      studioMediaInfo: unused,
    },
    render: { missing: unused, preview: unused, export: unused },
  })
  return service
}

const api = (agent: AgentService) => bindCalls(agentCalls, agentRoutes(agent, {} as Parameters<typeof agentRoutes>[1], unused, unused))

describe('private project learning', () => {
  const preference = '水面只留一条铜色反光'
  const skill = { kind: 'skill', name: '逆光', description: '核对剪影时', text: '逐镜检查轮廓是否与暗部粘连。' }
  const saved = calls(['learn', { item: { kind: 'memory', text: preference } }], ['learn', { item: skill }])

  it('reports an interruption without sending a prompt when the project closes while opening the notebook', async () => {
    const models = fauxAgentModels([])
    const sent = vi.spyOn(models, 'stream')
    const error = vi.fn()
    const { agent, session, receipt } = await setup({ models, error })
    const reading = Promise.withResolvers<void>()
    const start = AgentLearning.prototype.start
    const watch = vi.spyOn(AgentLearning.prototype, 'start').mockImplementationOnce(function (this: AgentLearning, ...args) {
      const pending = start.apply(this, args)
      reading.resolve()
      return pending
    })
    try {
      const { turn } = await agent.prompt(PROMPT, { client: 'tab' })
      await reading.promise
      await session.close(true)
      expect(await receipt(turn)).toMatchObject({ outcome: 'aborted', wrote: false })
      expect(sent).not.toHaveBeenCalled()
      expect(error).not.toHaveBeenCalled()
    } finally {
      watch.mockRestore()
    }
  })

  it('saves a direct preference without a model call or disclosing it while learning is off', async () => {
    const { agent, session, receipt } = await setup({ models: fauxAgentModels([replySeeing(preference), replySeeing(preference)]) })
    const id = session.documentId
    const { turn, remembered } = await agent.prompt(`记住，${preference}`, {}, undefined, true)
    expect(remembered).toBe(true)
    const state = await agent.learning(id, {})
    expect(state).toMatchObject({ enabled: false, entries: [{ text: preference, source: 'user', scope: 'personal', via: 'chat' }] })
    expect(await agent.talk(id, {})).toMatchObject([{ turn, parts: [{ is: 'asked' }, { is: 'said' }], ended: { outcome: 'done' } }])
    expect(JSON.stringify(await agent.talk(id, { principal: holder('another') }))).not.toContain(preference)
    expect((await receipt((await agent.prompt('现在画什么？')).turn)).reply).not.toContain(preference)
    await agent.learn(id, state.revision, { op: 'enable', enabled: true }, {})
    expect((await receipt((await agent.prompt('我的偏好呢？')).turn)).reply).toContain(preference)
  })

  it('withdraws a deleted personal preference from an earlier project, including its conversation recap', async () => {
    const { agent, session, receipt, use, grants } = await setup({
      models: fauxAgentModels([replySeeing(preference), replySeeing(preference)]),
    })
    const id = session.documentId
    await agent.learn(id, 0, { op: 'enable', enabled: true }, {})
    await agent.prompt(`记住：${preference}`)
    expect((await receipt((await agent.prompt('说说风格')).turn)).reply).toContain(preference)
    const other = await openSession(join(dir, 'other'), grants)
    use(other)
    const shared = await agent.learning(other.documentId, {})
    await agent.learn(other.documentId, shared.revision, { op: 'forget', id: shared.entries[0]!.id }, {})
    use(session)
    expect((await receipt((await agent.prompt('再说一次')).turn)).reply).not.toContain(preference)
  })

  it('does not let a model turn its own guess into a preference', async () => {
    const models = fauxAgentModels([calls(['learn', { item: { kind: 'memory', text: preference } }]), fauxAssistantMessage('好')])
    const { agent, registry, receipt, session } = await setup({ models })
    registry.register(learn)
    await agent.learn(session.documentId, 0, { op: 'enable', enabled: true }, {})
    await receipt((await agent.prompt('看一下画面')).turn)
    expect((await agent.learning(session.documentId, {})).entries).toEqual([])
  })

  it('offers learning only when enabled and reads the saved method on demand in a fresh conversation', async () => {
    const requests: string[] = []
    const record =
      (next: FauxResponseStep): FauxResponseStep =>
      (...args) => {
        requests.push(JSON.stringify(args[0].messages))
        return typeof next === 'function' ? next(...args) : next
      }
    const models = fauxAgentModels([
      record(fauxAssistantMessage('不保存')),
      record(saved),
      fauxAssistantMessage('已记住'),
      record(calls(['read_skill', { name: 'private:逆光' }])),
      record(fauxAssistantMessage(skill.text)),
      record(fauxAssistantMessage('好')),
    ])
    const { agent, registry, receipt, session } = await setup({ models })
    registry.register(learn)
    registry.register(readSkill({ pages: async () => [], file: unused }))
    const run = async (text: string) => receipt((await agent.prompt(text)).turn)
    await run('先看画布')
    expect(requests[0]).not.toContain('"name":"learn"')
    const id = session.documentId
    await agent.learn(id, 0, { op: 'enable', enabled: true }, {})
    await run('记住我对水面的偏好，保存已验证的检查办法')
    expect(requests[1]).toContain('"name":"learn"')
    const state = await agent.learning(id, {})
    expect(state.entries).toEqual(
      expect.arrayContaining([expect.objectContaining({ text: preference, source: 'agent' }), expect.objectContaining(skill)]),
    )
    await agent.reset()
    const result = await run('该怎么核对剪影？')
    expect(requests[2]).toContain(preference)
    expect(requests[2]).toContain('private:逆光')
    expect(requests[2]).not.toContain(skill.text)
    expect(requests[3]).toContain(skill.text)
    expect(result.reply).toBe(skill.text)
    expect(JSON.stringify(session.activityFor(OWNER, { limit: 50 }))).not.toMatch(/铜色反光|轮廓是否|private:逆光/)
    expect(JSON.stringify(await agent.state(OWNER, { principal: holder('another') }))).not.toContain(skill.text)
    await agent.learn(id, state.revision, { op: 'enable', enabled: false }, {})
    await run('再看看')
    expect(requests[4]).not.toMatch(/铜色反光|轮廓是否|private:逆光|"name":"learn"/)
  })

  it('handles separate devices that use the same account and page name without crossing private histories', async () => {
    const models = fauxAgentModels([replySeeing(preference), replySeeing(preference)])
    const { agent, session, receipt } = await setup({ models })
    const device = (id: string) => ({
      client: 'tab',
      principal: { ...holder('owner'), device: { id, name: '电脑', kind: 'desktop' as const } },
    })
    const id = session.documentId
    const first = device('A')
    const second = device('B')
    await agent.learn(id, 0, { op: 'enable', enabled: true }, first)
    await agent.learn(id, 1, { op: 'save', item: { kind: 'memory', text: preference } }, first)
    await receipt((await agent.prompt('回顾偏好', first)).turn)
    expect((await agent.state(OWNER, first)).receipts[0]?.reply).toContain(preference)
    expect(JSON.stringify(await agent.state(OWNER, second))).not.toContain(preference)
    expect((await agent.learning(id, second)).entries).toEqual([])
    expect((await receipt((await agent.prompt('刚才说了什么', second)).turn)).reply).not.toContain(preference)
  })

  it('continues an approved learning plan on the device that proposed it, even with identical page names', async () => {
    const args = { item: { kind: 'memory', text: preference } }
    const models = fauxAgentModels([
      fauxAssistantMessage('你好'),
      calls(['propose_plan', { summary: '保存偏好', lines: [{ tool: 'learn', args }] }]),
      fauxAssistantMessage('等你决定'),
      calls(['learn', args]),
      fauxAssistantMessage('已保存'),
    ])
    const { agent, registry, receipt, session } = await setup({ models, mode: 'review' })
    registry.register(learn)
    registry.unregister('generate')
    registerRunTools(registry, { spend: { estimate: unused } })
    const device = (id: string) => ({
      client: 'tab',
      principal: { ...holder('owner'), device: { id, name: '电脑', kind: 'desktop' as const } },
    })
    for (const id of ['A', 'B']) {
      await agent.learn(session.documentId, 0, { op: 'enable', enabled: true }, device(id))
      await receipt((await agent.prompt(id === 'A' ? '你好' : '记住偏好', device(id))).turn)
    }
    const [{ id, lines }] = session.questions!.pending() as [AgentQuestion]
    await session.questions!.answer(id, replying(lines, true), { account: OWNER, admin: true })
    await receipt('turn-3')
    expect((await agent.learning(session.documentId, device('A'))).entries).toEqual([])
    expect((await agent.learning(session.documentId, device('B'))).entries).toMatchObject([args.item])
  })

  it('retires superseded preferences when the agent revises its own entry', async () => {
    const models = fauxAgentModels([
      calls(['learn', { item: { kind: 'memory', text: preference } }]),
      fauxAssistantMessage('好'),
      () => fauxAssistantMessage(fauxToolCall('learn', { id, item: { kind: 'memory', text: '现在改用银色' } }), { stopReason: 'toolUse' }),
      fauxAssistantMessage('已更新'),
      ({ messages }) => {
        const seen = JSON.stringify(messages)
        return fauxAssistantMessage(seen.includes('银色') && !seen.includes(preference) ? '银色' : '不确定')
      },
    ])
    const { agent, registry, session, receipt } = await setup({ models })
    registry.register(learn)
    await agent.learn(session.documentId, 0, { op: 'enable', enabled: true }, {})
    const ask = async (text: string) => receipt((await agent.prompt(text)).turn)
    await ask('记一下水面风格')
    const id: string = (await agent.learning(session.documentId, {})).entries[0]!.id
    await ask('更新记忆，把水面风格换成银色')
    expect((await ask('现在偏好什么？')).reply).toBe('银色')
  })

  it('refuses a guessed revision even when the model knows the id of its earlier note', async () => {
    const models = fauxAgentModels([
      calls(['learn', { item: { kind: 'memory', text: preference } }]),
      fauxAssistantMessage('已保存'),
      () => fauxAssistantMessage(fauxToolCall('learn', { id, item: { kind: 'memory', text: '改为紫色' } }), { stopReason: 'toolUse' }),
      fauxAssistantMessage('好'),
    ])
    const { agent, registry, session, receipt } = await setup({ models })
    registry.register(learn)
    await agent.learn(session.documentId, 0, { op: 'enable', enabled: true }, {})
    await receipt((await agent.prompt('记一下水面的风格')).turn)
    const id = (await agent.learning(session.documentId, {})).entries[0]!.id
    await receipt((await agent.prompt('这张海报用了哪些颜色？')).turn)
    expect((await agent.learning(session.documentId, {})).entries).toMatchObject([{ id, text: preference }])
  })

  it('can propose learning in review mode without writing it or copying the entry into activity', async () => {
    const plan = { summary: preference, lines: [{ tool: 'learn', args: { item: { kind: 'memory', text: preference } }, why: preference }] }
    const models = fauxAgentModels([calls(['propose_plan', plan]), fauxAssistantMessage('[waiting] 等待审阅')])
    const { agent, registry, receipt, session } = await setup({ models, mode: 'review' })
    registry.register(learn)
    registry.unregister('generate')
    registerRunTools(registry, { spend: { estimate: unused } })
    await agent.learn(session.documentId, 0, { op: 'enable', enabled: true }, {})
    await receipt((await agent.prompt('规划要保存的偏好')).turn)
    expect(session.questions!.pending()[0]?.lines[0]?.title).toBe('保存记忆或技能')
    expect(JSON.stringify(session.questions!.pending())).not.toContain(preference)
    expect((await agent.learning(session.documentId, {})).entries).toEqual([])
    expect(JSON.stringify(session.activityFor(OWNER, { limit: 50 }))).not.toContain(preference)
  })

  it('keeps a preference out of shared plan prose even when the plan has no learning step', async () => {
    const plan = { summary: preference, lines: [{ tool: 'remove', args: { id: 'node-1' }, why: preference }] }
    const models = fauxAgentModels([calls(['propose_plan', plan]), fauxAssistantMessage('等你决定')])
    const { agent, registry, receipt, session } = await setup({ models, mode: 'review' })
    registry.unregister('generate')
    registerRunTools(registry, { spend: { estimate: unused } })
    const id = session.documentId
    await agent.learn(id, 0, { op: 'enable', enabled: true }, {})
    await agent.learn(id, 1, { op: 'save', item: { kind: 'memory', text: preference } }, {})
    await receipt((await agent.prompt('按偏好清理便签')).turn)
    const pending = session.questions!.pending()
    expect(pending[0]?.lines[0]?.title).toBe('删除')
    expect(JSON.stringify(pending)).not.toContain(preference)
  })

  it('withdraws pending approvals on the other page when the owner clears the private context', async () => {
    const models = fauxAgentModels([calls(['remove', { id: 'node-1' }]), fauxAssistantMessage('等你决定')])
    const { agent, receipt, session } = await setup({ models })
    const id = session.documentId
    const { revision } = await agent.learn(id, 0, { op: 'enable', enabled: true }, {})
    await receipt((await agent.prompt(PROMPT, { client: 'work' })).turn)
    expect(session.questions!.pending()).toHaveLength(1)
    await agent.learn(id, revision, { op: 'enable', enabled: false }, { client: 'settings' })
    expect(session.questions!.pending()).toEqual([])
  })

  it('keeps ordinary conversation available without leaking stale notes when the sealed notebook becomes unreadable', async () => {
    const { agent, session, receipt } = await setup({ models: fauxAgentModels([replySeeing(preference), replySeeing(preference)]) })
    const id = session.documentId
    await agent.learn(id, 0, { op: 'enable', enabled: true }, {})
    await agent.learn(id, 1, { op: 'save', item: { kind: 'memory', text: preference } }, {})
    expect((await receipt((await agent.prompt('说说风格')).turn)).reply).toContain(preference)
    const folder = join(await privateProjectFolder(dir, dir), 'agent-learning')
    await writeFile(join(folder, (await readdir(folder))[0]!), 'broken')
    const result = await receipt((await agent.prompt('看看画面')).turn)
    expect(result.outcome).toBe('done')
    expect(result.warning).toContain('本轮未使用记忆与技能')
    expect(result.reply).not.toContain(preference)
    await expect(agent.learning(id, {})).rejects.toMatchObject({ code: 'unavailable' })
  })

  it('does not silently change private context under a running task on another page', async () => {
    const { agent, session, release, receipt } = await setup({
      models: fauxAgentModels([calls(['hold', {}]), fauxAssistantMessage('好了')]),
      holdRun: true,
    })
    const id = session.documentId
    const state = await agent.learn(id, 0, { op: 'enable', enabled: true }, {})
    const { turn } = await agent.prompt('看看画面', { client: 'work' })
    const disable = () => agent.learn(id, state.revision, { op: 'enable', enabled: false }, { client: 'settings' })
    await expect(disable()).rejects.toMatchObject({ code: 'conflict' })
    release()
    expect((await receipt(turn)).outcome).toBe('done')
    await expect(disable()).resolves.toMatchObject({ enabled: false })
  })

  it('forgets an old preference on every page of its owner without discarding another holder’s conversation', async () => {
    const models = fauxAgentModels([
      replySeeing(preference),
      replySeeing(preference),
      replySeeing(preference),
      replySeeing('另一页之前的消息'),
    ])
    const { agent, session, receipt } = await setup({ models })
    const id = session.documentId
    const owner = { client: 'settings', principal: holder('a') }
    const first = { ...owner, client: 'work' }
    const other = { client: 'other', principal: holder('b') }
    const enabled = await agent.learn(id, 0, { op: 'enable', enabled: true }, owner)
    const state = await agent.learn(id, enabled.revision, { op: 'save', item: { kind: 'memory', text: preference } }, owner)
    const ask = async (caller: typeof owner, text: string) => {
      const { turn } = await agent.prompt(text, caller)
      await receipt(turn)
      return (await agent.state(OWNER, caller)).receipts.find((r) => r.turn === turn)!.reply
    }
    expect(await ask(first, '说一下风格')).toContain(preference)
    expect(await ask(other, '另一页之前的消息')).not.toContain(preference)
    await agent.learn(id, state.revision, { op: 'forget', id: state.entries[0]!.id }, owner)
    expect(await ask(first, '再说一次')).not.toContain(preference)
    expect(await ask(other, '还记得吗？')).toContain('另一页之前的消息')
  })
})

describe('agentTranslate', () => {
  const request = { id: 'a'.repeat(32), provider: 'faux', model: 'faux-opus', texts: ['雨夜的书店', '招牌写着“书店”'] }
  const caller = { client: 'tab', principal: { ...holder('ann-token'), account: 'ann' } }

  it('sends only the prompts, and answers the English of each in their order', async () => {
    const english = ['a bookshop on a rainy night', 'a sign that reads “书店”']
    let sent = ''
    const models = fauxAgentModels([
      ({ messages }) => {
        sent = JSON.stringify(messages.filter((m) => m.role === 'user'))
        return fauxAssistantMessage(JSON.stringify(english))
      },
    ])
    const { agent } = await setup({ models })
    expect(await api(agent).dispatch('agentTranslate', [request], caller)).toEqual(english)
    expect(sent).toContain('雨夜的书店')
    expect(sent).not.toMatch(/<canvas>/)
  })

  it.each([
    ['one too few', ['a bookshop']],
    ['Chinese still', ['a bookshop', '书店']],
    ['an empty one', ['a bookshop', ' ']],
  ])('refuses a reply of %s', async (_, reply) => {
    const { agent } = await setup({ models: fauxAgentModels([fauxAssistantMessage(JSON.stringify(reply))]) })
    await expect(api(agent).dispatch('agentTranslate', [request], caller)).rejects.toThrow('没有返回有效的译文')
  })
})

describe('agentLayout', () => {
  const request = { id: 'a'.repeat(32), provider: 'faux', model: 'faux-opus', width: 1024, height: 768, prompt: '做一张灯塔海报' }
  const region = { label: 'text', caption: '白色手写标题', text: '海岸\n灯塔', bbox: [0.15, 0.1, 0.9, 0.3] }
  const draft = { prompt: '明亮的灯塔海报', regions: [region] }
  const caller = { client: 'tab', principal: { ...holder('ann-token'), account: 'ann' } }

  it('keeps scripted creation calls out of one-off layout drafts', async () => {
    const { agent, receipt } = await setup({ models: fakeAgentModels() })
    const script = join(dir, 'replay.json')
    await writeFile(script, JSON.stringify([['add_note', { name: '灯塔' }]]))
    vi.stubEnv('PICREATION_AGENT_REPLAY', script)
    try {
      expect(await api(agent).calls.agentLayout(request)).toMatchObject({ prompt: '灯塔海报' })
      expect((await receipt((await agent.prompt(PROMPT)).turn)).counts.created).toBe(1)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('sends neither the conversation, the canvas nor tools, and keeps the draft out of the next turn', async () => {
    const sent: Parameters<AgentModels['stream']>[1]['messages'] = []
    const models = fauxAgentModels([
      fauxAssistantMessage('之前的回复'),
      ({ messages }) => {
        sent.push(...messages)
        return fauxAssistantMessage('```json\n' + JSON.stringify(draft) + '\n```')
      },
      replySeeing(request.prompt),
    ])
    const { agent, receipt } = await setup({ models })
    await receipt((await agent.prompt(PROMPT, caller)).turn, 'ann')
    expect(await api(agent).dispatch('agentLayout', [request], caller)).toEqual(draft)
    expect(sent).toMatchObject([{ role: 'system' }, { role: 'user', content: expect.stringContaining(request.prompt) }])
    expect(sent.some((m) => m.role === 'system' && m.toolsAdded?.length)).toBe(false)
    expect(JSON.stringify(sent)).not.toMatch(/<canvas>|之前的回复/)
    expect((await agent.state('ann')).receipts).toHaveLength(1)
    expect((await receipt((await agent.prompt('继续', caller)).turn, 'ann')).reply).toBe('好')
  })

  it('sends only the named project image, as a small WebP without its file id, and returns source-relative boxes', async () => {
    const sent: Parameters<AgentModels['stream']>[1]['messages'] = []
    const models = fauxAgentModels([
      ({ messages }) => {
        sent.push(...messages)
        return fauxAssistantMessage(JSON.stringify(draft))
      },
    ])
    const { agent, session } = await setup({ models })
    const asset = await session.project.putAsset(
      await sharp({ create: { width: 2048, height: 1024, channels: 3, background: '#806040' } })
        .png()
        .toBuffer(),
    )
    expect(await api(agent).calls.agentLayout({ ...request, prompt: '', asset })).toEqual(draft)
    const parts = sent.flatMap((m) => (m.role === 'user' && Array.isArray(m.content) ? m.content : []))
    expect(parts).toMatchObject([{ type: 'text' }, { type: 'image', mimeType: 'image/webp' }])
    const image = parts.find((part) => part.type === 'image')!
    expect(await sharp(Buffer.from(image.data, 'base64')).metadata()).toMatchObject({ format: 'webp', width: 1024, height: 512 })
    expect(JSON.stringify(sent)).not.toContain(asset)
  })

  it.each(['metered', 'plan'] as const)('records a %s call for the right account even when a tool call is refused', async (billing) => {
    const models = fauxAgentModels([calls(['add_note', { name: '不要写入' }]), fauxAssistantMessage(JSON.stringify(draft))], {
      billing,
      cost: 0.05,
    })
    const { agent, session } = await setup({ models })
    const entries: LedgerEntry[] = []
    session.ledger.listen((entry) => entries.push(entry))
    await expect(api(agent).dispatch('agentLayout', [request], caller)).rejects.toThrow('有效的布局')
    expect(entries).toMatchObject([
      { kind: 'llm', actor: 'agent:ann', account: 'ann', billing, cost: [{ amount: billing === 'plan' ? 0 : 0.05, currency: 'USD' }] },
    ])
    expect(session.bus.document.nodes).toEqual({})
  })

  it('applies the model turn cap to the draft without starting another request', async () => {
    const { agent, session } = await setup({ models: fauxAgentModels([fauxAssistantMessage(JSON.stringify(draft))], { cost: 1.2 }) })
    await expect(api(agent).calls.agentLayout(request)).rejects.toThrow('花费上限')
    expect(session.ledger.spentBy(OWNER)).toEqual([{ amount: 1.2, currency: 'USD' }])
  })

  it.each([
    ['not JSON', '私密的模型回复'],
    ['empty layout', JSON.stringify({ ...draft, regions: [] })],
    ['hidden layout', JSON.stringify({ ...draft, regions: [{ ...region, hidden: true }] })],
    ['missing lettering', JSON.stringify({ ...draft, regions: [{ ...region, text: ' ' }] })],
    ['inverted box', JSON.stringify({ ...draft, regions: [{ ...region, bbox: [0.3, 0, 0.1, 1] }] })],
  ])('rejects %s without exposing the response', async (_, response) => {
    const { agent } = await setup({ models: fauxAgentModels([fauxAssistantMessage(response)]) })
    await expect(api(agent).calls.agentLayout(request)).rejects.toMatchObject({
      code: 'refused',
      message: expect.stringMatching(/^小派没有返回有效的布局.*重试/),
      detail: undefined,
    })
  })

  it('refuses a viewer, invalid input and a missing image before asking the provider', async () => {
    const models = fauxAgentModels([])
    const sent = vi.spyOn(models, 'stream')
    const { agent } = await setup({ models })
    const { calls, dispatch } = api(agent)
    const viewer: Principal = { ...holder('viewer'), scopes: ['view'] }
    await expect(dispatch('agentLayout', [request], { principal: viewer })).rejects.toMatchObject({ code: 'forbidden' })
    await expect(calls.agentLayout({ ...request, prompt: ' ' })).rejects.toMatchObject({ code: 'invalid' })
    await expect(calls.agentLayout({ ...request, asset: '../other.png' })).rejects.toMatchObject({ code: 'invalid' })
    await expect(calls.agentLayout({ ...request, asset: '0'.repeat(64) + '.png' })).rejects.toThrow('重新选择')
    expect(sent).not.toHaveBeenCalled()
  })

  it('never redirects a request to another provider, a different latest model or a text-only model', async () => {
    const models = fauxAgentModels([])
    const sent = vi.spyOn(models, 'stream')
    const model = await models.resolve('faux')
    const { agent } = await setup({ models })
    const { agentLayout } = api(agent).calls
    await expect(agentLayout({ ...request, provider: 'other' })).rejects.toMatchObject({ code: 'conflict' })
    await expect(agentLayout({ ...request, model: 'other' })).rejects.toMatchObject({ code: 'conflict' })
    models.resolve = async () => ({ ...model, id: 'new-latest' })
    await expect(agentLayout(request)).rejects.toMatchObject({ code: 'conflict' })
    models.resolve = async () => ({ ...model, input: ['text'] })
    await expect(agentLayout({ ...request, asset: '0'.repeat(64) + '.png' })).rejects.toThrow('不支持看图')
    expect(sent).not.toHaveBeenCalled()
  })

  it('sends nothing if the page cancels while the model is being resolved', async () => {
    const models = fauxAgentModels([])
    const sent = vi.spyOn(models, 'stream')
    const model = await models.resolve('faux')
    const started = Promise.withResolvers<void>()
    const resolving = Promise.withResolvers<typeof model>()
    models.resolve = () => {
      started.resolve()
      return resolving.promise
    }
    const { agent } = await setup({ models })
    const { agentLayout, agentLayoutAbort } = api(agent).calls
    const pending = agentLayout(request)
    await started.promise
    await agentLayoutAbort(request.id)
    resolving.resolve(model)
    await expect(pending).rejects.toThrow('已取消')
    expect(sent).not.toHaveBeenCalled()
  })

  it.each(['abort', 'disable account', 'close project'])('cancels an in-flight draft on %s, not another page’s request', async (how) => {
    const started = Promise.withResolvers<AbortSignal>()
    const models = fauxAgentModels([
      (_, options) => {
        const signal = options!.signal!
        started.resolve(signal)
        return new Promise((resolve) => signal.addEventListener('abort', () => resolve(fauxAssistantMessage('取消'))))
      },
    ])
    const { agent, session } = await setup({ models })
    const { dispatch } = api(agent)
    const running = dispatch('agentLayout', [request], caller)
    const signal = await started.promise
    await expect(dispatch('agentLayout', [request], caller)).rejects.toMatchObject({ code: 'conflict' })
    await dispatch('agentLayoutAbort', [request.id], { ...caller, client: 'other' })
    await dispatch('agentLayoutAbort', [request.id], { ...caller, principal: { ...caller.principal, id: 'other' } })
    await dispatch('agentLayoutAbort', ['b'.repeat(32)], caller)
    agent.abort(caller)
    agent.stopAccount('someone-else')
    expect(signal.aborted).toBe(false)
    const cancelled = expect(running).rejects.toThrow('已取消')
    if (how === 'abort') await dispatch('agentLayoutAbort', [request.id], caller)
    else if (how === 'disable account') agent.stopAccount('ann')
    else await session.close()
    await cancelled
    expect(signal.aborted).toBe(true)
  })
})

async function filmTurn(steps: FauxResponseStep[], review = true) {
  const models = fauxAgentModels(steps)
  const stream = vi.spyOn(models, 'stream')
  const { agent, session, registry, receipt, release } = await setup({ models, holdRun: true })
  const { dispatch } = api(agent)
  const page = { client: 'cut-page', principal: holder('editor') }
  const { documentId, bus } = session
  const episodeId = 'episode-1'
  const current = () => {
    const episode = readFilm(bus.document.nodes).film.episodes[0]!
    return followCut(bus.document, episode, episode.cuts[0]!, NOTHING_OFFERED)
  }
  const save = (cut: Cut, baseRev = bus.rev, turn?: string) => {
    const { id, ...params } = storedCut(cut)
    const result = bus.execute({
      command: 'film.save',
      args: { put: [{ id: filmId('cut', episodeId, id), params: { ...params, created: 1 } }], remove: [] },
      baseRev,
      actor: turn ? 'agent:builtin' : 'user',
      ...(turn && { turn }),
    })
    if (!result.ok) throw new Error(result.message)
    return result.rev
  }
  save({
    ...emptyCut('cut-1'),
    captions: ['甲', '乙', '丙'].map((text, i) => ({ id: `private-${i}`, text, start: i * 24, frames: 12 })),
  })
  let inserted = 0
  const word = z.string().optional()
  registry.register({
    name: 'edit_lines',
    title: '字幕',
    description: 'Edit subtitle cues.',
    effect: 'edit',
    input: z.object({ first: word, second: word, third: word, insert: word, together: word }),
    source: 'builtin',
    does: [],
    async run({ first, second, third, insert, together }, ctx) {
      if (!ctx.cutEdit) throw new Error('No cut editor')
      const before = current()
      const rev = bus.rev
      const captions = before.captions.map((cue, i) => ({ ...cue, text: [first, second, third][i] ?? cue.text }))
      if (insert) captions.push({ id: `private-insert-${++inserted}`, text: insert, start: 96, frames: 12 })
      ctx.progress('准备改动', { rev, episodeId, cutId: before.id, frame: 0 })
      const written = await ctx.cutEdit({
        before,
        after: { ...before, captions },
        episodeId,
        cutId: before.id,
        title: '调整字幕',
        reason: '对齐 /private/name.mov',
        rev,
        ...(together === 'linked'
          ? { coupled: '两条字幕要同时采用' }
          : together && { atomic: '连同剧本一起修改', approved: together === 'confirmed' }),
        current,
        commit: (cut) => save(cut, rev, ctx.turn),
        restore: save,
      })
      ctx.progress('准备好的全部字幕', { rev: written, episodeId, cutId: before.id, frame: 0, clip: captions[0]!.id })
      return { text: JSON.stringify({ rev: written, proposed: captions.map((cue) => cue.id) }) }
    },
  })
  const prompt = review ? ['改字幕', null, true] : ['改字幕']
  const { turn } = (await dispatch('agentPrompt', prompt, page)) as { turn: string }
  const live = async () => (await agent.state(OWNER)).running.find((r) => r.turn === turn)
  const desk = () => agent.cutDesk(documentId, turn, page)
  const pending = async () => {
    await expect.poll(live).toMatchObject({ desk: { pending: true } })
    return desk()
  }
  const choose = (d: CutDesk, groups: string[], instruction?: string, index = 0): DeskAction => {
    const visit = d.visits[index]!
    return {
      documentId,
      turn,
      visit: visit.id,
      version: d.version,
      rev: bus.rev,
      action: visit.state === 'pending' ? 'accept' : 'restore',
      groups,
      ...(instruction && { instruction }),
    }
  }
  const decide = (action: DeskAction) => dispatch('agentCutDecide', [action], page)
  const words = () => current().captions.map(({ text }) => text)
  return {
    agent,
    page,
    turn,
    bus,
    session,
    documentId,
    release,
    desk,
    live,
    pending,
    choose,
    decide,
    dispatch,
    current,
    words,
    save,
    stream,
    receipt,
  }
}

describe('the calling page’s cut decisions', () => {
  const revise = { first: '新甲', second: '新乙' }
  const group = (desk: CutDesk, item: number) => desk.visits[0]!.groups.find((g) => g.marks.some((m) => m.item === `private-${item}`))!.id

  it('does not start a review after the page left while its login was being checked', async () => {
    let connected = true
    const { agent } = await setup({ present: () => connected })
    const prompt = agent.prompt('调整字幕', { client: 'tab' }, undefined, true)
    connected = false
    agent.disconnected('tab')
    await expect(prompt).rejects.toThrow('已断开')
    expect((await agent.state(OWNER)).running).toEqual([])
  })

  it('keeps proposals private and reports only the accepted subset, even with a queued instruction', async () => {
    const t = await filmTurn([calls(['edit_lines', revise]), replySeeing('继续下一段')])
    const desk = await t.pending()
    expect(t.words()).toEqual(['甲', '乙', '丙'])
    expect(JSON.stringify(await t.live())).not.toContain('private')
    const selected = group(desk, 1)
    const action = { ...t.choose(desk, [selected], '继续下一段'), decision: '留住第一句的迟疑' }
    const preview = [t.documentId, t.turn, action.visit, action.version]
    for (const other of [
      { ...t.page, client: 'other' },
      { ...t.page, principal: holder('other') },
    ]) {
      await expect(t.dispatch('agentCutDesk', [t.documentId, t.turn], other)).rejects.toThrow('这个页面')
      await expect(t.dispatch('agentCutPreview', preview, other)).rejects.toThrow('这个页面')
      await expect(t.dispatch('agentCutDecide', [action], other)).rejects.toThrow('这个页面')
    }
    await expect(t.dispatch('agentCutDesk', ['another-document', t.turn], t.page)).rejects.toThrow('项目')
    await expect(t.dispatch('agentPrompt', ['改成实时', t.turn, false], t.page)).rejects.toThrow('开始新一轮')
    await expect(t.decide({ ...action, groups: ['unknown'] })).rejects.toThrow('变更')
    await expect(t.dispatch('agentCutDecide', [{ ...action, after: t.current() }], t.page)).rejects.toThrow()
    expect(await t.dispatch('agentCutPreview', preview, t.page)).toMatchObject({
      before: { captions: [{ text: '甲' }, { text: '乙' }, { text: '丙' }] },
      after: { captions: [{ text: '新甲' }, { text: '新乙' }, { text: '丙' }] },
    })
    expect(await t.decide(action)).toEqual({ rev: t.bus.rev, applied: [selected] })
    expect(await t.receipt(t.turn)).toMatchObject({ outcome: 'done', reply: '看到了：继续下一段', wrote: true })
    expect(t.words()).toEqual(['甲', '新乙', '丙'])
    const sent = JSON.stringify(t.stream.mock.calls.at(-1)![1].messages)
    expect(sent).toContain('Do not reapply')
    expect(sent).not.toContain('private')
    expect(sent).not.toContain(action.decision)
    const target = { documentId: t.documentId, episodeId: 'episode-1', cutId: 'cut-1' }
    expect(await t.dispatch('agentReviewHistory', [target], t.page)).toMatchObject({
      records: [{ decision: action.decision, visit: { applied: [selected] } }],
    })
    expect(await t.dispatch('agentReviewHistory', [target], { ...t.page, principal: holder('other') })).toEqual({ notes: [], records: [] })
    expect((await t.receipt(t.turn)).step).toMatchObject({ frame: 24, clip: 'private-1', reason: '调整字幕' })
    expect(JSON.stringify(await t.receipt(t.turn))).not.toContain('/private/name.mov')
    await expect(t.dispatch('agentCutPreview', preview, t.page)).rejects.toThrow('变更')
    await expect(t.decide(action)).rejects.toThrow()
    expect(t.desk().visits[0]!.applied).toEqual([selected])
  })

  it('restores one live change without stopping the turn, blocks re-edits and keeps later independent edits', async () => {
    const t = await filmTurn(
      [
        calls(['edit_lines', revise], ['hold', {}]),
        calls(['edit_lines', { first: '强行重做' }], ['edit_lines', { third: '新丙' }]),
        replySeeing('余下照常'),
      ],
      false,
    )
    await expect.poll(t.live).toMatchObject({ status: '等待' })
    const desk = t.desk()
    expect(t.words()).toEqual(['新甲', '新乙', '丙'])
    t.save({ ...t.current(), name: '手改的片名' })
    await t.decide(t.choose(desk, [group(desk, 0)], '余下照常'))
    expect(t.words()).toEqual(['甲', '新乙', '丙'])
    t.release()
    const ended = await t.receipt(t.turn)
    expect(ended).toMatchObject({ outcome: 'done', reply: '看到了：余下照常' })
    expect(t.words()).toEqual(['甲', '新乙', '新丙'])
    expect(t.desk().visits).toHaveLength(2)
    const rest = t.choose(t.desk(), [group(desk, 1)])
    await expect(t.decide({ ...rest, instruction: '不要重启' })).rejects.toThrow('已结束')
    await expect(t.decide({ ...rest, groups: [group(desk, 0)] })).rejects.toThrow('变更')
    await t.decide(rest)
    expect(t.words()).toEqual(['甲', '乙', '新丙'])
    expect(t.current().name).toBe('手改的片名')
    expect((await t.receipt(t.turn)).desk?.version).toBeGreaterThan(ended.desk!.version)
    expect(t.stream).toHaveBeenCalledTimes(3)
    await t.agent.reset(t.page)
    expect(() => t.desk()).toThrow('这个页面')
    expect((await t.receipt(t.turn)).desk).toBeUndefined()
  })

  it('withdraws cut decisions only while the entire turn is undone, without rewriting its receipt', async () => {
    const t = await filmTurn([calls(['edit_lines', revise], ['add_note', { name: '灯塔' }]), fauxAssistantMessage('完成')], false)
    const before = await t.receipt(t.turn)
    const desk = t.desk()
    const me = { actor: 'user' as const }
    expect(undoTask(t.session, me, { task: t.turn, cards: ['node-1'] })).toMatchObject({ ok: true })
    expect((await t.receipt(t.turn)).undone).toBeUndefined()
    expect(undoTask(t.session, me, { task: t.turn })).toMatchObject({ ok: true })
    expect(await t.receipt(t.turn)).toMatchObject({ undone: true, wrote: true, step: before.step, counts: before.counts })
    await expect(t.decide(t.choose(desk, [group(desk, 0)]))).rejects.toThrow('这一轮已撤销')
    expect(t.bus.undo(me)).toMatchObject({ ok: true, result: { restored: true } })
    expect((await t.receipt(t.turn)).undone).toBeUndefined()
    expect(t.words()).toEqual(['新甲', '新乙', '丙'])
    expect(t.bus.redo(me)).toMatchObject({ ok: true })
    t.save({ ...t.current(), name: '手改的片名' })
    expect((await t.receipt(t.turn)).undone).toBe(true)
  })

  it('withdraws a pending edit when the person limits the rest of the turn to inspection', async () => {
    const t = await filmTurn([calls(['edit_lines', revise]), replySeeing('只检查')])
    const desk = await t.pending()
    const accept = t.choose(desk, [group(desk, 1)])
    await t.agent.prompt('只检查，不再改动', t.page, t.turn)
    await expect(t.decide(accept)).rejects.toMatchObject({ code: 'conflict' })
    expect(await t.receipt(t.turn)).toMatchObject({ outcome: 'done', wrote: false, reply: '看到了：只检查' })
    expect(t.words()).toEqual(['甲', '乙', '丙'])
  })

  it('rejects stale acceptance but lets the page skip, without retrying the same insertion under a fresh id', async () => {
    const insert = calls(['edit_lines', { insert: '片尾' }])
    const t = await filmTurn([insert, calls(['edit_lines', { insert: '片尾' }]), fauxAssistantMessage('完成')])
    const desk = await t.pending()
    const action = t.choose(
      desk,
      desk.visits[0]!.groups.map((g) => g.id),
    )
    t.save({ ...t.current(), name: '手改的片名' })
    await expect(t.decide(action)).rejects.toThrow('项目已变更')
    await expect(t.decide({ ...action, rev: t.bus.rev })).rejects.toThrow('过期')
    expect(await t.decide(t.choose(desk, []))).toEqual({ rev: t.bus.rev, applied: [] })
    const ended = await t.receipt(t.turn)
    expect(ended).toMatchObject({ outcome: 'error', wrote: false, message: expect.stringContaining('字幕') })
    expect(ended.step).toBeUndefined()
    expect(t.desk().visits.map((v) => v.state)).toEqual(['skipped'])
    expect(t.words()).toEqual(['甲', '乙', '丙'])
  })

  it('restores all linked timeline changes together without losing a later independent change', async () => {
    const t = await filmTurn([calls(['edit_lines', { ...revise, together: 'linked' }]), fauxAssistantMessage('完成')])
    const desk = await t.pending()
    const linked = group(desk, 0)
    expect(group(desk, 1)).toBe(linked)
    await t.decide(t.choose(desk, [linked]))
    await t.receipt(t.turn)
    expect(t.words()).toEqual(['新甲', '新乙', '丙'])
    t.save({ ...t.current(), name: '手改的片名' })
    await t.decide(t.choose(t.desk(), [linked]))
    expect(t.words()).toEqual(['甲', '乙', '丙'])
    expect(t.current().name).toBe('手改的片名')
  })

  it('requires one decision for a mixed edit and never offers to undo just its timeline', async () => {
    const t = await filmTurn([
      calls(['edit_lines', { ...revise, together: 'review' }]),
      calls(['edit_lines', { third: '新丙', together: 'confirmed' }]),
      fauxAssistantMessage('完成'),
    ])
    const desk = await t.pending()
    await expect(t.decide(t.choose(desk, [group(desk, 0)]))).rejects.toThrow('整组')
    expect(t.words()).toEqual(['甲', '乙', '丙'])
    await t.decide(
      t.choose(
        desk,
        desk.visits[0]!.groups.map((g) => g.id),
      ),
    )
    expect((await t.receipt(t.turn)).outcome).toBe('done')
    expect(t.words()).toEqual(['新甲', '新乙', '新丙'])
    await expect(t.decide(t.choose(t.desk(), [group(desk, 0)]))).rejects.toThrow('不能单独还原')
  })

  it.each(['abort', 'disconnect', 'reset'])('drops a pending proposal on %s and refuses late approval', async (stop) => {
    const t = await filmTurn([calls(['edit_lines', revise]), fauxAssistantMessage('不应发送')])
    const desk = await t.pending()
    const action = t.choose(desk, [group(desk, 0)])
    t.agent.disconnected('some-other-page')
    expect((await t.live())?.desk?.pending).toBe(true)
    if (stop === 'abort') t.agent.abort(t.page)
    else if (stop === 'disconnect') t.agent.disconnected(t.page.client)
    else await t.agent.reset(t.page)
    const ended = await t.receipt(t.turn)
    expect(ended).toMatchObject({ outcome: 'aborted', wrote: false })
    expect(ended.step).toBeUndefined()
    const [record] = await Promise.allSettled([t.dispatch('agentCutDesk', [t.documentId, t.turn], t.page)])
    const forgotten = { status: 'rejected', reason: { message: expect.stringContaining('这个页面') } }
    const skipped = { status: 'fulfilled', value: { visits: [{ state: 'skipped' }] } }
    expect(record).toMatchObject(stop === 'reset' ? forgotten : skipped)
    await expect(t.decide(action)).rejects.toThrow()
    expect(t.words()).toEqual(['甲', '乙', '丙'])
    expect(t.stream).toHaveBeenCalledTimes(1)
  })
})

describe('AgentService', () => {
  /** A card with a picture of its own in the project of `session`, and what a question that points at it carries. */
  async function pictured(session: Session, background: string) {
    const asset = await session.project.putAsset(
      await sharp({ create: { width: 1600, height: 900, channels: 3, background } })
        .png()
        .toBuffer(),
    )
    const params = { name: '灯塔', recipe: null, results: [{ asset, width: 1600, height: 900 }], current: 0, size: 260 }
    const made = session.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } }, undefined)
    if (!made.ok) throw new Error(made.message)
    return { id: (made.result as { id: string }).id, asset }
  }
  /** Keeps the last message of each request, and answers as `then` has it. */
  const keeping =
    (
      requests: Parameters<Extract<FauxResponseStep, (...args: never[]) => unknown>>[0]['messages'][],
      then: FauxResponseStep,
    ): FauxResponseStep =>
    (...args) => {
      requests.push([...args[0].messages])
      return typeof then === 'function' ? then(...args) : then
    }
  const picturesIn = (message: unknown) => JSON.stringify(message).match(/"type":"image"/g)?.length ?? 0

  it('sends the pictures a question points at small with the person’s own words, and keeps its chips with what was said', async () => {
    const requests: Parameters<typeof keeping>[0] = []
    const { agent, session, receipt, release } = await setup({
      models: fauxAgentModels([keeping(requests, calls(['hold', {}])), keeping(requests, fauxAssistantMessage('第二张更稳'))]),
      holdRun: true,
    })
    const [first, second] = [await pictured(session, '#204060'), await pictured(session, '#a08040')]
    const page = { client: 'tab' }
    const chips = ['已选 2 张']
    // The second card is said to show the first one's picture, which it does not have.
    const cards = [first, { ...second, asset: first.asset }]
    const { turn } = await agent.prompt('哪张更好', page, undefined, undefined, { page: 'canvas', cards, chips })
    await expect.poll(() => requests.length).toBe(1)
    const pointed = { page: 'canvas' as const, cards: [second], chips: ['已选 1 张'] }
    await agent.prompt('看这张', page, turn, undefined, pointed)
    release()
    expect((await receipt(turn)).reply).toBe('第二张更稳')
    const asked = requests[0]!.at(-1)!
    expect(asked.content.at(-1)).toEqual({ type: 'text', text: '哪张更好' })
    expect(picturesIn(asked)).toBe(1)
    expect(JSON.stringify(asked)).toMatch(/Not attached, as the picture shown then is no longer to be had: p\d+\./)
    const sent = (asked.content as { type: string; data?: string }[]).find(({ type }) => type === 'image')
    expect(await sharp(Buffer.from(sent?.data ?? '', 'base64')).metadata()).toMatchObject({ width: 1024, height: 576 })
    const steer = requests[1]!.at(-1)!
    expect(steer.content.at(-1)).toEqual({ type: 'text', text: '看这张' })
    expect(JSON.stringify(steer)).toContain('Selected: p')
    expect(picturesIn(steer)).toBe(1)
    const said = (await agent.talk(session.documentId, page)).at(-1)!.parts.filter(({ is }) => is === 'asked')
    expect(said).toEqual([
      { is: 'asked', text: '哪张更好', with: chips },
      { is: 'asked', text: '看这张', with: pointed.chips },
    ])
  })

  it('refuses a question whose picture cannot be read before a turn begins', async () => {
    const models = fauxAgentModels([])
    const { agent, session } = await setup({ models })
    const asset = await session.project.putAsset(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1]))
    const params = { name: '坏图', recipe: null, results: [{ asset, width: 8, height: 8 }], current: 0, size: 260 }
    session.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } }, undefined)
    const [id = ''] = Object.keys(session.bus.document.nodes)
    await expect(agent.prompt('这张怎么样', {}, undefined, undefined, { cards: [{ id, asset }] })).rejects.toThrow('无法读取，问题未发送')
    expect((await agent.state(OWNER)).running).toEqual([])
  })

  it('goes on after an interruption with the passage the question was about', async () => {
    const requests: Parameters<typeof keeping>[0] = []
    const { agent, session, receipt } = await setup({
      models: fauxAgentModels([fauxAssistantMessage('[partial] 还差一句'), keeping(requests, fauxAssistantMessage('完成'))]),
    })
    const page = { client: 'tab' }
    const passage = { episodeId: 'episode-1', start: 3, end: 12, text: '灯塔的光扫过海面。' }
    const { turn } = await agent.prompt('改写这一段', page, undefined, undefined, { page: 'script', passage })
    await receipt(turn)
    const [task] = await agent.recoveries(session.documentId, page)
    await receipt((await agent.resume(session.documentId, task!.id, page)).turn)
    expect(JSON.stringify(requests[0]!.at(-1))).toContain(passage.text)
  })

  it('resumes the same paid turn once and undoes both its edits around a manual edit without taking that one', async () => {
    const models = fauxAgentModels([
      calls(['add_note', { name: '灯塔' }], ['hold', {}], ['add_note', { name: '海' }]),
      replySeeing('再加一张'),
    ])
    const { agent, session, receipt, release } = await setup({ models, holdRun: true })
    const { dispatch } = api(agent)
    const page = { client: 'tab', principal: holder('editor') }
    const { turn } = await agent.prompt(PROMPT, page)
    const live = async () => (await agent.state(OWNER)).running[0]
    await expect.poll(live).toMatchObject({ status: '等待' })
    await dispatch('agentPause', [turn, true], page)
    release()
    await expect.poll(live).toMatchObject({ pause: 'paused' })
    await expect(dispatch('agentPause', [turn, false], { ...page, principal: holder('other') })).rejects.toThrow('这个页面')
    expect(Object.keys(session.bus.document.nodes)).toEqual(['node-1'])
    session.execute({ command: 'node.create', args: { type: 'note', position: { x: 0, y: 0 }, params: { name: '手写' } } }, undefined)
    await dispatch('agentPrompt', ['再加一张', turn], page)
    await dispatch('agentPause', [turn, false], page)
    const result = await receipt(turn)
    expect(result).toMatchObject({ outcome: 'done', reply: '看到了：再加一张', counts: { created: 2 } })
    expect(result.entries.filter((e) => e.kind === 'run')).toHaveLength(1)
    await expect(dispatch('agentPrompt', ['再加一张', turn], page)).rejects.toThrow('已结束')
    expect(undoTask(session, { actor: 'user' }, { task: turn })).toMatchObject({ ok: true })
    expect(Object.keys(session.bus.document.nodes)).toEqual(['node-2'])
  })

  it('takes over from a paused turn without calling the next tool or asking the model again', async () => {
    const models = fauxAgentModels([calls(['hold', {}], ['add_note', { name: '海' }]), fauxAssistantMessage('不应发送')])
    const stream = vi.spyOn(models, 'stream')
    const { agent, session, receipt, release } = await setup({ models, holdRun: true })
    const page = { client: 'tab' }
    const { turn } = await agent.prompt(PROMPT, page)
    const live = async () => (await agent.state(OWNER)).running[0]
    await expect.poll(live).toMatchObject({ status: '等待' })
    agent.pause(turn, true, page)
    release()
    await expect.poll(live).toMatchObject({ pause: 'paused' })
    await api(agent).dispatch('agentAbort', [turn], page)
    expect((await receipt(turn)).outcome).toBe('aborted')
    expect(session.bus.document.nodes).toEqual({})
    expect(stream).toHaveBeenCalledTimes(1)
  })

  it('drops a paused page’s pending edit on disconnect and refuses a late resume', async () => {
    const page = { client: 'tab' }
    const response: FauxResponseStep = () => {
      agent.pause('turn-1', true, page)
      return fauxAssistantMessage(fauxToolCall('add_note', { name: '渡轮' }), { stopReason: 'toolUse' })
    }
    const models = fauxAgentModels([response, fauxAssistantMessage('不应发送')])
    const { agent, session, receipt } = await setup({ models })
    const { turn } = await agent.prompt(PROMPT, page)
    await expect.poll(async () => (await agent.state(OWNER)).running[0]).toMatchObject({ pause: 'paused' })
    agent.disconnected('another-tab')
    expect((await agent.state(OWNER)).running[0]?.pause).toBe('paused')
    agent.disconnected(page.client)
    expect(() => agent.pause(turn, false, page)).toThrow('这个页面')
    expect((await receipt(turn)).outcome).toBe('aborted')
    expect(session.bus.document.nodes).toEqual({})
  })

  it('keeps the card and reason selected by a tool instead of its generic last write', async () => {
    const { agent, registry, receipt } = await setup({ models: fauxAgentModels([calls(['prepare', {}]), fauxAssistantMessage('好')]) })
    registry.register({
      name: 'prepare',
      title: '准备素材',
      description: 'Prepare two cards.',
      effect: 'edit',
      input: z.object({}),
      source: 'builtin',
      does: [],
      async run(_args, ctx) {
        for (const name of ['远景', '近景']) {
          const result = ctx.session.bus.execute({
            command: 'node.create',
            args: { type: 'note', position: { x: 0, y: 0 }, params: { name } },
            actor: ctx.actor,
            turn: ctx.turn!,
          })
          if (!result.ok) throw new Error(result.message)
        }
        ctx.cardProgress?.('核对远景', 'node-1', '对照光线')
        return { text: 'ready' }
      },
    })
    const { turn } = await agent.prompt('准备远近两张卡片')
    expect((await receipt(turn)).step).toMatchObject({ node: 'node-1', label: '核对远景', reason: '对照光线', rev: 2 })
  })

  it('keeps a precise timeline visit on the receipt without sending the tool caller to the page', async () => {
    const { agent, receipt, registry } = await setup({ models: fauxAgentModels([calls(['visit', {}]), fauxAssistantMessage('好')]) })
    const target = { episodeId: 'episode', cutId: 'trailer', frame: 121, clip: 'ferry', rev: 3 }
    const page = { client: 'tab', principal: holder('editor'), remote: true as const }
    registry.register({
      name: 'visit',
      title: '定位镜头',
      description: 'Locate a clip.',
      effect: 'read',
      input: z.object({}),
      source: 'builtin',
      does: [],
      async run(_args, ctx) {
        if (ctx.callContext?.remote && ctx.callContext.principal?.id === page.principal.id) ctx.progress('剪辑 · 渡轮', target)
        return { text: 'located' }
      },
    })
    const { turn } = await agent.prompt(PROMPT, page)
    const ended = await receipt(turn)
    expect(ended.step).toMatchObject({ ...target, label: '剪辑 · 渡轮' })
    expect(ended).not.toHaveProperty('caller')
  })

  it('does not authorize a second submission on recovery, even under a changed request, and still lets remaining local work finish', async () => {
    const models = fauxAgentModels([
      calls(['order', { take: 'first' }]),
      fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'offline' }),
      calls(['order', { take: 'again' }], ['add_note', { name: '检查已交付的文件' }]),
      fauxAssistantMessage('已处理'),
    ])
    const { agent, session, registry, receipt } = await setup({ models })
    const orders: string[] = []
    registry.register({
      name: 'order',
      title: '提交配音',
      description: 'Submit one voice recording.',
      input: z.object({ take: z.string() }),
      source: 'builtin',
      does: [],
      effect: 'run',
      async run({ take }) {
        orders.push(take)
        return { text: 'ok' }
      },
    })
    const by = { client: 'author', principal: holder('operator') }
    const { turn } = await agent.prompt('做完配音再检查', by)
    await receipt(turn)
    const [work] = await agent.recoveries(session.documentId, by)
    expect(work).toMatchObject({ blockedSpend: true, completed: ['提交配音'] })
    const continued = await agent.resume(session.documentId, work!.id, by)
    expect(await receipt(continued.turn)).toMatchObject({ outcome: 'partial', counts: { created: 1 } })
    expect(orders).toEqual(['first'])
  })

  it('only the original principal may review or discard an interrupted task and a stale decision never starts it', async () => {
    const models = fauxAgentModels([fauxAssistantMessage('[partial] 还差一个镜头')])
    const { agent, session, receipt } = await setup({ models })
    const by = { client: 'tab', principal: holder('editor') }
    const other = { client: 'tab', principal: holder('guest') }
    const { turn } = await agent.prompt('补齐雨夜车站', by)
    await receipt(turn)
    const doc = session.documentId
    const [task] = await agent.recoveries(doc, by)
    expect(await agent.recoveries(doc, other)).toEqual([])
    expect(await agent.recoveries(doc, { principal: { ...by.principal, account: 'other' } })).toEqual([])
    await expect(agent.discard(doc, task!.id, other)).rejects.toMatchObject({ code: 'conflict' })
    await expect(agent.resume('closed', task!.id, by)).rejects.toMatchObject({ code: 'conflict' })
    session.execute({ command: 'node.create', args: { type: 'note', position: { x: 0, y: 0 }, params: { name: '新安排' } } }, undefined)
    await expect(agent.resume(doc, task!.id, by)).rejects.toMatchObject({ code: 'conflict' })
    const [updated] = await agent.recoveries(doc, by)
    expect(updated).toMatchObject({ changed: true })
    await agent.discard(doc, updated!.id, by)
    expect(await agent.recoveries(doc, by)).toEqual([])
    expect((await agent.state(OWNER)).running).toEqual([])
  })

  it.each([
    ['没有读到剧本。请把三行剧本（含原样字幕）贴过来。', 'waiting', '没有读到剧本。请把三行剧本（含原样字幕）贴过来。'],
    ['[waiting] 哪一版是定稿？', 'waiting', '哪一版是定稿？'],
    ['[partial] 已整理素材，还没配音。', 'partial', '已整理素材，还没配音。'],
    ['[unverified] 结尾仍然遮住了塔灯。', 'unverified', '结尾仍然遮住了塔灯。'],
    ['已导出成片。', 'unverified', '已导出成片。'],
    ['画布里目前没有图片。', 'done', '画布里目前没有图片。'],
  ])('reports the task state rather than the end of the response: %s', async (text, outcome, reply) => {
    const { agent, receipt } = await setup({ models: fauxAgentModels([calls(['canvas_view', {}]), fauxAssistantMessage(text)]) })
    const { turn } = await agent.prompt(outcome === 'done' ? '画布里有什么？' : '根据现有剧本制作短片')
    expect(await receipt(turn)).toMatchObject({ outcome, reply, wrote: false })
  })

  it('keeps successful work but does not let a final read or a success claim hide a failed edit', async () => {
    const { agent, receipt } = await setup({
      models: fauxAgentModels([
        calls(['add_note', { name: '海' }], ['rename', { id: 'missing' }], ['canvas_view', {}]),
        fauxAssistantMessage('完成'),
      ]),
    })
    const { turn } = await agent.prompt(PROMPT)
    expect(await receipt(turn)).toMatchObject({
      outcome: 'partial',
      wrote: true,
      counts: { created: 1 },
      message: expect.stringContaining('改名'),
    })
  })
  it('stops an alternating search with the actual compute blocker before it spends the turn budget', async () => {
    const discovery = ['prepare_compute', 'find_models', 'read_app', 'find_action']
    const models = fauxAgentModels(
      [...Array.from({ length: 16 }, (_, i) => calls([discovery[i % discovery.length]!, {}])), fauxAssistantMessage('已找到。')],
      { cost: 0.01 },
    )
    const { agent, receipt, registry, session } = await setup({ models })
    for (const name of discovery)
      registry.register({
        ...registry.get('canvas_view')!,
        name,
        run: async () => ({
          text: 'Not available.',
          ...(name === 'prepare_compute' && { computeReport: { ready: false, reason: '远程模型未索引', next: '刷新模型库' } }),
        }),
      })
    const result = await receipt((await agent.prompt('请在 AutoDL 上画灯塔')).turn)
    expect(result).toMatchObject({ outcome: 'error', message: expect.stringMatching(/已停止查找.*远程模型未索引.*刷新模型库/) })
    expect(result.total[0]?.amount).toBeLessThan(0.16)
    expect(session.activity!.newest(1)[0]).toMatchObject({ outcome: 'failed', reason: result.message })
  })

  it('identifies the first wait and a changed request without showing either prompt to observers', async () => {
    const started = Promise.withResolvers<void>()
    const done = Promise.withResolvers<void>()
    const { agent, receipt } = await setup({
      models: fauxAgentModels([
        async () => {
          started.resolve()
          await done.promise
          return fauxAssistantMessage('收到')
        },
        fauxAssistantMessage('好'),
      ]),
    })
    const { turn } = await agent.prompt('用本机画一张插画，private-name')
    try {
      await started.promise
      const active = (await agent.state(OWNER)).running[0]!
      expect(active.status).toMatch(/正在想怎么做.*本机/s)
      expect(active.status).not.toContain('private')
      expect(active.waitingSince).toBeTypeOf('number')
      await agent.prompt('只检查算力，private-host')
      const next = (await agent.state(OWNER)).running[0]!
      expect(next.status).toMatch(/已收到补充.*只检查/s)
      expect(next.status).not.toContain('private')
    } finally {
      done.resolve()
    }
    await receipt(turn)
  })

  it('shows the active remote check, then the actionable finding, without exposing a tool query', async () => {
    const checking = Promise.withResolvers<void>()
    const checked = Promise.withResolvers<void>()
    const thinking = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const models = fauxAgentModels([
      calls(['prepare_compute', { capability: 'image', model: '/private/path/model' }]),
      async () => {
        thinking.resolve()
        await finish.promise
        return fauxAssistantMessage('未找到可用的模型。')
      },
    ])
    const { agent, registry, receipt } = await setup({ models })
    registry.register({
      ...registry.get('canvas_view')!,
      name: 'prepare_compute',
      title: '检查生成算力',
      input: z.object({ capability: z.string(), model: z.string() }),
      run: async () => {
        checking.resolve()
        await checked.promise
        return {
          text: 'Engine diagnostics from /private/path/model',
          computeReport: { ready: false, reason: '模型未索引', next: '检查模型库' },
          inspection: { location: '测试机' },
        }
      },
    })
    const { turn } = await agent.prompt(
      '请检查当前项目能否使用名叫 AutoDL-Pi 的远程算力画水彩画。没有连接就明确说明，不要把本机算力当成远程算力。只检查，不安装、不下载、不出图。',
    )
    try {
      await checking.promise
      const active = (await agent.state(OWNER)).running[0]!
      expect(active.status).toMatch(/检查生成算力.*图片.*远程/)
      expect(active.waitingSince).toBeUndefined()
      expect(active.status).not.toMatch(/本机|AutoDL-Pi|水彩画|\/private/)
      checked.resolve()
      await thinking.promise
      const done = (await agent.state(OWNER)).running[0]!
      expect(done.status).toMatch(/测试机.*模型未索引.*检查模型库/s)
      expect(done.status).not.toContain('/private')
      expect(done.inspections).toBe(1)
    } finally {
      checked.resolve()
      finish.resolve()
    }
    await receipt(turn)
  })

  it('keeps the last completed check visible between calls and starts a new search after an edit', async () => {
    const reached = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const look = () => calls(['find_models', {}])
    const models = fauxAgentModels([
      look(),
      look(),
      look(),
      async () => {
        reached.resolve()
        await resume.promise
        return fauxAssistantMessage(fauxToolCall('add_note', { name: '素材' }), { stopReason: 'toolUse' })
      },
      look(),
      fauxAssistantMessage('查完了'),
    ])
    const { agent, receipt, registry } = await setup({ models })
    registry.register({ ...registry.get('canvas_view')!, title: '找模型', name: 'find_models' })
    const { turn } = await agent.prompt('检查素材')
    await reached.promise
    try {
      expect((await agent.state(OWNER)).running).toMatchObject([{ turn, status: expect.stringContaining('找模型'), inspections: 3 }])
    } finally {
      resume.resolve()
    }
    expect(await receipt(turn)).toMatchObject({ outcome: 'done', reply: '查完了', counts: { created: 1 } })
  })

  it('lets the model explore distinct capabilities and revisit a changing catalogue without a fixed lookup budget', async () => {
    const search = (text: string) => calls(['find_models', { text }])
    const models = fauxAgentModels([
      ...Array.from({ length: 10 }, (_, index) => search(`model-${index}`)),
      ...Array.from({ length: 4 }, () => search('正在导入')),
      calls(['add_note', { name: '参考方案' }]),
      fauxAssistantMessage('找到合适的模型。'),
    ])
    const { agent, registry, receipt } = await setup({ models })
    let revision = 0
    registry.register({
      ...registry.get('canvas_view')!,
      name: 'find_models',
      input: z.object({ text: z.string() }),
      run: async ({ text }) => ({ text: text === '正在导入' ? `Found ${++revision} models` : 'Not found' }),
    })
    const result = await receipt((await agent.prompt('比较可用的创作方法，把合适的方案记下来。')).turn)
    expect(result).toMatchObject({ outcome: 'done', counts: { created: 1 } })
  })

  it('does not reinterpret an opening line as a heading based on words in the brief', async () => {
    const text = '「归航」\n\n她把最后一张票夹进书里。'
    const { agent, session, receipt } = await filmAgent(
      fauxAgentModels([calls(['write_script', { operations: [{ op: 'put', text }] }]), fauxAssistantMessage('已保留原话。')]),
    )
    await receipt((await agent.prompt('有人提议场景名叫「归航」，我决定只让它作为第一句对白。')).turn)
    expect(readFilm(session.bus.document.nodes).film.episodes[0]?.story).toMatchObject({ title: '', script: text })
  })

  it('reads a long catalogue to the last page without treating successive offsets as a search loop', async () => {
    const models = fauxAgentModels([
      ...Array.from({ length: 12 }, (_, offset) =>
        fauxAssistantMessage(fauxToolCall('find_action', { offset }), { stopReason: 'toolUse' }),
      ),
      fauxAssistantMessage('目录已读完'),
    ])
    const { agent, receipt, registry } = await setup({ models })
    registry.register({ ...registry.get('canvas_view')!, name: 'find_action', input: z.object({ offset: z.number() }) })
    expect(await receipt((await agent.prompt('检查整个操作目录')).turn)).toMatchObject({ outcome: 'done', reply: '目录已读完' })
  })

  it('keeps the film blocked despite a confident model reply and counts the last model charge', async () => {
    const models = fauxAgentModels([fauxAssistantMessage('已经全部导出，不用花钱。')], { cost: 0.08 })
    const { agent, receipt, session } = await setup({ models })
    const { turn } = await agent.prompt(
      '做 30 秒横屏短片《回信》，8 个镜头，中文字幕，不要音乐，导出 MP4。只用本机 GPU，总下载不超过 18GB。',
    )
    await receipt(turn)
    const state = await agent.state(OWNER)
    expect(state.creation).toMatchObject({
      turn,
      state: 'blocked',
      compute: 'local',
      title: expect.stringContaining('30 秒'),
      ready: 0,
      spent: [{ currency: 'USD', amount: 0.08 }],
    })
    expect(state.creation?.spent).toEqual(state.receipts[0]?.total)
    const end = session.activity!.newest(1)[0]!
    expect(end.brief).toMatchObject({
      downloadLimit: 18_000_000_000,
      goal: { format: 'mp4', orientation: 'landscape', captions: true, chineseCaptions: true, music: false, shots: 8, seconds: 30 },
    })
    expect(end.creation).not.toHaveProperty('spent')
    expect((await agent.state('another')).creation).toBeUndefined()
  })

  it.each([
    ['用我接入的远程 GPU，不要使用云端平台。', 'remote'],
    ['用远程服务器。先看看这台机器的显存。', 'remote'],
    ['AutoDL 还没接入，用这台电脑。如果需要下载或安装先告诉我。', 'local'],
    ['AutoDL 还没接入，用这台机器。', 'local'],
    ['之前用远程机器，现在改用这台机器。', 'local'],
    ['之前用远程机器，先看这台机器。别用远程机器。', 'local'],
    ['之前用远程机器，现在用这台机器。禁止使用远程机器。', 'local'],
    ['之前用远程机器，现在用这台机器。拒绝使用远程 GPU。', 'local'],
    ['不用云端平台。', 'owned'],
    ['只用远程机器，不要使用本机或云端平台。', 'remote'],
    ['检查本机算力，不要把远程算力当成本机算力。', 'local'],
    ['别将本机视为远程机器。检查我接入的远程 GPU。', 'remote'],
    ['不要把本机算力当成远程算力。', undefined],
    ['不要把本机当成远程机器，不用云端平台。', 'owned'],
    ['本机或远程机器都可以，别把本机当作远程机器。', 'owned'],
    ['本机和远程都可以。', 'owned'],
    ['别用本机或云端平台。', 'remote'],
    ['别用远程机器或云端平台，只用本机。', 'local'],
    ['别用远程机器或云端平台。', 'local'],
    ['之前允许本地或远程，现在只用本机。', 'local'],
    ['只用本机或我接入的远程 GPU，不买云端生成。', 'owned'],
  ])('keeps the destination of a commission across a continuation: %s', async (instruction, compute) => {
    const { agent, receipt } = await setup({ models: fauxAgentModels([fauxAssistantMessage('好'), fauxAssistantMessage('继续')]) })
    await receipt((await agent.prompt(`做一条动画短片。${instruction}`)).turn)
    await receipt((await agent.prompt('继续上次的创作，保留我的修改。')).turn)
    expect((await agent.state(OWNER)).creation?.compute).toBe(compute)
  })

  it.each(['下载不超过 3MB', ''])('applies a steer to an outstanding download and the next shot (initial limit: %s)', async (limit) => {
    const started = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const operations: Record<string, string>[] = [
      { op: 'add', number: '01', action: '归航' },
      { op: 'card', shot: '01', output: 'image' },
    ]
    const models = fauxAgentModels([calls(['download_model', {}]), calls(['edit_shots', { operations }]), replySeeing('超过剩余的 0 B')])
    const { agent, session, receipt, registry } = await filmAgent(models)
    registry.register({
      ...registry.get('canvas_view')!,
      name: 'download_model',
      title: '下载模型',
      effect: 'edit',
      async run(_, ctx) {
        reserveDownload(ctx, 1e6)
        const pending = { ...ctx }
        started.resolve()
        await resume.promise
        reserveDownload(pending, 1e6)
        return { text: '已下载' }
      },
    })
    const { turn } = await agent.prompt(`做 8 镜短片《归航》，允许用云端。${limit}`)
    await started.promise
    try {
      await agent.prompt('只用本机')
      const checkpoint = () => session.activity!.newest(Infinity).find((e) => e.tool === 'canvas_view')?.brief
      expect(checkpoint()?.downloadLimit).toBe(limit ? 2e6 : undefined)
      await agent.prompt('禁止下载')
      expect(checkpoint()).toMatchObject({ compute: 'local', downloadLimit: 0, goal: { shots: 8 } })
    } finally {
      resume.resolve()
    }
    expect((await receipt(turn)).reply).toContain('超过剩余的 0 B')
    const card = Object.values(session.bus.document.nodes).find((node) => node.type === IMAGE)
    expect(card?.params).toMatchObject({ recipe: { model: 'local' } })
    expect(session.activity!.newest(1)[0]?.brief).toMatchObject({ title: '《归航》', compute: 'local', downloadLimit: 0 })
  })

  it('enforces an inspection-only brief outside a film and leaves later preparation up to the model', async () => {
    const target = { machine: 'worker', model: 'brush', capability: 'image' }
    const wait = ['prepare_compute', { ...target, waitForHash: true }] as const
    const models = fauxAgentModels([
      calls(['prepare_compute', target], [...wait], ['add_note', { name: '不应出现' }]),
      fauxAssistantMessage('检查完毕'),
      calls(['prepare_compute', target], [...wait], ['add_note', { name: '草图' }]),
      fauxAssistantMessage('已添加'),
    ])
    const { agent, session, receipt, registry } = await setup({ models, mode: 'bypass' })
    const checks: unknown[] = []
    registry.register({
      ...registry.get('canvas_view')!,
      name: 'prepare_compute',
      input: z.object({ machine: z.string(), model: z.string(), capability: z.string(), waitForHash: z.boolean().optional() }),
      async run({ waitForHash }, { limits }) {
        checks.push({ compute: limits?.compute, downloadLimit: limits?.downloadLimit, waitForHash })
        return { text: '模型正在索引' }
      },
    })
    await receipt((await agent.prompt('我想用 AutoDL-Pi 画一幅水彩。先检查这台机器能否直接出图。只检查，不安装、不下载、不出图。')).turn)
    expect(session.bus.document.nodes).toEqual({})
    expect(checks).toEqual([
      { compute: 'remote', downloadLimit: 0, waitForHash: false },
      { compute: 'remote', downloadLimit: 0, waitForHash: false },
    ])
    const next = await agent.prompt('现在准备生成，检查是否就绪，添加便签。')
    expect((await receipt(next.turn)).counts.created).toBe(1)
    expect(checks.slice(2)).toMatchObject([{ waitForHash: undefined }, { waitForHash: true }])
  })

  it('keeps a document check read-only after approval until the person asks for a new edit', async () => {
    const read = calls(['read_docs', {}])
    const write = calls(['add_note', { name: '模型说明' }])
    const models = fauxAgentModels([
      read,
      fauxAssistantMessage('请确认'),
      read,
      write,
      fauxAssistantMessage('检查完毕'),
      write,
      fauxAssistantMessage('已添加'),
    ])
    const { agent, session, receipt, registry } = await setup({ models })
    registry.register({
      ...registry.get('canvas_view')!,
      name: 'read_docs',
      acts: () => [{ does: { title: '读取网页', undo: 'look', risks: ['send'] } }],
    })
    await receipt((await agent.prompt('只检查模型文档')).turn)
    const [question] = session.questions!.pending()
    await session.questions!.answer(question!.id, replying(question!.lines, true), { account: OWNER, admin: true })
    await receipt('turn-2')
    expect(session.bus.document.nodes).toEqual({})
    expect((await receipt((await agent.prompt('把模型说明添加到便签')).turn)).counts.created).toBe(1)
  })

  it.each(['只检查短片是否有黑帧', '只检查短片中镜头的连贯性', '只检查素材与成片的对比'])(
    'keeps delivery evidence in a film inspection: %s',
    async (text) => {
      const { agent, receipt } = await setup({ models: fauxAgentModels([fauxAssistantMessage('全部正常')]) })
      const end = await receipt((await agent.prompt(text)).turn)
      expect(end).toMatchObject({ reply: '全部正常', notes: [expect.stringContaining('时间线没有画面'), expect.any(String)] })
      expect((await agent.state(OWNER)).creation).toMatchObject({ state: 'blocked', checksOnly: true })
    },
  )

  it('keeps a running check read-only when the person changes only its compute constraints', async () => {
    const models = fauxAgentModels([calls(['ask_page', {}]), calls(['add_note', { name: '不应出现' }]), fauxAssistantMessage('好')])
    const { agent, session, receipt, asks } = await setup({ models })
    const { turn } = await agent.prompt('只检查短片能否导出，允许用云端。', { client: 'tab' })
    await expect.poll(() => asks.pending()).toHaveLength(1)
    await agent.prompt('只用本机算力，禁止下载。', { client: 'tab' })
    asks.answer(asks.pending()[0]!.id, { action: 'accept', values: {} }, 'tab')
    await receipt(turn)
    expect(session.bus.document.nodes).toEqual({})
    expect((await agent.state(OWNER)).creation).toMatchObject({ checksOnly: true, compute: 'local' })
  })

  it('checks and restores the episode created after approval rather than the previously open cut', async () => {
    const write = calls(['write_script', { newEpisode: '归航', operations: [{ op: 'put', text: '灯亮了。' }] }])
    const wrongCut = '这不是目标剧集或剪辑'
    const models = fauxAgentModels([write, fauxAssistantMessage('请确认'), write, calls(['read_film', {}]), replySeeing(wrongCut)])
    const { agent, session, receipt, grants, use } = await filmAgent(models, 'review')
    const { nodes } = session.bus.document
    const { film } = readFilm(nodes)
    const original = { ...film.episodes[0]!, cuts: [emptyCut('rough')] }
    const args = filmEdit(film, { ...film, episodes: [original] }, nodes, 1)
    const saved = session.execute({ command: 'film.save', args }, undefined)
    if (!saved.ok) throw new Error(saved.message)
    await receipt((await agent.prompt('新建 2 镜短片《归航》，只用本机。')).turn)
    expect(session.activity!.newest(1)[0]?.brief?.goal).toMatchObject({ episode: original.id, cut: 'rough' })
    const { id, lines } = session.questions!.pending()[0]!
    await session.questions!.answer(id, replying(lines, true), { account: OWNER, admin: true })
    expect((await receipt('turn-2')).reply).toContain(wrongCut)
    const created = readFilm(session.bus.document.nodes).film.episodes[1]!
    const goal = { episode: created.id, cut: created.activeCut, shots: 2 }
    expect(session.activity!.newest(1)[0]?.brief).toMatchObject({ goal, compute: 'local' })
    const checkpoint = session.activity!.newest(Infinity).find((e) => e.turn === 'turn-2' && e.tool === 'canvas_view')
    expect(checkpoint?.brief?.goal).toMatchObject(goal)
    await session.activity!.saved()
    expect((await agent.state(OWNER)).creation?.reads).toBe(2)
    use(await openSession(dir, grants))
    expect((await agent.state(OWNER)).creation?.steps[0]).toMatchObject({ at: 'script', done: true })
  })

  it('ignores failed episode creation and keeps the first saved target when a continuation adds another episode', async () => {
    const write = (newEpisode: string) => calls(['write_script', { newEpisode, operations: [{ op: 'put', text: '船靠岸。' }] }])
    const models = fauxAgentModels([
      calls(['write_script', { newEpisode: '未保存', operations: [{ op: 'replace', passage: '不存在', text: '船' }] }]),
      write('归航'),
      fauxAssistantMessage('好了'),
      write('花絮'),
      fauxAssistantMessage('好了'),
    ])
    const { agent, session, receipt } = await filmAgent(models)
    await receipt((await agent.prompt('做短片《归航》')).turn)
    await receipt((await agent.prompt('继续，另写一集花絮剧本。')).turn)
    const { episodes } = readFilm(session.bus.document.nodes).film
    expect(episodes.slice(1).map((e) => e.name)).toEqual(['归航', '花絮'])
    expect(session.activity!.newest(1)[0]?.brief?.goal.episode).toBe(episodes[1]!.id)
  })

  it('distinguishes a check from delivery and refuses a model edit during the check', async () => {
    const models = fauxAgentModels([
      fauxAssistantMessage('好'),
      calls(['add_note', { name: '不应出现' }]),
      fauxAssistantMessage('检查完毕'),
      fauxAssistantMessage('你好'),
    ])
    const { agent, session, receipt } = await setup({ models })
    await receipt((await agent.prompt('用本机显卡制作 8 镜短片')).turn)
    await receipt((await agent.prompt('只检查成片能不能导出，不买云端生成')).turn)
    expect(session.bus.document.nodes).toEqual({})
    expect((await agent.state(OWNER)).creation).toMatchObject({ state: 'blocked', checksOnly: true, compute: 'local' })
    expect(session.activity!.newest(1)[0]).toMatchObject({
      title: '检查已结束',
      creation: { state: 'blocked' },
      said: '检查完毕',
    })
    await receipt((await agent.prompt('你好')).turn)
    expect((await agent.state(OWNER)).creation).toBeUndefined()
  })

  it('shows an interrupted commission after reopening without making a request and resumes its constraints only on demand', async () => {
    const { agent, session, use, grants, receipt } = await setup({ models: fauxAgentModels([fauxAssistantMessage('继续。')]) })
    session.activity!.add({
      id: 'look',
      at: 1,
      account: OWNER,
      kind: 'tool',
      actor: 'agent:builtin',
      title: '看画布',
      tool: 'canvas_view',
      turn: 'interrupted',
      outcome: 'done',
      brief: { title: '《灯塔》', compute: 'remote', goal: { shots: 8, format: 'mp4' } },
    })
    await session.activity!.saved()
    for (let i = 0; i < 2; ++i) {
      use(await openSession(dir, grants))
      expect(await agent.state(OWNER)).toMatchObject({ running: [], receipts: [], creation: { state: 'interrupted', turn: 'interrupted' } })
    }
    await receipt((await agent.prompt('继续上次的创作，保留我的修改。', { client: 'new-page' })).turn)
    expect((await agent.state(OWNER)).creation).toMatchObject({
      compute: 'remote',
      title: expect.stringContaining('8 镜'),
      state: 'blocked',
    })
  })

  it('keeps a pending approval separate from a finished turn and rechecks the film after the answer', async () => {
    const remove = calls(['remove', { id: 'node-1' }])
    const { agent, session, receipt } = await setup({
      models: fauxAgentModels([remove, fauxAssistantMessage('请确认'), remove, fauxAssistantMessage('好了')]),
    })
    session.execute({ command: 'node.create', args: { type: 'note', position: { x: 0, y: 0 }, params: { name: '灯塔' } } }, undefined)
    await receipt((await agent.prompt('为短片清掉便签，用本地或我接入的远程 GPU。')).turn)
    expect((await agent.state(OWNER)).creation).toMatchObject({ state: 'waiting', compute: 'owned' })
    const { id, lines } = session.questions!.pending()[0]!
    await session.questions!.answer(id, replying(lines, true), { account: OWNER, admin: true })
    await receipt('turn-2')
    expect((await agent.state(OWNER)).creation).toMatchObject({ turn: 'turn-2', compute: 'owned', state: 'blocked' })
  })

  it.each([false, true])('keeps a film export report separate from picture generation (finished: %s)', async (finished) => {
    const report = finished ? '导出完成，已保存视频。' : '正在导出视频。'
    const models = fauxAgentModels([
      () => {
        const activity = session.activity!
        activity.begin({
          id: 'export',
          kind: 'run',
          at: Date.now(),
          title: '导出成片',
          actor: 'agent:local',
          account: OWNER,
          turn: 'turn-1',
          outside: true,
          targets: [{ id: 'cut', name: '初剪' }],
        })
        if (finished) activity.end('export', { ms: 1, outcome: 'done' })
        return fauxAssistantMessage(report)
      },
    ])
    const { agent, session, receipt } = await setup({ models })
    expect(await receipt((await agent.prompt('汇报工作进度')).turn)).toMatchObject({ outcome: 'done', reply: report })
  })

  it('runs a prompt from a page as one turn whose writes undo as one step named after what it did', async () => {
    const models = fauxAgentModels([calls(['add_note', { name: '灯塔' }], ['add_note', { name: '海' }]), fauxAssistantMessage('加好了。')])
    const { agent, session, receipt } = await setup({ models })
    const { turn } = await agent.prompt(PROMPT, { client: 'tab' })
    expect(await receipt(turn)).toMatchObject({
      outcome: 'done',
      reply: '加好了。',
      label: '小派：在画布上加两张便签，一张灯塔一张海，然后',
    })
    const steps = session.bus.stepsOf(turn)
    expect([steps.length, session.bus.undoPreview({ steps })?.label]).toEqual([1, '小派：加了 2 张卡片'])
    undoTask(session, { actor: 'user' }, { task: turn })
    expect(session.bus.document.nodes).toEqual({})
  })

  it('leaves a turn that ended with a question alone while 小派 goes on from the answer, then undoes each as a step', async () => {
    const { agent, session, receipt, release } = await setup({
      models: fauxAgentModels([
        calls(['add_note', { name: '灯塔' }], ['remove', { id: 'node-1' }]),
        fauxAssistantMessage('要删掉旧的吗？'),
        calls(['add_note', { name: '海' }], ['hold', {}]),
        fauxAssistantMessage('好了'),
      ]),
      holdRun: true,
    })
    const undo = () => session.history().undo
    session.bus.execute({
      command: 'node.create',
      args: { type: 'note', position: { x: 0, y: 0 }, params: { name: '旧' } },
      actor: 'system',
    })
    const { turn } = await agent.prompt('整理')
    await receipt(turn)
    const asking = undo()
    const { id, lines } = session.questions!.pending()[0]!
    await session.questions!.answer(id, replying(lines, true), { account: OWNER, admin: true })
    await expect.poll(async () => (await agent.state(OWNER)).running[0]).toMatchObject({ status: '等待' })
    const during = [undo(), session.bus.undo({ actor: 'user' }).ok]
    release()
    expect([asking, ...during]).toEqual(['小派：加了 1 张卡片', undefined, false])
    await receipt('turn-2')
    const left = () => Object.values(session.bus.document.nodes).map(({ params }) => params['name'])
    session.bus.undo({ actor: 'user' })
    expect([left(), undo()]).toEqual([['旧', '灯塔'], '小派：加了 1 张卡片'])
    session.bus.undo({ actor: 'user' })
    expect([left(), undo()]).toEqual([['旧'], undefined])
  })

  it('has each entry of a turn say as the top bar undoes it that it was, and as it is redone that it is not', async () => {
    const { agent, session, receipt } = await setup({
      models: fauxAgentModels([calls(['add_note', { name: '灯塔' }], ['add_note', { name: '海' }]), fauxAssistantMessage('好')]),
    })
    const { turn } = await agent.prompt('整理')
    await receipt(turn)
    const told = new Map<string, boolean | undefined>()
    session.activity!.listen((entry) => entry?.tool === 'add_note' && told.set(entry.id, entry.undone))
    await undoAsking({ bus: () => session.bus, ask: () => expect.fail('nothing was changed since') }, 'user', undefined)
    expect([...told.values()]).toEqual([true, true])
    session.redo('user')
    expect([...told.values()]).toEqual([false, false])
  })

  it('does not call a later turn undone when its history went with a card removed by an earlier turn’s undo', async () => {
    const { agent, session, receipt } = await setup({
      models: fauxAgentModels([
        calls(['add_note', { name: '灯塔' }]),
        fauxAssistantMessage('加好了'),
        calls(['rename', { id: 'node-1', name: '码头' }]),
        fauxAssistantMessage('改好了'),
      ]),
    })
    const first = await agent.prompt('加便签')
    await receipt(first.turn)
    const next = await agent.prompt('改名')
    expect((await receipt(next.turn)).wrote).toBe(true)
    const edited = { choice: 'replace' as const, rev: session.bus.rev }
    expect(undoTask(session, { actor: 'user' }, { task: first.turn, edited })).toMatchObject({ ok: true })
    expect(session.bus.document.nodes['node-1']).toBeUndefined()
    expect((await receipt(next.turn)).undone).toBeUndefined()
  })

  it('counts on the receipt the nodes a turn added and changed, and the pictures its runs made, a free one included', async () => {
    const models = fauxAgentModels([
      calls(['add_note', { name: '灯塔' }], ['add_note', { name: '海' }], ['rename', { id: 'node-1', name: '旧灯塔' }]),
      calls(['generate', { id: 'node-1' }]),
      fauxAssistantMessage('好'),
    ])
    const { agent, session, receipt } = await setup({ models })
    const recipe = defaultRecipe(
      { model: 'local', tier: 'high', width: 64, height: 64, count: 1 },
      { models: [], capabilities: [], samplers: [], schedulers: [], controls: [] },
      '灯塔',
    )
    const params = { name: '灯塔', recipe, results: [], current: 0, size: 260, steps: [], outputs: {} }
    session.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } }, undefined)
    const { turn } = await agent.prompt(PROMPT, { client: 'tab' })
    await expect.poll(async () => (await receipt(turn)).counts).toEqual({ created: 2, changed: 1, generated: 1 })
  })

  it('marks the receipt of a turn that only drew a picture anew as undone once it is', async () => {
    const models = fauxAgentModels([calls(['generate', { id: 'node-1' }]), fauxAssistantMessage('好')])
    const { agent, session, receipt } = await setup({ models })
    const recipe = defaultRecipe(
      { model: 'local', tier: 'high', width: 64, height: 64, count: 1 },
      { models: [], capabilities: [], samplers: [], schedulers: [], controls: [] },
      '灯塔',
    )
    const results = [{ asset: `${'0'.repeat(64)}.png`, width: 64, height: 64, recipe }]
    const params = { name: '灯塔', recipe, results, current: 0, size: 260, steps: [], outputs: {} }
    session.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } }, undefined)
    const { turn } = await agent.prompt(PROMPT, { client: 'tab' })
    await receipt(turn)
    await expect.poll(() => session.history().undo).toBe('小派：重画了 1 张图')
    expect(session.bus.undo({ actor: 'user' })).toMatchObject({ ok: true })
    expect((await receipt(turn)).undone).toBe(true)
  })

  it('leaves out of the receipt a node the turn added that the person deleted while it ran', async () => {
    let person = () => {}
    const models = fauxAgentModels([
      calls(['add_note', { name: '灯塔' }], ['add_note', { name: '海' }]),
      () => {
        person()
        return fauxAssistantMessage('好')
      },
    ])
    const { agent, session, receipt } = await setup({ models })
    person = () => void session.execute({ command: 'node.delete', args: { ids: ['node-2'] } }, undefined)
    const { turn } = await agent.prompt(PROMPT, { client: 'tab' })
    expect((await receipt(turn)).counts).toEqual({ created: 1, changed: 0, generated: 0 })
    expect(Object.keys(session.bus.document.nodes)).toEqual(['node-1'])
  })

  it.each([
    [
      'a key refused, naming the provider and the settings where the key is changed',
      'OpenAI API error (401): {"message":"Incorrect API key provided: sk-test-*****0000.","type":"invalid_request_error"}',
      '「Faux」拒绝了 API 密钥：在「设置 › 小派」更换密钥',
      'key',
    ],
    [
      'no connection, in the words of a platform’s',
      'Connection error.: connect ECONNREFUSED 127.0.0.1:9 (ECONNREFUSED)',
      '无法连接平台：检查网络或代理后重试',
      'unreachable',
    ],
  ])(
    'a failed request ends the turn in words of what refused it and of which kind, what the provider said kept for 明细: %s',
    async (_, said, message, failure) => {
      const models = fauxAgentModels([fauxAssistantMessage('', { stopReason: 'error', errorMessage: said })])
      const { agent, receipt } = await setup({ models })
      const { turn } = await agent.prompt(PROMPT, { client: 'tab' })
      expect(await receipt(turn)).toMatchObject({ outcome: 'error', message, detail: said, failure })
    },
  )

  it.each<[string, FauxResponseStep, object]>([
    ['with what the agent said last', fauxAssistantMessage('加好了。'), { outcome: 'done', said: '加好了。' }],
    [
      'with why it failed',
      fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'OpenAI API error (401): no' }),
      { outcome: 'failed', reason: '「Faux」拒绝了 API 密钥：在「设置 › 小派」更换密钥', detail: 'OpenAI API error (401): no' },
    ],
  ])('has the activity say that a turn is over, %s', async (_, reply, expected) => {
    const { agent, session, receipt } = await setup({ models: fauxAgentModels([reply]) })
    const { turn } = await agent.prompt(PROMPT, { client: 'tab' })
    await receipt(turn)
    expect(session.activity!.list(1).entries).toMatchObject([
      { kind: 'end', account: 'owner', turn, task: expect.stringContaining('在画布上'), ...expected },
    ])
  })

  it('a turn the kernel itself could not run ends in words, what the system said kept for 明细 without its paths', async () => {
    const broken = Object.assign(new Error("EROFS: read-only file system, open '/home/owner/data/agent.json'"), { code: 'EROFS' })
    const error = vi.fn()
    const { agent, receipt } = await setup({ models: { ...fauxAgentModels([]), resolve: () => Promise.reject(broken) }, error })
    const { turn } = await agent.prompt(PROMPT, { client: 'tab' })
    const { message, detail } = await receipt(turn)
    expect([message, detail]).toEqual(['这个位置只能读，不能写入', "EROFS: read-only file system, open 'agent.json'"])
    expect(error).toHaveBeenCalledWith(`the agent's turn failed: ${broken.message}`)
  })

  it('a key refused on a turn marks its provider 密钥无效 until the person logs in again', async () => {
    const refusal = fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'OpenAI API error (401): {}' })
    const models: AgentModels = { ...fauxAgentModels([refusal]), login: async () => undefined }
    const { agent, receipt } = await setup({ models })
    const refused = async () => (await agent.state(OWNER)).providers.map((p) => p.refused)
    await receipt((await agent.prompt(PROMPT, { client: 'tab' })).turn)
    expect(await refused()).toEqual([true])
    await agent.login('faux', 'api_key', { client: 'tab' })
    expect(await refused()).toEqual([undefined])
  })

  it("acts on a server as the asking person's own agent, putting what it spends down to their account", async () => {
    const models = fauxAgentModels([calls(['add_note', { name: '灯塔' }]), fauxAssistantMessage('好')], { cost: 0.01 })
    const { agent, session, receipt } = await setup({ models })
    const { turn } = await agent.prompt(PROMPT, { client: 'tab', principal: { ...holder('ann'), account: 'ann' } })
    await receipt(turn, 'ann')
    const { entries } = session.ledger.turn(turn)
    expect(new Set(entries.map((e) => e.kind))).toEqual(new Set(['llm', 'tool']))
    expect(new Set(entries.map((e) => `${e.actor} ${e.account}`))).toEqual(new Set(['agent:ann ann']))
  })

  it('bills a truncated model request but resumes after its last completed edit only once', async () => {
    const models = fauxAgentModels(
      [
        calls(['add_note', { name: '灯塔' }]),
        fauxAssistantMessage('草稿', { stopReason: 'error', errorMessage: 'Stream ended without finish_reason' }),
        fauxAssistantMessage('已加灯塔'),
      ],
      { cost: 0.02 },
    )
    const { agent, session, receipt } = await setup({ models })
    const { turn } = await agent.prompt('加一张灯塔便签')
    expect(await receipt(turn)).toMatchObject({ outcome: 'done', reply: '已加灯塔', counts: { created: 1 } })
    expect(
      session.ledger
        .turn(turn)
        .entries.filter((entry) => entry.kind === 'llm')
        .map((e) => e.cost[0]?.amount),
    ).toEqual([0.02, 0.02, 0.02])
  })

  it('ends the turn on the bus, so a later write under its id is a step of its own', async () => {
    const { agent, session, receipt } = await setup({
      models: fauxAgentModels([calls(['add_note', { name: '灯塔' }]), fauxAssistantMessage('好')]),
    })
    const { turn } = await agent.prompt(PROMPT, { client: 'tab' })
    await receipt(turn)
    session.bus.execute({
      command: 'node.create',
      args: { type: 'note', position: { x: 0, y: 0 }, params: { name: '海' } },
      actor: 'agent:builtin',
      turn,
      turnLabel: '小派：后来的',
    })
    expect([session.bus.stepsOf(turn).length, session.bus.undoPreview({ turn })?.label]).toEqual([2, '小派：后来的'])
  })

  it('stops a turn when its model calls reach the turn cap and says so on its receipt', async () => {
    const replies = [calls(['add_note', { name: '灯塔' }]), calls(['add_note', { name: '海' }]), fauxAssistantMessage('不该到这里')]
    const { agent, receipt } = await setup({ models: fauxAgentModels(replies, { cost: 0.6 }) })
    const { turn } = await agent.prompt(PROMPT, { client: 'tab' })
    expect(await receipt(turn)).toMatchObject({ outcome: 'capped', message: expect.stringContaining('上限') })
  })

  it('stops no turn at a cap while the person has it in 全部放行', async () => {
    const models = fauxAgentModels(
      [calls(['add_note', { name: '灯塔' }]), calls(['add_note', { name: '海' }]), fauxAssistantMessage('加好了。')],
      { cost: 0.6 },
    )
    const { agent, receipt } = await setup({ models, mode: 'bypass' })
    const { turn } = await agent.prompt(PROMPT, { client: 'tab' })
    expect(await receipt(turn)).toMatchObject({ outcome: 'done', reply: '加好了。' })
  })

  it.each<[string, (asks: Ask) => Promise<void>]>([
    ['before the agent has started it', async () => undefined],
    ['while a tool of it runs', async (asks) => expect.poll(() => asks.pending()).toHaveLength(1)],
  ])('a prompt of the page %s steers its running turn', async (_, when) => {
    const models = fauxAgentModels([calls(['ask_page', {}]), replySeeing('换成蓝色'), fauxAssistantMessage('不该到这里')])
    const { agent, asks, receipt } = await setup({ models })
    const { turn } = await agent.prompt(PROMPT, { client: 'tab' })
    await when(asks)
    expect(await agent.prompt('换成蓝色', { client: 'tab' })).toEqual({ turn })
    await expect.poll(() => asks.pending()).toHaveLength(1)
    asks.answer(asks.pending()[0]!.id, { action: 'accept', values: {} }, 'tab')
    expect((await receipt(turn)).reply).toBe('看到了：换成蓝色')
  })

  it('a turn whose project was closed stops at its next tool call and leaves the project opened next alone', async () => {
    let close = () => {}
    const closing: FauxResponseStep = () => {
      close()
      return fauxAssistantMessage([fauxToolCall('add_note', { name: '灯塔' })], { stopReason: 'toolUse' })
    }
    const { agent, session, asks, grants, use, receipt } = await setup({
      models: fauxAgentModels([closing, fauxAssistantMessage('不该到这里')]),
    })
    const next = await openSession(join(dir, 'next'), grants)
    close = () => use(next)
    // A question of the turn's page, which ends when the turn stops.
    const question = asks.ask({ title: '要继续吗', accept: '继续', origin: { kind: 'agent', label: 'Agent' }, client: 'tab' })
    const { turn } = await agent.prompt(PROMPT, { client: 'tab' })
    expect(await question).toEqual({ action: 'cancel' })
    expect(next.bus.document.nodes).toEqual({})
    use(session)
    expect((await receipt(turn)).outcome).toBe('aborted')
    expect(session.bus.document.nodes).toEqual({})
  })

  it('a yes to what an ended turn asked for starts the next, which does it', async () => {
    const remove = calls(['remove', { id: 'node-1' }])
    const { agent, session, receipt } = await setup({
      models: fauxAgentModels([remove, fauxAssistantMessage('等你决定'), remove, fauxAssistantMessage('删了')]),
    })
    session.execute({ command: 'node.create', args: { type: 'note', position: { x: 0, y: 0 }, params: { name: '灯塔' } } }, undefined)
    await receipt((await agent.prompt(PROMPT, { client: 'tab' })).turn)
    const [{ id, lines }] = session.questions!.pending() as [AgentQuestion]
    await session.questions!.answer(id, replying(lines, true), { account: OWNER, admin: true })
    expect(await receipt('turn-2')).toMatchObject({ reply: '删了', label: '小派：已允许：删除' })
    expect(session.bus.document.nodes).toEqual({})
  })

  it('what the person writes instead of a yes, once the turn has ended, starts the next with it', async () => {
    const { agent, session, receipt } = await setup({
      models: fauxAgentModels([calls(['remove', { id: 'node-1' }]), fauxAssistantMessage('等你决定'), replySeeing('改成夜景')]),
    })
    session.execute({ command: 'node.create', args: { type: 'note', position: { x: 0, y: 0 }, params: { name: '灯塔' } } }, undefined)
    await receipt((await agent.prompt(PROMPT, { client: 'tab' })).turn)
    const [{ id, lines }] = session.questions!.pending() as [AgentQuestion]
    await session.questions!.answer(id, { ...replying(lines, false), word: '改成夜景' }, { account: OWNER, admin: true })
    expect(await receipt('turn-2')).toMatchObject({ reply: '看到了：改成夜景', label: '小派：改成夜景' })
  })

  it('keeps in the conversation what the person wrote beside an answer when no turn can begin, and tells the next one', async () => {
    const models = fauxAgentModels([calls(['remove', { id: 'node-1' }]), fauxAssistantMessage('等你决定'), replySeeing('said no to q1')])
    const { agent, session, receipt } = await setup({ models, warn: () => undefined })
    session.execute({ command: 'node.create', args: { type: 'note', position: { x: 0, y: 0 }, params: { name: '灯塔' } } }, undefined)
    await receipt((await agent.prompt(PROMPT, { client: 'tab' })).turn)
    const [{ id, lines }] = session.questions!.pending() as [AgentQuestion]
    const loggedOut = vi.spyOn(models, 'status').mockResolvedValue([])
    await session.questions!.answer(id, { ...replying(lines, false), word: '改成夜景' }, { account: OWNER, admin: true })
    const last = async () => (await agent.talk(session.documentId, { client: 'tab' })).at(-1)
    await expect.poll(last).toMatchObject({ parts: [{ is: 'answered', text: '改成夜景' }], ended: { outcome: 'error' } })
    loggedOut.mockRestore()
    expect((await receipt((await agent.prompt('好了', { client: 'tab' })).turn)).reply).toBe('看到了：said no to q1')
  })

  it('says that a yes was of no use where the turn was stopped before it was told', async () => {
    const models = fauxAgentModels([calls(['remove', { id: 'node-1' }]), calls(['ask_page', {}])])
    const { agent, session } = await setup({ models, warn: () => undefined })
    session.execute({ command: 'node.create', args: { type: 'note', position: { x: 0, y: 0 }, params: { name: '灯塔' } } }, undefined)
    const { turn } = await agent.prompt(PROMPT, { client: 'tab' })
    await expect.poll(() => session.questions!.pending()).toHaveLength(1)
    const off = session.questions!.listen(({ answered }) => answered && agent.abort({ client: 'tab' }, turn))
    const [{ id, lines }] = session.questions!.pending() as [AgentQuestion]
    await session.questions!.answer(id, { ...replying(lines, true), word: '只删这张' }, { account: OWNER, admin: true })
    off()
    const notes = async () => (await agent.talk(session.documentId, { client: 'tab' })).flatMap(({ ended }) => ended?.notes ?? [])
    await expect.poll(notes).toEqual(['这一轮已停止，你的同意没有用上'])
  })

  it('leaves 先审后改 to the turn it was sent with, and not to one of another page that it is added to', async () => {
    const { agent, release, receipt } = await setup({ models: fauxAgentModels([calls(['hold', {}]), fauxAssistantMessage('好')]) })
    const { turn } = await agent.prompt(PROMPT, { client: 'tab' })
    await expect(agent.prompt('快一点', { client: 'tab' }, undefined, true)).rejects.toThrow('开始新一轮')
    expect(await agent.prompt('快一点', { client: 'other' }, undefined, true)).toEqual({ turn, unreviewed: true })
    release()
    await receipt(turn)
  })

  it('hears what the person writes, which lifts their noes, apart from what an answer of theirs has it told', async () => {
    const { agent, session, receipt } = await setup({
      models: fauxAgentModels([
        calls(['remove', { id: 'a' }], ['remove', { id: 'b' }]),
        fauxAssistantMessage('等你决定'),
        fauxAssistantMessage('好'),
      ]),
    })
    await receipt((await agent.prompt(PROMPT, { client: 'tab' })).turn)
    const heard = vi.spyOn(session.questions!, 'heard')
    for (const [i, { id, lines }] of session.questions!.pending().entries())
      await session.questions!.answer(id, replying(lines, i > 0), { account: OWNER, admin: true })
    await receipt('turn-2')
    expect(heard).not.toHaveBeenCalled()
    const { turn } = await agent.prompt('还是删掉吧', { client: 'tab' })
    await receipt(turn)
    expect(heard).toHaveBeenCalledOnce()
  })

  it('新对话 takes back what the conversation before it asked for, and forgets what that read from outside', async () => {
    const { agent, session, receipt } = await setup({
      models: fauxAgentModels([calls(['remove', { id: 'node-1' }]), fauxAssistantMessage('等你决定')]),
    })
    await receipt((await agent.prompt(PROMPT, { client: 'tab' })).turn)
    expect(session.questions!.pending()).toHaveLength(1)
    const asker = askerOf({ actor: 'agent:builtin' })
    await session.questions!.reads(asker, undefined, 'docs.example')
    await agent.reset({ client: 'tab' })
    await expect.poll(() => session.questions!.pending()).toEqual([])
    await expect.poll(() => session.questions!.outside(asker, 'turn-2')).toEqual([])
  })

  it('stopping a turn ends the questions it put to its page', async () => {
    const models = fauxAgentModels([calls(['ask_page', {}]), fauxAssistantMessage('好')])
    const { agent, asks, receipt } = await setup({ models })
    const { turn } = await agent.prompt(PROMPT, { client: 'tab' })
    await expect.poll(() => asks.pending()).toHaveLength(1)
    agent.abort({ client: 'tab' })
    expect(asks.pending()).toEqual([])
    expect((await receipt(turn)).outcome).toBe('aborted')
  })

  it('stopping a person’s turns ends them with their questions, and leaves another person’s turns alone', async () => {
    const models = fauxAgentModels([calls(['ask_page', {}]), fauxAssistantMessage('好')])
    const { agent, asks, receipt } = await setup({ models })
    const { turn } = await agent.prompt(PROMPT, { client: 'tab' })
    await expect.poll(() => asks.pending()).toHaveLength(1)
    agent.stopAccount('someone-else')
    expect(asks.pending()).toHaveLength(1)
    agent.stopAccount(OWNER)
    expect(asks.pending()).toEqual([])
    expect((await receipt(turn)).outcome).toBe('aborted')
  })

  it('stopping a page stops every turn it runs, the one before its 新对话 included', async () => {
    const models = fauxAgentModels([calls(['hold', {}]), calls(['ask_page', {}]), fauxAssistantMessage('不该到这里')])
    const { agent, asks, receipt, release } = await setup({ models })
    const before = await agent.prompt(PROMPT, { client: 'tab' })
    await expect.poll(async () => (await agent.state(OWNER)).running.map((r) => r.status)).toEqual(['等待'])
    await agent.reset({ client: 'tab' })
    const after = await agent.prompt(PROMPT, { client: 'tab' })
    await expect.poll(() => asks.pending()).toHaveLength(1)
    agent.abort({ client: 'tab' })
    release()
    expect([(await receipt(before.turn)).outcome, (await receipt(after.turn)).outcome]).toEqual(['aborted', 'aborted'])
  })

  it('a turn stopped by 新对话 that spends to its cap afterwards leaves the next turn and its questions alone', async () => {
    const models = fauxAgentModels([calls(['hold', {}]), calls(['ask_page', {}]), fauxAssistantMessage('不该到这里')])
    const { agent, asks, receipt, release } = await setup({ models })
    const before = await agent.prompt(PROMPT, { client: 'tab' })
    await expect.poll(async () => (await agent.state(OWNER)).running.map((r) => r.status)).toEqual(['等待'])
    await agent.reset({ client: 'tab' })
    await agent.prompt(PROMPT, { client: 'tab' })
    await expect.poll(() => asks.pending()).toHaveLength(1)
    release()
    expect((await receipt(before.turn)).outcome).toBe('aborted')
    expect(asks.pending()).toHaveLength(1)
  })

  it.each<[string, (agent: AgentService, other: Principal) => Promise<unknown>]>([
    ['steer it', (agent, other) => expect(agent.prompt('删掉所有图', { client: 'tab', principal: other })).rejects.toThrow('另一个令牌')],
    ['stop it', async (agent, other) => agent.abort({ client: 'tab', principal: other })],
    ['start it over', async (agent, other) => agent.reset({ client: 'tab', principal: other })],
  ])('another principal sending the same client id cannot %s', async (_, act) => {
    const models = fauxAgentModels([calls(['ask_page', {}]), replySeeing('删掉所有图'), fauxAssistantMessage('不该到这里')])
    const { agent, asks, receipt } = await setup({ models })
    const { turn } = await agent.prompt(PROMPT, { client: 'tab', principal: holder('owner') })
    await expect.poll(() => asks.pending()).toHaveLength(1)
    await act(agent, holder('other'))
    expect(asks.pending()).toHaveLength(1)
    asks.answer(asks.pending()[0]!.id, { action: 'accept', values: {} }, 'tab')
    expect(await receipt(turn)).toMatchObject({ outcome: 'done', reply: '好' })
  })

  it('offers the built-in plugins’ login providers before a third-party one that takes the same id', async () => {
    const file = (name: string) => ({
      schemaVersion: 1,
      id: 'anthropic',
      name,
      piProvider: 'anthropic',
      auth: ['api_key'],
      billing: 'metered',
      defaultModel: { pattern: '^claude-opus-(\\d+)$', fallback: 'claude-opus-5' },
    })
    await writeFile(join(dir, 'third.json'), JSON.stringify(file('Third')))
    await writeFile(join(dir, 'builtin.json'), JSON.stringify(file('Anthropic')))
    const entry = (plugin: string, builtIn: boolean): Contribution<'agentProviders'> => {
      const file = `${plugin}.json`
      return { plugin, version: '1.0.0', enabled: true, builtIn, kind: 'agentProviders', id: file, data: { file } }
    }
    const warned: string[] = []
    const agent = new AgentService({
      dataDir: dir,
      open: () => null,
      secrets: () => ({ get: async () => ({}), set: unused }),
      registry: new ToolRegistry(),
      dispatcher: { call: unused, handlesOf: unused },
      asks: { ask: unused, cancel: unused },
      preferences: unused,
      mode: unused,
      systemPrompt: '',
      emit: () => undefined,
      tell: () => undefined,
      newId: unused,
      warn: (message) => warned.push(message),
      error: (message) => expect.fail(message),
    })
    // Listed in the order plugins were found, the third-party one first.
    const listed = [entry('third', false), entry('builtin', true)]
    const index = {
      list: <K extends Kind>() => listed as Contribution<K>[],
      fileOf: async (_plugin: string, name: string) => join(dir, name),
    }
    agent.read(index)
    await expect.poll(async () => (await agent.state(OWNER)).providers.map((p) => p.name)).toEqual(['Anthropic'])
    expect(warned).toEqual([expect.stringContaining('anthropic is given twice')])
  })

  describe('login', () => {
    /** Models whose login asks for a region, then a key, and keeps what it got. */
    function asking() {
      const got: { values?: string[]; stopped?: boolean } = {}
      const models: AgentModels = {
        ...fauxAgentModels([]),
        async login(_id, _type, interaction) {
          try {
            const region = await interaction.prompt({
              type: 'select',
              message: 'Region',
              options: [
                { id: 'eu', label: 'EU' },
                { id: 'us', label: 'US' },
              ],
            })
            got.values = [region, await interaction.prompt({ type: 'secret', message: 'Enter Faux API key' })]
          } finally {
            got.stopped = interaction.signal?.aborted
          }
        },
      }
      return { got, models }
    }

    it('logs in only the account that logs in, each keeping its logins in its own vault', async () => {
      const LOGINS = 'picreation.agent.credentials'
      const make = (secrets: AgentSecrets): AgentModels => ({
        ...fauxAgentModels([]),
        status: async () => [
          {
            id: 'faux',
            name: 'Faux',
            auth: ['api_key'],
            billing: 'metered',
            loggedIn: (await secrets.get(LOGINS))['faux'] ? 'api_key' : null,
            models: ['faux-opus'],
            latest: 'faux-opus',
          },
        ],
        login: async () => secrets.set(LOGINS, { faux: 'sk-bob' }),
      })
      const { agent } = await setup({ make })
      await agent.login('faux', 'api_key', { client: 'tab', principal: { ...holder('bob'), account: 'bob' } })
      const loggedIn = async (account: string) => (await agent.state(account)).providers.map((p) => p.loggedIn)
      expect([await loggedIn('bob'), await loggedIn('ann')]).toEqual([['api_key'], [null]])
    })

    it('asks the requesting page what the login needs, as a choice and then a secret', async () => {
      const { got, models } = asking()
      const values: Record<string, string> = { choice: 'us', secret: 'sk-1' }
      const reply = (ask: PendingAsk): AskReply => ({ action: 'accept', values: { value: values[ask.fields!.value!.type]! } })
      const { agent, asked } = await setup({ models, reply })
      await agent.login('faux', 'api_key', { client: 'tab' })
      expect(got.values).toEqual(['us', 'sk-1'])
      expect(asked.map((a) => ({ field: a.fields?.value, client: a.client, scope: a.scope, origin: a.origin.kind }))).toEqual([
        {
          field: {
            type: 'choice',
            title: 'Region',
            options: [
              { value: 'eu', title: 'EU' },
              { value: 'us', title: 'US' },
            ],
          },
          client: 'tab',
          scope: 'own',
          origin: 'login',
        },
        { field: { type: 'secret', title: 'API 密钥' }, client: 'tab', scope: 'own', origin: 'login' },
      ])
    })

    it('declining a question of the login stops the login', async () => {
      const { got, models } = asking()
      const { agent } = await setup({ models, reply: () => ({ action: 'decline' }) })
      await expect(agent.login('faux', 'api_key', { client: 'tab' })).rejects.toThrow('已取消登录')
      expect(got).toEqual({ stopped: true })
    })

    const url = 'https://login.example.test/authorize?state=private'
    const browser = { type: 'auth_url', url } as const
    const device = { type: 'device_code', verificationUri: url, userCode: 'TEST-CODE', expiresInSeconds: 30 } as const
    const ann: Principal = { ...holder('ann'), account: 'ann', scopes: ['own', 'edit'] }
    const caller = { client: 'tab', principal: ann }

    /** Like a device-code poll or a browser-only callback, pi waits without ever asking for input. */
    function waiting(event: typeof device | typeof browser) {
      const started = Promise.withResolvers<AbortSignal>()
      const complete = Promise.withResolvers<void>()
      const models: AgentModels = {
        ...fauxAgentModels([]),
        login(_id, _type, interaction) {
          const signal = interaction.signal!
          signal.addEventListener('abort', () => complete.reject(signal.reason), { once: true })
          interaction.notify(event)
          interaction.notify({ type: 'progress', message: `Listening at ${url} for ${device.userCode}` })
          started.resolve(signal)
          return complete.promise
        },
      }
      return { models, started: started.promise, complete }
    }

    it.each([device, browser])('shows $type only to the requesting page and withdraws it when pi finishes', async (event) => {
      const { models, started, complete } = waiting(event)
      const { agent, asks, asked } = await setup({ models })
      const login = agent.login('faux', 'oauth', caller)
      const signal = await started
      const [card] = asks.pending()
      expect(card).toMatchObject({
        origin: { kind: 'login', provider: 'faux' },
        client: 'tab',
        account: 'ann',
        scope: 'own',
        accept: '取消登录',
        decline: '取消登录',
      })
      expect(card?.fields).toBeUndefined()
      expect(card?.details).toContainEqual(expect.objectContaining({ type: 'link', action: 'copy', url }))
      const codes = card?.details?.flatMap((detail) => (detail.type === 'fact' ? [detail.value] : []))
      expect(codes).toEqual(event.type === 'device_code' ? [event.userCode] : [])
      const decline = (client: string, principal: Principal) => asks.answer(card!.id, { action: 'decline' }, client, principal)
      expect(() => decline('other', ann)).toThrow('不是问这个页面的')
      expect(() => decline('tab', { ...ann, account: 'bob' })).toThrow('不是问这个页面的')
      expect(() => decline('tab', { ...ann, scopes: ['edit'] })).toThrow('不是问这个页面的')
      const state = JSON.stringify(await agent.state('ann'))
      expect(state).not.toContain(url)
      expect(state).not.toContain(device.userCode)
      complete.resolve()
      await expect(login).resolves.toBe('Faux')
      expect(signal.aborted).toBe(false)
      expect(asked).toHaveLength(1)
      expect(asks.pending()).toEqual([])
      expect((await agent.state('ann')).providers[0]?.login).toBeUndefined()
    })

    it('does not broadcast sign-in details when there is no calling page', async () => {
      const { agent, asked } = await setup({ models: waiting(browser).models })
      await expect(agent.login('faux', 'oauth', { principal: ann })).rejects.toThrow('没有打开的页面')
      expect(asked).toEqual([])
    })

    it.each([
      ['decline', '已取消登录'],
      ['accept', '已取消登录'],
      ['disconnect', '登录的询问已取消'],
      ['expiry', '登录超时'],
    ])('stops pi on %s while waiting for authorization', async (how, message) => {
      const { models, started } = waiting(device)
      const { agent, asks } = await setup({ models })
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        const login = agent.login('faux', 'oauth', caller)
        const signal = await started
        const refused = expect(login).rejects.toThrow(message)
        if (how === 'expiry') await vi.advanceTimersByTimeAsync(30_000)
        else if (how === 'disconnect') asks.cancel((ask) => ask.client === 'tab')
        else asks.answer(asks.pending()[0]!.id, how === 'accept' ? { action: 'accept', values: {} } : { action: 'decline' }, 'tab', ann)
        await refused
        expect(signal.aborted).toBe(true)
        expect(asks.pending()).toEqual([])
      } finally {
        vi.useRealTimers()
      }
    })

    it('withdraws a failed authorization without passing a provider’s URL or code to RPC error logs', async () => {
      const { models, started, complete } = waiting(device)
      const { agent, asks } = await setup({ models })
      const login = agent.login('faux', 'oauth', caller)
      await started
      complete.reject(new Error(`Failed at ${url} with ${device.userCode}`))
      await expect(login).rejects.toMatchObject({ code: 'unavailable', message: '未能完成 Faux 的授权，请重试' })
      expect(asks.pending()).toEqual([])
    })

    it.each(['callback', 'paste'])('merges the URL with manual entry and accepts the %s without repeating it', async (how) => {
      const callback = Promise.withResolvers<string>()
      const got: string[] = []
      const models: AgentModels = {
        ...fauxAgentModels([]),
        async login(_id, _type, interaction) {
          const manual = new AbortController()
          interaction.notify(browser)
          const paste = interaction.prompt({ type: 'manual_code', message: 'Redirect URL', signal: manual.signal })
          got.push(await Promise.race([callback.promise, paste]))
          manual.abort()
          interaction.notify({ type: 'info', message: 'Choose a project', links: [{ url: 'https://example.org/docs', label: 'Docs' }] })
          got.push(await interaction.prompt({ type: 'text', message: 'Project' }))
          got.push(await interaction.prompt({ type: 'text', message: 'Region' }))
        },
      }
      const { agent, asks, asked } = await setup({ models })
      const login = agent.login('faux', 'oauth', caller)
      const answer = (value: string) => asks.answer(asks.pending()[0]!.id, { action: 'accept', values: { value } }, 'tab', ann)
      await expect.poll(() => asks.pending()[0]?.fields?.value?.title).toBe('跳转后的网址或授权码')
      if (how === 'callback') callback.resolve('callback')
      else answer('paste')
      await expect.poll(() => asks.pending()[0]?.fields?.value?.title).toBe('Project')
      answer('film')
      await expect.poll(() => asks.pending()[0]?.fields?.value?.title).toBe('Region')
      answer('us')
      await expect(login).resolves.toBe('Faux')
      expect(got).toEqual([how, 'film', 'us'])
      expect(asked.map((ask) => ask.details)).toEqual([
        [expect.objectContaining({ type: 'link', action: 'copy', url })],
        [
          { type: 'text', text: 'Choose a project' },
          { type: 'link', url: 'https://example.org/docs', label: 'Docs' },
        ],
        undefined,
      ])
      expect(asks.pending()).toEqual([])
    })
  })
})
