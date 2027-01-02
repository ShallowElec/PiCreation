import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type * as Colab from '../colab/cli'
import { ColabCli, ColabCommandError, type ColabCliOptions } from '../colab/cli'
import { colabLogin } from '../colab/login'
import { Commands, failed, SAID } from '../colab/testing'
import { createKernel, type Kernel } from '../kernel'
import { loadSharp } from '../loadSharp'
import type { KernelParts } from '../parts'
import { pictureLabel } from '../shared/aiLabel'
import { freshness, IMAGE, ownRecipe, readImage, remakesSame } from '../shared/image'
import type { ColabPreview, ColabStatus } from '../shared/calls/colab'
import { shownSettings } from '../shared/recipe'
import { defaultSettings } from '../shared/prefs'
import { KernelError, type CallContext } from '../shared/rpc'
import { newPictureRecipe } from '../shared/standing'
import { TEXT } from '../shared/text'
import { SpendGate } from '../spend'
import { colabRoutes } from './colab'

// The kernel's tasks run on the stand-in of the CLI, whatever is installed.
const cli = vi.hoisted(() => ({}) as { commands: Commands })
vi.mock('../colab/login', () => ({ colabLogin: vi.fn() }))
vi.mock('../colab/cli', async (importOriginal) => {
  const actual = await importOriginal<typeof Colab>()
  return {
    ...actual,
    ColabCli: class extends actual.ColabCli {
      constructor(options: ColabCliOptions) {
        super({ ...options, runner: { run: (...args) => cli.commands.run(...args) } })
      }
    },
  }
})

let folder: string
let kernel: Kernel
let node: string
let asset: string
/** What a task comes to, unless `onCli` has it run on `cli.commands`. */
const execute = vi.fn<ColabCli['execute']>()
let onCli: () => void
/** Adds a picture with a result, which can be a task's base image, or one with a recipe and none. */
let make: (source: boolean) => Promise<string>

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'picreation-colab-'))
  vi.spyOn(ColabCli.prototype, 'add').mockResolvedValue({ available: true, version: '0.8.1', authorization: 'unknown' })
  execute.mockReset()
  const spied = vi.spyOn(ColabCli.prototype, 'execute').mockImplementation(execute)
  onCli = () => spied.mockRestore()
  cli.commands = new Commands()
  kernel = await createKernel({ dataDir: join(folder, 'data'), projectsDir: join(folder, 'projects'), version: '1.0', fakeBackend: true })
  const sharp = await loadSharp()
  const file = await sharp({ create: { width: 16, height: 32, channels: 4, background: '#115599' } })
    .withMetadata()
    .png()
    .toBuffer()
  asset = await kernel.importImage(file)
  const recipe = newPictureRecipe(defaultSettings([]), (await kernel.session()).backend, '海上的灯')
  make = async (source) => {
    const result = await kernel.execute({
      command: 'node.create',
      args: {
        type: IMAGE,
        position: { x: source ? 0 : 500, y: 0 },
        params: {
          name: source ? '港口' : '灯塔',
          recipe: source ? null : { ...recipe, negative: '不要发送', seed: 42 },
          results: source ? [{ asset, width: 16, height: 32 }] : [],
          current: 0,
          size: 170,
          steps: [],
          outputs: {},
        },
      },
    })
    if (!result.ok) throw new Error(result.message)
    return (result.result as { id: string }).id
  }
  await make(true)
  node = await make(false)
})
afterEach(async () => {
  vi.useRealTimers()
  await kernel.close()
  vi.restoreAllMocks()
  await rm(folder, { recursive: true, force: true })
})

/** The record of a task whose kernel ended in the middle of it. */
const RECORD = {
  version: 1,
  id: 'unconfirmed',
  session: 'picreation-unconfirmed-abc',
  account: '',
  phase: 'running',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '',
}

/** Leaves `text` as the record of task `id`, as a kernel that ended in the middle of it does. */
async function recorded(id: string, text: string) {
  const records = join(folder, 'data', 'colab', 'records')
  await mkdir(records, { recursive: true })
  await writeFile(join(records, `${id}.json`), text)
}

function ended() {
  return new Promise<void>((resolve) => {
    const off = kernel.on('runs', (runs) => {
      if (!runs.some((r) => r.node === node && r.state !== 'failed')) {
        off()
        resolve()
      }
    })
  })
}

/** What `colabStatus` answers once `is` holds of it, asked again only when the kernel says that it changed. */
const colabOnce = (is: (status: ColabStatus) => boolean) =>
  new Promise<ColabStatus>((resolve, reject) => {
    const ask = () =>
      kernel.colabStatus(false).then((status) => {
        if (!is(status)) return
        off()
        resolve(status)
      }, reject)
    const off = kernel.on('colab', () => void ask())
    void ask()
  })

/** Starts a task on the stand-in of the CLI, and answers its id once it holds its GPU and uploads. */
async function uploading() {
  onCli()
  await kernel.colabConfigure('GPU')
  const { id } = await kernel.colabPreview(node, asset)
  const begun = new Promise<void>((resolve) => {
    cli.commands.on.upload = (go) => {
      resolve()
      return go()
    }
  })
  await kernel.colabGenerate(id)
  await begun
  return id
}

