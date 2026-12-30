import { readFileSync } from 'node:fs'
import { mkdtemp, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { localGpu, localProcesses, modelOffers } from '@picreation/kernel/testing'
import type { DownloadRequest } from '@picreation/plugin-api'
import { png } from '@picreation/provider-kit/testing'
import { fakeComfy, type FakeComfy } from '../test/fakeComfy.ts'
import { ComfyBackend, type Runner } from './index.ts'
import type { PackRef } from './nodes.ts'

let fake: FakeComfy
let processes: ReturnType<typeof localProcesses>
let dataDir: string
/** What the backend asked the user, queued for download and installed. */
let asked: unknown[]
let enqueued: DownloadRequest[]
let added: PackRef[]
/** The address of the plugin's own ComfyUI, once it has started. */
let started: () => Promise<string>

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`../test/fixtures/${name}.json`, import.meta.url), 'utf8')) as unknown
/** ComfyUI's txt2img workflow as its editor saves it, unmarked. */
const TXT2IMG = fixture('editor-txt2img') as { nodes: object[]; links: unknown[][]; extra: object }

beforeEach(async () => {
  fake = await fakeComfy()
  fake.nodes = fixture('object_info') as Record<string, unknown>
  processes = localProcesses(() => {})
  dataDir = await mkdtemp(join(tmpdir(), 'picreation-comfy-data-'))
  asked = []
  enqueued = []
  added = []
  started = async () => fake.url
})
afterEach(async () => {
  await fake.close()
  await processes.close()
})

/** The backend on the plugin's own ComfyUI, whose node packs the Registry finds VideoHelperSuite among. */
async function backend(): Promise<ComfyBackend> {
  const managed: Runner = {
    state: () => ({ items: [{ id: 'comfyui', kind: 'engine', name: 'ComfyUI', state: 'installed' }] }),
    url: () => started(),
    file: () => undefined,
    ended: async () => undefined,
    nodes: {
      state: () => ({ packs: [], profile: 'p' }),
      add: async (ref) => void added.push(ref),
      remove: async () => {},
      find: async (type) =>
        type === 'VHS_VideoCombine' ? { id: 'comfyui-videohelpersuite', name: 'VideoHelperSuite', version: '1.7.9' } : null,
      listing: async (id, version) => ({ id, name: id, version: version ?? '1.7.9' }),
    },
    onChange: () => () => {},
    download: () => {},
    cancel: () => {},
    remove: async () => {},
    refresh: async () => {},
  }
  const models = { dir: '/library', list: () => [], onChange: () => () => {} }
  const downloads = {
    enqueue: async (request: DownloadRequest) => (enqueued.push(request), 'download'),
    list: () => [],
    onProgress: () => () => {},
    cancel: () => {},
  }
  const comfy = new ComfyBackend(
    {
      credentials: { get: () => undefined, onChange: () => () => {} },
      settings: { get: () => undefined, onChange: () => () => {} },
      gpu: localGpu(),
      ask: async (question) => (asked.push(question), true),
      process: processes,
      components: { need: async (id) => Promise.reject(new Error(`no ${id} here`)) },
      models: { ...models, offers: (list) => modelOffers({ models, downloads, dataDir, log: () => {} }, list) },
      downloads,
      dataDir,
      log: () => {},
    },
    managed,
  )
  await comfy.refresh()
  return comfy
}

/** `json` as a file of its own, named `name`, as the kernel hands a dropped file to an importer. */
async function dropped(json: unknown, name = 'Lighthouse.json'): Promise<string> {
  const file = join(await mkdtemp(join(tmpdir(), 'picreation-import-')), name)
  await writeFile(file, JSON.stringify(json))
  return file
}

/** A PNG with `texts` as tEXt chunks, as ComfyUI saves its pictures. */
const pngWith = (texts: Record<string, string>) =>
  pngOf(Object.entries(texts).map(([key, text]) => ['tEXt', Buffer.from(`${key}\0${text}`, 'latin1')]))

