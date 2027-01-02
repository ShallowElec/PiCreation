import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { API_VERSION, type ModelEntry } from '@picreation/plugin-api'
import sharp, { type Sharp } from 'sharp'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { contactSheet } from './delivery'
import { extract } from './extract'
import { lies, photo, UPRIGHT } from './fakePhoto'
import { createKernel, type Kernel } from './kernel'
import { fileSays } from './label/file'
import { whiteOf } from './label/testing'
import { aiLabel, APP, labelledPicture } from './shared/aiLabel'
import type { BackendInfo, RunState } from './shared/api'
import { NAMING, type ExportOptions, type SheetOptions } from './shared/delivery'
import { defaultRecipe, fitChange, fitRecipe, IMAGE, inputEdges, PROMPT, readImage, type ImageParams, type Recipe } from './shared/image'
import type { MediaAsset } from './shared/media'
import { TEXT, TEXT_OUT } from './shared/text'
import { readiness } from './shared/readiness'
import { importRecipes, recipeFile } from './shared/recipe'

let dir = ''
let kernel: Kernel
let backend: BackendInfo

/**
 * A backend that describes what it ran as ComfyUI does, naming its input picture and a model by their paths, and fails
 * to for a picture whose prompt asks it to. Its model makes nothing, so no recipe here picks it by default.
 */
const FLOWS = `export function activate(context) {
  context.backends.register({
    id: 'flows',
    catalog: () => ({ ready: true, models: [{ id: 'flux', name: 'Flux', tiers: ['high'] }], capabilities: [],
      vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }),
    onCatalog: () => () => {},
    generate: async () => { throw new Error('不出图') },
    describe: async (r) => {
      if (r.prompt === '描述失败') throw new Error('找不到这个工作流')
      return { title: 'ComfyUI 工作流（API 格式）', format: 'comfy-api', body: {
        '3': { class_type: 'KSampler', inputs: { seed: r.seed, text: r.prompt } },
        '4': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: '/home/zoe7/models/flux.safetensors' } },
        '10': { class_type: 'LoadImage', inputs: { image: r.init.path } },
      } }
    },
  })
}`

/**
 * The built-in formats, which write the recipe into files, the fake backend, which makes pictures to store, a step
 * whose settings name a model, and the backend above.
 */
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-delivery-'))
  await mkdir(join(dir, 'plugins'))
  for (const plugin of ['formats-basic', 'fake-backend', 'step-background'])
    await symlink(fileURLToPath(new URL(`../../../plugins/${plugin}`, import.meta.url)), join(dir, 'plugins', plugin))
  const flows = {
    schemaVersion: 2,
    id: 'test.flows',
    version: '0.1.0',
    name: 'Flows',
    engines: { '@picreation/plugin-api': `^${API_VERSION}` },
    host: 'host.mjs',
    contributes: { backends: [{ id: 'flows', name: 'Flows' }] },
  }
  await mkdir(join(dir, 'plugins', 'flows'))
  await writeFile(join(dir, 'plugins', 'flows', 'manifest.json'), JSON.stringify(flows))
  await writeFile(join(dir, 'plugins', 'flows', 'host.mjs'), FLOWS)
  kernel = await createKernel({
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    pluginDirs: [join(dir, 'plugins')],
    version: '1.0.0',
    fakeBackend: true,
  })
  const formats = new Promise<void>((resolve) =>
    kernel.on('plugins', ({ plugins }) => plugins.some((p) => p.id === 'picreation.formats-basic' && p.state === 'active') && resolve()),
  )
  // The fake backend's: the recipes here default to its model, and the other backend makes nothing.
  const ready = new Promise<BackendInfo>((resolve) =>
    kernel.on('backend', (b) => b.backends.some((x) => x.id === 'fake' && x.ready) && resolve(b)),
  )
  ;[backend] = await Promise.all([ready, formats])
})

afterAll(async () => {
  await kernel.close()
  await rm(dir, { recursive: true, force: true })
})

const recipe = (prompt: string, seed: number): Recipe => ({
  ...defaultRecipe(
    { model: 'moss-image', tier: 'high', width: 128, height: 96, count: 1 },
    { models: [], samplers: [], schedulers: [], capabilities: [], controls: [] },
  ),
  prompt,
  negative: '模糊',
  seed,
})

/**
 * Adds a picture that shows `width`×`height`, in one colour unless `file` is given, that was made from a recipe (or
 * imported, without one); returns its id.
 */
async function picture(name: string, made: Recipe | null, width = 64, height = 48, at = { x: 0, y: 0 }, file?: Sharp): Promise<string> {
  // A project keeps a file once, so one brought in must not be the same as one that was made.
  const drawn = file ?? sharp({ create: { width, height, channels: 3, background: made ? '#c0603a' : '#3ac060' } })
  const png = await drawn.png().toBuffer()
  return card(name, made, { asset: await kernel.importImage(new Uint8Array(png)), width, height }, at)
}

/** Adds a card that shows `file`, made from a recipe or, without one or not `ran`, imported; returns its id. */
async function card(name: string, made: Recipe | null, file: MediaAsset, at = { x: 0, y: 0 }, ran = true): Promise<string> {
  const params: ImageParams = {
    name,
    recipe: made,
    results: [{ ...file, ...(made ? { made: { recipe: made, inputs: [], seed: made.seed ?? 7, ...(ran ? { at: 1 } : {}) } } : {}) }],
    current: 0,
    size: 260,
    steps: [],
    outputs: {},
  }
  const outcome = await kernel.execute({ command: 'node.create', args: { type: IMAGE, position: at, params } })
  if (!outcome.ok) throw new Error(outcome.message)
  return (outcome.result as { id: string }).id
}

const options = (pictures: string[], o: Partial<ExportOptions> = {}): ExportOptions => ({
  pictures: pictures.map((node) => ({ node })),
  format: 'png',
  quality: 90,
  size: { kind: 'original' },
  naming: NAMING.name,
  metadata: false,
  mark: false,
  ...o,
})

const folder = () => mkdtemp(join(dir, 'out-'))

