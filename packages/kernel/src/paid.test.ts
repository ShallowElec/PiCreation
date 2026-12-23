import { copyFile, mkdir, mkdtemp, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { API_VERSION } from '@picreation/plugin-api'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mp4, png } from '../../provider-kit/test/fake.ts'
import { createKernel, type Kernel, type KernelOptions } from './kernel'
import { KeptRuns } from './keptRuns'
import { agent, modern } from './mcp/testing'
import type { Principal } from './shared/auth'
import type { OpenRequest, Session } from './shared/api'
import { IMAGE, readImage, type ImageParams, type Recipe } from './shared/image'
import { defaultSettings } from './shared/prefs'
import { newPictureRecipe } from './shared/standing'

/** A platform that keeps jobs: it counts what it is ordered and how often it is told to cancel, and answers as a test sets it. */
const platform = {
  orders: 0,
  cancels: 0,
  /** Where every job stands. */
  says: 'running' as 'running' | 'completed',
  /** How many of the next looks at a job end the plugin's process. */
  crashes: 0,
  /** It ends a job it is asked to. */
  takesCancel: true,
  /** How many of the next requests lose their connection before an answer. */
  drops: 0,
  /** The order it refuses, counting from 1. */
  refuses: 0,
  /** The status it answers with when asked for what a job made. */
  made: 200,
  /** What it waits for before it answers an order. */
  held: Promise.resolve(),
}
const FRESH = { ...platform }

/**
 * The plugin of that platform. Its waits take a thousandth of their time, but for those that bound an answer. It sends
 * for model S without a word, as a plugin made before `sending` was, and model U has no price.
 */
const plugin = (url: string) => `
const { setTimeout } = globalThis
globalThis.setTimeout = (fn, ms, ...args) => setTimeout(fn, ms >= 1000 && ms <= 30000 && ms !== 15000 ? ms / 1000 : ms, ...args)
const make = (operation) => ({ operation })
const price = [{ amount: 0.6 }]
const silent = (cloud) => ({ ...cloud, generate: (r, job) => cloud.generate(r, r.model === 's' ? { ...job, sending: undefined } : job) })
export const activate = (context) => context.backends.register(silent(context.providers.define({
  schemaVersion: 1, id: 'cloud', baseUrl: '${url}', auth: { header: 'x-key', value: 'k' }, currency: 'USD',
  models: [
    { id: 'p', name: 'P', tiers: ['standard'], price, uses: { 'text-to-image': make('picture'), 'instruct-edit': make('picture') } },
    { id: 'v', name: 'V', tiers: ['standard'], price, uses: { 'text-to-video': make('video') } },
    { id: 's', name: 'S', tiers: ['standard'], price, uses: { 'text-to-image': make('picture') } },
    { id: 'u', name: 'U', tiers: ['standard'], unpriced: true, uses: { 'text-to-image': make('picture') } },
  ],
  operations: Object.fromEntries(['picture', 'video'].map((kind) => [kind, {
    submit: { url: 'jobs', json: { prompt: '{{prompt}}' } },
    job: { id: 'id' },
    poll: { call: { url: 'jobs/{{job.id}}' }, status: 'status', done: ['completed'], failed: ['cancelled'] },
    result: { url: 'made/' + kind },
    cancel: { method: 'PUT', url: 'jobs/{{job.id}}/cancel' },
    outputs: { list: 'outputs[]', base64: 'data' },
  }])),
}, { response: (_, answer) => answer?.status === 'crash' ? process.exit(1) : answer })))
`

let dir: string
let server: Server
let kernel: Kernel

const start = async (options: Pick<KernelOptions, 'principalHeader' | 'people'> = {}) => {
  kernel = await createKernel({
    ...options,
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    pluginDirs: [join(dir, 'plugins')],
    version: '1.0.0',
  })
}

