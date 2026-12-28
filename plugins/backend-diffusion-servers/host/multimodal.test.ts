import { png, requestFor, runOn } from '@picreation/provider-kit/testing'
import { afterEach, expect, it, vi } from 'vitest'
import { DiffusionBackend } from './index.ts'

const image = { id: 'qwen-image-2.1', name: 'Qwen Image 2.1', kind: 'image' }
const selector = `${image.id}:bf16`
const side = { type: 'int', min: 32, max: 2048, step: 32 }
const manifest = {
  ...image,
  schema: 'multimodal.model.v1',
  tasks: ['t2i'],
  inputs: { prompt: { main: true, types: ['txt'] } },
  outputs: { formats: ['png'], stream: false },
  params: { width: side, height: side, seed: { type: 'int' } },
}
const entry = {
  ...image,
  device: 'cuda:0',
  pulled_precisions: ['bf16', 'q8_0'],
  precisions: [
    { id: 'bf16', available: true },
    { id: 'q8_0', available: false },
    { id: 'q4_k', available: true, download_bytes: 500, missing_bytes: 125, memory_gb: 8.2 },
    { id: 'f16', available: true, needs_conversion: true },
  ],
}

const speech = {
  schema: 'multimodal.model.v1',
  kind: 'speech',
  tasks: ['tts'],
  inputs: { text: { types: ['txt'], main: true, server: 'input' } },
  outputs: { formats: ['wav', 'pcm'] },
}
const kokoro = {
  ...speech,
  id: 'kokoro',
  params: { voice: { server: 'voice', values: ['af_heart', null, 'zf_xiaobei', 'auto', 'af_heart', 'bad id', 'local_1'] } },
}
const qwen = { ...speech, id: 'qwen3-tts-custom', params: { voice: { server: 'voice', values: ['ryan', 'vivian', 'serena'] } } }
const installed = {
  kind: 'speech',
  device: 'cpu',
  pulled_precisions: ['f32', 'f16'],
  precisions: [
    { id: 'f32', available: true },
    { id: 'f16', available: false },
    { id: 'bf16', available: true },
  ],
}

afterEach(() => {
  vi.unstubAllGlobals()
})

function connect(data: unknown[], system = () => Response.json({ device: { id: 'cuda:0' } })) {
  const credentials = { multimodalUrl: 'http://127.0.0.1:8000/prefix/v1/', multimodalKey: 'example-key' }
  const calls: string[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    calls.push(url)
    if (new Headers(init.headers).get('authorization') !== 'Bearer example-key') return new Response(null, { status: 401 })
    if (url.endsWith('/v1/models')) return Response.json({ data })
    if (url.endsWith('/v1/system')) return system()
    if (url.endsWith(`/v1/models/${image.id}`)) return Response.json(manifest)
    if (url.endsWith(`/v1/models/${kokoro.id}`)) return Response.json(kokoro)
    if (url.endsWith(`/v1/models/${qwen.id}`)) return Response.json(qwen)
    return new Response(null, { status: 404 })
  })
  const backend = new DiffusionBackend('multimodal', { get: (key) => credentials[key as keyof typeof credentials] })
  return { backend, credentials, calls }
}

it('offers only installed device-compatible precision choices, and counts missing files rather than the entire bundle', async () => {
  const { backend, credentials, calls } = connect([entry, { ...entry, kind: 'speech', id: 'voice' }, { ...entry, id: '../other' }])
  await backend.refresh()
  expect(backend.catalog()).toMatchObject({ ready: true, local: true, models: [{ id: selector, name: 'Qwen Image 2.1 · BF16' }] })
  expect(backend.library?.state().items).toMatchObject([
    { id: selector, state: 'installed' },
    { id: `${image.id}:q4_k`, state: 'available', size: 125, note: expect.stringContaining('显存预算 8.2 GB') },
  ])
  expect(calls).toEqual(['models', 'system', `models/${image.id}`].map((s) => `${credentials.multimodalUrl}${s}`))
  expect((await backend.check(await requestFor({ model: `${image.id}:q8_0` }), credentials)).ok).toBe(false)
  credentials.multimodalKey = 'changed'
  await expect(runOn(backend, { model: selector }, { credentials })).rejects.toThrow('正在连接')
  await backend.refresh()
  expect(backend.catalog()).toMatchObject({ ready: false, models: [], problem: expect.stringContaining('密钥') })
  expect(backend.library?.state().items).toEqual([])
})