describe('exporting pictures', () => {
  it.each([
    ['png', { kind: 'original' }, 'png', 64, 48],
    ['jpeg', { kind: 'long', px: 32 }, 'jpeg', 32, 24],
    ['webp', { kind: 'scale', factor: 2 }, 'webp', 128, 96],
    ['png', { kind: 'long', px: 1000 }, 'png', 64, 48],
  ] as const)('writes %s files at the size asked for (%j), never enlarging to a long edge', async (format, size, decoded, w, h) => {
    const id = await picture('塔', recipe('雾中灯塔', 11))
    const out = await folder()
    const result = await kernel.exportPictures(options([id], { format, size }), out, 'job')
    const [file] = await readdir(out)
    const meta = await sharp(join(out, file ?? '')).metadata()
    expect(meta).toMatchObject({ format: decoded, width: w, height: h })
    expect(result).toEqual({ files: 1, bytes: (await readFile(join(out, file ?? ''))).length, folder: out })
  })

  it.each([
    [{ kind: 'original' }, '40×20'],
    [{ kind: 'long', px: 20 }, '20×10'],
    [{ kind: 'scale', factor: 2 }, '80×40'],
  ] as const)('writes a photo as it shows, not as the camera stored it, at the size asked for (%j)', async (size, shown) => {
    const id = await picture('照片', null, 40, 20, { x: 0, y: 0 }, photo(6))
    const out = await folder()
    await kernel.exportPictures(options([id], { size }), out, 'job')
    expect(await lies(join(out, (await readdir(out))[0] ?? ''))).toEqual({ ...UPRIGHT, size: shown })
  })

  it('embeds the recipe as PNG text, and as XMP in JPEG and WebP, only when asked', async () => {
    const id = await picture('塔', recipe('雾中灯塔', 11))
    const read = async (format: ExportOptions['format'], metadata: boolean) => {
      const out = await folder()
      await kernel.exportPictures(options([id], { format, metadata }), out, 'job')
      return sharp(join(out, (await readdir(out))[0] ?? '')).metadata()
    }
    const png = await read('png', true)
    const text = Object.fromEntries((png.comments ?? []).map((c) => [c.keyword, c.text]))
    expect(text['parameters']).toMatch(/^雾中灯塔\nNegative prompt: 模糊\nSteps: 30, .*Seed: 11, Size: 128x96/)
    expect(JSON.parse(text['picreation'] ?? '{}')).toMatchObject({ name: '塔', recipe: { prompt: '雾中灯塔' }, seed: 11 })
    for (const format of ['jpeg', 'webp'] as const) expect((await read(format, true)).xmp?.toString()).toContain('雾中灯塔')
    for (const format of ['png', 'jpeg', 'webp'] as const) {
      const bare = await read(format, false)
      expect([bare.comments, bare.exif, bare.icc]).toEqual([undefined, undefined, undefined])
      expect(bare.xmp?.toString()).not.toContain('雾中灯塔')
    }
  })

  it.each([
    ['png', true],
    ['png', false],
    ['jpeg', true],
    ['jpeg', false],
    ['webp', true],
    ['webp', false],
  ] as const)(
    'says once in a %s file that a model made it, with its recipe or not (%s), and says nothing of a photo',
    async (format, metadata) => {
      const png = await sharp({ create: { width: 64, height: 48, channels: 3, background: '#38c' } })
        .png()
        .toBuffer()
      const source = 'http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia'
      const elsewhere = await sharp(png).jpeg().withXmp(`<x:xmpmeta xmlns:x="adobe:ns:meta/">${source}</x:xmpmeta>`).toBuffer()
      const theirs = aiLabel('acme.cloud', 'theirs')
      const labelled = await kernel.importImage(await labelledPicture(png, theirs))
      const ids = [
        // Its file is from before files were labelled: only the project knows.
        await picture('a', recipe('雾中灯塔', 11)),
        await card('b', recipe('雾中灯塔', 11), { asset: labelled, width: 64, height: 48 }),
        await picture('c', null),
        // Brought in with its settings, which another tool wrote into it.
        await card('d', recipe('雾中灯塔', 11), { asset: await kernel.importImage(png), width: 64, height: 48 }, { x: 0, y: 0 }, false),
        // It says itself that a model made it, but not whose, which is not the app's to say.
        await card('e', null, { asset: await kernel.importImage(elsewhere), width: 64, height: 48 }),
      ]
      const own = readImage((await kernel.session()).document.nodes[ids[0]!])!.results[0]!.asset
      const out = await folder()
      await kernel.exportPictures(options(ids, { format, metadata }), out, 'job')
      const files = (await readdir(out)).sort().map((name) => join(out, name))
      expect((await Promise.all(files.map(fileSays))).map((said) => said.label)).toEqual([
        aiLabel(APP, own.slice(0, 32)),
        theirs,
        undefined,
        undefined,
        undefined,
      ])
      const xmp = await Promise.all(files.slice(0, 2).map(async (file) => String((await sharp(file).metadata()).xmp)))
      expect(xmp.map((text) => text.split('Label').length - 1)).toEqual([1, 1])
    },
  )

  it('labels a sound the project holds without a label in the copy, and counts one whose file takes none', async () => {
    const chunk = (type: string, text = '') => {
      const data = Buffer.from(text)
      const size = Buffer.alloc(4)
      size.writeUInt32LE(data.length)
      return Buffer.concat([Buffer.from(type), size, data])
    }
    const sound = async (name: string, made: boolean, ...chunks: Buffer[]) => {
      const wav = Buffer.concat([chunk('RIFF', 'WAVE'), ...chunks])
      wav.writeUInt32LE(wav.length - 8, 4)
      const asset = await kernel.importMedia(Readable.from(wav))
      return card(name, made ? recipe('海浪', 3) : null, { asset, kind: 'audio', width: 64, height: 48, duration: 1 })
    }
    // Content credentials are signed over the file, so storing it changed nothing.
    const signed = (words: string) => chunk('C2PA', `digitalsourcetype/trainedAlgorithmicMedia ${words}`)
    const ids = [
      await sound('a', true, chunk('data', '海浪')),
      await sound('b', true, signed('证书'), chunk('data', '海浪')),
      await sound('c', true, chunk('fmt ')),
      // Brought in, so the signature of whoever made it stays good.
      await sound('d', false, signed('来件'), chunk('data', '海浪')),
    ]
    const out = await folder()
    expect(await kernel.exportPictures(options(ids), out, 'job')).toMatchObject({ files: 4, unlabelled: 1 })
    const said = await Promise.all(['a.wav', 'b.wav', 'c.wav', 'd.wav'].map((name) => fileSays(join(out, name))))
    expect(said.map(({ label }) => label && (JSON.parse(label) as { ContentProducer: string }).ContentProducer)).toEqual([
      APP,
      APP,
      undefined,
      undefined,
    ])
  })

  it.each([
    [320, 240],
    [1280, 960],
  ])('measures 「AI 生成」 on the picture itself, though the project has it down at %i × %i', async (width, height) => {
    const file = await sharp({ create: { width: 640, height: 480, channels: 3, background: '#275' } })
      .png()
      .toBuffer()
    const id = await card('a', recipe('雾中灯塔', 11), { asset: await kernel.importImage(new Uint8Array(file)), width, height })
    const out = await folder()
    await kernel.exportPictures(options([id], { mark: true }), out, 'job')
    const part = expect.closeTo(0.05, 2)
    expect(await whiteOf(join(out, 'a.png'))).toMatchObject({ high: part, right: part, bottom: part })
  })

  it('shows 「AI 生成」 at the bottom right of a picture stored on its side as that shows', async () => {
    const stored = sharp({ create: { width: 480, height: 640, channels: 3, background: '#275' } }).withMetadata({ orientation: 6 })
    const id = await card('a', recipe('雾中灯塔', 11), {
      asset: await kernel.importImage(new Uint8Array(await stored.jpeg().toBuffer())),
      width: 640,
      height: 480,
    })
    const out = await folder()
    await kernel.exportPictures(options([id], { mark: true }), out, 'job')
    const part = expect.closeTo(0.05, 2)
    expect(await whiteOf(join(out, 'a.png'))).toMatchObject({ high: part, right: part, bottom: part })
    expect(await sharp(join(out, 'a.png')).metadata()).toMatchObject({ width: 640, height: 480 })
  })

  it.each([{ kind: 'original' }, { kind: 'long', px: 480 }, { kind: 'scale', factor: 2 }] as const)(
    'shows 「AI 生成」 at the bottom right of a picture that a model made, a twentieth of its shorter side high, at the size %j',
    async (size) => {
      const ids = [await picture('a', recipe('雾中灯塔', 11), 640, 480), await picture('b', null, 640, 480)]
      const seen = async (mark: boolean) => {
        const out = await folder()
        await kernel.exportPictures(options(ids, { size, mark }), out, 'job')
        return Promise.all(['a.png', 'b.png'].map((name) => whiteOf(join(out, name))))
      }
      const part = expect.closeTo(0.05, 2)
      expect(await seen(true)).toMatchObject([{ high: part, right: part, bottom: part }, undefined])
      expect(await seen(false)).toEqual([undefined, undefined])
    },
  )

  describe('of a state of a picture that is not the one in use', () => {
    const settings = [{ factor: 2 }, { factor: 3 }]
    /** A picture two steps went over, 64, 32 and 16 px wide; each state by the step that made it, null for the picture as made. */
    async function edited() {
      const node = await picture('塔', recipe('雾中灯塔', 11))
      const png = (width: number) =>
        sharp({ create: { width, height: 12, channels: 3, background: '#24a' } })
          .png()
          .toBuffer()
      const [first, second] = [
        await kernel.importImage(new Uint8Array(await png(32))),
        await kernel.importImage(new Uint8Array(await png(16))),
      ]
      const p = readImage((await kernel.session()).document.nodes[node])!
      const original = p.results[0]!.asset
      const steps = settings.map((settings, i) => ({ id: `s${i}`, on: true, kind: 'test.steps:scale', version: 1, settings }))
      const made = (i: number, asset: string, input: string) => {
        const { id: _id, on: _on, ...step } = steps[i]!
        return { [`s${i}`]: { asset, width: [32, 16][i]!, height: 12, made: { input, step } } }
      }
      const params = { ...p, steps, outputs: { ...made(0, first, original), ...made(1, second, first) } }
      const outcome = await kernel.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } })
      if (!outcome.ok) throw new Error(outcome.message)
      return { node: (outcome.result as { id: string }).id, assets: { null: original, s0: first } }
    }

    it.each([
      [null, 64, []],
      ['s0', 32, settings.slice(0, 1)],
    ])('writes that state, and the steps up to it alone: %s', async (step, width, went) => {
      const { node, assets } = await edited()
      const out = await folder()
      const state = { step, asset: assets[`${step}` as 's0'] }
      await kernel.exportPictures({ ...options([], { metadata: true }), pictures: [{ node, state }] }, out, 'job')
      const file = await sharp(join(out, (await readdir(out))[0] ?? '')).metadata()
      const says = JSON.parse(file.comments?.find((c) => c.keyword === 'picreation')?.text ?? '{}') as { edits?: { settings: object }[] }
      expect([file.width, (says.edits ?? []).map((edit) => edit.settings)]).toEqual([width, went])
    })

    it('keeps an earlier edit and its recipe apart from a new result with the same file', async () => {
      const { node } = await edited()
      const p = readImage((await kernel.session()).document.nodes[node])!
      const { asset, width, height } = p.outputs['s1']!
      const made = { recipe: recipe('雪中灯塔', 22), inputs: [], seed: 22 }
      const results = [...p.results, { asset, width, height, made }]
      await kernel.execute({ command: 'node.setParams', args: { id: node, params: { results } } })
      await kernel.execute({ command: 'image.setCurrent', args: { id: node, index: 1 } })
      const pictures = [{ node }, { node, result: 0 }, { node, state: { step: 's1', asset } }]
      const out = await folder()
      await kernel.exportPictures(options([], { pictures, metadata: true, naming: '{n}' }), out, 'job')
      const read = async (name: string) => {
        const { width, comments } = await sharp(join(out, name)).metadata()
        const meta: unknown = JSON.parse(comments?.find((c) => c.keyword === 'picreation')?.text ?? '{}')
        return { width, meta }
      }
      expect(await Promise.all(['01.png', '02.png', '03.png'].map(read))).toMatchObject([
        { width: 16, meta: { recipe: { prompt: '雪中灯塔' }, seed: 22, edits: [] } },
        { width: 64, meta: { recipe: { prompt: '雾中灯塔' }, seed: 11, edits: [] } },
        { width: 16, meta: { recipe: { prompt: '雾中灯塔' }, seed: 11, edits: settings.map((settings) => ({ settings })) } },
      ])
    })

    it('does not substitute the current plain recipe for a studio run that made the same preview', async () => {
      const node = await picture('渡船', recipe('渡船', 5))
      const p = readImage((await kernel.session()).document.nodes[node])!
      const result = p.results[0]!
      const studio = { spec: { kind: 'layerd', layers: 2 }, media: [{ kind: 'image', asset: result.asset, width: 64, height: 48 }] }
      const first = { ...result, made: { recipe: { ...p.recipe!, creation: { studio } }, inputs: [], at: 4 } }
      const pictures = [{ node, state: { step: null, asset: result.asset, at: 4 } }]
      const out = await folder()
      const exportFirst = () => kernel.exportPictures(options([], { pictures, metadata: true }), out, 'job')
      const set = (results: object[]) =>
        kernel.execute({ command: 'node.setParams', args: { id: node, params: { results, current: results.length - 1 } } })
      await set([first, result])
      await exportFirst()
      const png = await kernel.importImage(await readFile(join(out, '渡船.png')))
      expect((await kernel.pictureInfo(png)).recipe).toBeNull()
      await set([result])
      await expect(exportFirst()).rejects.toThrow('要导出的图片已删除')
    })

    it('refuses one that is gone, and writes no other in its place', async () => {
      const { node } = await edited()
      const out = await folder()
      const state = { step: 's0', asset: `${'f'.repeat(64)}.png` }
      const pictures = [{ node, state }]
      await expect(kernel.exportPictures({ ...options([]), pictures }, out, 'job')).rejects.toThrow('要导出的图片已删除，请重新选择')
      expect(await readdir(out)).toEqual([])
    })
  })

  it('changes nothing in the project, whatever the files say and show', async () => {
    const id = await picture('塔', recipe('雾中灯塔', 11), 640, 480)
    const project = async () => {
      const { document, rev } = await kernel.session()
      const assets = dirname(kernel.assetPath(readImage(document.nodes[id])!.results[0]!.asset)!)
      const files = (await readdir(assets)).sort()
      return { document, rev, files, bytes: await Promise.all(files.map((name) => readFile(join(assets, name)))) }
    }
    const before = await project()
    for (const on of [true, false]) await kernel.exportPictures(options([id], { mark: on, metadata: on }), await folder(), 'job')
    await kernel.saveSheet(
      { pictures: [{ node: id }], title: '', columns: 1, tile: 96, background: 'dark', format: 'png', mark: true },
      await folder(),
    )
    expect(await project()).toEqual(before)
  })

  it('names files by the naming rule, and never writes over a file already in the folder', async () => {
    const a = await picture('灯塔', recipe('a', 5), 64, 48, { x: 0, y: 0 })
    const b = await picture('灯塔', recipe('b', 6), 64, 48, { x: 400, y: 0 })
    const c = await picture('港/口', null, 64, 48, { x: 800, y: 0 })
    const name = async (naming: string, existing = '') => {
      const out = await folder()
      if (existing) await writeFile(join(out, existing), 'kept')
      await kernel.exportPictures(options([a, b, c], { naming }), out, 'job')
      return { files: (await readdir(out)).sort(), kept: existing && (await readFile(join(out, existing), 'utf8')) }
    }
    const now = new Date()
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
    expect((await name(NAMING.name)).files).toEqual(['港_口.png', '灯塔 (2).png', '灯塔.png'])
    expect((await name(NAMING.numbered)).files).toEqual(['01-灯塔.png', '02-灯塔.png', '03-港_口.png'])
    expect((await name('{seed}_{name}')).files).toEqual(['5_灯塔.png', '6_灯塔.png', '_港_口.png'])
    expect(await name('{date}-{n}', `${today}-01.png`)).toEqual({
      files: [`${today}-01 (2).png`, `${today}-01.png`, `${today}-02.png`, `${today}-03.png`],
      kept: 'kept',
    })
  })

  it('streams an export as a zip that unzip reads, with the files named in UTF-8', async () => {
    const a = await picture('灯塔', recipe('a', 5))
    const b = await picture('海', null, 32, 32, { x: 400, y: 0 })
    const path = await kernel.prepareDownload('zip', options([a, b], { format: 'jpeg' }))
    const download = kernel.download(path.split('/')[2] ?? '')
    const chunks: Uint8Array[] = []
    await download?.send(async (chunk) => void chunks.push(chunk))
    const zip = join(await folder(), 'export.zip')
    await writeFile(zip, Buffer.concat(chunks))
    expect(execFileSync('unzip', ['-tq', zip]).toString()).toContain('No errors detected')
    expect(execFileSync('unzip', ['-Z1', zip]).toString().trim().split('\n')).toEqual(['灯塔.jpg', '海.jpg'])
    expect(download?.name).toMatch(/\.zip$/)
  })

  it('downloads one picture as its own file, named and encoded as an export to a folder', async () => {
    const a = await picture('灯塔', recipe('a', 5))
    const path = await kernel.prepareDownload('file', options([a], { format: 'jpeg' }))
    const download = kernel.download(path.split('/')[2] ?? '')
    const chunks: Uint8Array[] = []
    await download?.send(async (chunk) => void chunks.push(chunk))
    expect([download?.name, download?.type]).toEqual(['灯塔.jpg', 'image/jpeg'])
    expect((await sharp(Buffer.concat(chunks)).metadata()).format).toBe('jpeg')
  })
})

