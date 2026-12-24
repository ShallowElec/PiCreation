import type { Session } from '@picreation/kernel/shared/api'
import { filmId, openFilm, readFilm } from '@picreation/kernel/shared/film'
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

/** 林夏 without a picture or with the 说明 `notes`, and 陈伯, on a page whose kernel makes card `made`. */
function twoPeople(notes = '短发') {
  vi.spyOn(api, 'checkNew').mockResolvedValue({ ok: true, cost: price })
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1, result: { id: 'made' } })
  const [lin] = Object.values(linOf())
  const revisions = (lin!.params['revisions'] as object[]).map((one) => ({ ...one, notes }))
  const chen = { ...lin!, id: filmId('entity', 'chen'), params: { ...lin!.params, name: '陈伯' } }
  const nodes = { [lin!.id]: { ...lin!, params: { ...lin!.params, revisions } }, [chen.id]: chen }
  const session = {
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
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const film = openFilm(readFilm(nodes).film, { cuts: {} })
  const of = (name: string) =>
    mount(<SettingPicture store={store} film={film} entity={film.entities.find((one) => one.name === name)!} give={() => undefined} />)
  return { store, nodes, execute, of }
}

it('生成 for a person without a 说明 says to write one', async () => {
  vi.useFakeTimers()
  onTestFinished(() => void vi.useRealTimers())
  const page = twoPeople('').of('林夏')
  await page.settle(() => vi.advanceTimersByTime(400))
  expect(page.tagged('button').find((b) => b.class === 'card2d-run')).toMatchObject({ disabled: '', 'data-tip': '先填写说明' })
})

it('a picture made for a person who has none is theirs once it is there, and is not offered for another', async () => {
  vi.useFakeTimers()
  onTestFinished(() => void vi.useRealTimers())
  const { store, nodes, execute, of } = twoPeople()
  const page = of('林夏')
  await page.settle(() => vi.advanceTimersByTime(400))
  await page.click('生成')
  const asset = `${'d'.repeat(64)}.png`
  const params = { name: '定妆', recipe: null, results: [{ asset, width: 8, height: 8 }], current: 0, size: 320, steps: [], outputs: {} }
  const made = { id: 'made', type: 'image', position: { x: 0, y: 0 }, params }
  await page.settle(() => store.set({ doc: { nodes: { ...nodes, made }, edges: {} } }))
  await vi.advanceTimersByTimeAsync(1000)
  expect(execute.mock.lastCall?.[0]).toMatchObject({
    command: 'film.save',
    args: { put: [{ params: { name: '林夏', revisions: [{ references: [{ asset, nodeId: 'made' }] }] } }] },
  })
  expect(
    ['林夏', '陈伯'].map((name) =>
      of(name)
        .said()
        .some((label) => label.includes('定妆')),
    ),
  ).toEqual([true, false])
})
