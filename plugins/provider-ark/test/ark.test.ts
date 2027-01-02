import { afterEach, describe, expect, it } from 'vitest'
import { createProvider } from '@picreation/provider-kit'
import { fakeProvider, inputPicture, mp4, requestFor, runOn, type FakeProvider, type Routes } from '@picreation/provider-kit/testing'
import manifest from '../manifest.json' with { type: 'json' }
import definition from '../provider.json' with { type: 'json' }
import { hooks } from '../host/index.ts'
import image from './fixtures/image.json' with { type: 'json' }
import overdue from './fixtures/overdue.json' with { type: 'json' }
import rateLimit from './fixtures/rate-limit.json' with { type: 'json' }
import sensitiveInput from './fixtures/sensitive-input.json' with { type: 'json' }
import created from './fixtures/task-created.json' with { type: 'json' }
import queued from './fixtures/task-queued.json' with { type: 'json' }
import refused from './fixtures/task-refused.json' with { type: 'json' }
import running from './fixtures/task-running.json' with { type: 'json' }
import succeeded from './fixtures/task-succeeded.json' with { type: 'json' }

const api = 'ark.cn-beijing.volces.com/api/v3'
const images = `POST ${api}/images/generations`
const task = `GET ${api}/contents/generations/tasks/${created.id}`
const tasks: Routes = {
  [`POST ${api}/contents/generations/tasks`]: { json: created },
  [task]: [{ json: queued }, { json: running }, { json: succeeded }],
  'GET ark-content-generation-cn-beijing.tos-cn-beijing.volces.com/doubao-seedance-2-0/video.mp4': { bytes: mp4() },
}
const seedance = { kind: 'video' as const, model: 'doubao-seedance-2-0-260128', width: 1280, height: 720, duration: 5, fps: 24 }

let fake: FakeProvider
const ark = async (routes: Routes) => {
  fake = await fakeProvider(routes)
  return createProvider(definition, hooks, fake)
}
afterEach(() => fake?.close())

