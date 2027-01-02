import type { Contribution, Session } from '@picreation/kernel/shared/api'
import { expect, it, onTestFinished, vi } from 'vitest'
import { api } from '../bridge'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { AddPanel, ContextMenu, PANEL, panelSpot } from './AddPanel'
import type { AddFrom, AddRow } from './addRows'
import { intersects } from './geometry'

// The page in a browser, which has no shell: the page's modules read the window and location at import. React checks
// the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const FIELD = '搜索卡片、模型、步骤、命令'

/** A page that may edit an empty project with one plugin's edit step and nothing that runs, `recentAdds` added last. */
function page(recentAdds: string[] = []) {
  const entries = [
    { kind: 'editSteps', plugin: 'cutout', id: 'remove-bg', enabled: true, data: { name: '去背景', media: ['image'], needs: [] } },
  ] as unknown as Contribution[]
  const session = {
    document: { nodes: {}, edges: {} },
    runs: [],
    backend: { models: [], backends: [], runsOn: {} },
    contributions: { entries },
    downloads: { downloads: [] },
    envs: [],
    settings: { model: '', tier: '', width: 512, height: 512, count: 1 },
    models: { models: [] },
    gpu: { devices: [] },
    preferences: { keys: {}, recentAdds },
    principal: { scopes: ['view', 'edit', 'run'] },
  }
  return new Store(session as unknown as Session, { state: 'idle' })
}

function motion(another = false, from: AddFrom = { from: 'output', node: 'p', category: 'video' }) {
  const store = page()
  const model = { id: 'v', name: 'Motion', tiers: [''] }
  const offers = { controls: [], loras: [], vaes: [], samplers: [], schedulers: [] }
  store.set({
    backend: {
      models: [
        { ...model, backend: 'local', capabilities: ['text-to-video'] },
        { ...model, backend: 'web', capabilities: ['image-to-video'] },
        ...(another ? [{ ...model, backend: 'other', capabilities: ['image-to-video'] }] : []),
      ],
      backends: [
        { id: 'local', name: '本机引擎', ready: true, offers },
        { id: 'web', name: '视频平台', ready: true, cloud: true, billed: true, offers },
        ...(another ? [{ id: 'other', name: '另一平台', ready: true, cloud: true, offers }] : []),
      ],
      runsOn: {},
    } as unknown as Session['backend'],
  })
  const pick = vi.fn()
  const runOn = vi.spyOn(api, 'runOn').mockImplementation(async (id, where) => {
    store.set({ backend: { ...store.state.backend, runsOn: { [id]: where } } })
  })
  onTestFinished(() => runOn.mockRestore())
  const shown = mount(
    <AddPanel
      store={store}
      from={from}
      at={{ x: 600, y: 300 }}
      room={{ x: 0, y: 0, w: 1440, h: 900 }}
      solo={null}
      canEdit={() => true}
      close={() => undefined}
      pick={pick}
    />,
  )
  return { store, pick, runOn, shown }
}

it('choosing a first frame explicitly selects the only compatible platform and opens just the draft', async () => {
  const { shown, pick, runOn } = motion()
  expect(shown.text()).toContain('选用云端「视频平台」')
  expect(shown.text()).toContain('价格未知')
  expect(shown.text()).not.toContain('免费')
  expect(runOn).not.toHaveBeenCalled()
  expect(pick).not.toHaveBeenCalled()
  await shown.click('Motion · 首帧')
  expect(runOn.mock.calls).toEqual([['v', 'web']])
  expect(pick).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ action: { do: 'picture', model: 'v', output: 'video', role: 'first' } }),
  )
})

it('Enter on an add-panel model selects the displayed place before opening its unconnected draft', async () => {
  const { store, shown, pick, runOn } = motion(false, { from: 'canvas' })
  const backend = store.state.backend
  await shown.settle(() => store.set({ backend: { ...backend, backends: backend.backends.map((b) => ({ ...b, ready: b.id === 'web' })) } }))
  await shown.type(FIELD, 'Motion')
  expect(shown.text()).toContain('选用云端「视频平台」')
  await shown.press(FIELD, 'Enter')
  expect(runOn.mock.calls).toEqual([['v', 'web']])
  expect(pick).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ action: { do: 'picture', model: 'v', output: 'video' } }))
})