describe('a picture made by a backend that describes what it ran', () => {
  /** A picture made by `backend` from another picture, with seed 4242 where its recipe leaves the seed to each run. */
  async function madeBy(backend: string, prompt = '雾中灯塔'): Promise<string> {
    const source = await picture('参考', null)
    const input = readImage((await kernel.session()).document.nodes[source])?.results[0]?.asset ?? ''
    const made: Recipe = { ...recipe(prompt, 0), model: 'flux', seed: null }
    const png = await sharp({ create: { width: 64, height: 48, channels: 3, background: '#2a4' } })
      .png()
      .toBuffer()
    const asset = await kernel.importImage(new Uint8Array(png))
    const provenance = { app: '1.0.0', backend: { id: backend, plugin: 'test.flows', version: '0.1.0' }, models: [] }
    const params: ImageParams = {
      name: '塔',
      recipe: made,
      results: [
        {
          asset,
          width: 64,
          height: 48,
          made: { recipe: made, inputs: [{ role: 'init', node: source, asset: input }], seed: 4242, provenance },
        },
      ],
      current: 0,
      size: 260,
      steps: [],
      outputs: {},
    }
    const outcome = await kernel.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } })
    if (!outcome.ok) throw new Error(outcome.message)
    return (outcome.result as { id: string }).id
  }

  /** The text chunks of `id` exported as a PNG with its recipe, and the file. */
  async function exported(id: string): Promise<{ text: Record<string, string>; file: string }> {
    const out = await folder()
    await kernel.exportPictures(options([id], { metadata: true }), out, 'job')
    const file = join(out, (await readdir(out))[0] ?? '')
    const { comments = [] } = await sharp(file).metadata()
    return { text: Object.fromEntries(comments.map((c) => [c.keyword, c.text])), file }
  }

  const graphOf = (text: Record<string, string>) =>
    JSON.parse(text['prompt'] ?? 'null') as Record<string, { inputs: Record<string, unknown> }>

  it('a PNG exported from a ComfyUI run carries the graph with the seed it used', async () => {
    const { text } = await exported(await madeBy('flows'))
    expect(graphOf(text)['3']?.inputs).toEqual({ seed: 4242, text: '雾中灯塔' })
  })

  it('the exported graph holds no absolute path', async () => {
    const { text } = await exported(await madeBy('flows'))
    expect(text['prompt']).not.toContain(dir)
    expect(text['prompt']).not.toContain('zoe7')
    expect(graphOf(text)['4']?.inputs['ckpt_name']).toBe('flux.safetensors')
    expect(graphOf(text)['10']?.inputs['image']).toMatch(/^[^/\\]+\.png$/)
  })

  it('a PNG from another backend carries no ComfyUI prompt', async () => {
    const { text } = await exported(await madeBy('fake'))
    expect([text['prompt'], JSON.parse(text['picreation'] ?? '{}').name]).toEqual([undefined, '塔'])
  })

  it('a failing describe still exports the picture', async () => {
    const { text } = await exported(await madeBy('flows', '描述失败'))
    expect([text['prompt'], JSON.parse(text['picreation'] ?? '{}').recipe.prompt]).toEqual([undefined, '描述失败'])
  })

  it('a PNG carrying ComfyUI’s graph imports with the recipe PiCreation wrote', async () => {
    const { file } = await exported(await madeBy('flows'))
    const asset = await kernel.importImage(new Uint8Array(await readFile(file)))
    expect(await kernel.pictureInfo(asset)).toMatchObject({ importer: 'PiCreation 生成参数', recipe: { prompt: '雾中灯塔' } })
  })
})

