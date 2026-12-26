import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { crc32 } from 'node:zlib'
import sharp from 'sharp'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { fakeComfy } from '../../../plugins/backend-comfyui/test/fakeComfy.ts'
import { embeddedRecipe, recipeFromFields, textRecipe } from './embedded'
import { createKernel, type Kernel } from './kernel'
import { agent, modern } from './mcp/testing'
import { sourceId } from './project'
import type { Plugins } from './shared/api'
import { defaultRecipe, IMAGE, type ImageParams, type Recipe } from './shared/image'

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
  /** Importers whose one answer, plugin `test.flows`'s, is `found`. */
  const answering = (found: unknown) => {
    const answer = <T>(use: (found: unknown, plugin: string) => T | null) => {
      const value = use(found, 'test.flows')
      return Promise.resolve(value && { value, by: 'ComfyUI 工作流' })
    }
    return {
      read: <T>(_file: string, _mime: string, use: (found: unknown, plugin: string) => T | null) => answer(use),
      readText: <T>(_text: string, _name: string, _mime: string, use: (found: unknown, plugin: string) => T | null) => answer(use),
    }
  }
  /** The models a workflow runs with, as its importer names them for another tool's picture. */
  const refs = [
    { kind: 'model', name: 'flux1-dev' },
    { kind: 'lora', name: 'ink', strength: 0.7 },
    { kind: 'vae', name: 'ae' },
  ]
  /**
   * What plugin `test.flows` reads from a picture: settings on its workflow `workflow:<id>`, named `name`, with the
   * workflow’s values, and the models it runs with as `refs`.
   */
  const read = (id: string, name?: string) =>
    answering({
      settings: {
        prompt: '灯塔',
        seed: 7,
        model: { backend: 'comfyui', id: `workflow:${id}`, ...(name ? { name } : {}) },
        plugins: { '12.text': '雾' },
      },
      refs,
    })
  const flow = { id: 'workflow:flow', name: 'flow', tiers: ['standard'], backend: 'comfyui', capabilities: [] }
  const picture = `${'a'.repeat(64)}.png`
  const here = {
    info: {
      models: [flow],
      backends: [{ id: 'comfyui', offers: { vaes: [], loras: [], samplers: ['euler'], schedulers: [], controls: [] } }],
    },
    current: (id: string) => (id === flow.id ? id : undefined),
  }

  it('an imported picture whose settings name a listed backend model gets that model and its plugin values, and no model its refs name', async () => {
    const found = await embeddedRecipe(read('flow'), 'a.png', 'image/png', picture, base, here)
    expect(found?.recipe).toMatchObject({
      prompt: '灯塔',
      seed: 7,
      model: flow.id,
      plugins: { 'test.flows': { '12.text': '雾' } },
      refs: [],
      loras: [],
      source: { model: flow.id, plugin: 'test.flows', asset: picture },
    })
  })

  it('an imported picture whose settings name a model no backend lists goes by the models its refs name', async () => {
    const found = await embeddedRecipe(read('gone', 'gone'), 'a.png', 'image/png', picture, base, here)
    expect(found?.recipe).toMatchObject({ prompt: '灯塔', model: 'flux1-dev', refs })
    expect(found?.recipe.source).toBeUndefined()
  })

  const file = `${'b'.repeat(64)}.json`
  it.each([
    ['named as its importer names it', 'Lighthouse', 'Lighthouse'],
    ['named as the file, when its importer names it not', undefined, '雨夜'],
  ])(
    'a workflow file whose settings name a model its backend does not list keeps it, %s, as that backend’s to set up',
    async (_, name, title) => {
      const found = await textRecipe(read('gone', name), '{}', '雨夜.json', 'application/json', file, base, here)
      expect(found?.recipe).toMatchObject({
        prompt: '灯塔',
        model: 'workflow:gone',
        refs: [{ kind: 'model', name: 'workflow:gone', backend: 'comfyui', title }],
        source: { model: 'workflow:gone', plugin: 'test.flows', asset: file },
      })
    },
  )

  it('names what the file sets that the recipe does not take: what its importer read into nothing, and a sampler not offered', async () => {
    const found = await embeddedRecipe(
      answering({ settings: { prompt: '灯塔', sampler: 'heun', scheduler: 'karras', unread: ['Clip skip'] }, refs: [] }),
      'a.png',
      'image/png',
      picture,
      base,
      here,
    )
    expect(found?.unread).toEqual(['Clip skip', '采样器 heun', '调度器 karras'])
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

  it('recovers the design of an older PNG independently of the recorded seed and plugin settings', async () => {
    const style = { medium: '油画', palette: ['#ABCDEF'] }
    const plugins = {
      'picreation.diffusion-servers': { style, snapback: 'off', scale: 2 },
      'picreation.backend-ncnn': { transparent: true },
    }
    const own = { app: 'PiCreation', recipe: { ...base, plugins }, seed: 18 }
    const png = await pngWith({ picreation: JSON.stringify(own) })
    const info = await kernel.pictureInfo(await kernel.importImage(png))
    expect(info.recipe).toEqual({
      ...base,
      seed: 18,
      creation: { style, snapback: 'off', transparent: true },
      plugins: { 'picreation.diffusion-servers': { scale: 2 } },
    })
  })

  it.each(['embedded', 'omitted'])(
    'imports a studio PNG with its recipe %s as pixels, never borrowing a local asset or falling through to a plain request',
    async (mode) => {
      const asset = await kernel.importImage(new Uint8Array(await pixels().png().toBuffer()))
      const studio = { spec: { kind: 'layerd', layers: 2 }, media: [{ kind: 'image', asset, width: 96, height: 64 }] }
      const picreation = JSON.stringify({ app: 'PiCreation', recipe: mode === 'embedded' ? { ...base, creation: { studio } } : null })
      const png = await pngWith({ picreation, parameters: 'a boat\nSteps: 9, Seed: 5' })
      expect(await kernel.pictureInfo(await kernel.importImage(png))).toEqual({ width: 96, height: 64, recipe: null })
    },
  )

  it('gets back the recipe, name and seed PiCreation exported the picture with', async () => {
    const recipe = { ...base, prompt: '黄昏的灯塔', seed: null, creation: { style: { lighting: '逆光' }, transparent: true } }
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
        mark: false,
      }
      await kernel.exportPictures(options, out, 'job')
      const exported = await readFile(join(out, `灯塔-${format}.${format === 'jpeg' ? 'jpg' : format}`))
      const info = await kernel.pictureInfo(await kernel.importImage(new Uint8Array(exported)))
      expect(info).toEqual({ width: 96, height: 64, importer: 'PiCreation 生成参数', name: '灯塔', recipe: { ...recipe, seed: 99 } })
    }
  })

  it('gets back no workflow file the exported picture’s model came from, as the picture holds none', async () => {
    // The workflow file the card carries, brought into the project from another one, as a paste brings it.
    const text = JSON.stringify({ kind: 'flow', prompt: '灯塔' })
    await mkdir(join(dir, 'projects', 'flows', 'assets'), { recursive: true })
    await writeFile(join(dir, 'projects', 'flows', 'assets', sourceId(text)), text)
    expect(await kernel.adoptAssets([sourceId(text)])).toEqual([])
    const recipe = { ...base, seed: 7, source: { model: base.model, plugin: 'acme.flow', asset: sourceId(text) } }
    const asset = await kernel.importImage(new Uint8Array(await pixels().png().toBuffer()))
    const made = { recipe, inputs: [], seed: 7 }
    const params: ImageParams = {
      name: '灯塔',
      recipe,
      results: [{ asset, width: 96, height: 64, made }],
      current: 0,
      size: 260,
      steps: [],
      outputs: {},
    }
    const created = await kernel.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } })
    if (!created.ok) throw new Error(created.message)
    const node = (created.result as { id: string }).id
    const options = {
      pictures: [{ node }],
      format: 'png' as const,
      quality: 90,
      size: { kind: 'original' as const },
      naming: 'flow',
      metadata: true,
      mark: false,
    }
    await kernel.exportPictures(options, join(dir, 'flow-out'), 'job')
    const exported = await readFile(join(dir, 'flow-out', 'flow.png'))
    expect(exported.includes(sourceId(text))).toBe(false)
    const info = await kernel.pictureInfo(await kernel.importImage(new Uint8Array(exported)))
    expect(info.recipe).not.toHaveProperty('source')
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

