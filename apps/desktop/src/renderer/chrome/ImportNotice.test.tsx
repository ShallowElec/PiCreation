import type { ImportReport, NeededModel } from '@picreation/kernel/shared/api'
import type { SiteOffer } from '@picreation/kernel/shared/sites'
import { expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { ImportNotice } from './ImportNotice'

// The page in a browser, which has no shell: the page's modules read the window and location at import. React checks
// the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const CHECKPOINT = 'a'.repeat(64)
const FOLDER = 'f'.repeat(64)
const PAGE = 'https://huggingface.co/stabilityai/stable-diffusion-xl-base-1.0'

/** The repo page's files: the checkpoint, another file, and the diffusers folder. */
const OFFER: SiteOffer = {
  id: 'offer-1',
  site: 'huggingface',
  page: PAGE,
  card: { name: 'stabilityai/stable-diffusion-xl-base-1.0' },
  files: [
    { id: 'refiner', name: 'sd_xl_base_1.0_0.9vae.safetensors', size: 6.9e9, sha256: 'b'.repeat(64) },
    { id: 'base', name: 'sd_xl_base_1.0.safetensors', size: 6.9e9, sha256: CHECKPOINT },
  ],
  groups: [{ id: 'pipeline', name: 'stable-diffusion-xl-base-1.0', files: ['model_index.json'], size: 7e9, sha256: FOLDER }],
}

const report = (model: Partial<NeededModel>): ImportReport => ({
  dir: '/projects/sample',
  name: '示例画板',
  pictures: 7,
  models: [{ ref: `sha256:${CHECKPOINT}`, name: 'SDXL base', kind: 'model', sources: [PAGE], present: false, ...model }],
  plugins: [],
})

it.each<[string, Partial<NeededModel>, string, object]>([
  ['the file of its own hash', { sha256: CHECKPOINT, alternates: [`sha256:${FOLDER}`] }, 'sd_xl_base_1.0.safetensors', { files: ['base'] }],
  [
    'the folder among its alternates when no file has its hash',
    { sha256: 'c'.repeat(64), alternates: [`sha256:${FOLDER}`] },
    '整个文件夹',
    { group: 'pipeline' },
  ],
])('the notice marks %s on the model page and downloads it in one click', async (_, model, row, picked) => {
  vi.spyOn(api, 'siteOffer').mockResolvedValue({ offer: OFFER })
  const download = vi.spyOn(api, 'downloadModel').mockResolvedValue({ queued: ['d1'], already: [] })
  const page = mount(<ImportNotice report={report(model)} close={() => undefined} />)
  await page.settle()
  const marked = page.said().filter((name) => name.includes('哈希一致'))
  expect(marked).toHaveLength(1)
  expect(marked[0]).toContain(row)
  await page.click(marked[0]!)
  expect(download).toHaveBeenCalledWith({ offer: OFFER.id, ...picked })
})
