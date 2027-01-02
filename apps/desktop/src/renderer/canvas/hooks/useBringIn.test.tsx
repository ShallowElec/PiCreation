import { IMAGE, type ImageParams } from '@picreation/kernel/shared/image'
import type { Session } from '@picreation/kernel/shared/api'
import { expect, it, onTestFinished, vi } from 'vitest'
import * as act from '../../actions'
import { mount } from '../../fakeDom'
import { canDragOut, dragOut, prepareDragOut } from '../../shell'
import { Store, useStore } from '../../store'
import { storyOf } from '../../storyboard/fakeStory'
import { toast } from '../../toast'
import { View } from '../view'
import { EDITOR_TYPE, MODEL_TYPE } from '../incoming'
import { useBringIn, type BringIn } from './useBringIn'

// The page's modules read the window and location at import. React checks the window for a focused iframe on each
// commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

// The desktop app connected to a server, which fetches a file by its name before the system can take it.
vi.mock(import('../../shell'), async (original) => ({
  ...(await original()),
  canDragOut: vi.fn(() => false),
  prepareDragOut: vi.fn(() => Promise.resolve()),
  dragOut: vi.fn(() => Promise.resolve()),
}))
vi.mock(import('../../toast'), async (original) => ({ ...(await original()), toast: vi.fn() }))

/** A canvas page whose person holds `scopes`, with its bringing hook exposed as its events see it. */
function bringing(scopes: string[], session: object = {}, elsewhere = false, solo: string | null = null) {
  const store = new Store({ runs: [], preferences: {}, principal: { scopes }, ...session } as unknown as Session, { state: 'idle' })
  const draft = vi.fn()
  const draftExact = vi.fn()
  let bring: BringIn | undefined
  function Probe() {
    bring = useBringIn({
      store,
      view: new View(),
      doc: useStore(store, (s) => s.doc) ?? { nodes: {}, edges: {} },
      items: [],
      byId: new Map(),
      solo,
      rootRef: { current: null },
      editingRef: { current: null },
      comparingRef: { current: null },
      draftRef: { current: null },
      ghost: null,
      feedDraft: vi.fn(),
      chooseInput: vi.fn(),
      selectLater: () => () => undefined,
      elsewhere,
      draft,
      draftExact,
      socketUnder: () => null,
      local: (e) => ({ x: e.clientX, y: e.clientY }),
    })
    return null
  }
  const page = mount(<Probe />)
  return { store, draft, draftExact, page, bring: () => bring }
}

/** Drops `data` on the canvas of a page whose person holds `scopes`: the pictures it starts, and what it says. */
function dropped(scopes: string[], data: { files: File[]; getData(type: string): string }) {
  const { draft, bring } = bringing(scopes)
  vi.mocked(toast).mockClear()
  bring()?.handlers.onDrop({ preventDefault: () => undefined, dataTransfer: data, clientX: 0, clientY: 0 } as unknown as React.DragEvent)
  return { drafted: draft.mock.calls.length, said: vi.mocked(toast).mock.calls.map(([text]) => text) }
}

it('words dropped on a project shared to be looked at only start no picture and say to ask its owner', () => {
  const words = { files: [], getData: (type: string) => (type === 'text/plain' ? '雾中灯塔' : '') }
  expect(dropped(['view'], words)).toEqual({ drafted: 0, said: ['仅查看：向所有者申请编辑'] })
})

it('a project file dropped by a device that may only look is not imported, and says to ask the owner', () => {
  const imported = vi.spyOn(act.projects, 'importFile').mockResolvedValue(undefined)
  const { said } = dropped(['view'], { files: [new File([], '海边.picreation')], getData: () => '' })
  expect({ imported: imported.mock.calls.length, said }).toEqual({ imported: 0, said: ['仅查看：向所有者申请编辑'] })
})

it('a project file dropped on a project shared to be looked at only is still imported, as a project of its own', () => {
  const imported = vi.spyOn(act.projects, 'importFile').mockResolvedValue(undefined)
  const { said } = dropped(['view', 'own'], { files: [new File([], '海边.picreation')], getData: () => '' })
  expect({ imported: imported.mock.calls.map(([file]) => file.name), said }).toEqual({ imported: ['海边.picreation'], said: [] })
})

/** A picture brought in, asked for at a place on the canvas; and it once it stands there. */
const asked: act.Arriving = { key: 'k', name: '雨夜', rect: { x: 40, y: 0, w: 320, h: 240 }, asked: true }
const standing = {
  nodes: {
    a: { id: 'a', type: IMAGE, position: { x: 40, y: 0 }, params: { name: '雨夜', recipe: null, results: [], current: 0, size: 320 } },
  },
  edges: {},
}

it.each<[string, Partial<act.Arriving>, number]>([
  ['the kernel answers', {}, 1],
  // Its picture may be moved or deleted later, and the card must not come back then.
  ['its answer was lost', { notMade: { message: '操作未完成，请重试' } }, 0],
])('the card of a file goes as its picture stands in its place, where %s', async (_, more, left) => {
  const { store, page, bring } = bringing(['view', 'edit'])
  await page.settle(() => store.set({ arriving: [{ ...asked, ...more }] }))
  const before = bring()?.arriving.length
  await page.settle(() => store.set({ doc: standing }))
  expect([before, bring()?.arriving, store.state.arriving.length]).toEqual([1, [], left])
})

it('the cards of files being brought in wait while a picture is open over the canvas', async () => {
  const { store, page, bring } = bringing(['view', 'edit'], {}, true)
  await page.settle(() => store.set({ arriving: [asked] }))
  expect(bring()?.arriving).toEqual([])
})

