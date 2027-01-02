import { readFileSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { json as readJson } from 'node:stream/consumers'
import { fileURLToPath } from 'node:url'
import { API_VERSION } from '@picreation/plugin-api'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { encodePng, mp4, png } from '@picreation/provider-kit/testing'
import type { ShellMessage } from './cli'
import { GatewayLink } from './gatewayLink'
import { createKernel, type Kernel, type KernelOptions } from './kernel'
import { KeptRuns } from './keptRuns'
import { Project } from './project'
import { agent, modern } from './mcp/testing'
import { Starting } from './backend'
import { PaidRequests } from './paid'
import { PluginError } from './pluginHost'
import { PluginGone } from './runs'
import type { Principal } from './shared/auth'
import type { Work } from './shared/admin'
import { leftOf, type OpenRequest, type Session } from './shared/api'
import { IMAGE, readImage, type ImageParams, type Recipe } from './shared/image'
import { priceOf, type ShownPlaces, type ShownPrice } from './shared/places'
import { defaultSettings } from './shared/prefs'
import { resultsOf } from './shared/steps'
import { newPictureRecipe } from './shared/standing'
import { callOf, type StepCheck } from './shared/steps'

/** A platform that keeps jobs: it counts what it is ordered and how often it is told to cancel, and answers as a test sets it. */
const platform = {
  orders: 0,
  cancels: 0,
  /** Where every job stands. */
  says: 'running' as 'running' | 'completed' | 'cancelled' | 'garbled',
  /** How often it was asked where a job stands. */
  looks: 0,
  /** Hears of each look at a job, before it is answered. */
  looked: (): void => undefined,
  /** How many of the next looks at a job end the plugin's process. */
  crashes: 0,
  /** It ends a job it is asked to. */
  takesCancel: true,
  /** How many of the next requests lose their connection before an answer. */
  drops: 0,
  /** The order it refuses, counting from 1. */
  refuses: 0,
  /** Each picture it makes is another file than the one before, as a real platform's are. */
  differs: false,
  /** The job it never finishes, by its number. */
  stuck: 0,
  /** The status it answers with when asked for what a job made. */
  made: 200,
  /** The status it answers with at the address of what a job made; 0 while its answer holds the file itself. */
  file: 0,
  /** What its answer that a job is done, or that it failed, says was charged. */
  charged: undefined as number | undefined,
  /** Its answers hold no picture. */
  empty: false,
  /** It says the number of the job it took. */
  numbers: true,
  /** It knows the jobs it took. */
  knows: true,
  /** The side of the pictures it makes. */
  side: 64,
  /** What it waits for before it answers an order, or gives a file. */
  held: Promise.resolve(),
}
const FRESH = { ...platform }

/**
 * The plugin of that platform. Its waits take a thousandth of their time, but for those of 14 s, which bound an answer:
 * no look at a job (`max`) waits that long. It sends for model S without a word, as a plugin made before `sending` was,
 * model U has no price, model Q answers with the picture itself, or its address, with no job to ask about,
 * model M asks for an edit by the size of the picture, R charges for references too, and the others `amount` each.
 */
const plugin = (url: string, amount = 0.6) => `
const { setTimeout } = globalThis
globalThis.setTimeout = (fn, ms, ...args) => setTimeout(fn, ms >= 1000 && ms <= 30000 && ms !== 14000 ? ms / 1000 : ms, ...args)
const make = (operation) => ({ operation })
const once = (inputs = {}) => ({
  submit: { url: 'once', json: { prompt: '{{prompt}}', ...inputs } },
  outputs: { list: 'outputs[]', base64: 'data', url: 'url' },
  cost: [{ path: 'response.charged', rate: 1 }],
})
const price = [{ amount: ${amount} }]
const silent = (cloud) => ({ ...cloud, generate: (r, job) => cloud.generate(r, r.model === 's' ? { ...job, sending: undefined } : job) })
export const activate = (context) => context.backends.register(silent(context.providers.define({
  schemaVersion: 1, id: 'cloud', baseUrl: '${url}', auth: { header: 'x-key', value: 'k' }, currency: 'USD',
  models: [
    { id: 'p', name: 'P', tiers: ['standard'], price, uses: { 'text-to-image': make('picture'), 'instruct-edit': make('picture') } },
    { id: 'v', name: 'V', tiers: ['standard'], price, uses: { 'text-to-video': make('video') } },
    { id: 's', name: 'S', tiers: ['standard'], price, uses: { 'text-to-image': make('picture') } },
    { id: 'u', name: 'U', tiers: ['standard'], unpriced: true, uses: { 'text-to-image': make('picture'), 'instruct-edit': make('picture') } },
    { id: 'm', name: 'M', tiers: ['standard'], price: [{ amount: 0.04, per: 'megapixel' }], uses: { 'instruct-edit': make('picture') } },
    { id: 'q', name: 'Q', tiers: ['standard'], price, uses: { 'text-to-image': make('once'), 'instruct-edit': make('once') } },
    { id: 'r', name: 'R', tiers: ['standard'], price: [{ amount: 0.13 }], inputPrice: 0.05, uses: { 'text-to-image': make('once'), references: make('reference') } },
  ],
  operations: { once: once(), reference: once({ images: [{ $each: 'references', do: '{{item.base64}}' }] }), ...Object.fromEntries(['picture', 'video'].map((kind) => [kind, {
    submit: { url: 'jobs', json: { prompt: '{{prompt}}' } },
    job: { id: 'id' },
    poll: { call: { url: 'jobs/{{job.id}}' }, max: 10, status: 'status', done: ['completed'], failed: ['cancelled'] },
    result: { url: 'made/' + kind },
    cancel: { method: 'PUT', url: 'jobs/{{job.id}}/cancel' },
    outputs: { list: 'outputs[]', base64: 'data', url: 'url' },
    cost: [{ path: 'response.charged', rate: 1 }],
  }])) },
}, { response: (_, answer) => answer?.status === 'crash' ? process.exit(1) : answer?.status === 'garbled' ? JSON.parse('<html>') : answer })))
`

let dir: string
let server: Server
let kernel: Kernel
/** Writes the platform's plugin, which asks `amount` for a picture once its process starts. */
const writePlugin = (amount?: number) =>
  writeFile(join(dir, 'plugins', 'cloud', 'host.mjs'), plugin(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, amount))

const start = async (options: Pick<KernelOptions, 'principalHeader' | 'people' | 'gateway' | 'sampleBoard'> = {}) => {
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
  let [jobs, pictures] = [0, 0]
  server = createServer((req, res) => {
    const answer = (json: unknown, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(json))
    }
    const [, of, id = '', verb] = (req.url ?? '').split('/')
    const { side } = platform
    const differing = () => encodePng(new Uint8Array(side * side * 4).fill(200 - ++pictures), side, side)
    const bytes = (video: boolean) => Buffer.from(video ? mp4() : platform.differs ? differing() : png(side, side))
    const made = (video = false) => ({
      ...(platform.charged === undefined ? {} : { charged: platform.charged }),
      outputs: platform.empty
        ? []
        : [platform.file ? { url: `http://${req.headers.host}/file/${id}` } : { data: bytes(video).toString('base64') }],
    })
    if (req.method === 'POST') platform.orders++
    const order = platform.orders
    if (platform.drops > 0) {
      platform.drops--
      req.destroy()
    } else if (req.method === 'POST')
      void platform.held.then(() => {
        if (order === platform.refuses) answer({ error: 'no' }, 400)
        else answer(of === 'once' ? made() : platform.numbers ? { id: `j${++jobs}` } : { queued: true })
      })
    else if (verb === 'cancel') {
      platform.cancels++
      if (platform.takesCancel) cancelled.add(id)
      answer({})
    } else if (of === 'file') {
      void platform.held.then(() => {
        res.writeHead(platform.file)
        res.end(bytes(id === 'video'))
      })
    } else if (of === 'made' && platform.made !== 200) answer({ error: 'no' }, platform.made)
    else if (of === 'made') answer(made(id === 'video'))
    else if (!platform.knows) answer({ error: 'no such job' }, 404)
    else {
      platform.looks++
      platform.looked()
      const crashes = platform.crashes > 0
      if (crashes) platform.crashes--
      answer({
        ...(platform.charged === undefined ? {} : { charged: platform.charged }),
        status: crashes ? 'crash' : cancelled.has(id) ? 'cancelled' : id === `j${platform.stuck}` ? 'running' : platform.says,
      })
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
  await writePlugin()
  await start()
})

afterEach(async () => {
  await kernel.close()
  vi.unstubAllEnvs()
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
  await rm(dir, { recursive: true, force: true })
})

const usd = (amount: number) => ({ amount, currency: 'USD' })
const soon = (check: () => Promise<void>) => vi.waitFor(check, { timeout: 15_000, interval: 20 })
const open = async (): Promise<OpenRequest[]> => (await kernel.session()).openRequests ?? []
const card = async (id: string) => readImage((await kernel.session()).document.nodes[id])!

/** What the platform makes: a card's picture or video, or the picture of its edit step. */
type Thing = 'picture' | 'video' | 'step'

/** Resolves once the platform's plugin runs. */
const ready = () =>
  soon(async () => {
    const { backend, plugins } = await kernel.session()
    expect(backend.models).toHaveLength(7)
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

/** Where the page says edit steps go, and what they ask there, once `checks` answered. */
const shownOf = (checks: StepCheck[]): ShownPlaces =>
  Object.fromEntries(checks.flatMap(({ id, shown, costs }) => (shown ? [[id, { places: shown, cost: costs }]] : [])))
/** Runs the edit steps of card `id` as its page does, which shows their price first; `again` runs the one it has for more results. */
const runSteps = async (id: string, again?: true) =>
  kernel.runSteps(id, again && 's', { ...(again ? { again } : {}), shown: shownOf(await kernel.checkSteps(id)) })
/** What the run button of card `id` says: what making each picture still to come costs, or nothing where that is not known. */
const saidOf = async (id: string): Promise<ShownPrice> => {
  const run = (await kernel.session()).runs.find((r) => r.node === id)
  const { recipe } = await card(id)
  return priceOf(recipe!, leftOf(run, recipe!.count), await kernel.check(id).catch(() => ({})))
}
/** Makes card `id` as its page does, which shows its price first. */
const make = async (id: string, options: Parameters<Kernel['run']>[1] = {}) =>
  kernel.run([id], { prices: { [id]: await saidOf(id) }, ...options })
const run = (thing: Thing, id: string) => (thing === 'step' ? runSteps(id) : make(id))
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
const arrived = (thing: Thing, id: string, times = 1, seen = () => kernel.session()) =>
  soon(async () => {
    const { document, runs, spent, openRequests = [] } = await seen()
    const p = readImage(document.nodes[id])!
    const there = thing === 'step' ? !!p.outputs['s'] : p.results.length > 0
    expect({ there, runs, openRequests, orders: platform.orders }).toEqual({ there: true, runs: [], openRequests: [], orders: times })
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
/** Resolves once the order the platform took is on disk. */
const orderKept = () => soon(async () => expect(await readFile(await runsFile(), 'utf8')).toContain('"status":"sent"'))
const failure = async () => (await kernel.session()).runs.find((r) => r.state === 'failed')

/** Has the project take no more files, until what it answers is called. */
async function noRoom(): Promise<() => Promise<void>> {
  const assets = join((await kernel.session()).project.dir, 'assets')
  await mkdir(assets, { recursive: true })
  await rename(assets, `${assets}-away`)
  await writeFile(assets, '')
  return async () => {
    await rm(assets)
    await rename(`${assets}-away`, assets)
  }
}

/** Orders a picture, holding the platform's answer until what comes with the card's id is called. */
async function asked(by?: string): Promise<{ id: string; answer: () => void }> {
  const { promise, resolve } = Promise.withResolvers<void>()
  platform.held = promise
  const id = await add('picture', 1, by)
  await make(id)
  await soon(async () => expect(platform.orders).toBe(1))
  return { id, answer: resolve }
}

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
      'when its plugin fails over what the platform answers, in words of no use to a person, once the person reconnects',
      async (id) => {
        platform.says = 'garbled'
        const { id: request } = await lost(id)
        // Never 请重试: what the platform makes of it is not known here, and another order would be paid for again.
        expect(await failure()).toMatchObject({
          message: '无法确认「云平台」的任务状态，任务可能已经完成并计费',
          detail: expect.stringContaining('Unexpected token'),
          request,
        })
        platform.says = 'completed'
        await kernel.reconnect(request)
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
        const back = await noRoom()
        platform.says = 'completed'
        const request = await lost(id)
        // It is paid for from then on, whatever becomes of it here.
        expect({ unfetched: request.unfetched, said: (await failure())?.message, spent: (await kernel.session()).spent }).toEqual({
          unfetched: true,
          said: expect.stringMatching(/^任务已完成并计费，但结果没有保存：/),
          spent: [{ amount: 0.6, currency: 'USD' }],
        })
        await back()
        await kernel.reconnect(request.id)
      },
    ],
    [
      'when its file is refused from the moment it is done, as by a proxy, once the person has it fetched again',
      async (id) => {
        Object.assign(platform, { file: 403, says: 'completed' })
        const { id: request, unfetched } = await lost(id)
        expect({ unfetched, spent: (await kernel.session()).spent }).toEqual({
          unfetched: true,
          spent: [{ amount: 0.6, currency: 'USD' }],
        })
        expect(await failure()).toMatchObject({
          message: '任务已完成并计费，但结果没有保存：平台没有提供结果文件，可能已过期：稍后取回结果，或在队列中移出列表',
          detail: expect.stringMatching(/^HTTP 403 from /),
          code: 'unfetched',
          request,
        })
        // Still refused the next time, it is there to be fetched once more, at no other cost.
        await kernel.reconnect(request)
        expect(await lost(id)).toMatchObject({ id: request, unfetched: true })
        platform.file = 200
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
        await soon(async () => expect(await failure()).toMatchObject({ message: '无法创建临时文件夹：检查磁盘空间后重新连接', request }))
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
        // Closing saves it once more, so there is room again only after.
        await kernel.close()
        await rm(file, { recursive: true })
        await rename(`${file}-away`, file)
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

describe('a platform that is done and gives nothing', () => {
  const seen = async () => {
    const { runs, spent, openRequests } = await kernel.session()
    return { said: runs.find((r) => r.state === 'failed')?.message, spent, open: openRequests }
  }
  /** What the ledger of the open project has of the requests, on disk. */
  const booked = async () =>
    (await readFile(join((await kernel.session()).project.dir, 'agent', 'ledger.jsonl'), 'utf8').catch(() => ''))
      .split('\n')
      .flatMap((line) => (line ? (JSON.parse(line) as { cost: { amount: number }[] }).cost.map((c) => c.amount) : []))
  const CHARGED = '「云平台」已计费 US$0.20，但没有给出结果'
  const UNSURE = '「云平台」没有给出结果，可能已经计费'

  it.each(things)(
    'has a %s it charged for booked once at its price, over a restart too, and looks at the job again without another order',
    async (thing) => {
      Object.assign(platform, { empty: true, charged: 0.2 })
      const id = await ordered(thing)
      platform.says = 'completed'
      const { id: request, empty } = await lost(id)
      expect({ empty, ...(await seen()) }).toMatchObject({ empty: 'charged', said: CHARGED, spent: [usd(0.2)] })
      await kernel.close()
      await start()
      await ready()
      await kernel.reconnect(request)
      await soon(async () => expect((await failure())?.message).toBe(CHARGED))
      expect((await open())[0]).toMatchObject({ id: request, status: 'lost', empty: 'charged', cost: usd(0.2) })
      platform.empty = false
      await kernel.reconnect(request)
      await soon(async () => expect(await seen()).toEqual({ said: undefined, spent: [usd(0.2)], open: [] }))
      await soon(async () => expect({ booked: await booked(), orders: platform.orders }).toEqual({ booked: [0.2], orders: 1 }))
    },
    60_000,
  )

  it('has what it says later that it charged above that put down as a line of its own, once', async () => {
    Object.assign(platform, { empty: true, charged: 0.2 })
    const id = await ordered('picture')
    platform.says = 'completed'
    const { id: request } = await lost(id)
    platform.charged = 0.35
    await kernel.reconnect(request)
    await soon(async () => expect((await seen()).said).toBe('「云平台」已计费 US$0.35，但没有给出结果'))
    await kernel.close()
    await start()
    await ready()
    platform.empty = false
    await kernel.reconnect(request)
    await soon(async () => expect(await seen()).toEqual({ said: undefined, spent: [usd(0.35)], open: [] }))
    await soon(async () => expect(await booked()).toEqual([0.2, 0.15]))
  }, 60_000)

  it('has the rest put down as a picture comes that costs more than was said before', async () => {
    Object.assign(platform, { empty: true, charged: 0.2 })
    const id = await ordered('picture')
    platform.says = 'completed'
    const { id: request } = await lost(id)
    Object.assign(platform, { empty: false, charged: 0.35 })
    await kernel.reconnect(request)
    await soon(async () => expect(await seen()).toEqual({ said: undefined, spent: [usd(0.35)], open: [] }))
    await soon(async () => expect(await booked()).toEqual([0.2, 0.15]))
  }, 60_000)

  it('says nothing of money for a free model, and lets go of its request', async () => {
    await kernel.close()
    await writePlugin(0)
    await start()
    platform.empty = true
    await ordered('picture')
    platform.says = 'completed'
    await soon(async () => expect(await seen()).toEqual({ said: '平台没有返回结果', spent: [], open: [] }))
  }, 60_000)

  it('has what it was doing as the app closed booked once, at the next start', async () => {
    Object.assign(platform, { empty: true, charged: 0.2 })
    const id = await ordered('picture')
    await orderKept()
    await kernel.close()
    platform.says = 'completed'
    await start()
    expect(await lost(id)).toMatchObject({ empty: 'charged' })
    await soon(async () => expect({ booked: await booked(), orders: platform.orders }).toEqual({ booked: [0.2], orders: 1 }))
  }, 60_000)

  it.each(things)(
    'leaves a %s it names no charge for open as one that may be charged for',
    async (thing) => {
      platform.empty = true
      const id = await ordered(thing)
      platform.says = 'completed'
      expect(await lost(id)).toMatchObject({ empty: 'unsure', cost: usd(0.6) })
      expect(await seen()).toMatchObject({ said: UNSURE, spent: [] })
    },
    60_000,
  )

  it.each<[string, number | undefined, object, number[]]>([
    ['charged for', 0.2, { said: CHARGED, open: [] }, [0.2]],
    ['naming no charge', undefined, { said: UNSURE, open: [{ status: 'unknown', empty: 'unsure' }] }, []],
    ['charged nothing for', 0, { said: '平台没有返回结果', open: [] }, []],
  ])(
    'tells of a request %s, which it answers with no job to look at',
    async (_, charged, told, cost) => {
      Object.assign(platform, { empty: true, charged })
      await make(await add('picture', 1, 'Q'))
      await soon(async () => expect(await seen()).toMatchObject(told))
      await soon(async () => expect(await booked()).toEqual(cost))
    },
    60_000,
  )

  it.each<[string, number | undefined, string, number[]]>([
    ['charges for', 0.2, `${CHARGED}。平台任务失败：cancelled`, [0.2]],
    ['names no charge for', undefined, '平台任务失败：cancelled', []],
    ['charges nothing for', 0, '平台任务失败：cancelled', []],
  ])(
    'and fails a job it %s leaves none open',
    async (_, charged, said, cost) => {
      platform.charged = charged
      await ordered('picture')
      platform.says = 'cancelled'
      await soon(async () => expect(await seen()).toMatchObject({ said, open: [] }))
      await soon(async () => expect(await booked()).toEqual(cost))
    },
    60_000,
  )

  it('is told of on the list, with what it charged, when the person had called the job off', async () => {
    platform.charged = 0.2
    const id = await ordered('picture')
    await kernel.cancel(id)
    await soon(async () =>
      expect(await seen()).toMatchObject({ spent: [usd(0.2)], open: [{ status: 'expired', empty: 'charged', cost: usd(0.2) }] }),
    )
  }, 60_000)
})

it.each(things)(
  'a %s whose job its platform does not know any more stays listed as one that may be charged for, and arrives if it does again',
  async (thing) => {
    const id = await ordered(thing)
    platform.knows = false
    await soon(async () => expect((await failure())?.message).toBe('「云平台」已找不到这个任务，可能已经计费'))
    const [request] = await open()
    expect(request).toMatchObject({ status: 'unknown', missing: true, checkable: true, cost: { amount: 0.6, currency: 'USD' } })
    expect(await kernel.checkRequest(request!.id)).toBe('unknown')
    expect(await open()).toEqual([request])
    Object.assign(platform, { knows: true, says: 'completed' })
    expect(await kernel.checkRequest(request!.id)).toBe('completed')
    await arrived(thing, id)
  },
  60_000,
)

describe('a job one person of a server lost at the platform', () => {
  /** A page of member `id`, by the name 小`id`. */
  const as = (id: string) => {
    const scopes: Principal['scopes'] = ['view', 'edit', 'run']
    const device = { id: `d-${id}`, name: id, kind: 'browser' as const }
    const own = { id, account: id, accountName: `小${id}`, root: join(dir, 'people', id), device }
    const principal: Principal = { ...own, name: id, kind: 'person', scopes, createdAt: 0, expiresAt: null }
    kernel.connect(id, principal)
    const call = (name: string, args: unknown[] = []) => kernel.dispatch(name, args, { principal, client: id })
    return { call, seen: () => call('session') as Promise<Session> }
  }
  /** Has ann lose the job of a `thing` on a server, which `tells` its kernel what the gateway does. */
  const lostOn = async (thing: Thing) => {
    await kernel.close()
    const listeners: ((message: ShellMessage) => void)[] = []
    const tell = (message: ShellMessage) => listeners.forEach((listener) => listener(message))
    const people = { owner: 'bob', members: ['ann'] }
    const gateway = new GatewayLink(
      (report) => {
        if (report.type !== 'ask') return
        const value = report.ask.op === 'people' ? structuredClone(people) : {}
        queueMicrotask(() => tell({ type: 'answer', id: report.id, value }))
      },
      (listener) => listeners.push(listener),
    )
    await start({ principalHeader: true, people: join(dir, 'people'), gateway })
    const id = await add(thing)
    const [ann, bob] = [as('ann'), as('bob')]
    const run = async (page: typeof ann) =>
      thing === 'step'
        ? page.call('runSteps', [id, null, { shown: shownOf((await page.call('checkSteps', [id])) as StepCheck[]) }])
        : page.call('run', [[id], { prices: { [id]: await saidOf(id) } }])
    await run(ann)
    await soon(async () => expect((await ann.seen()).runs[0]).toMatchObject({ phase: '生成中' }))
    platform.drops = Infinity
    await soon(async () => expect((await ann.seen()).openRequests).toMatchObject([{ status: 'lost', reconnects: true }]))
    // Her run ends a moment after its job is lost, and a press on a card that still runs starts nothing.
    await soon(async () => expect((await ann.seen()).runs).toMatchObject([{ state: 'failed' }]))
    Object.assign(platform, { drops: 0, says: 'completed' })
    return { id, ann, bob, run, people, tell }
  }

  it.each(['picture', 'step'] as const)(
    'stays theirs as another runs the card of the %s, who is told whose it is and asked',
    async (thing) => {
      const { ann, bob, run } = await lostOn(thing)
      const answers = async (action: 'accept' | 'decline') => {
        const ran = run(bob).catch((error: Error) => error.message)
        await soon(async () => expect((await bob.seen()).asks).toMatchObject([{ title: '小ann 提交的任务还没有取回结果' }]))
        await bob.call('answerAsk', [(await bob.seen()).asks[0]!.id, { action, ...(action === 'accept' ? { values: {} } : {}) }])
        return ran
      }
      await answers('decline')
      expect({ runs: (await bob.seen()).runs, orders: platform.orders }).toMatchObject({ runs: [{ state: 'failed' }], orders: 1 })
      expect(await answers('accept')).not.toEqual(expect.any(String))
      await soon(async () => {
        const { runs, spent } = await bob.seen()
        expect({ runs, spent }).toEqual({ runs: [], spent: [{ amount: expect.closeTo(0.6), currency: 'USD' }] })
      })
      expect(platform.orders).toBe(2)
      expect((await ann.seen()).openRequests).toMatchObject([{ status: 'lost' }])
    },
    60_000,
  )

  it.each(['picture', 'step'] as const)(
    'is paid for though the %s it made finds the server’s disk full, which they are told, and is fetched for nothing once there is room',
    async (thing) => {
      const { id, ann } = await lostOn(thing)
      const full = Object.assign(new Error("ENOSPC: no space left on device, open '/srv/people/bob/x.png'"), { code: 'ENOSPC' })
      const stored = vi.spyOn(Project.prototype, 'putFile').mockRejectedValue(full)
      onTestFinished(() => stored.mockRestore())
      const [request] = (await ann.seen()).openRequests!
      await ann.call('reconnect', [request!.id])
      const message = '任务已完成并计费，但结果没有保存：服务器磁盘空间不足，请所有者腾出空间'
      await soon(async () => expect((await ann.seen()).runs).toMatchObject([{ state: 'failed', message }]))
      expect(await ann.seen()).toMatchObject({
        spent: [{ amount: 0.6 }],
        openRequests: [{ id: request!.id, unfetched: true, reconnects: true }],
      })
      stored.mockRestore()
      await ann.call('reconnect', [request!.id])
      await arrived(thing, id, 1, ann.seen)
    },
    60_000,
  )

  it('is waited for once when two of their windows ask for it, and is over for a third that asks once it came', async () => {
    const { id, ann } = await lostOn('picture')
    const [request] = (await ann.seen()).openRequests!
    platform.says = 'running'
    await ann.call('reconnect', [request!.id])
    await ann.call('reconnect', [request!.id])
    platform.says = 'completed'
    await soon(async () => expect((await card(id)).results).toHaveLength(1))
    await expect(ann.call('reconnect', [request!.id])).rejects.toThrow('这个任务已结束')
    expect(platform.orders).toBe(1)
  }, 60_000)

  it("is on the project owner's list once they may not open the project any more, who can only take it off", async () => {
    const { bob, people, tell } = await lostOn('picture')
    expect((await bob.seen()).openRequests).toEqual([])
    people.members = []
    tell({ type: 'revokeAccount', account: 'ann', closed: '账号已删除' })
    await soon(async () => expect((await bob.seen()).openRequests).toMatchObject([{ status: 'lost', by: '小ann' }]))
    const [request] = (await bob.seen()).openRequests!
    expect(request).not.toHaveProperty('reconnects')
    expect(request).not.toHaveProperty('checkable')
    await bob.call('dismissRequest', [request!.id])
    expect((await bob.seen()).openRequests).toEqual([])
  }, 60_000)
})

it('a job an older app wrote down without its price counts at what one costs once it is taken over', async () => {
  const id = await ordered('picture')
  const file = await runsFile()
  await kernel.close()
  const kept = await readFile(file, 'utf8')
  const without = kept.replace(/,?"cost":\{"amount":0\.6,"currency":"USD"\}/g, '')
  expect(without).not.toBe(kept)
  await writeFile(file, without)
  platform.drops = Infinity
  await start()
  expect(await lost(id)).toMatchObject({ cost: { amount: 0.6, currency: 'USD' } })
}, 60_000)

it('a picture that came with the answer to its request and cannot be stored is paid for, and its card says so', async () => {
  const back = await noRoom()
  await make(await add('picture', 1, 'Q'))
  const message = expect.stringMatching(/^任务已完成并计费，但结果没有保存：/)
  await soon(async () => expect(await failure()).toMatchObject({ code: 'expired', message }))
  expect({ open: await open(), spent: (await kernel.session()).spent }).toEqual({ open: [], spent: [{ amount: 0.6, currency: 'USD' }] })
  await back()
}, 60_000)

it.each([
  ['its platform refuses', 403, '平台没有提供结果文件，可能已过期：稍后取回结果，或在队列中移出列表'],
  ['cannot be reached', 500, '无法连接平台：检查网络或代理后取回结果'],
])(
  'a picture that came as an address that %s, with no job, is fetched later at no other cost',
  async (_, file, why) => {
    platform.file = file
    const id = await add('picture', 1, 'Q')
    await make(id)
    const { id: request, unfetched } = await lost(id)
    expect({ unfetched, said: (await failure())?.message, spent: (await kernel.session()).spent }).toEqual({
      unfetched: true,
      said: `任务已完成并计费，但结果没有保存：${why}`,
      spent: [{ amount: 0.6, currency: 'USD' }],
    })
    platform.file = 200
    await kernel.reconnect(request)
    await arrived('picture', id)
  },
  60_000,
)

it('what a picture cost is in the ledger again after the app quit while the disk of its project alone was full', async () => {
  const id = await ordered('picture')
  const back = await noRoom()
  const ledger = join((await kernel.session()).project.dir, 'agent', 'ledger.jsonl')
  await mkdir(ledger, { recursive: true })
  platform.says = 'completed'
  const { id: request } = await lost(id)
  await kernel.close()
  await back()
  await rm(ledger, { recursive: true })
  await start()
  await ready()
  expect((await kernel.session()).spent).toEqual([{ amount: 0.6, currency: 'USD' }])
  await kernel.reconnect(request)
  await arrived('picture', id)
}, 60_000)

it.each([
  ['nor its project’s file', true],
  ['alone, which has the picture in the project’s file', false],
])(
  'what a picture cost is put down once when the ledger could not be written before the app quit, %s',
  async (_, both) => {
    const id = await ordered('picture')
    await kernel.saved()
    const { dir: at } = (await kernel.session()).project
    const file = join(at, 'project.json')
    const ledger = join(at, 'agent', 'ledger.jsonl')
    await mkdir(ledger, { recursive: true })
    if (both) {
      await rename(file, `${file}-away`)
      await mkdir(join(file, 'in-the-way'), { recursive: true })
    }
    platform.says = 'completed'
    await soon(async () => expect({ made: (await card(id)).results.length, open: await open() }).toEqual({ made: 1, open: [] }))
    await kernel.close()
    await rm(ledger, { recursive: true })
    if (both) {
      await rm(file, { recursive: true })
      await rename(`${file}-away`, file)
    }
    await start()
    await arrived('picture', id)
  },
  60_000,
)

it('what the first of two pictures cost is put down when the ledger could not be written before the app quit on the second', async () => {
  Object.assign(platform, { says: 'completed', stuck: 2 })
  const id = await add('picture', 2)
  const ledger = join((await kernel.session()).project.dir, 'agent', 'ledger.jsonl')
  await mkdir(ledger, { recursive: true })
  await make(id)
  await soon(async () => expect(platform.orders).toBe(2))
  await kernel.close()
  await rm(ledger, { recursive: true })
  platform.stuck = 0
  await start()
  await arrived('picture', id, 2)
}, 60_000)

/** Has a picture paid for whose file its platform does not give yet: its card, its request, and the folder of its project. */
async function unfetched(): Promise<{ id: string; request: string; at: string }> {
  platform.file = 403
  const id = await add('picture', 1, 'Q')
  await make(id)
  const { id: request } = await lost(id)
  const { project, spent } = await kernel.session()
  expect(spent).toEqual([{ amount: 0.6, currency: 'USD' }])
  return { id, request, at: project.dir }
}

/** Deletes the project in `at` as a person does in their file manager, off the list too. */
async function deletedByHand(at: string): Promise<void> {
  await kernel.newProject()
  await kernel.forgetProject(at)
  await rm(at, { recursive: true })
}

it.each<[string, (at: string) => Promise<unknown>, number[]]>([
  [
    'a new project, once that one was deleted,',
    async (at) => {
      await kernel.newProject()
      await kernel.trashProject(at)
      await kernel.newProject()
    },
    [],
  ],
  ['a new project, once that one was deleted by hand,', (at) => deletedByHand(at).then(() => kernel.newProject()), []],
  [
    'a folder made anew by hand and opened',
    async (at) => {
      await deletedByHand(at)
      await mkdir(at)
      await kernel.openProject(at)
    },
    [],
  ],
  [
    'a project imported from the file of that one, whose costs it has,',
    async (at) => {
      const { path } = await kernel.exportProject({ folder: dir })
      await deletedByHand(at)
      await kernel.importProject({ path: path! })
    },
    [0.6],
  ],
])(
  '%s has no request of the project that was in its folder before, nor its costs',
  async (_, remake, spent) => {
    const { at } = await unfetched()
    await remake(at)
    const now = await kernel.session()
    expect([now.project.dir, now.openRequests, now.spent.map((c) => c.amount)]).toEqual([at, [], spent])
  },
  60_000,
)

it('a project deleted with a picture still to fetch has it to fetch once restored beside the one made in its place', async () => {
  const { id, request, at } = await unfetched()
  await kernel.newProject()
  const { batch } = await kernel.trashProject(at)
  await kernel.newProject()
  await kernel.restoreProject(batch)
  await kernel.openProject(`${at} 3`)
  expect(await open()).toMatchObject([{ id: request, node: id }])
  platform.file = 200
  await kernel.reconnect(request)
  await arrived('picture', id)
}, 60_000)

it('a project that lost its file alone still has the request for the picture it paid for', async () => {
  const { request, at } = await unfetched()
  await kernel.newProject()
  await kernel.forgetProject(at)
  await rm(join(at, 'project.json'))
  await kernel.openProject(at)
  expect(await open()).toMatchObject([{ id: request, homeless: true }])
}, 60_000)

it('an empty project is kept as the sample opens while the picture deleted from it may still cost money', async () => {
  const { path: sampleBoard } = await kernel.exportProject({ folder: dir })
  await kernel.close()
  await start({ sampleBoard: sampleBoard! })
  platform.takesCancel = false
  const id = await ordered('picture')
  await kernel.execute({ command: 'node.delete', args: { ids: [id] } })
  await soon(async () => expect(await open()).toMatchObject([{ status: 'stopped', homeless: true }]))
  const { dir: at } = (await kernel.session()).project
  await kernel.openSampleBoard()
  await kernel.openProject(at)
  expect(await open()).toMatchObject([{ status: 'stopped', homeless: true }])
}, 60_000)

it('what the first picture cost counts once with the list of requests of an earlier day and its line gone from the ledger', async () => {
  const { id, request, at } = await unfetched()
  const [file, earlier] = [await runsFile(), join(dir, 'earlier.json')]
  // The app quits only once the ledger has the entry. Asked for in vain once more, the request is written down without it.
  await kernel.close()
  await start()
  await ready()
  await kernel.reconnect(request)
  await lost(id)
  await soon(async () => expect(await readFile(file, 'utf8')).not.toContain('"due"'))
  await copyFile(file, earlier)
  platform.file = 200
  await kernel.reconnect(request)
  await arrived('picture', id)
  await kernel.close()
  await copyFile(earlier, file)
  await rm(join(at, 'agent', 'ledger.jsonl'))
  await start()
  expect((await kernel.session()).spent).toEqual([{ amount: 0.6, currency: 'USD' }])
}, 60_000)

it('a picture that came as an address, with no job, arrives though the project is closed before its file is there', async () => {
  const { id, answer } = await asked('Q')
  const { project } = await kernel.session()
  const { promise, resolve } = Promise.withResolvers<void>()
  Object.assign(platform, { file: 200, held: promise })
  answer()
  await soon(async () => expect((await kernel.session()).runs[0]).toMatchObject({ phase: '下载结果' }))
  await kernel.newProject()
  resolve()
  await kernel.openProject(project.dir)
  await arrived('picture', id)
}, 60_000)

it.each(things)(
  'a %s fetched once its platform asks another price is put down at the price it was sent at',
  async (thing) => {
    const id = await ordered(thing)
    await kernel.close()
    const host = join(dir, 'plugins', 'cloud', 'host.mjs')
    const before = await readFile(host, 'utf8')
    expect(before).toContain('amount: 0.6')
    await writeFile(host, before.replace('amount: 0.6', 'amount: 0.9'))
    platform.says = 'completed'
    await start()
    await arrived(thing, id)
  },
  60_000,
)

it('keeps a job the platform took while the list of requests could not be written, once that can be as the app quits', async () => {
  const { id, answer } = await asked()
  const file = await runsFile()
  await rename(file, `${file}-away`)
  await mkdir(join(file, 'in-the-way'), { recursive: true })
  answer()
  await soon(async () => expect((await kernel.session()).runs[0]).toMatchObject({ phase: '生成中' }))
  await rm(file, { recursive: true })
  await rename(`${file}-away`, file)
  await kernel.close()
  platform.says = 'completed'
  await start()
  await arrived('picture', id)
}, 60_000)

it.each(things)(
  'a %s that was paid for as the app was killed, before its request was written down as paid, is put down once',
  async (thing) => {
    const id = await ordered(thing)
    const files = [await runsFile(), join((await kernel.session()).project.dir, 'project.json')]
    for (const file of files) await copyFile(file, `${file}-killed`)
    expect(await readFile(files[0]!, 'utf8')).not.toContain('charged')
    platform.says = 'completed'
    await arrived(thing, id)
    await kernel.close()
    for (const file of files) await rename(`${file}-killed`, file)
    await start()
    // A step's job is gone on with only once its plugin is there, which a run before that would be in the way of.
    await ready()
    if (thing === 'step') await run(thing, id)
    await arrived(thing, id)
  },
  60_000,
)

it('quits as soon as a picture asked for just before has come, which its card shows when the app starts again', async () => {
  const { id, answer } = await asked('Q')
  const since = performance.now()
  const closed = kernel.close()
  answer()
  await closed
  expect(performance.now() - since).toBeLessThan(10_000)
  await start()
  await arrived('picture', id)
}, 60_000)

describe('opening another project while a platform is still making a picture', () => {
  const scopes: Principal['scopes'] = ['view', 'edit', 'run', 'own']
  const principal: Principal = { id: 'owner', name: '我', kind: 'owner', scopes, createdAt: 0, expiresAt: null }
  const page = { principal, client: 'tab' }
  /** Orders a picture by model `by` and opens a new project from a page; answers what became of both. */
  const leaving = async (by: string) => {
    const { id, answer } = await asked(by)
    const { dir: from } = (await kernel.session()).project
    kernel.connect('tab', principal)
    const opened = kernel.dispatch('newProject', [], page).then(
      () => '',
      (error: Error) => error.message,
    )
    const question = async () => {
      await soon(async () => expect((await kernel.session()).asks).toMatchObject([{ title: '还有 1 个任务在等结果' }]))
      return (await kernel.session()).asks[0]!.id
    }
    const away = async () => (await kernel.session()).project.dir !== from
    return { id, answer, from, opened, question, away }
  }

  it('asks, and stays when the person would rather wait', async () => {
    const { id, answer, opened, question, away } = await leaving('Q')
    await kernel.dispatch('answerAsk', [await question(), { action: 'decline' }], page)
    expect({ said: await opened, away: await away() }).toEqual({ said: '没有切换项目：还有任务在等结果', away: false })
    answer()
    await arrived('picture', id)
  }, 60_000)

  it('goes on by itself once the picture is there', async () => {
    const { id, answer, from, opened, question, away } = await leaving('Q')
    await question()
    answer()
    expect({ said: await opened, away: await away(), asks: (await kernel.session()).asks }).toEqual({ said: '', away: true, asks: [] })
    await kernel.openProject(from)
    await arrived('picture', id)
  }, 60_000)

  it('goes on at once when the person says so, and then says that the picture may cost money', async () => {
    const { id, answer, from, opened, question } = await leaving('Q')
    await kernel.dispatch('answerAsk', [await question(), { action: 'accept', values: {} }], page)
    const since = performance.now()
    expect(await opened).toBe('')
    expect(performance.now() - since).toBeLessThan(10_000)
    await kernel.openProject(from)
    expect(await failure()).toMatchObject({ node: id, message: '已中断：平台可能已经计费' })
    answer()
  }, 60_000)

  it('asks nothing about a job the platform keeps', async () => {
    const { id, answer, from, opened, away } = await leaving('P')
    answer()
    expect({ said: await opened, away: await away() }).toEqual({ said: '', away: true })
    platform.says = 'completed'
    await kernel.openProject(from)
    await arrived('picture', id)
  }, 60_000)
})

it.each<[string, string, Partial<typeof platform>, string, number, number | null]>([
  ['lost', 'no budget', { stuck: 3 }, '已生成 3 张，第 4 张未生成', 4, null],
  ['lost', 'no more in the budget', { stuck: 3 }, '已生成 3 张，第 4 张未生成', 4, 2.4],
  ['refused', 'no budget', { refuses: 3 }, '已生成 2 张，第 3 张失败：平台拒绝了请求（状态码 400）', 5, null],
  ['refused', 'no more in the budget', { refuses: 3 }, '已生成 2 张，第 3 张失败：平台拒绝了请求（状态码 400）', 5, 2.4],
])(
  'a run of four pictures whose third was %s says which were not made, and makes and pays for those alone as it runs again, with %s',
  async (_, __, trouble, message, orders, amount) => {
    const budget = amount === null ? null : { amount, currency: 'USD' }
    await kernel.savePreferences({ ...(await kernel.session()).preferences, budget })
    const id = await add('picture', 4)
    Object.assign(platform, { says: 'completed', ...trouble })
    await make(id)
    if (platform.stuck) {
      await vi.waitUntil(() => platform.orders === 3, { timeout: 15_000 })
      platform.drops = Infinity
      const { id: request } = await lost(id)
      Object.assign(platform, { drops: 0, stuck: 0 })
      await kernel.reconnect(request)
    }
    await soon(async () => expect((await failure())?.message).toBe(message))
    // Nobody is at a page to say yes to more than the budget has left, which the pictures not made yet are.
    await make(id)
    await soon(async () => expect((await kernel.session()).runs).toEqual([]))
    const { spent } = await kernel.session()
    expect({ orders: platform.orders, spent }).toEqual({ orders, spent: [{ amount: expect.closeTo(2.4), currency: 'USD' }] })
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
  await runSteps(id)
  await soon(async () => expect(platform.orders).toBe(2))
  await kernel.cancel(id)
  await soon(async () => expect((await kernel.session()).runs).toEqual([]))
  expect((await open()).map((r) => [r.id, r.reconnects])).toEqual([[request, undefined]])
  await told('黄昏')
  platform.says = 'completed'
  await runSteps(id)
  await soon(async () => expect((await card(id)).outputs['s']).toBeDefined())
  expect({ open: await open(), orders: platform.orders }).toEqual({ open: [], orders: 2 })
}, 60_000)

it.each<[string, Partial<Recipe>, boolean]>([
  ['whose words it did not send', { prompt: '森林' }, true],
  ['whose guidance it sent', { cfg: 9 }, false],
])(
  'a lost job of an edit step, with the recipe of its card changed since, %s, is waited for: %#',
  async (_, change, waits) => {
    const id = await add('step')
    const { recipe } = await card(await add('picture'))
    const set = (params: Partial<ImageParams>) => kernel.execute({ command: 'node.setParams', args: { id, params } })
    await set({ recipe })
    await kernel.savePreferences({ ...(await kernel.session()).preferences, budget: { amount: 1, currency: 'USD' } })
    await runSteps(id)
    await soon(async () => expect((await kernel.session()).runs[0]).toMatchObject({ phase: '生成中' }))
    platform.drops = Infinity
    await lost(id)
    Object.assign(platform, { drops: 0, says: 'completed' })
    await set({ recipe: { ...recipe!, ...change } })
    expect((await open()).map((r) => !!r.reconnects)).toEqual([waits])
    if (!waits) return
    // Nobody is at a page to say yes to more than the budget has left.
    await runSteps(id)
    await arrived('step', id)
  },
  60_000,
)

it('a picture changed since its job was lost says that what the job makes is of what it asked for then', async () => {
  const id = await ordered('picture')
  platform.drops = Infinity
  await lost(id)
  const outdated = async () => (await open()).map((r) => r.outdated)
  const before = await outdated()
  const { recipe } = await card(id)
  await kernel.execute({ command: 'node.setParams', args: { id, params: { recipe: { ...recipe!, prompt: '森林' } } } })
  expect({ before, after: await outdated() }).toEqual({ before: [undefined], after: [true] })
}, 60_000)

it('quitting ends a request the platform answers with the picture itself, and not one it keeps a job for', async () => {
  const ended = async () => ((await kernel.admin('work', [])) as Work).ended
  await ordered('video')
  const kept = await ended()
  const { promise, resolve } = Promise.withResolvers<void>()
  platform.held = promise
  await make(await add('picture', 1, 'Q'))
  await soon(async () => expect(platform.orders).toBe(2))
  expect({ kept, answered: await ended() }).toEqual({ kept: { runs: 0, billed: false }, answered: { runs: 1, billed: true } })
  resolve()
}, 60_000)

it('an edit step the app was killed on as its request left says so on its card once the app starts again', async () => {
  const id = await add('step')
  const answer = Promise.withResolvers<void>()
  platform.held = answer.promise
  await runSteps(id)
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
  expect(await failure()).toMatchObject({ message: '已中断：平台可能已经计费' })
  answer.resolve()
}, 60_000)

it.each<[string, (id: string) => Promise<void>, string, string, number]>([
  [
    'whose request may have arrived',
    async (id) => {
      platform.drops = 1
      await make(id)
    },
    'cannot be asked about',
    'unknown',
    0,
  ],
  [
    'whose job went on though called off',
    async (id) => {
      platform.takesCancel = false
      await make(id)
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

it('an agent runs the edit steps of a card whose picture may have been ordered, and not again a step that may have been', async () => {
  const mcp = { fetch: (request: Request, by: Principal) => kernel.mcp(request, by) }
  const by = agent(['view', 'edit', 'run'], { allowance: { amount: 5, currency: 'USD' } })
  const tool = async (name: string, args: object) => (await modern(mcp, by, 'tools/call', { name, arguments: args })).body.result
  const steps = () => tool('generate', { items, what: 'steps' })
  const id = await add('step')
  const { recipe } = await card(await add('picture'))
  await kernel.execute({ command: 'node.setParams', args: { id, params: { name: '黄昏', recipe } } })
  platform.drops = 1
  await make(id)
  await soon(async () => expect(await open()).toMatchObject([{ status: 'unknown', kind: 'generate' }]))
  await soon(async () => expect(await failure()).toBeDefined())
  const items = /p\d+(?= 「黄昏」)/.exec(JSON.stringify(await tool('find_items', {})))
  platform.drops = 1
  expect(await steps()).not.toMatchObject({ isError: true })
  await soon(async () => expect(await open()).toMatchObject([{ kind: 'generate' }, { status: 'unknown', kind: 'steps', step: 's' }]))
  await soon(async () => expect(await failure()).toMatchObject({ kind: 'steps' }))
  expect(await steps()).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/^Not started/) }] })
  expect(platform.orders).toBe(2)
}, 60_000)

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
    await make(ids[2]!)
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
        await make(id)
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
    await make(id)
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

  it('whose file is not to be had by then is paid for, and fetched as the platform is asked again', async () => {
    const id = await ordered('picture')
    const { promise, resolve } = Promise.withResolvers<void>()
    Object.assign(platform, { file: 403, held: promise, says: 'completed' })
    await soon(async () => expect((await kernel.session()).runs[0]).toMatchObject({ phase: '下载结果' }))
    await kernel.cancel(id)
    resolve()
    await soon(async () => expect(await left(id)).toEqual({ results: 0, open: [['stopped', true]], spent: [0.6] }))
    const [request] = await open()
    expect(request).toMatchObject({ unfetched: true })
    platform.file = 200
    await kernel.checkRequest(request!.id)
    await soon(async () => expect(await left(id)).toEqual({ results: 1, open: [['completed', false]], spent: [0.6] }))
  }, 60_000)

  it('whose job the platform finished all the same gets its result when the person asks the platform, not shown in place of another', async () => {
    const id = await add('picture')
    platform.says = 'completed'
    await make(id)
    await arrived('picture', id)
    platform.says = 'running'
    platform.takesCancel = false
    await make(id)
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
    platform.takesCancel = false
    const id = await ordered('picture', by)
    // Only now, as with a budget a price nobody knows is asked about before it is ordered.
    await kernel.savePreferences({ ...(await kernel.session()).preferences, budget: { amount, currency: 'USD' } })
    await kernel.cancel(id)
    await soon(async () => expect((await open()).map((r) => [r.status, r.cost?.amount])).toEqual([['stopped', cost]]))
    // Nobody is at a page to say yes to going past it.
    await expect(make(await add('picture'))).rejects.toThrow('未生成：需要确认花费')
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
  await runSteps(id)
  await arrived('step', id)
  expect(platform.orders).toBe(1)
}, 60_000)

it('waits again for the job of unknown price an edit step lost without asking anyone with a budget about it again', async () => {
  const id = await ordered('step', 'U')
  platform.drops = Infinity
  await lost(id)
  Object.assign(platform, { drops: 0, says: 'completed' })
  await kernel.savePreferences({ ...(await kernel.session()).preferences, budget: { amount: 9, currency: 'USD' } })
  await runSteps(id)
  await soon(async () => expect((await card(id)).outputs['s']).toBeDefined())
  expect({ asks: (await kernel.session()).asks, orders: platform.orders }).toEqual({ asks: [], orders: 1 })
}, 60_000)

it('waits again for the job an edit step lost although its platform asks more for one by now', async () => {
  const id = await ordered('step')
  platform.drops = Infinity
  const { id: request } = await lost(id)
  await kernel.close()
  const host = join(dir, 'plugins', 'cloud', 'host.mjs')
  await writeFile(host, (await readFile(host, 'utf8')).replace('amount: 0.6', 'amount: 0.9'))
  Object.assign(platform, { drops: 0, says: 'completed' })
  await start()
  await ready()
  await kernel.reconnect(request)
  await soon(async () => expect((await card(id)).outputs['s']).toBeDefined())
  expect({ open: await open(), orders: platform.orders }).toEqual({ open: [], orders: 1 })
}, 60_000)

it('running a picture again waits for the job it lost, whatever its last run came to, and orders another only as asked', async () => {
  const id = await ordered('picture')
  platform.drops = Infinity
  await lost(id)
  Object.assign(platform, { drops: 0, says: 'completed' })
  await make(id)
  await arrived('picture', id)
  platform.says = 'running'
  await make(id)
  await soon(async () => expect((await kernel.session()).runs[0]).toMatchObject({ phase: '生成中' }))
  platform.drops = Infinity
  await lost(id)
  Object.assign(platform, { drops: 0, says: 'completed' })
  await kernel.cancel(id)
  await make(id, { anew: true })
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
  const prices = { [id]: await saidOf(id), [other]: await saidOf(other) }
  const pressed = kernel.dispatch('run', [[id, other], { prices }], page)
  await soon(async () => expect((await kernel.session()).asks).toHaveLength(1))
  await kernel.reconnect(request)
  await arrived('picture', id)
  await kernel.dispatch('answerAsk', [(await kernel.session()).asks[0]!.id, { action: 'accept', values: {} }], page)
  await pressed
  await arrived('picture', other, 2)
}, 60_000)

it.each([
  ['its order is on its way', true],
  ['the platform makes it', false],
])(
  'a job runs on when the plugin of its edit step stops while %s, and the step takes what it made once that is back',
  async (_, early) => {
    const { promise, resolve } = Promise.withResolvers<void>()
    if (early) platform.held = promise
    const id = await add('step')
    await runSteps(id)
    await soon(async () => expect(early ? platform.orders : platform.looks).toBeGreaterThan(0))
    await kernel.enablePlugin('picreation.step-instruct', false)
    resolve()
    await lost(id)
    expect((await failure())?.message).toBe('插件已停止，「云平台」的任务可能已经完成并计费')
    platform.says = 'completed'
    await kernel.enablePlugin('picreation.step-instruct', true)
    await arrived('step', id)
    expect(platform.cancels).toBe(0)
  },
  60_000,
)

it('a step whose plugin stops while its order is on its way tells of no cost when the platform refuses that order', async () => {
  const { promise, resolve } = Promise.withResolvers<void>()
  Object.assign(platform, { held: promise, refuses: 1 })
  const id = await add('step')
  await runSteps(id)
  await soon(async () => expect(platform.orders).toBe(1))
  await kernel.enablePlugin('picreation.step-instruct', false)
  resolve()
  await soon(async () => expect(await failure()).toBeDefined())
  const failed = await failure()
  expect({ message: failed?.message, request: failed?.request, open: await open() }).toEqual({
    message: '插件已停止',
    request: undefined,
    open: [],
  })
}, 60_000)

it('a step whose plugin stops before the picture it paid for is there says that it is kept, and takes it as it runs again', async () => {
  const { promise, resolve } = Promise.withResolvers<void>()
  platform.held = promise
  const id = await add('step', 1, 'Q')
  await runSteps(id)
  await soon(async () => expect(platform.orders).toBe(1))
  await kernel.enablePlugin('picreation.step-instruct', false)
  resolve()
  await soon(async () => expect(await failure()).toBeDefined())
  expect((await failure())?.message).toBe('插件已停止。已生成的结果已保留，再次运行时直接使用')
  await kernel.enablePlugin('picreation.step-instruct', true)
  await ready()
  await runSteps(id)
  await arrived('step', id)
}, 60_000)

it.each([
  ['stopped', new PluginGone('「云平台」意外退出，正在重新启动')],
  ['is starting again', new Starting('正在启动「云平台」')],
])('a job whose plugin %s as it is asked for goes on by itself once that is back', async (_, error) => {
  const to = { backend: 'cloud', plugin: 'test.cloud', platform: '云平台' }
  const none = () => undefined
  const requests = new PaidRequests(await KeptRuns.open(join(dir, 'kept.json'), none), none, none, none, false)
  const known = { id: 'r1', status: 'lost' as const, at: 1, title: '生成', to, state: { id: 'j1' } }
  const ends = requests.follow({ title: '生成' }, to, undefined, new AbortController().signal, known).failed(error, error)
  expect(ends).toMatchObject({ message: '插件已停止，「云平台」的任务可能已经完成并计费', request: 'r1' })
  expect(requests.all()).toMatchObject([{ id: 'r1', status: 'lost', gone: true }])
})

it('keeps what a plugin that speaks no Chinese said of a request that may cost money', async () => {
  const to = { backend: 'cloud', plugin: 'test.cloud', platform: '云平台' }
  const none = () => undefined
  const requests = new PaidRequests(await KeptRuns.open(join(dir, 'kept.json'), none), none, none, none, false)
  const known = { id: 'r1', status: 'sending' as const, at: 1, title: '生成', to }
  const error = new PluginError('socket hang up', 'test.cloud', 'engine_error', [])
  const ends = requests.follow({ title: '生成' }, to, undefined, new AbortController().signal, known).failed(error, error)
  expect(ends).toMatchObject({ message: '不确定「云平台」是否收到了这次请求，可能会计费', detail: 'socket hang up', request: 'r1' })
})

it.each(['picture', 'step'] as const)(
  'has the number of a %s’s job on disk before the platform is asked about it',
  async (thing) => {
    const id = await add(thing)
    const file = await runsFile()
    const kept: string[] = []
    // A disk behind with its writes, so that the platform can answer again before the number is on it.
    const { keepPaid } = KeptRuns.prototype
    const slow = vi.spyOn(KeptRuns.prototype, 'keepPaid').mockImplementation(function (this: KeptRuns, request) {
      const { state, ...before } = request
      if (state !== undefined) for (let i = 0; i < 50; i++) void keepPaid.call(this, before)
      return keepPaid.call(this, request)
    })
    onTestFinished(() => slow.mockRestore())
    Object.assign(platform, { says: 'completed', looked: () => kept.push(readFileSync(file, 'utf8')) })
    await run(thing, id)
    await arrived(thing, id)
    expect(kept[0]).toContain('"job":{"id":"j1"}')
  },
  60_000,
)

it('says that a request whose answer never came may cost money, and orders it again only as the person asks', async () => {
  const id = await add('picture')
  platform.drops = 1
  await make(id)
  const message = '不确定「云平台」是否收到了这次请求，可能会计费'
  await soon(async () => expect((await kernel.session()).runs).toMatchObject([{ state: 'failed', message, interrupted: true }]))
  expect({ open: (await open()).map((r) => r.status), orders: platform.orders }).toEqual({ open: ['unknown'], orders: 1 })
}, 60_000)

it.each(['picture', 'step'] as const)(
  'a %s whose platform took the order without a number may cost money, and is neither waited for nor ordered again by itself',
  async (thing) => {
    const id = await add(thing)
    platform.numbers = false
    await run(thing, id)
    const message = '「云平台」没有给出任务编号，可能已经计费'
    const detail = 'no id in the answer to the request'
    await soon(async () => expect((await kernel.session()).runs).toMatchObject([{ state: 'failed', message, detail, interrupted: true }]))
    const [request] = await open()
    expect({ ...request, orders: platform.orders }).toMatchObject({ status: 'unknown', orders: 1 })
    expect([request?.reconnects, request?.checkable]).toEqual([undefined, undefined])
  },
  60_000,
)

it('orders nothing while it cannot be written down', async () => {
  const id = await add('picture')
  const file = await runsFile()
  await rm(file, { force: true })
  await mkdir(join(file, 'in-the-way'), { recursive: true })
  await make(id)
  await soon(async () => expect((await kernel.session()).runs[0]).toMatchObject({ state: 'failed' }))
  expect((await kernel.session()).runs[0]).toMatchObject({ message: '任务记录无法保存，请求没有发出：检查磁盘空间后重试' })
  expect(platform.orders).toBe(0)
  await rm(file, { recursive: true })
}, 60_000)

it('an edit step whose second picture was refused orders only that one when it runs again', async () => {
  const id = await add('step', 2)
  Object.assign(platform, { says: 'completed', refuses: 2, differs: true })
  await runSteps(id)
  await soon(async () => expect((await kernel.session()).runs[0]).toMatchObject({ state: 'failed' }))
  expect((await kernel.session()).spent).toEqual([{ amount: 0.6, currency: 'USD' }])
  await runSteps(id)
  await soon(async () => expect((await card(id)).outputs['s']?.variants).toHaveLength(2))
  expect({ orders: platform.orders, spent: (await kernel.session()).spent }).toEqual({
    orders: 3,
    spent: [{ amount: 1.2, currency: 'USD' }],
  })
}, 60_000)

it('runs of a step for more results each order their own, and one whose job was lost is waited for beside those there', async () => {
  const id = await add('step')
  const results = async () => resultsOf((await card(id)).outputs['s']).length
  Object.assign(platform, { says: 'completed', differs: true })
  for (const times of [1, 2]) {
    await runSteps(id, true)
    await arrived('step', id, times)
  }
  platform.says = 'running'
  await runSteps(id, true)
  await soon(async () => expect((await kernel.session()).runs).toMatchObject([{ state: 'running', phase: '生成中' }]))
  platform.drops = Infinity
  expect(await lost(id)).toMatchObject({ kind: 'steps', step: 's' })
  await offline(id)
  await arrived('step', id, 3)
  expect(await results()).toBe(3)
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

/** The ways a page starts edit steps: 全部更新, a tool's own button, 重试 and 改用 … run them, 生成 and 重新生成 after making the picture. */
const presses: Record<string, (id: string, shown: ShownPlaces | undefined) => Promise<unknown>> = {
  'the steps alone': (id, shown) => kernel.runSteps(id, null, shown && { shown }),
  'the steps up to one': (id, shown) => kernel.runSteps(id, 's', shown && { shown }),
  'the picture with its steps': (id, shown) => make(id, shown && { shown: { [id]: shown } }),
}
it.each(Object.keys(presses).flatMap((press) => ['chosen for the step', 'the app takes for it'].map((model) => [press, model])))(
  'a press that runs %s, on a model %s, pays for a step only where its price was shown',
  async (press, model) => {
    platform.says = 'completed'
    const id = await add('picture')
    const { recipe } = await card(id)
    const settings = { instruction: '黄昏', mask: null, model: model === 'chosen for the step' ? recipe!.model : '', seed: null, count: 1 }
    const steps = [{ id: 's', on: true, kind: 'picreation.step-instruct:instruct', version: 1, settings }]
    const results = [{ asset: await kernel.importImage(png(64, 64)), width: 64, height: 64 }]
    expect(await kernel.execute({ command: 'node.setParams', args: { id, params: { results, steps } } })).toMatchObject({ ok: true })
    const shown = shownOf(await kernel.checkSteps(id))
    const lower = structuredClone(shown)
    lower['s']!.cost = [{ amount: 0.3, currency: 'USD' }]
    for (const place of Object.values(lower['s']!.places)) place!.paid!.cost!.amount = 0.3
    // Making the picture is paid each time, as the person pressed that at its own price.
    const picture = press === 'the picture with its steps' ? 1 : 0
    const orders: number[] = []
    for (const places of [undefined, lower]) {
      await presses[press]!(id, places)
      await soon(async () => {
        const retry = { cost: { amount: 0.6, currency: 'USD' } }
        expect((await kernel.session()).runs).toMatchObject([{ state: 'failed', kind: 'steps', step: { id: 's' }, retry }])
        expect(platform.orders).toBe(picture * (orders.length + 1))
      })
      orders.push(platform.orders)
    }
    await presses[press]!(id, shown)
    await soon(async () => expect((await card(id)).outputs['s']).toBeDefined())
    expect([...orders, platform.orders]).toEqual([picture, 2 * picture, 3 * picture + 1])
  },
  60_000,
)

/** The app is killed as the request that is out leaves, and starts again. */
async function killed() {
  const file = await runsFile()
  await copyFile(file, `${file}-killed`)
  server.closeAllConnections()
  await kernel.close()
  await rename(`${file}-killed`, file)
  await start()
  await ready()
}

const orderedOne = () => soon(async () => expect(platform.orders).toBe(1))

it.each([
  ['its other pictures and its edit step', 3, 3, { kind: 'generate', partial: { made: 1, of: 3 } }],
  ['its edit step', 1, 1, { kind: 'steps' }],
])(
  'the picture on order as the app was killed is fetched, and %s wait for the person, weighed at the price shown',
  async (_, count, left, rest) => {
    const id = await add('picture', count)
    const steps = [{ ...edit((await card(id)).recipe!.model), on: true }]
    expect(await kernel.execute({ command: 'node.setParams', args: { id, params: { steps } } })).toMatchObject({ ok: true })
    await make(id, { shown: { [id]: shownOf(await kernel.checkSteps(id, { anew: true })) } })
    await orderKept()
    await killed()
    platform.says = 'completed'
    const cost = { amount: expect.closeTo(0.6 * left), currency: 'USD' }
    const waits = async () => {
      const { runs, spent } = await kernel.session()
      expect({ runs, spent }).toMatchObject({
        runs: [{ node: id, state: 'queued', paused: true, ...rest, cost }],
        spent: [{ amount: 0.6 }],
      })
      expect([(await card(id)).results.length, platform.orders]).toEqual([1, 1])
    }
    await soon(waits)
    const budget = async (amount: number) =>
      kernel.savePreferences({ ...(await kernel.session()).preferences, budget: { amount, currency: 'USD' } })
    // Nobody is at a page to say yes to more than the budget has left.
    await budget(0.6 * left + 0.5)
    await expect(kernel.continueRuns([id])).rejects.toThrow('未继续：需要确认花费')
    await waits()
    await budget(0.6 * left + 0.6)
    await kernel.continueRuns([id])
    await soon(async () => expect((await kernel.session()).runs).toEqual([]))
    expect([Object.keys((await card(id)).outputs), platform.orders]).toEqual([['s'], left + 1])
  },
  60_000,
)
/** An edit by model M, which asks US$0.04 for one picture of 1024 × 1024. */
const edit = (model: string, id = 's', count = 1) => ({
  id,
  on: true,
  kind: 'picreation.step-instruct:instruct',
  version: 1,
  settings: { instruction: '黄昏', mask: null, model, seed: null, count },
})

type Change = (set: (params: object) => Promise<unknown>, model: string, id: string) => Promise<unknown>
it.each<[string, { press: string; before?: Change; during?: Change; stops: [string, number, number]; then: [string[], number] }]>([
  [
    'the picture was to be made larger',
    {
      press: 'the picture with its steps',
      before: async (set, _, id) => {
        platform.side = 2048
        await set({ recipe: { ...(await card(id)).recipe!, width: 2048, height: 2048 } })
      },
      stops: ['s', 4, 1],
      then: [['s'], 2],
    },
  ],
  [
    '数量 was raised while the picture was made',
    {
      press: 'the picture with its steps',
      during: (set, model) => set({ steps: [edit(model, 's', 4)] }),
      stops: ['s', 4, 1],
      then: [['s'], 5],
    },
  ],
  [
    'a step was added before the one pressed',
    {
      press: 'the steps up to one',
      before: (set, model) => set({ steps: [edit(model, 'added'), edit(model)] }),
      stops: ['added', 1, 0],
      then: [['added'], 1],
    },
  ],
  [
    'the app was killed as its request left, another step after it',
    {
      press: 'the steps up to one',
      before: (set, model) => set({ steps: [edit(model), edit(model, 'after')] }),
      during: killed,
      stops: ['s', 0, 1],
      then: [['s'], 2],
    },
  ],
])(
  'a press whose price was shown before %s pays for nothing else until it is pressed again',
  async (_, { press, before, during, stops, then }) => {
    Object.assign(platform, { says: 'completed', side: 1024 })
    const id = await add('picture')
    const model = (await kernel.session()).backend.models.find((m) => m.name === 'M')!.id
    const set = async (params: object) =>
      expect(await kernel.execute({ command: 'node.setParams', args: { id, params } })).toMatchObject({ ok: true })
    await set({
      recipe: { ...(await card(id)).recipe!, width: 1024, height: 1024 },
      results: [{ asset: await kernel.importImage(png(1024, 1024)), width: 1024, height: 1024 }],
      steps: [edit(model)],
    })
    const shown = shownOf(await kernel.checkSteps(id))
    await before?.(set, model, id)
    const answer = Promise.withResolvers<void>()
    if (during) platform.held = answer.promise
    await presses[press]!(id, shown)
    if (during) await orderedOne()
    await during?.(set, model, id)
    answer.resolve()
    let failed: Awaited<ReturnType<typeof failure>>
    await soon(async () => expect((failed = await failure())).toBeDefined())
    if (failed?.state !== 'failed' || !failed.step) throw new Error('stopped on no step')
    const { step, retry, until } = failed
    expect([step.id, (retry?.cost?.amount ?? 0) / 0.04, platform.orders]).toEqual(stops)
    // As the page's button does: at the price it names, that step; else what the failed run was to go up to.
    const offered = retry && { [step.id]: { places: retry.places, cost: [retry.cost!] } }
    await kernel.runSteps(id, offered ? step.id : (until ?? null), { shown: { ...shownOf(await kernel.checkSteps(id)), ...offered } })
    await soon(async () => {
      expect((await kernel.session()).runs).toEqual([])
      expect([Object.keys((await card(id)).outputs), platform.orders]).toEqual(then)
    })
  },
  60_000,
)

it('a step after one whose file came out larger than planned runs at once, at the price its button names', async () => {
  Object.assign(platform, { says: 'completed', side: 1536 })
  const id = await add('picture')
  const model = (await kernel.session()).backend.models.find((m) => m.name === 'M')!.id
  const [input, larger] = [await kernel.importImage(png(1024, 1024)), await kernel.importImage(png(1536, 1536))]
  const params = {
    results: [{ asset: input, width: 1024, height: 1024 }],
    steps: [edit(model, 'first'), edit(model)],
    outputs: { first: { asset: larger, width: 1536, height: 1536, made: { input, step: callOf(edit(model, 'first')), seed: 1 } } },
  }
  expect(await kernel.execute({ command: 'node.setParams', args: { id, params } })).toMatchObject({ ok: true })
  const checks = await kernel.checkSteps(id)
  await kernel.runSteps(id, 's', { shown: shownOf(checks) })
  await soon(async () => expect((await card(id)).outputs['s']).toBeDefined())
  expect({ asked: checks[1]?.costs, orders: platform.orders }).toEqual({ asked: [{ amount: 0.09, currency: 'USD' }], orders: 1 })
}, 60_000)

it('a run that makes the picture larger pays for its edit step at once where the price of that size was shown', async () => {
  Object.assign(platform, { says: 'completed', side: 2048 })
  const id = await add('picture')
  const model = (await kernel.session()).backend.models.find((m) => m.name === 'M')!.id
  const params = {
    recipe: { ...(await card(id)).recipe!, width: 2048, height: 2048 },
    results: [{ asset: await kernel.importImage(png(1024, 1024)), width: 1024, height: 1024 }],
    steps: [edit(model)],
  }
  expect(await kernel.execute({ command: 'node.setParams', args: { id, params } })).toMatchObject({ ok: true })
  const checks = await kernel.checkSteps(id, { anew: true })
  await make(id, { shown: { [id]: shownOf(checks) } })
  await soon(async () => expect((await card(id)).outputs['s']).toBeDefined())
  expect({ asked: checks[0]?.costs, orders: platform.orders }).toEqual({ asked: [{ amount: 0.16, currency: 'USD' }], orders: 2 })
}, 60_000)

it('the quote, budget and ledger count the reference once for each picture ordered', async () => {
  const from = { node: await add('step'), port: 'image' }
  const id = await add('picture', 2, 'R')
  const args = { from, to: { node: id, port: 'reference' } }
  expect(await kernel.execute({ command: 'edge.connect', args })).toMatchObject({ ok: true })
  expect(await saidOf(id)).toEqual({ cost: usd(0.36) })

  const { preferences } = await kernel.session()
  await kernel.savePreferences({ ...preferences, budget: usd(0.31) })
  await expect(make(id)).rejects.toThrow('未生成：需要确认花费')
  expect(platform.orders).toBe(0)

  const orders: Promise<unknown>[] = []
  server.on('request', (req) => {
    if (req.method === 'POST') orders.push(readJson(req))
  })
  platform.differs = true
  await kernel.savePreferences({ ...preferences, budget: usd(0.36) })
  await make(id)
  await soon(async () => expect(await kernel.session()).toMatchObject({ runs: [], spent: [usd(0.36)] }))
  expect((await card(id)).results).toHaveLength(2)
  expect(platform.orders).toBe(2)
  const sent = { images: [Buffer.from(png(64, 64)).toString('base64')] }
  expect(await Promise.all(orders)).toMatchObject([sent, sent])
}, 60_000)

/** What the press on a picture said it costs, for one of model P at US$0.6 each, and what is changed before or after it. */
it.each<[string, { said?: ShownPrice; count?: number; budget?: number; stops: [string, number] }]>([
  ['whose 数量 was raised', { said: { cost: usd(0.6) }, count: 4, stops: ['重试约 US$2.40。运行前显示的是 US$0.60', 2.4] }],
  ['whose price was not shown', { stops: ['重试约 US$0.60。运行前未显示价格', 0.6] }],
  [
    'that would be past the budget besides',
    { said: { cost: usd(0.6) }, count: 4, budget: 1, stops: ['重试约 US$2.40。运行前显示的是 US$0.60', 2.4] },
  ],
])(
  'a press on a picture %s orders nothing until it is pressed at the price it names',
  async (_, { said, count = 1, budget, stops }) => {
    platform.says = 'completed'
    const id = await add('picture', count)
    const { preferences } = await kernel.session()
    if (budget) await kernel.savePreferences({ ...preferences, budget: usd(budget) })
    await kernel.run([id], said && { prices: { [id]: said } })
    await soon(async () => {
      const [failed] = (await kernel.session()).runs
      expect(failed).toMatchObject({ state: 'failed', kind: 'generate', message: stops[0], retry: { cost: usd(stops[1]) } })
    })
    expect(platform.orders).toBe(0)
    await kernel.savePreferences({ ...preferences, budget: null })
    await kernel.run([id], { prices: { [id]: { cost: usd(stops[1]) } } })
    await soon(async () => expect((await kernel.session()).runs).toEqual([]))
    expect(platform.orders).toBe(count)
  },
  60_000,
)

it('a picture pressed as its platform’s plugin stops waits for it, and orders nothing at the price it comes back with', async () => {
  const [first, id] = [await add('picture'), await add('picture')]
  await make(first)
  await soon(async () => expect(platform.orders).toBe(1))
  const said = await saidOf(id)
  await writePlugin(5)
  platform.crashes = 1
  await soon(async () => expect((await kernel.session()).backend.models).toEqual([]))
  await kernel.run([id], { prices: { [id]: said } })
  await soon(async () => {
    const run = (await kernel.session()).runs.find((r) => r.node === id)
    expect(run).toMatchObject({ state: 'failed', message: '重试约 US$5.00。运行前显示的是 US$0.60', retry: { cost: usd(5) } })
  })
  expect(platform.orders).toBe(1)
}, 60_000)

it('a grid agreed to as one that named no price orders nothing until its one 重试, which names what all of it costs, is pressed', async () => {
  platform.says = 'completed'
  const ids = [await add('picture'), await add('picture')]
  const { recipe } = await card(ids[0]!)
  const { grant } = await kernel.run([], { planned: ids.map((on) => ({ on, recipe: recipe! })) })
  await kernel.run(ids, { grant: grant! })
  let failed: Awaited<ReturnType<typeof failure>>
  await soon(async () => {
    expect((failed = await failure())).toMatchObject({ message: '2 张未生成，共约 US$1.20。运行前未显示价格' })
    expect((await kernel.session()).runs).toHaveLength(1)
  })
  expect(platform.orders).toBe(0)
  await kernel.run(ids, { prices: failed?.state === 'failed' ? (failed.retry?.all ?? {}) : {} })
  await soon(async () => expect((await kernel.session()).runs).toEqual([]))
  expect(platform.orders).toBe(2)
}, 60_000)

it('a picture that is only being written is priced by the platform its model runs on, as its card’s button is', async () => {
  const id = await add('picture')
  const { recipe } = await card(id)
  expect(await kernel.checkNew(recipe!, [])).toEqual(await kernel.check(id))
}, 60_000)
