import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { chmod, copyFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { localGpu, localProcesses, modelOffers, triangle } from '@picreation/kernel/testing'
import type { DownloadInfo, DownloadRequest, JobContext, JobState, ModelEntry, PluginContext, Progress } from '@picreation/plugin-api'
import { inputPicture, mp4, png, requestFor } from '@picreation/provider-kit/testing'
import { fakeComfy, playsOut, type FakeComfy, type Queued } from '../test/fakeComfy.ts'
import type { ObjectInfo } from './editor.ts'
import { ComfyBackend, type Host, type Runner } from './index.ts'
import { meshInfo } from './meshFixture.ts'
import type { Listed, NodePack, PackRef } from './nodes.ts'
import { MOVE } from './wanMove.ts'
import type { Graph } from './workflows.ts'

type Question = Parameters<PluginContext['ask']>[0]

let fake: FakeComfy
let logs: string[]
let gpu = localGpu()
/** What the backend asked the user, and the answer it gets. */
let questions: Question[]
let yes: boolean
let processes: ReturnType<typeof localProcesses>
/** The app's model library, the downloads the backend queued and the queue's downloads. */
let library: ModelEntry[]
let enqueued: DownloadRequest[]
let downloads: DownloadInfo[]
let cancelledDownloads: string[]
/** Tells the backend how a download goes, as the queue does. */
let progressed: (download: DownloadInfo) => void
/** A fake FFmpeg, as the kernel's `ffmpeg` component gives it. */
let ffmpeg: string
beforeAll(async () => {
  ffmpeg = join(await mkdtemp(join(tmpdir(), 'picreation-ffmpeg-')), 'ffmpeg')
  await copyFile(new URL('../test/fake-ffmpeg.mjs', import.meta.url), ffmpeg)
  await chmod(ffmpeg, 0o755)
})
beforeEach(async () => {
  fake = await fakeComfy()
  gpu = localGpu()
  fake.nodes = {
    CheckpointLoaderSimple: { input: { required: { ckpt_name: [['sd_xl_base_1.0.safetensors', 'SD15/dreamshaper_8.safetensors'], {}] } } },
    KSampler: { input: { required: { sampler_name: [['euler', 'dpmpp_2m']], scheduler: ['COMBO', { options: ['normal', 'karras'] }] } } },
    LoraLoader: { input: { required: { lora_name: [['detail.safetensors']] } } },
    VAELoader: { input: { required: { vae_name: [['sdxl_vae.safetensors']] } } },
    // The other nodes the workflows here use, which take nothing the tests read.
    ...Object.fromEntries(
      ['CLIPTextEncode', 'EmptyLatentImage', 'EmptySD3LatentImage', 'ImageScale', 'LoadImage', 'LoadImageMask', 'PreviewImage']
        .concat(['SaveImage', 'SetLatentNoiseMask', 'VAEDecode', 'VAEEncode'])
        .map((type) => [type, {}]),
    ),
  }
  fake.files = { 'ComfyUI_temp_00001_.png': png(96, 64) }
  logs = []
  questions = []
  yes = false
  library = []
  enqueued = []
  downloads = []
  cancelledDownloads = []
  processes = localProcesses((message) => logs.push(message))
})
afterEach(async () => {
  await fake.close()
  await processes.close()
})

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`../test/fixtures/${name}.json`, import.meta.url), 'utf8')) as unknown

/** The id of the field of model `model` at input `input` of the node of execution id `node`. */
const fieldOf = (model: string, node: string, input: string) =>
  `${createHash('sha256').update(model).digest('hex').slice(0, 8)}.${node}.${input}`

const OUTPUT = { '9': { images: [{ filename: 'ComfyUI_temp_00001_.png', subfolder: '', type: 'temp' }] } }

/**
 * What the catalog says of a run of an SDXL text-to-image workflow: the settings its sampler, text nodes and empty latent
 * hold, and the checkpoint, sampler and scheduler it keeps.
 */
const SDXL_RUN = {
  takes: ['prompt', 'negative', 'seed', 'steps', 'cfg', 'size'],
  samplingDefaults: { steps: 25, cfg: 7 },
  fixed: { model: 'sd_xl_base_1.0', sampler: 'dpmpp_2m', scheduler: 'karras' },
}

const backendOn = async (
  url: string | undefined | (() => string | undefined),
  workflows: string[] = [],
  managed?: Runner,
  freeWaitMs?: number,
) => {
  const listeners = new Set<(download: DownloadInfo) => void>()
  progressed = (download) => listeners.forEach((listener) => listener(download))
  const models = { dir: '/library', list: () => library, onChange: () => () => {} }
  const queue: Host['downloads'] = {
    enqueue: async (request) => (enqueued.push(request), 'download'),
    list: () => downloads,
    onProgress: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    cancel: (id) => void cancelledDownloads.push(id),
  }
  const log = (message: string) => void logs.push(message)
  const backend = new ComfyBackend(
    {
      credentials: { get: (key) => (key === 'url' ? (typeof url === 'function' ? url() : url) : undefined), onChange: () => () => {} },
      settings: { get: (key) => (key === 'workflows' ? workflows : undefined), onChange: () => () => {} },
      gpu,
      ask: async (question) => {
        questions.push(question)
        return yes
      },
      process: processes,
      components: { need: async (id) => (id === 'ffmpeg' ? ffmpeg : Promise.reject(new Error(`no ${id} here`))) },
      models: { ...models, offers: (list) => modelOffers({ dataDir: '/data', models, downloads: queue, log }, list) },
      downloads: queue,
      dataDir: '/data',
      log,
    },
    managed,
    { freePollMs: 1, ...(freeWaitMs === undefined ? {} : { freeWaitMs }) },
  )
  await backend.refresh()
  return backend
}

/**
 * The node packs of the plugin's own ComfyUI as the backend sees them, over a Registry that has the packs `registry`
 * lists by node class; what was added and removed.
 */
const packsOn = (registry: Record<string, Listed> = {}) => {
  const added: PackRef[] = []
  const removed: string[] = []
  let installed: NodePack[] = []
  const nodes: Runner['nodes'] = {
    state: () => ({ packs: installed, profile: 'p' }),
    add: async (ref) => {
      if (ref.source !== 'registry') throw new Error('only Registry packs here')
      added.push(ref)
      installed = [
        ...installed,
        { id: ref.id, name: ref.id, source: 'registry', version: ref.version, url: '', sha256: '', requirements: [] },
      ]
    },
    remove: async (id) => {
      removed.push(id)
      installed = installed.filter((p) => p.id !== id)
    },
    find: async (type) => registry[type] ?? null,
    // Of the versions the workflows here record, the Registry offers 1.7.4 only.
    listing: async (id, recorded) => ({
      ...(Object.values(registry).find((l) => l.id === id) ?? { id, name: id, version: '9.9.9', publisher: 'Kosinkadink' }),
      ...(recorded === '1.7.4' ? { version: recorded } : {}),
    }),
  }
  return { nodes, added, removed }
}

/** The plugin's own ComfyUI as the backend sees it, running at `address()`, and what each `url` call asked. */
const ownComfy = (nodes = packsOn().nodes, address = () => fake.url) => {
  const asked: boolean[] = []
  const managed: Runner = {
    state: () => ({ items: [{ id: 'comfyui', kind: 'engine', name: 'ComfyUI', state: 'installed' }] }),
    url: async (run) => {
      asked.push(run)
      return address()
    },
    nodes,
    file: (folder, name) => (folder === 'checkpoints' && name.startsWith('SD15/') ? `/library/${name}` : undefined),
    ended: async () => undefined,
    onChange: () => () => {},
    download: () => {},
    cancel: () => {},
    remove: async () => {},
    refresh: async () => {},
  }
  return { managed, asked }
}

const job = (signal = new AbortController().signal) => {
  const progress: Progress[] = []
  const submitted: JobState[] = []
  const context: JobContext = {
    signal,
    credentials: { url: fake.url },
    progress: (p) => void progress.push(p),
    submitted: (s) => void submitted.push(s),
  }
  return { context, progress, submitted }
}

/** The posted workflow's nodes of one type. */
const nodes = (graph: Graph | undefined, type: string) => Object.values(graph ?? {}).filter((n) => n.class_type === type)

/** An API-format workflow as ComfyUI exports it: a FLUX-style graph with its own sampler settings. */
const WORKFLOW: Graph = {
  '3': {
    class_type: 'KSampler',
    inputs: {
      seed: 1,
      steps: 20,
      cfg: 8,
      sampler_name: 'uni_pc',
      scheduler: 'simple',
      denoise: 1,
      model: ['4', 0],
      positive: ['6', 0],
      negative: ['7', 0],
      latent_image: ['5', 0],
    },
  },
  '4': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'mine.safetensors' } },
  '5': { class_type: 'EmptySD3LatentImage', inputs: { width: 1024, height: 1024, batch_size: 4 } },
  '6': { class_type: 'CLIPTextEncode', inputs: { text: 'a cat', clip: ['4', 1] } },
  '7': { class_type: 'CLIPTextEncode', inputs: { text: 'blurry', clip: ['4', 1] } },
  '8': { class_type: 'VAEDecode', inputs: { samples: ['3', 0], vae: ['4', 2] } },
  '9': { class_type: 'SaveImage', inputs: { filename_prefix: 'x', images: ['8', 0] } },
  '10': { class_type: 'PreviewImage', inputs: { images: ['8', 0] } },
}

