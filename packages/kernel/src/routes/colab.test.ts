import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ColabCli } from '../colab/cli'
import { createKernel, type Kernel } from '../kernel'
import { loadSharp } from '../loadSharp'
import { IMAGE, readImage } from '../shared/image'
import { defaultSettings } from '../shared/prefs'
import { newPictureRecipe } from '../shared/standing'

let folder: string
let kernel: Kernel
let node: string
let asset: string
const execute = vi.fn<ColabCli['execute']>()

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'picreation-colab-'))
  vi.spyOn(ColabCli.prototype, 'add').mockResolvedValue({ available: true, version: '0.8.1', authorization: 'unknown' })
  execute.mockReset()
  vi.spyOn(ColabCli.prototype, 'execute').mockImplementation(execute)
  kernel = await createKernel({ dataDir: join(folder, 'data'), projectsDir: join(folder, 'projects'), version: '1.0', fakeBackend: true })
  const sharp = await loadSharp()
  const file = await sharp({ create: { width: 16, height: 32, channels: 4, background: '#115599' } })
    .withMetadata()
    .png()
    .toBuffer()
  asset = await kernel.importImage(file)
  const recipe = newPictureRecipe(defaultSettings([]), (await kernel.session()).backend, '海上的灯')
  const make = async (source: boolean) => {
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
  await kernel.close()
  vi.restoreAllMocks()
  await rm(folder, { recursive: true, force: true })
})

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

it('sends only the confirmed text, seed and normalized base image, and writes the result to the original card once', async () => {
  await kernel.colabConfigure('个人 GPU')
  const preview = await kernel.colabPreview(node, asset)
  expect(preview).toMatchObject({ prompt: '海上的灯', asset, seed: 42 })
  expect(execute).not.toHaveBeenCalled()
  execute.mockImplementation(async (_id, input) => ({ image: input, release: 'released' }))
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
  await expect(kernel.colabGenerate(preview.id)).rejects.toMatchObject({ code: 'conflict' })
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

it('refuses an asset that is not visible in the current project', async () => {
  await kernel.colabConfigure('GPU')
  await expect(kernel.colabPreview(node, '0'.repeat(64) + '.png')).rejects.toMatchObject({ code: 'invalid' })
})

it('holds an unconfirmed release across a restart and does not spend again', async () => {
  await kernel.colabConfigure('GPU')
  await kernel.close()
  kernel = await createKernel({ dataDir: join(folder, 'data'), projectsDir: join(folder, 'projects'), version: '1.0', fakeBackend: true })
  vi.spyOn(ColabCli.prototype, 'pending').mockResolvedValue(['unconfirmed'])
  expect(await kernel.colabStatus(false)).toMatchObject({ name: 'GPU', added: true, pending: ['unconfirmed'] })
  await expect(kernel.colabConfigure(null)).rejects.toMatchObject({ code: 'conflict' })
  const preview = await kernel.colabPreview(node, asset)
  const done = ended()
  await kernel.colabGenerate(preview.id)
  await done
  expect(execute).not.toHaveBeenCalled()
  expect((await kernel.session()).runs).toMatchObject([{ node, state: 'failed', message: expect.stringContaining('释放') }])
})
