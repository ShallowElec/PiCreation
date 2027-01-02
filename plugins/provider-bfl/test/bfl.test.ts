import { afterEach, describe, expect, it } from 'vitest'
import { readManifest } from '@picreation/plugin-api'
import { createProvider } from '@picreation/provider-kit'
import { fakeProvider, inputPicture, png, requestFor, runOn, type FakeProvider, type Routes } from '@picreation/provider-kit/testing'
import manifest from '../manifest.json' with { type: 'json' }
import definition from '../provider.json' with { type: 'json' }
import credits from './fixtures/credits.json' with { type: 'json' }
import moderated from './fixtures/moderated.json' with { type: 'json' }
import pending from './fixtures/pending.json' with { type: 'json' }
import ready from './fixtures/ready.json' with { type: 'json' }
import submit from './fixtures/submit.json' with { type: 'json' }
import validation from './fixtures/validation.json' with { type: 'json' }

const poll = 'GET api.us1.bfl.ai/v1/get_result'
const job = (endpoint: string, host = 'api.bfl.ai'): Routes => ({
  [`POST ${host}/v1/${endpoint}`]: { json: submit },
  [poll]: [{ json: pending }, { json: ready }],
  'GET delivery-us1.bfl.ai/results/ab/cd/sample.png': { bytes: png(1024, 1024) },
})

let fake: FakeProvider
const bfl = async (routes: Routes) => {
  fake = await fakeProvider(routes)
  return createProvider(definition, {}, fake)
}
afterEach(() => fake?.close())