beforeEach(async () => {
  Object.assign(platform, FRESH)
  const cancelled = new Set<string>()
  let jobs = 0
  server = createServer((req, res) => {
    const answer = (json: unknown, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(json))
    }
    const [, of, id = '', verb] = (req.url ?? '').split('/')
    if (req.method === 'POST') platform.orders++
    const order = platform.orders
    if (platform.drops > 0) {
      platform.drops--
      req.destroy()
    } else if (req.method === 'POST')
      void platform.held.then(() => (order === platform.refuses ? answer({ error: 'no' }, 400) : answer({ id: `j${++jobs}` })))
    else if (verb === 'cancel') {
      platform.cancels++
      if (platform.takesCancel) cancelled.add(id)
      answer({})
    } else if (of === 'made' && platform.made !== 200) answer({ error: 'no' }, platform.made)
    else if (of === 'made') answer({ outputs: [{ data: Buffer.from(id === 'video' ? mp4() : png(64, 64)).toString('base64') }] })
    else {
      const crashes = platform.crashes > 0
      if (crashes) platform.crashes--
      answer({ status: crashes ? 'crash' : cancelled.has(id) ? 'cancelled' : platform.says })
    }
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  dir = await mkdtemp(join(tmpdir(), 'picreation-paid-'))
  vi.stubEnv('TMPDIR', dir)
  await mkdir(join(dir, 'plugins', 'cloud'), { recursive: true })
  await symlink(fileURLToPath(new URL('../../../plugins/step-instruct', import.meta.url)), join(dir, 'plugins', 'step-instruct'))
  const manifest = {
    schemaVersion: 2,
    id: 'test.cloud',
    version: '0.1.0',
    name: '云平台',
    engines: { '@picreation/plugin-api': `^${API_VERSION}` },
    host: 'host.mjs',
    contributes: { backends: [{ id: 'cloud', name: '云平台' }] },
  }
  await writeFile(join(dir, 'plugins', 'cloud', 'manifest.json'), JSON.stringify(manifest))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  await writeFile(join(dir, 'plugins', 'cloud', 'host.mjs'), plugin(url))
  await start()
})

afterEach(async () => {
  await kernel.close()
  vi.unstubAllEnvs()
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
  await rm(dir, { recursive: true, force: true })
})

const soon = (check: () => Promise<void>) => vi.waitFor(check, { timeout: 15_000, interval: 20 })
const open = async (): Promise<OpenRequest[]> => (await kernel.session()).openRequests ?? []
const card = async (id: string) => readImage((await kernel.session()).document.nodes[id])!

/** What the platform makes: a card's picture or video, or the picture of its edit step. */
type Thing = 'picture' | 'video' | 'step'

/** Resolves once the platform's plugin runs. */
const ready = () =>
  soon(async () => {
    const { backend, plugins } = await kernel.session()
    expect(backend.models).toHaveLength(4)
    expect(plugins.plugins.map((p) => p.state)).toEqual(['active', 'active'])
  })

/** Adds a card for `thing`, of `count` pictures by model `by`, once the platform's plugin runs; answers its id. */
async function add(thing: Thing, count = 1, by = thing === 'video' ? 'V' : 'P'): Promise<string> {
  await ready()
  const { backend } = await kernel.session()
  const model = (name: string) => backend.models.find((m) => m.name === name)!.id
  const recipe: Recipe = { ...newPictureRecipe(defaultSettings([]), backend, '灯塔'), width: 64, height: 64, count }
  const settings = { instruction: '黄昏', mask: null, model: model(by), seed: null, count }
  const params: ImageParams = {
    name: '灯塔',
    recipe: thing === 'step' ? null : { ...recipe, model: model(by), ...(thing === 'video' ? { output: 'video' } : {}) },
    results: thing === 'step' ? [{ asset: await kernel.importImage(png(64, 64)), width: 64, height: 64 }] : [],
    current: 0,
    size: 200,
    steps: thing === 'step' ? [{ id: 's', on: true, kind: 'picreation.step-instruct:instruct', version: 1, settings }] : [],
    outputs: {},
  }
  const outcome = await kernel.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } })
  if (!outcome.ok) throw new Error(outcome.message)
  return (outcome.result as { id: string }).id
}