describe('importing a picture ComfyUI made', () => {
  let dir = ''
  let kernel: Kernel
  const fixture = async (name: string) =>
    JSON.parse(
      await readFile(new URL(`../../../plugins/backend-comfyui/test/fixtures/editor/${name}.json`, import.meta.url), 'utf8'),
    ) as unknown
  // ComfyUI writes its JSON in ASCII, other characters escaped, as Python's json.dumps does.
  const ascii = (json: unknown) =>
    JSON.stringify(json).replace(/[\u0080-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'picreation-embedded-comfy-'))
    await mkdir(join(dir, 'plugins'))
    for (const name of ['formats-basic', 'backend-comfyui'])
      await symlink(fileURLToPath(new URL(`../../../plugins/${name}`, import.meta.url)), join(dir, 'plugins', name))
    // A ComfyUI of the plugin's own that is not running, so it never looks for one at its usual address.
    const comfy = await fakeComfy()
    await comfy.close()
    kernel = await createKernel({
      dataDir: join(dir, 'data'),
      projectsDir: join(dir, 'projects'),
      builtInPlugins: join(dir, 'plugins'),
      secrets: { load: async () => ({ 'picreation.comfyui': { url: comfy.url } }), save: async () => undefined },
      version: '1.0.0',
    })
    const active = ({ plugins }: Plugins) =>
      ['picreation.formats-basic', 'picreation.comfyui'].every((id) => plugins.some((p) => p.id === id && p.state === 'active'))
    await new Promise<void>((resolve) => {
      const off = kernel.on('plugins', (plugins) => active(plugins) && (off(), resolve()))
      void kernel.session().then(({ plugins }) => active(plugins) && (off(), resolve()))
    })
  })

  afterAll(async () => {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  })

  it('read_app inspects a picture in the trash without restoring the file or registering its workflow', async () => {
    const [prompt, workflow] = [ascii(await fixture('video_wan2_2_14B_i2v.api')), ascii(await fixture('video_wan2_2_14B_i2v'))]
    const asset = await kernel.importImage(await pngWith({ prompt, workflow }))
    const { batch } = await kernel.cleanUnused()
    expect(batch).not.toBeNull()
    const models = async () => (await kernel.session()).backend.models.map((model) => model.id).filter((id) => id.startsWith('workflow:'))
    const before = await models()
    const { body } = await modern({ fetch: kernel.mcp }, agent(['view', 'edit']), 'tools/call', {
      name: 'read_app',
      arguments: { reads: [{ id: 'pictureInfo', args: [asset], path: 'recipe.prompt' }] },
    })
    const text = (body.result?.['content'] as { text: string }[])[0]!.text
    expect(JSON.parse(text).reads[0].value).toMatch(/^The white dragon warrior/)
    expect(await kernel.unusedFiles()).toMatchObject({ count: 0 })
    expect(await models()).toEqual(before)
    await kernel.restoreUnused(batch!)
  })

  it('kept in 素材库 instead, it tells what it was made with, and no engine gets its workflow before it is on the canvas', async () => {
    const [prompt, workflow] = [ascii(await fixture('video_wan2_2_14B_i2v.api')), ascii(await fixture('video_wan2_2_14B_i2v'))]
    const workflows = async () => {
      const { backend, models } = await kernel.session()
      return new Set(JSON.stringify([backend, models]).match(/workflow:[^"]+/g))
    }
    const before = await workflows()
    const [png, path] = [await pngWith({ prompt, workflow }), join(dir, '海边.png')]
    await writeFile(path, png)
    const [added] = await kernel.addMaterials([{ path }])
    const id = added && 'id' in added ? added.id : ''
    await vi.waitFor(async () => expect((await kernel.openMaterials()).left).toBe(0), { timeout: 15_000 })
    expect(await kernel.readMaterials([id])).toMatchObject([
      { state: 'ready', made: { prompt: expect.stringMatching(/^The white dragon warrior/), from: 'ComfyUI 工作流' } },
    ])
    expect(await workflows()).toEqual(before)
    await kernel.pictureInfo(await kernel.importImage(new Uint8Array(png)))
    await vi.waitFor(async () => expect((await workflows()).size).toBe(before.size + 1))
  }, 20_000)

  it.each([
    ['the workflow and the graph it saves', {}],
    ['A1111 parameters beside them, as some ComfyUI nodes write', { parameters: 'a boat\nSteps: 9, Seed: 5' }],
  ])(
    'a picture with %s is read by the ComfyUI plugin, its values on the model it names, as no ComfyUI here lists its workflow',
    async (_, more) => {
      // The walkthrough's picture: Z-Image Turbo's template, whose subgraph takes the description from outside it.
      const workflow = ascii(await fixture('image_z_image_turbo'))
      const made = ascii(await fixture('image_z_image_turbo.api'))
      const png = await pngWith({ ...more, prompt: made, workflow })
      const info = await kernel.pictureInfo(await kernel.importImage(new Uint8Array(png)))
      expect(info).toMatchObject({
        importer: 'ComfyUI 工作流',
        recipe: {
          prompt: expect.stringMatching(/^Latina female with thick wavy hair/),
          seed: 0,
          width: 1024,
          height: 1024,
          model: 'z_image_turbo_bf16',
          refs: [{ kind: 'model', name: 'z_image_turbo_bf16' }],
        },
      })
      expect(info.recipe?.source).toBeUndefined()
    },
  )
})

describe('a dropped JSON workflow', () => {
  let dir = ''
  let kernel: Kernel
  const workflow = JSON.stringify({ kind: 'fake-workflow', prompt: '雨夜', fields: { style: 'oil' } })

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'picreation-embedded-'))
    await mkdir(join(dir, 'plugins'))
    await symlink(fileURLToPath(new URL('../../../plugins/fake-backend', import.meta.url)), join(dir, 'plugins', 'fake-backend'))
    kernel = await createKernel({
      dataDir: join(dir, 'data'),
      projectsDir: join(dir, 'projects'),
      pluginDirs: [join(dir, 'plugins')],
      version: '1.0.0',
      fakeBackend: true,
    })
    await vi.waitFor(async () => expect((await kernel.session()).backend.models.map((m) => m.id)).toContain('fake-flow'), {
      timeout: 15_000,
    })
  }, 20_000)

  afterAll(async () => {
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  })

  /** A card on the recipe `text` brings, as a page makes one; returns that recipe. */
  async function dropped(text: string): Promise<Recipe> {
    const found = await kernel.jsonRecipe('雨夜.json', text)
    if (!found) throw new Error('no importer read the workflow')
    const params: ImageParams = { name: '雨夜', recipe: found.recipe, results: [], current: 0, size: 200, steps: [], outputs: {} }
    const outcome = await kernel.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } })
    if (!outcome.ok) throw new Error(outcome.message)
    return found.recipe
  }

  it('becomes a recipe on the model its importer names, with its values', async () => {
    expect(await kernel.jsonRecipe('雨夜.json', workflow)).toMatchObject({
      importer: '演示工作流',
      recipe: { prompt: '雨夜', model: 'fake-flow', plugins: { 'picreation.fake-backend': { style: 'oil' } } },
    })
  })

  it("a dropped workflow's file is kept while a card names it", async () => {
    const { source } = await dropped(workflow)
    expect(source).toMatchObject({ model: 'fake-flow', plugin: 'picreation.fake-backend' })
    await kernel.cleanUnused()
    expect(await readFile(kernel.assetPath(source!.asset)!, 'utf8')).toBe(workflow)
  })

  it('a project pack carries the source of a dropped workflow', async () => {
    const text = JSON.stringify({ kind: 'fake-workflow', prompt: '晨雾', fields: {} })
    const { source } = await dropped(text)
    await mkdir(join(dir, 'out'), { recursive: true })
    const { path } = await kernel.exportProject({ folder: join(dir, 'out') })
    const report = await kernel.importProject({ path: path! })
    expect(await readFile(join(report.dir, 'assets', source!.asset), 'utf8')).toBe(text)
  })

  it('JSON over 16 MiB is refused and nothing is stored', async () => {
    const large = JSON.stringify({ kind: 'fake-workflow', prompt: '雪'.repeat(6 * 1024 * 1024), fields: {} })
    await expect(kernel.jsonRecipe('大.json', large)).rejects.toThrow('工作流文件超过 16 MB')
    await expect(readFile(kernel.assetPath(sourceId(large))!)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