describe('made pictures', () => {
  /** Runs a new card with `changes` to its recipe, over `init` when given; gives its recipe and the file of its result. */
  async function run(changes: Partial<Recipe>, init?: string): Promise<{ made: Recipe; asset: string }> {
    const plain = defaultRecipe({ model: '', tier: '', width: 128, height: 96, count: 1 }, backend, '雾中灯塔')
    const made = fitRecipe({ ...plain, ...changes }, backend)
    const params: ImageParams = { name: '塔', recipe: made, results: [], current: 0, size: 260, steps: [], outputs: {} }
    const created = await kernel.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 2000 }, params } })
    if (!created.ok) throw new Error(created.message)
    const id = (created.result as { id: string }).id
    if (init)
      await kernel.execute({ command: 'edge.connect', args: { from: { node: init, port: 'image' }, to: { node: id, port: 'init' } } })
    let seen = false
    const done = new Promise<RunState[]>((resolve) =>
      kernel.on('runs', (runs) => {
        if (runs.some((r) => r.node === id)) seen = true
        else if (seen) resolve(runs)
      }),
    )
    await kernel.run([id])
    await done
    return { made, asset: readImage((await kernel.session()).document.nodes[id])?.results[0]?.asset ?? '' }
  }

  it('carry their recipe and seed in the file, which importing it reads back', async () => {
    const { made, asset } = await run({ seed: 42 })
    expect(await kernel.pictureInfo(asset)).toMatchObject({ importer: 'PiCreation 生成参数', recipe: { ...made, seed: 42 } })
  })

  it('are drawn over a photo as it shows, not as the camera stored it', async () => {
    const taken = await picture('照片', null, 40, 20, { x: 0, y: 0 }, photo(6))
    const { asset } = await run({ width: 128, height: 64, strength: 0 }, taken)
    expect(await lies(kernel.assetPath(asset) ?? '')).toEqual({ ...UPRIGHT, size: '128×64' })
  })
})