const run = (thing: Thing, id: string) => (thing === 'step' ? kernel.runSteps(id) : kernel.run([id]))
/** Orders `thing` by model `by` on a card of its own, and answers the card's id once the platform has the order. */
async function ordered(thing: Thing, by?: string): Promise<string> {
  const id = await add(thing, 1, by)
  await run(thing, id)
  await soon(async () =>
    expect((await kernel.session()).runs.find((r) => r.node === id)).toMatchObject({ state: 'running', phase: '生成中' }),
  )
  return id
}

/** Resolves once what `thing` ordered is on card `id`, ordered and paid for `times` in all, with nothing left open. */
const arrived = (thing: Thing, id: string, times = 1) =>
  soon(async () => {
    const p = await card(id)
    const { runs, spent } = await kernel.session()
    const there = thing === 'step' ? !!p.outputs['s'] : p.results.length > 0
    expect({ there, runs, open: await open(), orders: platform.orders }).toEqual({ there: true, runs: [], open: [], orders: times })
    expect(spent).toEqual([{ amount: expect.closeTo(0.6 * times), currency: 'USD' }])
  })

/** The request a run on card `id` ended on without its answer, which its failure names, once it did. */
async function lost(id: string): Promise<OpenRequest> {
  let request: OpenRequest | undefined
  await soon(async () => {
    ;[request] = await open()
    const [failed] = (await kernel.session()).runs
    expect(failed).toMatchObject({ node: id, state: 'failed', interrupted: true, request: request?.id ?? '' })
    expect(request).toMatchObject({ status: 'lost', platform: '云平台', reconnects: true })
  })
  return request!
}

/** The platform is out of reach until the run gave up waiting, and back when the person has it wait again. */
async function offline(id: string): Promise<void> {
  const { id: request } = await lost(id)
  platform.drops = 0
  platform.says = 'completed'
  await kernel.reconnect(request)
}

/** The file that keeps the requests of the project that is open. */
const runsFile = async () => KeptRuns.fileOf(join(dir, 'data'), (await kernel.session()).project.dir)
const failure = async () => (await kernel.session()).runs.find((r) => r.state === 'failed')

const things: Thing[] = ['picture', 'video', 'step']

