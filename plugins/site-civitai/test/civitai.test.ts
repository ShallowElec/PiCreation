import { readSite } from '@picreation/plugin-api'
import { isDownloadStart, onHosts } from '@picreation/kernel/shared/sites'
import { lookupStep, matchPage, step } from '@picreation/kernel/sites/kit'
import { describe, expect, it } from 'vitest'
import manifest from '../manifest.json' with { type: 'json' }
import json from '../sites/civitai.json' with { type: 'json' }
import blindboxImages from './fixtures/civitai-blindbox-images.json' with { type: 'json' }
import blindbox from './fixtures/civitai-blindbox.json' with { type: 'json' }
import dreamShaperImages from './fixtures/civitai-dreamshaper-images.json' with { type: 'json' }
import meinaMix from './fixtures/civitai-meinamix.json' with { type: 'json' }
import realisticVision from './fixtures/civitai-realistic-vision.json' with { type: 'json' }

const read = readSite(json)
if (!read.ok) throw new Error(read.reason)
const rule = read.site
const BLINDBOX = 'https://civitai.com/models/25995/blindbox'
const BLINDBOX_SHA = '525491e6289d1912839c0bb5e3c3c390fead13c46cdd435c1b6a6ab3ea9ac14f'

/** The offer the rule makes on `page` when the model API answers `answer` and the images API `images`. */
async function offerOn(page: string, answer: unknown, images: unknown = { items: [] }) {
  const match = matchPage([rule], page)
  if (!match) throw new Error(`${page} is no model page`)
  const next = await step(rule, match, { model: { status: 200, body: answer }, images: { status: 200, body: images } })
  if (!('offer' in next)) throw new Error(`no offer on ${page}`)
  return next.offer
}

/** Blindbox with its one version changed. */
const blindboxWith = (version: object) => ({ ...blindbox, modelVersions: [{ ...blindbox.modelVersions[0]!, ...version }] })

