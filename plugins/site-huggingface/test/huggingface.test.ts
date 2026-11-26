import { readSite } from '@picreation/plugin-api'
import { isDownloadStart, onHosts } from '@picreation/kernel/shared/sites'
import { lookupStep, matchPage, step } from '@picreation/kernel/sites/kit'
import { describe, expect, it } from 'vitest'
import json from '../sites/huggingface.json' with { type: 'json' }
import flux from './fixtures/huggingface-diffusers-repo.json' with { type: 'json' }
import fluxKoda from './fixtures/huggingface-flux-koda.json' with { type: 'json' }
import pixelArt from './fixtures/huggingface-pixel-art-xl.json' with { type: 'json' }

const read = readSite(json)
if (!read.ok) throw new Error(read.reason)
const rule = read.site
const API = 'https://huggingface.co/api/models/nerijs/pixel-art-xl'
const PIXEL_ART = 'https://huggingface.co/nerijs/pixel-art-xl'

/** The offer the rule makes on `page` when the model API answers `answer`. */
async function offerOn(page: string, answer: unknown) {
  const match = matchPage([rule], page)
  if (!match) throw new Error(`${page} is no model page`)
  const next = await step(rule, match, { model: { status: 200, body: answer } })
  if (!('offer' in next)) throw new Error(`no offer on ${page}`)
  return next.offer
}

