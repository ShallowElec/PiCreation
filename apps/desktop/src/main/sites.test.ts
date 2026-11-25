import { describe, expect, it } from 'vitest'
import blindbox from './fixtures/civitai-blindbox.json' with { type: 'json' }
import realisticVision from './fixtures/civitai-realistic-vision.json' with { type: 'json' }
import fluxKoda from './fixtures/huggingface-flux-koda.json' with { type: 'json' }
import pixelArt from './fixtures/huggingface-pixel-art-xl.json' with { type: 'json' }
import { onSite, SITES } from './sites'

const { huggingface, civitai } = SITES

describe('recognising a model page', () => {
  it.each([
    [huggingface, 'https://huggingface.co/nerijs/pixel-art-xl', 'https://huggingface.co/api/models/nerijs/pixel-art-xl?blobs=true'],
    [
      huggingface,
      'https://huggingface.co/nerijs/pixel-art-xl/blob/main/pixel-art-xl.safetensors',
      'https://huggingface.co/api/models/nerijs/pixel-art-xl?blobs=true',
    ],
    [huggingface, 'https://huggingface.co/nerijs', null],
    [huggingface, 'https://huggingface.co/datasets/nerijs/pixelparti-128-v0.1', null],
    [huggingface, 'https://huggingface.co/spaces/nerijs/pixel-art-xl', null],
    [huggingface, 'http://huggingface.co/nerijs/pixel-art-xl', null],
    [civitai, 'https://civitai.com/models/120096/pixel-art-xl?modelVersionId=135931', 'https://civitai.com/api/v1/models/120096'],
    [civitai, 'https://civitai.com/models/120096', 'https://civitai.com/api/v1/models/120096'],
    [civitai, 'https://civitai.com/models', null],
    [civitai, 'https://civitai.com/images/1234567', null],
    [civitai, 'https://civitai.com.example.org/models/120096', null],
  ])('%#: asks %s', (site, page, api) => {
    expect(site.api(new URL(page))).toBe(api)
  })
})

describe('keeping the window on its site', () => {
  it.each([
    ['https://huggingface.co/login', true],
    ['https://cdn-lfs.hf.co/repos/x', true],
    ['https://evilhuggingface.co/login', false],
    ['http://huggingface.co/login', false],
    ['https://example.com/', false],
  ])('%s is on Hugging Face: %s', (url, on) => {
    expect(onSite(huggingface, url)).toBe(on)
  })
})

describe('Hugging Face', () => {
  it('offers only the model files, pinned to the commit shown, with their exact size and SHA-256', () => {
    const page = new URL('https://huggingface.co/nerijs/pixel-art-xl')
    expect(huggingface.model(pixelArt, page)).toEqual({
      page: 'https://huggingface.co/nerijs/pixel-art-xl',
      card: {
        name: 'nerijs/pixel-art-xl',
        triggerWords: ['pixel art'],
        licence: 'creativeml-openrail-m',
        notes: '基础模型：stabilityai/stable-diffusion-xl-base-1.0',
      },
      files: [
        {
          name: 'pixel-art-xl.safetensors',
          url: 'https://huggingface.co/nerijs/pixel-art-xl/resolve/8bf4a4d9ea283e00a51fafda8e0539f8248ea037/pixel-art-xl.safetensors',
          file: 'huggingface/nerijs/pixel-art-xl/pixel-art-xl.safetensors',
          size: 170543052,
          sha256: '4234637cb80c998f41e348e6a6cb6bc20d8d038b2b0f256b6129b3b5e353eef7',
        },
      ],
    })
  })

  it('takes the first example picture of the model card as the cover', () => {
    const model = huggingface.model(fluxKoda, new URL('https://huggingface.co/alvdansen/flux-koda'))
    expect(model.card.cover).toBe('https://huggingface.co/alvdansen/flux-koda/resolve/main/images/ComfyUI_00566_%20(2).png')
    expect(model.files.map((f) => f.name)).toEqual(['araminta_k_flux_koda.safetensors'])
  })
})

describe('Civitai', () => {
  it('maps a LoRA version to its kind, trigger words, safe cover and lower-case SHA-256', () => {
    expect(civitai.model(blindbox, new URL('https://civitai.com/models/25995/blindbox'))).toEqual({
      page: 'https://civitai.com/models/25995?modelVersionId=32988',
      kind: 'lora',
      card: {
        name: 'blindbox/大概是盲盒 blindbox_v1_mix',
        cover: 'https://image.civitai.com/xG1nkqKTMzGDvpLrqFT7WA/4b7a4f48-77a5-4f0f-745b-d80df908dc00/original=true/375787.jpeg',
        triggerWords: ['full body, chibi'],
        notes: '基础模型：SD 1.5',
      },
      files: [
        {
          name: 'blindbox_v1_mix.safetensors',
          url: 'https://civitai.com/api/download/models/32988?fileId=27171',
          file: 'civitai/25995/blindbox_v1_mix.safetensors',
          sha256: '525491e6289d1912839c0bb5e3c3c390fead13c46cdd435c1b6a6ab3ea9ac14f',
        },
      ],
    })
  })

  it.each([
    ['the version the page names', '?modelVersionId=130072', 'Realistic Vision V6.0 B1 V5.1 (VAE)', 4],
    ['the newest version when the page names none', '', 'Realistic Vision V6.0 B1 V5.1 Hyper (VAE)', 2],
  ])('offers the files of %s', (_, query, name, files) => {
    const model = civitai.model(realisticVision, new URL(`https://civitai.com/models/4201/realistic-vision-v60-b1${query}`))
    expect(model).toMatchObject({ kind: 'model', card: { name } })
    expect(model.files).toHaveLength(files)
  })
})
