import { readFile } from 'node:fs/promises'
import { afterEach, describe, expect, it } from 'vitest'
import { readManifest, satisfiesCaret, type Backend, type PluginContext } from '@picreation/plugin-api'
import { createProvider } from '@picreation/provider-kit'
import {
  encodePng,
  fakeProvider,
  inputPicture,
  png,
  requestFor,
  runOn,
  type FakeProvider,
  type Routes,
} from '@picreation/provider-kit/testing'
import { activate } from '../host/index.ts'
import manifest from '../manifest.json' with { type: 'json' }
import exhausted from './fixtures/exhausted.json' with { type: 'json' }
import imageBlocked from './fixtures/image-blocked.json' with { type: 'json' }
import image from './fixtures/image.json' with { type: 'json' }
import completed from './fixtures/interaction-completed.json' with { type: 'json' }
import created from './fixtures/interaction-created.json' with { type: 'json' }
import running from './fixtures/interaction-running.json' with { type: 'json' }
import invalidKey from './fixtures/invalid-key.json' with { type: 'json' }

const api = 'generativelanguage.googleapis.com/v1beta'
const generate = `POST ${api}/models/gemini-nano-banana-2.1:generateContent`
const banana = 'gemini-nano-banana-3'
const generate3 = `POST ${api}/models/${banana}:generateContent`
const interaction = `GET ${api}/interactions/${created.id}`

let fake: FakeProvider
const google = async (routes: Routes) => {
  fake = await fakeProvider(routes)
  let backend!: Backend
  activate({
    providers: { define: (definition, hooks) => createProvider(definition, hooks, fake) },
    backends: { register: (registered) => void (backend = registered) },
  } as PluginContext)
  return backend
}
afterEach(() => fake?.close())

