import { readSite } from '@picreation/plugin-api'
import { onHosts } from '@picreation/kernel/shared/sites'
import { isDownloadStart, matchPage, step } from '@picreation/kernel/sites/kit'
import { describe, expect, it } from 'vitest'
import json from '../sites/huggingface.json' with { type: 'json' }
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

  it.each(['../../escape.safetensors', '/etc/escape.safetensors'])(
    'offers no file whose name leads out of its folder: %s',
    async (rfilename) => {
      const offer = await offerOn(PIXEL_ART, { ...pixelArt, siblings: [{ rfilename }] })
      expect(offer.files).toEqual([])
    },
  )
})