it('a model that only edits pictures is refused at the pointer over an empty canvas, with why', async () => {
  const { page, bring } = bringing(['view', 'edit'], {
    backend: { models: [], backends: [] },
    settings: { width: 1024, height: 1024 },
    document: { nodes: {}, edges: {} },
  })
  const drag = { items: [], files: [], dropEffect: 'copy', types: [EDITOR_TYPE] }
  await page.settle(() =>
    bring()?.handlers.onDragOver({
      preventDefault: () => undefined,
      dataTransfer: drag,
      clientX: 500,
      clientY: 500,
    } as unknown as React.DragEvent),
  )
  expect([bring()?.dropping?.invalid, drag.dropEffect]).toEqual(['只能编辑图片', 'none'])
})

it('a model stays under the pointer and is refused over another card', async () => {
  const { store, draft, draftExact, page, bring } = bringing(['view', 'edit'], {
    backend: { models: [], backends: [] },
    settings: { model: '', tier: '', width: 1024, height: 512, count: 1 },
  })
  const occupied = { x: 244, y: 372, w: 512, h: 256 }
  const params: ImageParams = {
    name: '已经在这里的图片',
    recipe: act.newRecipe(store),
    results: [],
    current: 0,
    size: occupied.w,
    steps: [],
    outputs: {},
  }
  const picture = { id: 'picture', type: IMAGE, position: { x: occupied.x, y: occupied.y }, params }
  await page.settle(() => store.set({ doc: { nodes: { picture }, edges: {} } }))
  const newRecipe = vi.spyOn(act, 'newRecipe')
  let protectedData = true
  const drag = {
    items: [],
    files: [],
    dropEffect: 'copy',
    types: [MODEL_TYPE],
    getData: () => {
      if (protectedData) throw new Error('drag data is protected until drop')
      return JSON.stringify({ ref: { kind: 'model', name: '拖入的模型' } })
    },
  }
  await page.settle(() =>
    bring()?.handlers.onDragOver({
      preventDefault: () => undefined,
      dataTransfer: drag,
      clientX: 500,
      clientY: 500,
    } as unknown as React.DragEvent),
  )
  const preview = bring()?.dropping?.rects[0]
  expect([preview, bring()?.dropping?.invalid]).toEqual([{ x: 340, y: 420, w: 320, h: 160 }, '已有卡片'])
  expect(drag.dropEffect).toBe('none')
  expect(newRecipe).not.toHaveBeenCalled()
  protectedData = false
  await page.settle(() =>
    bring()?.handlers.onDrop({
      preventDefault: () => undefined,
      dataTransfer: drag,
      clientX: 500,
      clientY: 500,
    } as unknown as React.DragEvent),
  )
  expect(draft).not.toHaveBeenCalled()
  expect(draftExact).not.toHaveBeenCalled()

  await page.settle(() => store.set({ doc: { nodes: {}, edges: {} } }))
  protectedData = true
  await page.settle(() =>
    bring()?.handlers.onDragOver({
      preventDefault: () => undefined,
      dataTransfer: drag,
      clientX: 1000,
      clientY: 1000,
    } as unknown as React.DragEvent),
  )
  expect([bring()?.dropping?.rects[0], bring()?.dropping?.invalid]).toEqual([{ x: 840, y: 920, w: 320, h: 160 }, undefined])
  expect(drag.dropEffect).toBe('copy')
  protectedData = false
  await page.settle(() =>
    bring()?.handlers.onDrop({
      preventDefault: () => undefined,
      dataTransfer: drag,
      clientX: 1000,
      clientY: 1000,
    } as unknown as React.DragEvent),
  )
  expect(draft).not.toHaveBeenCalled()
  expect(draftExact).toHaveBeenCalledWith({ x: 1000, y: 1000 }, expect.objectContaining({ refs: [{ kind: 'model', name: '拖入的模型' }] }))
})

it('Alt+drag hands the card of a shot to another application under what the shot shows, as its file was fetched', () => {
  class Card {
    draggable = false
    closest = (selector: string) => (selector === '[data-node]' ? { getAttribute: () => 'p' } : this)
    contains = () => true
  }
  vi.stubGlobal('HTMLElement', Card)
  vi.stubGlobal('Node', Card)
  onTestFinished(() => {
    vi.stubGlobal('HTMLElement', undefined)
    vi.stubGlobal('Node', undefined)
  })
  const asset = `${'a'.repeat(64)}.png`
  const params = { name: '未命名', shotId: 's1', recipe: null, results: [{ asset, width: 4, height: 3 }], current: 0, size: 320 }
  const nodes = { p: { id: 'p', type: IMAGE, position: { x: 0, y: 0 }, params }, ...storyOf('s1', '渡轮离岸') }
  const project = { dir: '/projects/sea' }
  const { bring } = bringing(['view', 'edit'], { project, document: { nodes, edges: {} } }, false, 'p')
  expect(prepareDragOut).toHaveBeenCalledWith(asset, '渡轮离岸')
  vi.mocked(canDragOut).mockImplementation((_, name) => name === '渡轮离岸')
  const target = new Card()
  expect(bring()?.armDragOut({ altKey: true, button: 0, target } as unknown as React.PointerEvent)).toBe(true)
  bring()?.handlers.onDragStart({ target, preventDefault: () => undefined } as unknown as React.DragEvent)
  expect(dragOut).toHaveBeenCalledWith('/projects/sea', asset, '渡轮离岸')
})
