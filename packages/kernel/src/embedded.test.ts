import { mkdir, mkdtemp, readFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { crc32 } from 'node:zlib'
import sharp from 'sharp'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { embeddedRecipe, recipeFromFields, textRecipe } from './embedded'
import { createKernel, type Kernel } from './kernel'
import { defaultRecipe, IMAGE, type ImageParams } from './shared/image'

const base = {
  ...defaultRecipe(
    { model: 'moss-image', tier: 'high', width: 1024, height: 1024, count: 1 },
    { models: [], samplers: ['euler', 'dpmpp_2m'], schedulers: ['moss', 'karras'], capabilities: [], controls: [] },
  ),
  width: 96,
  height: 64,
}

const pixels = () => sharp({ create: { width: 96, height: 64, channels: 3, background: '#3a60c0' } })

/** A PNG with text chunks right after its header, as other tools write them: tEXt for Latin-1 keys, iTXt for UTF-8. */
async function pngWith(texts: Record<string, string>): Promise<Buffer> {
  const png = await pixels().png().toBuffer()
  const chunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(8)
    head.writeUInt32BE(data.length, 0)
    head.write(type, 4, 'latin1')
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0)
    return Buffer.concat([head, data, crc])
  }
  const chunks = Object.entries(texts).map(([key, text]) =>
    chunk('iTXt', Buffer.concat([Buffer.from(key, 'latin1'), Buffer.from([0, 0, 0, 0, 0]), Buffer.from(text, 'utf8')])),
  )
  return Buffer.concat([png.subarray(0, 33), ...chunks, png.subarray(33)])
}

describe('a recipe from what another tool says', () => {
  it("keeps the backend's sampler for one it does not offer, and a tool's own name for a model it does not have", () => {
    const recipe = recipeFromFields(
      { prompt: 'a cat', sampler: 'heun', scheduler: 'karras', steps: 900 },
      [
        { kind: 'model', name: 'flux1-dev' },
        { kind: 'lora', name: 'ink', strength: 0.7 },
      ],
      base,
      { samplers: ['euler'], schedulers: ['karras'] },
    )
    expect(recipe).toMatchObject({ sampler: base.sampler, scheduler: 'karras', steps: 200, model: 'flux1-dev', loras: [] })
    expect(recipe.refs).toHaveLength(2)
  })
})

describe('a recipe from settings that name a backend’s model', () => {
  /** What plugin `test.flows` reads from a picture: settings on its workflow `workflow:<id>`, with the workflow’s values. */
  const read = (id: string) => {
    const answer = <T>(use: (found: unknown, plugin: string) => T | null) => {
      const value = use(
        {
          settings: { prompt: '灯塔', seed: 7, model: { backend: 'comfyui', id: `workflow:${id}` }, plugins: { '12.text': '雾' } },
          refs: [{ kind: 'model', name: 'flux1-dev' }],
        },
        'test.flows',
      )
      return Promise.resolve(value && { value, by: 'ComfyUI 工作流' })
    }
    return {
      read: <T>(_file: string, _mime: string, use: (found: unknown, plugin: string) => T | null) => answer(use),
      readText: <T>(_text: string, _name: string, _mime: string, use: (found: unknown, plugin: string) => T | null) => answer(use),
    }
  }
  const flow = { id: 'workflow:flow', name: 'flow', tiers: ['standard'], backend: 'comfyui', capabilities: [] }
  const here = {
    info: {
      models: [flow],
      backends: [{ id: 'comfyui', offers: { vaes: [], loras: [], samplers: ['euler'], schedulers: [], controls: [] } }],
    },
    current: (id: string) => (id === flow.id ? id : undefined),
  }

  it('an imported picture whose settings name a listed backend model gets that model and its plugin values', async () => {
    const found = await embeddedRecipe(read('flow'), 'a.png', 'image/png', base, here)
    expect(found?.recipe).toMatchObject({
      prompt: '灯塔',
      seed: 7,
      model: flow.id,
      plugins: { 'test.flows': { '12.text': '雾' } },
      refs: [],
    })
  })

  it('an imported picture whose settings name a model no backend lists goes by its refs', async () => {
    const found = await embeddedRecipe(read('gone'), 'a.png', 'image/png', base, here)
    expect(found?.recipe).toMatchObject({ model: 'flux1-dev', refs: [{ kind: 'model', name: 'flux1-dev' }] })
  })

  it('a workflow file whose settings name a model its backend does not list keeps it, named as the file, as that backend’s to set up', async () => {
    const found = await textRecipe(read('gone'), '{}', '雨夜.json', 'application/json', base, here)
    expect(found?.recipe).toMatchObject({
      model: 'workflow:gone',
      refs: [{ kind: 'model', name: 'workflow:gone', backend: 'comfyui', title: '雨夜' }],
    })
  })
})

