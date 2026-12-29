import type { NodeRecord } from '@picreation/core'
import { thumbUrl, type BackendInfo, type Session } from '@picreation/kernel/shared/api'
import type { Presence } from '@picreation/kernel/shared/auth'
import { defaultRecipe, IMAGE, nodeRect, PROMPT, readImage, type Socket } from '@picreation/kernel/shared/image'
import { TEXT } from '@picreation/kernel/shared/text'
import type { ComponentProps } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createText, type Arriving } from '../../actions'
import { api, client } from '../../bridge'
import { mount } from '../../fakeDom'
import { Store, useStore } from '../../store'
import { cardRect } from '../geometry'
import { sourcesFor } from '../hooks/usePortPick'
import { useScene } from '../hooks/useScene'
import { useSelection } from '../hooks/useShowNode'
import { createIndex } from '../spatial'
import { View } from '../view'
import { NodesLayer, type Picture } from './NodesLayer'

// The page in a browser on the kernel's machine: the page's modules read the window and location at import. React
// checks the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
const browser = vi.hoisted(() => {
  const stub = { HTMLIFrameElement: class {}, devicePixelRatio: 1, addEventListener: () => undefined }
  vi.stubGlobal('window', stub)
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  // Moving the camera ends any glide under way, which Node has no frames for.
  vi.stubGlobal('cancelAnimationFrame', () => undefined)
  return stub
})

beforeEach(() => vi.useFakeTimers())
afterEach(() => {
  browser.devicePixelRatio = 1
  vi.useRealTimers()
})

const MADE = `${'a'.repeat(64)}.png`
const IMPORTED: NodeRecord = {
  id: 'n1',
  type: IMAGE,
  position: { x: 0, y: 0 },
  params: { name: '灯塔', recipe: null, results: [{ asset: MADE, width: 4, height: 3 }], current: 0, size: 320 },
}
/** A picture whose description changed since its result was made: out of date. */
const made = defaultRecipe(
  { model: '', tier: 'high', width: 1024, height: 768, count: 1 },
  { models: [], capabilities: [], samplers: [], schedulers: [], controls: [] },
  '灯塔',
)
const STALE: NodeRecord = {
  ...IMPORTED,
  params: {
    ...IMPORTED.params,
    recipe: { ...made, prompt: '雾中灯塔' },
    results: [{ asset: MADE, width: 4, height: 3, made: { recipe: made, inputs: [], seed: 1 } }],
  },
}

/**
 * The nodes layer with picture `node` (`n1`) in view, edited on its own if `editing`, and after it in the document
 * `others`, pictures or nodes drawn as other cards, in view too.
 */
function layer(
  node: NodeRecord = IMPORTED,
  editing = false,
  others: NodeRecord[] = [],
  picking: Socket | null = null,
  clients: Presence[] = [],
) {
  const nodes = [node, ...others]
  const pictures = nodes.flatMap((n): Picture[] => {
    const p = readImage(n)
    return p ? [{ node: n, p, rect: nodeRect(n, p), frame: undefined }] : []
  })
  const cards = nodes.filter((n) => !readImage(n)).map((n) => ({ node: n }))
  const rects = new Map([...pictures.map((i) => [i.node.id, i.rect] as const), ...cards.map((c) => [c.node.id, cardRect(c.node)] as const)])
  const index = createIndex(Array.from(rects, ([id, rect]) => ({ id, rect })))
  const store = new Store(
    {
      document: { nodes: Object.fromEntries(nodes.map((n) => [n.id, n])), edges: {} },
      rev: 0,
      history: {},
      runs: [],
      preferences: {},
      principal: { id: 'me', scopes: ['view', 'edit', 'run'] },
      contributions: { entries: [] },
      plugins: { plugins: [], problems: [] },
      // What a card reads to tell what its recipe lacks to run here.
      backend: { models: [], backends: [], runsOn: {} },
      models: { models: [] },
    } as unknown as Session,
    { state: 'idle' },
  )
  store.set({ clients })
  const view = new View()
  const none = () => undefined
  const decoded: string[] = []
  vi.stubGlobal(
    'Image',
    class {
      src = ''
      decode = () => {
        decoded.push(this.src)
        return Promise.resolve()
      }
    },
  )
  const scene = (solo: string | null = null, arriving: Arriving[] = [], hidden = new Map<string, string>()) => (
    <NodesLayer
      store={store}
      view={view}
      writing={null}
      doc={store.state.doc}
      run={undefined}
      state={null}
      backend={{ models: [], backends: [], runsOn: {} } as unknown as BackendInfo}
      items={pictures}
      cards={cards}
      rectOf={(id) => rects.get(id) ?? null}
      index={index}
      hidden={hidden}
      selected={new Set(solo ? [solo] : [])}
      solo={solo}
      open={undefined}
      moving={[]}
      near={new Set(nodes.map((n) => n.id))}
      zoom={1}
      actions={{ run: none, cancel: none, fix: none, review: none, select: none, edit: none, askPrompt: none }}
      editing={editing ? 'n1' : null}
      link={null}
      picking={picking && { node: 'n1', sources: sourcesFor(store.state.doc, { node: 'n1', role: picking }, store.state.backend) }}
      dropping={null}
      arriving={arriving}
      quiet={false}
      pulsed={null}
      found={null}
      picks={{}}
    />
  )
  const page = mount(scene())
  return { store, page, view, scene, decoded, tier: () => page.tagged('div').find((a) => a['data-node'] === 'n1')?.['data-tier'] }
}

