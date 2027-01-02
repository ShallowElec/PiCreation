import { readFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Backend, JobContext, ModelEntry, PluginContext, Progress } from '@picreation/plugin-api'
import { inputPicture, png, requestFor } from '@picreation/provider-kit/testing'
import { activate, WebUiBackend } from './index.ts'

interface Received {
  path: string
  headers: IncomingMessage['headers']
  json?: Record<string, unknown>
  socket: IncomingMessage['socket']
}
type Handler = (received: Received) => unknown

let server: Server | undefined
afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  server?.closeAllConnections()
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
})

const MODELS = [
  {
    title: 'sd_xl_base_1.0.safetensors [31e35c80fc]',
    model_name: 'sd_xl_base_1.0',
    filename: '/webui/models/Stable-diffusion/sd_xl_base_1.0.safetensors',
  },
  {
    title: 'SD15/dreamshaper_8.safetensors [879db523c3]',
    model_name: 'SD15_dreamshaper_8',
    filename: '/webui/models/Stable-diffusion/SD15/dreamshaper_8.safetensors',
  },
  { title: 'a/twin.safetensors', model_name: 'a_twin', filename: '/webui/models/Stable-diffusion/a/twin.safetensors' },
  { title: 'b/twin.safetensors', model_name: 'b_twin', filename: '/webui/models/Stable-diffusion/b/twin.safetensors' },
]
const SAMPLERS = [
  { name: 'DPM++ 2M', aliases: ['k_dpmpp_2m'] },
  { name: 'Euler a', aliases: ['k_euler_a', 'k_euler_ancestral'] },
]
const SCHEDULERS = [
  { name: 'automatic', label: 'Automatic' },
  { name: 'karras', label: 'Karras' },
]
const VAES = [{ model_name: 'clearvae.safetensors', filename: '/webui/models/VAE/clearvae.safetensors' }]
// Two files kohya-ss trained under one name, which A1111 lists as the alias of both (`ss_output_name`).
const LORAS = ['cinematic', 'cinematic-000008'].map((name) => ({
  name,
  alias: 'cinematic style',
  path: `/webui/models/Lora/${name}.safetensors`,
  metadata: {},
}))
const CONTROL = 'control_v11f1p_sd15_depth [cfd03158]'
/** What `/controlnet/control_types` answers, with `noop` first in each list as the extension (`none`) and Forge (`None`) do. */
const controlTypes = (noop: string) => ({
  control_types: {
    All: { model_list: ['None', CONTROL, 'ip-adapter_sd15 [6a3f6166]'], module_list: [noop, 'canny', 'depth_midas'] },
    Canny: { model_list: ['None'], module_list: [noop, 'canny'] },
    Depth: { model_list: ['None', CONTROL], module_list: [noop, 'depth_midas'] },
    'IP-Adapter': { model_list: ['None', 'ip-adapter_sd15 [6a3f6166]'], module_list: [noop, 'ip-adapter-auto'] },
  },
})
const LISTS: Record<string, Handler> = {
  'GET /sdapi/v1/sd-models': () => MODELS,
  'GET /sdapi/v1/samplers': () => SAMPLERS,
  'GET /sdapi/v1/schedulers': () => SCHEDULERS,
}
const PICTURE = png(96, 64)

/** An error answer of `status`, as `handle_exception` of A1111's and Forge's modules/api/api.py writes one. */
class Failed {
  readonly status: number
  readonly body: unknown
  constructor(status: number, body: unknown) {
    this.status = status
    this.body = body
  }
}

/** A fake WebUI answering by `METHOD path`; a handler that returns a promise answers once it settles. */
async function webui(routes: Record<string, Handler>): Promise<{ url: string; received: Received[] }> {
  const received: Received[] = []
  server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      const r: Received = { path: req.url ?? '/', headers: req.headers, socket: req.socket, ...(body ? { json: JSON.parse(body) } : {}) }
      received.push(r)
      const route = routes[`${req.method} ${r.path.split('?')[0]}`]
      if (!route) return void res.writeHead(404).end('{"detail":"Not Found"}')
      void Promise.resolve(route(r)).then((answer) => {
        if (typeof answer === 'number') return void res.writeHead(answer).end('{"detail":"no"}')
        if (answer instanceof Failed) return void res.writeHead(answer.status).end(JSON.stringify(answer.body))
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answer))
      })
    })
  })
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
  return { url: `http://127.0.0.1:${(server!.address() as AddressInfo).port}`, received }
}