describe('importing a picture that carries its recipe', () => {
  let dir = ''
  let kernel: Kernel

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'picreation-embedded-'))
    // The built-in formats write the recipe into exported files and read it back.
    await mkdir(join(dir, 'plugins'))
    await symlink(fileURLToPath(new URL('../../../plugins/formats-basic', import.meta.url)), join(dir, 'plugins', 'formats-basic'))
    kernel = await createKernel({
      dataDir: join(dir, 'data'),
      projectsDir: join(dir, 'projects'),
      pluginDirs: [join(dir, 'plugins')],
      version: '1.0.0',
    })
    await new Promise<void>((resolve) =>
      kernel.on('plugins', ({ plugins }) => plugins.some((p) => p.id === 'picreation.formats-basic' && p.state === 'active') && resolve()),
    )
  })

  afterAll(async () => {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  })

  it('gets back the recipe, name and seed PiCreation exported the picture with', async () => {
    const recipe = { ...base, prompt: '黄昏的灯塔', seed: null }
    const png = await pixels().png().toBuffer()
    const asset = await kernel.importImage(new Uint8Array(png))
    const params: ImageParams = {
      name: '灯塔',
      recipe,
      results: [{ asset, width: 96, height: 64, made: { recipe, inputs: [], seed: 99 } }],
      current: 0,
      size: 260,
      steps: [],
      outputs: {},
    }
    const created = await kernel.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } })
    const node = (created.ok && (created.result as { id: string }).id) || ''
    const out = join(dir, 'out')
    for (const format of ['png', 'jpeg', 'webp'] as const) {
      const options = {
        pictures: [{ node }],
        format,
        quality: 90,
        size: { kind: 'original' as const },
        naming: `{name}-${format}`,
        metadata: true,
      }
      await kernel.exportPictures(options, out, 'job')
      const exported = await readFile(join(out, `灯塔-${format}.${format === 'jpeg' ? 'jpg' : format}`))
      const info = await kernel.pictureInfo(await kernel.importImage(new Uint8Array(exported)))
      expect(info).toEqual({ width: 96, height: 64, importer: 'PiCreation 生成参数', name: '灯塔', recipe: { ...recipe, seed: 99 } })
    }
  })

  it('builds a recipe from the backend defaults with the size the picture has, when the file names none', async () => {
    const png = await pngWith({ parameters: 'a boat\nSteps: 9, Sampler: Euler, CFG scale: 2, Seed: 5' })
    const info = await kernel.pictureInfo(await kernel.importImage(new Uint8Array(png)))
    expect(info.recipe).toMatchObject({ prompt: 'a boat', steps: 9, seed: 5, width: 96, height: 64 })
  })

  it('keeps the models a picture names that are not here in its refs, with their hashes', async () => {
    const png = await pngWith({ parameters: 'a boat <lora:ink:0.7>\nSteps: 9, Model hash: 31e35c80fc, Model: nowhere_xl' })
    const info = await kernel.pictureInfo(await kernel.importImage(new Uint8Array(png)))
    expect(info).toMatchObject({
      importer: 'A1111 / Forge 参数',
      recipe: {
        prompt: 'a boat',
        model: 'nowhere_xl',
        loras: [],
        refs: [
          { kind: 'model', name: 'nowhere_xl', autov2: '31e35c80fc' },
          { kind: 'lora', name: 'ink', strength: 0.7 },
        ],
      },
    })
  })

  it('imports a picture without its recipe, and without an error, while the formats plugin is turned off', async () => {
    await kernel.enablePlugin('picreation.formats-basic', false)
    try {
      const png = await pngWith({ parameters: 'a boat\nSteps: 9, Seed: 5' })
      expect(await kernel.pictureInfo(await kernel.importImage(new Uint8Array(png)))).toEqual({ width: 96, height: 64, recipe: null })
    } finally {
      await kernel.enablePlugin('picreation.formats-basic', true)
    }
  })
})

it('a dropped JSON workflow becomes a recipe on the model its importer names, with its values', { timeout: 20_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'picreation-embedded-'))
  await mkdir(join(dir, 'plugins'))
  await symlink(fileURLToPath(new URL('../../../plugins/fake-backend', import.meta.url)), join(dir, 'plugins', 'fake-backend'))
  const kernel = await createKernel({
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    pluginDirs: [join(dir, 'plugins')],
    version: '1.0.0',
    fakeBackend: true,
  })
  try {
    await vi.waitFor(async () => expect((await kernel.session()).backend.models.map((m) => m.id)).toContain('fake-flow'), {
      timeout: 15_000,
    })
    const workflow = JSON.stringify({ kind: 'fake-workflow', prompt: '雨夜', fields: { style: 'oil' } })
    expect(await kernel.jsonRecipe('雨夜.json', workflow)).toMatchObject({
      importer: '演示工作流',
      recipe: { prompt: '雨夜', model: 'fake-flow', plugins: { 'picreation.fake-backend': { style: 'oil' } } },
    })
  } finally {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})