/** A PNG with text chunks of `chunks`' types and contents. */
function pngOf(texts: [type: string, data: Buffer][]): Buffer {
  const picture = Buffer.from(png(4, 4))
  const chunks = texts.map(([type, data]) => {
    const body = Buffer.concat([Buffer.from(type), data])
    const length = Buffer.alloc(4)
    length.writeUInt32BE(body.length - 4)
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(body))
    return Buffer.concat([length, body, crc])
  })
  // The text goes before IEND, the last 12 bytes.
  return Buffer.concat([picture.subarray(0, -12), ...chunks, picture.subarray(-12)])
}

/** A WebP whose EXIF holds `texts` as `key:value` strings, from tag 0x010F down, as ComfyUI's SaveAnimatedWEBP writes them. */
function webpWith(texts: Record<string, string>): Buffer {
  const strings = Object.entries(texts).map(([key, text]) => Buffer.from(`${key}:${text}\0`))
  const ifd = Buffer.alloc(2 + strings.length * 12 + 4)
  ifd.writeUInt16LE(strings.length)
  let offset = 8 + ifd.length
  strings.forEach((s, i) => {
    const entry = 2 + i * 12
    ifd.writeUInt16LE(0x010f - i, entry)
    ifd.writeUInt16LE(2, entry + 2)
    ifd.writeUInt32LE(s.length, entry + 4)
    ifd.writeUInt32LE(offset, entry + 8)
    offset += s.length
  })
  const exif = Buffer.concat([Buffer.from('II*\0'), Buffer.from([8, 0, 0, 0]), ifd, ...strings])
  const chunk = Buffer.concat([Buffer.from('EXIF'), Buffer.alloc(4), exif, Buffer.alloc(exif.length & 1)])
  chunk.writeUInt32LE(exif.length, 4)
  const riff = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), chunk])
  riff.writeUInt32LE(riff.length - 8, 4)
  return riff
}

/** The id of the field at `input`, `<node>.<input>`, of the dropped workflow `read` is on: led by the start of its hash. */
const fieldOf = (read: { settings: { model?: { id: string } } }, input: string) => `${read.settings.model!.id.slice(9, 17)}.${input}`

const inFolder = async () => (await readdir(join(dataDir, 'workflows', 'dropped'))).filter((f) => f.endsWith('.json'))

/** `text` deflated in a zTXt chunk keyed `workflow`. */
const zTXt = (text: string) => ['zTXt', Buffer.concat([Buffer.from('workflow\0\0'), deflateSync(text)])] as [string, Buffer]