describe('the ComfyUI backend', () => {
  it('offers the checkpoints, samplers, LoRAs and VAEs ComfyUI lists, and the API-format workflows in the folders', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'picreation-workflows-'))
    await writeFile(join(folder, 'Flux portrait.json'), JSON.stringify(WORKFLOW))
    const backend = await backendOn(fake.url, [folder])
    expect(backend.catalog()).toMatchObject({
      ready: true,
      models: [
        { id: 'sd_xl_base_1.0.safetensors', name: 'sd_xl_base_1.0' },
        { id: 'SD15/dreamshaper_8.safetensors', name: 'SD15/dreamshaper_8' },
        {
          id: 'workflow:Flux portrait.json',
          formerIds: [`workflow:${join(folder, 'Flux portrait.json')}`],
          name: 'Flux portrait',
          capabilities: ['text-to-image'],
        },
        { id: 'studio:trellis2', unfit: expect.stringContaining('ComfyUI') },
        { id: 'studio:pixal3d', unfit: expect.stringContaining('ComfyUI') },
      ],
      samplers: ['euler', 'dpmpp_2m'],
      schedulers: ['normal', 'karras'],
      loras: [{ id: 'detail.safetensors', name: 'detail' }],
      vaes: [{ id: 'sdxl_vae.safetensors' }],
    })
  })

  it('states only the editable saved values of a workflow', async () => {
    fake.nodes = { ...fake.nodes, ...(fixture('object_info') as object) }
    const editor = fixture('editor-txt2img') as { extra: object }
    fake.saved['marked.json'] = { ...editor, extra: { ...editor.extra, linearData: { inputs: [[3, 'steps']] } } }
    const backend = await backendOn(fake.url)
    expect(backend.catalog().models.find((m) => m.id === 'workflow:saved/marked.json')?.samplingDefaults).toEqual({ steps: 25 })
  })

  describe("a checkpoint's start", () => {
    const NAME = 'SD15/dreamshaper_8.safetensors'
    const held = (path: string, architecture?: string): ModelEntry => ({
      ...{ id: `path:${path}`, path, copies: [], kind: 'model', format: 'safetensors', size: 1, modified: 0, downloaded: false },
      ...{ source: {}, card: { name: 'dreamshaper' }, ...(architecture && { architecture }) },
    })
    const own = { steps: 20, cfg: 8 }
    beforeEach(() => {
      fake.nodes['KSampler'] = {
        input: { required: { sampler_name: [['euler']], steps: ['INT', { default: 20 }], cfg: ['FLOAT', { default: 8 }] } },
      }
    })
    it.each<[string, boolean, ModelEntry[], typeof own | undefined]>([
      ["is KSampler's for a file outside the library", false, [], own],
      ['is left to the family of a file inside it', false, [held(`/library/${NAME}`, 'sd1')], undefined],
      ["is KSampler's for a file whose family the library cannot tell", false, [held(`/library/${NAME}`)], own],
      ["is KSampler's for a name two files have", false, [held(`/library/${NAME}`, 'sd1'), held(`/b/${NAME}`, 'sdxl')], own],
      ['is left to the family of a file its own ComfyUI has from the library', true, [held(`/library/${NAME}`, 'sd1')], undefined],
      [
        "is KSampler's for a file its own ComfyUI has, which only shares a name with one of the library",
        true,
        [held(`/b/${NAME}`, 'sd1')],
        own,
      ],
    ])('%s', async (_, managed, models, start) => {
      library = models
      const backend = await backendOn(managed ? undefined : fake.url, [], managed ? ownComfy().managed : undefined)
      expect(backend.catalog().models.find((m) => m.id === NAME)).toMatchObject({ id: NAME })
      expect(backend.catalog().models.find((m) => m.id === NAME)?.samplingDefaults).toEqual(start)
    })

    it('follows the library, which may tell its family later', async () => {
      const backend = await backendOn(fake.url)
      const changed = vi.fn()
      backend.onCatalog(changed)
      library = [held(`/library/${NAME}`, 'sd1')]
      await backend.refresh()
      expect(backend.catalog().models.find((m) => m.id === NAME)?.samplingDefaults).toBeUndefined()
      expect(changed).toHaveBeenCalled()
    })
  })

  it('offers an editor-format file in the workflow folder as a model, and runs it converted', async () => {
    fake.nodes = { ...fake.nodes, ...(fixture('object_info') as object) }
    fake.play = playsOut(fake, OUTPUT)
    const folder = await mkdtemp(join(tmpdir(), 'picreation-workflows-'))
    const path = join(folder, 'Lighthouse.json')
    await writeFile(path, JSON.stringify(fixture('editor-txt2img')))
    const backend = await backendOn(fake.url, [folder])
    expect(backend.catalog().models.find((m) => m.id === 'workflow:Lighthouse.json')).toEqual({
      id: 'workflow:Lighthouse.json',
      formerIds: [`workflow:${path}`],
      name: 'Lighthouse',
      note: '工作流',
      tiers: [],
      capabilities: ['text-to-image'],
      ...SDXL_RUN,
      opensInEngine: true,
    })
    await backend.generate(await requestFor({ model: 'workflow:Lighthouse.json', steps: 12 }), job().context)
    expect(fake.queued[0]!.graph['3']!.inputs).toMatchObject({ seed: 7, steps: 12, sampler_name: 'dpmpp_2m', model: ['4', 0] })
    expect(fake.queued[0]!.graph['6']!.inputs['text']).toBe('a lighthouse at dusk')
  })

  it.each([
    ['cannot be read', '{"3": {', '不支持：工作流文件读不出来'],
    [
      'uses a node only the editor’s page runs',
      JSON.stringify({
        nodes: [{ id: 1, type: 'Anything Everywhere', mode: 0, properties: { cnr_id: 'cg-use-everywhere', ver: '7.7.0' } }],
      }),
      '不支持：用到只在 ComfyUI 网页里起作用的节点 Anything Everywhere',
    ],
  ])('lists a workflow that %s as 不支持, and refuses it before uploading anything', async (_, text, reason) => {
    // The pack's other nodes are on the server, so it is loaded.
    fake.nodes = { ...fake.nodes, 'Prompts Everywhere': { python_module: 'custom_nodes.cg-use-everywhere' } }
    const folder = await mkdtemp(join(tmpdir(), 'picreation-workflows-'))
    const model = 'workflow:x.json'
    await writeFile(join(folder, 'x.json'), text)
    const backend = await backendOn(fake.url, [folder])
    expect(backend.catalog().models.find((m) => m.id === model)).toMatchObject({
      name: 'x',
      note: '不支持',
      unfit: reason,
      capabilities: [],
    })
    const request = await requestFor({ model, init: { path: await inputPicture(), strength: 0.5 } })
    expect(await backend.check(request)).toEqual({ ok: false, reason })
    await expect(backend.generate(request, job().context)).rejects.toThrow(reason)
    expect(fake.received.filter((r) => r.method === 'POST')).toEqual([])
  })

  it('a workflow in the folder is named by its path inside the folder', async () => {
    // As a server's owner's folders are, whose paths its members must not see.
    const root = await mkdtemp(join(tmpdir(), 'home-owner-'))
    const [first, second] = [join(root, 'flows'), join(root, 'more')]
    await mkdir(first)
    await mkdir(second)
    await writeFile(join(first, 'flux.json'), JSON.stringify(WORKFLOW))
    await writeFile(
      join(second, 'flux.json'),
      JSON.stringify({ ...WORKFLOW, '9': { ...WORKFLOW['9']!, inputs: { filename_prefix: 'y' } } }),
    )
    const backend = await backendOn(fake.url, [first, second])
    await backend.refresh()
    const workflows = backend.catalog().models.filter((m) => m.id.startsWith('workflow:'))
    expect(workflows).toMatchObject([{ id: 'workflow:flux.json', formerIds: [`workflow:${join(first, 'flux.json')}`] }])
    expect(JSON.stringify(backend.catalog().models.map((m) => m.id))).not.toContain(root)
    expect(logs.filter((l) => l.includes(join(second, 'flux.json')))).toEqual([
      `skipped ${join(second, 'flux.json')}: a file of that name in an earlier workflow folder is the model workflow:flux.json`,
    ])
  })

  it.each([
    ['opening in App Mode', { linearMode: true }],
    ['inputs chosen for it', { linearData: { inputs: [[6, 'text']], outputs: [9] } }],
  ])('a saved workflow made into an App becomes a model, marked by %s', async (_, extra) => {
    fake.nodes = { ...fake.nodes, ...(fixture('object_info') as object) }
    fake.play = playsOut(fake, OUTPUT)
    const backend = await backendOn(fake.url)
    const editor = fixture('editor-txt2img') as { extra: object }
    fake.saved['mine/Lighthouse.app.json'] = { ...editor, extra: { ...editor.extra, ...extra } }
    await backend.refresh()
    const model = 'workflow:saved/mine/Lighthouse.app.json'
    expect(backend.catalog().models.find((m) => m.id === model)).toMatchObject({ name: 'Lighthouse', capabilities: ['text-to-image'] })
    await backend.generate(await requestFor({ model, steps: 12 }), job().context)
    expect(fake.queued[0]!.graph['6']!.inputs['text']).toBe('a lighthouse at dusk')
  })

  it.each([
    ['no marks', {}],
    ['App Mode off and no inputs chosen', { linearMode: false, linearData: { inputs: [], outputs: [9] } }],
  ])('a saved workflow that is not an App is not offered: %s', async (_, extra) => {
    fake.nodes = { ...fake.nodes, ...(fixture('object_info') as object) }
    const editor = fixture('editor-txt2img') as { extra: object }
    fake.saved['Lighthouse.json'] = { ...editor, extra: { ...editor.extra, ...extra } }
    const backend = await backendOn(fake.url)
    expect(backend.catalog().models.filter((m) => m.id.startsWith('workflow:'))).toEqual([])
  })

  it('the second LoadImage of an edit workflow takes the second reference', async () => {
    fake.nodes = { ...fake.nodes, ...(fixture('editor/object_info') as object) }
    const app = fixture('editor/template_qwen_multiangle.app') as {
      nodes: { id: number; inputs?: { link: number | null }[] }[]
      links: unknown[][]
      extra: object
    }
    // A second picture into the subgraph's second image input, which its edit encoder takes as its image2.
    app.nodes.push({
      id: 300,
      type: 'LoadImage',
      mode: 0,
      inputs: [],
      outputs: [{ name: 'IMAGE', type: 'IMAGE', links: [900] }],
      widgets_values: ['side.png', 'image'],
    } as never)
    app.nodes.find((n) => n.id === 219)!.inputs![1]!.link = 900
    app.links.push([900, 300, 0, 219, 1, 'IMAGE'])
    fake.saved['Angles.app.json'] = {
      ...app,
      extra: {
        ...app.extra,
        linearData: {
          inputs: [
            [1, 'image'],
            [300, 'image'],
          ],
        },
      },
    }
    const backend = await backendOn(fake.url)
    const model = 'workflow:saved/Angles.app.json'
    expect(backend.catalog().models.find((m) => m.id === model)).toMatchObject({
      capabilities: ['text-to-image', 'references'],
      imageInputs: { references: 2 },
    })
    const { body } = await backend.describe(await requestFor({ model, references: ['/pictures/front.png', '/pictures/back.png'] }))
    expect([(body as Graph)['1']!.inputs['image'], (body as Graph)['300']!.inputs['image']]).toEqual([
      'picreation/front.png',
      'picreation/back.png',
    ])
  })

  it.each([
    ['without its reference', [], '这个工作流需要 1 张参考图'],
    ['with more references than it marks', ['/pictures/front.png', '/pictures/back.png'], '这个工作流最多用 1 张参考图'],
  ])('a marked edit workflow %s is refused before upload', async (_, references, reason) => {
    fake.nodes = { ...fake.nodes, ...(fixture('editor/object_info') as object) }
    fake.saved['Angles.app.json'] = fixture('editor/template_qwen_multiangle.app')
    const backend = await backendOn(fake.url)
    expect(backend.catalog().models.find((m) => m.id === 'workflow:saved/Angles.app.json')?.imageInputs).toEqual({ references: 1 })
    const request = await requestFor({ model: 'workflow:saved/Angles.app.json', references })
    expect(await backend.check(request)).toEqual({ ok: false, reason })
    await expect(backend.generate(request, job().context)).rejects.toThrow(reason)
    expect(fake.received.filter((r) => r.method === 'POST')).toEqual([])
  })

  /** The txt2img workflow saved as an App whose author marked its text, its sampler's denoise and its checkpoint. */
  const markedApp = () => {
    fake.nodes = { ...fake.nodes, ...(fixture('object_info') as object) }
    const editor = fixture('editor-txt2img') as { extra: object }
    fake.saved['Marked.app.json'] = {
      ...editor,
      extra: {
        ...editor.extra,
        linearData: {
          inputs: [
            [6, 'text'],
            [3, 'denoise'],
            [4, 'ckpt_name'],
          ],
        },
      },
    }
    return 'workflow:saved/Marked.app.json'
  }

  it('offers a marked workflow’s other inputs as its model’s fields, and fills them with their values', async () => {
    const model = markedApp()
    fake.play = playsOut(fake, OUTPUT)
    const backend = await backendOn(fake.url)
    expect(
      backend
        .catalog()
        .models.find((m) => m.id === model)
        ?.fields?.map((f) => [f.id, f.field.type]),
    ).toEqual([
      [fieldOf(model, '3', 'denoise'), 'number'],
      [fieldOf(model, '4', 'ckpt_name'), 'choice'],
    ])
    expect(backend.catalog().models.find((choice) => choice.id === model)?.imageInputs).toBeUndefined()
    const values = { [fieldOf(model, '3', 'denoise')]: 0.6, [fieldOf(model, '4', 'ckpt_name')]: 'v1-5-pruned-emaonly.safetensors' }
    await backend.generate(await requestFor({ model, plugins: { 'picreation.comfyui': values } }), job().context)
    const graph = fake.queued[0]!.graph
    expect([graph['3']!.inputs['denoise'], graph['4']!.inputs['ckpt_name']]).toEqual([0.6, 'v1-5-pruned-emaonly.safetensors'])
  })

  it('a choice the server no longer lists is refused before upload', async () => {
    const model = markedApp()
    const backend = await backendOn(fake.url)
    const request = await requestFor({
      model,
      init: { path: await inputPicture(), strength: 0.5 },
      plugins: { 'picreation.comfyui': { [fieldOf(model, '4', 'ckpt_name')]: 'SDXL/gone.safetensors' } },
    })
    const reason = '未安装：ComfyUI 中没有 gone.safetensors'
    expect(await backend.check(request)).toEqual({ ok: false, reason })
    await expect(backend.generate(request, job().context)).rejects.toThrow(reason)
    expect(fake.received.filter((r) => r.method === 'POST')).toEqual([])
  })

  it('two workflows marking the same node’s input have fields of their own, and a run of one takes only its value', async () => {
    const one = markedApp()
    const other = 'workflow:saved/Copy.app.json'
    fake.saved['Copy.app.json'] = fake.saved['Marked.app.json']
    fake.play = playsOut(fake, OUTPUT)
    const backend = await backendOn(fake.url)
    const [mine, theirs] = [one, other].map((model) => backend.catalog().models.find((m) => m.id === model)?.fields?.[0]?.id)
    expect(mine).not.toBe(theirs)
    const values = { [mine!]: 0.6, [theirs!]: 0.3 }
    await backend.generate(await requestFor({ model: one, plugins: { 'picreation.comfyui': values } }), job().context)
    expect(fake.queued[0]!.graph['3']!.inputs['denoise']).toBe(0.6)
  })

  it('reads a saved workflow again only once it changed', async () => {
    fake.nodes = { ...fake.nodes, ...(fixture('object_info') as object) }
    const editor = fixture('editor-txt2img') as { extra: object }
    fake.saved['Lighthouse.json'] = editor
    const backend = await backendOn(fake.url)
    await backend.refresh()
    const reads = () => fake.received.filter((r) => r.path === '/api/userdata/workflows%2FLighthouse.json').length
    expect(reads()).toBe(1)
    fake.saved['Lighthouse.json'] = { ...editor, extra: { ...editor.extra, linearMode: true } }
    await backend.refresh()
    expect(reads()).toBe(2)
    expect(backend.catalog().models.map((m) => m.id)).toContain('workflow:saved/Lighthouse.json')
  })

  it('reads a saved App again at the next refresh once reading it failed', async () => {
    fake.nodes = { ...fake.nodes, ...(fixture('object_info') as object) }
    const editor = fixture('editor-txt2img') as { extra: object }
    fake.saved['Lighthouse.json'] = { ...editor, extra: { ...editor.extra, linearMode: true } }
    fake.unreadable['Lighthouse.json'] = 500
    const backend = await backendOn(fake.url)
    const ids = () => backend.catalog().models.map((m) => m.id)
    expect(ids()).not.toContain('workflow:saved/Lighthouse.json')
    delete fake.unreadable['Lighthouse.json']
    await backend.refresh()
    expect(ids()).toContain('workflow:saved/Lighthouse.json')
  })

  it('edit saves the workflow into ComfyUI’s workflows and returns the page address', async () => {
    fake.nodes = { ...fake.nodes, ...(fixture('object_info') as object) }
    const folder = await mkdtemp(join(tmpdir(), 'picreation-workflows-'))
    await writeFile(join(folder, 'Lighthouse.json'), JSON.stringify(fixture('editor-txt2img')))
    const backend = await backendOn(fake.url, [folder])
    expect(backend.catalog().engine).toEqual({ name: 'ComfyUI', version: '0.45.0', page: `${fake.url}/` })
    expect(await backend.edit(await requestFor({ model: 'workflow:Lighthouse.json', prompt: '海边' }))).toEqual({ url: `${fake.url}/` })
    expect(fake.saved).toEqual({ 'PiCreation/Lighthouse.json': fixture('editor-txt2img') })
    expect(fake.received.find((r) => r.method === 'POST')?.query.get('overwrite')).toBe('true')
  })

  it('edit opens a saved App’s page without saving a copy of it', async () => {
    fake.nodes = { ...fake.nodes, ...(fixture('object_info') as object) }
    const editor = fixture('editor-txt2img') as { extra: object }
    fake.saved['Lighthouse.json'] = { ...editor, extra: { ...editor.extra, linearMode: true } }
    const backend = await backendOn(fake.url)
    expect(await backend.edit(await requestFor({ model: 'workflow:saved/Lighthouse.json' }))).toEqual({ url: `${fake.url}/` })
    expect(fake.received.filter((r) => r.method === 'POST')).toEqual([])
  })

  it.each([
    ['an API-format workflow file', 'workflow:flux.json'],
    ['a checkpoint, whose workflow is built in API format', 'sd_xl_base_1.0.safetensors'],
  ])('edit refuses %s, which ComfyUI’s editor does not open', async (_, model) => {
    const folder = await mkdtemp(join(tmpdir(), 'picreation-workflows-'))
    await writeFile(join(folder, 'flux.json'), JSON.stringify(WORKFLOW))
    const backend = await backendOn(fake.url, [folder])
    await expect(backend.edit(await requestFor({ model }))).rejects.toThrow('不支持：这个工作流是 API 格式，ComfyUI 打不开')
    expect(fake.received.filter((r) => r.method === 'POST')).toEqual([])
  })

  it.each([
    ['a workflow file in its own format', 'workflow:Lighthouse.json', true],
    ['an App saved in it', 'workflow:saved/Lighthouse.app.json', true],
    ['an API-format workflow file', 'workflow:flux.json', undefined],
    ['a checkpoint, whose workflow is built in', 'v1-5-pruned-emaonly.safetensors', undefined],
  ])('the catalog says whether ComfyUI’s editor opens %s', async (_, model, opens) => {
    fake.nodes = { ...fake.nodes, ...(fixture('object_info') as object) }
    const editor = fixture('editor-txt2img') as { extra: object }
    fake.saved['Lighthouse.app.json'] = { ...editor, extra: { ...editor.extra, linearMode: true } }
    const folder = await mkdtemp(join(tmpdir(), 'picreation-workflows-'))
    await writeFile(join(folder, 'Lighthouse.json'), JSON.stringify(editor))
    await writeFile(join(folder, 'flux.json'), JSON.stringify(WORKFLOW))
    const backend = await backendOn(fake.url, [folder])
    const listed = backend.catalog().models.find((m) => m.id === model)
    expect(listed && { opens: listed.opensInEngine }).toEqual({ opens })
  })

  it('says it cannot reach a ComfyUI that is not running', async () => {
    const url = fake.url
    await fake.close()
    const backend = await backendOn(url)
    expect(backend.catalog()).toMatchObject({ ready: false, problem: expect.stringContaining(`无法连接到 ${url} 上的 ComfyUI`) as unknown })
    fake = await fakeComfy()
  })

  it('uses the ComfyUI it runs itself when no address is saved, and never lets a refresh start it again under a run', async () => {
    const { managed, asked } = ownComfy()
    const backend = await backendOn(undefined, [], managed)
    // A refresh while the run is under way.
    fake.play = (queued) => {
      void backend.refresh()
      playsOut(fake, OUTPUT)(queued)
    }
    expect(backend.catalog()).toMatchObject({ ready: true, note: `使用 ${fake.url} 上的 ComfyUI 生成图片和视频。` })
    const { context, submitted } = job()
    await backend.generate(await requestFor({ model: 'sd_xl_base_1.0.safetensors' }), { ...context, credentials: {} })
    expect(asked).toEqual([true, true, false])
    expect(submitted).toMatchObject([{ server: fake.url, managed: true }])
  })

  it.each([
    ['its own ComfyUI', () => undefined, ['/library/SD15/dreamshaper_8.safetensors']],
    ['a ComfyUI at a saved address, whose folders it cannot tell', () => fake.url, []],
  ])('names the library files of the checkpoints of %s', async (_, url, files) => {
    const backend = await backendOn(url(), [], ownComfy().managed)
    expect(backend.catalog().models.flatMap((m) => m.file ?? [])).toEqual(files)
  })

  it.each([
    ['runs again a workflow kept from its own ComfyUI before that started again', true, 'made, seed 4', 1],
    ['does not run again a workflow kept from a ComfyUI it cannot reach, which may still have it', false, '无法连接到', 0],
  ])('%s', async (_, managed, outcome, queued) => {
    fake.play = playsOut(fake, OUTPUT)
    const backend = await backendOn(undefined, [], ownComfy().managed)
    // Nothing listens where it was kept.
    const stopped = await fakeComfy()
    await stopped.close()
    const state = { prompt: 'p-9', client: 'c-9', server: stopped.url, managed, seed: 4 }
    const resumed = backend.resume(await requestFor({ model: 'sd_xl_base_1.0.safetensors' }), state, { ...job().context, credentials: {} })
    expect(
      await resumed.then(
        (made) => `made, seed ${made.seed}`,
        (error: Error) => error.message,
      ),
    ).toContain(outcome)
    expect(fake.queued).toHaveLength(queued)
  })

  it('makes a picture from a checkpoint in the built-in workflow, with progress, a preview and what finds it again', async () => {
    fake.play = playsOut(fake, OUTPUT)
    const backend = await backendOn(fake.url)
    const request = await requestFor({
      model: 'sd_xl_base_1.0.safetensors',
      sampler: 'DPM++ 2M',
      scheduler: 'karras',
      seed: 42,
      loras: [{ id: 'detail.safetensors', strength: 0.7 }],
    })
    const preview = join(request.dir, 'preview.png')
    const { context, progress, submitted } = job()
    const made = await backend.generate({ ...request, preview }, context)
    const [queued] = fake.queued
    expect(nodes(queued?.graph, 'CheckpointLoaderSimple')).toEqual([
      { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: 'sd_xl_base_1.0.safetensors' } },
    ])
    expect(nodes(queued?.graph, 'LoraLoader')[0]?.inputs).toMatchObject({ lora_name: 'detail.safetensors', strength_model: 0.7 })
    expect(nodes(queued?.graph, 'EmptyLatentImage')[0]?.inputs).toEqual({ width: 1024, height: 1024, batch_size: 1 })
    // The sampler was picked for another backend, so ComfyUI's usual one runs.
    expect(nodes(queued?.graph, 'KSampler')[0]?.inputs).toMatchObject({
      seed: 42,
      steps: 30,
      cfg: 3,
      sampler_name: 'euler',
      scheduler: 'karras',
      denoise: 1,
    })
    expect(submitted).toEqual([{ prompt: queued?.prompt, client: queued?.client, server: fake.url, managed: false, seed: 42 }])
    expect(progress.map((p) => p.fraction)).toEqual(expect.arrayContaining([0.5, 1]))
    expect(progress).toContainEqual({ phase: '生成中', fraction: 0.5, preview: true })
    expect((await readFile(preview)).toString()).toBe('jpeg preview')
    expect(made).toMatchObject({ seed: 42, outputs: [{ kind: 'image', mime: 'image/png', width: 96, height: 64 }] })
    expect(await readFile(made.outputs[0]!.file)).toEqual(Buffer.from(png(96, 64)))
  })

  it.each([
    ['a checkpoint', () => 'sd_xl_base_1.0.safetensors'],
    ['an imported workflow', () => 'workflow:flux.json'],
  ])('describes a request on %s as the workflow it would queue', async (_, model) => {
    const folder = await mkdtemp(join(tmpdir(), 'picreation-workflows-'))
    await writeFile(join(folder, 'flux.json'), JSON.stringify(WORKFLOW))
    fake.play = playsOut(fake, OUTPUT)
    const backend = await backendOn(fake.url, [folder])
    const request = await requestFor({ model: model(), seed: 7, loras: [{ id: 'detail.safetensors', strength: 0.7 }] })
    const described = await backend.describe(request)
    await backend.generate(request, job().context)
    expect(described).toEqual({ title: 'ComfyUI 工作流（API 格式）', format: 'comfy-api', body: fake.queued[0]?.graph })
  })

  it('redraws inside a mask from the uploaded picture and mask', async () => {
    fake.play = playsOut(fake, OUTPUT)
    const backend = await backendOn(fake.url)
    const request = await requestFor({
      model: 'sd_xl_base_1.0.safetensors',
      init: { path: await inputPicture(), strength: 0.55 },
      mask: await inputPicture(),
    })
    await backend.generate(request, job().context)
    const uploads = fake.received.filter((r) => r.path === '/upload/image').map((r) => `picreation/${(r.form?.get('image') as File).name}`)
    const graph = fake.queued[0]?.graph
    expect(nodes(graph, 'LoadImage')[0]?.inputs).toEqual({ image: uploads[0] })
    expect(nodes(graph, 'LoadImageMask')[0]?.inputs).toEqual({ image: uploads[1], channel: 'red' })
    expect(nodes(graph, 'SetLatentNoiseMask')).toHaveLength(1)
    expect(nodes(graph, 'KSampler')[0]?.inputs).toMatchObject({ denoise: 0.55 })
  })

  it('describes the input pictures by their file names in the folder a run uploads them to', async () => {
    const backend = await backendOn(fake.url)
    const [picture, mask] = [await inputPicture(), await inputPicture()]
    const request = await requestFor({ model: 'sd_xl_base_1.0.safetensors', init: { path: picture, strength: 0.55 }, mask })
    const graph = (await backend.describe(request)).body as Graph
    const name = (path: string) => `picreation/${basename(path)}`
    expect([nodes(graph, 'LoadImage')[0]?.inputs['image'], nodes(graph, 'LoadImageMask')[0]?.inputs['image']]).toEqual([
      name(picture),
      name(mask),
    ])
    expect(fake.received.some((r) => r.path === '/upload/image')).toBe(false)
  })

  it('fills an imported workflow from the request and keeps what it saved, not its previews', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'picreation-workflows-'))
    await writeFile(join(folder, 'flux.json'), JSON.stringify(WORKFLOW))
    fake.files['saved.png'] = png(40, 30)
    fake.play = playsOut(fake, { ...OUTPUT, '9': { images: [{ filename: 'saved.png', subfolder: '', type: 'output' }] } })
    const backend = await backendOn(fake.url, [folder])
    const made = await backend.generate(
      await requestFor({ model: 'workflow:flux.json', negative: 'text', seed: 5, width: 832, height: 1216 }),
      job().context,
    )
    const graph = fake.queued[0]!.graph
    expect(graph['3']?.inputs).toMatchObject({ seed: 5, steps: 30, cfg: 3, sampler_name: 'uni_pc', scheduler: 'simple', denoise: 1 })
    expect(graph['4']?.inputs).toEqual({ ckpt_name: 'mine.safetensors' })
    expect(graph['5']?.inputs).toEqual({ width: 832, height: 1216, batch_size: 1 })
    expect([graph['6']?.inputs['text'], graph['7']?.inputs['text']]).toEqual(['a lighthouse at dusk', 'text'])
    expect(made.outputs).toMatchObject([{ width: 40, height: 30 }])
  })

  it('names the node that failed, with its words beside it and nothing of what it was given', async () => {
    // An `execution_error` as handle_execution_error of ComfyUI 0.45.0's execution.py keeps it in the history.
    const failed = {
      node_id: '3',
      node_type: 'KSampler',
      executed: ['4'],
      exception_message: 'mat1 and mat2 shapes cannot be multiplied (77x2048 and 768x320)\n',
      exception_type: 'RuntimeError',
      traceback: ['  File "/comfy/execution.py", line 525, in execute\n'],
      current_inputs: { text: ['a lighthouse at dusk'] },
      current_outputs: ['4'],
    }
    fake.play = playsOut(fake, {}, { status_str: 'error', messages: [['execution_error', failed]] })
    const backend = await backendOn(fake.url)
    await expect(backend.generate(await requestFor({ model: 'sd_xl_base_1.0.safetensors' }), job().context)).rejects.toMatchObject({
      message: 'ComfyUI 的节点「KSampler」出错，没有完成这次生成',
      said: 'KSampler (3): RuntimeError: mat1 and mat2 shapes cannot be multiplied (77x2048 and 768x320)',
    })
  })

  it('goes on with a workflow after the connection dropped, and says so meanwhile', async () => {
    fake.play = (queued) => {
      fake.queue.queue_running = [[1, queued.prompt]]
      fake.drop(queued.client)
    }
    // It ends once it is listened to again: by then the queue has been asked for the second time.
    const ends = ({ prompt, client }: Queued) => {
      fake.history[prompt] = { outputs: OUTPUT, status: { status_str: 'success', messages: [] } }
      fake.send(client, { type: 'executing', data: { node: null, prompt_id: prompt } })
    }
    let asked = 0
    fake.before = (r) => {
      if (r.path === '/queue' && ++asked === 2) setImmediate(() => ends(fake.queued[0]!))
    }
    const backend = await backendOn(fake.url)
    const { context, progress } = job()
    const run = backend.generate(await requestFor({ model: 'sd_xl_base_1.0.safetensors' }), context)
    await expect(run).resolves.toMatchObject({ outputs: [{ width: 96, height: 64 }] })
    expect(fake.queued).toHaveLength(1)
    // Neither hung while it is lost, nor waiting for its turn once it is found running.
    expect(progress.map((p) => p.phase)).toEqual(['排队中', '连接中断，正在重连', '排队中', '生成中', '取回结果'])
  })

  // As the app says a program ended, with its last lines (processes.ts), which are Python's own.
  it.each([
    [
      '显卡驱动版本过低，请更新驱动后重启 ComfyUI',
      'RuntimeError: The NVIDIA driver on your system is too old (found version 11040). Please update your GPU driver',
    ],
    ['ComfyUI 无法启动，请在「引擎与平台」中检查', "ModuleNotFoundError: No module named 'torchsde'"],
  ])('says 「%s」 of its own ComfyUI that does not start', async (message, line) => {
    const said = `ComfyUI 已退出（代码 1）\nTraceback (most recent call last):\n${line}`
    const { managed } = ownComfy(undefined, () => {
      throw new Error(said)
    })
    const backend = await backendOn(undefined, [], managed)
    const run = backend.generate(await requestFor({ model: 'sd_xl_base_1.0.safetensors' }), { ...job().context, credentials: {} })
    await expect(run).rejects.toMatchObject({ message, code: 'comfy_start', said })
  })

  it.each([
    ['ComfyUI 意外退出，可能是内存不足，请关闭占用内存的程序后重试', 'exited', 'ComfyUI 意外退出，可能是内存不足（信号 SIGKILL）'],
    ['ComfyUI 在生成途中停止了，请重试', 'comfy_stopped', 'ComfyUI 已退出（代码 1）\nFatal Python error: Segmentation fault'],
  ])('says 「%s」 of its own ComfyUI that ends in a run, with how it ended', async (message, code, said) => {
    fake.play = () => fake.close()
    const { managed } = ownComfy()
    const backend = await backendOn(undefined, [], { ...managed, ended: async () => said })
    const run = backend.generate(await requestFor({ model: 'sd_xl_base_1.0.safetensors' }), { ...job().context, credentials: {} })
    await expect(run).rejects.toMatchObject({ message, code, said })
  })

  it.each([
    ['stopped', 'ComfyUI 在生成途中停止了，请重试', () => fake.close()],
    [
      'started again without it',
      'ComfyUI 中没有找到这次生成，可能重新启动过或清空了队列，请重试',
      ({ client }: Queued) => fake.drop(client),
    ],
  ])('says so when the ComfyUI running a workflow has %s', async (_, reason, ends) => {
    fake.play = ends
    const backend = await backendOn(fake.url)
    await expect(backend.generate(await requestFor({ model: 'sd_xl_base_1.0.safetensors' }), job().context)).rejects.toThrow(reason)
  })

  it('takes a cancelled run off the queue and interrupts it, and no one else’s', async () => {
    const cancel = new AbortController()
    fake.play = ({ prompt, client }) => {
      fake.queue.queue_running = [[1, prompt]]
      fake.send(client, { type: 'execution_start', data: { prompt_id: prompt } })
    }
    const backend = await backendOn(fake.url)
    const { context } = job(cancel.signal)
    const running = { ...context, progress: (p: Progress) => p.phase === '生成中' && cancel.abort(new Error('cancelled')) }
    await expect(backend.generate(await requestFor({ model: 'sd_xl_base_1.0.safetensors' }), running)).rejects.toThrow('cancelled')
    const prompt = fake.queued[0]?.prompt
    await expect
      .poll(() => fake.received.filter((r) => r.method === 'POST' && ['/queue', '/interrupt'].includes(r.path)).map((r) => r.json))
      .toEqual([{ delete: [prompt] }, { prompt_id: prompt }])
  })

  it('calls a run off again when it is cancelled while ComfyUI takes the workflow', async () => {
    const cancel = new AbortController()
    fake.before = (r) => r.path === '/prompt' && cancel.abort(new Error('cancelled'))
    const backend = await backendOn(fake.url)
    await expect(backend.generate(await requestFor({ model: 'sd_xl_base_1.0.safetensors' }), job(cancel.signal).context)).rejects.toThrow(
      'cancelled',
    )
    const prompt = fake.queued[0]?.prompt
    await expect
      .poll(() => fake.received.filter((r) => r.path === '/queue' && r.method === 'POST').map((r) => r.json))
      .toEqual([{ delete: [prompt] }, { delete: [prompt] }])
  })

  it.each([
    ['collects a workflow that finished while the app was closed', 'before', 0],
    ['collects a workflow that finished between looking at the history and at the queue', 'between', 0],
    ['runs a workflow again when ComfyUI no longer has it', 'never', 1],
  ])('%s', async (_, finished, queuedAgain) => {
    fake.play = playsOut(fake, OUTPUT)
    const done = () => (fake.history['p-1'] = { outputs: OUTPUT, status: { status_str: 'success', messages: [] } })
    if (finished === 'before') done()
    if (finished === 'between') fake.before = (r) => r.path === '/queue' && done()
    const backend = await backendOn(fake.url)
    const state = { prompt: 'p-1', client: 'c-1', server: fake.url, managed: false, seed: 9 }
    const made = await backend.resume(await requestFor({ model: 'sd_xl_base_1.0.safetensors', seed: null }), state, job().context)
    expect(made).toMatchObject({ seed: 9, outputs: [{ width: 96, height: 64 }] })
    expect(fake.queued).toHaveLength(queuedAgain)
  })

  it('picks up a workflow still running after a restart and follows it to the end', async () => {
    fake.queue.queue_running = [[1, 'p-2', {}, {}]]
    const backend = await backendOn(fake.url)
    const running = backend.resume(
      await requestFor({ model: 'sd_xl_base_1.0.safetensors' }),
      { prompt: 'p-2', client: 'c-2', server: fake.url, managed: false, seed: 3 },
      job().context,
    )
    await expect.poll(() => fake.received.some((r) => r.path === '/queue')).toBe(true)
    playsOut(fake, OUTPUT)({ prompt: 'p-2', client: 'c-2', graph: {} })
    expect(await running).toMatchObject({ seed: 3, outputs: [{ width: 96, height: 64 }] })
    expect(fake.queued).toHaveLength(0)
  })

  it.each([
    ['makes its picture', 'success', 'made'],
    ['fails', 'error', '没有完成这次生成'],
  ])('has its turn on the GPU only while a workflow runs, also when it %s', async (_, status, outcome) => {
    fake.play = playsOut(fake, OUTPUT, { status_str: status, messages: [] })
    const backend = await backendOn(fake.url)
    const during: [string | undefined, boolean][] = []
    const { context } = job()
    const progress = (p: Progress) => void during.push([p.phase, gpu.leased()])
    const ended = await backend.generate(await requestFor({ model: 'sd_xl_base_1.0.safetensors' }), { ...context, progress }).then(
      () => 'made',
      (error: Error) => error.message,
    )
    expect(ended).toContain(outcome)
    // Fetching the pictures it made needs no turn.
    const running = during.filter(([phase]) => phase !== '取回结果')
    expect(running.length).toBeGreaterThan(0)
    expect(running.every(([, leased]) => leased)).toBe(true)
    expect(gpu.leased()).toBe(false)
  })

  it.each([
    // What torch reserves on the GPU.
    ['cuda', 7 * 2 ** 30],
    ['xpu', 7 * 2 ** 30],
    // The machine's RAM, which ComfyUI does not hold.
    ['cpu', undefined],
    ['mps', undefined],
  ])('tells the kernel what ComfyUI holds after a run on a %s device only when that is GPU memory', async (type, reported) => {
    fake.play = playsOut(fake, OUTPUT)
    fake.stats = { devices: [{ type, torch_vram_total: 7 * 2 ** 30 }] }
    const backend = await backendOn(fake.url)
    await backend.generate(await requestFor({ model: 'sd_xl_base_1.0.safetensors' }), job().context)
    expect(gpu.reported()).toBe(reported)
  })

  it('has ComfyUI unload its models when another runtime needs the GPU, and answers once what it holds has dropped', async () => {
    fake.play = playsOut(fake, OUTPUT)
    fake.stats = { devices: [{ type: 'cuda', torch_vram_total: 7 * 2 ** 30 }] }
    const backend = await backendOn(fake.url)
    await backend.generate(await requestFor({ model: 'sd_xl_base_1.0.safetensors' }), job().context)
    // ComfyUI's worker frees the memory a few looks after `/free` has answered, and keeps some reserved.
    let looks = 0
    fake.before = (r) => {
      if (r.path === '/free') looks = 1
      else if (r.path === '/system_stats' && looks && ++looks === 4) fake.stats = { devices: [{ type: 'cuda', torch_vram_total: 2 ** 30 }] }
    }
    await gpu.free()
    expect(fake.received.filter((r) => r.path === '/free').map((r) => r.json)).toEqual([{ unload_models: true, free_memory: true }])
    // Only what it measured once the memory dropped, which it could not know had it answered before.
    expect(gpu.reported()).toBe(2 ** 30)
  })

  it('fails to free the GPU when ComfyUI still holds its models once the wait is over, so the kernel stops it', async () => {
    fake.play = playsOut(fake, OUTPUT)
    fake.stats = { devices: [{ type: 'cuda', torch_vram_total: 7 * 2 ** 30 }] }
    const backend = await backendOn(fake.url, [], undefined, 20)
    await backend.generate(await requestFor({ model: 'sd_xl_base_1.0.safetensors' }), job().context)
    await expect(gpu.free()).rejects.toThrow('没有释放显存')
    expect(gpu.reported()).toBe(7 * 2 ** 30)
  })
})

