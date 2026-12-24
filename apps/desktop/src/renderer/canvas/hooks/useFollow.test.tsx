import type { Session } from '@picreation/kernel/shared/api'
import type { AgentAtWork } from '@picreation/kernel/shared/live'
import { act } from 'react'
import { expect, it, vi } from 'vitest'
import { mount } from '../../fakeDom'
import { Store } from '../../store'
import type { Navigation } from '../navigation'
import { useFollow } from './useFollow'

const heard = vi.hoisted(() => {
  const heard = new Map<string, () => void>()
  vi.stubGlobal('window', {
    HTMLIFrameElement: class {},
    addEventListener: (type: string, listener: () => void) => heard.set(type, listener),
    removeEventListener: (type: string) => heard.delete(type),
  })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  return heard
})

const at = (id: string, step = '1') =>
  ({
    id: 'x',
    actor: 'external:x',
    colour: 0,
    runs: 0,
    step: { id: step, title: '移动', at: 'canvas', target: { id, name: id } },
  }) as AgentAtWork

function page() {
  const session = {
    document: { nodes: {}, edges: {} },
    colour: 0,
    runs: [],
    preferences: { keys: {} },
    principal: { scopes: ['view'] },
    agents: [at('a')],
  }
  const store = new Store(session as unknown as Session, { state: 'idle' })
  const went: number[] = []
  const navigation = { goTo: ({ x }: { x: number }) => went.push(x) } as unknown as Navigation
  const rectOf = (id: string) => (id === 'far' ? null : { x: id.charCodeAt(0), y: 0, w: 1, h: 1 })
  function Probe() {
    useFollow({ store, navigation, rectOf, covered: false })
    return null
  }
  mount(<Probe />)
  return { store, went, set: (patch: Parameters<Store['set']>[0]) => act(() => store.set(patch)) }
}
const [A, B] = ['a'.charCodeAt(0), 'b'.charCodeAt(0)]

it('takes the camera to each card the agent goes on to, only once asked, and leaves the selection be', () => {
  const { store, went, set } = page()
  const { selected } = store.state
  expect(went).toEqual([])
  set({ following: 'x' })
  set({ agents: [at('a', '2')] })
  set({ agents: [at('far', '3')] })
  set({ agents: [at('b', '4')] })
  expect(went).toEqual([A, B])
  expect(store.state.selected).toBe(selected)
})

it.each(['pointerdown', 'wheel', 'keydown'])('lets go of the camera on the first %s', (kind) => {
  const { store, went, set } = page()
  set({ following: 'x' })
  act(() => heard.get(kind)?.())
  expect(store.state.following).toBeNull()
  set({ agents: [at('b', '2')] })
  expect(went).toEqual([A])
})

it('lets go once the agent is no longer at work', () => {
  const { store, set } = page()
  set({ following: 'x' })
  set({ agents: [] })
  expect(store.state.following).toBeNull()
})
