import type { Actor, Effect } from '@picreation/core'
import type { Cost } from '@picreation/plugin-api'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { Activity, callUnderWay } from '../activity'
import { AgentModes } from '../agentModes'
import { KeptRuns } from '../keptRuns'
import { Ledger } from '../ledger'
import { NodeTypes } from '../nodeTypes'
import { Grants } from '../permissions'
import { pluginApi, type PluginApiOptions } from '../pluginApi'
import { PluginError, PluginHost, type HostEvents } from '../pluginHost'
import { Project } from '../project'
import { Session, type SessionBackends } from '../session'
import { SpendGate } from '../spend'
import { undoTask } from '../undo'
import type { Contribution } from '../shared/api'
import type { AgentMode } from '../shared/agentMode'
import type { AskAnswer, AskRequest } from '../shared/ask'
import type { AgentQuestion } from '../shared/question'
import { decided, questionsIn } from '../fixtures/decided'
import { Dispatcher, MAX_TEXT, type Tier } from './dispatcher'
import { PluginTools, type PluginToolsOptions } from './pluginTools'
import { ToolRegistry } from './registry'
import { LOCAL_LANE } from '../runs'

const yuan = (amount: number): Cost => ({ amount, currency: 'CNY' })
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
  embed: unused,
  pipeline: unused,
}

let dir: string
let session: Session
let host: PluginHost | undefined
/** The plugin source of the last `setup`, and the plugins it counts as running. */
let tools: PluginTools
const running = new Set<string>()
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-plugin-tools-'))
})
afterEach(async () => {
  await host?.stop()
  host = undefined
  await session.close()
  await rm(dir, { recursive: true, force: true })
})

const ITEMS = { type: 'object', properties: { items: { type: 'array', items: { type: 'string', 'x-picreation-handle': 'p' } } } }

const declared = (id: string, effect: Effect, plugin = 'test.paint'): Contribution<'agentTools'> => ({
  plugin,
  version: '1.0.0',
  enabled: true,
  builtIn: false,
  kind: 'agentTools',
  id,
  data: { title: id, description: `Does ${id}.`, effect, input: ITEMS },
})

type PluginToolsInvoke = PluginToolsOptions['invoke']

/** What a fake plugin process does for a call: the arguments it got and the call id it writes under. */
type Handler = (args: { items: string[] }, call: string) => Promise<unknown>

/** A project with two pictures, a registry, dispatcher and plugin source over `invoke`, and a model that knows p1, p2. */
async function setup(o: {
  tools: Contribution<'agentTools'>[]
  invoke: PluginToolsInvoke
  answer?: AskAnswer['action']
  mode?: AgentMode
  /** The person the caller acts for, on a server's kernel, which keeps each step under the person it was for. */
  account?: string
}) {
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
    o.account !== undefined,
    await Activity.open(join(dir, 'agent', 'activity.jsonl'), { cut: (text) => text, warn: (e) => expect.fail(e) }),
    undefined,
    await AgentModes.open(join(dir, 'modes.json'), unused),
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
  const pictures = [add(), add()]
  const registry = new ToolRegistry()
  registry.register({
    name: 'look',
    title: '查看',
    description: 'Lists the pictures with their handles.',
    effect: 'read',
    input: z.object({}),
    source: 'builtin',
    does: [],
    run: async (_, ctx) => {
      ctx.handles.saw(pictures, ctx.session.bus)
      return { text: pictures.map((id) => ctx.handles.of('p', id)).join(' ') }
    },
  })
  running.clear()
  for (const t of o.tools) running.add(t.plugin)
  const warnings: string[] = []
  tools = new PluginTools({
    registry,
    declared: () => o.tools,
    running: (plugin) => running.has(plugin),
    invoke: o.invoke,
    warn: (message) => warnings.push(message),
  })
  tools.sync()
  const asked: AskRequest[] = []
  const waited: AgentQuestion[] = []
  const ask = async (request: AskRequest): Promise<AskAnswer> => {
    asked.push(request)
    const action = o.answer ?? 'accept'
    return action === 'accept' ? { action, values: {} } : { action }
  }
  const dispatcher = new Dispatcher({
    missing: async () => null,
    turnCap: () => ({ amount: 1, currency: 'USD' }),
    registry,
    session: () => session,
    grants,
    spend: new SpendGate({ session: () => session, budget: () => null, ask, warn: (message) => expect.fail(message) }),
    error: () => undefined,
    newId: unused,
  })
  const caller = {
    actor: 'agent:a' as Actor,
    turn: 't1',
    turnLabel: 'Agent：换成夜景',
    ...(o.account === undefined ? {} : { account: o.account }),
    signal: new AbortController().signal,
    progress: () => undefined,
  }
  const call = (name: string, args: unknown, tier: Tier = 'run') => {
    const once = () => dispatcher.call(name, args, caller, { audience: 'builtin', tier, ...(o.mode ? { mode: o.mode } : {}) })
    return decided(session, once, (o.answer ?? 'accept') === 'accept', waited)
  }
  await call('look', {})
  return { pictures, registry, warnings, asked, waited, call }
}