describe('the node packs a workflow lacks', () => {
  const VIDEO: Listed = { id: 'comfyui-videohelpersuite', name: 'ComfyUI-VideoHelperSuite', version: '1.7.9', publisher: 'Kosinkadink' }
  /** WORKFLOW saving through VideoHelperSuite's node, which the fake ComfyUI has not. */
  const API: Graph = { ...WORKFLOW, '9': { class_type: 'VHS_VideoCombine', inputs: { images: ['8', 0], frame_rate: 8 } } }
  /** The same as ComfyUI's editor saves it, which records the pack and version each node came from. */
  const EDITOR = {
    nodes: [
      { id: 3, type: 'KSampler', mode: 0, properties: { cnr_id: 'comfy-core', ver: '0.3.40' } },
      { id: 9, type: 'VHS_VideoCombine', mode: 0, properties: { cnr_id: 'comfyui-videohelpersuite', ver: '1.7.4' } },
      { id: 11, type: 'Note', mode: 0, properties: {} },
      { id: 12, type: 'ImpactWildcardEncode', mode: 4, properties: { cnr_id: 'comfyui-impact-pack', ver: '8.0.0' } },
    ],
    links: [],
  }
  const HASHED = {
    ...EDITOR,
    nodes: EDITOR.nodes.map((n) =>
      n.id === 9 ? { ...n, properties: { ...n.properties, ver: '5f3c0e1d9a7b2c4e6f8091a2b3c4d5e6f7a8b9c0' } } : n,
    ),
  }

  /** The backend on its own ComfyUI with `workflow` saved as Video.json, the packs it has, and the workflow's model id. */
  async function lacking(workflow: unknown, address?: () => string) {
    const folder = await mkdtemp(join(tmpdir(), 'picreation-workflows-'))
    const path = join(folder, 'Video.json')
    await writeFile(path, JSON.stringify(workflow))
    const packs = packsOn({ VHS_VideoCombine: VIDEO })
    const backend = await backendOn(undefined, [folder], ownComfy(packs.nodes, address).managed)
    return { backend, packs, model: 'workflow:Video.json' }
  }

  const packItems = (backend: ComfyBackend) => backend.library!.state().items.filter((i) => i.kind === 'node')

  it.each([
    ['in API format', API, { name: 'ComfyUI-VideoHelperSuite', version: '1.7.9' }],
    // The editor's record is the version the workflow was made with, so it is the one installed; a bypassed node does not run.
    ['in the editor’s format', EDITOR, { name: 'comfyui-videohelpersuite', version: '1.7.4' }],
    // The editor records a commit hash for a pack installed from git or as nightly, which is no Registry version.
    ['in the editor’s format with a commit hash for its version', HASHED, { name: 'comfyui-videohelpersuite', version: '1.7.9' }],
  ])(
    'offers the pack of a node class a workflow lacks, at the version to install, for a workflow %s',
    async (_, workflow, { name, version }) => {
      const { backend, packs } = await lacking(workflow)
      expect(packItems(backend)).toEqual([
        { id: 'node:comfyui-videohelpersuite', kind: 'node', name, note: '工作流「Video」需要', state: 'available' },
      ])
      yes = true
      backend.library!.download('node:comfyui-videohelpersuite')
      await vi.waitFor(() => expect(packs.added).toEqual([{ source: 'registry', id: 'comfyui-videohelpersuite', version }]))
    },
  )

  it('names what a workflow lacks on its model and runs nothing of it', async () => {
    const { backend, model } = await lacking(API)
    const note = '缺少节点：VHS_VideoCombine — 在「引擎与平台」中安装'
    expect(backend.catalog().models.find((m) => m.id === model)).toMatchObject({ note })
    await expect(backend.generate(await requestFor({ model }), { ...job().context, credentials: {} })).rejects.toThrow(note)
    expect(fake.queued).toEqual([])
  })

  it.each([
    ['declines', false, []],
    ['says yes', true, [{ source: 'registry', id: 'comfyui-videohelpersuite', version: '1.7.9' }]],
  ])('asks before installing a pack, and installs it only when the user %s', async (_, answer, added) => {
    const { backend, packs } = await lacking(API)
    yes = answer
    backend.library!.download('node:comfyui-videohelpersuite')
    await vi.waitFor(() => expect(packItems(backend)[0]?.state).toBe(answer ? 'installed' : 'available'))
    expect(questions).toEqual([
      {
        title: '安装节点包「ComfyUI-VideoHelperSuite」1.7.9？',
        message: '节点包是 Python 代码，会以你的权限运行。来源：Comfy Registry（发布者 Kosinkadink）',
        accept: '安装',
        decline: '取消',
      },
    ])
    expect(packs.added).toEqual(added)
  })

  it('runs the workflow once ComfyUI started again with the pack installed', async () => {
    let address = fake.url
    const { backend, model } = await lacking(API, () => address)
    yes = true
    backend.library!.download('node:comfyui-videohelpersuite')
    await vi.waitFor(() => expect(packItems(backend)[0]?.state).toBe('installed'))
    // Started again with the pack, the plugin's own ComfyUI answers on another port.
    const restarted = await fakeComfy()
    try {
      Object.assign(restarted, { nodes: { ...fake.nodes, VHS_VideoCombine: {} }, files: fake.files })
      restarted.play = playsOut(restarted, OUTPUT)
      address = restarted.url
      await backend.generate(await requestFor({ model }), { ...job().context, credentials: {} })
      expect(nodes(restarted.queued[0]?.graph, 'VHS_VideoCombine')).toHaveLength(1)
    } finally {
      await restarted.close()
    }
  })

  it('runs the workflow once the user’s own ComfyUI started again at the same address with the pack', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'picreation-workflows-'))
    const path = join(folder, 'Video.json')
    await writeFile(path, JSON.stringify(API))
    const backend = await backendOn(fake.url, [folder])
    const model = 'workflow:Video.json'
    expect(backend.catalog().models.find((m) => m.id === model)?.note).toBe(
      `缺少节点：VHS_VideoCombine — 在 ${fake.url} 上的 ComfyUI 中安装`,
    )
    fake.nodes = { ...fake.nodes, VHS_VideoCombine: {} }
    fake.play = playsOut(fake, OUTPUT)
    await backend.generate(await requestFor({ model }), job().context)
    expect(nodes(fake.queued[0]?.graph, 'VHS_VideoCombine')).toHaveLength(1)
    await backend.refresh()
    expect(backend.catalog().models.find((m) => m.id === model)?.note).toBe('工作流')
  })

  it('removes an installed pack from the same list', async () => {
    const { backend, packs } = await lacking(API)
    yes = true
    backend.library!.download('node:comfyui-videohelpersuite')
    await vi.waitFor(() => expect(packItems(backend)[0]?.state).toBe('installed'))
    await backend.library!.remove('node:comfyui-videohelpersuite')
    expect(packs.removed).toEqual(['comfyui-videohelpersuite'])
  })
})

