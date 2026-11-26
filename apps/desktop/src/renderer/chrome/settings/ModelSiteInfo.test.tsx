import type { SiteOffer } from '@picreation/kernel/shared/sites'
import type { ModelEntry } from '@picreation/plugin-api'
import { isValidElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, expect, it, vi } from 'vitest'
import * as act from '../../actions'
import { api } from '../../bridge'
import { Identified, ModelSiteInfo } from './ModelSiteInfo'

// The page in a browser, which has no shell: the page's modules read the window and location at import.
vi.hoisted(() => {
  vi.stubGlobal('window', {})
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
})

// A queued download says so in a toast, which these tests do not look at.
vi.mock(import('../../toast'), async (original) => ({ ...(await original()), toast: vi.fn() }))

beforeEach(() => vi.restoreAllMocks())

const model = (path: string, source: ModelEntry['source'] = {}): ModelEntry => ({
  id: `path:${path}`,
  path,
  copies: [],
  kind: 'lora',
  format: 'safetensors',
  size: 144_000_000,
  modified: 0,
  downloaded: true,
  source,
  card: { name: 'Blindbox' },
})
const PAGE = 'https://civitai.com/models/25995?modelVersionId=32988'
const FROM_SITE = model('/models/civitai/25995/30000/blindbox_v1.safetensors', {
  site: 'Civitai',
  page: 'https://civitai.com/models/25995?modelVersionId=30000',
  siteId: 'civitai',
  ref: { modelId: '25995', versionId: '30000' },
  version: '30000',
})
const OFFER: SiteOffer = {
  id: 'offer-1',
  site: 'civitai',
  page: PAGE,
  card: { name: 'Blindbox v2', triggerWords: ['full body', 'chibi'], cover: 'https://image.civitai.com/cover.jpeg' },
  files: [
    { id: 'f1', name: 'blindbox_v2.safetensors', kind: 'lora' },
    { id: 'f2', name: 'blindbox_v2_training_data.zip', kind: 'other' },
  ],
  groups: [],
}

/** The buttons in `node`, by what they say. */
function buttons(node: ReactNode): Record<string, () => void> {
  if (Array.isArray(node)) return Object.assign({}, ...node.map(buttons)) as Record<string, () => void>
  if (!isValidElement<{ children?: ReactNode; onClick?: () => void }>(node)) return {}
  const { children, onClick } = node.props
  const own = node.type === 'button' && onClick && typeof children === 'string' ? { [children]: onClick } : {}
  return { ...own, ...buttons(children) }
}

it('shows the update badge from models state', () => {
  const html = renderToStaticMarkup(<ModelSiteInfo model={FROM_SITE} update={{ version: '32988', page: PAGE }} />)
  expect(html).toContain('有新版本')
  expect(html).toContain('更新')
  expect(html).toContain('href="https://civitai.com/models/25995?modelVersionId=30000"')
  // A model from a site is already known there.
  expect(html).not.toContain('从网站识别')
  expect(renderToStaticMarkup(<ModelSiteInfo model={FROM_SITE} />)).not.toContain('有新版本')
})

/** The update's outcome as the row shows it: queued, or the ids of the files listed to pick from. */
const outcome = (updated: Awaited<ReturnType<typeof act.sites.update>>) =>
  'queued' in updated ? 'queued' : 'offer' in updated ? updated.offer.files.map((f) => f.id) : updated.problem

it.each<[string, SiteOffer['files'], 'queued' | string[], string[][]]>([
  ['queues the one file of the model’s type and kind', OFFER.files, 'queued', [['f1']]],
  [
    'queues the one named alike but for its numbers',
    [{ id: 'f3', name: 'blindbox_v2_offset.safetensors', kind: 'lora' }, ...OFFER.files],
    'queued',
    [['f1']],
  ],
  [
    'lists the files when none is plainly the newer version',
    [
      { id: 'f3', name: 'blindbox_v2_a.safetensors', kind: 'lora' },
      { id: 'f4', name: 'blindbox_v2_b.safetensors', kind: 'lora' },
    ],
    ['f3', 'f4'],
    [],
  ],
])('updates by queuing the new version’s file: %s', async (_, files, shown, queued) => {
  const siteOffer = vi.spyOn(api, 'siteOffer').mockResolvedValue({ offer: { ...OFFER, files } })
  const downloadModel = vi.spyOn(api, 'downloadModel').mockResolvedValue({ queued: ['d1'], already: [] })
  expect(outcome(await act.sites.update(FROM_SITE, PAGE))).toEqual(shown)
  expect(siteOffer).toHaveBeenCalledWith(PAGE)
  expect(downloadModel.mock.calls).toEqual(queued.map((ids) => [{ offer: 'offer-1', files: ids }]))
})

it('adopts an identified card only after confirming', async () => {
  const mine = model('/home/me/loras/blindbox.safetensors')
  const identifyModel = vi.spyOn(api, 'identifyModel').mockResolvedValue(OFFER)
  const setModelCard = vi.spyOn(api, 'setModelCard').mockResolvedValue(undefined)
  const adoptSiteSource = vi.spyOn(api, 'adoptSiteSource').mockResolvedValue(undefined)
  expect(renderToStaticMarkup(<ModelSiteInfo model={mine} />)).toContain('从网站识别')

  const found = await act.sites.identify(mine)
  expect(identifyModel).toHaveBeenCalledWith(mine.id)
  if (!('offer' in found)) throw new Error(found.problem)
  const onAdopt = () => void act.sites.adopt(mine, found.offer)
  const onReject = vi.fn()
  const shown = Identified({ offer: found.offer, onAdopt, onReject }) as ReactElement
  const html = renderToStaticMarkup(shown)
  for (const part of ['Blindbox v2', '触发词：full body、chibi', 'href="https://image.civitai.com/cover.jpeg"'])
    expect(html).toContain(part)
  expect([setModelCard, adoptSiteSource].map((spy) => spy.mock.calls.length)).toEqual([0, 0])

  buttons(shown)['不是这个']?.()
  expect(onReject).toHaveBeenCalled()
  expect([setModelCard, adoptSiteSource].map((spy) => spy.mock.calls.length)).toEqual([0, 0])

  buttons(shown)['采用']?.()
  await vi.waitFor(() => expect(adoptSiteSource).toHaveBeenCalledWith(mine.id, 'offer-1'))
  expect(setModelCard).toHaveBeenCalledWith(mine.id, OFFER.card)
})
