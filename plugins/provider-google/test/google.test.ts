import { afterEach, describe, expect, it } from 'vitest'
import { createProvider } from '@picreation/provider-kit'
import { fakeProvider, inputPicture, runOn, type FakeProvider, type Routes } from '@picreation/provider-kit/testing'
import definition from '../provider.json' with { type: 'json' }
import { hooks } from '../host/index.ts'
import exhausted from './fixtures/exhausted.json' with { type: 'json' }
import imageBlocked from './fixtures/image-blocked.json' with { type: 'json' }
import image from './fixtures/image.json' with { type: 'json' }
import completed from './fixtures/interaction-completed.json' with { type: 'json' }
import created from './fixtures/interaction-created.json' with { type: 'json' }
import running from './fixtures/interaction-running.json' with { type: 'json' }
import invalidKey from './fixtures/invalid-key.json' with { type: 'json' }

const api = 'generativelanguage.googleapis.com/v1beta'
const generate = `POST ${api}/models/gemini-nano-banana-2.1:generateContent`
const interaction = `GET ${api}/interactions/${created.id}`

let fake: FakeProvider
const google = async (routes: Routes) => {
  fake = await fakeProvider(routes)
  return createProvider(definition, hooks, fake)
}
afterEach(() => fake?.close())

describe('Google Gemini', () => {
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
    expect(made).toMatchObject({ outputs: [{ kind: 'image', mime: 'image/png', width: 16, height: 16 }], cost: { amount: 0.0336 } })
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
    expect(first.made).toMatchObject({ outputs: [{ kind: 'video', mime: 'video/mp4', duration: 8 }], cost: { amount: 0.56 } })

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