it('waits for the saved location if the RPC finishes before the backend broadcast, then opens the draft once', async () => {
  const { store, shown, pick, runOn } = motion()
  runOn.mockResolvedValueOnce(undefined)
  await shown.click('Motion · 首帧')
  expect(pick).not.toHaveBeenCalled()
  const backend = store.state.backend
  await shown.settle(() => store.pushed({ backend: { ...backend, runsOn: { another: 'web' } } }))
  expect(pick).not.toHaveBeenCalled()
  const saved = { ...backend, runsOn: { v: 'web' } }
  await shown.settle(() => store.pushed({ backend: saved }))
  await shown.settle(() => store.pushed({ backend: { ...saved } }))
  expect(runOn.mock.calls).toEqual([['v', 'web']])
  expect(pick).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ action: { do: 'picture', model: 'v', output: 'video', role: 'first' } }),
  )
})

it.each(['leaving', 'closing', 'losing permission'])('a delayed broadcast cannot open a draft after %s', async (reason) => {
  const { store, shown, pick, runOn } = motion()
  runOn.mockResolvedValueOnce(undefined)
  await shown.click('Motion · 首帧')
  expect(runOn.mock.calls).toEqual([['v', 'web']])
  if (reason === 'closing') shown.show(null)
  else if (reason === 'leaving') await shown.settle(() => store.set({ workspace: 'script' }))
  else await shown.settle(() => store.set({ principal: { ...store.state.principal, scopes: ['view', 'edit'] } }))
  await shown.settle(() => store.pushed({ backend: { ...store.state.backend, runsOn: { v: 'web' } } }))
  expect(pick).not.toHaveBeenCalled()
})

it('a choice overwritten elsewhere does not open the draft and can be tried again', async () => {
  const { store, shown, pick, runOn } = motion()
  const backend = store.state.backend
  runOn.mockResolvedValueOnce(undefined)
  await shown.click('Motion · 首帧')
  await shown.settle(() => store.pushed({ backend: { ...backend, runsOn: { v: 'local' } } }))
  expect(pick).not.toHaveBeenCalled()
  await shown.settle(() => store.pushed({ backend }))
  await shown.click('Motion · 首帧')
  expect(runOn.mock.calls).toEqual([
    ['v', 'web'],
    ['v', 'web'],
  ])
  expect(pick).toHaveBeenCalledTimes(1)
})

it('holding Enter in the add panel cannot choose a location in the menu that opens', async () => {
  const { shown, pick, runOn } = motion(true)
  await shown.press('搜索模型', 'Enter')
  expect(shown.said()).toContain('视频平台')
  const preventDefault = vi.fn()
  await shown.fire('keydown', '视频平台', { key: 'Enter', repeat: true, preventDefault })
  expect(preventDefault).toHaveBeenCalled()
  expect(runOn).not.toHaveBeenCalled()
  expect(pick).not.toHaveBeenCalled()
})

it('a first frame with two compatible locations opens no draft until the user chooses one', async () => {
  const { shown, pick, runOn } = motion(true)
  await shown.click('Motion · 首帧')
  expect(shown.said()).toContain('视频平台')
  expect(shown.said()).toContain('另一平台')
  expect(shown.said()).not.toContain('本机引擎')
  expect(shown.text()).toContain('价格未知')
  expect(shown.text()).not.toContain('免费')
  await shown.click('返回')
  expect(runOn).not.toHaveBeenCalled()
  expect(pick).not.toHaveBeenCalled()
  await shown.click('Motion · 首帧')
  await shown.click('视频平台')
  expect(runOn.mock.calls).toEqual([['v', 'web']])
  expect(pick).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ action: { do: 'picture', model: 'v', output: 'video', role: 'first' } }),
  )
})

it('the add panel never pins a remote place or opens its wired draft without run permission', async () => {
  const { store, shown, pick, runOn } = motion()
  await shown.settle(() => store.set({ principal: { ...store.state.principal, scopes: ['view', 'edit'] } }))
  await shown.press('搜索模型', 'Enter')
  expect(runOn).not.toHaveBeenCalled()
  expect(pick).not.toHaveBeenCalled()
})