describe('Black Forest Labs', () => {
  it('offers the brand colour guide for FLUX.2 pro, not the FLUX.1 models', async () => {
    const { models } = (await bfl({})).catalog()
    const sheet = manifest.contributes.modelSheets.find(({ facts }) => facts.some(({ text }) => /#[0-9a-f]{6}/i.test(text)))
    expect(models.filter((m) => sheet?.of.some((target) => target.identity === m.identity))).toMatchObject([
      { id: 'flux-2-pro', identity: 'flux-2-pro' },
    ])
  })

  it('submits a FLUX.2 picture, polls the address it answers until ready, and records the credits it cost', async () => {
    const backend = await bfl(job('flux-2-pro'))
    const { made, submitted } = await runOn(backend, { model: 'flux-2-pro', seed: 3 })
    expect(fake.received[0]?.headers.get('x-key')).toBe('test-key')
    expect(fake.received[0]?.json).toEqual({ prompt: 'a lighthouse at dusk', seed: 3, width: 1024, height: 1024, output_format: 'png' })
    expect(submitted).toEqual([{ operation: 'flux', job: { id: submit.id, polling: submit.polling_url, cost: 4 } }])
    expect(fake.received[1]?.url.searchParams.get('id')).toBe(submit.id)
    expect(fake.received[1]?.headers.get('x-key')).toBe('test-key')
    expect(made).toMatchObject({ outputs: [{ kind: 'image', width: 1024, height: 1024 }], cost: { amount: 0.04, currency: 'USD' } })
  })

  it('picks a job up from its polling address after a restart', async () => {
    const backend = await bfl(job('flux-pro-1.1'))
    const state = { operation: 'flux', job: { id: submit.id, polling: submit.polling_url } }
    const { made } = await runOn(backend, { model: 'flux-pro-1.1' }, { state })
    expect(fake.received.map((r) => r.method)).toEqual(['GET', 'GET', 'GET'])
    // Without a cost in the kept state none is said, and the app goes by the price the job was sent at.
    expect(made.outputs).toHaveLength(1)
    expect(made.cost).toBeUndefined()
  })

  it('sends Fill the picture and the mask as base64, white where it draws again', async () => {
    const backend = await bfl(job('flux-pro-1.0-fill'))
    const [init, mask] = [await inputPicture(), await inputPicture()]
    await runOn(backend, { model: 'flux-pro-1.0-fill', init: { path: init, strength: 1 }, mask })
    expect(fake.received[0]?.json).toMatchObject({
      image: expect.stringMatching(/^iVBOR/) as unknown,
      mask: expect.stringMatching(/^iVBOR/) as unknown,
    })
  })

  it.each([
    ['FLUX.2 [pro], at the size asked', 'flux-2-pro', { width: 1344, height: 768 }],
    ['Kontext [pro], at the shape asked', 'flux-kontext-pro', { aspect_ratio: '16:9' }],
  ])('edits a picture by an instruction with %s, sending it as the input image', async (_, model, size) => {
    const backend = await bfl(job(model))
    await runOn(backend, { model, task: 'instruct-edit', width: 1344, height: 768, seed: 3, references: [await inputPicture()] })
    expect(fake.received[0]?.json).toEqual({
      prompt: 'a lighthouse at dusk',
      seed: 3,
      input_image: expect.stringMatching(/^iVBOR/) as unknown,
      ...size,
      output_format: 'png',
    })
  })

  it('refuses a second source picture for Kontext before it checks or submits a paid run', async () => {
    const backend = await bfl({})
    expect(backend.catalog().models.find((m) => m.id === 'flux-kontext-pro')?.imageInputs).toEqual({
      mode: 'source',
      maxImages: 1,
      strength: false,
    })
    const references = [await inputPicture(), await inputPicture()]
    const request = await requestFor({ model: 'flux-kontext-pro', references })
    await expect(backend.check!(request, {})).resolves.toEqual({ ok: false, reason: '「FLUX.1 Kontext [pro]」最多接收 1 张图片' })
    const init = await inputPicture()
    const mixed = await requestFor({ model: 'flux-kontext-pro', init: { path: init, strength: 1 }, references: [references[0]!] })
    await expect(backend.check!(mixed, {})).resolves.toEqual({ ok: false, reason: '「FLUX.1 Kontext [pro]」最多接收 1 张图片' })
    await expect(runOn(backend, { model: 'flux-kontext-pro', references })).rejects.toThrow('「FLUX.1 Kontext [pro]」最多接收 1 张图片')
    expect(fake.received).toEqual([])
  })

  it.each([
    ['1 MP', 1024, 1024, 0.045],
    ['4 MP', 2048, 2048, 0.135],
  ])('estimates a FLUX.2 [pro] instruct edit of %s with its input picture at the output size', async (_, width, height, amount) => {
    const backend = await bfl({})
    const request = await requestFor({ model: 'flux-2-pro', task: 'instruct-edit', width, height, references: [await inputPicture()] })
    expect(await backend.check!(request, {})).toMatchObject({ ok: true, cost: { amount, currency: 'USD' } })
  })

  it('asks for the region as a choice of the regions it has an address for, the default first', () => {
    const read = readManifest(manifest)
    const region = read.ok ? read.manifest.contributes?.credentials?.['region'] : undefined
    expect(region?.type === 'choice' && region.options.map((o) => o.value)).toEqual(Object.keys(definition.baseUrl))
  })

  it('sends requests to the region the credentials name', async () => {
    const backend = await bfl(job('flux-pro-1.1', 'api.eu.bfl.ai'))
    await runOn(backend, { model: 'flux-pro-1.1' }, { credentials: { apiKey: 'k', region: 'eu' } })
    expect(fake.received[0]?.url.host).toBe('api.eu.bfl.ai')
  })

  it.each([
    ['a moderated result', { [poll]: { json: moderated } }, '未通过平台安全审核'],
    ['no credits left', { 'POST api.bfl.ai/v1/flux-pro-1.1': { status: 402, json: { detail: 'Insufficient credits' } } }, '账户余额不足'],
    [
      'a request it does not take',
      { 'POST api.bfl.ai/v1/flux-pro-1.1': { status: 422, json: validation } },
      '平台拒绝了请求（状态码 422）：Input should be less than or equal to 1440',
    ],
  ])('reports %s', async (_, routes, message) => {
    const backend = await bfl({ ...job('flux-pro-1.1'), ...routes })
    await expect(runOn(backend, { model: 'flux-pro-1.1' })).rejects.toThrow(message)
  })

  it('does not take a job Black Forest Labs no longer finds to have cost nothing', async () => {
    const backend = await bfl({ ...job('flux-pro-1.1'), [poll]: { json: { id: submit.id, status: 'Task not found', result: null } } })
    const heard: string[] = []
    await expect(runOn(backend, { model: 'flux-pro-1.1' }, { heard })).rejects.toMatchObject({ code: 'missing' })
    expect(heard).toEqual(['sending', 'submitted'])
  })

  it('tells the balance in dollars from the credits left', async () => {
    const backend = await bfl({ 'GET api.bfl.ai/v1/credits': { json: credits } })
    expect(await backend.balance!({ apiKey: 'k' })).toEqual({ amount: 12.5, currency: 'USD' })
  })

  it('takes the 422 it answers a malformed key with as the key refused', async () => {
    const backend = await bfl({ 'GET api.bfl.ai/v1/credits': { status: 422, json: { detail: 'Invalid API key format' } } })
    await expect(backend.balance!({ apiKey: 'sk-invalid-test-key' })).rejects.toThrow('API 密钥无效或无权限')
  })
})
