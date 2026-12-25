import type { BackendInfo, Session } from '@picreation/kernel/shared/api'
import { defaultRecipe, IMAGE } from '@picreation/kernel/shared/image'
import { TEXT } from '@picreation/kernel/shared/text'
import { act } from 'react'
import { expect, it, vi } from 'vitest'
import { api } from '../../bridge'
import { mount } from '../../fakeDom'
import { Store } from '../../store'
import type { MenuEntry } from '../AddPanel'
import type { AddFrom, AddRow } from '../addRows'
import { useAdding } from './useAdding'

// The page's modules read the window and location at import. React checks the window for a focused iframe on each
// commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('navigator', { platform: 'Linux' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

const importRow = { key: 'node:import', section: 'nodes', name: '导入图片…', tile: 'image', action: { do: 'import' }, about: {} } as AddRow

/** A page that may edit an empty project, whose add panel added `recentAdds` last. */
const page = (recentAdds: string[] = []) =>
  new Store(
    {
      project: { name: 'Sea', dir: '/projects/sea' },
      document: { nodes: {}, edges: {} },
      runs: [],
      backend: { models: [], backends: [], runsOn: {} },
      contributions: { entries: [] },
      models: { models: [] },
      downloads: { downloads: [] },
      preferences: { keys: {}, recentAdds },
      principal: { scopes: ['view', 'edit', 'run'] },
    } as unknown as Session,
    { state: 'idle' },
  )

/** Mounts the canvas's adding on `store`, handing over what each pictures bring in. */
function adding(store: Store, bringIn = vi.fn(), startDraft = vi.fn()) {
  const got: { now?: ReturnType<typeof useAdding> } = {}
  function Probe() {
    got.now = useAdding({ store, scene: { selected: new Set() }, bring: { bringIn }, startDraft } as unknown as Parameters<
      typeof useAdding
    >[0])
    return null
  }
  return { got, startDraft, ...mount(<Probe />) }
}

it('the context menu can disconnect a snippet with a placeholder but cannot silently reorder it', () => {
  const store = page()
  const position = { x: 0, y: 0 }
  store.set({
    doc: {
      nodes: {
        source: { id: 'source', type: TEXT, position, params: { name: '片段', text: '远景，{prompt}' } },
        target: {
          id: 'target',
          type: IMAGE,
          position,
          params: { name: '灯塔', recipe: null, results: [], current: 0, size: 320, textMode: 'after' },
        },
      },
      edges: { line: { id: 'line', from: { node: 'source', port: 'text' }, to: { node: 'target', port: 'prompt' } } },
    },
  })
  const { got } = adding(store)
  expect(got.now?.wireEntries('line').map((entry) => (entry === 'line' ? entry : entry.label))).toEqual(['断开'])
})

const read = () => Promise.resolve([])
it.each([
  ['a page that can read the clipboard pastes from it', { read }, () => Promise.resolve({ state: 'granted' }), undefined],
  ['a page on plain http, which has no clipboard to read, says to press the keys', undefined, undefined, '按 Ctrl+V 粘贴'],
  [
    'a desktop window on a server, refused reading it, says to press the keys',
    { read },
    () => Promise.resolve({ state: 'denied' }),
    '按 Ctrl+V 粘贴',
  ],
  ['Firefox, which asks at the read itself, pastes from it', { read }, () => Promise.reject(new TypeError('clipboard-read')), undefined],
])('%s', async (_, clipboard, query, why) => {
  vi.stubGlobal('navigator', { platform: 'Linux', clipboard, permissions: { query } })
  const { got, settle } = adding(page())
  await settle()
  const paste = got.now?.cardEntries('p').find((e): e is MenuEntry => e !== 'line' && e.label === '粘贴')
  expect(paste?.disabled).toBe(why)
  vi.stubGlobal('navigator', { platform: 'Linux' })
})

it.each([
  ['an empty port’s 添加 feed that port', { from: 'input', node: 'p', role: 'control' }, { node: 'p', zone: 'control' }],
  ['the canvas land where the panel opened', { from: 'canvas' }, undefined],
] as const)('pictures imported from the add panel opened from %s', async (_, from: AddFrom, into) => {
  const bringIn = vi.fn()
  const { got } = adding(page(), bringIn)
  // The file picker, which hands over the file picked as soon as it is asked.
  const picker = {
    files: [new File([], 'sea.png', { type: 'image/png' })],
    take: () => undefined as void,
    addEventListener(_: string, take: () => void) {
      picker.take = take
    },
    click: () => picker.take(),
  }
  vi.spyOn(document, 'createElement').mockReturnValue(picker as unknown as HTMLElement)
  const world = { x: 10, y: 20 }
  await act(async () => got.now?.pick({ kind: 'add', at: { x: 0, y: 0 }, world, from }, importRow))
  expect(bringIn).toHaveBeenCalledWith(expect.objectContaining({ kind: 'pictures' }), world, into)
})

it('what the add panel adds goes first under 最近, kept in the preferences once and five at most', async () => {
  const save = vi.spyOn(api, 'savePreferences').mockResolvedValue(undefined as never)
  // A command that does nothing here: going to a picture the project does not hold.
  const row = { key: 'go:gone', section: 'commands', name: '前往', tile: 'image', action: { do: 'go', node: 'gone' }, about: {} } as AddRow
  const { got } = adding(page(['a', 'go:gone', 'b', 'c', 'd', 'e']))
  await act(async () => got.now?.pick({ kind: 'add', at: { x: 0, y: 0 }, world: { x: 0, y: 0 }, from: { from: 'canvas' } }, row))
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ recentAdds: ['go:gone', 'a', 'b', 'c', 'd'] }))
  save.mockRestore()
})