function panel(recentAdds?: string[]) {
  const picked: string[] = []
  let closed = 0
  const shown = mount(
    <AddPanel
      store={page(recentAdds)}
      from={{ from: 'canvas' }}
      at={{ x: 0, y: 0 }}
      room={{ x: 0, y: 0, w: 1600, h: 900 }}
      solo={null}
      canEdit={() => true}
      close={() => closed++}
      pick={(row: AddRow) => picked.push(row.name)}
    />,
  )
  return { ...shown, picked, closed: () => closed }
}

it('Enter adds the row the arrows are on, and a row that cannot be used yet is not added', async () => {
  const shown = panel()
  await shown.press(FIELD, 'ArrowDown')
  await shown.press(FIELD, 'Enter')
  // 新视频 needs a model that makes videos, which nothing here runs.
  expect(shown.picked).toEqual([])
  expect(shown.text()).toContain('未安装：没有能生成视频的模型')
  await shown.press(FIELD, 'ArrowUp')
  await shown.press(FIELD, 'Enter')
  expect(shown.picked).toEqual(['新建图片'])
})

it('with nothing selected, an edit step row badges the media it waits for, rather than saying it in a sentence', () => {
  const text = panel().text()
  expect(text).toContain('去背景图片')
  expect(text).not.toContain('去背景先选中一张图片')
})

it('the Enter that adds a row types nothing into the description of the picture it starts', async () => {
  const shown = panel()
  expect(await shown.press(FIELD, 'Enter')).toBe(true)
  expect(shown.picked).toEqual(['新建图片'])
})

it('最近 lists what the preferences kept as added last, as after a restart', () => {
  // 新建画框 heads the list under 最近, before the 卡片 it is otherwise among.
  expect(panel(['node:frame']).text()).toContain('最近新建画框卡片')
})

it('Tab completes the query to the row the arrows are on', async () => {
  const shown = panel()
  await shown.type(FIELD, '图')
  expect(shown.said()).toEqual(expect.arrayContaining(['新建图片', '导入图片、视频或音频…']))
  await shown.press(FIELD, 'Tab')
  expect(shown.said()).toContain('新建图片')
  expect(shown.said()).not.toContain('导入图片、视频或音频…')
})

it('Escape clears the query, then leaves the chip, then closes the panel', async () => {
  const shown = panel()
  await shown.click('编辑')
  await shown.type(FIELD, '图')
  expect(shown.said()).not.toContain('去背景：先选中一张图片')
  await shown.press(FIELD, 'Escape')
  expect(shown.said()).toContain('去背景：先选中一张图片')
  expect(shown.said()).not.toContain('新建图片')
  await shown.press(FIELD, 'Escape')
  expect(shown.said()).toContain('新建图片')
  expect(shown.closed()).toBe(0)
  await shown.press(FIELD, 'Escape')
  expect(shown.closed()).toBe(1)
})

it.each([
  ['a chip', 'ui-chip', true],
  ['the search field itself, to place the caret', FIELD, false],
])('a press on %s keeps the keys in the search field', async (_, name, kept) => {
  const shown = panel()
  const preventDefault = vi.fn()
  await shown.fire('mousedown', name, { button: 0, preventDefault })
  expect(preventDefault).toHaveBeenCalledTimes(kept ? 1 : 0)
})

// The inspector rests from x 1260; a wire was let go 230 px right of its picture, whose card ends at x 770.
it.each([
  ['beside the picture its wire came from', { x: 400, y: 200, w: 370, h: 500 }],
  ['further from the picture its wire came from', { x: 100, y: 200, w: 370, h: 500 }],
])('the add panel and its preview stay left of the inspector and off the card %s', (_, source) => {
  const room = { x: 64, y: 56, w: 1180, h: 836 }
  const shown = mount(
    <AddPanel
      store={page()}
      from={{ from: 'output', node: 'p' }}
      at={{ x: 1000, y: 300 }}
      room={room}
      source={source}
      solo={null}
      canEdit={() => true}
      close={() => undefined}
      pick={() => undefined}
    />,
  )
  const px = (style: Record<string, unknown> | undefined, side: string) => (style ? parseFloat(String(style[side])) : null)
  const panel = { x: px(shown.styleOf('add-panel'), 'left') ?? 0, y: px(shown.styleOf('add-panel'), 'top') ?? 0, w: 340, h: 460 }
  const left = px(shown.styleOf('add-about'), 'left')
  const preview = left === null ? null : { x: panel.x + left, y: panel.y, w: 260, h: 460 }
  const crosses = (r: { x: number; y: number; w: number; h: number }) =>
    r.x + r.w > room.x + room.w || (r.x < source.x + source.w && source.x < r.x + r.w)
  expect([crosses(panel), !!preview && crosses(preview)]).toEqual([false, false])
})