it('draws a picture as a card at a tier', async () => {
  const { page, tier } = layer()
  await page.settle()
  expect(tier()).toBe('full')
})

it('marks only the reviewed take on its card, until the next prompt, without changing favourites', async () => {
  const results = [
    { asset: MADE, width: 4, height: 3 },
    { asset: `${'b'.repeat(64)}.png`, width: 4, height: 3, liked: true },
  ]
  const card = (current: number) => ({ ...IMPORTED, params: { ...IMPORTED.params, results, current } })
  const { store, page, scene } = layer(card(0), false, [{ ...IMPORTED, id: 'n2' }])
  const receipt = {
    turn: 't1',
    client,
    label: '海边',
    at: 1,
    outcome: 'done' as const,
    reply: '看过了',
    recommendation: { node: 'n1', asset: MADE },
    entries: [],
    total: [],
    counts: { created: 2, generated: 2, changed: 0 },
  }
  await page.settle(() =>
    store.set({ agentPrompts: [{ turn: 't1', text: '选一张' }], agent: { providers: [], running: [], receipts: [receipt] } }),
  )
  expect(page.text().match(/推荐/g)).toEqual(['推荐'])
  const change = (current: number) =>
    page.settle(() => store.set({ doc: { nodes: { ...store.state.doc.nodes, n1: card(current) }, edges: {} } }))
  await change(1)
  expect(page.text()).not.toContain('推荐')
  await page.settle(() => page.show(scene('n1')))
  expect(page.text()).not.toContain('推荐')
  expect(page.tagged('span').some((el) => el['aria-label'] === '喜欢')).toBe(true)
  await change(0)
  expect(page.text()).toContain('推荐')
  await page.settle(() => store.set({ agentPrompts: [{ turn: 't2', text: '继续' }, ...store.state.agentPrompts] }))
  expect(page.text()).not.toContain('推荐')
})

const arriving: Arriving = { key: 'k', name: '雨夜', rect: { x: 0, y: 0, w: 320, h: 160 }, src: 'blob:1' }
it('a file being brought in shows its picture at once, and says so once that takes a while', async () => {
  const { page, scene } = layer()
  page.show(scene(null, [arriving]))
  const [shown, early] = [page.tagged('img').some((i) => i.src === 'blob:1'), page.text().includes('正在导入')]
  await page.settle(() => vi.advanceTimersByTime(300))
  expect([shown, early, page.text().includes('正在导入')]).toEqual([true, false, true])
})

it.each<[string, NonNullable<Arriving['notMade']>, boolean]>([
  ['may be asked for again', { message: '磁盘空间不足', retry: () => undefined }, true],
  ['is none for the canvas', { message: '不是 ComfyUI 工作流' }, false],
])('a file that did not come in and %s says why on its card, which can be closed', async (_, notMade, again) => {
  const { store, page, scene } = layer()
  store.set({ arriving: [{ ...arriving, notMade }] })
  page.show(scene(null, [...store.state.arriving]))
  expect([page.text().includes(notMade.message), page.text().includes('重试')]).toEqual([true, again])
  await page.fire('click', '关闭')
  expect(store.state.arriving).toEqual([])
})

