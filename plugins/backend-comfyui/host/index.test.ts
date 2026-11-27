import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { localGpu } from '@picreation/kernel/testing'
import type { JobContext, JobState, Progress } from '@picreation/plugin-api'
import { inputPicture, png, requestFor } from '@picreation/provider-kit/testing'
import { fakeComfy, playsOut, type FakeComfy } from '../test/fakeComfy.ts'
import { ComfyBackend, type Runner } from './index.ts'
import type { Graph } from './workflows.ts'

let fake: FakeComfy
let logs: string[]
let gpu = localGpu()
beforeEach(async () => {
  fake = await fakeComfy()
  gpu = localGpu()
  fake.nodes = {
    CheckpointLoaderSimple: { input: { required: { ckpt_name: [['sd_xl_base_1.0.safetensors', 'SD15/dreamshaper_8.safetensors'], {}] } } },
    KSampler: { input: { required: { sampler_name: [['euler', 'dpmpp_2m']], scheduler: ['COMBO', { options: ['normal', 'karras'] }] } } },
    LoraLoader: { input: { required: { lora_name: [['detail.safetensors']] } } },
    VAELoader: { input: { required: { vae_name: [['sdxl_vae.safetensors']] } } },
  }
  fake.files = { 'ComfyUI_temp_00001_.png': png(96, 64) }
  logs = []
})
afterEach(() => fake.close())

const OUTPUT = { '9': { images: [{ filename: 'ComfyUI_temp_00001_.png', subfolder: '', type: 'temp' }] } }

const backendOn = async (url: string | undefined, workflows: string[] = [], managed?: Runner, freeWaitMs?: number) => {
  const backend = new ComfyBackend(
    {
      credentials: { get: (key) => (key === 'url' ? url : undefined), onChange: () => () => {} },
      settings: { get: (key) => (key === 'workflows' ? workflows : undefined), onChange: () => () => {} },
      gpu,
      log: (message) => logs.push(message),
    },
    managed,
    { freePollMs: 1, ...(freeWaitMs === undefined ? {} : { freeWaitMs }) },
  )
  await backend.refresh()
  return backend
}

/** The plugin's own ComfyUI as the backend sees it, running at the fake's address, and what each `url` call asked. */
const ownComfy = () => {
  const asked: boolean[] = []
  const managed: Runner = {
    state: () => ({ items: [{ id: 'comfyui', kind: 'engine', name: 'ComfyUI', state: 'installed' }] }),
    url: async (run) => {
      asked.push(run)
      return fake.url
    },
    file: (folder, name) => (folder === 'checkpoints' && name.startsWith('SD15/') ? `/library/${name}` : undefined),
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
    await writeFile(join(folder, 'editor.json'), JSON.stringify({ nodes: [], links: [] }))
    await writeFile(join(folder, 'broken.json'), '{"3": {')
    const backend = await backendOn(fake.url, [folder])
    expect(backend.catalog()).toMatchObject({
      ready: true,
      models: [
        { id: 'sd_xl_base_1.0.safetensors', name: 'sd_xl_base_1.0' },
        { id: 'SD15/dreamshaper_8.safetensors', name: 'SD15/dreamshaper_8' },
        { id: `workflow:${join(folder, 'Flux portrait.json')}`, name: 'Flux portrait', capabilities: ['text-to-image'] },
      ],
      samplers: ['euler', 'dpmpp_2m'],
      schedulers: ['normal', 'karras'],
      loras: [{ id: 'detail.safetensors', name: 'detail' }],
      vaes: [{ id: 'sdxl_vae.safetensors' }],
    })
    expect(logs).toEqual([
      expect.stringMatching(/broken\.json: .*JSON/),
      expect.stringContaining('editor.json: editor.json 不是 API 格式的 ComfyUI 工作流'),
    ])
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
    expect(backend.catalog()).toMatchObject({ ready: true, note: `使用 ${fake.url} 上的 ComfyUI 生成图片。` })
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
    const state = { prompt: 'p-9', client: 'c-9', server: 'http://127.0.0.1:9', managed, seed: 4 }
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
    ['an imported workflow', (folder: string) => `workflow:${join(folder, 'flux.json')}`],
  ])('describes a request on %s as the workflow it would queue', async (_, model) => {
    const folder = await mkdtemp(join(tmpdir(), 'picreation-workflows-'))
    await writeFile(join(folder, 'flux.json'), JSON.stringify(WORKFLOW))
    fake.play = playsOut(fake, OUTPUT)
    const backend = await backendOn(fake.url, [folder])
    const request = await requestFor({ model: model(folder), seed: 7, loras: [{ id: 'detail.safetensors', strength: 0.7 }] })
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

  it('fills an imported workflow from the request and keeps what it saved, not its previews', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'picreation-workflows-'))
    await writeFile(join(folder, 'flux.json'), JSON.stringify(WORKFLOW))
    fake.files['saved.png'] = png(40, 30)
    fake.play = playsOut(fake, { ...OUTPUT, '9': { images: [{ filename: 'saved.png', subfolder: '', type: 'output' }] } })
    const backend = await backendOn(fake.url, [folder])
    const made = await backend.generate(
      await requestFor({ model: `workflow:${join(folder, 'flux.json')}`, negative: 'text', seed: 5, width: 832, height: 1216 }),
      job().context,
    )
    const graph = fake.queued[0]!.graph
    expect(graph['3']?.inputs).toMatchObject({ seed: 5, steps: 30, cfg: 3, sampler_name: 'uni_pc', scheduler: 'simple', denoise: 1 })
    expect(graph['4']?.inputs).toEqual({ ckpt_name: 'mine.safetensors' })
    expect(graph['5']?.inputs).toEqual({ width: 832, height: 1216, batch_size: 1 })
    expect([graph['6']?.inputs['text'], graph['7']?.inputs['text']]).toEqual(['a lighthouse at dusk', 'text'])
    expect(made.outputs).toMatchObject([{ width: 40, height: 30 }])
  })

  it('reports why ComfyUI failed a workflow', async () => {
    fake.play = playsOut(
      fake,
      {},
      {
        status_str: 'error',
        messages: [['execution_error', { node_type: 'CheckpointLoaderSimple', exception_message: 'out of memory\n' }]],
      },
    )
    const backend = await backendOn(fake.url)
    await expect(backend.generate(await requestFor({ model: 'sd_xl_base_1.0.safetensors' }), job().context)).rejects.toThrow(
      'ComfyUI 运行失败（CheckpointLoaderSimple）：out of memory',
    )
  })

  it('takes a cancelled run off the queue and interrupts it, and no one else’s', async () => {
    const cancel = new AbortController()
    fake.play = ({ prompt, client }) => fake.send(client, { type: 'execution_start', data: { prompt_id: prompt } })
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
    ['fails', 'error', 'ComfyUI 运行失败'],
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