/** A plugin process that runs `handler` for every call. */
const answering =
  (handler: Handler): PluginToolsInvoke =>
  (_plugin, _target, _method, [args, call]) =>
    handler(args as { items: string[] }, call as string)

const nameOf = (id: string) => session.bus.document.nodes[id]?.params['name']

describe('PluginTools', () => {
  it('offers a plugin’s tools under its name while its process runs, and takes them back when it stops', async () => {
    const { registry } = await setup({
      tools: [declared('cut_out', 'edit')],
      invoke: answering(async () => ({ text: 'ok' })),
    })
    expect(registry.list('mcp').map((d) => d.name)).toEqual(['look', 'paint_cut_out'])
    running.clear()
    tools.sync()
    expect(registry.list('mcp').map((d) => d.name)).toEqual(['look'])
  })

  it('shows the model the plugin’s schema with every object closed and the handle marks taken out', async () => {
    const { registry } = await setup({ tools: [declared('cut_out', 'edit')], invoke: answering(async () => ({ text: 'ok' })) })
    const schema = registry.schema(registry.get('paint_cut_out')!)
    expect(schema).toMatchObject({ type: 'object', additionalProperties: false })
    expect(JSON.stringify(schema)).not.toContain('x-picreation-handle')
  })

  it.each([
    ['a field it does not take', { items: ['p1'], colour: 'red' }],
    ['a raw id where a handle goes', { items: ['id1'] }],
  ])('refuses %s before the plugin hears of the call', async (_, args) => {
    const calls: unknown[] = []
    const { call } = await setup({
      tools: [declared('cut_out', 'edit')],
      invoke: answering(async (given) => {
        calls.push(given)
        return { text: 'ok' }
      }),
    })
    expect(await call('paint_cut_out', args)).toMatchObject({ isError: true })
    expect(calls).toEqual([])
  })

  it.each<[string, Effect, Tier, AskAnswer['action'], 'runs' | 'asks' | 'refused']>([
    ['an edit with a read-only connection', 'edit', 'read', 'accept', 'refused'],
    ['a run with a connection that may not spend', 'run', 'edit', 'accept', 'refused'],
    ['a delete the person declines', 'destructive', 'edit', 'decline', 'refused'],
    ['a delete the person approves', 'destructive', 'edit', 'accept', 'asks'],
    ['an edit with a connection that may edit', 'edit', 'edit', 'accept', 'runs'],
  ])('holds a plugin tool to its effect as an app tool: %s', async (_, effect, tier, answer, expected) => {
    let ran = false
    const { call, waited } = await setup({
      tools: [declared('act', effect)],
      answer,
      invoke: answering(async () => {
        ran = true
        return { text: 'done' }
      }),
    })
    const result = await call('paint_act', { items: ['p1'] }, tier)
    expect({ ran, asked: waited.length > 0, isError: result.isError === true }).toEqual({
      ran: expected !== 'refused',
      asked: expected !== 'runs' && effect === 'destructive',
      isError: expected === 'refused',
    })
  })

  it.each<[string, Effect, AskAnswer['action'], string, Cost[]]>([
    ['as the calling agent’s, once the person agrees', 'run', 'accept', 'spent', [yuan(0.6)]],
    ['as nothing when the person declines', 'run', 'decline', 'The person said no to q1 (生成配音)', []],
    ['as nothing for a tool that may not spend', 'edit', 'accept', 'paint_dub is not a run tool', []],
  ])('puts what a plugin tool spends through the budget gate %s', async (_, effect, answer, said, ledger) => {
    let spent = false
    const { call, waited } = await setup({
      tools: [declared('dub', effect)],
      answer,
      invoke: async (_plugin, _target, _method, _args, options) => {
        const dub = { kind: 'spend' as const, title: '生成配音', estimate: async () => [yuan(0.5)] }
        const outcome = await options.spend?.({ ...dub, spend: async () => ((spent = true), [yuan(0.6)]) }).then(
          () => 'spent',
          (error: Error) => error.message,
        )
        return { text: outcome ?? 'no payer' }
      },
    })
    expect((await call('paint_dub', { items: ['p1'] })).text).toContain(said)
    const titles = waited.flatMap(({ lines }) => lines.map((line) => line.title))
    expect([spent, titles]).toEqual([said === 'spent', effect === 'run' ? ['生成配音'] : []])
    expect(session.ledger.turn('t1').total).toEqual(ledger)
  })

  it('in 全部审核, asks about a run tool before it begins, then about its price, and has it do its work once', async () => {
    let began = 0
    let spent = 0
    const { call, waited } = await setup({
      tools: [declared('dub', 'run')],
      mode: 'review',
      invoke: async (_plugin, _target, _method, _args, options) => {
        began++
        const dub = { kind: 'spend' as const, title: '生成配音', estimate: async () => [yuan(0.5)] }
        await options.spend?.({ ...dub, spend: async () => (spent++, [yuan(0.5)]) })
        return { text: 'dubbed' }
      },
    })
    const make = () => call('paint_dub', { items: ['p1'] })
    // It is told of its price only as it runs, so the call that has the first yes ends there.
    expect([(await make()).text.split(' ').slice(0, 3).join(' '), began, spent]).toEqual(['Not done yet:', 1, 0])
    expect([await make(), spent]).toEqual([{ text: 'dubbed' }, 1])
    expect(waited.flatMap(({ lines }) => lines.map((line) => line.title))).toEqual(['dub', '生成配音'])
  })

  it('keeps a secret the plugin was given out of the activity, also where its error repeats it', async () => {
    const text = { type: 'string' }
    const input = {
      type: 'object',
      properties: { passphrase: text, door: { ...text, format: 'password' }, code: { ...text, writeOnly: true }, note: text },
    }
    const tool = declared('open', 'edit')
    const { call } = await setup({
      tools: [{ ...tool, data: { ...tool.data, input } }],
      invoke: async () => {
        throw new PluginError(
          'login refused for "say \\"friend\\"" at https://a.test/?q=blue%20moon with green-lamp, for 灯塔',
          'acme.paint',
          'failed',
          undefined,
        )
      },
    })
    await call('paint_open', { passphrase: 'say "friend"', door: 'blue moon', code: 'green-lamp', note: '灯塔' })
    const [entry] = session.activity!.list(1).entries
    expect(entry).toMatchObject({ outcome: 'failed', args: { passphrase: '••••', door: '••••', code: '••••', note: '灯塔' } })
    const said = JSON.stringify(entry)
    expect(said).toContain('login refused')
    for (const secret of ['friend', 'moon', 'lamp']) expect(said).not.toContain(secret)
  })

  it('puts what the plugin writes in the calling turn, so one undo takes back the turn with it', async () => {
    const set = await setup({
      tools: [declared('rename', 'edit')],
      invoke: answering(async ({ items }, call) => {
        for (const id of items) tools.execute('test.paint', call, 'node.setParams', { id, params: { name: '夜景' } })
        return { text: 'renamed' }
      }),
    })
    const [a, b] = set.pictures as [string, string]
    // The agent's own write in the same turn, before the plugin's.
    session.bus.execute({ command: 'node.move', args: { moves: [{ id: b, position: { x: 9, y: 9 } }] }, actor: 'agent:a', turn: 't1' })
    expect(await set.call('paint_rename', { items: ['p1'] })).toEqual({ text: 'renamed' })
    expect(nameOf(a)).toBe('夜景')
    expect(session.bus.undoTurn('t1', { actor: 'user' })).toMatchObject({ ok: true })
    expect([nameOf(a), session.bus.document.nodes[b]?.position]).toEqual(['灯塔', { x: 0, y: 0 }])
  })

  it('has a plugin change nothing more once the person set a mode that asks first, and its agent hear of it', async () => {
    const { pictures, call } = await setup({
      tools: [declared('rename', 'edit')],
      invoke: answering(async ({ items }, call) => {
        const name = (id: string) => tools.execute('test.paint', call, 'node.setParams', { id, params: { name: '夜景' } })
        const first = name(items[0]!)
        await session.modes!.set('agent:owner', { is: 'review' })
        return { text: [first, name(items[1]!)].map((outcome) => outcome?.ok).join(' ') }
      }),
    })
    const { text } = await call('paint_rename', { items: ['p1', 'p2'] })
    expect(text).toContain('true false')
    expect(text).toContain('set a mode that asks before this')
    expect(pictures.map(nameOf)).toEqual(['夜景', '灯塔'])
  })

  it('has a plugin tool write nothing over what the person changed since the agent read it, and other fields as asked', async () => {
    const said: unknown[] = []
    const { pictures, registry, call } = await setup({
      tools: [declared('rename', 'edit')],
      invoke: answering(async ({ items: [id] }, by) => {
        for (const params of [{ name: '夜景' }, { text: '新' }])
          said.push(tools.execute('test.paint', by, 'node.setParams', { id, params }))
        return { text: 'done' }
      }),
    })
    registry.register({
      name: 'read',
      title: '查看',
      description: 'Reads the pictures.',
      effect: 'read',
      input: z.object({}),
      source: 'builtin',
      does: [],
      run: async (_, ctx) => (ctx.handles.saw(pictures, ctx.session.bus), { text: '' }),
    })
    await call('read', {})
    const [a] = pictures as [string]
    session.execute({ command: 'node.setParams', args: { id: a, params: { name: '人改的' } } }, undefined)
    await call('paint_rename', { items: ['p1'] })
    expect(said).toEqual([
      expect.objectContaining({ ok: false, code: 'stale', message: expect.stringContaining('name is now "人改的"') }),
      expect.objectContaining({ ok: true }),
    ])
    expect(session.bus.document.nodes[a]?.params).toMatchObject({ name: '人改的', text: '新' })
  })

  it('has the activity tell what the plugin’s process wrote and asked for with the call it did it in', async () => {
    let during: string | undefined
    const { call } = await setup({
      tools: [declared('dub', 'run')],
      invoke: async (_plugin, _target, _method, [args, id], options) => {
        // As a message from the process, which comes in none of the kernel's own calls.
        await callUnderWay.exit(async () => {
          for (const each of (args as { items: string[] }).items)
            tools.execute('test.paint', id as string, 'node.setParams', { id: each, params: { name: '夜景' } })
          const dub = { kind: 'spend' as const, title: '生成配音', estimate: async () => [yuan(0.5)] }
          await options.spend?.({ ...dub, spend: async () => ((during = callUnderWay.getStore()?.id), [yuan(0.6)]) })
        })
        return { text: 'ok' }
      },
    })
    await call('paint_dub', { items: ['p1'] })
    const [dubbed, ...others] = session.activity!.list(9).entries.filter((e) => e.tool !== 'look' && e.actor !== 'user')
    expect(others).toEqual([])
    expect(dubbed).toMatchObject({ tool: 'paint_dub', changes: [{ field: 'name', after: { text: '夜景' } }] })
    expect(during).toBe(dubbed?.id)
  })

  it("leaves on a server what a plugin wrote in a person's agent turn to that person to take back, and not to another", async () => {
    const set = await setup({
      tools: [declared('rename', 'edit')],
      account: 'ann',
      invoke: answering(async ({ items }, call) => {
        for (const id of items) tools.execute('test.paint', call, 'node.setParams', { id, params: { name: '夜景' } })
        return { text: 'renamed' }
      }),
    })
    const [a] = set.pictures as [string]
    await set.call('paint_rename', { items: ['p1'] })
    const undo = (account: string) => undoTask(session, { actor: `user:${account}`, account, only: true }, { task: 't1' })
    expect(undo('bob')).toMatchObject({ ok: false })
    expect(nameOf(a)).toBe('夜景')
    expect(undo('ann')).toMatchObject({ ok: true })
    expect(nameOf(a)).toBe('灯塔')
  })

  it('has what the plugin asks during a call go to the person the caller acts for', async () => {
    const accounts: (string | undefined)[] = []
    const set = await setup({
      tools: [declared('tag', 'read')],
      account: 'ann',
      invoke: async (_plugin, _target, _method, _args, options) => {
        accounts.push(options?.account)
        return { text: 'tagged' }
      },
    })
    await set.call('paint_tag', { items: ['p1'] })
    expect(accounts).toEqual(['ann'])
  })

  it('names the step by the calling turn when the plugin writes first in it', async () => {
    const set = await setup({
      tools: [declared('rename', 'edit')],
      invoke: answering(async ({ items }, call) => {
        for (const id of items) tools.execute('test.paint', call, 'node.setParams', { id, params: { name: '夜景' } })
        return { text: 'renamed' }
      }),
    })
    await set.call('paint_rename', { items: ['p1'] })
    expect(session.bus.undoTurn('t1', { actor: 'user' })).toMatchObject({ result: { label: 'Agent：换成夜景' } })
  })

  it.each<[string, Effect, 0 | 1, boolean]>([
    ['the picture an approved destructive tool names', 'destructive', 0, true],
    ['no picture an approved destructive tool does not name', 'destructive', 1, false],
    ['nothing in an edit tool', 'edit', 0, false],
  ])('lets the plugin delete %s', async (_, effect, which, deleted) => {
    let victim = ''
    const set = await setup({
      tools: [declared('drop', effect)],
      invoke: answering(async (_args, call) => {
        tools.execute('test.paint', call, 'node.delete', { ids: [victim] })
        return { text: 'done' }
      }),
    })
    victim = set.pictures[which]!
    await set.call('paint_drop', { items: ['p1'] }, 'edit')
    expect(session.bus.document.nodes[victim] === undefined).toBe(deleted)
  })

  it.each<[string, Effect, Tier, boolean]>([
    ['a read tool on a read-only connection writes nothing', 'read', 'read', false],
    ['an edit tool writes', 'edit', 'edit', true],
  ])('holds what the plugin writes during a call to the tool’s effect: %s', async (_, effect, tier, written) => {
    const set = await setup({
      tools: [declared('rename', effect)],
      invoke: answering(async ({ items }, call) => {
        for (const id of items) tools.execute('test.paint', call, 'node.setParams', { id, params: { name: '夜景' } })
        return { text: 'done' }
      }),
    })
    await set.call('paint_rename', { items: ['p1'] }, tier)
    expect(nameOf(set.pictures[0]!)).toBe(written ? '夜景' : '灯塔')
  })

  it('refuses a plugin that tries again to write over what the person changed, and has the agent hear of it', async () => {
    let tries: unknown[] = []
    const set = await setup({
      tools: [declared('rename', 'edit')],
      invoke: answering(async ({ items }, call) => {
        const write = () => tools.execute('test.paint', call, 'node.setParams', { id: items[0], params: { name: '夜景' } })
        tries = [write(), write()]
        return { text: 'done' }
      }),
    })
    session.execute({ command: 'node.setParams', args: { id: set.pictures[0], params: { name: '人改的' } } }, undefined)
    const said = await set.call('paint_rename', { items: ['p1'] }, 'edit')
    expect(tries).toEqual([expect.objectContaining({ code: 'stale' }), expect.objectContaining({ code: 'stale' })])
    expect(said.text).toContain('name is now "人改的"')
    await set.call('paint_rename', { items: ['p1'] }, 'edit')
    expect(nameOf(set.pictures[0]!)).toBe('夜景')
  })

  it('does not let a long plugin answer hide the refusal and unlock the person’s draft', async () => {
    let first = true
    const set = await setup({
      tools: [declared('rename', 'edit')],
      invoke: answering(async ({ items }, call) => {
        tools.execute('test.paint', call, 'node.setParams', { id: items[0], params: { name: '夜景' } })
        if (first) tools.execute('test.paint', call, 'node.setParams', { id: items[0], params: { text: '已加的备注' } })
        const text = first ? '雾'.repeat(MAX_TEXT) : 'done'
        first = false
        return { text }
      }),
    })
    const id = set.pictures[0]!
    session.execute({ command: 'node.setParams', args: { id, params: { name: '人改的' } } }, undefined)
    const rename = () => set.call('paint_rename', { items: ['p1'] }, 'edit')
    const long = await rename()
    expect(session.bus.document.nodes[id]?.params).toMatchObject({ name: '人改的', text: '已加的备注' })
    expect(long.text).not.toContain('人改的')
    expect(long.text).toContain('Conflicts on: n1')
    expect(long.isError).toBe(true)
    const retry = await rename()
    expect(nameOf(id)).toBe('人改的')
    expect(retry.text).toContain('人改的')
    await rename()
    expect(nameOf(id)).toBe('夜景')
  })

  it('asks about a destructive plugin tool by the pictures it names', async () => {
    const set = await setup({ tools: [declared('drop', 'destructive')], invoke: answering(async () => ({ text: 'done' })) })
    await set.call('paint_drop', { items: ['p1'] }, 'edit')
    expect(set.waited.map((q) => q.lines.map((line) => line.objects))).toEqual([[[{ id: set.pictures[0], name: '灯塔' }]]])
  })

  it('keeps a call’s tool while another plugin changes, so the call ends with its own result', async () => {
    const { call } = await setup({
      tools: [declared('cut_out', 'edit'), declared('blur', 'edit', 'test.other')],
      invoke: answering(async () => {
        running.delete('test.other')
        tools.sync()
        return { text: 'cut out' }
      }),
    })
    expect(await call('paint_cut_out', { items: ['p1'] })).toEqual({ text: 'cut out' })
  })

  it('runs no command for a call that is over, or for another plugin', async () => {
    let seen = ''
    const { call } = await setup({
      tools: [declared('look_around', 'edit')],
      invoke: answering(async (_, id) => {
        seen = id
        return { text: 'ok' }
      }),
    })
    await call('paint_look_around', { items: ['p1'] })
    expect(tools.execute('test.paint', seen, 'node.move', { moves: [] })).toBeUndefined()
    expect(tools.execute('test.other', seen, 'node.move', { moves: [] })).toBeUndefined()
  })

  it('tells the model the plugin stopped when its process goes away during a call', async () => {
    const set = await setup({
      tools: [declared('cut_out', 'edit')],
      invoke: async () => {
        running.clear()
        throw new Error('插件进程意外退出，正在重启')
      },
    })
    expect(await set.call('paint_cut_out', { items: ['p1'] })).toEqual({
      isError: true,
      text: expect.stringContaining('The plugin that provides paint_cut_out stopped during the call'),
    })
  })

  it('tells the model what a tool’s code failed with as well as the words for it', async () => {
    const { call } = await setup({
      tools: [declared('cut_out', 'edit')],
      invoke: () => Promise.reject(new PluginError('操作未完成，请重试', 'test.paint', 'engine_error', [], 'items.map is not a function')),
    })
    expect(await call('paint_cut_out', { items: ['p1'] })).toEqual({
      isError: true,
      text: 'paint_cut_out failed: items.map is not a function',
    })
  })

  it('leaves out a tool whose name another tool has, and says so', async () => {
    const { registry, warnings } = await setup({
      tools: [declared('cut_out', 'edit', 'a.paint'), declared('cut_out', 'edit', 'b.paint')],
      invoke: answering(async () => ({ text: 'ok' })),
    })
    expect(registry.get('paint_cut_out')?.source).toBe('plugin:a.paint')
    expect(warnings).toEqual([expect.stringContaining('left out agent tool cut_out of plugin b.paint')])
  })
})