describe.each(things)('a %s ordered from a platform is ordered once and arrives', (thing) => {
  it.each<[string, (id: string) => Promise<void>]>([
    [
      'when one look at it fails',
      async () => {
        platform.drops = 1
        platform.says = 'completed'
      },
    ],
    [
      'when the platform cannot be reached for ten minutes, once the person reconnects',
      async (id) => {
        platform.drops = Infinity
        await offline(id)
      },
    ],
    [
      'when the app quits, and starts while the platform cannot be reached',
      async (id) => {
        await kernel.close()
        platform.drops = Infinity
        await start()
        await offline(id)
      },
    ],
    [
      'when its plugin crashes, by itself',
      async () => {
        Object.assign(platform, { crashes: 1, says: 'completed' })
      },
    ],
    [
      'when its plugin crashes until the app leaves it off, though asked for again, once the plugin is turned on',
      async (id) => {
        platform.crashes = Infinity
        const states = async () => (await kernel.session()).plugins.plugins.map((p) => p.state).sort()
        await soon(async () => expect(await states()).toEqual(['active', 'struck']))
        await lost(id)
        await run(thing, id)
        await soon(async () => expect((await kernel.session()).runs).toMatchObject([{ node: id, state: 'failed' }]))
        expect({ open: await open(), orders: platform.orders }).toMatchObject({ open: [{ status: 'lost', reconnects: true }], orders: 1 })
        Object.assign(platform, { crashes: 0, says: 'completed' })
        await kernel.enablePlugin('test.cloud', false)
        await kernel.enablePlugin('test.cloud', true)
      },
    ],
    [
      'when its plugin is turned off, once that is on again',
      async (id) => {
        await kernel.enablePlugin('test.cloud', false)
        platform.says = 'completed'
        expect((await lost(id)).title).toBe(thing === 'step' ? '指令编辑' : '生成')
        await kernel.enablePlugin('test.cloud', true)
      },
    ],
    [
      'when another project is opened, and again once it goes on, as soon as this one is open',
      async () => {
        const { project } = await kernel.session()
        for (const says of ['running', 'completed'] as const) {
          await kernel.newProject()
          expect((await kernel.session()).project.dir).not.toBe(project.dir)
          platform.says = says
          await kernel.openProject(project.dir)
          await soon(async () => expect((await kernel.session()).runs).toHaveLength(says === 'running' ? 1 : 0))
        }
        expect(platform.cancels).toBe(0)
      },
    ],
    [
      'when it cannot be stored, once it can and the person has it fetched again',
      async (id) => {
        const assets = join((await kernel.session()).project.dir, 'assets')
        await mkdir(assets, { recursive: true })
        await rename(assets, `${assets}-away`)
        await writeFile(assets, '')
        platform.says = 'completed'
        const { id: request } = await lost(id)
        await rm(assets)
        await rename(`${assets}-away`, assets)
        await kernel.reconnect(request)
      },
    ],
    [
      'when waiting for it again fails before the platform is asked, once the person runs it again',
      async (id) => {
        platform.drops = Infinity
        const { id: request } = await lost(id)
        Object.assign(platform, { drops: 0, says: 'completed' })
        const folder = join(
          dir,
          (await readdir(dir)).find((name) => name.startsWith('picreation-requests-'))!,
          'test.cloud',
        )
        await rm(folder, { recursive: true })
        await writeFile(folder, '')
        await kernel.reconnect(request)
        await soon(async () => expect(await failure()).toMatchObject({ message: '无法创建临时文件夹：检查磁盘空间后重试', request }))
        await rm(folder)
        await run(thing, id)
      },
    ],
    [
      'when the project cannot be saved as it arrives and the app then ends, once that starts again',
      async (id) => {
        const file = join((await kernel.session()).project.dir, 'project.json')
        await rename(file, `${file}-away`)
        await mkdir(join(file, 'in-the-way'), { recursive: true })
        platform.says = 'completed'
        await soon(async () => expect((await kernel.session()).saved).toMatchObject({ state: 'failed' }))
        await rm(file, { recursive: true })
        await rename(`${file}-away`, file)
        await kernel.close()
        await start()
        await ready()
        if (thing === 'step') await run(thing, id)
      },
    ],
  ])(
    '%s',
    async (_, cut) => {
      const id = await ordered(thing)
      await cut(id)
      await arrived(thing, id)
    },
    60_000,
  )
})

it.each(things)(
  'a %s whose result its platform no longer has is paid for, and is made anew only as the person asks',
  async (thing) => {
    platform.made = 410
    const id = await ordered(thing)
    platform.says = 'completed'
    await soon(async () => expect(await failure()).toMatchObject({ code: 'expired', message: '任务已完成并计费，但结果已过期，无法取回' }))
    expect({ open: await open(), orders: platform.orders }).toEqual({ open: [], orders: 1 })
    platform.made = 200
    await run(thing, id)
    await arrived(thing, id, 2)
  },
  60_000,
)

it.each(['picture', 'step'] as const)(
  'a %s one person lost at the platform stays theirs when another runs the card',
  async (thing) => {
    await kernel.close()
    await start({ principalHeader: true, people: join(dir, 'people') })
    const as = (id: string) => {
      const scopes = ['view', 'edit', 'run'] as const
      const device = { id: `d-${id}`, name: id, kind: 'browser' as const }
      const own = { id, account: id, root: join(dir, 'people', id), device }
      const principal = { ...own, name: id, kind: 'person' as const, scopes: [...scopes], createdAt: 0, expiresAt: null }
      const call = (name: string, args: unknown[] = []) => kernel.dispatch(name, args, { principal, client: id })
      return { call, seen: () => call('session') as Promise<Session> }
    }
    const [ann, bob] = [as('ann'), as('bob')]
    const id = await add(thing)
    const run = thing === 'step' ? (['runSteps', [id]] as const) : (['run', [[id]]] as const)
    await ann.call(run[0], [...run[1]])
    await soon(async () => expect((await ann.seen()).runs[0]).toMatchObject({ phase: '生成中' }))
    platform.drops = Infinity
    await soon(async () => expect((await ann.seen()).openRequests).toMatchObject([{ status: 'lost', reconnects: true }]))
    Object.assign(platform, { drops: 0, says: 'completed' })
    await bob.call(run[0], [...run[1]])
    await soon(async () => expect((await bob.seen()).spent).toHaveLength(1))
    expect({ hers: (await ann.seen()).openRequests, orders: platform.orders }).toMatchObject({ hers: [{ status: 'lost' }], orders: 2 })
  },
  60_000,
)

