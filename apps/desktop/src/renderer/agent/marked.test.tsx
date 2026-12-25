import type { DeviceInfo } from '@picreation/kernel/shared/gateway'
import { beforeEach, expect, it, vi } from 'vitest'
import { mount } from '../fakeDom'

vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, addEventListener: () => undefined, removeEventListener: () => undefined })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})
const page = vi.hoisted(() => ({ shell: undefined as object | undefined, serverShell: undefined as object | undefined, list: vi.fn() }))
vi.mock('../shell', () => page)
vi.mock('../gateway', () => ({ gateway: { 'devices.list': page.list } }))

beforeEach(() => {
  // What the server said is kept for as long as the page lasts.
  vi.resetModules()
  Object.assign(page, { shell: undefined, serverShell: undefined })
  page.list.mockReset()
})

/** What a control on such a page goes by, once the server answered. */
async function marked() {
  const { useMarked } = await import('./marked')
  const Shown = () => <p>{String(useMarked())}</p>
  const shown = mount(<Shown />)
  await shown.settle()
  return shown.text()
}

it.each<[string, Partial<typeof page>, Partial<DeviceInfo>[], string]>([
  ['the desktop app on its own kernel', { shell: {} }, [], 'true'],
  ['a browser on a server', {}, [{ current: true }], 'false'],
  ['a desktop app the server marked', { serverShell: {} }, [{}, { current: true, shell: true }], 'true'],
  ['one it did not, beside another it did', { serverShell: {} }, [{ shell: true }, { current: true }], 'false'],
])('tells %s', async (_, where, devices, said) => {
  Object.assign(page, where)
  page.list.mockResolvedValue(devices)
  expect(await marked()).toBe(said)
})

it('asks the server again after an answer that did not come', async () => {
  vi.spyOn(console, 'warn').mockReturnValue()
  page.serverShell = {}
  page.list.mockRejectedValueOnce(new Error('offline')).mockResolvedValue([{ current: true, shell: true }])
  expect([await marked(), await marked()]).toEqual(['false', 'true'])
})