describe('Civitai', () => {
  it('links the page its token is made on once, as the page its rule sends to, not in the description too', () => {
    const { token } = manifest.contributes.credentials
    expect(token.getKeyUrl).toBe(json.auth.help)
    expect(token.description).not.toMatch(/https?:/)
  })

  it.each([
    ['https://civitai.com/models/120096/pixel-art-xl?modelVersionId=135931', 'https://civitai.com/api/v1/models/120096'],
    ['https://civitai.com/models/120096', 'https://civitai.com/api/v1/models/120096'],
    ['https://civitai.com/models', null],
    ['https://civitai.com/images/1234567', null],
    ['https://civitai.com.example.org/models/120096', null],
  ])('recognises model pages: %s asks %s', async (page, api) => {
    const match = matchPage([rule], page)
    expect(match && (await step(rule, match, {}))).toEqual(api && { fetch: [{ name: 'model', url: api }] })
  })

  it.each([
    ['https://b2.civitai.com/file/x.safetensors', true],
    ['https://accounts.google.com/o/oauth2', true],
    ['https://example.com/', false],
  ])('keeps its window on its own hosts and those it signs in through: %s: %s', (url, on) => {
    expect(onHosts(url, [...rule.hosts, ...(rule.signIn ?? [])])).toBe(on)
  })

  it.each([
    ['https://civitai.com/api/download/models/135931?fileId=99321', true],
    ['https://civitai.com/api/v1/models/120096', false],
    ['https://accounts.google.com/api/download/x', false],
  ])('lets only a file address redirect off the site: %s is a download: %s', (url, download) => {
    expect(isDownloadStart(rule, url)).toBe(download)
  })

  it('offers a version’s files with their lower-case SHA-256, its trigger words and where it came from', async () => {
    const offer = await offerOn(BLINDBOX, blindbox)
    expect(offer).toMatchObject({
      site: 'civitai',
      page: 'https://civitai.com/models/25995?modelVersionId=32988',
      version: '32988',
      card: { name: 'blindbox/大概是盲盒 blindbox_v1_mix', triggerWords: ['full body, chibi'], notes: '基础模型：SD 1.5' },
    })
    expect(offer.files).toEqual([
      {
        id: expect.any(String),
        name: 'blindbox_v1_mix.safetensors',
        url: 'https://civitai.com/api/download/models/32988?fileId=27171',
        path: 'civitai/25995/32988/blindbox_v1_mix.safetensors',
        sha256: '525491e6289d1912839c0bb5e3c3c390fead13c46cdd435c1b6a6ab3ea9ac14f',
        kind: 'lora',
        ref: { modelId: '25995', versionId: '32988' },
      },
    ])
  })

  it.each([
    ['the version the page names', '?modelVersionId=130072', 'Realistic Vision V6.0 B1 V5.1 (VAE)', 4],
    ['the newest version when the page names none', '', 'Realistic Vision V6.0 B1 V5.1 Hyper (VAE)', 2],
    ['the newest version when the page names one it does not have', '?modelVersionId=1', 'Realistic Vision V6.0 B1 V5.1 Hyper (VAE)', 2],
  ])('offers the files of %s', async (_, query, name, files) => {
    const offer = await offerOn(`https://civitai.com/models/4201/realistic-vision-v60-b1${query}`, realisticVision)
    expect(offer.card.name).toBe(name)
    expect(offer.files).toHaveLength(files)
  })

  it.each([
    ['a LoRA', blindbox, [['blindbox_v1_mix.safetensors', 'lora']]],
    [
      'a checkpoint with its VAE',
      meinaMix,
      [
        ['Meina V12.safetensors', 'model'],
        ['kl-f8-anime2.safetensors', 'vae'],
      ],
    ],
    [
      'a file that is neither the model nor a VAE',
      blindboxWith({ files: [{ ...blindbox.modelVersions[0]!.files[0]!, type: 'Training Data' }] }),
      [['blindbox_v1_mix.safetensors', undefined]],
    ],
  ])('takes each file’s kind from its type and the model’s type: %s', async (_, answer, kinds) => {
    const offer = await offerOn(BLINDBOX, answer)
    expect(offer.files.map((f) => [f.name, f.kind])).toEqual(kinds)
  })

  it.each([
    [
      'the first safe picture, past a less safe one',
      realisticVision,
      'https://image.civitai.com/xG1nkqKTMzGDvpLrqFT7WA/1c65dc07-2e32-4e76-a0b7-458c450ff1ae/original=true/12221824.jpeg',
    ],
    ['no picture rated above safe', blindboxWith({ images: [{ ...blindbox.modelVersions[0]!.images[0]!, nsfwLevel: 4 }] }), undefined],
    ['no picture not yet rated', blindboxWith({ images: [{ ...blindbox.modelVersions[0]!.images[0]!, nsfwLevel: 0 }] }), undefined],
    [
      'no picture without a rating',
      blindboxWith({ images: [{ url: blindbox.modelVersions[0]!.images[0]!.url, type: 'image' }] }),
      undefined,
    ],
    ['no video', blindboxWith({ images: [{ ...blindbox.modelVersions[0]!.images[0]!, type: 'video' }] }), undefined],
  ])('uses only a safe picture as cover: %s', async (_, answer, cover) => {
    const offer = await offerOn('https://civitai.com/models/1', answer)
    expect(offer.card.cover).toBe(cover)
  })

  it.each([
    ['SD 1.5', 'sd1'],
    ['SDXL 1.0', 'sdxl'],
    ['Pony', 'sdxl'],
    ['Illustrious', 'sdxl'],
    ['Flux.1 D', 'flux'],
    ['SD 3.5 Large', 'sd3'],
    ['Wan Video 14B t2v', 'wan'],
    ['Flux.2 D', undefined],
  ])('maps base models to architectures: %s is %s', async (baseModel, architecture) => {
    const offer = await offerOn(BLINDBOX, blindboxWith({ baseModel }))
    expect(offer.architecture).toBe(architecture)
  })

  it.each([
    ['its SHA-256', { sha256: BLINDBOX_SHA, autov2: BLINDBOX_SHA.slice(0, 10) }, BLINDBOX_SHA],
    ['its AutoV2 alone', { autov2: BLINDBOX_SHA.slice(0, 10) }, BLINDBOX_SHA.slice(0, 10)],
  ])('identifies a version by %s', async (_, given, hash) => {
    const identify = rule.identify!
    const api = `https://civitai.com/api/v1/model-versions/by-hash/${hash}`
    expect(await lookupStep(rule, identify, given, {})).toEqual({ fetch: [{ name: 'v', url: api }] })
    // The by-hash answer is a model version with the id of its model.
    const version = { id: 32988, modelId: 25995, name: 'blindbox_v1_mix' }
    expect(await lookupStep(rule, identify, given, { v: { status: 200, body: version } })).toEqual({
      found: { page: 'https://civitai.com/models/25995?modelVersionId=32988' },
    })
  })

  it('takes the first version listed as the newest of a downloaded model', async () => {
    const updates = rule.updates!
    const given = { ref: { modelId: '4201', versionId: '130072' } }
    expect(await lookupStep(rule, updates, given, {})).toEqual({
      fetch: [{ name: 'model', url: 'https://civitai.com/api/v1/models/4201' }],
    })
    expect(await lookupStep(rule, updates, given, { model: { status: 200, body: realisticVision } })).toEqual({
      found: { page: 'https://civitai.com/models/4201?modelVersionId=501240', version: '501240' },
    })
  })

  it('asks for the safe pictures of the version the page names, with what made them', async () => {
    const match = matchPage([rule], 'https://civitai.com/models/4201/realistic-vision-v60-b1?modelVersionId=130072')!
    expect(await step(rule, match, { model: { status: 200, body: realisticVision } })).toEqual({
      fetch: [{ name: 'images', url: 'https://civitai.com/api/v1/images?modelVersionId=130072&withMeta=true&nsfw=None&limit=20' }],
    })
  })

  const blindboxPicture = blindboxImages.items[1]!
  const blindboxExample = {
    index: 0,
    picture: blindboxPicture.url,
    fields: {
      prompt: blindboxPicture.meta.prompt,
      negative: '(low quality:1.3), (worst quality:1.3)',
      seed: 941189224,
      steps: 28,
      cfg: 7,
      width: 576,
      height: 768,
      sampler: 'euler_ancestral',
    },
    resources: [
      { name: 'blindbox_v1_mix', kind: 'lora', weight: 1, ref: {} },
      { name: 'revAnimated_v11', kind: 'model', autov2: 'd725be5d18', ref: {} },
    ],
  }
  it.each([
    ['models named by name and AutoV2, past a picture without a prompt and a video', blindboxImages, [blindboxExample]],
    [
      'models named by version id, the sampler by its ComfyUI name and scheduler',
      dreamShaperImages,
      [
        {
          index: 0,
          picture: dreamShaperImages.items[0]!.url,
          fields: {
            prompt: dreamShaperImages.items[0]!.meta.prompt,
            negative: 'distortion, score_6_up, score_5_up, score_4_up,',
            seed: 746810293,
            steps: 25,
            cfg: 7,
            width: 512,
            height: 768,
            sampler: 'dpmpp_2m',
            scheduler: 'karras',
          },
          // The embedding is no kind a recipe takes.
          resources: [{ name: '8', kind: 'model', ref: { versionId: '128713' } }],
        },
      ],
    ],
    ['no picture rated above safe', { items: [{ ...blindboxPicture, browsingLevel: 2 }] }, undefined],
  ])('maps the examples the images API lists: %s', async (_, images, examples) => {
    expect((await offerOn(BLINDBOX, blindbox, images)).examples).toEqual(examples)
  })

  it('finds the page of a model an example names by its version id', async () => {
    const resolve = rule.resolve!
    const given = { ref: { versionId: '32988' } }
    expect(await lookupStep(rule, resolve, given, {})).toEqual({
      fetch: [{ name: 'v', url: 'https://civitai.com/api/v1/model-versions/32988' }],
    })
    expect(await lookupStep(rule, resolve, given, { v: { status: 200, body: { id: 32988, modelId: 25995 } } })).toEqual({
      found: { page: 'https://civitai.com/models/25995?modelVersionId=32988' },
    })
  })

  it.each(['..\\escape.safetensors', 'C:\\escape.safetensors', '../escape.safetensors'])(
    'offers no file whose name leads out of its folder: %s',
    async (name) => {
      const offer = await offerOn(BLINDBOX, blindboxWith({ files: [{ ...blindbox.modelVersions[0]!.files[0]!, name }] }))
      expect(offer.files).toEqual([])
    },
  )
})
