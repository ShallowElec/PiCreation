import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type * as Colab from '../colab/cli'
import { ColabCli, ColabCommandError, type ColabCliOptions } from '../colab/cli'
import { Commands, failed, SAID } from '../colab/testing'
import { createKernel, type Kernel } from '../kernel'
import { loadSharp } from '../loadSharp'
import type { KernelParts } from '../parts'
import { pictureLabel } from '../shared/aiLabel'
import { freshness, IMAGE, readImage, remakesSame } from '../shared/image'
import type { ColabPreview, ColabStatus } from '../shared/calls/colab'
import { shownSettings } from '../shared/recipe'
import { defaultSettings } from '../shared/prefs'
import { KernelError, type CallContext } from '../shared/rpc'
import { newPictureRecipe } from '../shared/standing'
import { SpendGate } from '../spend'
import { colabRoutes } from './colab'

// The kernel's tasks run on the stand-in of the CLI, whatever is installed.
const cli = vi.hoisted(() => ({}) as { commands: Commands })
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
