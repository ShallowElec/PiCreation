import type { Session } from '@picreation/kernel/shared/api'
import { expect, it, vi } from 'vitest'
import { mount } from '../fakeDom'
import { CANVAS } from '../places/places'
import { Store } from '../store'
import { ServerStatus } from './ServerStatus'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

it('says the server’s disk is low only while it is', async () => {
  const store = new Store({ runs: [], principal: { scopes: [] } } as unknown as Session, { state: 'idle' })
  const page = mount(<ServerStatus store={store} />)
  const disk = { free: 1e9, total: 500e9, floor: 25e9 }
  await page.settle(() => store.set({ serverDisk: { ...disk, low: true } }))
  expect(page.text()).toContain('磁盘空间不足')
  await page.settle(() => store.set({ serverDisk: { ...disk, free: 30e9, low: false } }))
  expect(page.text()).toBe('')
})

it.each([
  ['owner', ['admin'], { place: 'members', section: 'server', from: CANVAS }],
  ['member', [], null],
])('the low-disk pill tells the room left, and to the %s opens 成员 › 服务器: %j', async (_, scopes, place) => {
  const disk = { free: 1e9, total: 500e9, floor: 25e9, low: true }
  const store = new Store({ runs: [], principal: { scopes } } as unknown as Session, { state: 'idle' })
  store.set({ serverDisk: disk })
  const page = mount(<ServerStatus store={store} />)
  const before = store.state.place
  expect([...page.tagged('button'), ...page.tagged('span')].some((a) => a['data-tip']?.startsWith('剩余 1.0 GB'))).toBe(true)
  await page.click('服务器磁盘空间不足')
  expect(store.state.place).toEqual(place ?? before)
})

it('names the server’s disk floor as its rule does, 2 GB for 2 GiB, not 2.1 GB', () => {
  const store = new Store({ runs: [], principal: { scopes: [] } } as unknown as Session, { state: 'idle' })
  store.set({ serverDisk: { free: 1e9, total: 500e9, floor: 2 * 2 ** 30, low: true } })
  const page = mount(<ServerStatus store={store} />)
  expect(page.tagged('span').some((a) => a['data-tip']?.includes('少于 2 GB 时'))).toBe(true)
})