it('offers the detector files a reviewed pack’s install script downloads once it is installed, each pinned to its SHA-256', async () => {
  const { nodes } = packsOn()
  await nodes.add({ source: 'registry', id: 'comfyui-impact-subpack', version: '1.3.6' })
  const backend = await backendOn(undefined, [], ownComfy(nodes).managed)
  const items = () => backend.library!.state().items.filter((i) => i.id.startsWith('file:'))
  const FACE = 'file:ultralytics/bbox/face_yolov8m.pt'
  expect(items().map(({ id, note, state }) => ({ id, note, state }))).toEqual(
    [FACE, 'file:ultralytics/bbox/hand_yolov8s.pt', 'file:ultralytics/segm/person_yolov8m-seg.pt'].map((id) => ({
      id,
      note: '节点包「comfyui-impact-subpack」需要',
      state: 'available',
    })),
  )
  backend.library!.download('file:ultralytics/bbox/face_yolov8n.pt')
  backend.library!.download(FACE)
  await vi.waitFor(() => expect(enqueued).toHaveLength(1))
  expect(enqueued[0]).toEqual({
    urls: ['https://huggingface.co/Bingsu/adetailer/resolve/53cc19de382014514d9d4038601d261a7faa9b7b/face_yolov8m.pt'],
    name: 'face_yolov8m.pt',
    sha256: '717923c19b3f4bbf5250b728f1fa6b2cb72a33aed1d236ea9caf0e21ad943e5f',
    into: 'data',
    file: 'work/models/ultralytics/bbox/face_yolov8m.pt',
  })
  fake.nodes = { ...fake.nodes, UltralyticsDetectorProvider: { input: { required: { model_name: [['bbox/face_yolov8m.pt'], {}] } } } }
  await backend.refresh()
  expect(items().map((i) => i.id)).not.toContain(FACE)
})

