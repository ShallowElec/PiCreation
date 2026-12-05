import type { Preferences, Session } from '@picreation/kernel/shared/api'
import { expect, it, vi } from 'vitest'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { dotGrid, Ground } from './Ground'
import { View } from './view'
import { Wires } from './wires'

// The page's modules read the window at import; React checks it for a focused iframe on each commit.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

it('draws the dot grid behind the canvas only while the 2D canvas is on', async () => {
  vi.stubGlobal('devicePixelRatio', 2)
  vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '#2e2b28' }))
  const store = new Store({ runs: [], preferences: { canvas2d: false } } as unknown as Session, { state: 'idle' })
  const turn = (canvas2d: boolean) => store.set({ preferences: { ...store.state.preferences, canvas2d } as Preferences })
  const page = mount(<Ground store={store} view={new View()} wires={new Wires()} />)
  const grounds = () => page.tagged('canvas').filter((c) => c.class === 'ground').length
  expect(grounds()).toBe(0)
  await page.settle(() => turn(true))
  expect(grounds()).toBe(1)
  await page.settle(() => turn(false))
  expect(grounds()).toBe(0)
})

it.each([
  ['at 100 %, from the world’s origin', { x: 0, y: 0, z: 1 }, { pitch: 20, x: 0, y: 0 }],
  ['on the world points the camera has panned to', { x: 35, y: -5, z: 1 }, { pitch: 20, x: 15, y: 15 }],
  ['closer together as the camera zooms out to 50 %', { x: 0, y: 0, z: 0.5 }, { pitch: 10, x: 0, y: 0 }],
  ['twice as far apart in the world below 50 %', { x: 0, y: 0, z: 0.4 }, { pitch: 16, x: 0, y: 0 }],
  ['farther apart as the camera zooms in', { x: 0, y: 0, z: 2 }, { pitch: 40, x: 0, y: 0 }],
  ['still there at 25 %', { x: 0, y: 0, z: 0.25 }, { pitch: 10, x: 0, y: 0 }],
  ['gone below 25 %', { x: 0, y: 0, z: 0.2 }, null],
])('puts the dots %s', (_, camera, grid) => {
  expect(dotGrid(camera)).toEqual(grid)
})