it('makes a verified local download comparable before the first model is installed, but not a remote offer', async () => {
  const { backend, credentials } = connect([{ ...entry, pulled_precisions: [] }])
  await backend.refresh()
  expect(backend.catalog()).toMatchObject({ local: true, noModels: true, ready: false })
  expect(backend.library?.state().items.find((i) => i.id === `${image.id}:q4_k`)?.size).toBe(125)
  credentials.multimodalUrl = 'https://other.example.com'
  await backend.refresh()
  expect(backend.catalog().local).toBeUndefined()
  expect(backend.library?.state().items).toEqual([])
})

it('does not ask a remote server for local management access or retain the previous computer’s downloads', async () => {
  const { backend, credentials, calls } = connect([entry])
  await backend.refresh()
  credentials.multimodalUrl = 'https://localhost.example.com'
  const changed = backend.refresh()
  expect(backend.library?.state().items).toEqual([])
  await changed
  expect(backend.catalog().ready).toBe(true)
  expect(backend.catalog().local).toBeUndefined()
  expect(calls).not.toContain(`${credentials.multimodalUrl}/v1/system`)
  expect(backend.library?.state().items).toEqual([])
})

it('only reuses downloaded, compatible speech presets on a local server, after visual models', async () => {
  const { backend, credentials, calls } = connect([
    { ...installed, id: kokoro.id },
    { ...installed, id: qwen.id, pulled_precisions: [] },
    { ...installed, id: 'qwen3-tts-base' },
    entry,
  ])
  await backend.refresh()
  expect(backend.catalog().models).toMatchObject([
    { id: selector },
    {
      id: 'kokoro:f32',
      capabilities: ['text-to-speech'],
      processorOnly: true,
      fields: [
        { id: 'voice', field: { options: [{ value: 'auto' }, { value: 'af_heart' }, { value: 'zf_xiaobei' }, { value: 'local_1' }] } },
      ],
    },
  ])
  expect(backend.library?.state().items.map((i) => i.id)).toEqual([selector, `${image.id}:q4_k`, 'kokoro:f32'])
  expect(calls.filter((url) => url.includes('/models/'))).toEqual([
    `${credentials.multimodalUrl}models/${image.id}`,
    `${credentials.multimodalUrl}models/kokoro`,
  ])
  credentials.multimodalUrl = 'https://localhost.example.com'
  await backend.refresh()
  expect(backend.catalog().models).toMatchObject([{ id: selector }])
  const request = { kind: 'video' as const, task: 'text-to-speech', model: 'kokoro:f32' }
  await expect(runOn(backend, request, { credentials })).rejects.toThrow('没有列出')
  expect(calls.some((url) => url.includes('/audio/') || url.startsWith(`${credentials.multimodalUrl}/v1/models/kokoro`))).toBe(false)
})

it.each([
  ['kokoro', '你好', '', 'zf_xiaobei'],
  ['kokoro', 'Hello', 'auto', 'af_heart'],
  ['kokoro', 'Hello', 'local_1', 'local_1'],
  ['qwen3-tts-custom', '你好', 'auto', 'vivian'],
  ['qwen3-tts-custom', 'Hello', 'auto', 'ryan'],
  ['qwen3-tts-custom', 'Hello', 'Serena', 'serena'],
])('narrates with %s using the selected local precision and reports the WAV duration (%s, %s)', async (id, prompt, voice, expected) => {
  const { backend, credentials } = connect([{ ...installed, id }])
  await backend.refresh()
  const request = { kind: 'video' as const, task: 'text-to-speech', model: `${id}:f32`, prompt: '' }
  expect(await backend.check(await requestFor(request), credentials)).toEqual({ ok: true })
  const received: unknown[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    received.push([url, init.method, JSON.parse(String(init.body))])
    // One second of mono 24 kHz, 16-bit PCM.
    const wav = Buffer.alloc(48_044)
    wav.write('52494646a4bb000057415645666d74201000000001000100c05d000080bb0000020010006461746180bb0000', 'hex')
    return new Response(wav)
  })
  const { made } = await runOn(backend, { ...request, prompt, ...(voice && { params: { voice, speed: 2 } }), duration: 4 }, { credentials })
  expect(made.outputs).toMatchObject([{ kind: 'audio', mime: 'audio/wav', duration: 1 }])
  const body = { model: request.model, input: prompt, voice: expected, response_format: 'wav', device: 'cpu' }
  expect(received).toEqual([[`${credentials.multimodalUrl}audio/speech`, 'POST', body]])
})