describe('a dropped ComfyUI workflow', () => {
  it.each([
    ['a PNG', 'image/png', pngWith({ prompt: JSON.stringify({}), workflow: JSON.stringify(TXT2IMG) })],
    ['a PNG with the workflow in zTXt', 'image/png', pngOf([zTXt(JSON.stringify(TXT2IMG))])],
    [
      'a PNG with the workflow in compressed iTXt',
      'image/png',
      pngOf([['iTXt', Buffer.concat([Buffer.from('workflow\0\x01\0\0Workflow\0'), deflateSync(JSON.stringify(TXT2IMG))])]]),
    ],
    ['a WebP', 'image/webp', webpWith({ workflow: JSON.stringify(TXT2IMG), prompt: JSON.stringify({}) })],
  ])('%s that ComfyUI made becomes settings on its own workflow with its values', async (_, mime, bytes) => {
    const comfy = await backend()
    const file = join(await mkdtemp(join(tmpdir(), 'picreation-import-')), 'picture')
    await writeFile(file, bytes)
    const read = await comfy.importWorkflow(file, mime)
    const id = `workflow:${(await inFolder())[0]!.slice(0, -5)}`
    expect(read).toEqual({
      settings: {
        prompt: 'a lighthouse on a cliff at dawn, mist over the sea',
        negative: 'blurry, watermark',
        seed: 156680208700286,
        steps: 25,
        cfg: 7,
        width: 1024,
        height: 1024,
        model: { backend: 'comfyui', id, name: id.slice(9, 17) },
      },
      refs: [{ kind: 'model', name: 'sd_xl_base_1.0' }],
    })
    expect(comfy.catalog().models.find((m) => m.id === id)).toMatchObject({ name: id.slice(9, 17), note: '工作流' })
  })

  it('a picture ComfyUI made, dropped while ComfyUI cannot be reached, brings the values it was made with', async () => {
    // The walkthrough's picture: Z-Image Turbo's template, whose subgraph takes the description from outside it. ComfyUI
    // writes its JSON in ASCII, other characters escaped, as Python's json.dumps does.
    const ascii = (json: unknown) =>
      JSON.stringify(json).replace(/[\u0080-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
    const workflow = ascii(fixture('editor/image_z_image_turbo'))
    const made = ascii(fixture('editor/image_z_image_turbo.api'))
    const url = fake.url
    await fake.close()
    started = async () => url
    const comfy = await backend()
    const file = join(await mkdtemp(join(tmpdir(), 'picreation-import-')), 'picture')
    await writeFile(file, pngWith({ prompt: made, workflow }))
    const read = await comfy.importWorkflow(file, 'image/png')
    expect(read?.settings).toMatchObject({
      prompt: expect.stringMatching(/^Latina female with thick wavy hair/),
      seed: 0,
      steps: 8,
      cfg: 1,
      width: 1024,
      height: 1024,
    })
    fake = await fakeComfy()
  })

  it.each([
    [
      'the settings a run sets and what it keeps as it is',
      TXT2IMG,
      {
        takes: ['prompt', 'negative', 'seed', 'steps', 'cfg', 'size'],
        fixed: { model: 'sd_xl_base_1.0', sampler: 'dpmpp_2m', scheduler: 'karras' },
      },
    ],
    [
      'only the settings an App’s marked inputs are bound to',
      {
        ...TXT2IMG,
        extra: {
          linearData: {
            inputs: [
              [6, 'text'],
              [3, 'denoise'],
              [5, 'width'],
            ],
          },
        },
      },
      { takes: ['prompt', 'size'] },
    ],
  ])('a dropped workflow is listed with %s', async (_, workflow, listed) => {
    const comfy = await backend()
    const read = await comfy.importWorkflow(await dropped(workflow), 'application/json')
    expect(comfy.catalog().models.find((m) => m.id === read?.settings.model?.id)).toMatchObject(listed)
  })

  it.each([
    ['its checkpoint', [4, 'ckpt_name'], { sampler: 'dpmpp_2m', scheduler: 'karras' }],
    ['its sampler', [3, 'sampler_name'], { model: 'sd_xl_base_1.0', scheduler: 'karras' }],
  ])('a dropped App that offers %s as a field does not list it as kept', async (_, input, fixed) => {
    const comfy = await backend()
    const app = { ...TXT2IMG, extra: { linearData: { inputs: [[6, 'text'], input] } } }
    const read = await comfy.importWorkflow(await dropped(app), 'application/json')
    expect(comfy.catalog().models.find((m) => m.id === read?.settings.model?.id)?.fixed).toEqual(fixed)
  })

  it('brings the values of an App’s marked inputs as its fields’ values', async () => {
    const comfy = await backend()
    const app = {
      ...TXT2IMG,
      extra: {
        linearData: {
          inputs: [
            [6, 'text'],
            [3, 'denoise'],
            [5, 'width'],
          ],
        },
      },
    }
    const read = await comfy.importWorkflow(await dropped(app), 'application/json')
    expect(read?.settings).toMatchObject({
      prompt: 'a lighthouse on a cliff at dawn, mist over the sea',
      width: 1024,
      plugins: { [fieldOf(read!, '3.denoise')]: 1 },
    })
    expect(read?.settings).not.toHaveProperty('steps')
  })

  it('is listed with its marked values while a refresh is under way and ComfyUI is starting again', async () => {
    const comfy = await backend()
    let start!: (url: string) => void
    const starting = new Promise<string>((resolve) => (start = resolve))
    started = () => starting
    const refreshing = comfy.refresh()
    const app = { ...TXT2IMG, extra: { linearData: { inputs: [[3, 'denoise']] } } }
    const read = await comfy.importWorkflow(await dropped(app), 'application/json')
    expect(read?.settings.plugins).toEqual({ [fieldOf(read!, '3.denoise')]: 1 })
    expect(comfy.catalog().models.find((m) => m.id === read?.settings.model?.id)).toMatchObject({ name: 'Lighthouse' })
    start(fake.url)
    await refreshing
  })

  it('a dropped JSON workflow is stored once however often it is dropped', async () => {
    const comfy = await backend()
    const first = await comfy.importWorkflow(await dropped(TXT2IMG, 'Lighthouse.json'), 'application/json')
    const again = await comfy.importWorkflow(await dropped(TXT2IMG, 'Copy.json'), 'application/json')
    expect(again?.settings.model).toEqual(first?.settings.model)
    expect(await inFolder()).toHaveLength(1)
    expect(
      comfy
        .catalog()
        .models.filter((m) => m.id === first?.settings.model?.id)
        .map((m) => m.name),
    ).toEqual(['Lighthouse'])
  })

  it('removing a dropped workflow deletes its stored file', async () => {
    const comfy = await backend()
    const id = (await comfy.importWorkflow(await dropped(TXT2IMG), 'application/json'))!.settings.model!.id
    await comfy.library!.remove(id)
    expect(await inFolder()).toEqual([])
    expect(comfy.catalog().models.some((m) => m.id === id)).toBe(false)
  })

  it('is a model of the library, whose row removes it', async () => {
    const comfy = await backend()
    const id = (await comfy.importWorkflow(await dropped(TXT2IMG), 'application/json'))!.settings.model!.id
    const row = { id, kind: 'model', name: 'Lighthouse', note: '拖入的工作流', state: 'installed' }
    expect(comfy.library!.state().items).toContainEqual(row)
    await comfy.library!.remove(id)
    expect(comfy.library!.state().items).not.toContainEqual(row)
  })

  /** `editor` with the widget values of its nodes by id replaced by `values`, and its canvas moved. */
  const withValues = (editor: typeof TXT2IMG, values: Record<number, unknown[]>, extra: object = {}) => ({
    ...editor,
    nodes: editor.nodes.map((node) => {
      const { id, pos } = node as { id: number; pos: [number, number] }
      return id in values ? { ...node, widgets_values: values[id], pos: [pos[0] + 40, pos[1]] } : node
    }),
    extra: { ds: { scale: 0.8, offset: [120, -40] }, ...extra },
  })
  const KSAMPLER = (seed: number, sampler = 'dpmpp_2m', denoise = 1) => [seed, 'randomize', 25, 7, sampler, 'karras', denoise]
  /** `editor` with its prompt reaching the sampler through a Reroute, as community workflows often have it. */
  const rerouted = (editor: typeof TXT2IMG) => ({
    ...editor,
    nodes: [
      ...editor.nodes.map((node) => {
        const { id, inputs } = node as { id: number; inputs?: { name: string; link: number }[] }
        return id === 3 ? { ...node, inputs: inputs!.map((i) => (i.name === 'positive' ? { ...i, link: 10 } : i)) } : node
      }),
      {
        id: 11,
        type: 'Reroute',
        mode: 0,
        inputs: [{ name: '', type: '*', link: 4 }],
        outputs: [{ name: '', type: 'CONDITIONING', links: [10] }],
      },
    ],
    links: [...editor.links.map((l) => (l[0] === 4 ? [4, 6, 0, 11, 0, 'CONDITIONING'] : l)), [10, 11, 0, 3, 1, 'CONDITIONING']],
  })
  /**
   * `editor` made a Wan video starting on picture `frame`, which a node pack's node resizes on its way to the start
   * image, as Wan's image-to-video workflows often have it.
   */
  const startingOn = (editor: typeof TXT2IMG, frame: string) => ({
    ...editor,
    nodes: [
      ...editor.nodes,
      { id: 12, type: 'LoadImage', mode: 0, widgets_values: [frame, 'image'], outputs: [{ name: 'IMAGE', type: 'IMAGE', links: [11] }] },
      {
        id: 13,
        type: 'ImageResizeKJ',
        mode: 0,
        inputs: [{ name: 'image', type: 'IMAGE', link: 11 }],
        outputs: [{ name: 'IMAGE', type: 'IMAGE', links: [12] }],
        widgets_values: [832, 480, 'lanczos'],
      },
      {
        id: 14,
        type: 'WanImageToVideo',
        mode: 0,
        inputs: [{ name: 'start_image', type: 'IMAGE', link: 12 }],
        widgets_values: [832, 480, 81, 1],
      },
      { id: 15, type: 'SaveVideo', mode: 0, widgets_values: ['video/ComfyUI', 'auto', 'auto'] },
    ],
    links: [...editor.links, [11, 12, 0, 13, 0, 'IMAGE'], [12, 13, 0, 14, 0, 'IMAGE']],
  })
  /** TXT2IMG in the API format, as a picture's `prompt` holds it, with the prompt `text` and the seed `seed`. */
  const api = (text: string, seed: number) => ({
    '3': {
      class_type: 'KSampler',
      inputs: {
        seed,
        steps: 25,
        cfg: 7,
        sampler_name: 'dpmpp_2m',
        scheduler: 'karras',
        denoise: 1,
        model: ['4', 0],
        positive: ['6', 0],
        negative: ['7', 0],
        latent_image: ['5', 0],
      },
    },
    '4': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'sd_xl_base_1.0.safetensors' } },
    '5': { class_type: 'EmptyLatentImage', inputs: { width: 1024, height: 1024, batch_size: 1 } },
    '6': { class_type: 'CLIPTextEncode', inputs: { text, clip: ['4', 1] } },
    '7': { class_type: 'CLIPTextEncode', inputs: { text: 'blurry', clip: ['4', 1] } },
    '8': { class_type: 'VAEDecode', inputs: { samples: ['3', 0], vae: ['4', 2] } },
    '9': { class_type: 'SaveImage', inputs: { filename_prefix: 'ComfyUI', images: ['8', 0] } },
  })
  const APP = {
    linearData: {
      inputs: [
        [6, 'text'],
        [3, 'denoise'],
      ],
    },
  }

  it.each([
    ['in the editor’s format', TXT2IMG, withValues(TXT2IMG, { 6: ['a fox in the snow'], 3: KSAMPLER(42), 5: [768, 512, 4] })],
    ['in the API format', api('a lighthouse', 7), api('a fox in the snow', 42)],
    ['with the prompt through a Reroute', rerouted(TXT2IMG), rerouted(withValues(TXT2IMG, { 6: ['a fox in the snow'] }))],
    [
      'of a video whose start frame is resized',
      startingOn(TXT2IMG, 'a.png'),
      startingOn(withValues(TXT2IMG, { 6: ['a fox in the snow'] }), 'b.png'),
    ],
    [
      'an App, with another value of a marked input',
      { ...TXT2IMG, extra: APP },
      withValues(TXT2IMG, { 6: ['a fox in the snow'], 3: [42, 'randomize', 25, 7, 'dpmpp_2m', 'karras', 0.4] }, APP),
    ],
  ])('two drops %s that differ only in what a run fills in are one model, and each card has its own values', async (_, one, other) => {
    const comfy = await backend()
    const first = await comfy.importWorkflow(await dropped(one), 'application/json')
    const second = await comfy.importWorkflow(await dropped(other, 'Fox.json'), 'application/json')
    expect(second?.settings.model).toEqual(first?.settings.model)
    expect(await inFolder()).toHaveLength(1)
    expect(second?.settings.prompt).toBe('a fox in the snow')
    expect(first?.settings.prompt).not.toBe('a fox in the snow')
  })

  it.each([
    ['another sampler', TXT2IMG, withValues(TXT2IMG, { 3: KSAMPLER(42, 'euler') })],
    ['another denoise of a workflow that redraws no picture', TXT2IMG, withValues(TXT2IMG, { 3: KSAMPLER(42, 'dpmpp_2m', 0.5) })],
    [
      'another denoise in the API format, without a picture to redraw',
      api('a lighthouse', 7),
      {
        ...api('a lighthouse', 7),
        '3': { ...api('a lighthouse', 7)['3'], inputs: { ...api('a lighthouse', 7)['3'].inputs, denoise: 0.5 } },
      },
    ],
  ])('a drop that differs in a value no run fills in, %s, is a second model', async (_, one, other) => {
    const comfy = await backend()
    const first = await comfy.importWorkflow(await dropped(one), 'application/json')
    const second = await comfy.importWorkflow(await dropped(other, 'Other.json'), 'application/json')
    expect(second?.settings.model).not.toEqual(first?.settings.model)
    expect(await inFolder()).toHaveLength(2)
  })

  /** TXT2IMG saving through VideoHelperSuite's node too, which the fake ComfyUI has not. */
  const LACKING = {
    ...TXT2IMG,
    nodes: [
      ...TXT2IMG.nodes,
      { id: 20, type: 'VHS_VideoCombine', mode: 0, properties: { cnr_id: 'comfyui-videohelpersuite', ver: '1.7.4' } },
    ],
  }

  it('a dropped workflow lacking a node pack downloads and installs nothing', async () => {
    const comfy = await backend()
    const id = (await comfy.importWorkflow(await dropped(LACKING), 'application/json'))!.settings.model!.id
    expect(comfy.catalog().models.find((m) => m.id === id)?.note).toBe('缺少节点：VHS_VideoCombine — 在「引擎与平台」中安装')
    expect(comfy.library!.state().items.find((i) => i.kind === 'node')).toMatchObject({
      note: '工作流「Lighthouse」需要',
      state: 'available',
    })
    expect([asked, enqueued, added]).toEqual([[], [], []])
  })

  it('a picture’s workflow lacking a node pack is named as 工作流 once in what needs the pack', async () => {
    const comfy = await backend()
    const file = join(await mkdtemp(join(tmpdir(), 'picreation-import-')), 'picture')
    await writeFile(file, pngWith({ workflow: JSON.stringify(LACKING) }))
    const id = (await comfy.importWorkflow(file, 'image/png'))!.settings.model!.id
    expect(comfy.library!.state().items.find((i) => i.kind === 'node')?.note).toBe(`工作流「${id.slice(9, 17)}」需要`)
  })

  it('a workflow ComfyUI cannot convert yet brings the values its core nodes were saved with', async () => {
    const comfy = await backend()
    const read = await comfy.importWorkflow(await dropped(LACKING), 'application/json')
    expect(read?.settings).toMatchObject({ prompt: 'a lighthouse on a cliff at dawn, mist over the sea', steps: 25, width: 1024 })
  })

  it.each([
    ['a JSON file of something else', 'application/json', JSON.stringify({ kind: 'fake-workflow' })],
    ['a workflow without nodes', 'application/json', JSON.stringify({ nodes: [], links: [] })],
    [
      'another tool’s node graph',
      'application/json',
      JSON.stringify({ nodes: [{ id: 'a1', type: 'n8n-nodes-base.httpRequest' }], connections: {} }),
    ],
    ['a picture without a workflow', 'image/png', pngWith({ parameters: 'a cat\nSteps: 20' })],
    // Whitespace JSON allows, which deflates to almost nothing: a workflow but for its size.
    ['a picture whose text inflates past 16 MiB', 'image/png', pngOf([zTXt(JSON.stringify(TXT2IMG) + ' '.repeat(17 * 2 ** 20))])],
  ])('%s is not taken, and nothing is kept', async (_, mime, bytes) => {
    const comfy = await backend()
    const file = join(await mkdtemp(join(tmpdir(), 'picreation-import-')), 'file')
    await writeFile(file, bytes)
    expect(await comfy.importWorkflow(file, mime)).toBeNull()
    await expect(inFolder()).rejects.toThrow('ENOENT')
  })
})