describe('contact sheets', () => {
  it('lays the pictures out in the columns asked for, each in a tile of the size asked for', async () => {
    const ids = [await picture('一', recipe('a', 1)), await picture('二', recipe('b', 2), 48, 64), await picture('三', null)]
    const sheet = async (columns: number, tile: number) => {
      const out = await folder()
      await kernel.saveSheet(
        { pictures: ids.map((node) => ({ node })), title: '海边', columns, tile, background: 'white', format: 'png', mark: false },
        out,
      )
      const [file] = await readdir(out)
      expect(file).toMatch(/^海边 \d{4}-\d{2}-\d{2}\.png$/)
      return sharp(join(out, file ?? '')).metadata()
    }
    const wide = await sheet(3, 200)
    const tall = await sheet(1, 200)
    // Three tiles side by side, plus margins and gaps no wider than a tile; or one above the other.
    expect(wide.width).toBeGreaterThan(600)
    expect(wide.width).toBeLessThan(800)
    expect(tall.width).toBeLessThan(400)
    expect(tall.height).toBeGreaterThan(600)
    expect((await sheet(3, 400)).width).toBeGreaterThan(1200)
  })

  it('shows a photo stored on its side as the same one stored upright', async () => {
    const pixels = async (orientation: number) => {
      const path = join(await folder(), 'photo.png')
      await photo(orientation).png().toFile(path)
      const shown = { kind: 'image' as const, name: '照片', asset: '', path, width: 40, height: 20, recipe: null, edits: [] }
      const options: SheetOptions = { pictures: [], title: '海边', columns: 1, tile: 200, background: 'white', format: 'png', mark: false }
      return sharp(await contactSheet([shown], options, new Date(0)))
        .raw()
        .toBuffer()
    }
    const [turned, upright] = [await pixels(6), await pixels(1)]
    // Where two colours meet, one enlarged along its other side first comes out a little otherwise.
    expect(turned.some((value, i) => Math.abs(value - (upright[i] ?? 0)) > 200)).toBe(false)
  })

  it.each([
    ['a label of its own with a picture in it that a model made', recipe('a', 1), APP],
    ['none when all of its pictures were brought in', null, undefined],
  ])('have %s', async (_, made, producer) => {
    const ids = [await picture('照片', null), await picture('图', made)]
    const out = await folder()
    await kernel.saveSheet(
      { pictures: ids.map((node) => ({ node })), title: '', columns: 2, tile: 96, background: 'white', format: 'webp', mark: false },
      out,
    )
    const { label } = await fileSays(join(out, (await readdir(out))[0]!))
    expect(label && (JSON.parse(label) as { ContentProducer: string }).ContentProducer).toBe(producer)
  })

  /** The file of a sheet of pictures `ids` that shows 「AI 生成」 where it should, or that nobody asked for it. */
  async function sheetOf(ids: string[], mark: boolean): Promise<Buffer> {
    const out = await folder()
    const pictures = ids.map((node) => ({ node }))
    await kernel.saveSheet({ pictures, title: '海边', columns: 2, tile: 320, background: 'dark', format: 'png', mark }, out)
    return readFile(join(out, (await readdir(out))[0]!))
  }

  it('show 「AI 生成」 in a strip of its own below the pictures when a model made any of them', async () => {
    const ids = [await picture('照片', null), await picture('图', recipe('a', 1))]
    const [plain, marked] = [await sheetOf(ids, false), await sheetOf(ids, true)]
    const { width, height } = await sharp(plain).metadata()
    const above = await sharp(marked).extract({ left: 0, top: 0, width, height }).raw().toBuffer()
    expect(above.equals(await sharp(plain).raw().toBuffer())).toBe(true)
    // What the sheet has anyway is covered, which leaves the strip.
    const cover = { create: { width, height, channels: 3, background: 'black' } } as const
    const strip = await sharp(marked)
      .composite([{ input: cover, gravity: 'north' }])
      .png()
      .toBuffer()
    // At least a twentieth of the sheet's shorter side, but for the soft edge of the letters.
    expect((await whiteOf(strip))?.high).toBeGreaterThan(0.048)
  })

  it('show no 「AI 生成」 when all of their pictures were brought in', async () => {
    const ids = [await picture('照片', null), await picture('图', null)]
    expect((await sheetOf(ids, true)).equals(await sheetOf(ids, false))).toBe(true)
  })

  it('names a model missing from the library as the recipe does, never by its hash', async () => {
    const sha256 = 'e'.repeat(64)
    const made = { ...recipe('a', 3), model: `sha256:${sha256}`, refs: [{ kind: 'model' as const, name: 'Juggernaut XL', sha256 }] }
    const id = await picture('灯塔', made)
    // The captions are drawn from an SVG laid over the sheet: what it says is what the picture shows.
    const composite = vi.spyOn(sharp.prototype as Sharp, 'composite')
    try {
      await kernel.saveSheet(
        { pictures: [{ node: id }], title: '', columns: 1, tile: 400, background: 'white', format: 'png', mark: false },
        await folder(),
      )
      const svg = composite.mock.calls.flatMap(([layers]) => layers ?? []).map((l) => String(l.input))
      expect(svg.join('')).toContain('Juggernaut XL')
      expect(svg.join('')).not.toContain('sha256:')
    } finally {
      composite.mockRestore()
    }
  })

  it('cuts a long model name alone under a picture, so its steps and seed still show', async () => {
    const sha256 = 'f'.repeat(64)
    const name = 'juggernaut-xl-v9-rundiffusion-photo-2-40'
    const made = { ...recipe('a', 3), steps: 30, model: `sha256:${sha256}`, refs: [{ kind: 'model' as const, name, sha256 }] }
    const id = await picture('灯塔', made)
    const composite = vi.spyOn(sharp.prototype as Sharp, 'composite')
    try {
      await kernel.saveSheet(
        { pictures: [{ node: id }], title: '', columns: 1, tile: 320, background: 'white', format: 'png', mark: false },
        await folder(),
      )
      const svg = composite.mock.calls.flatMap(([layers]) => layers ?? []).map((l) => String(l.input))
      expect(name).toHaveLength(40)
      expect(svg.join('')).toMatch(/juggernaut[^<]*…\u300030 步\u3000种子 3</)
    } finally {
      composite.mockRestore()
    }
  })

  it('refuses a sheet larger than an image file can hold', async () => {
    const ids = await Promise.all(Array.from({ length: 16 }, (_, i) => picture(String(i), null, 48, 64)))
    const o = {
      pictures: ids.map((node) => ({ node })),
      title: '',
      columns: 1,
      tile: 1024,
      background: 'dark' as const,
      format: 'webp' as const,
      mark: false,
    }
    await expect(kernel.saveSheet(o, await folder())).rejects.toThrow(/过大/)
  })
})