describe('Volcengine Ark', () => {
  it.each([
    ['seedream-5-0-pro-editing-guide', 'doubao-seedream-5-0-flash-260915', 'seedream-5.0-flash'],
    ['seedream-5-5', 'doubao-seedream-5-5-261028', 'seedream-5.5'],
    ['seedance-2-0', seedance.model, 'seedance-2.0'],
  ])('offers advice from %s only for its intended model', async (guide, id, identity) => {
    const { models } = (await ark({})).catalog()
    const sheet = manifest.contributes.modelSheets.find(({ facts }) => facts.some(({ url }) => url.includes(guide)))
    expect(models.filter((m) => sheet?.of.some((target) => target.identity === m.identity))).toMatchObject([{ id, identity }])
  })

  it('reports that Seedream takes references without redraw strength', async () => {
    const backend = await ark({})
    expect(backend.catalog().models.find((m) => m.id === 'doubao-seedream-5-0-flash-260915')?.imageInputs).toEqual({
      mode: 'references',
      maxImages: 10,
      strength: false,
    })
  })

  it('makes a Seedream picture from references sent as data URLs, at its price', async () => {
    const backend = await ark({ [images]: { json: image } })
    const [a, b] = [await inputPicture(), await inputPicture()]
    const { made } = await runOn(backend, { model: 'doubao-seedream-5-0-flash-260915', references: [a, b] })
    expect(fake.received[0]?.headers.get('authorization')).toBe('Bearer test-key')
    expect(fake.received[0]?.json).toEqual({
      model: 'doubao-seedream-5-0-flash-260915',
      prompt: 'a lighthouse at dusk',
      size: '1024x1024',
      image: [expect.stringMatching(/^data:image\/png;base64,/) as unknown, expect.stringMatching(/^data:image\/png;base64,/) as unknown],
      response_format: 'b64_json',
      output_format: 'png',
      watermark: false,
    })
    expect(made).toMatchObject({ outputs: [{ kind: 'image' }], cost: { amount: 0.12, currency: 'CNY' } })
  })

  it.each([
    [1024, 1024, 0, false, 0.13],
    [1024, 1024, 10, false, 0.63],
    [1920, 1080, 1, true, 0.23],
    [2048, 2048, 9, true, 0.73],
    // A redraw takes the size of its picture, which no list names.
    [1920, 1440, 0, true, 0.28],
    [3072, 2048, 0, true, 0.57],
  ] as const)('estimates Seedream 5.5 at %i×%i with %i references and base %s as ¥%f', async (width, height, count, base, amount) => {
    const backend = await ark({})
    const request = await requestFor({
      model: 'doubao-seedream-5-5-261028',
      width,
      height,
      references: Array<string>(count).fill('b.png'),
      ...(base && { init: { path: 'a.png', strength: 1 } }),
    })
    expect(await backend.check!(request, {})).toMatchObject({ ok: true, cost: { amount, currency: 'CNY' } })
  })

  it('explains an item error when Ark returns no picture', async () => {
    const backend = await ark({ [images]: { json: { data: [{ error: { code: 'InternalError' } }] } } })
    await expect(runOn(backend, { model: 'doubao-seedream-5-0-flash-260915' })).rejects.toThrow(
      '平台未返回图片：方舟未能生成图片，请修改提示词或稍后重试',
    )
  })

  it('keeps a usable picture when Ark also reports an item error', async () => {
    const backend = await ark({ [images]: { json: { data: [image.data[0], { error: { code: 'InternalError' } }] } } })
    const { made } = await runOn(backend, { model: 'doubao-seedream-5-0-flash-260915' })
    expect(made.outputs).toHaveLength(1)
  })

  it.each([{ data: null }, { data: { error: { code: 'InternalError' } } }])(
    'lets the kit describe a malformed item list: %j',
    async (reply) => {
      const backend = await ark({ [images]: { json: reply } })
      await expect(runOn(backend, { model: 'doubao-seedream-5-0-flash-260915' })).rejects.toThrow('平台没有返回结果')
    },
  )

  it('makes a Seedance video from a first frame as a task, and records the tokens it used', async () => {
    const backend = await ark(tasks)
    const frame = await inputPicture()
    const { made, submitted, phases } = await runOn(backend, { ...seedance, firstFrame: frame, seed: 11 })
    expect(fake.received[0]?.json).toEqual({
      model: 'doubao-seedance-2-0-260128',
      content: [
        { type: 'text', text: 'a lighthouse at dusk' },
        { type: 'image_url', image_url: { url: expect.stringMatching(/^data:image\/png;base64,/) as unknown }, role: 'first_frame' },
      ],
      resolution: '720p',
      ratio: '16:9',
      duration: 5,
      seed: 11,
      watermark: false,
    })
    expect(submitted).toEqual([{ operation: 'video', job: { id: created.id } }])
    expect(phases).toEqual(['提交中', '排队中', '生成中', '下载结果'])
    // 108,000 tokens at ¥46 per million.
    expect(made).toMatchObject({ outputs: [{ kind: 'video', mime: 'video/mp4' }], seed: 11, cost: { amount: 4.968, currency: 'CNY' } })
  })

  it('collects a task after a restart without creating another', async () => {
    const backend = await ark(tasks)
    const { made } = await runOn(backend, seedance, { state: { operation: 'video', job: { id: created.id } } })
    expect(fake.received.every((r) => r.method === 'GET')).toBe(true)
    expect(made.outputs).toHaveLength(1)
  })

  it.each([
    ['a task whose video failed moderation', { [task]: { json: refused } }, '未通过平台安全审核'],
    [
      'a description that failed moderation',
      { [`POST ${api}/contents/generations/tasks`]: { status: 400, json: sensitiveInput } },
      '未通过平台安全审核',
    ],
    ['an overdue account', { [`POST ${api}/contents/generations/tasks`]: { status: 403, json: overdue } }, '账户余额不足'],
    ['a rate limit that does not lift', { [`POST ${api}/contents/generations/tasks`]: { status: 429, json: rateLimit } }, '平台请求过多'],
  ])('reports %s', async (_, routes, message) => {
    const backend = await ark({ ...tasks, ...routes })
    await expect(runOn(backend, seedance)).rejects.toThrow(message)
  })

  // Ark takes a DELETE of a finished task as the wish to delete its video.
  it.each([
    ['cancels a task still in Ark’s queue', { ...queued, status: 'cancelled' }, ['POST', 'GET', 'GET', 'DELETE', 'GET']],
    ['fetches a video finished by then rather than delete it', succeeded, ['POST', 'GET', 'GET', 'GET']],
  ])('%s when the run is called off', async (_, now, methods) => {
    const abort = new AbortController()
    const looks = now === succeeded ? [queued, now] : [queued, queued, now]
    const backend = await ark({
      ...tasks,
      [task]: () => {
        abort.abort(new Error('cancelled'))
        return { json: looks.length > 1 ? looks.shift() : looks[0] }
      },
      [`DELETE ${api}/contents/generations/tasks/${created.id}`]: { json: {} },
    })
    await runOn(backend, seedance, { signal: abort.signal }).catch(() => undefined)
    expect(fake.received.map((r) => r.method)).toEqual(methods)
  })

  it('asks the model list of Ark, which spends nothing, whether it takes a key, and hears a refusal', async () => {
    const backend = await ark({
      'GET ark.cn-beijing.volces.com/api/v3/models': [
        { json: {} },
        {
          status: 401,
          json: { error: { code: 'AuthenticationError', message: 'The API key or AK/SK in the request is missing or invalid.' } },
        },
      ],
    })
    await expect(backend.checkKey!({ apiKey: 'good' })).resolves.toBeUndefined()
    await expect(backend.checkKey!({ apiKey: 'bad' })).rejects.toThrow('API 密钥无效或无权限')
  })
})
