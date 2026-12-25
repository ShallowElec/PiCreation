/** 选择对象 on the page of one picture: the look before the first click, and where a click goes that costs. */
import { STRUCK_REASON, type BackendInfo, type Contribution, type Session } from '@picreation/kernel/shared/api'
import { SERVER_MACHINE } from '@picreation/kernel/shared/calls/machines'
import { IMAGE } from '@picreation/kernel/shared/image'
import { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { EditTool } from './EditLayer'
import { useEditing } from './hooks/useEditMode'
import { MarkStrip } from './MarkStrip'
import { chooseMaskMode } from './MaskTool'

// The page in a browser, which has no shell: the page's modules read the window and location at import. React checks
// the window for a focused iframe on each commit, and `act` warns unless told it runs in a test. Where a chip's menu
// opens is measured against the window.
vi.hoisted(() => {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { HTMLIFrameElement: class {} }))
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  // A mask from elsewhere is drawn afresh, and is there at once.
  vi.stubGlobal(
    'Image',
    class {
      onload = () => undefined
      set src(_: string) {
        queueMicrotask(() => this.onload())
      }
    },
  )
  vi.stubGlobal('innerWidth', 1920)
  vi.stubGlobal('innerHeight', 1080)
})

// No check of the steps is due while the clock stands.
beforeEach(() => void vi.useFakeTimers())
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  act(() => chooseMaskMode('brush'))
})

const KIND = 'test.steps:paint'
/** Long enough, in ms, for a price that has come to be read. */
const READ = 500
const RECT = { x: 0, y: 0, w: 4, h: 4 }

/**
 * A tool that marks a part in hand on a 4×4 picture, with 选择对象 pressed, as the app's owner sees it: the engine here
 * has its model (184 MB) still to fetch until `stand` says it is ready; with `platform`, fal can select too. `asked` is
 * what looked for objects.
 */
async function objects(platform = false, scopes = ['view', 'edit', 'run', 'admin']) {
  const params = { name: 'p', recipe: null, results: [{ asset: `${'a'.repeat(64)}.png`, width: 4, height: 4 }], current: 0, size: 260 }
  const document = { nodes: { p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params } }, edges: {} }
  const settings = { area: { type: 'mask', title: '选区', required: '在图上涂出要重绘的部分' } }
  const data = { name: '局部重绘', version: 1, media: ['image'], needs: [], defaults: { area: null }, settings }
  const kind = { kind: 'editSteps', plugin: 'test.steps', id: 'paint', enabled: true, data } as unknown as Contribution<'editSteps'>
  const session = {
    ...{ document, rev: 0, runs: [], envs: [], components: [], plugins: { plugins: [] }, contributions: { entries: [kind] } },
    ...{ backend: { models: [], backends: [], runsOn: {} }, principal: { scopes }, preferences: { keys: {}, taskModels: {} } },
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const model = (backend: string, id: string) => ({ id, name: id, backend, tiers: [], capabilities: ['segment'] })
  const stand = (ready: boolean, starting = false) => {
    const item = { id: 'sam', kind: 'model', name: 'SAM', size: 184e6, state: ready ? 'installed' : 'available', capabilities: ['segment'] }
    const engine = { id: 'onnx', name: 'ONNX Runtime', plugin: 'p', ready, library: { items: [item] } }
    const fal = { id: 'fal', name: 'fal', plugin: 'f', ready: true, cloud: true }
    const backend = {
      models: [...(ready ? [model('onnx', 'sam')] : []), ...(platform ? [model('fal', 'cloud:fal:sam')] : [])],
      backends: [engine, ...(platform ? [fal] : [])],
      runsOn: {},
      starting,
    }
    store.set({ backend: backend as unknown as BackendInfo })
  }
  stand(false)
  vi.spyOn(api, 'savePreferences').mockResolvedValue(undefined)
  const select = vi.spyOn(api, 'selectObject').mockReturnValue(new Promise(() => undefined))
  const asked = () => select.mock.calls.map(([, points, ...on]) => [points.length, ...on])
  const kinds = new Map([[KIND, kind]])
  let state: ReturnType<typeof useEditing> | null = null
  function Page() {
    state = useEditing(store, kinds)
    const { page } = state
    return (
      page && (
        <>
          <MarkStrip store={store} page={page} />
          <EditTool store={store} page={page} rect={RECT} frame={page.link!.in!} />
        </>
      )
    )
  }
  const page = mount(<Page />)
  act(() =>
    state!.setEditing({
      ...{ node: 'p', step: null, hand: { kind: KIND, id: 's', start: { area: null } }, marking: false },
      ...{ held: false, peek: null, focused: false, back: { x: 0, y: 0, z: 1 }, had: new Map() },
    }),
  )
  await page.click('选择对象')
  const mask = (n: string) => state!.page!.set.now({ area: `${n.repeat(64)}.png` })
  const click = () => page.fire('pointerdown', 'mask-tool', { button: 0, buttons: 1, pointerId: 1, clientX: 2, clientY: 2 })
  return { page, store, click, mask, asked, stand: (...now: Parameters<typeof stand>) => page.settle(() => stand(...now)) }
}

