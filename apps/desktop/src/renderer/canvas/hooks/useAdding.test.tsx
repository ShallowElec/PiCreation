import type { Session } from '@picreation/kernel/shared/api'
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
      downloads: { downloads: [] },
      preferences: { keys: {}, recentAdds },
      principal: { scopes: ['view', 'edit', 'run'] },
    } as unknown as Session,
    { state: 'idle' },
  )

/** Mounts the canvas's adding on `store`, handing over what each pictures bring in. */
function adding(store: Store, bringIn = vi.fn()) {
  const got: { now?: ReturnType<typeof useAdding> } = {}
  function Probe() {
    got.now = useAdding({ store, scene: { selected: new Set() }, bring: { bringIn } } as unknown as Parameters<typeof useAdding>[0])
    return null
  }
  return { got, ...mount(<Probe />) }
}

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
  await act(async () => got.now?.pick({ kind: 'add', at: { x: 0, y: 0 }, world, from }, importRow, 'reference'))
  expect(bringIn).toHaveBeenCalledWith(expect.objectContaining({ kind: 'pictures' }), world, into)
})

it('what the add panel adds goes first under 最近, kept in the preferences once and five at most', async () => {
  const save = vi.spyOn(api, 'savePreferences').mockResolvedValue(undefined as never)
  // A command that does nothing here: going to a picture the project does not hold.
  const row = { key: 'go:gone', section: 'commands', name: '前往', tile: 'image', action: { do: 'go', node: 'gone' }, about: {} } as AddRow
  const { got } = adding(page(['a', 'go:gone', 'b', 'c', 'd', 'e']))
  await act(async () =>
    got.now?.pick({ kind: 'add', at: { x: 0, y: 0 }, world: { x: 0, y: 0 }, from: { from: 'canvas' } }, row, 'reference'),
  )
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ recentAdds: ['go:gone', 'a', 'b', 'c', 'd'] }))
  save.mockRestore()
})
