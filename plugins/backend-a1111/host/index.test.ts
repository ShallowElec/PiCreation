import { readFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Backend, JobContext, PluginContext, Progress } from '@picreation/plugin-api'
import { inputPicture, png, requestFor } from '@picreation/provider-kit/testing'
import { activate, WebUiBackend } from './index.ts'

interface Received {
  path: string
  headers: IncomingMessage['headers']
  json?: Record<string, unknown>
}
type Handler = (received: Received) => unknown

let server: Server | undefined
afterEach(async () => {
  vi.useRealTimers()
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
const LISTS: Record<string, Handler> = {
  'GET /sdapi/v1/sd-models': () => MODELS,
  'GET /sdapi/v1/samplers': () => SAMPLERS,
  'GET /sdapi/v1/schedulers': () => SCHEDULERS,
}
const PICTURE = png(96, 64)

/** A fake WebUI answering by `METHOD path`; a handler that returns a promise answers once it settles. */
async function webui(routes: Record<string, Handler>): Promise<{ url: string; received: Received[] }> {
  const received: Received[] = []
  server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      const r: Received = { path: req.url ?? '/', headers: req.headers, ...(body ? { json: JSON.parse(body) } : {}) }
      received.push(r)
      const route = routes[`${req.method} ${r.path.split('?')[0]}`]
      if (!route) return void res.writeHead(404).end('{"detail":"Not Found"}')
      void Promise.resolve(route(r)).then((answer) => {
        if (typeof answer === 'number') return void res.writeHead(answer).end('{"detail":"no"}')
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
      const response = { ok: true, status: 200, json: async () => answers[auth]![new URL(url).pathname] }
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
