import type { Session } from '@picreation/kernel/shared/api'
import { filmId, openFilm, readFilm } from '@picreation/kernel/shared/film'
import { defaultRecipe } from '@picreation/kernel/shared/image'
import { expect, it, onTestFinished, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { linOf, storyOf } from '../storyboard/fakeStory'
import * as toasts from '../toast'
import { SettingPicture } from './SettingPicture'
import { givePicture } from './settingPictures'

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

it.each([
  ['of the open episode and the others', ['e1', 'e2'], '1 个镜头还在用「林夏」的旧版，其他集还有 1 个'],
  ['of the others alone', ['e2'], '其他集还有 1 个镜头在用「林夏」的旧版'],
])('a new main picture tells of the shots %s that keep the older version', async (_, having, says) => {
  const { store, execute } = twoPeople()
  const said = vi.spyOn(toasts, 'toast')
  const position = { x: 0, y: 0 }
  const place = (e: string, order: number) => {
    const [story] = Object.values(storyOf('s1', '她回头'))
    const [, shot] = Object.values(linOf(`${'a'.repeat(64)}.png`, 's1'))
    return [
      { id: filmId('episode', e), type: 'episode', position, params: { name: e, created: order } },
      { ...story!, id: filmId('story', e) },
      ...(having.includes(e) ? [{ ...shot!, id: filmId('shot', e, 's1') }] : []),
    ]
  }
  const [lin] = Object.values(linOf(`${'a'.repeat(64)}.png`))
  const nodes = Object.fromEntries([lin!, ...place('e1', 1), ...place('e2', 2)].map((node) => [node.id, node]))
  store.set({ doc: { nodes, edges: {} } })
  execute.mockResolvedValue({ ok: true, rev: 1, result: null })
  const entity = readFilm(nodes).film.entities[0]!
  await givePicture(store, entity, { asset: `${'b'.repeat(64)}.png`, kind: 'image', name: '定妆' })
  expect(said.mock.calls.map(([text]) => text)).toEqual([says])
})

it('orders one picture however often 生成 is pressed, and says 生成中 until its run is over', async () => {
  vi.useFakeTimers()
  onTestFinished(() => void vi.useRealTimers())
  const { store, execute, of } = twoPeople()
  const [answer, answered] = [Promise.withResolvers<never>(), { ok: true, rev: 0, result: { id: 'made' } } as never]
  execute.mockReset().mockReturnValue(answer.promise)
  const ran = vi.spyOn(api, 'run').mockResolvedValue({})
  const cancel = vi.spyOn(api, 'cancel').mockResolvedValue(undefined as never)
  const [board, library] = [of('林夏'), of('林夏')]
  await board.settle(() => vi.advanceTimersByTime(400))
  const press = board.tagged('button').find((b) => b.class === 'card2d-run')!
  expect(press['disabled']).toBeUndefined()
  await board.click('生成')
  for (const page of [board, library]) expect(page.text()).toContain('生成中')
  await board.settle(() => answer.resolve(answered))
  await vi.waitFor(() => expect(ran).toHaveBeenCalledTimes(1))
  // The kernel has taken the run but not told of it yet.
  expect(board.text()).toContain('生成中')
  await board.settle(() => store.set({ runs: new Map([['made', { node: 'made', state: 'queued', kind: 'generate' }]]) }))
  await board.click('取消排队')
  expect(cancel).toHaveBeenCalledWith('made')
  await board.settle(() => store.set({ runs: new Map() }))
  expect(board.text()).not.toContain('生成中')
  expect(execute).toHaveBeenCalledTimes(1)
})

it('asks for the same picture again when the answer to the first press was lost', async () => {
  vi.useFakeTimers()
  onTestFinished(() => void vi.useRealTimers())
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  const { execute, of } = twoPeople()
  execute.mockReset().mockRejectedValue(new TypeError('fetch failed'))
  const page = of('林夏')
  await page.settle(() => vi.advanceTimersByTime(400))
  await page.click('生成')
  await vi.waitFor(() => expect(page.text()).not.toContain('生成中'))
  await page.click('生成')
  const asks = execute.mock.calls.map(([ask]) => ask)
  expect(asks.length).toBeGreaterThan(2)
  expect(new Set(asks.map((ask) => JSON.stringify(ask))).size).toBe(1)
  expect(asks[0]).toHaveProperty('id')
})

it('keeps the 说明 of a person whose shots were made, and writing it makes the next version', async () => {
  const { store, execute, nodes } = twoPeople()
  const asset = `${'d'.repeat(64)}.png`
  const recipe = defaultRecipe(store.state.settings, store.state.backend, '')
  const made = { recipe, inputs: [], cast: [{ entityId: 'lin', revisionId: 'v1', pictures: [] }] }
  const params = {
    name: '镜头 1',
    recipe: null,
    results: [{ asset, width: 8, height: 8, made }],
    current: 0,
    size: 320,
    steps: [],
    outputs: {},
  }
  const all = {
    ...nodes,
    ...storyOf('s1', '她回头'),
    ...linOf(undefined, 's1'),
    shot: { id: 'shot', type: 'image', position: { x: 0, y: 0 }, params },
  }
  store.set({ doc: { nodes: all, edges: {} } })
  const film = openFilm(readFilm(all).film, { cuts: {} })
  const lin = film.entities.find(({ name }) => name === '林夏')!
  const page = mount(<SettingPicture writes store={store} film={film} entity={lin} give={() => undefined} />)
  await page.type('林夏 说明', '长发')
  expect(execute).not.toHaveBeenCalled()
  await page.click('保存新版本')
  await vi.waitFor(() => expect(execute).toHaveBeenCalled())
  expect(execute.mock.lastCall![0]).toMatchObject({
    command: 'film.save',
    args: { put: [{ params: { revisions: [{ id: 'v1', notes: '短发' }, { notes: '长发' }] } }, { id: 'shot/episode-1/s1' }] },
  })
})