it('sends a login question only to its initiating page and never puts its answer in Colab status', async () => {
  const principal = {
    id: 'owner',
    name: 'Owner',
    kind: 'owner',
    scopes: ['view', 'edit', 'own', 'admin'],
    createdAt: 1,
    expiresAt: null,
  } as const
  const page = { client: 'local', principal: { ...principal, scopes: [...principal.scopes] } }
  const disconnect = kernel.connect(page.client, page.principal)
  const url = 'https://accounts.google.com/o/oauth2/auth'
  vi.mocked(colabLogin).mockImplementationOnce(async (challenge, signal) => {
    const answer = await challenge(url, signal)
    if (answer !== 'test-answer') throw new Error('wrong answer')
  })
  const question = Promise.withResolvers<string>()
  const off = kernel.on('asks', (list) => {
    const ask = list[0]
    if (ask?.origin.kind === 'login') question.resolve(ask.id)
  })
  const login = kernel.dispatch('colabLogin', [], page)
  try {
    const id = await question.promise
    const reply = [id, { action: 'accept', values: { code: 'test-answer' } }]
    await expect(kernel.dispatch('answerAsk', reply, { ...page, client: 'another' })).rejects.toMatchObject({ code: 'refused' })
    await kernel.dispatch('answerAsk', reply, page)
    const status = await login
    expect(status).toMatchObject({ added: true, cli: 'ready', account: { email: cli.commands.account } })
    expect(JSON.stringify(status)).not.toContain('test-answer')
    expect(cli.commands.actions).not.toContain('new')
  } finally {
    off()
    disconnect()
  }
})

it.each([
  ['colabLogin', []],
  ['colabRefresh', []],
  ['colabBind', ['vm']],
  ['colabReserve', [{ gpu: 'A100' }]],
] as const)('leaves %s to a person at the local desktop', async (name, args) => {
  await expect(kernel.dispatch(name, args, { remote: true })).rejects.toMatchObject({ code: 'forbidden' })
  const agent = { actor: 'external:tools', grant: vi.fn(), spend: vi.fn() } as const
  await expect(kernel.dispatch(name, args, { agent })).rejects.toMatchObject({ code: 'forbidden' })
  expect(cli.commands.calls).toEqual([])
})

it('unbinds rather than stopping a named session and never sends an old preview to another VM', async () => {
  onCli()
  await kernel.colabConfigure('GPU')
  cli.commands.running.push({ endpoint: 'gpu-t4-s-1', name: 'studio', account: cli.commands.account, variant: 'GPU', gpu: 'T4' })
  const listed = await kernel.colabRefresh()
  const id = listed.account!.sessions[0]!.id
  const bound = await kernel.colabBind(id)
  expect(bound).toMatchObject({ vm: { name: 'studio', owned: false }, held: [], busy: false })
  const preview = await kernel.colabPreview(node, asset)
  expect(preview.vm?.id).toBe(id)
  await expect(kernel.colabRelease(id)).rejects.toThrow('解绑')
  await kernel.colabBind(null)
  await expect(kernel.colabGenerate(preview.id)).rejects.toMatchObject({ code: 'conflict' })
  expect(cli.commands.actions.filter((a) => ['new', 'stop', 'upload'].includes(a))).toEqual([])
  expect(cli.commands.running).toHaveLength(1)
})

it('cancels an appointment before it can allocate or send the confirmed picture', async () => {
  onCli()
  await kernel.colabConfigure('GPU')
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  const startAt = Date.now() + 60_000
  const { id } = await kernel.colabPreview(node, asset, { gpu: 'L4', startAt })
  await kernel.colabGenerate(id)
  const status = await colabOnce((s) => s.waiting?.nextAt === startAt)
  expect(status.held).toEqual([{ id, waiting: true }])
  expect(status.waiting).toMatchObject({ kind: 'task', gpu: 'L4', attempt: 0 })
  await kernel.colabRelease(id)
  await vi.advanceTimersByTimeAsync(60_001)
  expect(cli.commands.actions).not.toContain('new')
  expect((await kernel.colabStatus(false)).held).toEqual([])
})

it('lets the desktop cancel a reservation even while the CLI is still identifying the account', async () => {
  await kernel.colabConfigure('GPU')
  const checking = Promise.withResolvers<void>()
  cli.commands.on.whoami = () => {
    checking.resolve()
    return new Promise(() => undefined)
  }
  const reservation = kernel.colabReserve({ gpu: 'L4' }).catch((error: unknown) => error)
  await checking.promise
  const { held } = await kernel.colabStatus(false)
  expect(held).toMatchObject([{ waiting: true }])
  const stopped = await kernel.colabRelease(held[0]!.id)
  expect(stopped.held).toEqual([])
  expect(await reservation).toBeInstanceOf(Error)
  expect(cli.commands.actions).not.toContain('new')
})