describe('a plugin tool through the plugin host', () => {
  it('runs the fake backend’s tool in its process, which names the pictures in the agent’s turn', { timeout: 20_000 }, async () => {
    const plugin = fileURLToPath(new URL('../../../../plugins/fake-backend/', import.meta.url))
    const manifest = JSON.parse(await readFile(join(plugin, 'manifest.json'), 'utf8')) as {
      id: string
      contributes: {
        agentTools: { name: string; title: string; description: string; effect: Effect; input: Record<string, never> }[]
        importers: { id: string }[]
      }
    }
    const [tool] = manifest.contributes.agentTools.map(({ name, ...data }) => ({ ...declared(name, data.effect, manifest.id), data }))
    // The facade as the kernel runs it, for the one method a tool's writes take.
    const api = pluginApi({ projectApi: { agentTools: { execute: (...args) => tools.execute(...args) } } } as PluginApiOptions)
    const caller = { id: manifest.id, actor: `plugin:${manifest.id}` as const }
    const events: HostEvents = {
      catalog: () => {},
      restarting: () => {},
      library: () => {},
      status: () => {},
      log: () => {},
      ownFolders: () => [],
      shared: () => ({ models: { dir, models: [] }, families: {}, downloads: [], proxy: '' }),
      api: async (_, method, args) => (method === 'agentTools.execute' ? api.call(caller, method, args) : undefined),
      emit: () => {},
      exited: () => {},
      silent: () => {},
      heard: () => {},
    }
    host = new PluginHost(
      {
        id: manifest.id,
        entry: join(plugin, 'host', 'index.ts'),
        dataDir: dir,
        settings: {},
        credentials: {},
        backends: [{ id: 'fake', name: 'Fake' }],
        editSteps: [],
        exporters: [],
        importers: manifest.contributes.importers.map((i) => i.id),
        commands: [],
        agentTools: [tool!.id],
        components: [],
      },
      'Test',
      events,
    )
    const started = host
    await expect.poll(() => started.status(), { timeout: 10_000 }).toEqual({ state: 'active' })
    const set = await setup({ tools: [tool!], invoke: (_, target, method, args, options) => started.invoke(target, method, args, options) })
    expect(await set.call('fake_backend_name_pictures', { items: ['p1', 'p2'], name: '海边' })).toEqual({
      text: 'Named 2 pictures "海边".',
    })
    expect(set.pictures.map(nameOf)).toEqual(['海边', '海边'])
    expect(session.bus.undoTurn('t1', { actor: 'user' })).toMatchObject({ ok: true })
    expect(set.pictures.map(nameOf)).toEqual(['灯塔', '灯塔'])
  })
})