it('a step changed since its job was lost orders what it asks for now, and waits for that job once it is as it was', async () => {
  const id = await ordered('step')
  platform.drops = Infinity
  const { id: request } = await lost(id)
  platform.drops = 0
  const told = async (instruction: string) => {
    const { steps } = await card(id)
    const [step] = steps
    const params = { steps: [{ ...step!, settings: { ...step!.settings, instruction } }] }
    expect(await kernel.execute({ command: 'node.setParams', args: { id, params } })).toMatchObject({ ok: true })
  }
  await told('清晨')
  await expect(kernel.reconnect(request)).rejects.toThrow('这个编辑步骤已更改或删除')
  await kernel.runSteps(id)
  await soon(async () => expect(platform.orders).toBe(2))
  await kernel.cancel(id)
  await soon(async () => expect((await kernel.session()).runs).toEqual([]))
  expect((await open()).map((r) => [r.id, r.reconnects])).toEqual([[request, undefined]])
  await told('黄昏')
  platform.says = 'completed'
  await kernel.runSteps(id)
  await soon(async () => expect((await card(id)).outputs['s']).toBeDefined())
  expect({ open: await open(), orders: platform.orders }).toEqual({ open: [], orders: 2 })
}, 60_000)

it('an edit step the app was killed on as its request left says so on its card once the app starts again', async () => {
  const id = await add('step')
  const answer = Promise.withResolvers<void>()
  platform.held = answer.promise
  await kernel.runSteps(id)
  await soon(async () => expect(platform.orders).toBe(1))
  const file = await runsFile()
  await copyFile(file, `${file}-killed`)
  server.closeAllConnections()
  await kernel.close()
  await rename(`${file}-killed`, file)
  await start()
  const [request] = await open()
  expect(request).toMatchObject({ status: 'unknown', node: id })
  expect(await failure()).toMatchObject({ node: id, kind: 'steps', step: { id: 's' }, interrupted: true, request: request!.id })
  answer.resolve()
}, 60_000)

it.each<[string, (id: string) => Promise<void>, string, string, number]>([
  [
    'whose request may have arrived',
    async (id) => {
      platform.drops = 1
      await kernel.run([id])
    },
    'cannot be asked about',
    'unknown',
    0,
  ],
  [
    'whose job went on though called off',
    async (id) => {
      platform.takesCancel = false
      await kernel.run([id])
      await soon(async () => expect((await kernel.session()).runs[0]).toMatchObject({ phase: '生成中' }))
      await kernel.cancel(id)
    },
    'it is paid for',
    'completed',
    1,
  ],
])(
  'an agent cannot order a card %s again, and finds out what became of it',
  async (_, cut, says, status, results) => {
    const mcp = { fetch: (request: Request, by: Principal) => kernel.mcp(request, by) }
    const by = agent(['view', 'edit', 'run'], { allowance: { amount: 5, currency: 'USD' } })
    const tool = async (name: string, args: object) => (await modern(mcp, by, 'tools/call', { name, arguments: args })).body.result
    const id = await add('picture')
    await cut(id)
    await soon(async () => expect(await open()).toMatchObject([{ status: status === 'unknown' ? 'unknown' : 'stopped' }]))
    platform.says = 'completed'
    await tool('find_items', {})
    const refused = [{ type: 'text', text: expect.stringMatching(/^Not started.*「?云平台.*recover_run/s) }]
    expect(await tool('generate', { items: ['p1'] })).toMatchObject({ isError: true, content: refused })
    expect(await tool('recover_run', { picture: 'p1' })).toMatchObject({ content: [{ text: expect.stringContaining(says) }] })
    await soon(async () => expect(await open()).toMatchObject([{ status }]))
    expect({ results: (await card(id)).results.length, orders: platform.orders }).toEqual({ results, orders: 1 })
  },
  60_000,
)