it('never sends an edited prompt to a scheduled VM under an earlier confirmation', async () => {
  onCli()
  await kernel.colabConfigure('GPU')
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  const startAt = Date.now() + 60_000
  const { id } = await kernel.colabPreview(node, asset, { gpu: 'A100', startAt })
  const done = ended()
  await kernel.colabGenerate(id)
  await colabOnce((s) => s.waiting?.nextAt === startAt)
  const recipe = readImage((await kernel.session()).document.nodes[node])?.recipe
  const outcome = await kernel.execute({
    command: 'node.setParams',
    args: { id: node, params: { recipe: { ...recipe, prompt: '日出' } } },
  })
  expect(outcome.ok).toBe(true)
  await vi.advanceTimersByTimeAsync(60_000)
  await done
  expect(cli.commands.actions).not.toContain('new')
  expect(cli.commands.actions).not.toContain('upload')
})

it('rechecks the account before a scheduled reservation and never allocates on the replacement account', async () => {
  await kernel.colabConfigure('GPU')
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  const startAt = Date.now() + 60_000
  const scheduled = await kernel.colabReserve({ gpu: 'T4', startAt })
  expect(scheduled.waiting).toMatchObject({ kind: 'reserve', nextAt: startAt })
  await expect(kernel.colabReserve({ gpu: 'T4' })).rejects.toMatchObject({ code: 'conflict' })
  cli.commands.account = 'other@example.com'
  await vi.advanceTimersByTimeAsync(60_001)
  const status = await colabOnce((s) => !s.busy)
  expect(status.failure).toContain('账号')
  expect(cli.commands.actions).not.toContain('new')
})

it('reuses a reserved VM and gives it back ten idle minutes after the task', async () => {
  onCli()
  await kernel.colabConfigure('GPU')
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  await kernel.colabReserve({ gpu: 'T4' })
  const bound = await colabOnce((s) => !!s.vm && !s.busy)
  expect(bound.held).toMatchObject([{ reserved: true, id: bound.vm?.id }])
  await vi.advanceTimersByTimeAsync(9 * 60_000)
  const { id } = await kernel.colabPreview(node, asset)
  const done = ended()
  await kernel.colabGenerate(id)
  await done
  const { document } = await kernel.session()
  expect(readImage(document.nodes[node])?.results).toHaveLength(1)
  expect(cli.commands.actions.filter((a) => a === 'new')).toHaveLength(1)
  await vi.advanceTimersByTimeAsync(10 * 60_000 - 1)
  expect(cli.commands.running).toHaveLength(1)
  await vi.advanceTimersByTimeAsync(1)
  await colabOnce((s) => !s.held.length)
  expect(cli.commands.running).toHaveLength(0)
})

it('keeps late arrivals under the quit guard until cancellation actually returns the GPU', async () => {
  await kernel.colabConfigure('GPU')
  const requested = Promise.withResolvers<void>()
  const arriving = Promise.withResolvers<void>()
  cli.commands.on.new = async (go) => {
    requested.resolve()
    await arriving.promise
    return go()
  }
  const { held } = await kernel.colabReserve({ gpu: 'T4' })
  await requested.promise
  const id = held[0]!.id
  const cancel = kernel.colabRelease(id)
  const releasing = await colabOnce((s) => !s.waiting && !!s.held[0]?.releasing)
  const leaving = kernel.colabRelease(id)
  arriving.resolve()
  await Promise.all([cancel, leaving])
  expect(releasing.held).toMatchObject([{ id, releasing: true, waiting: true }])
  expect(cli.commands.actions.filter((action) => action === 'stop')).toHaveLength(1)
  expect(cli.commands.running).toEqual([])
})

it('counts the time spent verifying a reserved VM against both release deadlines', async () => {
  await kernel.colabConfigure('GPU')
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  const checking = Promise.withResolvers<void>()
  const verified = Promise.withResolvers<void>()
  cli.commands.on.status = async (go) => {
    checking.resolve()
    await verified.promise
    return go()
  }
  const since = Date.now()
  await kernel.colabReserve({ gpu: 'T4' })
  await checking.promise
  await vi.advanceTimersByTimeAsync(45_000)
  verified.resolve()
  const { vm } = await colabOnce((s) => !!s.vm && !s.busy)
  expect(vm).toMatchObject({ idleAt: since + 600_000, expiresAt: since + 3_600_000 })
  await vi.advanceTimersByTimeAsync(555_000)
  await colabOnce((s) => !s.held.length)
  expect(cli.commands.running).toEqual([])
})

it('blocks new allocations through overlapping window moves without cancelling a previously accepted plan', async () => {
  await kernel.colabConfigure('GPU')
  const one = '00000000-0000-4000-8000-000000000001'
  const two = '00000000-0000-4000-8000-000000000002'
  const plan = { gpu: 'T4' as const, startAt: Date.now() + 60_000 }
  const { id } = await kernel.colabPreview(node, asset, plan)
  await kernel.admin('colabMove', [one, true])
  await kernel.admin('colabMove', [two, true])
  await kernel.admin('colabMove', [one, false])
  await expect(kernel.colabGenerate(id)).rejects.toMatchObject({ code: 'conflict' })
  await expect(kernel.colabReserve(plan)).rejects.toMatchObject({ code: 'conflict' })
  await kernel.admin('colabMove', [two, false])
  await expect(kernel.colabGenerate(id)).rejects.toMatchObject({ code: 'conflict' })
  const reserved = await kernel.colabReserve(plan)
  await kernel.admin('colabMove', [one, true])
  expect((await kernel.colabStatus(false)).waiting?.id).toBe(reserved.waiting!.id)
  await kernel.colabRelease(reserved.waiting!.id)
  await kernel.admin('colabMove', [one, false])
  expect(cli.commands.actions).not.toContain('new')
})

