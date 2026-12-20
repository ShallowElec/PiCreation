import type { Session } from '@picreation/kernel/shared/api'
import { expect, it, vi } from 'vitest'
import * as act from '../../actions'
import { mount } from '../../fakeDom'
import { Store } from '../../store'
import { toast } from '../../toast'
import { View } from '../view'
import { useBringIn, type BringIn } from './useBringIn'

// The page's modules read the window and location at import. React checks the window for a focused iframe on each
// commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

vi.mock(import('../../toast'), async (original) => ({ ...(await original()), toast: vi.fn() }))

/** Drops `data` on the canvas of a page whose person holds `scopes` on its project: the pictures it starts, and what it says. */
function dropped(scopes: string[], data: { files: File[]; getData(type: string): string }) {
  const store = new Store({ runs: [], preferences: {}, principal: { scopes } } as unknown as Session, { state: 'idle' })
  const draft = vi.fn()
  let bring: BringIn | undefined
  function Probe() {
    bring = useBringIn({
      store,
      view: new View(),
      doc: { nodes: {}, edges: {} },
      items: [],
      byId: new Map(),
      solo: null,
      rootRef: { current: null },
      projectsRef: { current: { shown: false, bring: () => undefined } },
      editingRef: { current: null },
      comparingRef: { current: null },
      draftRef: { current: null },
      setSelection: () => undefined,
      draft,
      socketUnder: () => null,
      local: (e) => ({ x: e.clientX, y: e.clientY }),
    })
    return null
  }
  mount(<Probe />)
  vi.mocked(toast).mockClear()
  bring?.handlers.onDrop({ preventDefault: () => undefined, dataTransfer: data, clientX: 0, clientY: 0 } as unknown as React.DragEvent)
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