describe('a run the person cancels', () => {
  /** What is left of it: how many results its card has, what is said of its request, and what was spent. */
  const left = async (id: string) => ({
    results: (await card(id)).results.length,
    open: (await open()).map(({ status, checkable }) => [status, !!checkable]),
    spent: (await kernel.session()).spent.map((c) => c.amount),
  })
  const over = () => soon(async () => expect((await kernel.session()).runs.filter((r) => r.state !== 'queued')).toEqual([]))

  it('before its request left leaves nothing, and nothing is ordered', async () => {
    const ids = [await ordered('picture'), await ordered('picture'), await add('picture')]
    await kernel.run(ids.slice(2))
    await kernel.cancel(ids[2]!)
    expect({ orders: platform.orders, ...(await left(ids[2]!)) }).toEqual({ orders: 2, results: 0, open: [], spent: [] })
  }, 60_000)

  it.each<[string, Partial<typeof platform>, number, Awaited<ReturnType<typeof left>>]>([
    ['is over once the platform says it is cancelled', {}, 1, { results: 0, open: [], spent: [] }],
    ['stays open when the platform goes on with it', { takesCancel: false }, 1, { results: 0, open: [['stopped', true]], spent: [] }],
    ['keeps what the platform had made by then', { says: 'completed' }, 0, { results: 1, open: [['completed', false]], spent: [0.6] }],
  ])(
    'as it is being sent, or after, %s',
    async (_, set, cancels, expected) => {
      for (const sent of [false, true]) {
        Object.assign(platform, FRESH)
        const answer = Promise.withResolvers<void>()
        const id = await add('picture')
        if (!sent) platform.held = answer.promise
        await kernel.run([id])
        await soon(async () => expect((await kernel.session()).runs[0]).toMatchObject({ phase: sent ? '生成中' : '提交中' }))
        await soon(async () => expect(platform.orders).toBe(1))
        Object.assign(platform, set)
        await kernel.cancel(id)
        answer.resolve()
        await over()
        const { spent, ...rest } = await left(id)
        expect({ cancels: platform.cancels, ...rest, spent: spent.slice(-1) }).toEqual({
          cancels,
          ...expected,
          spent: expected.spent.map((a) => (sent ? 2 * a : a)),
        })
        for (const request of await open()) await kernel.dismissRequest(request.id)
      }
    },
    60_000,
  )

  it('as it is being sent, whose answer never comes, may still cost money, which only the person can dismiss', async () => {
    const id = await add('picture')
    const answer = Promise.withResolvers<void>()
    platform.held = answer.promise
    await kernel.run([id])
    await soon(async () => expect(platform.orders).toBe(1))
    await kernel.cancel(id)
    server.closeAllConnections()
    await over()
    expect(await left(id)).toEqual({ results: 0, open: [['stopped', false]], spent: [] })
    await kernel.close()
    await start()
    const [request] = await open()
    await kernel.dismissRequest(request!.id)
    expect(await open()).toEqual([])
    answer.resolve()
  }, 60_000)

  it('whose card was deleted keeps its job at the platform, and gets the result once the deletion is undone', async () => {
    platform.takesCancel = false
    const id = await ordered('picture')
    expect(await kernel.execute({ command: 'node.delete', args: { ids: [id] } })).toMatchObject({ ok: true })
    await soon(async () => expect(await open()).toMatchObject([{ status: 'stopped', homeless: true }]))
    platform.says = 'completed'
    const [request] = await open()
    expect(await kernel.checkRequest(request!.id)).toBe('completed')
    expect(await open()).toMatchObject([{ status: 'stopped', homeless: true }])
    await kernel.undo()
    expect(await kernel.checkRequest(request!.id)).toBe('completed')
    await soon(async () => expect(await open()).toMatchObject([{ status: 'completed' }]))
    expect(await left(id)).toMatchObject({ results: 1, spent: [0.6] })
  }, 60_000)

  it('whose result the platform no longer has is paid for, as the list says', async () => {
    Object.assign(platform, { takesCancel: false, made: 404 })
    const id = await ordered('picture')
    await kernel.cancel(id)
    await soon(async () => expect(await open()).toMatchObject([{ status: 'stopped' }]))
    platform.says = 'completed'
    await kernel.checkRequest((await open())[0]!.id)
    await soon(async () => expect(await left(id)).toEqual({ results: 0, open: [['expired', false]], spent: [0.6] }))
  }, 60_000)

  it('whose job the platform finished all the same gets its result when the person asks the platform, not shown in place of another', async () => {
    const id = await add('picture')
    platform.says = 'completed'
    await kernel.run([id])
    await arrived('picture', id)
    platform.says = 'running'
    platform.takesCancel = false
    await kernel.run([id])
    await soon(async () => expect((await kernel.session()).runs[0]).toMatchObject({ phase: '生成中' }))
    await kernel.cancel(id)
    await over()
    const [request] = await open()
    expect(await kernel.checkRequest(request!.id)).toBe('running')
    platform.says = 'completed'
    expect(await kernel.checkRequest(request!.id)).toBe('completed')
    await soon(async () => expect(await open()).toMatchObject([{ status: 'completed' }]))
    expect({ current: (await card(id)).current, orders: platform.orders, spent: (await left(id)).spent }).toEqual({
      current: 0,
      orders: 2,
      spent: [1.2],
    })
  }, 60_000)
})