it('a model row from an output starts a draft with its named input rather than translating it to a first frame', async () => {
  const { got, startDraft } = adding(page())
  const row = {
    key: 'model:painter:image:init',
    section: 'models',
    name: 'Painter · 底图',
    tile: 'image',
    category: 'image',
    action: { do: 'picture', output: 'image', model: 'painter', role: 'init' },
    about: {},
  } as AddRow
  const world = { x: 10, y: 20 }
  await act(async () => got.now?.pick({ kind: 'add', at: { x: 0, y: 0 }, world, from: { from: 'output', node: 'source' } }, row))
  expect(startDraft).toHaveBeenCalledWith(
    world,
    [{ from: 'source', role: 'init' }],
    expect.objectContaining({ model: 'painter' }),
    undefined,
  )
})

it('a model row that takes the picture as its layout starts a draft that follows the depth of that picture', async () => {
  const { got, startDraft } = adding(page())
  const action = { do: 'picture', output: 'image', model: 'painter', role: 'control' }
  const row = { key: 'model:painter:image:control', section: 'models', name: 'Painter · 构图', tile: 'image', action, about: {} } as AddRow
  const from = { from: 'output', node: 'source' } as const
  await act(async () => got.now?.pick({ kind: 'add', at: { x: 0, y: 0 }, world: { x: 0, y: 0 }, from }, row))
  expect(startDraft.mock.calls[0]?.[2]).toMatchObject({ model: 'painter', control: { from: 'picture' } })
})

it('a wire menu names the model inputs and does not replace an occupied single input', () => {
  const backend = {
    models: [{ id: 'frames', name: 'Frames', backend: 'b', tiers: [''], capabilities: ['text-to-video', 'image-to-video', 'last-frame'] }],
    backends: [
      { id: 'b', name: '本机', plugin: 'p', ready: true, offers: { vaes: [], loras: [], samplers: [], schedulers: [], controls: [] } },
    ],
    runsOn: {},
  } as unknown as BackendInfo
  const recipe = { ...defaultRecipe({ model: 'frames', tier: '', width: 512, height: 512, count: 1 }, backend), output: 'video' as const }
  const picture = (id: string, params: object) => ({ id, type: IMAGE, position: { x: 0, y: 0 }, params })
  const store = new Store(
    {
      document: {
        nodes: {
          source: picture('source', { name: 'source', recipe: null, results: [], current: 0, size: 320 }),
          target: picture('target', { name: 'target', recipe, results: [], current: 0, size: 320 }),
        },
        edges: {
          first: { id: 'first', from: { node: 'source', port: 'image' }, to: { node: 'target', port: 'first' } },
          last: { id: 'last', from: { node: 'source', port: 'image' }, to: { node: 'target', port: 'last' } },
        },
      },
      runs: [],
      backend,
      contributions: { entries: [] },
      models: { models: [] },
      downloads: { downloads: [] },
      preferences: {},
      principal: { scopes: ['view', 'edit'] },
    } as unknown as Session,
    { state: 'idle' },
  )
  const { got } = adding(store)
  const entries = got.now?.wireEntries('last').filter((entry): entry is MenuEntry => entry !== 'line') ?? []
  const first = entries.find((entry) => entry.label === '首帧')
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  first?.run()
  expect({ disabled: first?.disabled, calls: execute.mock.calls }).toEqual({ disabled: '首帧已连接', calls: [] })
})

it('a wire menu leaves a selected legacy alias unchanged', () => {
  const backend = {
    models: [
      {
        id: 'reference-only',
        name: 'Reference only',
        backend: 'b',
        tiers: [''],
        capabilities: ['text-to-image', 'image-to-image', 'references'],
        imageInputs: { mode: 'references', strength: false },
      },
    ],
    backends: [
      { id: 'b', name: '本机', plugin: 'p', ready: true, offers: { vaes: [], loras: [], samplers: [], schedulers: [], controls: [] } },
    ],
    runsOn: {},
  } as unknown as BackendInfo
  const recipe = defaultRecipe({ model: 'reference-only', tier: '', width: 512, height: 512, count: 1 }, backend)
  const picture = (id: string, params: object) => ({ id, type: IMAGE, position: { x: 0, y: 0 }, params })
  const store = new Store(
    {
      document: {
        nodes: {
          source: picture('source', { name: 'source', recipe: null, results: [], current: 0, size: 320 }),
          target: picture('target', { name: 'target', recipe, results: [], current: 0, size: 320 }),
        },
        edges: { edge: { id: 'edge', from: { node: 'source', port: 'image' }, to: { node: 'target', port: 'init' } } },
      },
      runs: [],
      backend,
      contributions: { entries: [] },
      models: { models: [] },
      downloads: { downloads: [] },
      preferences: {},
      principal: { scopes: ['view', 'edit'] },
    } as unknown as Session,
    { state: 'idle' },
  )
  const { got } = adding(store)
  const entries = got.now?.wireEntries('edge').filter((entry): entry is MenuEntry => entry !== 'line') ?? []
  const reference = entries.find((entry) => entry.label === '参考图')
  const execute = vi.spyOn(api, 'execute').mockResolvedValue({ ok: true, rev: 1 } as never)
  reference?.run()
  expect({ picked: reference?.picked, calls: execute.mock.calls }).toEqual({ picked: true, calls: [] })
})