it('refuses missing narration or a voice from another model before submitting the text', async () => {
  const { backend, credentials, calls } = connect([{ ...installed, id: kokoro.id }])
  await backend.refresh()
  const sound = { kind: 'audio' as const, model: 'kokoro:f32', prompt: '风声' }
  await expect(runOn(backend, sound, { credentials })).rejects.toThrow('只支持文字配音')
  const request = { ...sound, task: 'text-to-speech', params: { voice: 'vivian' } }
  expect(await backend.check(await requestFor(request), credentials)).toMatchObject({ ok: false, reason: expect.stringContaining('音色') })
  await expect(runOn(backend, request, { credentials })).rejects.toThrow('音色')
  await expect(runOn(backend, { ...sound, task: 'text-to-speech', prompt: ' ' }, { credentials })).rejects.toThrow('朗读')
  expect(calls.some((url) => url.includes('/audio/'))).toBe(false)
})

it('keeps a read-only server usable without counting CPU generation as GPU evidence', async () => {
  const { backend } = connect([{ ...entry, device: 'cpu' }], () => new Response(null, { status: 403 }))
  await backend.refresh()
  expect(backend.catalog()).toMatchObject({ ready: true, models: [{ id: selector, processorOnly: true }] })
  expect(backend.library?.state().items).toEqual([])
})

it('directs an empty store to model acquisition, without issuing a pull or offering to download conversions', async () => {
  const { backend, calls } = connect([{ ...entry, pulled_precisions: [] }])
  await backend.refresh()
  expect(backend.catalog()).toMatchObject({ noModels: true, models: [], problem: expect.stringMatching(/获取模型.*转换/) })
  expect(backend.library?.state().items.map((i) => i.id)).toEqual([selector, `${image.id}:q4_k`])
  expect(calls.some((url) => url.includes('/pull'))).toBe(false)
})

it('accepts split and commented SSE records without turning a partial or malformed result into a picture', async () => {
  const { backend, credentials } = connect([entry])
  await backend.refresh()
  const payload = Buffer.from(png(64, 32)).toString('base64')
  const parts = [': ready\r\n\r\ndata: {"type":"image_generation.', 'completed",\r\ndata: "b64_json":"', payload, '"}\r\n\r\n']
  vi.stubGlobal(
    'fetch',
    async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            for (const part of parts) controller.enqueue(Buffer.from(part))
            controller.close()
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      ),
  )
  const { made } = await runOn(backend, { model: selector }, { credentials })
  expect(made.outputs[0]).toMatchObject({ width: 64, height: 32 })
  parts.pop()
  await expect(runOn(backend, { model: selector }, { credentials })).rejects.toThrow('中断')
  parts.push('" private }\n\n')
  await expect(runOn(backend, { model: selector }, { credentials })).rejects.toThrow(/^Multimodal\.cpp 返回的事件不完整/)
})

it('stops an unfinished discovery on shutdown without publishing its late model list', async () => {
  const { backend } = connect([])
  const wait = Promise.withResolvers<Response>()
  vi.stubGlobal('fetch', () => wait.promise)
  const notify = vi.fn()
  backend.onCatalog(notify)
  const refreshing = backend.refresh()
  await backend.dispose()
  wait.resolve(Response.json({ data: [] }))
  await refreshing
  expect(notify).not.toHaveBeenCalled()
})

// Opt in with a running server and a downloaded precision. No test installs weights or changes the server's store.
const url = process.env.PICREATION_MULTIMODAL_URL
const speechSelector = process.env.PICREATION_MULTIMODAL_SPEECH
it.skipIf(!process.env.PICREATION_MEDIA_FIXTURES || !url || !speechSelector)(
  'speaks with an already installed precision on a local Multimodal.cpp server',
  async () => {
    const credentials = { multimodalUrl: url! }
    const backend = new DiffusionBackend('multimodal', { get: (key) => (key === 'multimodalUrl' ? url : undefined) })
    try {
      await backend.refresh()
      const request = { kind: 'video' as const, model: speechSelector!, task: 'text-to-speech', prompt: 'Hello there.' }
      const { made } = await runOn(backend, request, { credentials })
      const audio = made.outputs[0]
      expect(audio?.kind).toBe('audio')
      expect(audio?.kind === 'audio' && audio.duration).toBeGreaterThan(0)
    } finally {
      await backend.dispose()
    }
  },
  180_000,
)

const model = process.env.PICREATION_MULTIMODAL_IMAGE
it.skipIf(!url || !model)(
  'draws with a real Multimodal.cpp server on the selected precision',
  async () => {
    const credentials = { multimodalUrl: url! }
    const backend = new DiffusionBackend('multimodal', { get: (key) => (key === 'multimodalUrl' ? url : undefined) })
    try {
      await backend.refresh()
      expect(backend.catalog().models.map((m) => m.id)).toContain(model)
      const { made } = await runOn(backend, { model: model!, width: 512, height: 512 }, { credentials })
      expect(made.outputs[0]).toMatchObject({ kind: 'image', width: 512, height: 512 })
    } finally {
      await backend.dispose()
    }
  },
  180_000,
)
