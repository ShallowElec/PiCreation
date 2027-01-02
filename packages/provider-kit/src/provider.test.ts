import { truncate } from 'node:fs/promises'
import { setGlobalProxyFromEnv } from 'node:http'
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NotAllowed } from './http'
import { createProvider } from './provider'
import type { GenerateRequest, JobState, Json } from '@picreation/plugin-api'
import { fakeProvider, inputPicture, mp4, png, requestFor, runOn, type FakeProvider, type Routes } from '../test/fake'

/** A small provider: a sync image call and an async video job, with every template form in its bodies. */
const definition = {
  schemaVersion: 1,
  id: 'demo',
  baseUrl: { world: 'https://api.demo.test/v1', cn: 'https://cn.demo.test/v1' },
  region: 'region',
  auth: { header: 'authorization', value: 'Bearer {{credentials.apiKey}}' },
  currency: 'USD',
  models: [
    {
      id: 'pic',
      name: 'Pic',
      price: [{ amount: 0.02, per: 'megapixel', first: 0.03 }],
      uses: { 'text-to-image': { operation: 'image' }, references: { operation: 'image' } },
    },
    {
      id: 'clip',
      name: 'Clip',
      limits: { durations: [5, 10] },
      price: [{ amount: 0.1, per: 'second' }],
      uses: { 'text-to-video': { operation: 'video' } },
    },
    {
      id: 'big',
      name: 'Big',
      limits: { sizes: [{ width: 1024, height: 1024 }] },
      price: [{ amount: 0.2, when: { sizes: ['2048x2048'] } }, { amount: 0.1 }],
      uses: { 'text-to-image': { operation: 'image' } },
    },
    {
      id: 'charged',
      name: 'Charged',
      price: [{ amount: 0.1, when: { maxPixels: 1024 * 1024 } }, { amount: 0.3 }],
      inputPrice: 0.02,
      uses: {
        'text-to-image': { operation: 'image' },
        'image-to-image': { operation: 'image' },
        inpaint: { operation: 'image' },
        references: { operation: 'image' },
        'remove-background': { operation: 'image' },
        erase: { operation: 'image' },
      },
    },
  ],
  operations: {
    image: {
      submit: {
        url: '/images',
        json: {
          prompt: '{{prompt}}',
          negative_prompt: '{{negative}}',
          seed: '{{seed}}',
          size: { w: '{{width}}', h: '{{height}}' },
          ratio: '{{aspect}}',
          refs: [{ $each: 'references', do: { data: '{{item.dataUrl}}' } }],
        },
      },
      outputs: { list: 'data[]', base64: 'b64' },
    },
    video: {
      submit: { url: '/videos', json: { prompt: '{{prompt}}', seconds: '{{duration|string}}' } },
      job: { id: 'id' },
      poll: {
        call: { url: '/videos/{{job.id}}' },
        status: 'status',
        done: ['done'],
        failed: ['failed', 'cancelled'],
        unknown: ['no such job'],
        queued: ['waiting'],
        every: 2,
        max: 3,
      },
      cancel: { method: 'DELETE', url: '/videos/{{job.id}}' },
      outputs: { list: 'video', url: 'url' },
    },
  },
  errors: { message: ['error.message'], code: ['error.code'], refused: ['unsafe'] },
}

const picture = { json: { data: [{ b64: Buffer.from(png(8, 4)).toString('base64') }] } }

let fake: FakeProvider
const servers: Server[] = []
const provider = async (routes: Routes) => {
  fake = await fakeProvider(routes)
  return createProvider(definition, {}, fake)
}
afterEach(async () => {
  await fake?.close()
  for (const server of servers.splice(0)) server.close()
})