it('a text just added is written in before the kernel has made it, and its field goes on as it does', async () => {
  const { store, view, page, scene } = layer()
  const answer = Promise.withResolvers<never>()
  const execute = vi.spyOn(api, 'execute').mockReturnValue(answer.promise)
  let select: (ids: ReadonlySet<string>) => void = () => undefined
  /** The canvas as far as its selection and its cards go. */
  function Board() {
    const [selection, setSelection] = useSelection(store)
    const added = useStore(store, (s) => s.added)
    const { doc, cards, cardById, selected, index } = useScene(
      useStore(store, (s) => s.doc),
      null,
      selection,
      view,
      new Map(),
      added,
    )
    select = setSelection
    const drawn = { doc, cards, selected, index, rectOf: (id: string) => cardById.get(id)?.rect ?? null }
    return <NodesLayer {...(scene().props as ComponentProps<typeof NodesLayer>)} items={[]} {...drawn} />
  }
  page.show(<Board />)
  await page.settle(() => {
    const text = createText(store, { x: 2000, y: 0 })
    select(new Set([text]))
    store.set({ writeText: text })
  })
  const hint = '写下可复用的提示词'
  await page.type(hint, '雾中')
  const { type, position, params } = execute.mock.calls[0]![0].args as Omit<NodeRecord, 'id'>
  const changes = [{ table: 'nodes' as const, id: 't', after: { id: 't', type, position, params } }]
  await page.settle(() => store.update({ broadcast: { rev: 1, actor: 'user', command: 'node.create', changes }, history: {} }))
  await page.settle(() => answer.resolve({ ok: true, result: { id: 't' }, rev: 1 } as never))
  const card = page.tagged('div').find((d) => d['data-node'] === 't')
  expect([card?.class?.split(' ').includes('selected'), page.valueOf(hint), page.focused()]).toEqual([true, '雾中', ''])
})

it('draws the picture being edited whole and at full strength, though it is out of date', async () => {
  const { page } = layer(STALE, true)
  await page.settle()
  const drawn = page.tagged('div').find((d) => d['data-node'] === 'n1')
  expect(drawn?.class?.split(' ')).not.toContain('missing-node')
  expect(drawn?.class?.split(' ')).not.toContain('stale')
})

it.each([
  ['in the order they were made, without orders', [undefined, undefined, undefined], ['n1', 'n2', 'x']],
  ['by their orders, pictures and other cards in one stack', [2, -1, 1], ['n2', 'x', 'n1']],
])('draws overlapping cards %s', async (_, [first, second, third], expected) => {
  const ordered = (n: NodeRecord, order: number | undefined) => (order === undefined ? n : { ...n, order })
  const other: NodeRecord = { id: 'x', type: 'gone/note', position: { x: 10, y: 10 }, params: {} }
  const { page } = layer(ordered(IMPORTED, first), false, [ordered({ ...IMPORTED, id: 'n2' }, second), ordered(other, third)])
  await page.settle()
  expect(page.tagged('div').flatMap((d) => d['data-node'] ?? [])).toEqual(expected)
})

it.each([
  ['a reference', 'reference', true],
  ['its description', PROMPT, false],
] as const)('a text card steps back while a port picking %s cannot take it', async (_, role, away) => {
  const words: NodeRecord = { id: 't1', type: TEXT, position: { x: -400, y: 0 }, params: { name: '文本 1', text: '雪' } }
  const { page } = layer(STALE, false, [words], role)
  await page.settle()
  expect(
    page
      .tagged('div')
      .find((d) => d['data-node'] === 't1')
      ?.class?.split(' ')
      .includes('away'),
  ).toBe(away)
})

it('the card a port picks for steps back while it picks, as it cannot feed itself', async () => {
  const { page } = layer(IMPORTED, false, [], 'reference')
  await page.settle()
  expect(
    page
      .tagged('div')
      .find((d) => d['data-node'] === 'n1')
      ?.class?.split(' ')
      .includes('away'),
  ).toBe(true)
})

it.each([
  ['nearby', 80, false, true],
  ['far enough away', 120, false, false],
  ['folded away', 80, true, false],
] as const)('the input label makes room only for a visible neighbour: %s', async (_, gap, folded, crowded) => {
  const source = { ...IMPORTED, id: 'src', position: { x: -320 - gap, y: 0 } }
  const { page, store, scene } = layer(STALE, false, [source])
  const edge = { id: 'e', from: { node: 'src', port: 'image' }, to: { node: 'n1', port: 'init' } }
  await page.settle(() => store.set({ doc: { ...store.state.doc, edges: { e: edge } } }))
  page.show(scene(null, [], folded ? new Map([['src', 'frame']]) : undefined))
  const target = page.tagged('div').find((d) => d['data-node'] === 'n1')
  expect(target?.class?.split(' ').includes('crowded')).toBe(crowded)
})

it('a card changes its tier only once the zoom has stood still for 120 ms', async () => {
  const { page, view, tier } = layer()
  await page.settle()
  // 320 world px at 50 % is 160 px on screen: compact.
  await page.settle(() => view.setCamera({ x: 0, y: 0, z: 0.5 }, { zooming: true }))
  await page.settle(() => vi.advanceTimersByTime(100))
  await page.settle(() => view.setCamera({ x: 0, y: 0, z: 0.45 }, { zooming: true }))
  await page.settle(() => vi.advanceTimersByTime(100))
  expect(tier()).toBe('full')
  await page.settle(() => vi.advanceTimersByTime(20))
  expect(tier()).toBe('compact')
})