it('releases a reserved VM at the hard limit even during an active picture', async () => {
  await kernel.colabConfigure('GPU')
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  await kernel.colabReserve({ gpu: 'T4' })
  await colabOnce((s) => !!s.vm && !s.busy)
  const started = Promise.withResolvers<AbortSignal>()
  execute.mockImplementation((_id, _input, _task, signal) => {
    started.resolve(signal!)
    return new Promise((_, reject) => signal!.addEventListener('abort', () => reject(signal!.reason), { once: true }))
  })
  const { id } = await kernel.colabPreview(node, asset)
  await kernel.colabGenerate(id)
  const signal = await started.promise
  await vi.advanceTimersByTimeAsync(60 * 60_000 - 1)
  expect(signal.aborted).toBe(false)
  await vi.advanceTimersByTimeAsync(1)
  await colabOnce((s) => !s.busy && !s.held.length)
  expect(signal.aborted).toBe(true)
  expect(cli.commands.running).toHaveLength(0)
})

it('runs the confirmed picture once on the requested GPU after a capacity refusal', async () => {
  onCli()
  await kernel.colabConfigure('GPU')
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  cli.commands.on.new = () => failed(SAID.tooMany)
  const { id } = await kernel.colabPreview(node, asset, { gpu: 'L4' })
  const done = ended()
  await kernel.colabGenerate(id)
  const { waiting } = await colabOnce((s) => s.waiting?.attempt === 1 && s.waiting.nextAt !== undefined)
  expect(waiting).toMatchObject({ nextAt: Date.now() + 5_000, until: Date.now() + 86_400_000 })
  delete cli.commands.on.new
  await vi.advanceTimersByTimeAsync(5_000)
  await done
  await colabOnce((s) => !s.busy)
  const image = readImage((await kernel.session()).document.nodes[node])
  expect(image?.results[0]?.made?.provenance?.engine?.name).toBe('Google Colab · L4')
  expect(cli.commands.calls.filter((c) => c.includes('new')).map((c) => c[c.indexOf('--gpu') + 1])).toEqual(['L4', 'L4'])
  expect(cli.commands.actions.filter((a) => a === 'exec')).toHaveLength(1)
  expect(cli.commands.running).toHaveLength(0)
})

it.each([
  ['task', 13],
  ['reserve', 5],
] as const)('retries a scheduled %s at the chosen fixed interval until cancelled', async (kind, retrySeconds) => {
  onCli()
  await kernel.colabConfigure('GPU')
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  cli.commands.on.new = () => failed(SAID.tooMany)
  const plan = { gpu: 'L4', startAt: Date.now() + 30_000, retrySeconds } as const
  if (kind === 'task') {
    const preview = await kernel.colabPreview(node, asset, plan)
    await kernel.colabGenerate(preview.id)
  } else await kernel.colabReserve(plan)
  const { waiting } = await colabOnce((s) => s.waiting?.nextAt === plan.startAt)
  const requests = () => cli.commands.actions.filter((a) => a === 'new')
  const delay = retrySeconds * 1_000
  await vi.advanceTimersByTimeAsync(30_000)
  for (const attempt of [1, 2, 3]) {
    const state = await colabOnce((s) => s.waiting?.attempt === attempt && s.waiting.nextAt !== undefined)
    expect(state.waiting?.nextAt).toBe(Date.now() + delay)
    await vi.advanceTimersByTimeAsync(delay - 1)
    expect(requests()).toHaveLength(attempt)
    if (attempt < 3) await vi.advanceTimersByTimeAsync(1)
  }
  await kernel.colabRelease(waiting!.id)
  await vi.advanceTimersByTimeAsync(delay)
  expect(requests()).toHaveLength(3)
  expect((await kernel.colabStatus(false)).held).toEqual([])
})

it.each([0, 4, 5.5])('refuses an invalid fixed interval of %s seconds before asking for a GPU', async (retrySeconds) => {
  await kernel.colabConfigure('GPU')
  const plan = { gpu: 'T4' as const, retrySeconds }
  await expect(kernel.colabPreview(node, asset, plan)).rejects.toMatchObject({ code: 'invalid' })
  await expect(kernel.colabReserve(plan)).rejects.toMatchObject({ code: 'invalid' })
  expect(cli.commands.actions).not.toContain('new')
})

it('cancels an appointment when remote machines are turned off, even if enabled again before its start', async () => {
  await kernel.colabConfigure('GPU')
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  await kernel.colabReserve({ gpu: 'A100', startAt: Date.now() + 60_000 })
  await kernel.savePreferences({ remoteMachines: false })
  await kernel.savePreferences({ remoteMachines: true })
  await vi.advanceTimersByTimeAsync(60_001)
  expect(cli.commands.actions).not.toContain('new')
  expect((await kernel.colabStatus(false)).held).toEqual([])
})

