import { describe, expect, it } from 'vitest'
import blindbox from './fixtures/civitai-blindbox.json' with { type: 'json' }
import meinaMix from './fixtures/civitai-meinamix.json' with { type: 'json' }
import realisticVision from './fixtures/civitai-realistic-vision.json' with { type: 'json' }
import fluxKoda from './fixtures/huggingface-flux-koda.json' with { type: 'json' }
import pixelArt from './fixtures/huggingface-pixel-art-xl.json' with { type: 'json' }
import { isDownload, onSite, SITES } from './sites'

const { huggingface, civitai } = SITES
const HF_API = 'https://huggingface.co/api/models/nerijs/pixel-art-xl'

describe('recognising a model page', () => {
  it.each([
    ['huggingface', 'https://huggingface.co/nerijs/pixel-art-xl', `${HF_API}?blobs=true`],
    ['huggingface', 'https://huggingface.co/nerijs/pixel-art-xl/discussions', `${HF_API}?blobs=true`],
    ['huggingface', 'https://huggingface.co/nerijs/pixel-art-xl/tree/v1.0', `${HF_API}/revision/v1.0?blobs=true`],
    [
      'huggingface',
      'https://huggingface.co/nerijs/pixel-art-xl/blob/refs%2Fpr%2F3/a.safetensors',
      `${HF_API}/revision/refs%2Fpr%2F3?blobs=true`,
    ],
    ['huggingface', 'https://huggingface.co/nerijs', null],
    ['huggingface', 'https://huggingface.co/datasets/nerijs/pixelparti-128-v0.1', null],
    ['huggingface', 'https://huggingface.co/spaces/nerijs/pixel-art-xl', null],
    ['huggingface', 'http://huggingface.co/nerijs/pixel-art-xl', null],
    ['civitai', 'https://civitai.com/models/120096/pixel-art-xl?modelVersionId=135931', 'https://civitai.com/api/v1/models/120096'],
    ['civitai', 'https://civitai.com/models/120096', 'https://civitai.com/api/v1/models/120096'],
    ['civitai', 'https://civitai.com/models', null],
    ['civitai', 'https://civitai.com/images/1234567', null],
    ['civitai', 'https://civitai.com.example.org/models/120096', null],
  ] as const)('%s: %s asks %s', (site, page, api) => {
    expect(SITES[site].api(new URL(page))).toBe(api)
  })
})

describe('keeping the window on its site', () => {
  it.each([
    ['huggingface', 'https://huggingface.co/login', true],
    ['huggingface', 'https://cdn-lfs.hf.co/repos/x', true],
    ['huggingface', 'https://evilhuggingface.co/login', false],
    ['huggingface', 'http://huggingface.co/login', false],
    ['huggingface', 'https://accounts.google.com/', false],
    ['civitai', 'https://b2.civitai.com/file/x.safetensors', true],
    ['civitai', 'https://accounts.google.com/o/oauth2', true],
    ['civitai', 'https://example.com/', false],
  ] as const)('%s: %s is on the site: %s', (site, url, on) => {
    expect(onSite(SITES[site], url)).toBe(on)
  })
})

describe('letting a download redirect off the site', () => {
  it.each([
    ['huggingface', 'https://huggingface.co/nerijs/pixel-art-xl/resolve/main/pixel-art-xl.safetensors?download=true', true],
    ['huggingface', 'https://huggingface.co/nerijs/pixel-art-xl/blob/main/pixel-art-xl.safetensors', false],
    ['huggingface', 'https://evil.example/nerijs/pixel-art-xl/resolve/main/x.safetensors', false],
    ['civitai', 'https://civitai.com/api/download/models/135931?fileId=99321', true],
    ['civitai', 'https://civitai.com/api/v1/models/120096', false],
    ['civitai', 'https://accounts.google.com/api/download/x', false],
  ] as const)('%s: %s is a download address: %s', (site, url, download) => {
    expect(isDownload(SITES[site], url)).toBe(download)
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
          file: 'civitai/25995/32988/blindbox_v1_mix.safetensors',
          sha256: '525491e6289d1912839c0bb5e3c3c390fead13c46cdd435c1b6a6ab3ea9ac14f',
          kind: 'lora',
        },
      ],
    })
  })

  it.each([
    ['the version the page names', '?modelVersionId=130072', 'Realistic Vision V6.0 B1 V5.1 (VAE)', 4],
    ['the newest version when the page names none', '', 'Realistic Vision V6.0 B1 V5.1 Hyper (VAE)', 2],
  ])('offers the files of %s', (_, query, name, files) => {
    const model = civitai.model(realisticVision, new URL(`https://civitai.com/models/4201/realistic-vision-v60-b1${query}`))
    expect(model.card.name).toBe(name)
    expect(model.files).toHaveLength(files)
  })

  it('takes a checkpoint’s VAE file for a VAE, not a checkpoint', () => {
    const model = civitai.model(meinaMix, new URL('https://civitai.com/models/7240/meinamix'))
    expect(model.files.map((f) => [f.name, f.kind])).toEqual([
      ['Meina V12.safetensors', 'model'],
      ['kl-f8-anime2.safetensors', 'vae'],
    ])
  })
})

describe('file names from an API', () => {
  const hf = (rfilename: string) => ({ ...pixelArt, siblings: [{ rfilename }] })
  const cv = (name: string) => ({
    ...blindbox,
    modelVersions: [{ ...blindbox.modelVersions[0]!, files: [{ ...blindbox.modelVersions[0]!.files[0]!, name }] }],
  })
  it.each([
    ['huggingface', hf('../../escape.safetensors')],
    ['huggingface', hf('/etc/escape.safetensors')],
    ['civitai', cv('..\\escape.safetensors')],
    ['civitai', cv('C:\\escape.safetensors')],
  ] as const)('%s: a name leading out of its folder is not offered', (site, answer) => {
    expect(SITES[site].model(answer, new URL('https://huggingface.co/nerijs/pixel-art-xl')).files).toEqual([])
  })
})
