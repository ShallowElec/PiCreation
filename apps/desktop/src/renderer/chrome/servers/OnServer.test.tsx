import type { Session } from '@picreation/kernel/shared/api'
import { expect, it, vi } from 'vitest'

// A desktop window on a server, whose preload gave the server's narrower shell before the page's modules read it at
// import. React checks the window for a focused iframe on each commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {}, picreationShell: { kernel: 'server', backToLocal: () => Promise.resolve() } })
  vi.stubGlobal('location', { hostname: 'gpu.example' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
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