it.each([
  [1, 128],
  [2, 256],
] as const)('a 98 px block loads a thumbnail covering its pixels at %dx density only after zoom settles', async (dpr, width) => {
  browser.devicePixelRatio = dpr
  const { page, view, tier, decoded } = layer()
  await page.settle(() => view.setCamera({ x: 0, y: 0, z: 98 / 320 }, { zooming: true }))
  expect(decoded).toEqual([])
  await page.settle(() => vi.advanceTimersByTime(120))
  expect([tier(), page.tagged('img')[0]?.src]).toEqual(['block', thumbUrl(MADE, width)])
})

it('a dot neither shows nor requests a picture', async () => {
  const { page, view, tier, decoded } = layer()
  await page.settle(() => view.setCamera({ x: 0, y: 0, z: 0.08 }))
  expect([tier(), page.tagged('img'), decoded]).toEqual(['dot', [], []])
})

it('an edited picture just over 128 px wide uses the exact settled zoom, not the nearest half step', async () => {
  const { page, view } = layer(IMPORTED, true)
  await page.settle(() => view.setCamera({ x: 0, y: 0, z: 0.41 }))
  expect(page.tagged('img')[0]?.src).toBe(thumbUrl(MADE, 256))
})

it('a canvas come back to from another page draws its cards as it left them, near a bound between two tiers too', async () => {
  const { page, view, scene, tier } = layer()
  await page.settle()
  // 320 world px at 31 % is 99 px on screen, where a card that was compact stays so and one first drawn there is a block.
  for (const z of [0.4, 0.31]) {
    await page.settle(() => view.setCamera({ x: 0, y: 0, z }, { zooming: true }))
    await page.settle(() => vi.advanceTimersByTime(120))
  }
  const left = tier()
  page.show(null)
  page.show(scene())
  await page.settle()
  expect([left, tier()]).toEqual(['compact', 'compact'])
})

it('never preloads a sound card as an image when it is selected alone', async () => {
  const recording = { asset: `${'c'.repeat(64)}.mp3`, kind: 'audio', width: 1024, height: 256, duration: 8 }
  const { page, scene, decoded } = layer({ ...IMPORTED, params: { ...IMPORTED.params, results: [recording] } })
  page.show(scene('n1'))
  await page.settle()
  expect(page.tagged('audio')[0]?.src).toContain(recording.asset)
  expect(decoded).toEqual([])
})

it('decodes the full file of a picture selected on its own, ahead of it opening in focus', async () => {
  const { page, scene, decoded } = layer()
  await page.settle()
  const before = decoded.length
  page.show(scene('n1'))
  await page.settle()
  expect(decoded.slice(before)).toEqual([`assets/${MADE}`])
})

it('draws what someone else has selected with their dashed outline and name, and nothing for one’s own selection', async () => {
  const person = (principalId: string, name: string, selected: string[]): Presence => ({
    principalId,
    name,
    kind: 'person',
    account: principalId,
    devices: [],
    selected,
    since: 1,
  })
  const text: NodeRecord = { id: 't1', type: TEXT, position: { x: 400, y: 0 }, params: { name: '文本 1', text: '雾' } }
  const { page } = layer(IMPORTED, false, [{ ...IMPORTED, id: 'n2', position: { x: 0, y: 400 } }, text], null, [
    person('me', '我', ['n2']),
    person('ann', '阿明', ['n1', 't1']),
  ])
  await page.settle()
  const seen = page.tagged('div').flatMap((d) => (d.class?.split(' ').includes('seen') ? [d['data-node']] : []))
  expect({ seen, tags: page.tagged('span').filter((a) => a.class === 'card2d-seen').length, text: page.text() }).toEqual({
    seen: ['n1', 't1'],
    tags: 2,
    text: expect.stringContaining('阿明'),
  })
})

it.each([
  ['over its note while the two lie as the board laid them', 1, ['note', 'n1']],
  ['under its note once somebody brought that to the front', 5, ['n1', 'note']],
])('draws the card of a shot %s', (_, order, want) => {
  const card = { ...IMPORTED, order: 0, params: { ...IMPORTED.params, shotId: 's1' } }
  const note = {
    id: 'note',
    type: 'note',
    order,
    position: { ...IMPORTED.position, y: 240 },
    params: { name: '镜头 1', text: '来源：她回头' },
  }
  const { page } = layer(card, false, [note])
  expect(page.tagged('div').flatMap((d) => (d['data-node'] ? [d['data-node']] : []))).toEqual(want)
})