it.each([-1_000, 86_401_000])('refuses a schedule outside the next day (%i ms)', async (offset) => {
  await kernel.colabConfigure('GPU')
  const plan = { gpu: 'H100' as const, startAt: Date.now() + offset }
  await expect(kernel.colabPreview(node, asset, plan)).rejects.toMatchObject({ code: 'invalid' })
  await expect(kernel.colabReserve(plan)).rejects.toMatchObject({ code: 'invalid' })
  expect(cli.commands.actions).not.toContain('new')
})

it('never resumes a scheduled reservation after restarting the kernel', async () => {
  await kernel.colabConfigure('GPU')
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  await kernel.colabReserve({ gpu: 'L4', startAt: Date.now() + 60_000 })
  await kernel.close()
  kernel = await createKernel({ dataDir: join(folder, 'data'), projectsDir: join(folder, 'projects'), version: '1.0', fakeBackend: true })
  await vi.advanceTimersByTimeAsync(120_000)
  expect(await kernel.colabStatus(false)).toMatchObject({ added: true, busy: false, pending: [], held: [] })
  expect(cli.commands.actions).not.toContain('new')
})

it('sends only the confirmed text, seed and normalized base image, and writes the result to the original card once', async () => {
  await kernel.colabConfigure('个人 GPU')
  const preview = await kernel.colabPreview(node, asset)
  expect(preview).toMatchObject({ prompt: '海上的灯', asset, seed: 42 })
  expect(execute).not.toHaveBeenCalled()
  execute.mockImplementation(async (_id, input) => input)
  const done = ended()
  await kernel.colabGenerate(preview.id)
  await done
  expect(execute).toHaveBeenCalledTimes(1)
  const [, upload, task] = execute.mock.calls[0]!
  expect(task).toEqual({ prompt: '海上的灯', seed: 42 })
  const sharp = await loadSharp()
  const meta = await sharp(upload).metadata()
  expect(meta).toMatchObject({ format: 'png', width: 512, height: 512, channels: 3 })
  expect(meta.exif).toBeUndefined()
  const card = readImage((await kernel.session()).document.nodes[node])
  expect(card?.recipe?.negative).toBe('不要发送')
  expect(card?.results).toMatchObject([
    {
      width: 512,
      height: 512,
      made: { inputs: [{ role: 'init', asset }], recipe: { steps: 20, seed: 42 }, provenance: { backend: { id: 'colab' } } },
    },
  ])
  expect(await pictureLabel(await readFile(kernel.assetPath(card!.results[0]!.asset)!))).toContain('"ContentProducer":"PiCreation"')
  await expect(kernel.colabGenerate(preview.id)).rejects.toMatchObject({ code: 'conflict' })
})

it.each([
  ['in the middle', (image: Uint8Array) => image.subarray(0, image.length / 2)],
  ['in its header', (image: Uint8Array) => image.subarray(0, 24)],
])('says of a picture cut short %s that it is invalid, not what is wrong with its bytes', async (_, cut) => {
  await kernel.colabConfigure('个人 GPU')
  const preview = await kernel.colabPreview(node, asset)
  execute.mockImplementation(async (_id, input) => cut(input))
  const done = ended()
  await kernel.colabGenerate(preview.id)
  await done
  expect((await kernel.session()).runs).toMatchObject([{ node, state: 'failed', message: 'Google Colab 返回的图片无效' }])
})

it.each(['busy', 'terms'] as const)('gives the way to Colab with a failure the person sees to there: %s', async (failure) => {
  await kernel.colabConfigure('个人 GPU')
  const { id } = await kernel.colabPreview(node, asset)
  const refused = new ColabCommandError(failure, 'create')
  execute.mockRejectedValue(refused)
  const done = ended()
  await kernel.colabGenerate(id)
  await done
  const fixes = [{ label: '打开 Colab', url: 'https://colab.research.google.com/' }]
  expect((await kernel.session()).runs).toMatchObject([{ node, state: 'failed', message: refused.message, fixes }])
})

it('sends only the approved English to Colab and restores the original words beside it, without doubling a snippet', async () => {
  await kernel.colabConfigure('GPU')
  const snippet = await kernel.execute({
    command: 'node.create',
    args: { type: TEXT, position: { x: 0, y: 500 }, params: { name: '画风', text: '水彩' } },
  })
  if (!snippet.ok) throw new Error(snippet.message)
  const from = (snippet.result as { id: string }).id
  const link = await kernel.execute({ command: 'edge.connectText', args: { from, to: node, mode: 'after' } })
  if (!link.ok) throw new Error(link.message)
  const set = async (recipe: object) => {
    const result = await kernel.execute({ command: 'image.setRecipe', args: { id: node, recipe } })
    if (!result.ok) throw new Error(result.message)
    return (await kernel.session()).document
  }
  const words = { of: '海上的灯，水彩', text: 'a light at sea, watercolor' }
  await set({ english: [words, { of: '不要发送', text: 'not sent' }] })
  const preview = await kernel.colabPreview(node, asset)
  expect(preview.prompt).toBe(words.text)
  execute.mockImplementation(async (_id, input) => input)
  const done = ended()
  await kernel.colabGenerate(preview.id)
  await done
  expect(execute.mock.calls[0]?.[2]).toEqual({ prompt: words.text, seed: 42 })
  const doc = (await kernel.session()).document
  const made = readImage(doc.nodes[node])!.results[0]!.made!
  expect(made.recipe).toMatchObject({ prompt: words.of, english: [words], negative: '' })
  expect(freshness(doc, node)).toBe('fresh')
  expect(freshness(await set({ english: [{ ...words, text: 'a beacon' }] }), node)).toBe('stale-recipe')
  const edited = await set({ prompt: '日出' })
  const restored = await set(ownRecipe(edited, node, made))
  expect(readImage(restored.nodes[node])?.recipe).toMatchObject({ prompt: '海上的灯', english: [words] })
  expect(freshness(restored, node)).toBe('fresh')
})