describe('recipe files', () => {
  it('are saved into a folder under the picture’s name, never over a file there', async () => {
    const id = await picture('灯塔', recipe('灯塔的描述', 4))
    const out = await folder()
    await kernel.saveRecipes([id], out)
    await kernel.saveRecipes([id], out)
    const files = (await readdir(out)).sort()
    const plan = importRecipes(await readFile(join(out, files[0] ?? ''), 'utf8'), { x: 0, y: 0 })
    expect([files, typeof plan === 'string' ? plan : plan.nodes.map((n) => n.params.name)]).toEqual([
      ['灯塔 (2).picreation-recipe.json', '灯塔.picreation-recipe.json'],
      ['灯塔'],
    ])
  })

  /** An inpaint step's call, painted with `mask`. */
  const inpaint = (mask: string | null) => ({
    kind: 'picreation.steps-basic:inpaint',
    version: 1,
    settings: { mask, prompt: '', strength: 1, seed: null, count: 1 },
  })
  /** A step's settings, of which its mask names a file. */
  const maskOnly = () => ({ settings: { mask: { type: 'mask' as const, title: '遮罩' } } })

  it('make the same pictures again, with their recipes, the settings of edits that ran or wait to, and the lines among them', async () => {
    const outside = await picture('外面', recipe('外面', 1))
    const a = await picture('甲', recipe('甲的描述', 2))
    const b = await picture('乙', recipe('乙的描述', 3), 64, 48, { x: 400, y: 0 })
    await kernel.execute({ command: 'edge.connect', args: { from: { node: a, port: 'image' }, to: { node: b, port: 'init' } } })
    await kernel.execute({ command: 'edge.connect', args: { from: { node: outside, port: 'image' }, to: { node: a, port: 'control' } } })
    const painted = { id: 's1', on: true, ...inpaint(null) }
    const upscale = {
      id: 's2',
      on: false,
      kind: 'picreation.steps-basic:upscale',
      version: 1,
      settings: { factor: 2, strength: 0.3, seed: null },
    }
    await kernel.execute({ command: 'image.setSteps', args: { id: b, steps: [painted, upscale] } })
    await kernel.execute({ command: 'image.putStep', args: { id: b, after: 's1', step: { ...upscale, id: 'd' } } })
    const before = (await kernel.session()).document
    const file = recipeFile(before, [a, b], [{ id: 'moss-image', name: 'MOSS Image' }], maskOnly)
    const plan = importRecipes(JSON.stringify(file), { x: 5000, y: 5000 })
    if (typeof plan === 'string') throw new Error(plan)
    const pasted = await kernel.execute({ command: 'canvas.paste', args: plan })
    if (!pasted.ok) throw new Error(pasted.message)
    const [a2, b2] = (pasted.result as { ids: string[] }).ids
    const after = (await kernel.session()).document
    const made = (id: string | undefined) => readImage(after.nodes[id ?? ''])
    expect(made(a2)).toMatchObject({ name: '甲', recipe: readImage(before.nodes[a])?.recipe, results: [] })
    expect(made(b2)?.recipe).toEqual(readImage(before.nodes[b])?.recipe)
    expect(made(b2)?.steps).toEqual([painted, upscale])
    expect(inputEdges(after, b2 ?? '').map((e) => [e.edge.from.node, e.role])).toEqual([[a2, 'init']])
    // The picture outside the file is named, not connected.
    expect(inputEdges(after, a2 ?? '')).toEqual([])
    expect(file?.pictures[0]?.inputs).toEqual([{ role: 'control', name: '外面' }])
    expect(file?.pictures[0]?.model).toEqual({ id: 'moss-image', name: 'MOSS Image' })
  })

  it('refuses standalone settings for a studio recipe, even among ordinary pictures, and exports only the finished image', async () => {
    const plain = await picture('临海', recipe('蓝天', 7))
    const source = readImage((await kernel.session()).document.nodes[plain])!.results[0]!
    const studio = {
      spec: { kind: 'layerd' as const, layers: 2 },
      media: [{ kind: 'image' as const, asset: source.asset, width: source.width, height: source.height }],
    }
    const id = await picture('合成图', { ...recipe('灯塔', 5), creation: { studio } })
    const out = await folder()
    await expect(kernel.saveRecipes([plain, id], out)).rejects.toThrow(/复制整张卡片或导出项目/)
    expect(await readdir(out)).toEqual([])
    expect(await kernel.recipeText([id])).toBeNull()
    await kernel.exportPictures(options([id], { metadata: true }), out, 'job')
    const file = await readFile(join(out, '合成图.png'))
    expect(file.includes(source.asset)).toBe(false)
    expect((await kernel.pictureInfo(await kernel.importImage(file))).recipe).toBeNull()
  })

  it('does not export a plain recipe in place of a detached model preview', () => {
    const result = { asset: `${'1'.repeat(64)}.png`, width: 768, height: 768, mesh: `${'2'.repeat(64)}.glb` }
    const params = { name: '船', recipe: recipe('海面', 1), size: 200, current: 0, results: [result] }
    const node = { id: 'a', type: IMAGE, position: { x: 0, y: 0 }, params }
    expect(() => recipeFile({ nodes: { a: node }, edges: {} }, ['a'], [], maskOnly)).toThrow('复制整张卡片或导出项目')
  })

  it('keeps recognized text and project-only settings out of standalone exports even after a change to a plain recipe', async () => {
    const id = await picture('校对图', recipe('普通配方', 5))
    const p = readImage((await kernel.session()).document.nodes[id])!
    const studioData = { lines: [{ text: '私人识别结果', box: [0, 0, 1, 1], score: 0.95 }] }
    const results = [{ ...p.results[0], studioData }]
    expect(await kernel.execute({ command: 'node.setParams', args: { id, params: { results } } })).toMatchObject({ ok: true })
    const out = await folder()
    await expect(kernel.saveRecipes([id], out)).rejects.toThrow('复制整张卡片或导出项目')
    expect(await kernel.recipeText([id])).toBeNull()
    await kernel.exportPictures(options([id], { metadata: true }), out, 'job')
    const file = await readFile(join(out, '校对图.png'))
    expect(file.includes('私人识别结果')).toBe(false)
    expect((await kernel.pictureInfo(await kernel.importImage(file))).recipe).toBeNull()
  })

  it('labels a detached secondary image even if only the original studio card records who made it', async () => {
    const extra = await picture('深度', null, 32, 24)
    const image = readImage((await kernel.session()).document.nodes[extra])!.results[0]!
    const id = await picture('场景', recipe('山', 3))
    const p = readImage((await kernel.session()).document.nodes[id])!
    const results = [{ ...p.results[0], extras: [{ ...image, kind: 'image' }] }]
    expect(await kernel.execute({ command: 'node.setParams', args: { id, params: { results } } })).toMatchObject({ ok: true })
    const out = await folder()
    await kernel.exportPictures(options([extra]), out, 'job')
    expect((await fileSays(join(out, '深度.png'))).label).toBe(aiLabel(APP, image.asset.slice(0, 32)))
  })

  it('never lets a separate recipe file select project media for a studio operation or a masked edit', () => {
    const asset = `${'e'.repeat(64)}.png`
    const studio = { spec: { kind: 'layerd', layers: 3 }, media: [{ kind: 'image', asset, width: 64, height: 48 }] }
    const edit = { id: 's', on: true, ...inpaint(asset) }
    const imported = (creation: object) => {
      const p = {
        name: '图',
        size: 80,
        position: { x: 0, y: 0 },
        model: { id: 'm' },
        recipe: { ...recipe('灯塔', 1), creation },
        edits: [edit],
        inputs: [],
      }
      return importRecipes(JSON.stringify({ app: 'PiCreation', kind: 'recipes', version: 2, exported: '', pictures: [p] }), p.position)
    }
    expect(imported({ studio })).toMatch(/无法携带创作工具所需的素材/)
    const plain = imported({})
    if (typeof plain === 'string') throw new Error(plain)
    expect(plain.nodes[0]?.params.steps[0]?.settings['mask']).toBeNull()
  })

  it('carry the values of plugins’ recipe fields, kept whether their plugin is here or not', async () => {
    const plugins = { 'acme.style': { style: 'ink', strength: 0.4 } }
    const a = await picture('甲', { ...recipe('甲', 2), plugins })
    const file = recipeFile((await kernel.session()).document, [a], [], maskOnly)
    const plan = importRecipes(JSON.stringify(file), { x: 0, y: 0 })
    if (typeof plan === 'string') throw new Error(plan)
    const pasted = await kernel.execute({ command: 'canvas.paste', args: plan })
    if (!pasted.ok) throw new Error(pasted.message)
    const [a2] = (pasted.result as { ids: string[] }).ids
    expect(readImage((await kernel.session()).document.nodes[a2 ?? ''])?.recipe?.plugins).toEqual(plugins)
  })

  it('keeps the editable lettering of the shown result when the layout on its card has since changed', async () => {
    const creation: Recipe['creation'] = {
      regions: [{ label: 'text', caption: '蓝色标题', text: '风起\n云涌', bbox: [0.1, 0.2, 0.9, 0.4] }],
    }
    const id = await picture('海报', { ...recipe('海岸', 2), creation })
    const [first] = readImage((await kernel.session()).document.nodes[id])!.results
    const newer = recipe('海岸', 3)
    const results = [first, { ...first, made: { recipe: newer, inputs: [], seed: 3 } }]
    await kernel.execute({ command: 'node.setParams', args: { id, params: { recipe: newer, results, current: 0 } } })
    const file = recipeFile((await kernel.session()).document, [id], [], maskOnly)
    const imported = importRecipes(JSON.stringify(file), { x: 0, y: 0 })
    if (typeof imported === 'string') throw new Error(imported)
    expect(file?.pictures[0]?.recipe.creation).toEqual(creation)
    expect(imported.nodes[0]?.params.recipe).toMatchObject({ prompt: '海岸', creation })
  })

  it('carry the description a text on an old line gives a picture, not the one under it', async () => {
    const a = await picture('甲', recipe('甲自己的描述', 2))
    const made = await kernel.execute({
      command: 'node.create',
      args: { type: TEXT, position: { x: -400, y: 0 }, params: { name: '文本 1', text: '雪中灯塔' } },
    })
    if (!made.ok) throw new Error(made.message)
    const text = (made.result as { id: string }).id
    await kernel.execute({ command: 'edge.connect', args: { from: { node: text, port: TEXT_OUT }, to: { node: a, port: PROMPT } } })
    const file = recipeFile((await kernel.session()).document, [a], [], maskOnly)
    expect(file?.pictures[0]?.recipe.prompt).toBe('雪中灯塔')
  })

  it('carry a model named by its file’s hash, with its name, so a machine whose backends lack it finds the file by the hash', async () => {
    const sha256 = 'e'.repeat(64)
    const model = `sha256:${sha256}`
    const a = await picture('甲', { ...recipe('甲', 2), model })
    const file = recipeFile((await kernel.session()).document, [a], [{ id: model, name: 'Juggernaut XL' }], maskOnly)
    const plan = importRecipes(JSON.stringify(file), { x: 0, y: 0 })
    if (typeof plan === 'string') throw new Error(plan)
    expect(plan.nodes[0]?.params.recipe).toMatchObject({ model, refs: [{ kind: 'model', name: 'Juggernaut XL', sha256 }] })
  })

  it('name the model picked after an import, not the one the imported recipe named', async () => {
    const imported = { ...recipe('甲', 2), model: 'moss-image-sft', refs: [{ kind: 'model' as const, name: 'sd_xl_base_1.0' }] }
    const a = await picture('甲', fitChange(imported, { model: 'moss-image-base' }, backend))
    const file = recipeFile((await kernel.session()).document, [a], backend.models, maskOnly)
    const plan = importRecipes(JSON.stringify(file), { x: 0, y: 0 })
    if (typeof plan === 'string') throw new Error(plan)
    expect(plan.nodes[0]?.params.recipe).toMatchObject({ model: 'moss-image-base', refs: [] })
  })

  it.each<[string, number | null, Partial<Recipe>, string]>([
    ['the seed its shown result was drawn with, its recipe leaving the seed random', null, {}, 'Seed: 7, '],
    ['the seed its recipe fixes once it was changed after its result', 2, { seed: 9, cfg: 4 }, 'Seed: 9, '],
    ['no seed once its recipe, leaving the seed random, was changed after its result', null, { cfg: 4 }, ''],
  ])('read as A1111 text, with the model by its name and short hash, carry %s', async (_, seed, change, said) => {
    const sha256 = 'e'.repeat(64)
    const model = `sha256:${sha256}`
    const a = await picture('甲', { ...recipe('雪中灯塔', 0), seed, model, refs: [{ kind: 'model', name: 'Juggernaut XL', sha256 }] })
    if (Object.keys(change).length) await kernel.execute({ command: 'image.setRecipe', args: { id: a, recipe: change } })
    const text = await kernel.recipeText([a])
    const cfg = change.cfg ?? 3
    expect(text?.split('\n')).toEqual([
      '雪中灯塔',
      'Negative prompt: 模糊',
      `Steps: 30, Sampler: euler, Schedule type: moss, CFG scale: ${cfg}, Shift: 5, ${said}Size: 128x96, Model hash: eeeeeeeeee, Model: Juggernaut XL, Model id: ${model}, Tier: high`,
    ])
  })

  it('read as A1111 text, carry the LoRAs and the VAE by their names and short hashes, as its result recorded them', async () => {
    const made = { ...recipe('雪中灯塔', 5), loras: [{ id: 'ink', strength: 0.8 }], vae: 'ft-mse' }
    const a = await picture('甲', made)
    const [first] = readImage((await kernel.session()).document.nodes[a])?.results ?? []
    if (!first?.made) throw new Error('the picture has no result')
    const models = [
      { kind: 'lora' as const, id: 'ink', name: 'ink_style', sha256: '1'.repeat(64) },
      { kind: 'vae' as const, id: 'ft-mse', name: 'vae-ft-mse', sha256: '2'.repeat(64) },
    ]
    const provenance = { app: '1.2.3', backend: { id: 'local', plugin: 'acme.local', version: '1' }, models }
    const results = [{ ...first, made: { ...first.made, provenance } }]
    await kernel.execute({ command: 'node.setParams', args: { id: a, params: { results } } })
    const line = (await kernel.recipeText([a]))?.split('\n')[2]
    expect(line).toBe(
      'Steps: 30, Sampler: euler, Schedule type: moss, CFG scale: 3, Shift: 5, Seed: 5, Size: 128x96, Model: moss-image, ' +
        'Model id: moss-image, Tier: high, VAE hash: 2222222222, VAE: vae-ft-mse, LoRAs: ink:0.8, ' +
        'Lora hashes: "ink_style: 1111111111", Version: PiCreation 1.2.3',
    )
  })

  it('carry the settings of an older result a picture shows, made by another run, and the picture’s own once it shows its newest', async () => {
    const a = await picture('甲', recipe('旧的描述', 2))
    const [first] = readImage((await kernel.session()).document.nodes[a])?.results ?? []
    if (!first) throw new Error('the picture has no result')
    const newer = recipe('新的描述', 3)
    const results = [first, { ...first, made: { recipe: newer, inputs: [], seed: 3 } }]
    await kernel.execute({ command: 'node.setParams', args: { id: a, params: { recipe: newer, results, current: 0 } } })
    const older = recipeFile((await kernel.session()).document, [a], [], maskOnly)
    await kernel.execute({ command: 'image.setCurrent', args: { id: a, index: 1 } })
    const newest = recipeFile((await kernel.session()).document, [a], [], maskOnly)
    expect([older, newest].map((file) => file?.pictures[0]?.recipe.prompt)).toEqual(['旧的描述', '新的描述'])
  })

  it('carry the prompt an older result was made from, a snippet still feeding the picture, with the snippet’s words in it once, as they were then', async () => {
    const a = await picture('甲', recipe('狗', 2))
    const made = await kernel.execute({
      command: 'node.create',
      args: { type: TEXT, position: { x: -400, y: 0 }, params: { name: '提示词片段 1', text: '水彩' } },
    })
    if (!made.ok) throw new Error(made.message)
    const text = (made.result as { id: string }).id
    await kernel.execute({ command: 'edge.connectText', args: { from: text, to: a, mode: 'after' } })
    const [first] = readImage((await kernel.session()).document.nodes[a])?.results ?? []
    if (!first) throw new Error('the picture has no result')
    const older = { ...first, made: { recipe: recipe('猫，水彩', 2), ownPrompt: '猫', inputs: [], seed: 2 } }
    const newest = { ...first, made: { recipe: recipe('狗，水彩', 2), ownPrompt: '狗', inputs: [], seed: 2 } }
    await kernel.execute({ command: 'node.setParams', args: { id: a, params: { results: [older, newest], current: 0 } } })
    await kernel.execute({ command: 'node.setParams', args: { id: text, params: { text: '油画' } } })
    const file = recipeFile((await kernel.session()).document, [a], [], maskOnly)
    const copied = (await kernel.recipeText([a]))?.split('\n')[0]
    expect({ file: file?.pictures[0]?.recipe.prompt, copied }).toEqual({ file: '猫，水彩', copied: '猫，水彩' })
  })

  it('leave out painted masks but carry the chosen colour to the imported picture', async () => {
    const mask = await kernel.importImage(
      new Uint8Array(
        await sharp({ create: { width: 64, height: 48, channels: 3, background: '#fff' } })
          .png()
          .toBuffer(),
      ),
    )
    const a = await picture('甲', recipe('甲', 2))
    const tint = { id: 's2', on: true, kind: 'acme.steps:tint', version: 1, settings: { mask, ink: '#DC38d4' } }
    await kernel.execute({ command: 'image.setSteps', args: { id: a, steps: [{ id: 's1', on: true, ...inpaint(mask) }, tint] } })
    const file = recipeFile((await kernel.session()).document, [a], [], (kind) =>
      kind === tint.kind ? { settings: { ...maskOnly().settings, ink: { type: 'color', title: '颜色' } } } : maskOnly(),
    )
    const edits = [
      { id: 's1', on: true, ...inpaint(null) },
      { ...tint, settings: { mask: null, ink: '#DC38d4' } },
    ]
    expect(file?.pictures[0]?.edits).toEqual(edits)
    const plan = importRecipes(JSON.stringify(file), { x: 0, y: 0 })
    if (typeof plan === 'string') throw new Error(plan)
    expect(plan.nodes[0]?.params.steps).toEqual(edits)
  })

  it.each([
    ['text that is not JSON', 'not json', /不是 JSON/],
    ['another kind of file', JSON.stringify({ app: 'PiCreation', kind: 'project' }), /不是可用的参数文件/],
    [
      'an input from a picture the file does not have',
      JSON.stringify({
        app: 'PiCreation',
        kind: 'recipes',
        version: 1,
        exported: '',
        pictures: [
          {
            name: 'a',
            size: 1,
            position: { x: 0, y: 0 },
            model: { id: 'm' },
            recipe: recipe('a', 1),
            edits: [],
            inputs: [{ role: 'init', name: 'b', from: 3 }],
          },
        ],
      }),
      /输入指向不存在的图/,
    ],
    [
      'a recipe whose field is out of range, naming it by its title',
      JSON.stringify({
        app: 'PiCreation',
        kind: 'recipes',
        version: 2,
        exported: '',
        pictures: [
          {
            name: 'a',
            size: 1,
            position: { x: 0, y: 0 },
            model: { id: 'm' },
            recipe: { ...recipe('a', 1), steps: 500 },
            edits: [],
            inputs: [],
          },
        ],
      }),
      /^这不是可用的参数文件：「图片 › 第 1 项 › 生成参数 › 步数」不能大于 200$/,
    ],
  ])('refuse %s', (_, text, message) => {
    expect(importRecipes(text, { x: 0, y: 0 })).toMatch(message)
  })

  it('bring no workflow file a recipe’s model came from, as the file holds none', () => {
    const source = { model: 'moss-image', plugin: 'acme.flow', asset: `${'f'.repeat(64)}.json` }
    const picture = {
      name: 'a',
      size: 1,
      position: { x: 0, y: 0 },
      model: { id: 'moss-image' },
      recipe: { ...recipe('a', 1), source },
      edits: [],
      inputs: [],
    }
    const text = JSON.stringify({ app: 'PiCreation', kind: 'recipes', version: 2, exported: '', pictures: [picture] })
    const plan = importRecipes(text, { x: 0, y: 0 })
    if (typeof plan === 'string') throw new Error(plan)
    expect(plan.nodes[0]?.params.recipe).not.toHaveProperty('source')
  })

  it.each([1, 2])('of version %i import an older layout without losing any plugin’s own fields', (version) => {
    const regions = [{ label: 'object', caption: '渡轮', bbox: [0, 0.25, 1, 0.75] }]
    const base = recipe('海岸', 8)
    const plugins = { 'picreation.backend-moss': { regions, mode: 'fast' }, 'acme.extra': { regions: 'north' } }
    const picture = {
      name: '海报',
      size: 100,
      position: { x: 0, y: 0 },
      model: { id: base.model },
      recipe: { ...base, plugins },
      edits: [],
      inputs: [],
    }
    const text = JSON.stringify({ app: 'PiCreation', kind: 'recipes', version, exported: '', pictures: [picture] })
    const plan = importRecipes(text, { x: 0, y: 0 })
    if (typeof plan === 'string') throw new Error(plan)
    expect(plan.nodes[0]?.params.recipe).toEqual({
      ...base,
      creation: { regions },
      plugins: { 'picreation.backend-moss': { mode: 'fast' }, 'acme.extra': { regions: 'north' } },
    })
  })

  it('of version 1 import with their edits, as steps of steps-basic', () => {
    const edit = { id: 's1', on: true, kind: 'upscale', factor: 3, strength: 0.2, seed: 4 }
    const picture = { name: 'a', size: 1, position: { x: 0, y: 0 }, model: { id: 'm' }, recipe: recipe('a', 1), edits: [edit], inputs: [] }
    const text = JSON.stringify({ app: 'PiCreation', kind: 'recipes', version: 1, exported: '', pictures: [picture] })
    const plan = importRecipes(text, { x: 0, y: 0 })
    if (typeof plan === 'string') throw new Error(plan)
    expect(plan.nodes[0]?.params.steps).toEqual([
      { id: 's1', on: true, kind: 'picreation.steps-basic:upscale', version: 1, settings: { factor: 3, strength: 0.2, seed: 4 } },
    ])
  })
})

