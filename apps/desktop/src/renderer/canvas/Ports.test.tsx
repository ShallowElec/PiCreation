import type { Session } from '@picreation/kernel/shared/api'
import type { Socket } from '@picreation/kernel/shared/image'
import { expect, it, vi } from 'vitest'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { CardTiers } from './lod'
import { besidePort, PickBanner, PortPopover, WireLabels } from './Ports'
import { View } from './view'
import { Wires } from './wires'

// The page's modules read the window and location at import. React checks the window for a focused iframe on each
// commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

it.each([
  ['a port the model can take offers to add a picture or pick one on the canvas', null, ['添加', '从画布选'], '未连接', 'pick'],
  ['a port the model cannot take says why and offers another model', '这个模型不接受底图', ['换模型'], '这个模型不接受底图', 'changeModel'],
] as const)('%s', async (_, blocker, buttons, says, last) => {
  const done: string[] = []
  const page = mount(
    <PortPopover
      view={new View()}
      rect={{ x: 0, y: 0, w: 320, h: 240 }}
      role="init"
      connected={0}
      blocker={blocker}
      pickWhy={null}
      add={() => done.push('add')}
      pick={() => done.push('pick')}
      changeModel={() => done.push('changeModel')}
    />,
  )
  expect(page.said()).toEqual(buttons)
  expect(page.text()).toContain(says)

  await page.click(buttons.at(-1) as string)
  expect(done).toEqual([last])
})

it('with nothing on the canvas that can feed the port, 从画布选 is greyed, says why and picks nothing', async () => {
  const done: string[] = []
  const page = mount(
    <PortPopover
      view={new View()}
      rect={{ x: 0, y: 0, w: 320, h: 240 }}
      role="reference"
      connected={2}
      blocker={null}
      pickWhy="画布上没有能连到「参考」的图片"
      add={() => done.push('add')}
      pick={() => done.push('pick')}
    />,
  )
  await page.click('从画布选')
  expect({
    says: page.text().includes('已连接2'),
    greyed: page.tagged('button').find((b) => b['data-tip'] === '画布上没有能连到「参考」的图片')?.['aria-disabled'],
    done,
  }).toEqual({ says: true, greyed: 'true', done: [] })
})

const SIZE = { w: 200, h: 120 }
const ROOM = { w: 1200, h: 800 }
it.each([
  ['left of the port, centred on it, when there is room there', { x: 600, y: 400 }, { x: 378, y: 340 }],
  ['right of the port when the rail leaves no room left of it', { x: 200, y: 400 }, { x: 222, y: 340 }],
  ['moved down to stay inside when the port is near the top', { x: 600, y: 20 }, { x: 378, y: 8 }],
  ['moved up to stay inside when the port is near the bottom', { x: 600, y: 790 }, { x: 378, y: 672 }],
  ['moved in from the right edge when neither side has room', { x: 1150, y: 400 }, { x: 928, y: 340 }],
])('a port’s popover opens %s', (_, port, at) => {
  expect(besidePort(port, SIZE, ROOM, 64)).toEqual(at)
})

it('the label of the wire selected shows the role it was changed to', async () => {
  const edge = (port: Socket) => ({ e: { id: 'e', from: { node: 'a', port: 'out' }, to: { node: 'b', port } } })
  const line = (role: Socket) => ({ id: 'e', from: 'a', to: 'b', a: RECT, b: RECT, ends: ['a', 'b'] as const, role, real: true })
  const session = {
    document: { nodes: {}, edges: edge('init') },
    runs: [],
    backend: { models: [], backends: [] },
    contributions: { entries: [] },
    preferences: { keys: {} },
    principal: { scopes: ['view', 'edit'] },
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const wires = new Wires()
  const lines = (role: Socket) =>
    wires.set({
      lines: [line(role)],
      rectOf: () => RECT,
      boxOf: () => RECT,
      cardsIn: () => [],
      framesIn: () => [],
      chrome: [],
      grids: new Map(),
      selected: new Set(),
      wire: 'e',
      drawing: () => null,
      tierOf: () => 'full',
      flowing: new Set(),
      springs: false,
    })
  lines('init')
  const page = mount(<WireLabels store={store} wires={wires} tiers={new CardTiers()} select={() => undefined} />)
  // As the canvas hears of it: the document first, then the lines drawn from it.
  await page.settle(() => {
    store.set({ doc: { ...store.state.doc, edges: edge('control') } })
    lines('control')
  })
  expect(page.text()).toBe('构图')
})

it.each([
  ['a page that may edit opens it to change the line', ['view', 'edit'], ['取轮廓和姿态']],
  ['a page that may only look reads it and opens nothing', ['view'], []],
])('the label of a wire: %s', (_, scopes, buttons) => {
  const session = {
    document: { nodes: {}, edges: { e: { id: 'e', from: { node: 'a', port: 'out' }, to: { node: 'b', port: 'control' } } } },
    runs: [],
    backend: { models: [], backends: [] },
    principal: { scopes },
    preferences: {},
    contributions: { entries: [] },
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const wires = new Wires()
  wires.set({
    lines: [{ id: 'e', from: 'a', to: 'b', a: RECT, b: RECT, ends: ['a', 'b'] as const, role: 'control', real: true }],
    rectOf: () => RECT,
    boxOf: () => RECT,
    cardsIn: () => [],
    framesIn: () => [],
    chrome: [],
    grids: new Map(),
    selected: new Set(),
    wire: 'e',
    drawing: () => null,
    tierOf: () => 'full',
    flowing: new Set(),
    springs: false,
  })
  const page = mount(<WireLabels store={store} wires={wires} tiers={new CardTiers()} select={() => undefined} />)
  expect({ text: page.text(), buttons: page.tagged('button').map((b) => b['aria-description']) }).toEqual({ text: '构图', buttons })
})

it.each<[string, Socket, { name?: string; max?: number }, string, string]>([
  ['omits any multi-image claim when the model declares no max', 'reference', { name: '参考图' }, '参考图', '最多'],
  [
    'explains 原图 as instruction editing without redraw phrasing and omits cap when max is 1',
    'init',
    { name: '原图', max: 1 },
    '按指令编辑这张图',
    '重绘',
  ],
  ['keeps redraw phrasing for 底图', 'init', { name: '底图', max: 1 }, '在这张上重绘', '最多'],
  ['shows the declared cap when max exceeds 1', 'reference', { name: '参考图', max: 4 }, '最多 4 张', '可接多张'],
])('a port popover %s', (_, role, extra, has, lacks) => {
  const page = mount(
    <PortPopover view={new View()} rect={RECT} role={role} {...extra} connected={0} blocker={null} pickWhy={null} pick={() => undefined} />,
  )
  expect({
    has: page.text().includes(has),
    lacks: page.text().includes(lacks),
    multi: page.text().includes('可接多张'),
  }).toEqual({ has: true, lacks: false, multi: false })
})

it.each<[string, string | undefined, string]>([
  ['uses the caller-provided slot name when given', '原图', '连到「原图」'],
  ['falls back to the default role name otherwise', undefined, '连到「底图」'],
])('a pick banner %s', (_, name, says) => {
  const page = mount(<PickBanner role="init" {...(name ? { name } : {})} cancel={() => undefined} />)
  expect(page.text()).toContain(says)
})

const RECT = { x: 0, y: 0, w: 320, h: 240 }
