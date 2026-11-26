import { readSite } from '@picreation/plugin-api'
import { isDownloadStart } from '@picreation/kernel/shared/sites'
import { matchPage, step } from '@picreation/kernel/sites/kit'
import { describe, expect, it } from 'vitest'
import json from '../sites/modelscope.json' with { type: 'json' }
import vaeFix from './fixtures/modelscope-sdxl-vae-fp16-fix.json' with { type: 'json' }

const read = readSite(json)
if (!read.ok) throw new Error(read.reason)
const rule = read.site
const REPO = 'https://modelscope.cn/models/AI-ModelScope/sdxl-vae-fp16-fix'
const API = 'https://modelscope.cn/api/v1/models/AI-ModelScope/sdxl-vae-fp16-fix/repo/files?Recursive=true'
const COMMIT = 'a5aed7467e8232b8ae1c5223e66320da5e11f9a5'

/** The offer the rule makes on `page` when the file list answers `answer`. */
async function offerOn(page: string, answer: unknown) {
  const match = matchPage([rule], page)
  if (!match) throw new Error(`${page} is no model page`)
  const next = await step(rule, match, { model: { status: 200, body: answer } })
  if (!('offer' in next)) throw new Error(`no offer on ${page}`)
  return next.offer
}

/** The recorded answer with these entries in place of its files. */
const withFiles = (files: object[]) => ({ ...vaeFix, Data: { ...vaeFix.Data, Files: files } })

describe('ModelScope', () => {
  // The views are the routes of the site's own app (modelscope.cn, read on 2026-11-26).
  it.each([
    [REPO, API],
    [`${REPO}/summary`, API],
    [`${REPO}/files`, API],
    ['https://www.modelscope.cn/models/AI-ModelScope/sdxl-vae-fp16-fix', API],
    [`${REPO}/tree/v1.0.0/images`, `${API}&Revision=v1.0.0`],
    [`${REPO}/file/view/master/README.md`, `${API}&Revision=master`],
    [`${REPO}/files/${COMMIT}`, `${API}&Revision=${COMMIT}`],
    ['https://modelscope.cn/models', null],
    ['https://modelscope.cn/models/AI-ModelScope', null],
    ['https://modelscope.cn/models/edit/sdxl-vae-fp16-fix', null],
    ['https://modelscope.cn/datasets/AI-ModelScope/sdxl-vae-fp16-fix', null],
    ['http://modelscope.cn/models/AI-ModelScope/sdxl-vae-fp16-fix', null],
    ['https://modelscope.cn.example.org/models/AI-ModelScope/sdxl-vae-fp16-fix', null],
  ])('recognises model pages: %s asks %s', async (page, api) => {
    const match = matchPage([rule], page)
    expect(match && (await step(rule, match, {}))).toEqual(api && { fetch: [{ name: 'model', url: api }] })
  })

  it.each([
    [`${REPO}/resolve/master/sdxl_vae.safetensors`, true],
    [`${REPO}/file/view/master/sdxl_vae.safetensors`, false],
    ['https://evil.example/models/AI-ModelScope/sdxl-vae-fp16-fix/resolve/master/x.safetensors', false],
  ])('lets only a file address redirect off the site: %s is a download: %s', (url, download) => {
    expect(isDownloadStart(rule, url)).toBe(download)
  })

  it('offers blob files with size and hash and skips folders', async () => {
    const folder = { ...vaeFix.Data.Files[0]!, Name: 'v2.safetensors', Path: 'v2.safetensors' }
    const offer = await offerOn(`${REPO}/files`, withFiles([folder, ...vaeFix.Data.Files]))
    expect(offer).toMatchObject({
      site: 'modelscope',
      page: REPO,
      version: '092f05ca',
      card: { name: 'AI-ModelScope/sdxl-vae-fp16-fix' },
    })
    const file = (path: string, size: number, sha256: string, commit: string) => ({
      id: expect.any(String),
      name: path,
      url: `${REPO}/resolve/${commit}/${path}`,
      path: `modelscope/AI-ModelScope/sdxl-vae-fp16-fix/${path}`,
      size,
      sha256,
      ref: { repo: 'AI-ModelScope/sdxl-vae-fp16-fix', path },
    })
    expect(offer.files).toEqual([
      file('diffusion_pytorch_model.safetensors', 334643238, '1b909373b28f2137098b0fd9dbc6f97f8410854f31f84ddc9fa04b077b0ace2c', COMMIT),
      file(
        'sdxl.vae.safetensors',
        334641162,
        '235745af8d86bf4a4c1b5b4f529868b37019a10f7c0b2e79ad0abca3a22bc6e1',
        'fe4e6e97cd8f6e8ac8e8687b2a552086b14f05a0',
      ),
      file('sdxl_vae.safetensors', 334641162, '235745af8d86bf4a4c1b5b4f529868b37019a10f7c0b2e79ad0abca3a22bc6e1', COMMIT),
    ])
  })

  it.each([
    ['the page shows no revision', REPO],
    ['the page shows a branch', `${REPO}/tree/master`],
  ])('pins the revision in file URLs: %s', async (_, page) => {
    const { Revision, ...unpinned } = vaeFix.Data.Files.find((f) => f.Path === 'sdxl_vae.safetensors')!
    const pinned = { ...unpinned, Revision, Path: 'pinned.safetensors' }
    const offer = await offerOn(page, withFiles([unpinned, pinned]))
    expect(offer.files.map((f) => f.url)).toEqual([`${REPO}/resolve/${COMMIT}/pinned.safetensors`])
  })

  it('keeps the revision the page shows in the ref', async () => {
    const offer = await offerOn(`${REPO}/tree/v1.0.0`, vaeFix)
    expect(offer.files[0]?.ref).toEqual({
      repo: 'AI-ModelScope/sdxl-vae-fp16-fix',
      revision: 'v1.0.0',
      path: 'diffusion_pytorch_model.safetensors',
    })
  })
})