describe('what leaves the project for others', () => {
  /** The exporter's own folders, which nothing given to others may show. */
  const home = '/home/zoe7'
  const sha256 = 'c'.repeat(64)
  const model = `path:${home}/models/juggernaut-xl.safetensors`
  const remover = 'picreation.step-background:remove-background'
  const fields = (kind: string) =>
    kind === remover ? { settings: { model: { type: 'model' as const, title: '模型', task: 'remove-background' } } } : undefined

  /** A LoRA of a hashed file beside one, a VAE, a ControlNet and a step model that are paths with no hash known. */
  const others: Partial<Recipe> = {
    loras: [
      { id: `path:${home}/loras/ink.safetensors`, strength: 0.8 },
      { id: `sha256:${'d'.repeat(64)}`, strength: 1 },
    ],
    vae: `${home}/vae/sdxl-vae.safetensors`,
    control: { ...recipe('', 0).control, adapter: 'C:\\Users\\zoe7\\cn\\depth.safetensors' },
  }

  /** A picture whose model is known by its hash only from the provenance of what it made, with `more` in its recipe. */
  async function pathed(more = others): Promise<string> {
    const made: Recipe = { ...recipe('雾中灯塔', 5), model, ...more }
    const png = await sharp({ create: { width: 64, height: 48, channels: 3, background: '#335' } })
      .png()
      .toBuffer()
    const asset = await kernel.importImage(new Uint8Array(png))
    const provenance = {
      app: '1.0.0',
      backend: { id: 'moss', plugin: 'picreation.backend-moss', version: '1.0.0' },
      models: [{ kind: 'model' as const, id: model, name: 'Juggernaut XL', sha256 }],
    }
    const params: ImageParams = {
      name: '塔',
      recipe: made,
      results: [{ asset, width: 64, height: 48, made: { recipe: made, inputs: [], seed: 5, provenance } }],
      current: 0,
      size: 260,
      steps: [{ id: 's1', on: true, kind: remover, version: 1, settings: { model: `${home}/rembg/u2net.onnx`, background: 'white' } }],
      outputs: {},
    }
    const outcome = await kernel.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } })
    if (!outcome.ok) throw new Error(outcome.message)
    return (outcome.result as { id: string }).id
  }

  it.each([
    ['a recipe file', async (id: string) => JSON.stringify(recipeFile((await kernel.session()).document, [id], [], fields)), sha256],
    [
      'a picture’s file with its recipe',
      async (id: string) => {
        const out = await folder()
        await kernel.exportPictures(options([id], { metadata: true }), out, 'job')
        const png = await sharp(join(out, (await readdir(out))[0] ?? '')).metadata()
        return JSON.stringify(png.comments)
      },
      sha256,
    ],
    [
      'a project file, its list of models and its project.json',
      async () => {
        const out = await folder()
        const { path = '' } = await kernel.exportProject({ folder: out })
        await extract(path, join(out, 'unpacked'))
        const read = (name: string) => readFile(join(out, 'unpacked', name), 'utf8')
        return (await read('picreation-project.json')) + (await read('project.json'))
      },
      'juggernaut-xl',
    ],
  ])('%s names each model by its hash or its file’s name, never by a path', async (_, written, model) => {
    const text = await written(await pathed())
    expect(text).not.toMatch(/zoe7/)
    expect(text).toContain(model)
    expect(text).toContain('ink')
    // A hashed id holds no path, so it leaves as it is.
    expect(text).toContain(`sha256:${'d'.repeat(64)}`)
  })

  it('a recipe file brings a model back by its hash on a machine that keeps the file in another folder', async () => {
    const id = await pathed({})
    const file = recipeFile((await kernel.session()).document, [id], [], fields)
    const plan = importRecipes(JSON.stringify(file), { x: 0, y: 0 })
    if (typeof plan === 'string') throw new Error(plan)
    const hashed = `sha256:${sha256}`
    const there = '/srv/checkpoints/juggernaut-xl.safetensors'
    const library: ModelEntry[] = [
      {
        id: hashed,
        sha256,
        path: there,
        copies: [],
        kind: 'model',
        format: 'safetensors',
        size: 1,
        modified: 0,
        downloaded: false,
        source: {},
        card: { name: 'juggernaut-xl' },
      },
    ]
    const offers = { vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }
    const info: BackendInfo = {
      models: [{ id: hashed, name: 'juggernaut-xl', file: there, tiers: ['high'], backend: 'diffusers', capabilities: ['text-to-image'] }],
      runsOn: {},
      backends: [{ id: 'diffusers', name: 'Diffusers', plugin: 'picreation.backend-diffusers', ready: true, offers }],
    }
    const imported = plan.nodes[0]?.params.recipe
    expect(imported && readiness(imported, info, library, [])).toEqual({ ready: true })
  })
})