it.each<[string, string, number, number | undefined]>([
  ['at what its plugin said', 'P', 1, 0.6],
  ['at what its model costs now when its plugin said nothing', 'S', 1, 0.6],
  ['however large that is when nobody knows its price', 'U', 100, undefined],
])(
  'a job called off that its platform goes on with holds the budget until the person dismisses it, %s',
  async (_, by, amount, cost) => {
    await kernel.savePreferences({ ...(await kernel.session()).preferences, budget: { amount, currency: 'USD' } })
    platform.takesCancel = false
    const id = await ordered('picture', by)
    await kernel.cancel(id)
    await soon(async () => expect((await open()).map((r) => [r.status, r.cost?.amount])).toEqual([['stopped', cost]]))
    // Nobody is at a page to say yes to going past it.
    await expect(kernel.run([await add('picture')])).rejects.toThrow('未生成：需要确认花费')
    await kernel.dismissRequest((await open())[0]!.id)
    await ordered('picture')
    expect(platform.orders).toBe(2)
  },
  60_000,
)

it('waits again for the job an edit step lost with no room left in the budget, as it costs nothing more', async () => {
  const id = await ordered('step')
  platform.drops = Infinity
  await lost(id)
  Object.assign(platform, { drops: 0, says: 'completed' })
  const budget = { amount: 0.6, currency: 'USD' }
  await kernel.savePreferences({ ...(await kernel.session()).preferences, budget })
  await kernel.runSteps(id)
  await arrived('step', id)
  expect(platform.orders).toBe(1)
}, 60_000)

it('running a picture again waits for the job it lost, whatever its last run came to, and orders another only as asked', async () => {
  const id = await ordered('picture')
  platform.drops = Infinity
  await lost(id)
  Object.assign(platform, { drops: 0, says: 'completed' })
  await kernel.run([id])
  await arrived('picture', id)
  platform.says = 'running'
  await kernel.run([id])
  await soon(async () => expect((await kernel.session()).runs[0]).toMatchObject({ phase: '生成中' }))
  platform.drops = Infinity
  await lost(id)
  Object.assign(platform, { drops: 0, says: 'completed' })
  await kernel.cancel(id)
  await kernel.run([id], { anew: true })
  // The platform draws the same picture each time, which the card lists once, so what was paid tells of the third.
  await soon(async () => expect((await kernel.session()).spent).toEqual([{ amount: expect.closeTo(1.2), currency: 'USD' }]))
  expect({ orders: platform.orders, open: (await open()).map((r) => r.status) }).toEqual({ orders: 3, open: ['lost'] })
}, 60_000)