describe('Google Gemini', () => {
  it.each([
    ['#hard-mask-editing', banana, 'nano-banana-3'],
    ['/models/gemini-3-pro-image', 'gemini-3-pro-image', 'nano-banana-pro'],
  ])('offers advice from %s only for the corresponding Nano Banana variant', async (guide, id, identity) => {
    const { models } = (await google({})).catalog()
    const sheet = manifest.contributes.modelSheets.find(({ facts }) => facts.some(({ url }) => url.includes(guide)))
    expect(models.filter((m) => sheet?.of.some((target) => target.identity === m.identity))).toMatchObject([{ id, identity }])
  })

  it('loads on the current host but not on a host that would omit the binary mask', () => {
    expect(satisfiesCaret(manifest.engines['@picreation/plugin-api'], '0.7.12')).toBe(false)
    expect(readManifest(manifest)).toMatchObject({ ok: true })
  })

  it('reports that Nano Banana takes references without redraw strength', async () => {
    const backend = await google({})
    expect(backend.catalog().models.find((m) => m.id === 'gemini-nano-banana-2.1')?.imageInputs).toEqual({
      mode: 'references',
      strength: false,
    })
  })

  it('makes a picture with Nano Banana from a description and a reference, and keeps only the picture it answers', async () => {
    const backend = await google({ [generate]: { json: image } })
    const reference = await inputPicture()
    const { made } = await runOn(backend, { model: 'gemini-nano-banana-2.1', width: 1344, height: 768, references: [reference] })
    expect(fake.received[0]?.headers.get('x-goog-api-key')).toBe('test-key')
    expect(fake.received[0]?.json).toEqual({
      contents: [
        {
          role: 'user',
          parts: [
            { text: 'a lighthouse at dusk' },
            { inline_data: { mime_type: 'image/png', data: expect.stringMatching(/^iVBOR/) as unknown } },
          ],
        },
      ],
      generationConfig: { responseModalities: ['IMAGE'], imageConfig: { aspectRatio: '16:9', imageSize: '1K' } },
    })
    expect(made).toMatchObject({ outputs: [{ kind: 'image', mime: 'image/png', width: 16, height: 16 }], cost: { amount: 0.03528 } })
  })

  it.each([
    [352, 2816, '1:8', '1K', 'turbo', 'MINIMAL', 0.0336],
    [2720, 1530, '16:9', '2K', 'standard', 'MEDIUM', 0.0504],
    [4096, 4096, '1:1', '4K', 'high', 'HIGH', 0.1134],
  ] as const)('generates and quotes Nano Banana 3 at %i×%i', async (width, height, aspectRatio, imageSize, tier, thinkingLevel, amount) => {
    const backend = await google({ [generate3]: { json: image } })
    const { made } = await runOn(backend, { model: banana, width, height, tier })
    expect(fake.received[0]?.json).toMatchObject({
      generationConfig: { imageConfig: { aspectRatio, imageSize }, thinkingConfig: { thinkingLevel } },
    })
    expect(made.cost).toEqual({ currency: 'USD', amount })
  })

  it('counts the source toward the 14-image limit before sending anything to Google', async () => {
    const backend = await google({})
    const init = { path: 'source.png', strength: 1 }
    const references = Array.from({ length: 14 }, (_, i) => `reference-${i}.png`)
    await expect(runOn(backend, { model: banana, init, references })).rejects.toThrow('最多接收 14 张图片')
    expect(fake.received).toHaveLength(0)
  })

  it('offers the canvas transparency tool and requests an RGBA edit from the chosen references, without adding a cutout', async () => {
    const backend = await google({ [generate3]: { json: image } })
    expect(backend.catalog().models.find((m) => m.id === banana)?.creative?.transparent).toBe(true)
    const references = [await inputPicture(), await inputPicture()]
    await runOn(backend, { model: banana, references, prompt: 'Make a sticker', creation: { transparent: true } })
    expect(fake.received[0]?.json).toMatchObject({
      contents: [
        { parts: [{ text: 'Make a sticker' }, { inline_data: { mime_type: 'image/png' } }, { inline_data: { mime_type: 'image/png' } }] },
      ],
      generationConfig: { imageConfig: { imageSize: '1K', background: 'TRANSPARENT', aspectRatio: '1:1' } },
    })
  })

  it('keeps intermediate thought images out of the project, including when the final image is refused', async () => {
    const thought = { thought: true, inlineData: { mimeType: 'image/png', data: Buffer.from(png(32, 32)).toString('base64') } }
    const parts = image.candidates[0]!.content.parts
    const backend = await google({
      [generate3]: [
        { json: { candidates: [{ content: { parts: [thought, ...parts] } }] } },
        { json: { candidates: [{ content: { parts: [thought] }, finishReason: 'IMAGE_SAFETY' }] } },
      ],
    })
    const { made } = await runOn(backend, { model: banana })
    expect(made.outputs).toMatchObject([{ width: 16, height: 16 }])
    await expect(runOn(backend, { model: banana })).rejects.toThrow('未通过平台安全审核')
  })

  it('includes text, reasoning and input costs when Google reports separate image tokens', async () => {
    const usageMetadata = {
      promptTokenCount: 100,
      candidatesTokenCount: 1130,
      thoughtsTokenCount: 50,
      candidatesTokensDetails: [
        { modality: 'TEXT', tokenCount: 10 },
        { modality: 'IMAGE', tokenCount: 1120 },
      ],
    }
    const backend = await google({ [generate3]: { json: { ...image, modelVersion: banana, usageMetadata } } })
    const { made } = await runOn(backend, { model: banana })
    expect(made.cost).toEqual({ amount: 0.0342, currency: 'USD' })
  })

  it('does not quote 1K and submit a larger redraw at an unsupported size', async () => {
    const backend = await google({})
    const init = { path: 'base.png', strength: 1 }
    const request = await requestFor({ model: banana, width: 2000, height: 1500, init })
    expect(await backend.check!(request, {})).toMatchObject({ ok: false })
    await expect(runOn(backend, request)).rejects.toThrow('2000×1500')
    expect(fake.received).toHaveLength(0)
  })

  it('sends a binary white-to-edit mask at the 127/128 boundary and preserves the local feathering', async () => {
    const backend = await google({ [generate3]: { json: image } })
    const base = png(512, 512)
    const pixels = new Uint8Array(512 * 512 * 4).fill(255)
    pixels.fill(127, 0, 3)
    pixels.fill(128, 4, 7)
    const feathered = encodePng(pixels, 512, 512)
    pixels.fill(0, 0, 3)
    pixels.fill(255, 4, 7)
    const binary = encodePng(pixels, 512, 512)
    const init = { path: await inputPicture(512, 512, base), strength: 1 }
    const mask = await inputPicture(512, 512, feathered)
    const request = await requestFor({ model: banana, width: 512, height: 512, init, mask })
    expect(await backend.check!(request, {})).toMatchObject({ ok: true, cost: { amount: 0.05376 } })
    await runOn(backend, request)
    expect(fake.received[0]?.json).toMatchObject({
      contents: [
        {
          parts: [
            { text: request.prompt },
            { imageMetadata: { referenceType: 'BASE_IMAGE' }, inline_data: { data: Buffer.from(base).toString('base64') } },
            {
              imageMetadata: { referenceType: 'MASK' },
              inline_data: { mime_type: 'image/png', data: Buffer.from(binary).toString('base64') },
            },
          ],
        },
      ],
    })
    expect(fake.received[0]?.json).toHaveProperty('generationConfig.imageConfig', { imageSize: '2K' })
    expect(await readFile(mask)).toEqual(Buffer.from(feathered))
  })

  it('does not start a paid request when no pixel survives the hard-mask threshold', async () => {
    const backend = await google({ [generate3]: { json: image } })
    const init = { path: await inputPicture(512, 512), strength: 1 }
    const pixels = new Uint8Array(512 * 512 * 4)
    pixels.fill(127, 0, 3)
    const mask = await inputPicture(512, 512, encodePng(pixels, 512, 512))
    const heard: string[] = []
    await expect(runOn(backend, { model: banana, width: 512, height: 512, init, mask }, { heard })).rejects.toThrow('选区')
    expect(heard).toEqual([])
    expect(fake.received).toHaveLength(0)
  })

  it.each([
    [480, 512],
    [4096, 2048],
  ])('refuses a %i×%i masked edit outside the native budget even before a paid request', async (width, height) => {
    const backend = await google({})
    const init = { path: 'base.png', strength: 1 }
    const request = await requestFor({ model: banana, width, height, init, mask: 'mask.png' })
    expect(await backend.check!(request, {})).toMatchObject({ ok: false, reason: expect.stringContaining('蒙版') as unknown })
    await expect(runOn(backend, request)).rejects.toThrow('蒙版')
    expect(fake.received).toHaveLength(0)
  })

  it('extracts the subject of a non-preset photo with native transparency, without cropping to a preset shape', async () => {
    const backend = await google({ [generate3]: { json: image } })
    const request = await requestFor({ model: banana, task: 'remove-background', width: 937, height: 625, prompt: '' })
    expect(await backend.check!(request, {})).toMatchObject({ ok: true, cost: { amount: 0.05208 } })
    const picture = png(937, 625)
    const { made } = await runOn(backend, { ...request, media: [await inputPicture(937, 625, picture)] })
    expect(fake.received[0]?.json).toHaveProperty('generationConfig.imageConfig', { imageSize: '2K', background: 'TRANSPARENT' })
    expect(fake.received[0]?.json).toMatchObject({
      contents: [
        {
          parts: [
            { text: expect.stringMatching(/subject/i) as unknown },
            { inline_data: { data: Buffer.from(picture).toString('base64') } },
          ],
        },
      ],
    })
    expect(made.cost?.amount).toBe(0.05208)
  })

  it.each(['gemini-3-pro-image', 'gemini-nano-banana-2.1'])('does not send a hard mask to %s', async (model) => {
    const backend = await google({})
    const request = await requestFor({ model, init: { path: 'base.png', strength: 1 }, mask: 'mask.png' })
    expect(await backend.check!(request, {})).toMatchObject({ ok: false })
    expect(fake.received).toHaveLength(0)
  })

  it('reports a description the safety filter blocked', async () => {
    const backend = await google({ [generate]: { json: imageBlocked } })
    await expect(runOn(backend, { model: 'gemini-nano-banana-2.1' })).rejects.toThrow('未通过平台安全审核')
  })

  it.each([
    ['prompt feedback', { promptFeedback: { blockReason: 'PROHIBITED_CONTENT' } }, '未通过平台安全审核'],
    ['the token limit', { candidates: [{ finishReason: 'MAX_TOKENS' }] }, '平台未返回图片：输出达到长度上限，请缩短提示词后重试'],
    ['an image generation failure', { candidates: [{ finishReason: 'IMAGE_OTHER' }] }, '平台未返回图片：模型未能生成图片，请稍后重试'],
  ])('explains why an image response with no picture ended: %s', async (_, reply, message) => {
    const backend = await google({ [generate]: { json: reply } })
    await expect(runOn(backend, { model: 'gemini-nano-banana-2.1' })).rejects.toThrow(message)
  })

  it.each([{ candidates: { finishReason: 'MAX_TOKENS' } }, { candidates: [null, { content: { parts: {} } }] }])(
    'lets the kit describe malformed candidates without leaking a TypeError: %j',
    async (reply) => {
      const backend = await google({ [generate]: { json: reply } })
      await expect(runOn(backend, { model: 'gemini-nano-banana-2.1' })).rejects.toThrow('平台没有返回结果')
    },
  )

  it('makes a video between a first and last frame as a background interaction, and collects it after a restart', async () => {
    const backend = await google({
      [`POST ${api}/interactions`]: { json: created },
      [interaction]: [{ json: running }, { json: completed }],
    })
    const frame = await inputPicture()
    const video = { kind: 'video' as const, model: 'gemini-omni-1.2-flash', width: 1280, height: 720, duration: 8, fps: 24 }
    const first = await runOn(backend, { ...video, firstFrame: frame, lastFrame: frame })
    expect(fake.received[0]?.json).toMatchObject({
      model: 'gemini-omni-1.2-flash',
      input: [
        { type: 'image', mime_type: 'image/png' },
        { type: 'image', mime_type: 'image/png' },
        { type: 'text', text: 'The first image is the first frame of the video and the second image is its last frame.' },
        { type: 'text', text: 'a lighthouse at dusk' },
      ],
      response_format: { type: 'video', aspect_ratio: '16:9', resolution: '720p', duration: '8s' },
      background: true,
    })
    expect(first.submitted).toEqual([{ operation: 'video', job: { id: created.id } }])
    expect(first.made).toMatchObject({ outputs: [{ kind: 'video', mime: 'video/mp4', duration: 8 }], cost: { amount: 0.56336 } })

    const again = await runOn(backend, video, { state: first.submitted[0] })
    expect(fake.received.filter((r) => r.method === 'POST')).toHaveLength(1)
    expect(again.made.outputs).toHaveLength(1)
  })

  it('says the key is wrong when Google answers API_KEY_INVALID, which comes as a 400', async () => {
    const backend = await google({ [generate]: { status: 400, json: invalidKey } })
    await expect(runOn(backend, { model: 'gemini-nano-banana-2.1' })).rejects.toThrow('API 密钥无效或无权限')
  })

  it('backs off and tries again when the quota per minute is used up', async () => {
    const backend = await google({ [generate]: [{ status: 429, json: exhausted }, { status: 429, json: exhausted }, { json: image }] })
    await runOn(backend, { model: 'gemini-nano-banana-2.1' })
    expect(fake.waits).toEqual([1000, 2000])
  })

  it('asks the model list of Gemini, which spends nothing, whether it takes a key, and hears a refusal', async () => {
    const backend = await google({
      'GET generativelanguage.googleapis.com/v1beta/models': [
        { json: {} },
        {
          status: 400,
          json: {
            error: {
              code: 400,
              status: 'INVALID_ARGUMENT',
              message: 'API key not valid. Please pass a valid API key.',
              details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID' }],
            },
          },
        },
      ],
    })
    await expect(backend.checkKey!({ apiKey: 'good' })).resolves.toBeUndefined()
    await expect(backend.checkKey!({ apiKey: 'bad' })).rejects.toThrow('API 密钥无效或无权限')
  })

  it('does not take the 400 Gemini answers from a country it does not serve as the key refused', async () => {
    const where = 'User location is not supported for the API use.'
    const backend = await google({
      'GET generativelanguage.googleapis.com/v1beta/models': {
        status: 400,
        json: { error: { code: 400, status: 'FAILED_PRECONDITION', message: where } },
      },
    })
    await expect(backend.checkKey!({ apiKey: 'good' })).rejects.toThrow(where)
  })
})
