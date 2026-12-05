import type { Session } from '@picreation/kernel/shared/api'
import { expect, it, vi } from 'vitest'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { ServerStatus } from './ServerStatus'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

it('says the server’s disk is low only while it is', async () => {
  const store = new Store({ runs: [] } as unknown as Session, { state: 'idle' })
  const page = mount(<ServerStatus store={store} />)
  const disk = { free: 1e9, total: 500e9, floor: 25e9 }
  await page.settle(() => store.set({ serverDisk: { ...disk, low: true } }))
  expect(page.text()).toContain('磁盘空间不足')
  await page.settle(() => store.set({ serverDisk: { ...disk, free: 30e9, low: false } }))
  expect(page.text()).toBe('')
})