it('a run weighed at nothing, as it waits for a lost job, orders none when that job arrives before the person allows the rest', async () => {
  const id = await ordered('picture')
  platform.drops = Infinity
  const { id: request } = await lost(id)
  Object.assign(platform, { drops: 0, says: 'completed' })
  const other = await add('picture')
  await kernel.savePreferences({ ...(await kernel.session()).preferences, budget: { amount: 1, currency: 'USD' } })
  const scopes: Principal['scopes'] = ['view', 'edit', 'run', 'own']
  const principal: Principal = { id: 'owner', name: '我', kind: 'owner', scopes, createdAt: 0, expiresAt: null }
  const page = { principal, client: 'tab' }
  kernel.connect('tab', principal)
  const pressed = kernel.dispatch('run', [[id, other]], page)
  await soon(async () => expect((await kernel.session()).asks).toHaveLength(1))
  await kernel.reconnect(request)
  await arrived('picture', id)
  await kernel.dispatch('answerAsk', [(await kernel.session()).asks[0]!.id, { action: 'accept', values: {} }], page)
  await pressed
  await arrived('picture', other, 2)
}, 60_000)

it('says that a request whose answer never came may cost money, and orders it again only as the person asks', async () => {
  const id = await add('picture')
  platform.drops = 1
  await kernel.run([id])
  await soon(async () => expect(await open()).toMatchObject([{ status: 'unknown' }]))
  const [failed] = (await kernel.session()).runs
  expect(failed).toMatchObject({ state: 'failed', message: '不确定「云平台」是否收到了这次请求，可能会计费', interrupted: true })
  expect(platform.orders).toBe(1)
}, 60_000)

it('orders nothing while it cannot be written down', async () => {
  const id = await add('picture')
  const file = await runsFile()
  await rm(file, { force: true })
  await mkdir(join(file, 'in-the-way'), { recursive: true })
  await kernel.run([id])
  await soon(async () => expect((await kernel.session()).runs[0]).toMatchObject({ state: 'failed' }))
  expect((await kernel.session()).runs[0]).toMatchObject({ message: '任务记录无法保存，请求没有发出：检查磁盘空间后重试' })
  expect(platform.orders).toBe(0)
  await rm(file, { recursive: true })
}, 60_000)

it('an edit step whose second picture was refused orders only that one when it runs again', async () => {
  const id = await add('step', 2)
  platform.says = 'completed'
  platform.refuses = 2
  await kernel.runSteps(id)
  await soon(async () => expect((await kernel.session()).runs[0]).toMatchObject({ state: 'failed' }))
  expect((await kernel.session()).spent).toEqual([{ amount: 0.6, currency: 'USD' }])
  await kernel.runSteps(id)
  await soon(async () => expect((await card(id)).outputs['s']?.variants).toHaveLength(2))
  expect({ orders: platform.orders, spent: (await kernel.session()).spent }).toEqual({
    orders: 3,
    spent: [{ amount: 1.2, currency: 'USD' }],
  })
}, 60_000)

it.each([
  ['goes on', false],
  ['is called off when the person cancels it as the app starts', true],
])(
  'a video version 0.1 left at the platform, with no more than its state, %s',
  async (_, cancelled) => {
    const id = await add('video')
    const { document, project } = await kernel.session()
    await kernel.close()
    const { recipe } = readImage(document.nodes[id])!
    const kept = await KeptRuns.open(KeptRuns.fileOf(join(dir, 'data'), project.dir), () => undefined)
    const job = { node: id, recipe: recipe!, inputs: [] }
    await kept.set({ job, results: [], index: 0, sent: true, state: { operation: 'video', job: { id: 'old' } } })
    if (!cancelled) platform.says = 'completed'
    await start()
    if (cancelled) await kernel.cancel(id)
    await soon(async () => {
      const { runs } = await kernel.session()
      expect({ runs, open: await open(), cancels: platform.cancels }).toEqual({ runs: [], open: [], cancels: cancelled ? 1 : 0 })
      expect((await card(id)).results).toHaveLength(cancelled ? 0 : 1)
    })
    expect(platform.orders).toBe(0)
  },
  60_000,
)
