import { afterEach, describe, expect, it } from 'vitest'
import { createProvider } from '@picreation/provider-kit'
import {
  decodePng,
  encodePng,
  fakeProvider,
  inputPicture,
  requestFor,
  runOn,
  type FakeProvider,
  type Routes,
} from '@picreation/provider-kit/testing'
import manifest from '../manifest.json' with { type: 'json' }
import definition from '../provider.json' with { type: 'json' }
import creditExhausted from './fixtures/credit-exhausted.json' with { type: 'json' }
import edit from './fixtures/edit.json' with { type: 'json' }
import generation from './fixtures/generation.json' with { type: 'json' }
import invalidKey from './fixtures/invalid-key.json' with { type: 'json' }
import moderationBlocked from './fixtures/moderation-blocked.json' with { type: 'json' }
import rateLimit from './fixtures/rate-limit.json' with { type: 'json' }

let fake: FakeProvider
const openai = async (routes: Routes) => {
  fake = await fakeProvider(routes)
  return createProvider(definition, {}, fake)
}
afterEach(() => fake?.close())

const model = 'gpt-image-2.6-flare'

describe('OpenAI', () => {
  it('keeps the Flare speed recommendation off Sunburst', async () => {
    const { models } = (await openai({})).catalog()
    const sheet = manifest.contributes.modelSheets.find(({ facts }) => facts.some(({ text }) => text.includes('Flare')))
    expect(models.filter((m) => sheet?.of.some((target) => target.identity === m.identity))).toMatchObject([
      { id: model, identity: 'gpt-image-2.6-flare' },
    ])
  })

  it('reports that GPT Image takes references without redraw strength', async () => {
    const backend = await openai({})
    expect(backend.catalog().models.find((m) => m.id === model)?.imageInputs).toEqual({
      mode: 'references',
      maxImages: 16,
      strength: false,
    })
  })

  it('makes a picture in one call and records what its tokens cost', async () => {
    const backend = await openai({ 'POST api.openai.com/v1/images/generations': { json: generation } })
    const { made } = await runOn(backend, { model, tier: 'low' })
    expect(fake.received[0]?.headers.get('authorization')).toBe('Bearer test-key')
    expect(fake.received[0]?.json).toEqual({
      model,
      prompt: 'a lighthouse at dusk',
      size: '1024x1024',
      quality: 'low',
      n: 1,
      output_format: 'png',
    })
    expect(made.outputs).toMatchObject([{ kind: 'image', mime: 'image/png', width: 16, height: 16 }])
    // 50 text tokens at $5/M and 272 output tokens at $30/M.
    expect(made.cost).toEqual({ amount: 0.00841, currency: 'USD' })
  })

  it.each([
    ['low', 1024, 0, 0.02472],
    ['medium', 1536, 0, 0.03396],
    // An edit leaves the size to OpenAI, so it counts as the dearest one offered.
    ['medium', 1536, 2, 0.06807],
  ])('estimates a %s run %i wide with %i input pictures as $%f', async (tier, width, count, amount) => {
    const backend = await openai({})
    const references = Array<string>(count).fill('a.png')
    const request = await requestFor({ model, tier, width, height: 1024, ...(count ? { references } : {}) })
    expect(await backend.check!(request, {})).toMatchObject({ ok: true, cost: { amount, currency: 'USD' } })
  })

  it.each([
    ['complete usage', edit.usage, 0.04148],
    ['zero image tokens', { ...edit.usage, input_tokens_details: { image_tokens: 0, text_tokens: 40 } }, 0.03188],
    ['only output tokens', { output_tokens: 1056 }, 0.05577],
    ['a partial charge larger than the estimate', { output_tokens: 2000 }, 0.06],
    ['no image token count', { ...edit.usage, input_tokens_details: { text_tokens: 40 } }, 0.05577],
    ['no text token count', { ...edit.usage, input_tokens_details: { image_tokens: 1200 } }, 0.05577],
    ['no output count', { input_tokens_details: edit.usage.input_tokens_details }, 0.05577],
  ])('records the cost of an edit with %s', async (_, usage, amount) => {
    const backend = await openai({ 'POST api.openai.com/v1/images/edits': { json: { ...edit, usage } } })
    const { made } = await runOn(backend, { model, tier: 'medium', references: [await inputPicture()] })
    expect(made.cost).toEqual({ amount, currency: 'USD' })
  })

  it('keeps a reported charge when an edit returns no picture', async () => {
    const json = { ...edit, data: [], usage: { output_tokens: 1056 } }
    const backend = await openai({ 'POST api.openai.com/v1/images/edits': { json } })
    await expect(runOn(backend, { model, tier: 'medium', references: [await inputPicture()] })).rejects.toMatchObject({
      cost: { amount: 0.03168, currency: 'USD' },
    })
  })

  it('redraws within a mask, sent as a PNG that is transparent where the picture changes', async () => {
    const backend = await openai({ 'POST api.openai.com/v1/images/edits': { json: edit } })
    const mask = new Uint8Array(4 * 4 * 4)
    for (let i = 0; i < 16; i++) mask.set(i < 8 ? [255, 255, 255, 255] : [0, 0, 0, 255], i * 4)
    const [init, maskFile] = [await inputPicture(4, 4), await inputPicture(4, 4, encodePng(mask, 4, 4))]
    await runOn(backend, { model, tier: 'medium', init: { path: init, strength: 1 }, mask: maskFile })
    const form = fake.received[0]?.form
    expect(form?.getAll('image[]').map((f) => (f as File).name)).toEqual(['input.png'])
    expect(form?.get('size')).toBe('auto')
    const sent = decodePng(new Uint8Array(await (form?.get('mask') as File).arrayBuffer()))
    expect([sent.rgba[3], sent.rgba[15 * 4 + 3]]).toEqual([0, 255])
  })

  it.each([
    ['a refusal by the safety system', 400, moderationBlocked, '未通过平台安全审核'],
    ['an account out of credit, which also comes as a 429', 429, creditExhausted, '账户余额不足'],
    ['a wrong key', 401, invalidKey, 'API 密钥无效或无权限'],
  ])('reports %s', async (_, status, json, message) => {
    const backend = await openai({ 'POST api.openai.com/v1/images/generations': { status, json } })
    await expect(runOn(backend, { model })).rejects.toThrow(message)
    expect(fake.received).toHaveLength(1)
  })

  it('waits out a rate limit for as long as Retry-After says', async () => {
    const backend = await openai({
      'POST api.openai.com/v1/images/generations': [
        { status: 429, headers: { 'retry-after': '20' }, json: rateLimit },
        { json: generation },
      ],
    })
    const { made } = await runOn(backend, { model })
    expect(fake.waits).toEqual([20_000])
    expect(made.outputs).toHaveLength(1)
  })

  it('asks the model list of OpenAI, which spends nothing, whether it takes a key, and hears a refusal', async () => {
    const backend = await openai({
      'GET api.openai.com/v1/models': [
        { json: {} },
        { status: 401, json: { error: { code: 'invalid_api_key', message: 'Incorrect API key provided.' } } },
      ],
    })
    await expect(backend.checkKey!({ apiKey: 'good' })).resolves.toBeUndefined()
    await expect(backend.checkKey!({ apiKey: 'bad' })).rejects.toThrow('API 密钥无效或无权限')
  })

  // A restricted key scoped to images may make pictures without reading the model list.
  it.each([401, 403])('does not take a restricted key that may not read the model list as refused (%i)', async (status) => {
    const missing = 'You have insufficient permissions for this operation. Missing scopes: api.model.read.'
    const backend = await openai({ 'GET api.openai.com/v1/models': { status, json: { error: missing } } })
    const refusal = backend.checkKey!({ apiKey: 'sk-proj-restricted' })
    await expect(refusal).rejects.toThrow(missing)
    await expect(refusal).rejects.not.toThrow('API 密钥无效或无权限')
  })
})