describe('Hugging Face', () => {
  it.each([
    [PIXEL_ART, `${API}?blobs=true`],
    [`${PIXEL_ART}/discussions`, `${API}?blobs=true`],
    [`${PIXEL_ART}/tree/v1.0`, `${API}/revision/v1.0?blobs=true`],
    [`${PIXEL_ART}/blob/refs%2Fpr%2F3/a.safetensors`, `${API}/revision/refs%2Fpr%2F3?blobs=true`],
    ['https://huggingface.co/nerijs', null],
    ['https://huggingface.co/datasets/nerijs/pixelparti-128-v0.1', null],
    ['https://huggingface.co/spaces/nerijs/pixel-art-xl', null],
    ['http://huggingface.co/nerijs/pixel-art-xl', null],
  ])('recognises model and revision pages: %s asks %s', async (page, api) => {
    const match = matchPage([rule], page)
    expect(match && (await step(rule, match, {}))).toEqual(api && { fetch: [{ name: 'model', url: api }] })
  })

  it.each([
    ['https://huggingface.co/login', true],
    ['https://cdn-lfs.hf.co/repos/x', true],
    ['https://evilhuggingface.co/login', false],
    ['http://huggingface.co/login', false],
    ['https://accounts.google.com/', false],
  ])('keeps its window on its own hosts: %s is on the site: %s', (url, on) => {
    expect(onHosts(url, [...rule.hosts, ...(rule.signIn ?? [])])).toBe(on)
  })

  it.each([
    [`${PIXEL_ART}/resolve/main/pixel-art-xl.safetensors?download=true`, true],
    [`${PIXEL_ART}/blob/main/pixel-art-xl.safetensors`, false],
    ['https://evil.example/nerijs/pixel-art-xl/resolve/main/x.safetensors', false],
  ])('lets only a file address redirect off the site: %s is a download: %s', (url, download) => {
    expect(isDownloadStart(rule, url)).toBe(download)
  })

  it('offers the LFS files of the shown commit with sizes and hashes', async () => {
    const offer = await offerOn(PIXEL_ART, pixelArt)
    expect(offer).toMatchObject({
      site: 'huggingface',
      page: PIXEL_ART,
      version: '8bf4a4d9ea283e00a51fafda8e0539f8248ea037',
      architecture: 'sdxl',
      card: {
        name: 'nerijs/pixel-art-xl',
        triggerWords: ['pixel art'],
        licence: 'creativeml-openrail-m',
        notes: '基础模型：stabilityai/stable-diffusion-xl-base-1.0',
      },
    })
    expect(offer.card.cover).toBeUndefined()
    expect(offer.files).toEqual([
      {
        id: expect.any(String),
        name: 'pixel-art-xl.safetensors',
        url: `${PIXEL_ART}/resolve/8bf4a4d9ea283e00a51fafda8e0539f8248ea037/pixel-art-xl.safetensors`,
        path: 'huggingface/nerijs/pixel-art-xl/pixel-art-xl.safetensors',
        size: 170543052,
        sha256: '4234637cb80c998f41e348e6a6cb6bc20d8d038b2b0f256b6129b3b5e353eef7',
        ref: { repo: 'nerijs/pixel-art-xl', revision: '8bf4a4d9ea283e00a51fafda8e0539f8248ea037', path: 'pixel-art-xl.safetensors' },
      },
    ])
  })

  it.each([
    [
      'an absolute picture address',
      fluxKoda.cardData.widget,
      'https://huggingface.co/alvdansen/flux-koda/resolve/main/images/ComfyUI_00566_%20(2).png',
    ],
    [
      'a picture in the repo, at the commit shown',
      [{ text: 'no picture' }, { output: { url: 'images/a.png' } }],
      'https://huggingface.co/alvdansen/flux-koda/resolve/9812c8d2cf02d836dd851857d7423596fe6558e5/images/a.png',
    ],
  ])('takes the first example picture of the model card as the cover: %s', async (_, widget, cover) => {
    const offer = await offerOn('https://huggingface.co/alvdansen/flux-koda', { ...fluxKoda, cardData: { ...fluxKoda.cardData, widget } })
    expect(offer.card.cover).toBe(cover)
    expect(offer.files.map((f) => f.name)).toEqual(['araminta_k_flux_koda.safetensors'])
  })

  it('offers a diffusers repo as one folder, each set of parts with its index, and its single weights alone', async () => {
    const offer = await offerOn('https://huggingface.co/black-forest-labs/FLUX.1-schnell', flux)
    expect(offer.files.map((f) => f.name)).toEqual([
      'ae.safetensors',
      'flux1-schnell.safetensors',
      'text_encoder/model.safetensors',
      'vae/diffusion_pytorch_model.safetensors',
    ])
    const [transformer, encoder] = ['transformer/diffusion_pytorch_model', 'text_encoder_2/model']
    expect(offer.groups.map(({ name, files, size, folder }) => ({ name, files: files.map((f) => f.name), size, folder }))).toEqual([
      {
        name: 'black-forest-labs/FLUX.1-schnell',
        files: [
          'model_index.json',
          'scheduler/scheduler_config.json',
          'text_encoder/config.json',
          'text_encoder/model.safetensors',
          'text_encoder_2/config.json',
          `${encoder}-00001-of-00002.safetensors`,
          `${encoder}-00002-of-00002.safetensors`,
          `${encoder}.safetensors.index.json`,
          'tokenizer/merges.txt',
          'tokenizer/special_tokens_map.json',
          'tokenizer/tokenizer_config.json',
          'tokenizer/vocab.json',
          'tokenizer_2/special_tokens_map.json',
          'tokenizer_2/spiece.model',
          'tokenizer_2/tokenizer.json',
          'tokenizer_2/tokenizer_config.json',
          'transformer/config.json',
          `${transformer}-00001-of-00003.safetensors`,
          `${transformer}-00002-of-00003.safetensors`,
          `${transformer}-00003-of-00003.safetensors`,
          `${transformer}.safetensors.index.json`,
          'vae/config.json',
          'vae/diffusion_pytorch_model.safetensors',
        ],
        size: 33725923002,
        folder: 'huggingface/black-forest-labs/FLUX.1-schnell',
      },
      {
        name: `${encoder}.safetensors`,
        files: [`${encoder}-00001-of-00002.safetensors`, `${encoder}-00002-of-00002.safetensors`, `${encoder}.safetensors.index.json`],
        size: 9524668469,
        folder: undefined,
      },
      {
        name: `${transformer}.safetensors`,
        files: [1, 2, 3].map((n) => `${transformer}-0000${n}-of-00003.safetensors`).concat(`${transformer}.safetensors.index.json`),
        size: 23782614854,
        folder: undefined,
      },
    ])
  })

  it.each([
    ['a file the repo has', 'pixel-art-xl.safetensors', '4234637cb80c998f41e348e6a6cb6bc20d8d038b2b0f256b6129b3b5e353eef7'],
    ['a file the repo no longer has', 'gone.safetensors', undefined],
  ])('takes the hash on the default branch as the newest version of %s', async (_, path, version) => {
    const updates = rule.updates!
    const given = { ref: { repo: 'nerijs/pixel-art-xl', revision: 'old', path } }
    expect(await lookupStep(rule, updates, given, {})).toEqual({ fetch: [{ name: 'model', url: `${API}?blobs=true` }] })
    expect(await lookupStep(rule, updates, given, { model: { status: 200, body: pixelArt } })).toEqual({
      found: version ? { page: PIXEL_ART, version } : { page: PIXEL_ART },
    })
  })

  it.each(['../../escape.safetensors', '/etc/escape.safetensors'])(
    'offers no file whose name leads out of its folder: %s',
    async (rfilename) => {
      const offer = await offerOn(PIXEL_ART, { ...pixelArt, siblings: [{ rfilename }] })
      expect(offer.files).toEqual([])
    },
  )
})