const credentials = (values: Record<string, string>) => ({ get: (key: string) => values[key], onChange: () => () => {} })

const job = (values: Record<string, string>, signal = new AbortController().signal) => {
  const progress: Progress[] = []
  const context: JobContext = { signal, credentials: values, progress: (p) => void progress.push(p), submitted: () => {} }
  return { context, progress }
}

/** Answers txt2img with a picture once the run has looked at its progress once. */
function generating(endpoint: 'txt2img' | 'img2img'): Record<string, Handler> {
  let looked: () => void = () => {}
  const lookedOnce = new Promise<void>((resolve) => (looked = resolve))
  return {
    ...LISTS,
    'GET /sdapi/v1/progress': () => {
      looked()
      return { progress: 0.5, eta_relative: 3, current_image: Buffer.from('preview').toString('base64') }
    },
    [`POST /sdapi/v1/${endpoint}`]: async () => {
      await lookedOnce
      return { images: [Buffer.from(PICTURE).toString('base64')], info: JSON.stringify({ seed: 1234 }) }
    },
  }
}

describe('the AUTOMATIC1111 / Forge backend', () => {
  it('lists the WebUI’s models by file name, and samplers and schedulers, signed in as the credentials say', async () => {
    const { url, received } = await webui(LISTS)
    const backend = new WebUiBackend(credentials({ url: `${url}/`, auth: 'me:secret' }))
    await backend.refresh()
    expect(backend.catalog()).toMatchObject({
      ready: true,
      local: true,
      models: [
        { id: 'sd_xl_base_1.0', name: 'sd_xl_base_1.0' },
        { id: 'dreamshaper_8', name: 'dreamshaper_8' },
        { id: 'a_twin', name: 'a_twin' },
        { id: 'b_twin', name: 'b_twin' },
      ],
      samplers: ['DPM++ 2M', 'Euler a'],
      schedulers: ['automatic', 'karras'],
    })
    expect(received[0]?.headers.authorization).toBe(`Basic ${Buffer.from('me:secret').toString('base64')}`)
  })

  it('identifies renamed checkpoints for the library by full SHA-256, never by a short hash', async () => {
    const sha256 = 'ab'.repeat(32)
    const { url } = await webui({
      ...LISTS,
      'GET /sdapi/v1/sd-models': () => [
        { ...MODELS[0], sha256: sha256.toUpperCase() },
        { ...MODELS[1], sha256: sha256.slice(0, 10) },
      ],
    })
    const backend = new WebUiBackend(credentials({ url }))
    await backend.refresh()
    const [known, short] = backend.catalog().models
    expect(known).toMatchObject({ id: 'sd_xl_base_1.0', fileName: 'sd_xl_base_1.0.safetensors', sha256 })
    expect(short?.fileName).toBe('dreamshaper_8.safetensors')
    expect(short?.sha256).toBeUndefined()
  })

  it.each([
    ['refuses the login', { 'GET /sdapi/v1/sd-models': () => 401 }, '拒绝登录'],
    ['was started without --api', {}, '没有 WebUI 的 API'],
    ['has no models', { ...LISTS, 'GET /sdapi/v1/sd-models': () => [] }, 'WebUI 里没有模型'],
  ])('is not ready, and says why, when the WebUI %s', async (_, routes: Record<string, Handler>, problem) => {
    const { url } = await webui(routes)
    const backend = new WebUiBackend(credentials({ url }))
    await backend.refresh()
    expect(backend.catalog()).toMatchObject({ ready: false, problem: expect.stringContaining(problem) as unknown })
  })

  it('says it cannot reach a WebUI that is not running', async () => {
    const { url } = await webui(LISTS)
    await new Promise<void>((resolve) => server!.close(() => resolve()))
    server = undefined
    const backend = new WebUiBackend(credentials({ url }))
    await backend.refresh()
    expect(backend.catalog().problem).toBe(`无法连接到 ${url} 上的 WebUI：请确认它已用 --api 参数启动`)
  })

  it('has asked the WebUI by the time it has taken up saved credentials, so the save is answered with what it said', async () => {
    vi.useFakeTimers({ toFake: ['setInterval'] })
    const { url } = await webui(LISTS)
    let changed: () => void | Promise<void> = () => {}
    let registered: Backend | undefined
    activate({
      credentials: {
        get: (key: string) => (key === 'url' ? url : undefined),
        onChange: (listener: typeof changed) => ((changed = listener), () => {}),
      },
      backends: { register: (backend: Backend) => void (registered = backend) },
      log: () => {},
    } as unknown as PluginContext)
    await changed()
    expect(registered?.catalog().ready).toBe(true)
  })

  it('settles a refresh a newer one replaced once that one has applied, so whoever waits on it finds the address saved last', async () => {
    const lists = (model: (typeof MODELS)[number]): Record<string, unknown> => ({
      '/sdapi/v1/sd-models': [model],
      '/sdapi/v1/samplers': SAMPLERS,
      '/sdapi/v1/schedulers': SCHEDULERS,
    })
    const answers: Record<string, Record<string, unknown>> = {
      [`Basic ${btoa('old:1')}`]: lists(MODELS[0]!),
      [`Basic ${btoa('new:2')}`]: lists(MODELS[1]!),
    }
    // The WebUI answers the first refresh at once, and the second only once let through.
    const held: (() => void)[] = []
    vi.stubGlobal('fetch', (url: string, init: { headers: Record<string, string> }) => {
      const auth = init.headers['authorization']!
      const answer = answers[auth]![new URL(url).pathname]
      const response =
        answer === undefined
          ? { ok: false, status: 404, text: async () => '{"detail":"Not Found"}' }
          : { ok: true, status: 200, json: async () => answer }
      if (auth === `Basic ${btoa('old:1')}`) return Promise.resolve(response)
      return new Promise((resolve) => held.push(() => resolve(response)))
    })
    const values: Record<string, string> = { url: 'http://webui.test', auth: 'old:1' }
    const backend = new WebUiBackend(credentials(values))
    const first = backend.refresh()
    values.auth = 'new:2'
    const second = backend.refresh()
    let shown: string[] | undefined
    void first.then(() => (shown = backend.catalog().models.map((m) => m.id)))
    // By the next turn the first has read all it asked for.
    await new Promise(setImmediate)
    for (const release of held) release()
    await Promise.all([first, second])
    expect(shown).toEqual(['dreamshaper_8'])
  })

  it('makes a picture on the chosen checkpoint with the sampler the app names, and passes on progress and the preview', async () => {
    const { url, received } = await webui(generating('txt2img'))
    const backend = new WebUiBackend(credentials({ url }), { pollMs: 0 })
    await backend.refresh()
    const request = await requestFor({ model: 'dreamshaper_8', sampler: 'dpmpp_2m', scheduler: 'karras', seed: null })
    const preview = join(request.dir, 'preview.png')
    const { context, progress } = job({ url })
    const made = await backend.generate({ ...request, preview }, context)
    expect(received.find((r) => r.path === '/sdapi/v1/txt2img')?.json).toMatchObject({
      prompt: 'a lighthouse at dusk',
      seed: -1,
      sampler_name: 'DPM++ 2M',
      scheduler: 'karras',
      override_settings: { sd_model_checkpoint: 'SD15/dreamshaper_8.safetensors [879db523c3]' },
      override_settings_restore_afterwards: false,
    })
    expect(made).toMatchObject({ outputs: [{ kind: 'image', mime: 'image/png', width: 96, height: 64 }], seed: 1234 })
    expect(await readFile(made.outputs[0]!.file)).toEqual(Buffer.from(PICTURE))
    expect(progress).toContainEqual({ fraction: 0.5, etaSeconds: 3, preview: true })
    expect((await readFile(preview)).toString()).toBe('preview')
  })

  it('redraws a picture inside its mask with img2img', async () => {
    const { url, received } = await webui(generating('img2img'))
    const backend = new WebUiBackend(credentials({ url }), { pollMs: 0 })
    await backend.refresh()
    const [init, mask] = [await inputPicture(64, 64), await inputPicture(64, 64, png(64, 64))]
    const request = await requestFor({ model: 'sd_xl_base_1.0', init: { path: init, strength: 0.6 }, mask })
    await backend.generate(request, job({ url }).context)
    expect(received.find((r) => r.path === '/sdapi/v1/img2img')?.json).toMatchObject({
      init_images: [(await readFile(init)).toString('base64')],
      denoising_strength: 0.6,
      mask: (await readFile(mask)).toString('base64'),
      inpainting_fill: 1,
    })
  })

  it('lists the VAEs and LoRAs, and asks for a LoRA by its file’s name, not the one it shares with another', async () => {
    const { url, received } = await webui({
      ...generating('txt2img'),
      'GET /sdapi/v1/sd-vae': () => VAES,
      'GET /sdapi/v1/loras': () => LORAS,
    })
    const backend = new WebUiBackend(credentials({ url }), { pollMs: 0 })
    await backend.refresh()
    expect(backend.catalog()).toMatchObject({
      vaes: [{ id: 'clearvae.safetensors', name: 'clearvae' }],
      loras: [
        { id: 'cinematic', name: 'cinematic' },
        { id: 'cinematic-000008', name: 'cinematic-000008' },
      ],
    })
    const request = await requestFor({ model: 'sd_xl_base_1.0', loras: [{ id: 'cinematic-000008', strength: 0.65 }] })
    await backend.generate(request, job({ url }).context)
    expect(received.find((r) => r.path === '/sdapi/v1/txt2img')?.json).toMatchObject({
      prompt: 'a lighthouse at dusk <lora:cinematic-000008:0.65>',
    })
  })

  it('does not draw a later picture with the VAE an earlier one named', async () => {
    // The WebUI's own settings, which a request's override as `process_images` of modules/processing.py does.
    const options: Record<string, string> = { sd_vae: 'Automatic', sd_model_checkpoint: MODELS[1]!.title }
    const drawnWith: string[] = []
    const { url } = await webui({
      ...LISTS,
      'GET /sdapi/v1/sd-vae': () => VAES,
      'POST /sdapi/v1/txt2img': ({ json }) => {
        const { override_settings: override, override_settings_restore_afterwards: restore } = json as {
          override_settings: Record<string, string>
          override_settings_restore_afterwards: boolean
        }
        const stored = { ...options }
        Object.assign(options, override)
        drawnWith.push(options['sd_vae']!)
        if (restore) for (const key of Object.keys(override)) options[key] = stored[key]!
        return { images: [Buffer.from(PICTURE).toString('base64')], info: '{}' }
      },
    })
    const backend = new WebUiBackend(credentials({ url }), { pollMs: 0 })
    await backend.refresh()
    await backend.generate(await requestFor({ model: 'dreamshaper_8', vae: 'clearvae.safetensors' }), job({ url }).context)
    await backend.generate(await requestFor({ model: 'sd_xl_base_1.0' }), job({ url }).context)
    expect(drawnWith).toEqual(['clearvae.safetensors', 'Automatic'])
  })

  it('keeps an older WebUI usable without optional VAE or LoRA routes, and refuses a saved choice it cannot verify', async () => {
    const { url, received } = await webui(generating('txt2img'))
    const backend = new WebUiBackend(credentials({ url }), { pollMs: 0 })
    await backend.refresh()
    expect(backend.catalog()).toMatchObject({ ready: true, vaes: [], loras: [] })
    const vae = await requestFor({ model: 'sd_xl_base_1.0', vae: 'clearvae.safetensors' })
    await expect(backend.generate(vae, job({ url }).context)).rejects.toMatchObject({ code: 'webui_vae_unavailable' })
    const lora = await requestFor({ model: 'sd_xl_base_1.0', loras: [{ id: 'cinematic', strength: 0.65 }] })
    await expect(backend.generate(lora, job({ url }).context)).rejects.toMatchObject({ code: 'webui_lora_unavailable' })
    expect(received.filter((r) => r.path === '/sdapi/v1/txt2img')).toEqual([])
  })

  it('leaves out a LoRA whose name could put another tag into the prompt', async () => {
    const { url } = await webui({ ...LISTS, 'GET /sdapi/v1/loras': () => [...LORAS, { name: 'safe><lora:other:1' }] })
    const backend = new WebUiBackend(credentials({ url }))
    await backend.refresh()
    expect(backend.catalog().loras?.map((l) => l.id)).toEqual(['cinematic', 'cinematic-000008'])
  })

  it.each([
    ['the ControlNet extension', 'none'],
    ['Forge', 'None'],
  ])('hands a control picture to %s as it is, by its own name for no preprocessor', async (_, noop) => {
    const { url, received } = await webui({ ...generating('txt2img'), 'GET /controlnet/control_types': () => controlTypes(noop) })
    const backend = new WebUiBackend(credentials({ url }), { pollMs: 0 })
    await backend.refresh()
    const control = await inputPicture()
    const request = await requestFor({
      model: 'dreamshaper_8',
      control: { adapter: CONTROL, kind: 'depth', path: control, strength: 0.65, start: 0.1, end: 0.8 },
    })
    await backend.generate(request, job({ url }).context)
    expect(received.find((r) => r.path === '/sdapi/v1/txt2img')?.json).toMatchObject({
      alwayson_scripts: {
        controlnet: {
          args: [
            {
              enabled: true,
              image: (await readFile(control)).toString('base64'),
              module: noop,
              model: CONTROL,
              weight: 0.65,
              guidance_start: 0.1,
              guidance_end: 0.8,
            },
          ],
        },
      },
    })
  })

  it('offers no ControlNet type that needs a preprocessor, and says which base model each is for', async () => {
    const { url } = await webui({ ...LISTS, 'GET /controlnet/control_types': () => controlTypes('none') })
    const backend = new WebUiBackend(credentials({ url }))
    await backend.refresh()
    expect(backend.catalog().controls).toEqual([{ id: CONTROL, name: CONTROL, kinds: ['depth'], family: 'sd1' }])
  })

  it.each<[string, number, Handler | undefined, boolean]>([
    // Forge returns it even when it could not load the adapter, which it does not tell.
    ['nothing of one whose control map came back, used or not', 2, () => ({}), false],
    ['one that came back without its control map', 1, () => ({ sd_vae: 'Automatic' }), true],
    ['nothing where the WebUI is set to return no control map', 1, () => ({ control_net_no_detectmap: true }), false],
    ['nothing where the WebUI does not tell how it is set', 1, undefined, false],
  ])('says of a finished run that ControlNet had no part in it: %s', async (_, images, options, told) => {
    const picture = Buffer.from(PICTURE).toString('base64')
    const { url } = await webui({
      ...LISTS,
      'GET /controlnet/control_types': () => controlTypes('none'),
      'POST /sdapi/v1/txt2img': () => ({ images: Array(images).fill(picture), info: '{"seed":1}' }),
      ...(options ? { 'GET /sdapi/v1/options': options } : {}),
    })
    const backend = new WebUiBackend(credentials({ url }), { pollMs: 0 })
    await backend.refresh()
    const request = await requestFor({
      model: 'dreamshaper_8',
      control: { adapter: CONTROL, kind: 'depth', path: await inputPicture(), strength: 1, start: 0, end: 1 },
    })
    const { outputs, note } = await backend.generate(request, job({ url }).context)
    expect({ outputs: outputs.length, note }).toEqual({
      outputs: 1,
      note: told ? 'ControlNet 没有生效：它可能不适用于这个模型' : undefined,
    })
  })

  it.each<[string, string, Partial<ModelEntry>[], string | undefined, string?]>([
    ['refuses an SD 1.5 one for a file the library read as SDXL', 'sd_xl_base_1.0', [{ architecture: 'sdxl' }], 'SDXL'],
    [
      'recognizes a renamed SDXL file by its hash',
      'dreamshaper_8',
      [{ architecture: 'sdxl', path: '/models/base.safetensors', sha256: 'a'.repeat(64) }],
      'SDXL',
      'a'.repeat(64),
    ],
    [
      'ignores a different SDXL file of the same name',
      'sd_xl_base_1.0',
      [{ architecture: 'sdxl', sha256: 'a'.repeat(64) }],
      undefined,
      'b'.repeat(64),
    ],
    [
      'refuses one for a file it lists by another copy',
      'sd_xl_base_1.0',
      [{ architecture: 'sdxl', path: '/models/base.safetensors', copies: ['/webui/sd_xl_base_1.0.safetensors'] }],
      'SDXL',
    ],
    // As the published SD 1.5 checkpoint AnythingXL_inkBase, whose name alone reads as SDXL.
    ['takes an SD 1.5 one for a file it read as SD 1.5, whatever its name', 'sd_xl_base_1.0', [{ architecture: 'sd1' }], undefined],
    ['takes one for a file it does not hold', 'sd_xl_base_1.0', [], undefined],
    ['takes one for a file it holds two of by that name', 'sd_xl_base_1.0', [{ architecture: 'sdxl' }, { architecture: 'sd1' }], undefined],
  ])('of ControlNet models %s', async (_, model, held, base, sha256) => {
    const { url } = await webui({
      ...LISTS,
      'GET /sdapi/v1/sd-models': () => MODELS.map((m) => ({ ...m, sha256 })),
      'GET /controlnet/control_types': () => controlTypes('none'),
    })
    const library = held.map((m, i) => ({ kind: 'model', path: `/models/${i}/${model}.safetensors`, copies: [], ...m }) as ModelEntry)
    const backend = new WebUiBackend(credentials({ url }), {
      library: () => library,
      familyName: (id) => ({ sd1: 'SD 1.5', sdxl: 'SDXL' })[id],
    })
    await backend.refresh()
    const request = await requestFor({
      model,
      control: { adapter: CONTROL, kind: 'depth', path: await inputPicture(), strength: 1, start: 0, end: 1 },
    })
    // The extension would leave it out of the picture without a word.
    const refused = { ok: false, reason: `ControlNet「${CONTROL}」用于 SD 1.5，不适用于 ${base} 模型` }
    await expect(backend.check(request, { url })).resolves.toEqual(base ? refused : { ok: true })
  })

  it.each([
    ['schedulers', '/sdapi/v1/schedulers'],
    ['vaes', '/sdapi/v1/sd-vae'],
    ['loras', '/sdapi/v1/loras'],
    ['controls', '/controlnet/control_types'],
  ] as const)('goes without its %s alone when that route fails, hangs or answers something else', async (part, path) => {
    const answers: Record<string, unknown> = {
      '/sdapi/v1/sd-models': MODELS,
      '/sdapi/v1/samplers': SAMPLERS,
      '/sdapi/v1/schedulers': SCHEDULERS,
      '/sdapi/v1/sd-vae': VAES,
      '/sdapi/v1/loras': LORAS,
      '/controlnet/control_types': controlTypes('none'),
    }
    const limit = new AbortController()
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(limit.signal)
    const ways = [
      () => Promise.resolve(new Response('Internal Server Error', { status: 500 })),
      () => Promise.resolve(Response.json({ detail: 'something else' })),
      () => new Promise((_, reject) => limit.signal.addEventListener('abort', () => reject(limit.signal.reason as Error))),
    ]
    for (const way of ways) {
      vi.stubGlobal('fetch', (url: string) => {
        const { pathname } = new URL(url)
        return pathname === path ? way() : Promise.resolve(Response.json(answers[pathname]))
      })
      const logged: string[] = []
      const backend = new WebUiBackend(credentials({ url: 'http://webui.test' }), { log: (message) => logged.push(message) })
      const refreshed = backend.refresh()
      if (way === ways[2]) {
        // By the next turn the other routes have been read.
        await new Promise(setImmediate)
        limit.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'))
      }
      await refreshed
      const catalog = backend.catalog()
      expect(catalog.ready).toBe(true)
      expect((['schedulers', 'vaes', 'loras', 'controls'] as const).filter((p) => !catalog[p]?.length)).toEqual([part])
      expect(logged).toEqual([expect.stringContaining(path)])
    }
  })

  it('says a run ran out of GPU memory, with the WebUI’s own words and none of what was sent', async () => {
    const { url } = await webui({
      ...LISTS,
      'POST /sdapi/v1/txt2img': ({ json }) =>
        new Failed(500, {
          error: 'OutOfMemoryError',
          detail: '',
          body: json,
          errors: 'CUDA out of memory. Tried to allocate 4.50 GiB. GPU 0 has a total capacity of 8.00 GiB of which 1.02 GiB is free.',
        }),
    })
    const backend = new WebUiBackend(credentials({ url }), { pollMs: 0 })
    await backend.refresh()
    await expect(backend.generate(await requestFor({ model: 'sd_xl_base_1.0' }), job({ url }).context)).rejects.toMatchObject({
      message: '显存不足',
      code: 'out_of_memory',
      said: 'HTTP 500 OutOfMemoryError CUDA out of memory. Tried to allocate 4.50 GiB. GPU 0 has a total capacity of 8.00 GiB of which 1.02 GiB is free.',
    })
  })

  it('keeps a WebUI without ControlNet usable, and refuses a saved ControlNet choice it cannot verify', async () => {
    const { url, received } = await webui(generating('txt2img'))
    const backend = new WebUiBackend(credentials({ url }), { pollMs: 0 })
    await backend.refresh()
    expect(backend.catalog()).toMatchObject({ ready: true, controls: [] })
    const request = await requestFor({
      model: 'sd_xl_base_1.0',
      control: { adapter: CONTROL, kind: 'depth', path: await inputPicture(), strength: 1, start: 0, end: 1 },
    })
    await expect(backend.generate(request, job({ url }).context)).rejects.toMatchObject({ code: 'webui_control_unavailable' })
    expect(received.filter((r) => r.path === '/sdapi/v1/txt2img')).toEqual([])
  })

  it('refuses a ControlNet kind that the selected adapter did not advertise', async () => {
    const { url, received } = await webui({ ...generating('txt2img'), 'GET /controlnet/control_types': () => controlTypes('none') })
    const backend = new WebUiBackend(credentials({ url }), { pollMs: 0 })
    await backend.refresh()
    const request = await requestFor({
      model: 'dreamshaper_8',
      control: { adapter: CONTROL, kind: 'pose', path: await inputPicture(), strength: 1, start: 0, end: 1 },
    })
    await expect(backend.generate(request, job({ url }).context)).rejects.toMatchObject({ code: 'webui_control_kind_missing' })
    expect(received.filter((r) => r.path === '/sdapi/v1/txt2img')).toEqual([])
  })

  it('refuses inputs the connected WebUI did not advertise instead of silently using a default', async () => {
    const { url, received } = await webui(generating('txt2img'))
    const backend = new WebUiBackend(credentials({ url }), { pollMs: 0 })
    await backend.refresh()
    const request = await requestFor({ model: 'sd_xl_base_1.0', sampler: 'not-installed' })
    await expect(backend.generate(request, job({ url }).context)).rejects.toThrow('WebUI 中没有采样器 not-installed')
    await expect(backend.generate(request, job({ url }).context)).rejects.toMatchObject({ code: 'webui_sampler_missing' })
    expect(received.filter((r) => r.path === '/sdapi/v1/txt2img')).toEqual([])
  })

  it('reports an unusable catalog reply without exposing a WebUI address or parser error', async () => {
    const { url } = await webui({ ...LISTS, 'GET /sdapi/v1/sd-models': () => ({ models: MODELS }) })
    const backend = new WebUiBackend(credentials({ url }))
    await backend.refresh()
    expect(backend.catalog()).toMatchObject({ ready: false, problem: 'WebUI 返回的模型列表格式无效：请更新 WebUI 或检查反向代理' })
  })

  it('refuses a mask without an image instead of sending it to txt2img where the WebUI ignores it', async () => {
    const { url, received } = await webui(generating('txt2img'))
    const backend = new WebUiBackend(credentials({ url }), { pollMs: 0 })
    await backend.refresh()
    const request = await requestFor({ model: 'sd_xl_base_1.0', mask: await inputPicture() })
    await expect(backend.generate(request, job({ url }).context)).rejects.toThrow('修补需要先提供要重绘的图片')
    expect(received.filter((r) => r.path === '/sdapi/v1/txt2img')).toEqual([])
  })

  it('reports the same unsupported selection from check before a run reads images or calls the WebUI', async () => {
    const { url, received } = await webui(generating('txt2img'))
    const backend = new WebUiBackend(credentials({ url }), { pollMs: 0 })
    await backend.refresh()
    const before = received.length
    const request = await requestFor({ model: 'sd_xl_base_1.0', sampler: 'not-installed' })
    await expect(backend.check(request, { url })).resolves.toEqual({ ok: false, reason: 'WebUI 中没有采样器 not-installed' })
    expect(received).toHaveLength(before)
  })

  it('leaves PiCreation’s scheduler placeholder to an older WebUI that does not list schedulers', async () => {
    const routes = generating('txt2img')
    delete routes['GET /sdapi/v1/schedulers']
    const { url, received } = await webui(routes)
    const backend = new WebUiBackend(credentials({ url }), { pollMs: 0 })
    await backend.refresh()
    const request = await requestFor({ model: 'sd_xl_base_1.0', scheduler: 'moss' })
    await expect(backend.check(request, { url })).resolves.toEqual({ ok: true })
    await backend.generate(request, job({ url }).context)
    expect(received.find((r) => r.path === '/sdapi/v1/txt2img')?.json).not.toHaveProperty('scheduler')
  })

  it('waits for a picture longer than `fetch` waits for an answer to begin', async () => {
    // Where Node keeps what `fetch` sends through; its limit is 5 minutes.
    const limits = globalThis as unknown as Record<symbol, { constructor: new (options: { headersTimeout: number }) => never }>
    const key = Symbol.for('undici.globalDispatcher.2')
    const { url } = await webui({
      ...generating('txt2img'),
      'GET /never': () => new Promise(() => {}),
      // Asked after the run, so the run's limit is over once this one's is.
      'POST /sdapi/v1/txt2img': async () => {
        await expect(fetch(`${url}/never`)).rejects.toMatchObject({ cause: { code: 'UND_ERR_HEADERS_TIMEOUT' } })
        return { images: [Buffer.from(PICTURE).toString('base64')], info: '{}' }
      },
    })
    const backend = new WebUiBackend(credentials({ url }), { pollMs: 5 })
    await backend.refresh()
    const usual = limits[key]!
    limits[key] = new usual.constructor({ headersTimeout: 50 })
    try {
      const made = await backend.generate(await requestFor({ model: 'sd_xl_base_1.0' }), job({ url }).context)
      expect(made.outputs).toHaveLength(1)
    } finally {
      limits[key] = usual
    }
  })

  it('follows a proxy that sends the run on, and keeps the login from another host', async () => {
    const { url, received } = await webui(generating('txt2img'))
    const proxy = createServer((req, res) => void res.writeHead(307, { location: `${url}${req.url}` }).end()).listen(0, '127.0.0.1')
    await new Promise((resolve) => proxy.once('listening', resolve))
    try {
      const at = { url: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`, auth: 'me:secret' }
      const backend = new WebUiBackend(credentials(at), { pollMs: 0 })
      await backend.refresh()
      const made = await backend.generate(await requestFor({ model: 'sd_xl_base_1.0' }), job(at).context)
      expect(made.outputs).toHaveLength(1)
      expect(received.find((r) => r.path.endsWith('txt2img'))?.headers.authorization).toBeUndefined()
    } finally {
      proxy.closeAllConnections()
      proxy.close()
    }
  })

  it('tells an answer with a status there is none of as an error of the WebUI', async () => {
    const { url } = await webui({ ...generating('txt2img'), 'POST /sdapi/v1/txt2img': () => new Failed(799, { detail: 'odd' }) })
    const backend = new WebUiBackend(credentials({ url }), { pollMs: 0 })
    await backend.refresh()
    const run = backend.generate(await requestFor({ model: 'sd_xl_base_1.0' }), job({ url }).context)
    await expect(run).rejects.toMatchObject({ code: 'engine_error', said: 'HTTP 799 odd' })
  })

  it.each([
    ['before it answered', ''],
    ['in the middle of its answer', 'HTTP/1.1 200 OK\r\ncontent-length: 1000\r\n\r\n{"images":['],
  ])('says the connection broke when the WebUI dies %s, with the system’s code', async (_, sent) => {
    const { url } = await webui({
      ...generating('txt2img'),
      'POST /sdapi/v1/txt2img': ({ socket }) => {
        socket.end(sent)
        return new Promise(() => {})
      },
    })
    const backend = new WebUiBackend(credentials({ url }), { pollMs: 0 })
    await backend.refresh()
    const run = backend.generate(await requestFor({ model: 'sd_xl_base_1.0' }), job({ url }).context)
    await expect(run).rejects.toMatchObject({
      message: 'WebUI 在响应过程中断开了连接，请确认它仍在运行后重试',
      said: expect.stringMatching(/^ECONNRESET: /),
    })
  })

  it('ends a cancelled run although the WebUI is stuck and does not take the interrupt', async () => {
    const cancel = new AbortController()
    const never = () => new Promise(() => {})
    const { url } = await webui({
      ...LISTS,
      'GET /sdapi/v1/progress': () => ({ progress: 0.1, eta_relative: 9, current_image: null }),
      'POST /sdapi/v1/txt2img': () => {
        cancel.abort(new Error('cancelled'))
        return never()
      },
      'POST /sdapi/v1/interrupt': never,
    })
    const backend = new WebUiBackend(credentials({ url }), { pollMs: 0 })
    await backend.refresh()
    const timeout = AbortSignal.timeout.bind(AbortSignal)
    const limit = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => timeout(50))
    try {
      const run = backend.generate(await requestFor({ model: 'sd_xl_base_1.0' }), job({ url }, cancel.signal).context)
      await expect(run).rejects.toThrow('cancelled')
    } finally {
      limit.mockRestore()
    }
  })

  it('interrupts the WebUI when the run is cancelled', async () => {
    let interrupted: () => void = () => {}
    const interrupt = new Promise<void>((resolve) => (interrupted = resolve))
    const cancel = new AbortController()
    const { url } = await webui({
      ...LISTS,
      'GET /sdapi/v1/progress': () => ({ progress: 0.1, eta_relative: 9, current_image: null }),
      'POST /sdapi/v1/txt2img': async () => {
        cancel.abort(new Error('cancelled'))
        await interrupt
        return { images: [Buffer.from(PICTURE).toString('base64')], info: '{}' }
      },
      'POST /sdapi/v1/interrupt': () => {
        interrupted()
        return {}
      },
    })
    const backend = new WebUiBackend(credentials({ url }), { pollMs: 0 })
    await backend.refresh()
    const run = backend.generate(await requestFor({ model: 'sd_xl_base_1.0' }), job({ url }, cancel.signal).context)
    await expect(run).rejects.toThrow('cancelled')
    await interrupt
  })
})