describe('a workflow that saves a video', () => {
  const fixture = async (name: string) =>
    JSON.parse(await readFile(new URL(`../test/fixtures/${name}.json`, import.meta.url), 'utf8')) as Graph

  /** The backend with fixture `name` saved as a workflow whose node classes ComfyUI has, and its model id. */
  async function videoOn(name: string) {
    const graph = await fixture(name)
    for (const { class_type } of Object.values(graph)) fake.nodes[class_type] ??= {}
    const folder = await mkdtemp(join(tmpdir(), 'picreation-workflows-'))
    await writeFile(join(folder, `${name}.json`), JSON.stringify(graph))
    return { backend: await backendOn(fake.url, [folder]), model: `workflow:${name}.json` }
  }
  const video = { kind: 'video', duration: 5, fps: 16, width: 832, height: 480 } as const

  it.each([
    ['ComfyUI’s SaveVideo', { images: [{ filename: 'ComfyUI_00001_.mp4', subfolder: 'video', type: 'output' }], animated: [true] }],
    [
      'VideoHelperSuite’s VHS_VideoCombine',
      { gifs: [{ filename: 'ComfyUI_00001_.mp4', subfolder: '', type: 'output', format: 'video/h264-mp4', frame_rate: 16 }] },
    ],
  ])('returns the video %s saved, with its first frame as a poster in the request folder', async (_, saved) => {
    fake.files['ComfyUI_00001_.mp4'] = mp4()
    fake.play = playsOut(fake, { '50': saved })
    const { backend, model } = await videoOn('wan-t2v')
    const request = await requestFor({ model, ...video })
    const made = await backend.generate(request, job().context)
    const poster = join(request.dir, '1-ComfyUI_00001_.jpg')
    expect(made.outputs).toEqual([{ ...video, file: join(request.dir, '1-ComfyUI_00001_.mp4'), mime: 'video/mp4', poster }])
    expect(await readFile(poster)).toEqual(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from(mp4())]))
  })

  it('offers no model for a workflow that saves its video only as a GIF, and says which format the app takes', async () => {
    const graph = await fixture('wan-t2v')
    graph['50'] = { class_type: 'VHS_VideoCombine', inputs: { images: ['8', 0], frame_rate: 16, format: 'image/gif', loop_count: 0 } }
    const folder = await mkdtemp(join(tmpdir(), 'picreation-workflows-'))
    await writeFile(join(folder, 'wan-gif.json'), JSON.stringify(graph))
    const backend = await backendOn(fake.url, [folder])
    expect(backend.catalog().models.map((m) => m.id)).not.toContain('workflow:wan-gif.json')
    expect(logs).toContainEqual(expect.stringContaining('format 改为 video/h264-mp4 或 video/webm'))
  })

  it('returns a video without a poster when FFmpeg cannot read it', async () => {
    fake.files['ComfyUI_00001_.webm'] = Buffer.from('broken webm')
    fake.play = playsOut(fake, { '50': { images: [{ filename: 'ComfyUI_00001_.webm', subfolder: '', type: 'output' }], animated: [true] } })
    const { backend, model } = await videoOn('wan-t2v')
    const made = await backend.generate(await requestFor({ model, ...video }), job().context)
    expect(made.outputs.map(({ kind, mime, ...o }) => [kind, mime, 'poster' in o])).toEqual([['video', 'video/webm', false]])
    expect(logs).toContainEqual(expect.stringContaining('FFmpeg made no poster of 1-ComfyUI_00001_.webm'))
  })

  it('uploads the first and last frames into the LoadImage nodes that feed the start and end images', async () => {
    fake.files['ComfyUI_00001_.mp4'] = mp4()
    fake.play = playsOut(fake, {
      '75': { images: [{ filename: 'ComfyUI_00001_.mp4', subfolder: 'video', type: 'output' }], animated: [true] },
    })
    const { backend, model } = await videoOn('wan-flf2v')
    await backend.generate(
      await requestFor({ model, ...video, firstFrame: await inputPicture(), lastFrame: await inputPicture() }),
      job().context,
    )
    const uploads = fake.received.filter((r) => r.path === '/upload/image').map((r) => `picreation/${(r.form?.get('image') as File).name}`)
    const graph = fake.queued[0]!.graph
    expect([graph['72']?.inputs['image'], graph['52']?.inputs['image']]).toEqual(uploads)
  })

  it.each([
    ['only a first frame', 'firstFrame', '这个工作流需要一张尾帧'],
    ['only a last frame', 'lastFrame', '这个工作流需要一张首帧'],
  ])('refuses a request with %s on a workflow that loads both, and uploads and queues nothing', async (_, given, reason) => {
    const { backend, model } = await videoOn('wan-flf2v')
    const request = await requestFor({ model, ...video, [given]: await inputPicture() })
    await expect(backend.generate(request, job().context)).rejects.toThrow(reason)
    expect(fake.received.filter((r) => r.path === '/upload/image')).toEqual([])
    expect(fake.queued).toEqual([])
  })
})