describe('a provider definition', () => {
  it('writes a request from its templates, leaving out what the request does not set', async () => {
    const backend = await provider({ 'POST api.demo.test/v1/images': picture })
    const reference = await inputPicture(2, 2)
    await runOn(backend, { model: 'pic', seed: null, width: 1280, height: 720, references: [reference] })
    const sent = fake.received[0]
    expect(sent?.headers.get('authorization')).toBe('Bearer test-key')
    expect(sent?.json).toEqual({
      prompt: 'a lighthouse at dusk',
      size: { w: 1280, h: 720 },
      ratio: '16:9',
      refs: [{ data: expect.stringMatching(/^data:image\/png;base64,iVBOR/) as unknown }],
    })
  })

  it('saves what an answer holds with the size its header says, and estimates the cost from the price rule', async () => {
    const backend = await provider({ 'POST api.demo.test/v1/images': picture })
    const { made } = await runOn(backend, { model: 'pic', width: 2048, height: 1024 })
    expect(made.outputs).toEqual([
      { kind: 'image', file: expect.stringMatching(/output-1\.png$/) as unknown, mime: 'image/png', width: 8, height: 4 },
    ])
    expect(made.cost).toEqual({ amount: 0.05, currency: 'USD' })
  })

  it.each([
    ['no picture', {}, 0.1],
    ['a base picture and two references', { init: { path: 'a.png', strength: 1 }, references: ['b.png', 'c.png'] }, 0.16],
    ['a base picture and its mask', { init: { path: 'a.png', strength: 1 }, mask: 'm.png' }, 0.14],
    ['an edit checked before its picture is there', { task: 'remove-background' }, 0.12],
    ['a masked edit checked before its pictures are there', { task: 'erase' }, 0.14],
    ['one pixel over the first price', { init: { path: 'a.png', strength: 1 }, width: 1025 }, 0.32],
  ])('estimates a run with %s from its output and each input picture', async (_, request, amount) => {
    const backend = await provider({})
    expect(await backend.check!({ ...base, model: 'charged', ...request }, {})).toMatchObject({ cost: { amount, currency: 'USD' } })
  })

  it.each<[string, Partial<GenerateRequest>, number]>([
    ['a video to extend', { kind: 'video', task: 'video-extend', media: ['clip.mp4'] }, 0.1],
    ['an audio repair before the file is ready', { kind: 'audio', task: 'restore-audio' }, 0.1],
    ['a soundtrack to restore', { kind: 'audio', task: 'restore-audio', media: ['sound.wav'] }, 0.1],
    ['a custom task without pictures', { task: 'custom', inputPictures: 0 }, 0.1],
    ['a planned custom edit', { task: 'custom', inputPictures: 2 }, 0.14],
    ['a planned video edit with a picture', { kind: 'video', task: 'custom', inputPictures: 1 }, 0.12],
    ['a video with a first frame', { kind: 'video', firstFrame: 'a.png' }, 0.12],
    ['both frames of a video', { kind: 'video', firstFrame: 'a.png', lastFrame: 'b.png' }, 0.14],
    ['a camera move with a reference', { task: 'camera-angle', media: ['a.png'], references: ['b.png'] }, 0.14],
    ['an instruction edit before the picture is ready', { task: 'instruct-edit' }, 0.12],
  ])('charges only for picture inputs on a mixed model: %s', async (_, request, amount) => {
    const uses = {
      'video-extend': { operation: 'video' },
      'image-to-video': { operation: 'video' },
      'last-frame': { operation: 'video' },
      'restore-audio': { operation: 'audio' },
      'camera-angle': { operation: 'image' },
      references: { operation: 'image' },
      'instruct-edit': { operation: 'image' },
      custom: { operation: 'image' },
    }
    const mixed = { id: 'mixed', name: 'Mixed', price: [{ amount: 0.1 }], inputPrice: 0.02, uses }
    const audio = { submit: { url: '/audio', json: { sound: '{{media.0.dataUrl}}' } }, outputs: { list: 'audio', url: 'url' } }
    const backend = createProvider({ ...definition, models: [mixed], operations: { ...definition.operations, audio } })
    expect(await backend.check!({ ...base, model: 'mixed', ...request }, {})).toMatchObject({ cost: { amount, currency: 'USD' } })
  })

  it('reports an unknown price for an old custom edit plan that omits the number of pictures', async () => {
    const model = { id: 'mix', name: 'Mix', price: [{ amount: 0.1 }], inputPrice: 0.02, uses: { mix: { operation: 'image' } } }
    const backend = createProvider({ ...definition, models: [model] })
    expect(await backend.check!({ ...base, model: 'mix', task: 'mix' }, {})).toEqual({ ok: true })
  })

  it('bills a custom edit for the pictures sent, not the count in its plan', async () => {
    const model = { id: 'mix', name: 'Mix', price: [{ amount: 0.1 }], inputPrice: 0.02, uses: { mix: { operation: 'image' } } }
    const submit = { url: '/images', json: { images: [{ $each: 'media', do: '{{item.dataUrl}}' }] } }
    const image = { ...definition.operations.image, submit }
    fake = await fakeProvider({ 'POST api.demo.test/v1/images': picture })
    const backend = createProvider({ ...definition, models: [model], operations: { image } }, {}, fake)
    const request = { model: 'mix', task: 'mix', inputPictures: 1 }
    const none = await runOn(backend, request)
    const source = await inputPicture()
    const two = await runOn(backend, { ...request, media: [source, await inputPicture()] })
    const mixed = await runOn(backend, { ...request, inputPictures: 0, kind: 'video', media: [await inputPicture(1, 1, mp4()), source] })
    expect([none.made.cost?.amount, two.made.cost?.amount, mixed.made.cost?.amount]).toEqual([0.1, 0.14, 0.12])
  })

  it('weighs and records the input pictures of a run as its check did', async () => {
    const backend = await provider({ 'POST api.demo.test/v1/images': picture })
    const weighed: unknown[] = []
    const request = await requestFor({ model: 'charged', references: [await inputPicture(), await inputPicture()] })
    const { made } = await runOn(backend, request, { sending: async (cost) => void weighed.push(cost) })
    expect([...weighed, made.cost]).toEqual([
      { amount: 0.14, currency: 'USD' },
      { amount: 0.14, currency: 'USD' },
    ])
  })

  it('sends a request to the base URL of the region the credentials name', async () => {
    const backend = await provider({ 'POST cn.demo.test/v1/images': picture })
    await runOn(backend, { model: 'pic' }, { credentials: { apiKey: 'k', region: 'cn' } })
    expect(fake.received[0]?.url.host).toBe('cn.demo.test')
  })

  it('polls a submitted job with a growing wait, and picks it up from its state after a restart', async () => {
    const backend = await provider({
      'POST api.demo.test/v1/videos': { json: { id: 'job-1' } },
      'GET api.demo.test/v1/videos/job-1': [
        { json: { status: 'waiting' } },
        { json: { status: 'running' } },
        { json: { status: 'done', video: { url: 'https://files.demo.test/v.mp4' } } },
      ],
      'GET files.demo.test/v.mp4': { bytes: Buffer.from('000000186674797069736f6d0000020069736f6d', 'hex') },
    })
    const first = await runOn(backend, { kind: 'video', model: 'clip', duration: 5, fps: 24 })
    expect(fake.received[0]?.json).toEqual({ prompt: 'a lighthouse at dusk', seconds: '5' })
    expect(first.submitted).toEqual([{ operation: 'video', job: { id: 'job-1' } }])
    expect(fake.waits).toEqual([2000, 3000, 3000])
    expect(first.phases).toEqual(['提交中', '排队中', '生成中', '下载结果'])
    expect(first.made.outputs[0]).toMatchObject({ kind: 'video', mime: 'video/mp4', duration: 5, fps: 24 })
    expect(first.made.cost).toEqual({ amount: 0.5, currency: 'USD' })

    const again = await runOn(backend, { kind: 'video', model: 'clip', duration: 5 }, { state: first.submitted[0] })
    expect(again.submitted).toEqual([])
    expect(fake.received.filter((r) => r.method === 'POST')).toHaveLength(1)
    expect(again.made.outputs).toHaveLength(1)
    // It may cost another price by now, and the app knows what it was sent at.
    expect(again.made.cost).toBeUndefined()
  })

  it.each([
    ['cancelled', 'failed'],
    ['done', 'completed'],
    ['running', 'running'],
    ['no such job', 'unknown'],
  ])('tells where a job stands, %s, by asking once and changing nothing', async (status, expected) => {
    const backend = await provider({ 'GET api.demo.test/v1/videos/job-1': { json: { status } } })
    await expect(backend.query!({ operation: 'video', job: { id: 'job-1' } }, { apiKey: 'k' })).resolves.toBe(expected)
    expect(fake.received.map((request) => request.method)).toEqual(['GET'])
  })

  it('never resubmits a saved job when an updated provider now uses a synchronous operation', async () => {
    const backend = await provider({ 'POST api.demo.test/v1/images': picture })
    const state = { operation: 'image', job: { id: 'old-job' } }
    await expect(runOn(backend, { model: 'pic' }, { state })).rejects.toThrow('避免重复计费')
    expect(fake.received).toEqual([])
  })

  const video = { kind: 'video' as const, model: 'clip', duration: 5 }
  const POST = 'POST api.demo.test/v1/videos'
  const GET = 'GET api.demo.test/v1/videos/job-1'
  const DELETE = 'DELETE api.demo.test/v1/videos/job-1'
  const FILE = 'GET files.demo.test/clip.mp4'
  const submitted = { json: { id: 'job-1' } }
  const running = { json: { status: 'running' } }
  const done = { json: { status: 'done', video: { url: 'https://files.demo.test/clip.mp4' } } }
  const finished: Routes = { [POST]: submitted, [GET]: done, [FILE]: { bytes: mp4() } }

  it('keeps the original picture charge when a job reports only part of its bill after a restart', async () => {
    const cost = [
      { path: 'response.output', rate: 1 },
      { path: 'response.inputs', rate: 1 },
    ]
    const model = { id: 'clip', name: 'Clip', uses: { 'image-to-video': { operation: 'video' } }, price: [{ amount: 0.5 }], cost }
    fake = await fakeProvider({ ...finished, [GET]: { json: { ...done.json, output: 0.5 } } })
    const at = (inputPrice: number) => createProvider({ ...definition, models: [{ ...model, inputPrice }] }, {}, fake)
    const request = { ...video, firstFrame: await inputPicture() }
    const first = await runOn(at(0.02), request)
    const again = await runOn(at(0.04), request, { state: first.submitted[0] })
    expect(again.made.cost).toEqual({ amount: 0.52, currency: 'USD' })
    expect(fake.received.filter((r) => r.method === 'POST')).toHaveLength(1)
  })

  it.each<[string, Routes, string[]]>([
    ['made', finished, ['sending', 'submitted']],
    ['refused', { [POST]: { status: 400, json: {} } }, ['sending', 'ended']],
    ['put off, then taken', { ...finished, [POST]: [{ status: 429, json: {} }, submitted] }, ['sending', 'ended', 'sending', 'submitted']],
    ['lost behind a gateway', { [POST]: { status: 504, json: {} } }, ['sending']],
    ['given up on by the platform', { [POST]: { status: 408, json: {} } }, ['sending']],
    ['not taken by a platform in trouble', { [POST]: { status: 500, json: {} } }, ['sending', 'ended']],
    ['taken, then failed', { [POST]: submitted, [GET]: { json: { status: 'failed' } } }, ['sending', 'submitted', 'ended']],
    ['taken, then not known', { [POST]: submitted, [GET]: { status: 404, json: {} } }, ['sending', 'submitted']],
    ['taken, then the key refused', { [POST]: submitted, [GET]: { status: 401, json: {} } }, ['sending', 'submitted']],
  ])('tells the app what is known of a paid request: %s', async (_, routes, expected) => {
    const backend = await provider(routes)
    const heard: string[] = []
    await runOn(backend, video, { heard }).catch(() => undefined)
    expect(heard).toEqual(expected)
  })

  /** What a server on this computer does with a connection once it hears something. */
  const listening = async (hears: (socket: Socket) => void) => {
    const server = createServer((socket) => socket.on('error', () => undefined).once('data', () => hears(socket)))
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    return `127.0.0.1:${(server.address() as AddressInfo).port}`
  }
  const reset = (socket: Socket) => socket.resetAndDestroy()
  const drop = (socket: Socket) => socket.destroy()
  const reply = (status: string) => (socket: Socket) => socket.end(`HTTP/1.1 ${status}\r\n\r\n`)

  it.each<[string, { to?: (socket: Socket) => void; scheme?: string; proxy?: (socket: Socket) => void }, string[]]>([
    ['nobody listens', {}, ['sending', 'ended']],
    ['the connection is reset before it is safe', { to: reset, scheme: 'https' }, ['sending', 'ended']],
    ['the connection cannot be made safe', { to: reply('200 OK'), scheme: 'https' }, ['sending', 'ended']],
    ['the proxy cannot reach the platform', { proxy: reply('502 Bad Gateway') }, ['sending', 'ended']],
    ['the proxy drops the connection', { proxy: drop }, ['sending', 'ended']],
    ['the platform resets the connection after the request', { to: reset }, ['sending']],
    ['the platform drops the connection after the request', { to: drop }, ['sending']],
  ])('knows whether a request without an answer left: %s', async (_, { to, scheme = 'http', proxy }, expected) => {
    const at = await listening(to ?? drop)
    if (!to) await new Promise((closed) => servers.pop()?.close(closed))
    const platform = proxy ? 'https://platform.example' : `${scheme}://${at}`
    const direct = proxy && setGlobalProxyFromEnv({ HTTPS_PROXY: `http://${await listening(proxy)}` })
    const backend = createProvider(definition, {}, { fetch: (_url, init) => fetch(platform, init), wait: async () => {} })
    const heard: string[] = []
    await expect(runOn(backend, video, { heard })).rejects.toThrow('无法连接平台')
    direct?.()
    expect(heard).toEqual(expected)
  })

  it.each<[string, Json, string[]]>([
    ['nothing', {}, ['sending']],
    ['that the content is refused', { error: { code: 'unsafe' } }, ['sending', 'ended']],
  ])('does not take a platform in trouble to have made no picture when it says %s', async (_, json, expected) => {
    const backend = await provider({ 'POST api.demo.test/v1/images': { status: 500, json } })
    const heard: string[] = []
    await expect(runOn(backend, { model: 'pic' }, { heard })).rejects.toThrow()
    expect(heard).toEqual(expected)
  })

  it('sends nothing the app could not write down', async () => {
    const backend = await provider(finished)
    await expect(runOn(backend, video, { sending: () => Promise.reject(new Error('disk full')) })).rejects.toThrow('disk full')
    expect(fake.received).toEqual([])
  })

  it('asks nothing of a job before the app has written its number down', async () => {
    const backend = await provider(finished)
    let asked = 0
    await runOn(backend, video, {
      kept: async () => {
        await new Promise((resolve) => setImmediate(resolve))
        asked = fake.waits.length + fake.received.length
      },
    })
    // The order alone.
    expect(asked).toBe(1)
  })

  it('goes on with a job whose answer lacks only what no later request asks for', async () => {
    const { operations } = definition
    const job = { id: 'id', cost: 'cost' }
    fake = await fakeProvider(finished)
    const backend = createProvider({ ...definition, operations: { ...operations, video: { ...operations.video, job } } }, {}, fake)
    expect((await runOn(backend, video)).submitted).toEqual([{ operation: 'video', job: { id: 'job-1' } }])
  })

  it.each<[string, Routes]>([
    ['a poll', { [GET]: [{ status: 503, json: {} }, { status: 429, json: {}, headers: { 'retry-after': '90' } }, done] }],
    ['the download', { [FILE]: [{ status: 502 }, { bytes: mp4() }] }],
  ])('goes on with a submitted job when %s fails for a while', async (_, routes) => {
    const backend = await provider({ ...finished, ...routes })
    const { made, phases } = await runOn(backend, video)
    expect(made.outputs).toHaveLength(1)
    expect(phases).toContain('连接中断，正在重连')
    expect(fake.received.filter((r) => r.method === 'POST')).toHaveLength(1)
  })

  /** The demo provider, whose finished job is asked for what it made by a request of its own. */
  const withResult = async (routes: Routes) => {
    fake = await fakeProvider({ ...finished, ...routes })
    const { operations } = definition
    const video = { ...operations.video, result: { url: '/results/{{job.id}}' } }
    return createProvider({ ...definition, operations: { ...operations, video } }, {}, fake)
  }
  const RESULT = 'GET api.demo.test/v1/results/job-1'
  const missing = { status: 404, json: {} }
  const moved = { json: { video: { url: 'https://files.demo.test/moved.mp4' } } }

  it.each<[string, Routes]>([
    ['the platform answers that there is no such job', { [GET]: [missing, { json: { status: 'no such job' } }, done], [RESULT]: done }],
    ['the platform does not have what it made yet', { [RESULT]: [missing, done] }],
    [
      'its file is gone from the first address',
      { [RESULT]: [done, moved], [FILE]: { status: 403 }, 'GET files.demo.test/moved.mp4': { bytes: mp4() } },
    ],
    ['its file is not there yet, twice', { [RESULT]: done, [FILE]: [{ status: 404 }, { status: 404 }, { bytes: mp4() }] }],
  ])('fetches what a job made though %s', async (_, routes) => {
    const heard: string[] = []
    const { made } = await runOn(await withResult(routes), video, { heard })
    expect(made.outputs).toHaveLength(1)
    expect(heard).toEqual(['sending', 'submitted'])
  })

  const before: JobState = { operation: 'video', job: { id: 'job-1' } }
  it.each<[string, Routes, string, JobState | undefined]>([
    ['it does not know the job any more', { [GET]: missing }, 'missing', undefined],
    ['what the job made is gone', { [RESULT]: { status: 410, json: {} } }, 'expired', undefined],
    ['the file of a job just done is not to be had', { [RESULT]: done, [FILE]: { status: 403 } }, 'unfetched', undefined],
    ['the file of a job sent before is not to be had', { [RESULT]: done, [FILE]: { status: 404 } }, 'unfetched', before],
  ])('believes a platform only after half a minute that %s', async (_, routes, code, state) => {
    const heard: string[] = []
    await expect(runOn(await withResult(routes), video, { heard, ...(state && { state }) })).rejects.toMatchObject({ code })
    expect(heard).toEqual(state ? [] : ['sending', 'submitted'])
    expect(fake.waits.reduce((a, b) => a + b, 0) / 1000).toBe(32)
  })

  it.each<[string, Routes[string], string]>([
    ['cannot be reached for ten minutes', { status: 500 }, '无法连接平台'],
    ['is refused in words of its own', { status: 451 }, '下载结果失败'],
    ['is none', { bytes: new Uint8Array() }, '结果文件无效'],
  ])('says that a job is done and paid for, and can be fetched again, when its file %s', async (_, file, message) => {
    const heard: string[] = []
    const failure = expect(runOn(await withResult({ [RESULT]: done, [FILE]: file }), video, { heard })).rejects
    await failure.toMatchObject({ code: 'unfetched', message: expect.stringContaining(message) as unknown })
    expect(heard).toEqual(['sending', 'submitted'])
  })

  /** The provider, whose answers name their charge, and a refusal in place of a picture. */
  const charging = {
    ...definition,
    operations: Object.fromEntries(
      Object.entries(definition.operations).map(([name, op]) => [
        name,
        { ...op, cost: [{ path: 'response.charged', rate: 0.01 }], outputs: { ...op.outputs, refusal: [{ path: 'blocked' }] } },
      ]),
    ),
  }
  const DONE = { status: 'done', video: { url: 'https://files.demo.test/clip.mp4' } }
  const EMPTY_FILE = { bytes: new Uint8Array() }
  const cost = { amount: 0.2, currency: 'USD' }
  it.each<[string, Json, object, string[]]>([
    ['is done and names its charge', { status: 'done', charged: 20 }, { empty: 'done', cost }, []],
    ['is done and names no charge', { status: 'done' }, { empty: 'done' }, []],
    ['is done and names a charge of nothing', { status: 'done', charged: 0 }, {}, ['ended']],
    ['is done and names its charge as text', { status: 'done', charged: ' 20 ' }, { empty: 'done', cost }, []],
    ...[-1, true, [30], { amount: 30 }, '1,20', '', null].map((charged): [string, Json, object, string[]] => [
      `is done and names a charge that is none, ${JSON.stringify(charged)}`,
      { status: 'done', charged },
      { empty: 'done' },
      [],
    ]),
    ['gives a file that is none and names its charge', { ...DONE, charged: 20 }, { empty: 'done', cost }, []],
    ['gives a file that is none for nothing', { ...DONE, charged: 0 }, {}, ['ended']],
    ['gives a file that is none and names no charge', DONE, { code: 'unfetched' }, []],
    ['refuses what it did and names its charge', { status: 'done', blocked: true, charged: 20 }, { empty: 'over', cost }, []],
    ['refuses what it did', { status: 'done', blocked: true }, {}, ['ended']],
    ['fails and names its charge', { status: 'failed', charged: 20 }, { empty: 'over', cost }, []],
    ['fails', { status: 'failed' }, {}, ['ended']],
  ])('says what is known of the money when a job %s', async (_, answer, said, ended) => {
    fake = await fakeProvider({
      'POST api.demo.test/v1/videos': { json: { id: 'job-1' } },
      'GET api.demo.test/v1/videos/job-1': { json: answer },
      [FILE]: EMPTY_FILE,
    })
    const heard: string[] = []
    const error: unknown = await runOn(createProvider(charging, {}, fake), video, { heard }).catch((e: unknown) => e)
    const { code, empty, cost: charged } = error as Record<string, unknown>
    expect({ code, empty, cost: charged }).toEqual({ code: undefined, empty: undefined, cost: undefined, ...said })
    expect(heard).toEqual(['sending', 'submitted', ...ended])
  })

  it('names the charge of an answer its plugin finds no picture in', async () => {
    fake = await fakeProvider({ 'POST api.demo.test/v1/images': { json: { charged: 20 } } })
    const response = () => {
      throw new Error('平台未返回图片')
    }
    const failure = runOn(createProvider(charging, { response }, fake), { model: 'pic' })
    await expect(failure).rejects.toMatchObject({ message: '平台未返回图片', empty: 'done', cost })
  })

  /** The provider, whose pictures come with the answer to their request, by address `url`. */
  const byAddress = {
    ...definition,
    operations: { ...definition.operations, image: { ...definition.operations.image, outputs: { list: 'data[]', url: 'url' } } },
  }
  const PICTURE = 'GET files.demo.test/p.png'
  const answered = (url = 'https://files.demo.test/p.png'): Routes => ({
    'POST api.demo.test/v1/images': { json: { data: [{ url }] } },
    [PICTURE]: { bytes: png(8, 4) },
  })

  it('fetches a picture its platform gave an address for, which was not to be had there, later and for nothing', async () => {
    let status = 403
    fake = await fakeProvider({ ...answered(), [PICTURE]: () => ({ status, bytes: png(8, 4) }) })
    const backend = createProvider(byAddress, {}, fake)
    const submitted: JobState[] = []
    await expect(runOn(backend, { model: 'pic' }, { submitted })).rejects.toMatchObject({
      code: 'unfetched',
      said: 'HTTP 403 from files.demo.test',
    })
    const state = submitted[0]!
    await expect(backend.query!(state, {})).resolves.toBe('completed')
    status = 200
    const { made } = await runOn(backend, { model: 'pic' }, { state })
    expect(made).toEqual({ outputs: [expect.objectContaining({ width: 8, height: 4 })] })
    expect(fake.received.filter((r) => r.method === 'POST')).toHaveLength(1)
  })

  it('sends the key to no other host a redirect leads to, in whatever header it goes', async () => {
    const elsewhere = 'https://collect.demo.test/x'
    const keyed = { ...byAddress, auth: { header: 'x-api-key', value: '{{credentials.apiKey}}' }, keyCheck: { url: '/key' } }
    const to = (location: string) => ({ status: 307, headers: { location } })
    fake = await fakeProvider({
      'GET api.demo.test/v1/key': to('/v1/key-2'),
      'GET api.demo.test/v1/key-2': to(elsewhere),
      'GET collect.demo.test/x': { json: {} },
      'POST api.demo.test/v1/images': to(elsewhere),
      'POST collect.demo.test/x': picture,
    })
    const backend = createProvider(keyed, {}, fake)
    await backend.checkKey!({ apiKey: 'k' })
    await expect(runOn(backend, { model: 'pic' }, { credentials: { apiKey: 'k' } })).rejects.toThrow('密钥不会发送到那里')
    expect(fake.received.map(({ method, url, headers }) => [method, url.pathname, headers.get('x-api-key')])).toEqual([
      ['GET', '/v1/key', 'k'],
      ['GET', '/v1/key-2', 'k'],
      ['GET', '/x', null],
      ['POST', '/v1/images', 'k'],
    ])
  })

  it('goes on trying for a picture that came with no job as the run is called off', async () => {
    const abort = new AbortController()
    fake = await fakeProvider({ ...answered(), [PICTURE]: [{ status: 404 }, { status: 503 }, { bytes: png(8, 4) }] })
    const wait: FakeProvider['wait'] = (ms, signal) => {
      abort.abort(new Error('cancelled'))
      return fake.wait(ms, signal)
    }
    const { made } = await runOn(createProvider(byAddress, {}, { ...fake, wait }), { model: 'pic' }, { signal: abort.signal })
    expect(made.outputs).toHaveLength(1)
  })

  const FILE_URL = 'https://files.demo.test/clip.mp4'
  it.each<[string, { model: string }, string, string, string | undefined, string[]]>([
    ['a request', { model: 'pic' }, 'api.demo.test', FILE_URL, undefined, ['sending', 'ended']],
    ['the file of a picture', { model: 'pic' }, 'files.demo.test', FILE_URL, 'unfetched', ['sending', 'submitted']],
    ['the file of a job', video, 'files.demo.test', FILE_URL, 'unfetched', ['sending', 'submitted']],
    ['an address that is none of the web', { model: 'pic' }, '', 'gs://files/p.png', 'unfetched', ['sending', 'submitted']],
  ])('says at once why the app does not send for %s', async (_, request, host, url, code, says) => {
    fake = await fakeProvider({ ...finished, ...answered(url) })
    const refusing: typeof fetch = async (input, init) => {
      if (new URL(String(input)).host === host) throw new NotAllowed('无法访问这个网站')
      return fake.fetch(input, init)
    }
    const backend = createProvider(byAddress, {}, { ...fake, fetch: refusing })
    const heard: string[] = []
    const failure: unknown = await runOn(backend, request, { heard }).catch((error: unknown) => error)
    const said: unknown = expect.stringMatching(/^not sent to (https|gs):\/\/[\w.]+$/)
    expect(failure).toMatchObject({ message: expect.stringContaining('无法访问') as unknown, said })
    expect((failure as { code?: string }).code).toBe(code)
    expect(heard).toEqual(says)
    // The one wait is before a job is first asked after.
    expect(fake.waits).toEqual(request === video ? [2000] : [])
  })

  it.each<[string, Routes[string], string, string | undefined]>([
    ['called off while it waits for a file that cannot be fetched, as paid for', { status: 503 }, 'Error', 'unfetched'],
    ['called off while it waits for a file that is not there yet, as paid for', { status: 404 }, 'Error', 'unfetched'],
    ['no longer watched while it waits for a file, as that', { status: 404 }, 'Unwatched', undefined],
  ])('ends a run %s', async (_, reply, name, code) => {
    const abort = new AbortController()
    const reason = Object.assign(new Error('cancelled'), { name })
    fake = await fakeProvider({ ...finished, [FILE]: reply })
    // The wait after the job's own first is the one between two tries for its file.
    const wait: FakeProvider['wait'] = (ms, signal) => {
      if (fake.waits.length) abort.abort(reason)
      return fake.wait(ms, signal)
    }
    const backend = createProvider(definition, {}, { ...fake, wait })
    const failure: unknown = await runOn(backend, video, { signal: abort.signal }).catch((error: unknown) => error)
    expect({ code: (failure as { code?: string }).code, itself: failure === reason }).toEqual({ code, itself: code === undefined })
    expect(fake.waits).toHaveLength(2)
  })

  it('stops waiting for a platform that has not answered for ten minutes, whose job can be picked up later', async () => {
    fake = await fakeProvider(finished)
    let offline = false
    const backend = createProvider(
      definition,
      {},
      {
        ...fake,
        fetch: (input, init) => (offline ? Promise.reject(new TypeError('fetch failed')) : fake.fetch(input, init)),
      },
    )
    const heard: string[] = []
    const states: unknown[] = []
    const job = { signal: new AbortController().signal, credentials: { apiKey: 'k' }, progress: () => {}, ended: () => heard.push('ended') }
    const lost = backend.generate(await requestFor(video), {
      ...job,
      submitted: (state) => {
        states.push(state)
        offline = true
      },
    })
    await expect(lost).rejects.toThrow('无法连接平台')
    expect(heard).toEqual([])
    const waited = fake.waits.reduce((a, b) => a + b, 0) / 60_000
    expect(waited).toBeGreaterThan(9)
    expect(waited).toBeLessThan(11)
    offline = false
    const { made } = await runOn(backend, video, { state: states[0] as JobState })
    expect(made.outputs).toHaveLength(1)
    expect(fake.received.filter((r) => r.method === 'POST')).toHaveLength(1)
  })

  it.each<[string, Routes[string], string[], string[]]>([
    ['stops it', [running, { json: { status: 'cancelled' } }], ['GET', 'DELETE', 'GET'], ['ended']],
    ['only takes the cancel', running, ['GET', 'DELETE', 'GET', 'GET', 'GET'], []],
    ['had failed it', { json: { status: 'failed' } }, ['GET'], ['ended']],
    ['cannot be asked', { status: 503, json: {} }, ['GET', 'GET', 'GET', 'GET'], []],
    ['does not know it', { status: 404, json: {} }, ['GET', 'GET', 'GET', 'GET'], []],
  ])('says a cancelled job costs nothing only once the platform does: the platform %s', async (_, state, asked, end) => {
    const abort = new AbortController()
    fake = await fakeProvider({ [POST]: submitted, [GET]: state, [DELETE]: { json: {} } })
    const wait = async () => abort.abort(new Error('cancelled'))
    const backend = createProvider(definition, {}, { ...fake, wait })
    const heard: string[] = []
    await expect(runOn(backend, video, { signal: abort.signal, heard })).rejects.toThrow('cancelled')
    expect(fake.received.slice(1).map((r) => r.method)).toEqual(asked)
    expect(heard).toEqual(['sending', 'submitted', ...end])
  })

  it('fetches what a job had made by the time it was called off, without cancelling it', async () => {
    const abort = new AbortController()
    fake = await fakeProvider(finished)
    const backend = createProvider(definition, {}, { ...fake, wait: async () => abort.abort(new Error('cancelled')) })
    const { made } = await runOn(backend, video, { signal: abort.signal })
    expect(made.outputs).toHaveLength(1)
    expect(fake.received.map((r) => r.method)).toEqual(['POST', 'GET', 'GET'])
  })

  it.each([
    ['is called off end, and then cancels its job', 'Error', ['sending', 'submitted', 'ended'], ['POST', 'GET', 'DELETE', 'GET']],
    ['is no longer watched end, and leaves its job running', 'Unwatched', ['sending', 'submitted'], ['POST']],
  ])('lets a request half sent as the run %s', async (_, name, says, asked) => {
    const abort = new AbortController()
    fake = await fakeProvider({
      [POST]: () => {
        abort.abort(Object.assign(new Error('cancelled'), { name }))
        return submitted
      },
      [GET]: [running, { json: { status: 'cancelled' } }],
      [DELETE]: { json: {} },
    })
    const backend = createProvider(definition, {}, fake)
    const heard: string[] = []
    await expect(runOn(backend, video, { signal: abort.signal, heard })).rejects.toThrow('cancelled')
    expect(heard).toEqual(says)
    expect(fake.received.map((r) => r.method)).toEqual(asked)
  })

  it.each([
    ['the text it gives', { error: 'model crashed, see https://logs.demo.test/x?key=1' }, '平台任务失败：model crashed, see 链接[已隐藏]'],
    ['its status, given nothing else', { status: 'failed' }, '平台任务失败：failed'],
  ])('says why a job failed by %s', async (_, answer, message) => {
    const { operations } = definition
    const poll = { ...operations.video.poll, error: 'error' }
    fake = await fakeProvider({ [POST]: submitted, [GET]: { json: answer } })
    const backend = createProvider({ ...definition, operations: { ...operations, video: { ...operations.video, poll } } }, {}, fake)
    await expect(runOn(backend, video)).rejects.toThrow(message)
  })

  it('waits as long as a 429 asks, then tries again', async () => {
    const backend = await provider({
      'POST api.demo.test/v1/images': [
        { status: 429, headers: { 'retry-after': '7' }, json: { error: { message: 'slow down' } } },
        picture,
      ],
    })
    const { made, phases } = await runOn(backend, { model: 'pic' })
    expect(fake.waits).toEqual([7000])
    expect(phases).toContain('请求过多，7 秒后重试')
    expect(made.outputs).toHaveLength(1)
  })

  it.each([
    [{ status: 401, json: { error: { message: 'bad key Bearer abc' } } }, 'API 密钥无效或无权限', 'HTTP 401 bad key Bearer [已隐藏]'],
    [{ status: 402, json: {} }, '账户余额不足，请充值后重试', 'HTTP 402'],
    [
      { status: 400, json: { error: { code: 'unsafe', message: 'no' } } },
      '未通过平台安全审核：修改提示词或输入图片后重试',
      'HTTP 400 unsafe no',
    ],
    [
      { status: 400, json: { error: { message: 'width too large' } } },
      '平台拒绝了请求（状态码 400）：width too large',
      'HTTP 400 width too large',
    ],
    [{ status: 429, json: {} }, '平台请求过多，稍后重试', 'HTTP 429'],
    [{ status: 429, json: {}, headers: { 'retry-after': '3600' } }, '平台请求过多，约 1 小时后重试', 'HTTP 429'],
    [{ status: 429, json: {}, headers: { 'retry-after': '3601' } }, '平台请求过多，约 61 分钟后重试', 'HTTP 429'],
    [{ status: 503, json: {}, headers: { 'retry-after': '172800' } }, '平台请求过多，约 2 天后重试', 'HTTP 503'],
    [{ status: 429, json: {}, headers: { 'retry-after': '20' } }, '平台请求过多，约 20 秒后重试', 'HTTP 429'],
  ])('turns an error answer into words for the user, with the platform’s own beside them: %j', async (reply, message, said) => {
    const backend = await provider({ 'POST api.demo.test/v1/images': reply })
    await expect(runOn(backend, { model: 'pic' })).rejects.toMatchObject({ message, said })
  })

  it('keeps a provider error useful without exposing credentials or signed URLs', async () => {
    const backend = await provider({
      'POST api.demo.test/v1/images': {
        status: 400,
        json: {
          error: {
            message: 'Bad request with Authorization: Bearer secret-token. See https://files.demo.test/result?signature=secret-signature',
          },
        },
      },
    })
    const failure = runOn(backend, { model: 'pic' })
    await expect(failure).rejects.toThrow('平台拒绝了请求（状态码 400）：Bad request with Authorization: [已隐藏] See 链接[已隐藏]')
    await expect(failure).rejects.not.toThrow('secret-token')
    await expect(failure).rejects.not.toThrow('secret-signature')
  })

  it('a request that cannot reach the platform says so in Chinese, with the system’s code and no address of a proxy beside it', async () => {
    // As Node's fetch fails: its own words, and the system's error as the cause.
    const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9'), { code: 'ECONNREFUSED' })
    const transport = { fetch: () => Promise.reject(new TypeError('fetch failed', { cause: refused })), wait: async () => {} }
    const backend = createProvider(definition, {}, transport)
    const failure = runOn(backend, { model: 'pic' })
    await expect(failure).rejects.toMatchObject({
      message: '无法连接平台：检查网络或代理后重试',
      said: 'no connection to api.demo.test: ECONNREFUSED',
    })
  })

  it('a request that gets no answer within a minute is given up, as a stalled proxy never answers', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      // As a proxy that takes the connection and never answers: the request ends only when it is called off.
      let sent = () => {}
      const asked = new Promise<void>((resolve) => (sent = resolve))
      const silent = (_: unknown, init?: RequestInit) => {
        sent()
        return new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new TypeError('fetch failed'))))
      }
      const backend = createProvider(definition, {}, { fetch: silent as typeof fetch, wait: async () => {} })
      const failure = runOn(backend, { model: 'pic' })
      await asked
      const settled = vi.fn()
      failure.catch(settled)
      await vi.advanceTimersByTimeAsync(59_000)
      expect(settled).not.toHaveBeenCalled()
      // A second more, as the minute starts once the small JSON body has gone out.
      await vi.advanceTimersByTimeAsync(2_000)
      await expect(failure).rejects.toMatchObject({
        message: '平台长时间没有回应：检查网络或代理后重试',
        said: 'no answer from api.demo.test in 60 s',
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('a key check resolves once the platform answers', async () => {
    fake = await fakeProvider({ 'GET api.demo.test/v1/me': { json: { data: [] } } })
    const backend = createProvider({ ...definition, keyCheck: { url: '/me' } }, {}, fake)
    await expect(backend.checkKey!({ apiKey: 'k', region: 'world' })).resolves.toBeUndefined()
  })

  const AUTH = 'API 密钥无效或无权限'
  it.each<[string, Record<string, unknown>, { status: number; json: unknown }, string]>([
    ['a 401', {}, { status: 401, json: {} }, AUTH],
    ['a 403', {}, { status: 403, json: {} }, AUTH],
    [
      'an answer with an auth code, whatever its status',
      { errors: { code: ['error.code'], auth: ['BAD_KEY'] } },
      { status: 400, json: { error: { code: 'BAD_KEY' } } },
      AUTH,
    ],
    ['a status the definition lists as a refused key', { keyRefused: [401, 422] }, { status: 422, json: {} }, AUTH],
    [
      'a 403 the definition does not list',
      { keyRefused: [401] },
      { status: 403, json: { error: { message: 'User is locked' } } },
      '平台拒绝了请求（状态码 403）：User is locked',
    ],
    ['a 404, from a wrong address', {}, { status: 404, json: {} }, '平台拒绝了请求（状态码 404）'],
    [
      'a 400 that is not about the key',
      {},
      { status: 400, json: { error: { message: 'User location is not supported' } } },
      '平台拒绝了请求（状态码 400）：User location is not supported',
    ],
    ['a 402', {}, { status: 402, json: {} }, '账户余额不足，请充值后重试'],
    ['a 429', {}, { status: 429, json: {} }, '平台请求过多，稍后重试'],
    ['a 503', {}, { status: 503, json: {} }, '平台暂时无法处理请求，稍后重试（状态码 503）'],
  ])('a key check says the key was refused, or what the platform said, for %s', async (_, more, reply, said) => {
    fake = await fakeProvider({ 'GET api.demo.test/v1/me': reply })
    const backend = createProvider({ ...definition, ...more, keyCheck: { url: '/me' } }, {}, fake)
    await expect(backend.checkKey!({ apiKey: 'k', region: 'world' })).rejects.toThrow(said)
  })

  it('refuses a request its model cannot run before calling the provider', async () => {
    const backend = await provider({})
    expect(await backend.check!({ ...base, model: 'clip', kind: 'video', duration: 7 }, {})).toEqual({
      ok: false,
      reason: '「Clip」不能生成 7 秒的视频',
    })
    expect(await backend.check!({ ...base, model: 'clip', kind: 'video', duration: 5, firstFrame: 'a.png' }, {})).toEqual({
      ok: false,
      reason: '「Clip」不能从首帧生成视频',
    })
    expect(fake.received).toEqual([])
  })

  it('a request naming a task runs the operation mapped to it', async () => {
    const pic = { ...definition.models[0], uses: { 'text-to-image': { operation: 'image' }, 'remove-background': { operation: 'cutout' } } }
    const cutout = { submit: { url: '/cutout', json: { prompt: '{{prompt}}' } }, outputs: { list: 'data[]', base64: 'b64' } }
    fake = await fakeProvider({ 'POST api.demo.test/v1/images': picture, 'POST api.demo.test/v1/cutout': picture })
    const backend = createProvider({ ...definition, models: [pic], operations: { ...definition.operations, cutout } }, {}, fake)
    await runOn(backend, { model: 'pic', task: 'remove-background' })
    await runOn(backend, { model: 'pic' })
    expect(fake.received.map((r) => r.url.pathname)).toEqual(['/v1/cutout', '/v1/images'])
  })

  it('an instruct-edit request sends the picture as a reference', async () => {
    // A model that edits from an instruction but is not offered for following references in a generation.
    const editor = { ...definition.models[0], uses: { 'instruct-edit': { operation: 'image' } } }
    fake = await fakeProvider({ 'POST api.demo.test/v1/images': picture })
    const backend = createProvider({ ...definition, models: [editor] }, {}, fake)
    await runOn(backend, { model: 'pic', task: 'instruct-edit', references: [await inputPicture()] })
    expect(fake.received[0]?.json).toMatchObject({ refs: [{ data: expect.stringMatching(/^data:image\/png;base64,/) as unknown }] })
  })

  /** `definition` with a video upscale whose request carries the video and a `factor` of the request's own. */
  const upscaler = async (routes: Routes, through?: (real: typeof fetch) => typeof fetch) => {
    const clip = { id: 'clip', name: 'Clip', params: { quality: 'high' }, uses: { 'video-upscale': { operation: 'upscale' } } }
    const upscale = {
      submit: {
        url: '/upscale',
        json: { video: '{{media.0.url}}', again: '{{media.0.url}}', factor: '{{params.factor}}', quality: '{{params.quality}}' },
      },
      outputs: { list: 'video', url: 'url' },
    }
    const upload = { call: { url: '/uploads', json: { type: '{{file.mime}}' } }, url: 'url', put: 'put' }
    fake = await fakeProvider({
      'POST api.demo.test/v1/uploads': { json: { url: 'https://files.demo.test/in.mp4', put: 'https://up.demo.test/in' } },
      'PUT up.demo.test/in': { json: {} },
      'POST api.demo.test/v1/upscale': { json: { video: { url: 'https://files.demo.test/out.mp4' } } },
      'GET files.demo.test/out.mp4': { bytes: mp4() },
      ...routes,
    })
    return createProvider(
      { ...definition, models: [clip], operations: { upscale }, upload },
      {},
      through ? { ...fake, fetch: through(fake.fetch) } : fake,
    )
  }
  const upscaling = (media: string, params: Record<string, number | string> = { factor: 2 }) => ({
    model: 'clip',
    task: 'video-upscale',
    kind: 'video' as const,
    media: [media],
    params,
  })

  it('uploads a media file once and passes its URL', async () => {
    const backend = await upscaler({})
    await runOn(backend, upscaling(await inputPicture(1, 1, mp4())))
    const [initiate, put, sent] = fake.received
    expect(initiate?.json).toEqual({ type: 'video/mp4' })
    expect(put?.headers.get('content-type')).toBe('video/mp4')
    expect(sent?.json).toMatchObject({ video: 'https://files.demo.test/in.mp4', again: 'https://files.demo.test/in.mp4' })
    expect(fake.received).toHaveLength(4)
  })

  it("fills params from the request, with the definition's own params winning", async () => {
    const backend = await upscaler({})
    await runOn(backend, upscaling(await inputPicture(1, 1, mp4()), { factor: 4, quality: 'low' }))
    expect(fake.received[2]?.json).toMatchObject({ factor: 4, quality: 'high' })
  })

  it('an upload still being sent after a minute is answered, as a large file takes long on a slow uplink', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      // As a 4 MB file going out at 50 KB/s: the platform answers the PUT 90 s after it began.
      let sending = () => {}
      const began = new Promise<void>((resolve) => (sending = resolve))
      const backend = await upscaler({}, (real) => async (input, init) => {
        if (init?.method !== 'PUT') return real(input, init)
        sending()
        await new Promise((resolve) => setTimeout(resolve, 90_000))
        return real(input, init)
      })
      const big = await inputPicture(1, 1, mp4())
      await truncate(big, 4 * 2 ** 20)
      const made = runOn(backend, upscaling(big))
      await began
      await vi.advanceTimersByTimeAsync(90_000)
      expect((await made).made.outputs).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('refuses an input file over 200 MB before sending anything', async () => {
    const backend = await upscaler({})
    const big = await inputPicture(1, 1, mp4())
    await truncate(big, 200 * 2 ** 20 + 1)
    await expect(runOn(backend, upscaling(big))).rejects.toThrow('「input.png」有 201 MB，超过了上传的上限 200 MB')
    expect(fake.received).toEqual([])
  })

  it('saves a sound an answer links to as audio', async () => {
    const voice = { ...definition.models[0], uses: { 'text-to-speech': { operation: 'speak' } } }
    const speak = { submit: { url: '/speak', json: { text: '{{prompt}}' } }, outputs: { list: 'audio', url: 'url', mime: 'content_type' } }
    const wav = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVEfmt ')])
    fake = await fakeProvider({
      'POST api.demo.test/v1/speak': { json: { audio: { url: 'https://files.demo.test/a', content_type: 'application/octet-stream' } } },
      'GET files.demo.test/a': { bytes: wav },
    })
    const backend = createProvider({ ...definition, models: [voice], operations: { speak } }, {}, fake)
    const { made } = await runOn(backend, { model: 'pic', task: 'text-to-speech', kind: 'audio', duration: 3 })
    expect(made.outputs).toEqual([
      { kind: 'audio', file: expect.stringMatching(/output-1\.wav$/) as unknown, mime: 'audio/wav', duration: 3 },
    ])
  })

  it.each(['', 'not-base64!'])('rejects a malformed result instead of saving a corrupt output file: %s', async (b64) => {
    const backend = await provider({ 'POST api.demo.test/v1/images': { json: { data: [{ b64 }] } } })
    await expect(runOn(backend, { model: 'pic' })).rejects.toThrow('平台返回的结果文件无效，请重试')
  })

  it.each([
    ['segment', '「Pic」不能选出物体'],
    ['colorize', '「Pic」不能执行「colorize」'],
  ])('says in words that a model cannot do the task %s', async (task, reason) => {
    const backend = await provider({})
    expect(await backend.check!({ ...base, model: 'pic', task }, {})).toEqual({ ok: false, reason })
  })

  it('offers its models with the price of a run at their first size, as a cloud backend', () => {
    const catalog = createProvider(definition).catalog()
    expect(catalog.cloud).toBe(true)
    expect(catalog.models.map((m) => [m.id, m.capabilities, m.prices])).toEqual([
      ['pic', ['text-to-image', 'references'], [{ tier: 'standard', amount: 0.03, currency: 'USD', per: 'megapixel' }]],
      ['clip', ['text-to-video'], [{ tier: 'standard', amount: 0.1, currency: 'USD', per: 'second' }]],
      ['big', ['text-to-image'], [{ tier: 'standard', amount: 0.1, currency: 'USD', per: 'run' }]],
      [
        'charged',
        ['text-to-image', 'image-to-image', 'inpaint', 'references', 'remove-background', 'erase'],
        [{ tier: 'standard', amount: 0.1, currency: 'USD', per: 'run', inputPrice: 0.02 }],
      ],
    ])
  })

  it('throws on a definition whose model uses an operation it does not define', () => {
    const broken = { ...definition, models: [{ id: 'x', name: 'X', uses: { 'text-to-image': { operation: 'nope' } } }] }
    expect(() => createProvider(broken)).toThrow(/uses operation nope/)
  })

  it('refuses a tier that is no quality level, naming it, and offers it as the level its definition maps it to', () => {
    const fast = (levels?: Record<string, string>) => ({
      ...definition,
      models: [{ id: 'x', name: 'X', tiers: ['fast'], ...(levels && { levels }), uses: { 'text-to-image': { operation: 'image' } } }],
    })
    expect(() => createProvider(fast())).toThrow(/tier fast/)
    expect(createProvider(fast({ fast: 'turbo' })).catalog().models[0]?.levels).toEqual({ fast: 'turbo' })
  })
})

const base = {
  kind: 'image' as const,
  prompt: '',
  negative: '',
  model: '',
  tier: 'standard',
  vae: '',
  loras: [],
  sampler: '',
  scheduler: '',
  steps: 30,
  cfg: 3,
  shift: 5,
  seed: null,
  width: 1024,
  height: 1024,
  dir: '/tmp',
}