it('a wire let go just right of its picture, near the room edge, opens the panel off the picture and off the wire end', () => {
  const room = { x: 64, y: 56, w: 1180, h: 836 }
  const source = { x: 800, y: 560, w: 290, h: 300 }
  const at = { x: room.x + room.w - 140, y: 600 }
  const box = { ...panelSpot(at, room, source), ...PANEL }
  const end = { ...at, w: 1, h: 1 }
  expect([intersects(box, source), intersects(box, end)]).toEqual([false, false])
})

it.each([
  // Beside the inspector: right of the point there is no room, and left of it is the card the wire came from.
  [
    'beside the inspector, where right of it is the room’s edge and left of it the card',
    { x: 64, y: 56, w: 1188, h: 907 },
    { x: 1120, y: 200 },
    { x: 700, y: 120, w: 330, h: 420 },
  ],
  // Near the window's right edge, the card just left of the point, its controls along its foot.
  [
    'near the window’s edge, just right of the card',
    { x: 64, y: 56, w: 1524, h: 907 },
    { x: 1480, y: 420 },
    { x: 990, y: 200, w: 298, h: 420 },
  ],
])('a wire let go %s opens the panel on a free side, off the card and the wire’s end', (_, room, at, source) => {
  const box = { ...panelSpot(at, room, source), ...PANEL }
  expect([intersects(box, source), intersects(box, { ...at, w: 1, h: 1 })]).toEqual([false, false])
})

it('a wire let go under the inspector opens the panel in a free gap near it, off the other cards on the canvas', () => {
  // The room ends at the inspector, x 1244; the wire ends under it. Right of the card is too narrow for the panel, and
  // left of it two other cards leave one gap between them.
  const room = { x: 64, y: 56, w: 1180, h: 907 }
  const at = { x: 1378, y: 334 }
  const source = { x: 570, y: 300, w: 330, h: 420 }
  const others = [
    { x: 100, y: 40, w: 300, h: 150 },
    { x: 100, y: 670, w: 300, h: 250 },
  ]
  const box = { ...panelSpot(at, room, source, others), ...PANEL }
  expect([source, ...others].map((r) => intersects(box, r))).toEqual([false, false, false])
})

it('a wire let go near the room’s right edge opens the preview off the wire end, where the panel left it', () => {
  const room = { x: 64, y: 56, w: 1180, h: 836 }
  const at = { x: 950, y: 300 }
  const shown = mount(
    <AddPanel
      store={page()}
      from={{ from: 'output', node: 'p' }}
      at={at}
      room={room}
      source={{ x: 80, y: 600, w: 200, h: 200 }}
      solo={null}
      canEdit={() => true}
      close={() => undefined}
      pick={() => undefined}
    />,
  )
  const px = (name: string, side: string) => parseFloat(String(shown.styleOf(name)?.[side]))
  const preview = { x: px('add-panel', 'left') + px('add-about', 'left'), y: px('add-panel', 'top'), w: 260, h: 460 }
  expect({ shown: !Number.isNaN(preview.x), onEnd: intersects(preview, { ...at, w: 1, h: 1 }) }).toEqual({ shown: true, onEnd: false })
})

type Box = readonly [x: number, y: number, w: number, h: number]
const rectOf = ([x, y, w, h]: Box) => ({ x, y, w, h })
const ROOM: Box = [64, 56, 1180, 836]

/**
 * The add panel 图生视频 asks with, from box `by`, for the card drawn at `source`, as a browser lays it out, `tall` px tall
 * until it is told to be another height.
 */
