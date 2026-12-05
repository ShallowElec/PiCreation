import type { Session } from '@picreation/kernel/shared/api'
import { act } from 'react'
import { expect, it, vi } from 'vitest'
import { mount } from '../../fakeDom'
import { Store } from '../../store'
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

it.each([
  ['an empty port’s 添加 feed that port', { from: 'input', node: 'p', role: 'control' }, { node: 'p', zone: 'control' }],
  ['the canvas land where the panel opened', { from: 'canvas' }, undefined],
] as const)('pictures imported from the add panel opened from %s', async (_, from: AddFrom, into) => {
  const store = new Store(
    {
      document: { nodes: {}, edges: {} },
      runs: [],
      backend: { models: [], backends: [], runsOn: {} },
      contributions: { entries: [] },
      downloads: { downloads: [] },
      preferences: { keys: {} },
      principal: { scopes: ['view', 'edit', 'run'] },
    } as unknown as Session,
    { state: 'idle' },
  )
  const bringIn = vi.fn()
  let adding: ReturnType<typeof useAdding> | undefined
  function Probe() {
    adding = useAdding({ store, scene: { selected: new Set() }, bring: { bringIn } } as unknown as Parameters<typeof useAdding>[0])
    return null
  }
  mount(<Probe />)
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
  await act(async () => adding?.pick({ kind: 'add', at: { x: 0, y: 0 }, world, from }, importRow, 'reference'))
  expect(bringIn).toHaveBeenCalledWith(expect.objectContaining({ kind: 'pictures' }), world, into)
})