it('compares a Colab result to its confirmed source and text independently of the local model controls', async () => {
  await kernel.colabConfigure('个人 GPU')
  const preview = await kernel.colabPreview(node, asset)
  execute.mockImplementation(async (_id, input) => input)
  const done = ended()
  await kernel.colabGenerate(preview.id)
  await done
  const doc = (await kernel.session()).document
  expect(freshness(doc, node)).toBe('fresh')
  expect(remakesSame(doc, node)).toBe(false)
  expect(shownSettings(doc, [node])[0]).toMatchObject({
    inputs: [{ asset, role: 'init' }],
    recipe: { width: 512, height: 512, steps: 20, negative: '' },
  })
  const recipe = readImage(doc.nodes[node])!.recipe!
  const change = async (prompt: string) => {
    const result = await kernel.execute({ command: 'node.setParams', args: { id: node, params: { recipe: { ...recipe, prompt } } } })
    expect(result.ok).toBe(true)
  }
  await change('灯光熄灭')
  expect(freshness((await kernel.session()).document, node)).toBe('stale-recipe')
  await change(preview.prompt)
  const source = readImage(doc.nodes[node])!.results[0]!.made!.inputs[0]!.node
  const withoutSource = { ...doc, nodes: { ...doc.nodes } }
  delete withoutSource.nodes[source]
  expect(freshness(withoutSource, node)).toBe('stale-inputs')
})

it('will not allocate for a project switched since preview', async () => {
  await kernel.colabConfigure('GPU')
  const preview = await kernel.colabPreview(node, asset)
  await kernel.newProject()
  await expect(kernel.colabGenerate(preview.id)).rejects.toMatchObject({ code: 'conflict' })
  expect(execute).not.toHaveBeenCalled()
})

it('requires a new confirmation when the prompt changes', async () => {
  await kernel.colabConfigure('GPU')
  const preview = await kernel.colabPreview(node, asset)
  const recipe = readImage((await kernel.session()).document.nodes[node])?.recipe
  const outcome = await kernel.execute({
    command: 'node.setParams',
    args: { id: node, params: { recipe: { ...recipe, prompt: '新的文字' } } },
  })
  expect(outcome.ok).toBe(true)
  await expect(kernel.colabGenerate(preview.id)).rejects.toMatchObject({ code: 'conflict' })
  expect(execute).not.toHaveBeenCalled()
})

it('does not let another tab or an off-device request use a personal confirmation', async () => {
  await kernel.colabConfigure('GPU')
  const preview = await kernel.colabPreview(node, asset)
  await expect(kernel.dispatch('colabGenerate', [preview.id], { client: 'another-tab' })).rejects.toMatchObject({ code: 'conflict' })
  await expect(kernel.dispatch('colabGenerate', [preview.id], { remote: true })).rejects.toMatchObject({ code: 'forbidden' })
  await expect(
    kernel.dispatch('colabGenerate', [preview.id], {
      principal: { id: 'a', name: 'a', kind: 'agent', scopes: ['admin'], createdAt: 1, expiresAt: null },
    }),
  ).rejects.toMatchObject({ code: 'forbidden' })
  expect(execute).not.toHaveBeenCalled()
})

it.each([
  ['colabConfigure', 'GPU'],
  ['colabRelease', 'left'],
  ['colabEnded', 'left'],
])('lets neither another device nor an agent call %s', async (call, arg) => {
  await recorded('left', '')
  const agent = { id: 'a', name: 'a', kind: 'agent' as const, scopes: ['admin' as const], createdAt: 1, expiresAt: null }
  await expect(kernel.dispatch(call, [arg], { remote: true })).rejects.toMatchObject({ code: 'forbidden' })
  await expect(kernel.dispatch(call, [arg], { principal: agent })).rejects.toMatchObject({ code: 'forbidden' })
  expect(cli.commands.calls).toEqual([])
})

it('refuses an asset that is not visible in the current project', async () => {
  await kernel.colabConfigure('GPU')
  await expect(kernel.colabPreview(node, '0'.repeat(64) + '.png')).rejects.toMatchObject({ code: 'invalid' })
})