function asked(source: Box, by: Box, room = ROOM, tall = 300) {
  const shown = mount(null)
  let height = tall
  // The fake DOM's elements have no size.
  const element = Object.getPrototypeOf(document.body) as object
  Object.defineProperty(element, 'offsetHeight', { configurable: true, get: () => height })
  onTestFinished(() => void Reflect.deleteProperty(element, 'offsetHeight'))
  shown.show(
    <AddPanel
      store={page()}
      from={{ from: 'output', node: 'p', category: 'video' }}
      at={{ x: source[0] + source[2], y: source[1] }}
      by={rectOf(by)}
      room={rectOf(room)}
      source={rectOf(source)}
      solo={null}
      canEdit={() => true}
      close={() => undefined}
      pick={() => undefined}
    />,
  )
  const at = () => ['left', 'top'].map((side) => parseFloat(String(shown.styleOf('add-panel')?.[side])))
  return { ...shown, at, grow: (to: number) => (height = to) }
}

// Each card as drawn with its controls, and the button of its toolbar, or the point right-clicked, that asked.
it.each<[string, [number, number], ...Parameters<typeof asked>]>([
  ['under its button, of a toolbar below the card', [560, 452], [400, 70, 372, 330], [560, 416, 96, 28]],
  ['over its button, of a toolbar above the card', [560, 168], [400, 520, 372, 330], [560, 476, 96, 28]],
  ['beside the card, with too little room over its button', [780, 360], [400, 368, 372, 330], [560, 324, 96, 28]],
  ['beside the card, on the side nearer the right-click', [132, 458], [480, 300, 372, 330], [520, 450, 0, 0]],
  ['beside its button, of a toolbar wider than the card', [468, 424], [836, 471, 186, 194], [816, 427, 87, 28], [64, 56, 1032, 836], 460],
  ['under its button, on a card with no room beside it', [600, 100], [100, 60, 1100, 820], [600, 64, 96, 28]],
  ['over its button by the window’s foot, on a card with no room beside it', [600, 408], [100, -300, 1100, 1000], [600, 716, 96, 28]],
  ['at a phone’s right edge, whose room is narrower than it', [42, 448], [80, 200, 240, 200], [100, 412, 96, 28], [64, 56, 326, 700]],
])('the add panel 图生视频 asks with opens %s', (_, at, ...from) => {
  expect(asked(...from).at()).toEqual(at)
})

it('the add panel stands still as a search shortens its list', async () => {
  const shown = asked([400, 520, 372, 330], [560, 476, 96, 28])
  const before = shown.at()
  shown.grow(120)
  await shown.type('搜索模型', '没有这个')
  expect(shown.at()).toEqual(before)
})

it('Escape that closes the add panel gives the focus back to the button that asked for it', async () => {
  const heard = vi.fn()
  let button: HTMLButtonElement | null = null
  const screen = (panel: boolean) => (
    <>
      <button ref={(el) => void (button = el)} onKeyDown={(e) => heard(e.key)} />
      {panel && (
        <AddPanel
          store={page()}
          from={{ from: 'output', node: 'p', category: 'video' }}
          at={{ x: 600, y: 300 }}
          room={{ x: 0, y: 0, w: 1440, h: 900 }}
          solo={null}
          canEdit={() => true}
          close={() => undefined}
          pick={() => undefined}
        />
      )}
    </>
  )
  const shown = mount(screen(false))
  // The fake DOM does not tell what has the focus.
  Object.assign(document, { activeElement: button })
  shown.show(screen(true))
  await shown.key('Escape')
  shown.show(screen(false))
  await shown.key('Enter')
  expect(heard.mock.calls).toEqual([['Enter']])
})

it('a right-click menu does what its entry says once, and closes', async () => {
  const done: string[] = []
  let closed = 0
  const shown = mount(
    <ContextMenu
      label="这条线"
      entries={[
        { label: '参考', picked: true, run: () => done.push('参考') },
        { label: '底图', picked: false, run: () => done.push('底图') },
        'line',
        { label: '断开', run: () => done.push('断开') },
      ]}
      at={{ x: 0, y: 0 }}
      room={{ w: 1600, h: 900 }}
      close={() => closed++}
    />,
  )
  await shown.click('断开')
  expect(done).toEqual(['断开'])
  expect(closed).toBe(1)
})
