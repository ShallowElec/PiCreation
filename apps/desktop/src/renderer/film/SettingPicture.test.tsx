import type { Session } from '@picreation/kernel/shared/api'
import { openFilm, readFilm } from '@picreation/kernel/shared/film'
import { expect, it, onTestFinished, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { linOf } from '../storyboard/fakeStory'
import { SettingPicture } from './SettingPicture'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const price = { amount: 0.03, currency: 'USD' }
const offers = { controls: [], loras: [], vaes: [], samplers: [], schedulers: [] }
const backend = {
  models: [{ id: 'm', name: 'M', backend: 'b', tiers: [''], capabilities: ['text-to-image'] }],
  backends: [{ id: 'b', name: '云', plugin: 'p', cloud: true, ready: true, offers }],
  runsOn: { m: 'b' },
}

it('makes a picture of a person from their 说明 at the price the button shows', async () => {
  vi.useFakeTimers()
  onTestFinished(() => void vi.useRealTimers())
  vi.spyOn(api, 'checkNew').mockResolvedValue({ ok: true, cost: price })
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: { id: 'made' } })
  const nodes = linOf()
  const store = new Store(
    {
      project: { name: '海', dir: '/projects/sea' },
      document: { nodes, edges: {} },
      rev: 0,
      runs: [],
      backend,
      contributions: { entries: [] },
      plugins: { plugins: [] },
      downloads: { downloads: [] },
      preferences: { keys: {} },
      settings: { model: 'm', tier: '', width: 64, height: 64, count: 1 },
      principal: { scopes: ['view', 'edit', 'run'] },
    } as unknown as Session,
    { state: 'idle' },
  )
  const film = openFilm(readFilm(nodes).film, { cuts: {} })
  const page = mount(<SettingPicture store={store} film={film} entity={film.entities[0]!} give={() => undefined} />)
  await page.settle(() => vi.advanceTimersByTime(400))
  expect(page.text()).toContain('US$0.03')
  await page.click('生成')
  expect(execute.mock.lastCall?.[0]).toMatchObject({
    command: 'node.create',
    args: { params: { recipe: { prompt: '林夏：短发', negative: '眼镜' } } },
  })
})
