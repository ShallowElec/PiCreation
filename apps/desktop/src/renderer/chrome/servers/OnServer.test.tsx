import type { Session } from '@picreation/kernel/shared/api'
import { expect, it, vi } from 'vitest'

// A desktop window on a server, whose preload gave the server's narrower shell before the page's modules read it at
// import. React checks the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
const backToLocal = vi.hoisted(() => {
  const backToLocal = vi.fn(() => Promise.resolve())
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, picreationShell: { kernel: 'server', backToLocal } })
  vi.stubGlobal('location', { hostname: 'gpu.example' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  return backToLocal
})

const { mount } = await import('../../fakeDom')
const { Store } = await import('../../store')
const { ServersPlace } = await import('./Servers')

it('names the server the window is on as 当前, beside the way back to 本机', async () => {
  const session = { runs: [], principal: { scopes: [] }, server: { name: '机房', role: 'member' } }
  const shown = mount(<ServersPlace store={new Store(session as unknown as Session, { state: 'idle' })} />)
  await shown.settle()
  expect(shown.text()).toContain('机房成员当前')
  expect(shown.said()).toContain('回到本机')
})

it('offers 回到本机 again after cancelling the switch at the unsaved changes question', async () => {
  const answer = Promise.withResolvers<void>()
  backToLocal.mockReturnValueOnce(answer.promise)
  const store = new Store({ runs: [], principal: { scopes: [] } } as unknown as Session, { state: 'idle' })
  const shown = mount(<ServersPlace store={store} />)
  await shown.click('回到本机')
  expect(shown.said()).toContain('切换中…')
  await shown.settle(() => answer.resolve())
  expect(shown.said()).toContain('回到本机')
  await shown.click('回到本机')
  expect(backToLocal).toHaveBeenCalledTimes(2)
})