it('the picture is looked at before the first click, once 选择对象 is in hand and what it needs is there', async () => {
  const { asked, stand } = await objects()
  const early = asked()
  await stand(true)
  expect({ early, then: asked() }).toEqual({ early: [], then: [[0]] })
})

it('an object clicked while what finds it is still being fetched is looked for once that is there', async () => {
  const { click, asked, stand } = await objects()
  await click()
  // Another engine starts meanwhile, during which none can be told to lack anything.
  await stand(false, true)
  const early = asked()
  await stand(true)
  expect({ early, then: asked() }).toEqual({ early: [], then: [[1]] })
})

it('a platform ready to select is offered in the card with its price, and gets the click that waits once it is chosen there', async () => {
  const { page, store, click, asked } = await objects(true)
  await click()
  const before = { asked: asked(), card: page.text().includes('首次使用需下载约 185 MB下载用 fal价格未知') }
  await page.click('用 fal价格未知')
  const { taskModels } = store.state.preferences
  expect({ before, taskModels, asked: asked(), card: page.text().includes('首次使用') }).toEqual({
    before: { asked: [], card: true },
    taskModels: { segment: { on: 'fal', model: 'cloud:fal:sam', prices: [] } },
    asked: [[1, { on: 'fal', model: 'cloud:fal:sam', prices: [] }]],
    card: false,
  })
})

it('a click kept while the model is fetched goes nowhere when the engine here gives up, and the card says why', async () => {
  const { page, store, click, asked } = await objects(true)
  await click()
  const { backend } = store.state
  const [engine, fal] = backend.backends
  const { library: _, ...crashed } = { ...engine!, problem: STRUCK_REASON }
  await page.settle(() => store.set({ backend: { ...backend, backends: [crashed, fal!] } }))
  const card = page.text().includes(`「ONNX Runtime」：${STRUCK_REASON}用 fal价格未知`)
  expect({ asked: asked(), card }).toEqual({ asked: [], card: true })
})

it('a server’s member, who installs nothing there, is asked too before a platform gets a click, and sees that it does', async () => {
  const { page, store, click, asked } = await objects(true, ['view', 'edit', 'run'])
  await page.settle(() => store.set({ server: {} as Session['server'] }))
  await click()
  const before = { asked: asked(), card: page.text().includes('「ONNX Runtime」：联系所有者安装用 fal价格未知') }
  await page.click('用 fal价格未知')
  await page.click('运行于：fal，价格未知')
  const list = page.text().includes('服务器')
  await page.click('服务器')
  expect({ before, list, taken: store.state.preferences.taskModels }).toEqual({
    before: { asked: [], card: true },
    list: true,
    taken: {},
  })
})

it('an engine of the server with a price is offered with it as a platform is, and gets no click before', async () => {
  const { page, store, click, asked } = await objects(false, ['view', 'edit', 'run'])
  const { backend } = store.state
  const prices = [{ tier: '', per: 'hour', amount: 6, currency: 'CNY' }]
  const priced = { id: 'd', name: 'Diffusers（服务器）', ownName: 'Diffusers', plugin: 'd', machine: SERVER_MACHINE, ready: true }
  const model = { id: 'sam2', name: 'SAM', backend: 'd', tiers: [], capabilities: ['segment'], prices }
  await page.settle(() =>
    store.set({ backend: { ...backend, models: [model], backends: [...backend.backends, priced] } as unknown as BackendInfo }),
  )
  await page.click('选择对象')
  await click()
  const before = { asked: asked(), card: page.text().includes('用 Diffusers¥6.00/小时') }
  await page.click('用 Diffusers¥6.00/小时')
  const named = asked()
  await page.click('运行于：Diffusers，¥6.00/小时')
  await page.click('自动')
  expect({ before, named, taken: store.state.preferences.taskModels }).toEqual({
    before: { asked: [], card: true },
    named: [[1, { on: 'd', model: 'sam2', prices }]],
    taken: {},
  })
})

it.each([
  ['is asked for again once it asks more', 5, [1], /用 falUS\$0\.05\/次/],
  ['holds when it asks less, and the strip says what that is', 1, [1, 2], /清除falUS\$0\.01\/次/],
])('a yes to a platform at its price %s', async (_, amount, clicks, says) => {
  const { page, store, click, asked } = await objects(true)
  const prices = (cents: number) => [{ tier: '', per: 'run' as const, amount: cents / 100, currency: 'USD' }]
  const list = (cents: number) =>
    page.settle(() => {
      const { backend } = store.state
      store.set({ backend: { ...backend, models: backend.models.map((m) => ({ ...m, prices: prices(cents) })) } })
    })
  await list(2)
  await click()
  await page.click('用 falUS$0.02/次')
  await list(amount)
  await click()
  const agreed = { on: 'fal', model: 'cloud:fal:sam', prices: prices(2) }
  expect([asked(), page.text()]).toEqual([clicks.map((n) => [n, agreed]), expect.stringMatching(says)])
})