it('holds an unconfirmed release across a restart and does not spend again', async () => {
  await kernel.colabConfigure('GPU')
  await kernel.close()
  await recorded('unconfirmed', JSON.stringify(RECORD))
  kernel = await createKernel({ dataDir: join(folder, 'data'), projectsDir: join(folder, 'projects'), version: '1.0', fakeBackend: true })
  expect(await kernel.colabStatus(false)).toMatchObject({ name: 'GPU', added: true, pending: [{ id: 'unconfirmed' }], blocked: true })
  await expect(kernel.colabConfigure(null)).rejects.toMatchObject({ code: 'conflict' })
  const preview = await kernel.colabPreview(node, asset)
  const done = ended()
  await kernel.colabGenerate(preview.id)
  await done
  expect(execute).not.toHaveBeenCalled()
  expect((await kernel.session()).runs).toMatchObject([{ node, state: 'failed', message: expect.stringContaining('释放') }])
})

it('lists a damaged record and generates all the same', async () => {
  await kernel.colabConfigure('GPU')
  await recorded('broken', '')
  const status = await kernel.colabStatus(false)
  expect([status.pending, status.blocked]).toEqual([[{ id: 'broken' }], undefined])
  execute.mockImplementation(async (_id, input) => input)
  const preview = await kernel.colabPreview(node, asset)
  const done = ended()
  await kernel.colabGenerate(preview.id)
  await done
  expect(readImage((await kernel.session()).document.nodes[node])?.results).toHaveLength(1)
})

it('says why it cannot tell of a GPU left held, and neither starts a task nor removes Colab meanwhile', async () => {
  const UNREAD = '无法读取任务记录，请检查应用数据文件夹的权限'
  await kernel.colabConfigure('GPU')
  await mkdir(join(folder, 'data', 'colab'), { recursive: true })
  await writeFile(join(folder, 'data', 'colab', 'records'), 'a file where the folder was')
  expect(await kernel.colabStatus(false)).toMatchObject({
    pending: [],
    unread: { message: UNREAD, detail: expect.stringContaining('ENOTDIR') as unknown },
    blocked: true,
  })
  await expect(kernel.colabConfigure(null)).rejects.toMatchObject({ code: 'conflict' })

  const preview = await kernel.colabPreview(node, asset)
  const done = ended()
  await kernel.colabGenerate(preview.id)
  await done

  expect(execute).not.toHaveBeenCalled()
  expect((await kernel.session()).runs).toMatchObject([{ node, state: 'failed', message: UNREAD }])
})

it('keeps the picture of a task whose GPU was not given back, and tells of the GPU until it is', async () => {
  onCli()
  cli.commands.on.stop = () => failed(SAID.unavailable)
  await kernel.colabConfigure('GPU')
  const preview = await kernel.colabPreview(node, asset)
  const left = colabOnce(({ pending }) => pending.length > 0)
  const done = ended()
  await kernel.colabGenerate(preview.id)
  await done
  expect(await left).toMatchObject({ pending: [{ id: preview.id }], held: [], blocked: true })
  const { document, runs } = await kernel.session()
  expect([readImage(document.nodes[node])?.results.length, runs]).toEqual([1, []])

  delete cli.commands.on.stop
  expect(await kernel.colabRelease(preview.id)).toMatchObject({ pending: [], held: [] })
})

it('takes the person’s word for a GPU nobody can tell of, and lets the next task in', async () => {
  await kernel.colabConfigure('GPU')
  await recorded('left', JSON.stringify({ ...RECORD, id: 'left', session: 'picreation-left-abc' }))
  expect(await kernel.colabStatus(false)).toMatchObject({ pending: [{ id: 'left' }], blocked: true })

  const status = await kernel.colabEnded('left')

  expect([status.pending, status.blocked]).toEqual([[], undefined])
  expect(await kernel.colabConfigure(null)).toMatchObject({ added: false })
})

it('takes nobody’s word for a GPU while it is held or being given back', async () => {
  const id = await uploading()

  await expect(kernel.colabEnded(id)).rejects.toMatchObject({ code: 'conflict' })
})

it('ends the task under way when its GPU is to be released, and answers once it was given back', async () => {
  const id = await uploading()

  expect(await kernel.colabRelease(id)).toMatchObject({ pending: [], held: [], busy: false })

  expect(cli.commands.running).toEqual([])
  const { document, runs } = await kernel.session()
  expect([readImage(document.nodes[node])?.results, runs]).toEqual([[], []])
})

it('keeps an agent’s Colab preview until approval and consumes it only once, at start', async () => {
  await kernel.colabConfigure('GPU')
  let waiting = true
  const ctx: CallContext = {
    agent: {
      actor: 'external:studio',
      grant: () => expect.fail('no document command'),
      spend: async (request) => {
        if (waiting) throw new KernelError('refused', 'waiting for the price approval')
        if (request.kind !== 'spend') throw new Error('not a Colab request')
        await request.spend()
        return {}
      },
    },
  }
  const { id } = (await kernel.dispatch('colabPreview', [node, asset], ctx)) as ColabPreview
  const generate = () => kernel.dispatch('colabGenerate', [id], ctx)
  await expect(generate()).rejects.toThrow('waiting for the price approval')
  expect(execute).not.toHaveBeenCalled()
  waiting = false
  execute.mockImplementation(async (_id, input) => input)
  const done = ended()
  await generate()
  await done
  await expect(generate()).rejects.toMatchObject({ code: 'conflict' })
  expect(execute).toHaveBeenCalledTimes(1)
})