describe('local Wan-Move trajectory conditioning', () => {
  const weight = 'Wan21-WanMove_fp8_scaled_e4m3fn_KJ.safetensors'
  const setup = (installed = true) => {
    const info = fixture('editor/object_info') as ObjectInfo
    const list = (name: string) => [installed ? [name] : []]
    info['UNETLoader']!.input!.required!['unet_name'] = list(`WanMove/${weight}`)
    info['CLIPLoader']!.input!.required!['clip_name'] = list('umt5_xxl_fp8_e4m3fn_scaled.safetensors')
    info['VAELoader']!.input!.required!['vae_name'] = list('wan_2.1_vae.safetensors')
    const python_module = 'comfy_extras.nodes_wanmove'
    fake.nodes = {
      ...fake.nodes,
      ...info,
      CLIPVisionLoader: { python_module: 'nodes', input: { required: { clip_name: list('clip_vision_h.safetensors') } } },
      CLIPVisionEncode: { python_module: 'nodes' },
      ImageScale: { python_module: 'nodes' },
      WanMoveTracksFromCoords: { python_module, input: { optional: { track_coords: ['STRING'] } }, output: ['TRACKS', 'INT'] },
      WanMoveTrackToVideo: {
        python_module,
        input: { required: { start_image: ['IMAGE'], strength: ['FLOAT'] }, optional: { tracks: ['TRACKS'] } },
        output: ['CONDITIONING', 'CONDITIONING', 'LATENT'],
      },
    }
    fake.stats = { system: { ram_total: 64e9 }, devices: [{ type: 'cuda', vram_total: 24e9, torch_vram_total: 0 }] }
  }
  const first = {
    name: 'right',
    radius: 0.05,
    points: [
      { x: 0.5, y: 0.25, t: 0 },
      { x: 1, y: 0.25, t: 0.25 },
      { x: 0.5, y: 0.75, t: 1 },
    ],
  }
  const second = {
    name: 'up',
    radius: 0,
    points: [
      { x: 0, y: 1, t: 0 },
      { x: 0, y: 0, t: 1 },
    ],
  }
  const move = async (tracks = [first, second]) =>
    requestFor({
      model: MOVE,
      kind: 'video',
      width: 480,
      height: 832,
      fps: 16,
      duration: 81 / 16,
      media: [await inputPicture()],
      steps: 13,
      creation: { studio: { kind: 'move', steps: 13, tracks } },
    })

  it('uses the actual local catalog and sends timed pixel trajectories into the conditioning, not into the caption', async () => {
    setup()
    fake.files['clip.mp4'] = mp4()
    fake.play = playsOut(fake, { '235': { images: [{ filename: 'clip.mp4', subfolder: 'video', type: 'output' }] } })
    const backend = await backendOn(fake.url)
    expect(backend.catalog().local).toBe(true)
    expect(backend.catalog().models.find((m) => m.id === MOVE)).toMatchObject({
      capabilities: ['studio-video'],
      creative: { studio: { kind: 'move' } },
    })
    const request = await move()
    expect(await backend.check(request)).toEqual({ ok: true })
    const described = (await backend.describe(request)).body as Graph
    expect(fake.received.some((r) => r.method === 'POST')).toBe(false)
    const run = job()
    expect(await backend.generate(request, run.context)).toMatchObject({
      seed: 7,
      outputs: [{ kind: 'video', mime: 'video/mp4', width: 480, height: 832, duration: 81 / 16, fps: 16 }],
    })
    const upload = fake.received.find((r) => r.path === '/upload/image')!.form!
    expect(upload.get('type')).toBe('temp')
    const graph = fake.queued[0]!.graph
    const upstream = (node: Graph[string], input: string, type: string, slot = 0) => {
      const link = node.inputs[input] as [string, number]
      const source = graph[link[0]]!
      expect([source.class_type, link[1]]).toEqual([type, slot])
      return source
    }
    const video = upstream(nodes(graph, 'SaveVideo')[0]!, 'video', 'CreateVideo')
    expect(video.inputs['fps']).toBe(16)
    const decode = upstream(video, 'images', 'VAEDecode')
    const sampler = upstream(decode, 'samples', 'KSampler')
    expect(sampler.inputs).toMatchObject({ seed: 7, steps: 13 })
    const model = upstream(upstream(sampler, 'model', 'ModelSamplingSD3'), 'model', 'UNETLoader')
    expect(model.inputs['unet_name']).toBe(`WanMove/${weight}`)
    const conditioned = upstream(sampler, 'positive', 'WanMoveTrackToVideo')
    expect(upstream(sampler, 'negative', 'WanMoveTrackToVideo', 1)).toBe(conditioned)
    expect(upstream(sampler, 'latent_image', 'WanMoveTrackToVideo', 2)).toBe(conditioned)
    expect(conditioned.inputs).toMatchObject({ width: 480, height: 832, length: 81, strength: 1 })
    expect(upstream(conditioned, 'positive', 'CLIPTextEncode').inputs['text']).toBe(request.prompt)
    const crop = upstream(conditioned, 'start_image', 'ImageScale')
    expect(crop.inputs).toMatchObject({ width: 480, height: 832, crop: 'center' })
    expect(upstream(crop, 'image', 'LoadImage').inputs['image']).toBe(`picreation/${(upload.get('image') as File).name} [temp]`)
    expect(upstream(upstream(conditioned, 'clip_vision_output', 'CLIPVisionEncode'), 'image', 'ImageScale')).toBe(crop)
    const coords = upstream(upstream(conditioned, 'tracks', 'WanMoveTracksFromCoords'), 'track_coords', 'PrimitiveStringMultiline')
    expect(coords.inputs).toEqual(nodes(described, 'PrimitiveStringMultiline')[0]!.inputs)
    const paths = JSON.parse(String(coords.inputs['value'])) as { x: number; y: number }[][]
    expect(paths.every((path) => path.length === 81)).toBe(true)
    expect(paths[0]![10]).toEqual({ x: 359, y: 208 })
    expect(paths[0]![20]).toEqual({ x: 479, y: 208 })
    expect(paths[0]![80]).toEqual({ x: 240, y: 623 })
    const edge = paths.find((path) => path[0]!.x === 264 && path[0]!.y === 208)!
    expect(edge[20]).toEqual({ x: -1, y: -1 })
    expect(edge[80]).toEqual({ x: 264, y: 623 })
    expect(paths.at(-1)![0]).toEqual({ x: 0, y: 831 })
    expect(paths.at(-1)![80]).toEqual({ x: 0, y: 0 })
    await backend.resume(request, run.submitted[0]!, job().context)
    expect(fake.queued).toHaveLength(1)
  })

  it('lists only the four active weights, downloads on request with pinned digests and picks up the local files', async () => {
    setup(false)
    const backend = await backendOn(undefined, [], ownComfy().managed)
    const request = await move()
    const items = () => backend.library!.state().items.filter((i) => i.id.startsWith('file:'))
    expect(
      items()
        .map((i) => i.name)
        .sort(),
    ).toEqual([weight, 'clip_vision_h.safetensors', 'umt5_xxl_fp8_e4m3fn_scaled.safetensors', 'wan_2.1_vae.safetensors'])
    expect(await backend.check(request)).toMatchObject({ ok: false, reason: expect.stringContaining(`diffusion_models/${weight}`) })
    expect(enqueued).toEqual([])
    for (const item of items()) backend.library!.download(item.id)
    expect(enqueued).toHaveLength(4)
    for (const req of enqueued) {
      expect(req.sha256).toMatch(/^[a-f0-9]{64}$/)
      expect(req.urls[0]).toMatch(/^https:\/\/huggingface\.co\/(?:Kijai|Comfy-Org)\/[^/]+\/resolve\/[a-f0-9]{40}\//)
    }
    expect(enqueued.find((r) => r.name === weight)).toMatchObject({
      size: 16402832658,
      into: 'models',
      model: { kind: 'video' },
      sha256: '88aa449ce87dae29f3e6c1ec1c6107ba1a2d5057e6547ac1720d75c71eac32e9',
    })
    expect(enqueued.find((r) => r.name === 'clip_vision_h.safetensors')).toMatchObject({
      into: 'data',
      file: 'work/models/clip_vision/clip_vision_h.safetensors',
    })
    setup()
    await backend.refresh()
    expect(items()).toEqual([])
    expect(await backend.check(request)).toEqual({ ok: true })
  })

  it('rejects missing nodes, a small card, partner APIs and changed custom nodes before any upload', async () => {
    setup()
    delete fake.nodes['WanMoveTracksFromCoords']
    const backend = await backendOn(fake.url)
    const request = await move()
    expect(await backend.check(request)).toMatchObject({ ok: false, reason: expect.stringContaining('WanMoveTracksFromCoords') })
    setup()
    fake.stats['devices'] = [{ type: 'cuda', vram_total: 8e9, torch_vram_total: 24e9 }]
    await backend.refresh()
    expect(await backend.check(request)).toMatchObject({ ok: false, reason: expect.stringContaining('显存') })
    setup()
    await backend.refresh()
    expect(await backend.check(request)).toEqual({ ok: true })
    fake.nodes['SaveVideo'] = { python_module: 'comfy_extras.nodes_video', api_node: true }
    await expect(backend.generate(request, job().context)).rejects.toThrow('SaveVideo')
    setup()
    fake.nodes['WanMoveTrackToVideo'] = { python_module: 'custom_nodes.wan' }
    await expect(backend.generate(request, job().context)).rejects.toThrow('WanMoveTrackToVideo')
    setup(false)
    await expect(backend.generate(request, job().context)).rejects.toThrow('缺少 Wan-Move 模型文件')
    expect(fake.received.some((r) => r.method === 'POST')).toBe(false)
  })

  it('refuses a proxy path, stale or remote credentials and a resumed id from another server', async () => {
    setup()
    const proxy = await backendOn(`${fake.url}/api`)
    expect(proxy.catalog().models.some((m) => m.creative?.studio)).toBe(false)
    const backend = await backendOn(fake.url)
    const request = await move()
    const remote = 'https://example.invalid'
    await expect(backend.generate(request, { ...job().context, credentials: { url: remote } })).rejects.toThrow('只在本机运行')
    await expect(
      backend.resume(request, { client: 'c', prompt: 'p', managed: false, server: remote, seed: 1 }, job().context),
    ).rejects.toThrow('只在本机运行')
    expect(fake.received.some((r) => r.method === 'POST')).toBe(false)
  })

  it('validates the complete track and the actual input, even when a plan name is reused at submission', async () => {
    setup()
    const backend = await backendOn(fake.url)
    const request = await move()
    const plan = { ...request, media: ['future.png'], planning: true as const }
    expect(await backend.check(plan)).toEqual({ ok: true })
    await expect(backend.generate(plan, job().context)).rejects.toThrow('起始图片')
    for (const bad of [
      await move([]),
      await move([{ ...first, radius: 0.26 }]),
      await move([{ ...first, points: [first.points[0]!, { x: 0.5, y: 0.5, t: 0 }, first.points[2]!] }]),
      { ...request, prompt: ' ' },
      { ...request, duration: 5 },
      { ...request, media: [await inputPicture(1, 1, mp4())] },
      { ...request, firstFrame: request.media![0] },
      { ...request, model: 'template:other' },
      { ...request, creation: undefined },
    ])
      expect((await backend.check(bad)).ok).toBe(false)
    expect(fake.received.some((r) => r.method === 'POST')).toBe(false)
  })
})

describe('local single-image reconstruction', () => {
  const setup = (installed = true) => {
    fake.nodes = { ...fake.nodes, ...meshInfo(installed) }
    fake.stats = { system: { ram_total: 16e9 }, devices: [{ type: 'cuda', vram_total: 12e9, torch_vram_total: 0 }] }
  }
  const request = async (model = 'studio:trellis2') =>
    requestFor({
      model,
      width: 768,
      height: 768,
      media: [await inputPicture()],
      creation: { studio: { kind: 'model3d', resolution: 1024, texture: 1024, fill: 0.9, background: 'remove' } },
    })
  const model = { filename: 'mesh_00001.glb', subfolder: 'PiCreation', type: 'output' }
  const render = { filename: 'ComfyUI_temp_abcde_00001_.png', subfolder: '', type: 'temp' }
  const outputs = { '322': { '3d': [model] }, '324': { images: [render] } }
  const success = { status_str: 'success', completed: true, messages: [] }

  it.each([
    ['studio:trellis2', 'trellis_2_int8_convrot.safetensors'],
    ['studio:pixal3d', 'pixal3d_int8_convrot.safetensors'],
  ])('returns the saved %s GLB alongside its render, without persisting a resumable job', async (id, weight) => {
    setup()
    fake.files[render.filename] = png(768, 768)
    fake.files[model.filename] = triangle()
    fake.play = playsOut(fake, outputs, success)
    const backend = await backendOn(fake.url)
    const input = await request(id)
    const { context, submitted } = job()
    expect(backend.catalog().models.find((m) => m.id === id)).toMatchObject({
      creative: { studio: { kind: 'model3d' } },
      licence: { commercial: true, terms: expect.stringContaining('DINOv3') },
    })
    expect(await backend.check(input, context.credentials)).toEqual({ ok: true })
    const description = await backend.describe(input)
    expect(JSON.stringify(description.body)).toContain(weight)
    expect(fake.received.some((r) => r.method === 'POST')).toBe(false)
    const made = await backend.generate(input, context)
    expect(made).toMatchObject({ seed: 7, outputs: [{ kind: 'image', mime: 'image/png', width: 768, height: 768 }] })
    expect(await readFile(made.outputs[0]!.file)).toEqual(Buffer.from(fake.files[render.filename]!))
    expect(await readFile(made.mesh!)).toEqual(triangle())
    expect(fake.received.find((r) => r.path === '/upload/image')?.form?.get('type')).toBe('temp')
    expect(JSON.stringify(fake.queued[0]!.graph)).toContain(weight)
    expect(submitted).toEqual([])
    await expect(backend.resume(input, { prompt: fake.queued[0]!.prompt }, context)).rejects.toThrow('不能恢复')
    expect(fake.queued).toHaveLength(1)
  })

  it('installs each managed model as one licensed group, sharing weights and noticing a private file that finishes last', async () => {
    setup(false)
    const input = await request()
    const custom = await backendOn(fake.url, [], ownComfy().managed)
    expect(await custom.check(input)).toMatchObject({ ok: false, reason: expect.stringContaining('models') })
    expect(custom.library!.state().items.filter((i) => i.kind === 'model')).toEqual([])
    const backend = await backendOn(undefined, [], ownComfy().managed)
    const models = () => backend.library!.state().items.filter((i) => i.kind === 'model')
    const ids = () => models().map((i) => i.id)
    expect(ids()).toEqual(['studio:trellis2', 'studio:pixal3d'])
    for (const item of models()) {
      const choice = backend.catalog().models.find((m) => m.id === item.id)!
      expect(item).toMatchObject({ name: choice.name, licence: choice.licence, state: 'available' })
      expect(item.licence?.terms).toContain('DINOv3')
    }
    expect(enqueued).toEqual([])
    backend.library!.download(input.model)
    await expect.poll(() => enqueued.length).toBe(5)
    const group = enqueued[0]!.group!
    expect(group.name).toBe(models()[0]!.name)
    expect(enqueued.every((f) => f.group?.id === group.id)).toBe(true)
    expect(models()[0]!.size).toBe(enqueued.reduce((sum, file) => sum + file.size!, 0))
    expect(enqueued.find((f) => f.name.startsWith('trellis_2_int8'))).toMatchObject({
      file: 'diffusion_models/trellis_2_int8_convrot.safetensors',
      into: 'models',
      model: { kind: 'model' },
    })
    const dino = enqueued.find((f) => f.name.startsWith('dino_'))!
    expect(dino).toMatchObject({
      into: 'data',
      file: 'work/models/clip_vision/dino_v3_L_naf_fp32.safetensors',
      sha256: '4ad2ec4e0879a5b5b04cd97325cc37da954a7b6edca5170b86510f17f2b2290f',
    })

    const installed = meshInfo()
    installed['UNETLoader']!.input!.required!['unet_name'] = [['trellis_2_int8_convrot.safetensors']]
    installed['LoadMoGeModel'] = meshInfo(false)['LoadMoGeModel']!
    fake.nodes = { ...fake.nodes, ...installed }
    let reported = ids()
    const stop = backend.library!.onChange(() => (reported = ids()))
    progressed({
      id: 'last',
      group: group.id,
      name: dino.name,
      owner: 'picreation.comfyui',
      file: join('/data', dino.file),
      state: 'done',
      priority: 0,
      bytes: dino.size!,
    })
    await expect.poll(() => reported).toEqual(['studio:pixal3d'])
    stop()
    expect(await backend.check(input, {})).toEqual({ ok: true })
    backend.library!.download('studio:pixal3d')
    await expect.poll(() => enqueued.length).toBe(7)
    expect(
      enqueued
        .slice(5)
        .map((f) => f.name)
        .sort(),
    ).toEqual(['moge_2_vitl_normal_fp16.safetensors', 'pixal3d_int8_convrot.safetensors'])
    for (const file of enqueued) {
      expect(file.sha256).toMatch(/^[a-f0-9]{64}$/)
      expect(file.urls[0]).toMatch(/^https:\/\/huggingface\.co\/Comfy-Org\/[^/]+\/resolve\/[a-f0-9]{40}\//)
      expect(file.size).toBeGreaterThan(0)
    }
    setup()
    await backend.refresh()
    expect(ids()).toEqual([])
  })

  it('counts finished parts after a restart and resumes and cancels the same paused installation', async () => {
    setup(false)
    fake.nodes['CLIPVisionLoader'] = meshInfo()['CLIPVisionLoader']
    const group = 'studio:trellis2:in-progress'
    const part = { group, owner: 'picreation.comfyui', priority: 0 }
    const dino = 'dino_v3_L_naf_fp32.safetensors'
    const backbone = 'trellis_2_int8_convrot.safetensors'
    downloads = [
      { ...part, id: 'vision', name: dino, file: join('/data/work/models/clip_vision', dino), state: 'done', bytes: 1_215_214_176 },
      { ...part, id: 'paused', name: backbone, file: join('/library/diffusion_models', backbone), state: 'paused', bytes: 0 },
    ]
    const backend = await backendOn(undefined, [], ownComfy().managed)
    expect(backend.library!.state().items.find((i) => i.id === 'studio:trellis2')).toMatchObject({
      state: 'downloading',
      paused: true,
      progress: { fraction: 1_215_214_176 / (1_215_214_176 + 5_253_048_192) },
    })
    backend.library!.download('studio:trellis2')
    await expect.poll(() => enqueued.find((file) => file.name === backbone)?.group?.id).toBe(group)
    backend.library!.cancel('studio:trellis2')
    expect(cancelledDownloads).toEqual(['paused'])
  })

  it('does not offer an unchecked template download for a file already in a reconstruction group', async () => {
    setup(false)
    const template = fixture('editor-txt2img') as { nodes: { properties: { models: object[] } }[] }
    const name = 'trellis_2_int8_convrot.safetensors'
    template.nodes[0]!.properties.models = [{ name, directory: 'diffusion_models', url: `https://example.invalid/${name}` }]
    fake.templates = { 'index.zh.json': [{ type: 'image', templates: [{ name: 'other' }] }], 'other.json': template }
    const backend = await backendOn(undefined, [], ownComfy().managed)
    const file = `file:diffusion_models/${name}`
    const offered = () => backend.library!.state().items.some((item) => item.id === file)
    expect(offered()).toBe(false)
    backend.library!.download(file)
    expect(enqueued).toEqual([])
    fake.stats['devices'] = [{ type: 'cpu' }]
    await backend.refresh()
    expect(offered()).toBe(true)
  })

  it('keeps known 3D backbones and their renamed copies out of the image checkpoint picker', async () => {
    const sha256 = '4621eac3b715484f79303c7152af641fe0b2b14f4d0e3d394fd6922d00f955ec'
    library = [
      {
        id: `sha256:${sha256}`,
        sha256,
        path: '/library/diffusion_models/local.safetensors',
        copies: ['/alternative/second.safetensors'],
        kind: 'model',
        format: 'safetensors',
        size: 5_584_555_824,
        modified: 0,
        downloaded: true,
        source: {},
        card: { name: 'Pixal3D' },
      },
    ]
    const checkpoints = [
      'sd.safetensors',
      'x/trellis_2_int8_convrot.safetensors',
      'pixal3d_int8_convrot.safetensors',
      'local.safetensors',
      'x\\second.safetensors',
    ]
    fake.nodes['CheckpointLoaderSimple'] = { input: { required: { ckpt_name: [checkpoints] } } }
    const backend = await backendOn(undefined, [], ownComfy().managed)
    expect(
      backend
        .catalog()
        .models.filter((m) => m.fileName)
        .map((m) => m.id),
    ).toEqual(['sd.safetensors'])
  })

  it('publishes the withdrawal when a saved default port becomes a discovered port at the same URL', async () => {
    setup()
    const address = 'http://127.0.0.1:8188'
    let saved: string | undefined = address
    const actual = globalThis.fetch
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => actual(url.replace(address, fake.url), init))
    try {
      const backend = await backendOn(() => saved)
      const offered = () => backend.catalog().models.some((m) => m.id === 'studio:trellis2')
      const published: boolean[] = []
      backend.onCatalog(() => published.push(offered()))
      expect(offered()).toBe(true)
      saved = undefined
      expect(offered()).toBe(false)
      await backend.refresh()
      expect(published).toEqual([false])
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('rechecks the selected engine, native nodes and actual input before sending any studio data', async () => {
    setup()
    const input = await request()
    const proxy = await backendOn(`${fake.url}/api`)
    expect(proxy.catalog().models.some((m) => m.creative?.studio?.kind === 'model3d')).toBe(false)
    let saved = fake.url
    const backend = await backendOn(() => saved)
    const { context } = job()
    expect(await backend.check(input, { url: 'https://example.invalid' })).toMatchObject({ ok: false })
    await expect(backend.generate(input, { ...context, credentials: {} })).rejects.toThrow('只在本机')
    const plan = { ...input, planning: true as const, media: ['not-made.png'] }
    expect(await backend.check(plan)).toEqual({ ok: true })
    await expect(backend.generate(plan, context)).rejects.toThrow('参考图片')
    await expect(backend.generate({ ...input, media: [await inputPicture(1, 1, mp4())] }, context)).rejects.toThrow('参考图片')
    fake.nodes['Save3DAdvanced'] = { python_module: 'custom_nodes.save' }
    await expect(backend.generate(input, context)).rejects.toThrow('Save3DAdvanced')
    setup()
    fake.before = ({ path }) => {
      if (path === '/system_stats') saved = 'https://example.invalid'
    }
    await expect(backend.generate(input, context)).rejects.toThrow('只在本机')
    expect(backend.catalog().models.some((m) => m.creative?.studio?.kind === 'model3d')).toBe(false)
    expect(fake.received.some((r) => r.method === 'POST')).toBe(false)
  })

  it.each([
    ['studio:pixal3d', 6, '系统内存不足'],
    ['studio:trellis2', 4, '系统内存不足'],
    ['studio:trellis2', 4, '显存不足'],
  ] as const)(
    'rechecks headroom for %s before sharing the still and recovers without a refresh (%i GiB, %s)',
    async (id, minimum, reason) => {
      setup()
      const backend = await backendOn(fake.url)
      const input = await request(id)
      const ram = minimum * 2 ** 30
      const vram = 4 * 2 ** 30
      const system = { ram_total: 16e9, ram_free: reason === '显存不足' ? ram : ram - 1 }
      const device = { type: 'cuda', vram_total: 12e9, vram_free: reason === '显存不足' ? 0 : vram, torch_vram_free: vram }
      fake.stats = { system, devices: [device] }
      await expect(backend.generate(input, job().context)).rejects.toThrow(reason)
      expect(fake.received.some((r) => r.method === 'POST')).toBe(false)
      await backend.refresh()
      expect(await backend.check(input, job().context.credentials)).toEqual({ ok: true })
      system.ram_free = ram
      device.vram_free = vram
      fake.files[render.filename] = png(768, 768)
      fake.files[model.filename] = triangle()
      fake.play = playsOut(fake, outputs, success)
      const made = await backend.generate(input, job().context)
      expect(await readFile(made.mesh!)).toEqual(triangle())
      expect(fake.queued).toHaveLength(1)
    },
  )

  it('withdraws a cancelled reconstruction from the local queue without interrupting another job', async () => {
    setup()
    const waiting = Promise.withResolvers<string>()
    fake.play = ({ prompt }) => {
      fake.queue = { queue_running: [[0, 'another']], queue_pending: [[1, prompt]] }
      waiting.resolve(prompt)
    }
    const backend = await backendOn(fake.url)
    const controller = new AbortController()
    const run = backend.generate(await request(), job(controller.signal).context)
    const prompt = await waiting.promise
    controller.abort(new Error('cancelled'))
    await expect(run).rejects.toThrow('cancelled')
    await vi.waitFor(() =>
      expect(fake.received.find((r) => r.path === '/queue' && r.method === 'POST')?.json).toEqual({ delete: [prompt] }),
    )
    expect(fake.received.some((r) => r.path === '/interrupt')).toBe(false)
  })

  it('does not fetch incomplete, ambiguous, misplaced or unrelated history outputs', async () => {
    setup()
    const backend = await backendOn(fake.url)
    const input = await request()
    for (const wrong of [
      { ...outputs, '322': { '3d': [model, model] } },
      { ...outputs, '324': { images: [render, render] } },
      { ...outputs, '322': { '3d': [{ ...model, filename: '../mesh_00001.glb' }] } },
      { ...outputs, '324': { images: [{ ...render, type: 'input' }] } },
      { '321': outputs['322'], '324': outputs['324'] },
      { '322': outputs['322'], '325': outputs['324'] },
    ]) {
      fake.play = playsOut(fake, wrong, success)
      await expect(backend.generate(input, job().context)).rejects.toThrow('三维模型和渲染预览')
    }
    const incomplete = { ...success, completed: false }
    fake.play = playsOut(fake, outputs, incomplete)
    await expect(backend.generate(input, job().context)).rejects.toThrow('三维模型和渲染预览')
    expect(fake.received.some((r) => r.path === '/view')).toBe(false)
  })
})

describe('the templates ComfyUI serves', () => {
  const TXT2IMG = fixture('editor-txt2img') as { nodes: unknown[] }
  const MODEL = 'template:image_sdxl'
  const FILE = 'file:checkpoints/sd_xl_base_1.0.safetensors'
  const LACKS = '缺少模型文件：sd_xl_base_1.0.safetensors（在「引擎与平台」中下载）'

  /** A ComfyUI serving the txt2img template, one of a paid service and an audio one; `checkpoints` it lists. */
  function serving(checkpoints: string[]) {
    const info = fixture('object_info') as Record<string, { input: { required: Record<string, unknown> } }>
    info['CheckpointLoaderSimple']!.input.required['ckpt_name'] = [checkpoints, {}]
    fake.nodes = { ...fake.nodes, ...info }
    fake.templates = {
      'index.zh.json': [
        {
          type: 'image',
          templates: [
            { name: 'image_sdxl', title: 'SDXL 文生图' },
            { name: 'api_flux_pro', title: 'FLUX Pro', openSource: false },
          ],
        },
        { type: 'audio', templates: [{ name: 'audio_ace_step', title: 'ACE-Step 音乐' }] },
      ],
      'image_sdxl.json': TXT2IMG,
      'audio_ace_step.json': TXT2IMG,
    }
  }

  const fileItems = (backend: ComfyBackend) => backend.library!.state().items.filter((i) => i.id.startsWith('file:'))

  it('offers its picture and video templates as models by their titles, but not those of paid services', async () => {
    serving(['SDXL/sd_xl_base_1.0.safetensors'])
    const backend = await backendOn(fake.url)
    const templates = backend.catalog().models.filter((m) => m.id.startsWith('template:'))
    expect(templates).toEqual([
      {
        id: MODEL,
        name: 'SDXL 文生图',
        note: 'ComfyUI 模板',
        tiers: [],
        capabilities: ['text-to-image'],
        ...SDXL_RUN,
        opensInEngine: true,
      },
    ])
  })

  it('lists what a template lacks on its model, each node pack and each model file', async () => {
    serving(['v1-5-pruned-emaonly.safetensors'])
    const video = { id: 99, type: 'VHS_VideoCombine', mode: 0, properties: { cnr_id: 'comfyui-videohelpersuite', ver: '1.7.4' } }
    fake.templates = { ...fake.templates, 'image_sdxl.json': { ...TXT2IMG, nodes: [...TXT2IMG.nodes, video] } }
    const backend = await backendOn(fake.url)
    expect(backend.catalog().models.find((m) => m.id === MODEL)?.lacking).toEqual([
      '节点包 comfyui-videohelpersuite',
      '模型文件 sd_xl_base_1.0.safetensors',
    ])
  })

  it('offers a template with a subgraph, and runs the nodes inside it', async () => {
    const info = fixture('editor/object_info') as Record<string, { input: { required: Record<string, unknown[]> } }>
    // The server has the model files the template names.
    for (const [type, input, file] of [
      ['UNETLoader', 'unet_name', 'z_image_turbo_bf16.safetensors'],
      ['CLIPLoader', 'clip_name', 'qwen_3_4b.safetensors'],
      ['VAELoader', 'vae_name', 'ae.safetensors'],
    ])
      info[type!]!.input.required[input!] = [[file]]
    fake.nodes = { ...fake.nodes, ...info }
    fake.templates = {
      'index.zh.json': [{ type: 'image', templates: [{ name: 'image_z_image_turbo', title: 'Z-Image-Turbo 文生图' }] }],
      'image_z_image_turbo.json': fixture('editor/image_z_image_turbo'),
    }
    fake.play = playsOut(fake, OUTPUT)
    const backend = await backendOn(fake.url)
    expect(backend.catalog().models.find((m) => m.id === 'template:image_z_image_turbo')).toMatchObject({
      name: 'Z-Image-Turbo 文生图',
      capabilities: ['text-to-image'],
    })
    await backend.generate(await requestFor({ model: 'template:image_z_image_turbo', width: 832 }), job().context)
    expect(fake.queued[0]!.graph['57:13']!.inputs).toEqual({ width: 832, height: 1024, batch_size: 1 })
  })

  it('runs a template whose nodes and files ComfyUI has, filled in from the request, with the file as ComfyUI names it', async () => {
    serving(['SDXL/sd_xl_base_1.0.safetensors'])
    fake.play = playsOut(fake, OUTPUT)
    const backend = await backendOn(fake.url)
    await backend.generate(await requestFor({ model: MODEL, steps: 12, width: 832 }), job().context)
    const graph = fake.queued[0]!.graph
    expect(graph['4']!.inputs).toEqual({ ckpt_name: 'SDXL/sd_xl_base_1.0.safetensors' })
    expect(graph['3']!.inputs).toMatchObject({ seed: 7, steps: 12, cfg: 3, sampler_name: 'dpmpp_2m', model: ['4', 0] })
    expect(graph['5']!.inputs).toEqual({ width: 832, height: 1024, batch_size: 1 })
    expect(graph['6']!.inputs['text']).toBe('a lighthouse at dusk')
  })

  it('offers a model file a template lacks for download into the library with its SHA-256, and runs nothing until it is there', async () => {
    serving(['v1-5-pruned-emaonly.safetensors'])
    const backend = await backendOn(undefined, [], ownComfy().managed)
    expect(backend.catalog().models.find((m) => m.id === MODEL)).toMatchObject({ note: LACKS })
    expect(fileItems(backend)).toEqual([
      { id: FILE, kind: 'model', name: 'sd_xl_base_1.0.safetensors', note: '模板「SDXL 文生图」需要', state: 'available' },
    ])
    await expect(backend.generate(await requestFor({ model: MODEL }), { ...job().context, credentials: {} })).rejects.toThrow(LACKS)
    expect(fake.queued).toEqual([])
    backend.library!.download(FILE)
    await vi.waitFor(() => expect(enqueued).toHaveLength(1))
    expect(enqueued[0]).toEqual({
      urls: ['https://huggingface.co/stabilityai/stable-diffusion-xl-base-1.0/resolve/main/sd_xl_base_1.0.safetensors?download=true'],
      name: 'sd_xl_base_1.0.safetensors',
      sha256: '31e35c80fc4829d14f90153f4c74cd59c90b779f6afe05a74cd6120b893f7e5b',
      into: 'models',
      file: 'checkpoints/sd_xl_base_1.0.safetensors',
      model: { kind: 'model' },
    })
    library = [
      {
        id: 'sha256:31e35c80fc4829d14f90153f4c74cd59c90b779f6afe05a74cd6120b893f7e5b',
        path: '/library/checkpoints/sd_xl_base_1.0.safetensors',
        copies: [],
        kind: 'model',
        format: 'safetensors',
        size: 1,
        modified: 0,
        downloaded: true,
        source: {},
        card: { name: 'sd_xl_base_1.0' },
      },
    ]
    await backend.refresh()
    expect(fileItems(backend)).toEqual([])
    expect(backend.catalog().models.find((m) => m.id === MODEL)).toMatchObject({ note: 'ComfyUI 模板' })
  })

  it('finds a file a template lacked once ComfyUI lists it, as one downloaded into its own models folder', async () => {
    serving([])
    const backend = await backendOn(undefined, [], ownComfy().managed)
    expect(fileItems(backend)).toHaveLength(1)
    serving(['sd_xl_base_1.0.safetensors'])
    await backend.refresh()
    expect(fileItems(backend)).toEqual([])
  })

  it('offers the other templates when one cannot be read, and says why it left that one out', async () => {
    serving(['SDXL/sd_xl_base_1.0.safetensors'])
    const index = fake.templates['index.zh.json'] as { templates: { name: string; title: string }[] }[]
    index[0]!.templates.push({ name: 'image_broken', title: '读不出的模板' })
    fake.templates['image_broken.json'] = 500
    const backend = await backendOn(fake.url)
    expect(
      backend
        .catalog()
        .models.filter((m) => m.id.startsWith('template:'))
        .map((m) => m.id),
    ).toEqual([MODEL])
    expect(logs.find((l) => l.includes('image_broken'))).toMatch(
      /^left out 1 ComfyUI templates \(image_broken\): 读取失败：ComfyUI 出错，没有完成请求/,
    )
  })

  it('finds a file a template lacked as soon as its download is done, without waiting for the next refresh', async () => {
    serving([])
    const target = '/library/checkpoints/sd_xl_base_1.0.safetensors'
    const backend = await backendOn(undefined, [], ownComfy().managed)
    expect(fileItems(backend)).toHaveLength(1)
    serving(['sd_xl_base_1.0.safetensors'])
    progressed({ id: 'd', name: 'x', owner: 'picreation.comfyui', file: target, state: 'done', priority: 0, bytes: 100, size: 100 })
    await vi.waitFor(() => expect(fileItems(backend)).toEqual([]))
    expect(backend.catalog().models.find((m) => m.id === MODEL)).toMatchObject({ note: 'ComfyUI 模板' })
  })

  it('shows the download of a file a template lacks as it goes', async () => {
    serving([])
    downloads = [
      { id: 'd', name: 'sd_xl_base_1.0.safetensors', owner: 'picreation.comfyui', file: '/library/checkpoints/sd_xl_base_1.0.safetensors' },
    ].map((d) => ({ ...d, state: 'running', priority: 0, bytes: 25, size: 100, bytesPerSecond: 5 }))
    const backend = await backendOn(undefined, [], ownComfy().managed)
    expect(fileItems(backend)).toMatchObject([{ id: FILE, state: 'downloading', progress: { fraction: 0.25, bytesPerSecond: 5 } }])
  })

  it.each<[string, string[]]>([
    ['nobody has it', []],
    ['only the library has it, whose folders that ComfyUI is not given', ['/library/checkpoints/sd_xl_base_1.0.safetensors']],
  ])('says to put a file a template lacks into the user’s own ComfyUI when %s', async (_, held) => {
    serving([])
    library = held.map((path) => ({
      id: `path:${path}`,
      path,
      copies: [],
      kind: 'model',
      format: 'safetensors',
      size: 1,
      modified: 0,
      downloaded: true,
      source: {},
      card: { name: 'sd_xl_base_1.0' },
    }))
    const backend = await backendOn(fake.url)
    expect(backend.catalog().models.find((m) => m.id === MODEL)).toMatchObject({
      note: `缺少模型文件：sd_xl_base_1.0.safetensors — 请放入 ${fake.url} 上的 ComfyUI 的模型文件夹`,
    })
  })
})