it('a click that a platform listing no price asks one for says it, and the next is the yes to that', async () => {
  const { page, store, click, asked } = await objects(true)
  await page.click('用 fal价格未知')
  const why = '重试约 US$0.90。运行前未显示「fal」的价格'
  vi.mocked(api.selectObject).mockResolvedValueOnce({ why, cost: { amount: 0.9, currency: 'USD' } })
  await click()
  const kept = () => store.state.preferences.taskModels['segment']
  const before = { said: page.text().includes(why), kept: kept(), chip: page.text().includes('fal价格未知') }
  vi.advanceTimersByTime(READ)
  await click()
  const unknown = { on: 'fal', model: 'cloud:fal:sam', prices: [] }
  const told = { ...unknown, prices: [{ tier: '', per: 'run', amount: 0.9, currency: 'USD' }] }
  expect({ before, asked: asked(), kept: kept(), chip: page.text().includes('falUS$0.90/次') }).toEqual({
    before: { said: true, kept: unknown, chip: true },
    asked: [unknown, told].map((at) => [1, at]),
    kept: told,
    chip: true,
  })
})

it.each<[string, (page: Awaited<ReturnType<typeof objects>>) => unknown]>([
  ['has only just come', () => undefined],
  [
    'went with the way to mark, taken again since',
    async ({ page }) => {
      vi.advanceTimersByTime(READ)
      await page.click('画笔')
      await page.click('选择对象')
    },
  ],
  [
    'went as another mask took the place of the one marked',
    async ({ page, mask }) => {
      vi.advanceTimersByTime(READ)
      await page.settle(() => mask('b'))
    },
  ],
  [
    'was asked by the platform before it listed another',
    async ({ page, store }) => {
      vi.advanceTimersByTime(READ)
      const { backend } = store.state
      const prices = [{ tier: 'standard', per: 'run' as const, amount: 1, currency: 'USD' }]
      await page.settle(() => store.set({ backend: { ...backend, models: backend.models.map((m) => ({ ...m, prices })) } }))
      await page.click('用 falUS$1.00/次')
    },
  ],
])('a click is no yes to a price a click was not sent for that %s', async (_, since) => {
  const here = await objects(true)
  const { page, store, click, asked } = here
  await page.click('用 fal价格未知')
  vi.mocked(api.selectObject).mockResolvedValue({ why: '重试约 US$0.90', cost: { amount: 0.9, currency: 'USD' } })
  await click()
  await since(here)
  const agreed = store.state.preferences.taskModels['segment']
  await click()
  expect([asked().at(-1), store.state.preferences.taskModels['segment']]).toEqual([[1, agreed], agreed])
})

it('a yes an older app kept, with no word of its price, is asked for again at the price there is', async () => {
  const { page, store, click, asked } = await objects(true)
  const { backend, preferences } = store.state
  const priced = backend.models.map((m) => ({ ...m, prices: [{ tier: '', per: 'run' as const, amount: 0.02, currency: 'USD' }] }))
  const taskModels = { segment: { on: 'fal', model: 'cloud:fal:sam' } }
  await page.settle(() => store.set({ backend: { ...backend, models: priced }, preferences: { ...preferences, taskModels } }))
  await click()
  expect([asked(), page.text()]).toEqual([[], expect.stringContaining('用 falUS$0.02/次')])
})

it('a yes to one platform is none to another that offers the same model', async () => {
  const { page, store, click, asked } = await objects(true)
  await page.click('用 fal价格未知')
  const { backend } = store.state
  const moved = {
    models: backend.models.map((m) => ({ ...m, backend: 'rep' })),
    backends: backend.backends.map((b) => (b.id === 'fal' ? { ...b, id: 'rep', name: 'Replicate' } : b)),
  }
  await page.settle(() => store.set({ backend: { ...backend, ...moved } }))
  await click()
  expect({ asked: asked(), card: page.text().includes('用 Replicate价格未知') }).toEqual({ asked: [], card: true })
})

it('while a platform selects, the end of the strip says so and leads back to this computer', async () => {
  const { page, click, asked, stand } = await objects(true)
  await page.click('用 fal价格未知')
  await page.click('运行于：fal，价格未知')
  const list = page.text().includes('本机需下载约 185 MB')
  await page.click('本机需下载约 185 MB')
  await click()
  const back = { asked: asked(), card: page.text().includes('首次使用需下载约 185 MB') }
  await stand(true)
  expect({ list, back, then: asked() }).toEqual({ list: true, back: { asked: [], card: true }, then: [[1]] })
})
