import type { Session } from '@picreation/kernel/shared/api'
import { expect, it, vi } from 'vitest'
import { logFrom } from '../actions/commands'
import { api } from '../bridge'
import { watchFailures } from '../diagnostics'
import { mount } from '../fakeDom'
import { Store } from '../store'
import { Mount } from './Mount'

// The page's modules read the window and location at import. React checks the window for a focused iframe on each
// commit, and `act` warns unless told it runs in a test.
vi.hoisted(() => {
  vi.stubGlobal('window', { HTMLIFrameElement: class {} })
  vi.stubGlobal('location', { hostname: '127.0.0.1' })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
})

function Broken(): never {
  throw new Error("Cannot read properties of undefined (reading 'width')")
}

it('a part of the canvas that failed to draw says so in Chinese, its English for the log, which it opens at the page’s lines', async () => {
  // React reports the error it caught, as the boundary does.
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  const logged = vi.spyOn(api, 'logPageError').mockResolvedValue(undefined)
  const store = new Store({ runs: [], principal: { scopes: ['view', 'admin'] } } as unknown as Session, { state: 'idle' })
  logFrom(store)
  const report = vi.fn()
  watchFailures('grant', report)
  const page = mount(
    <Mount id="canvas.world.nodes" store={store}>
      <Broken />
    </Mount>,
  )
  watchFailures(undefined, report)
  expect(report.mock.calls).toEqual([[{ action: 'failure', lease: 'grant', kind: 'render_failed' }]])
  const said = page.said()
  await page.click('界面出错：这部分没能显示，点按查看日志')
  expect({
    english: said.some((s) => s.includes('Cannot read')),
    logged: logged.mock.calls,
    open: store.state.openLogs,
  }).toEqual({
    english: false,
    logged: [['mount canvas.world.nodes', "Cannot read properties of undefined (reading 'width')", 'error']],
    open: 'page',
  })
})