it('refuses a Colab approval whose preview was replaced while it waited', async () => {
  await kernel.colabConfigure('GPU')
  const ctx: CallContext = {
    agent: {
      actor: 'external:studio',
      grant: () => expect.fail('no document command'),
      spend: async (request) => {
        await kernel.dispatch('colabPreview', [node, asset], ctx)
        if (request.kind !== 'spend') throw new Error('not a Colab request')
        await request.spend()
        return {}
      },
    },
  }
  const { id } = (await kernel.dispatch('colabPreview', [node, asset], ctx)) as ColabPreview
  await expect(kernel.dispatch('colabGenerate', [id], ctx)).rejects.toMatchObject({ code: 'conflict' })
  expect(execute).not.toHaveBeenCalled()
})
it('takes no GPU when the spend gate refuses the task', async () => {
  onCli()
  await kernel.colabConfigure('GPU')
  const { id } = await kernel.colabPreview(node, asset)
  vi.spyOn(SpendGate.prototype, 'run').mockRejectedValue(new KernelError('refused', '已取消花费确认'))

  await expect(kernel.colabGenerate(id)).rejects.toThrow('已取消花费确认')

  expect([cli.commands.calls, (await kernel.session()).runs]).toEqual([[], []])
})

it('lets no other task in while one runs or its GPU is being given back', async () => {
  const stop = Promise.withResolvers<void>()
  cli.commands.on.stop = async (go) => {
    await stop.promise
    return go()
  }
  const id = await uploading()
  const done = ended()
  await expect(kernel.colabPreview(node, asset)).rejects.toMatchObject({ code: 'conflict' })

  await done
  expect(await kernel.colabStatus(false)).toMatchObject({ held: [{ id, releasing: true }] })
  await expect(kernel.colabPreview(node, asset)).rejects.toMatchObject({ code: 'conflict' })
  stop.resolve()
})

it('starts one of two tasks confirmed at the same time for two pictures', async () => {
  onCli()
  await kernel.colabConfigure('GPU')
  const [mine, theirs] = await Promise.all([
    kernel.colabPreview(node, asset),
    kernel.dispatch('colabPreview', [await make(false), asset], { client: 'another-tab' }) as Promise<ColabPreview>,
  ])

  const done = ended()
  const started = await Promise.allSettled([
    kernel.colabGenerate(mine.id),
    kernel.dispatch('colabGenerate', [theirs.id], { client: 'another-tab' }),
  ])
  await done

  expect(started.map(({ status }) => status)).toEqual(['fulfilled', 'rejected'])
  expect(cli.commands.actions.filter((action) => action === 'new')).toHaveLength(1)
})

it('runs beside this computer’s own GPU, not after it', async () => {
  await uploading()

  expect((await kernel.session()).runs).toMatchObject([{ node, lane: { id: 'machine:colab' } }])
})

it('asks nothing besides its own confirmation and puts no cost down, also with a budget set', async () => {
  await kernel.savePreferences({ ...(await kernel.session()).preferences, budget: { amount: 0.01, currency: 'USD' } })
  const asked = vi.fn()
  kernel.on('asks', asked)
  await uploading()
  await ended()

  const { document, spent } = await kernel.session()
  expect([readImage(document.nodes[node])?.results.length, asked.mock.calls, spent]).toEqual([1, [], []])
})

it('opens another project while the GPU of the last one’s task is still being given back', async () => {
  const stop = Promise.withResolvers<void>()
  cli.commands.on.stop = async (go) => {
    await stop.promise
    return go()
  }
  const id = await uploading()

  await kernel.newProject()

  expect(await kernel.colabStatus(false)).toMatchObject({ held: [{ id, releasing: true }], busy: true })
  stop.resolve()
  expect(await colabOnce(({ held }) => held.length === 0)).toMatchObject({ pending: [], busy: false })
  expect(cli.commands.running).toEqual([])
})

it('gives a GPU being given back ten seconds as the kernel closes, and no more', async () => {
  await recorded('left', '')
  const releasing = Promise.withResolvers<void>()
  cli.commands.on.sessions = () => {
    releasing.resolve()
    return new Promise(() => undefined)
  }
  const parts = { dataDir: join(folder, 'data'), emit: () => undefined } as unknown as KernelParts
  const { handlers, close } = colabRoutes(parts, true)
  void handlers.colabRelease('left', {})
  await releasing.promise

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  let closed = false
  void close().then(() => (closed = true))
  await vi.advanceTimersByTimeAsync(9_999)
  expect(closed).toBe(false)
  await vi.advanceTimersByTimeAsync(1)
  expect(closed).toBe(true)
})

it('tells of a GPU left held also with Colab not added and remote machines off, but no page on another device', async () => {
  await recorded('left', '')
  await kernel.savePreferences({ ...(await kernel.session()).preferences, remoteMachines: false })
  expect(await kernel.colabStatus(false)).toMatchObject({ available: false, added: false, pending: [{ id: 'left' }] })
  expect(await kernel.dispatch('colabStatus', [false], { remote: true })).toMatchObject({ pending: [] })
})
