import { EventEmitter } from 'node:events'
import { expect, it, vi } from 'vitest'
import { trackSessions } from './proxy'

const PROXY = 'http://127.0.0.1:7890'
const PROXIED = { proxyRules: PROXY, proxyBypassRules: '<local>' }

const fakeSession = () => ({ setProxy: vi.fn(async () => {}), closeAllConnections: vi.fn(async () => {}) })

function setup() {
  const app = new EventEmitter()
  const main = fakeSession()
  const proxies = trackSessions(app, () => main)
  return { app, main, applyProxy: proxies.apply, leave: proxies.leave }
}

it('puts the proxy on the default session and on sessions made before and after it is set', async () => {
  const { app, main, applyProxy } = setup()
  const updater = fakeSession()
  app.emit('session-created', updater)
  await applyProxy(PROXY)
  const site = fakeSession()
  app.emit('session-created', site)
  for (const session of [main, updater, site]) expect(session.setProxy).toHaveBeenCalledWith(PROXIED)
})

it('closes the open connections of every session but the window’s, after the proxy is set', async () => {
  const { app, main, applyProxy } = setup()
  const site = fakeSession()
  app.emit('session-created', site)
  await applyProxy(PROXY)
  // Pooled connections closed first would just reopen the old way; the window's carry the page's event stream.
  expect(site.closeAllConnections.mock.invocationCallOrder[0]).toBeGreaterThan(site.setProxy.mock.invocationCallOrder[0] ?? Infinity)
  expect(main.closeAllConnections).not.toHaveBeenCalled()
})

it.each(['http://127.0.0.1:7890/', 'http://127.0.0.1:7890/path', 'http://127.0.0.1:7890/?a=1#b'])(
  'gives the sessions only the scheme, host and port of %s, the form Chromium reads',
  async (proxy) => {
    const { main, applyProxy } = setup()
    await applyProxy(proxy)
    // Chromium drops a rule it cannot read and connects directly, past the proxy the kernel uses.
    expect(main.setProxy).toHaveBeenCalledWith(PROXIED)
  },
)

it('follows the system proxy again once the proxy is cleared', async () => {
  const { app, main, applyProxy } = setup()
  const site = fakeSession()
  app.emit('session-created', site)
  await applyProxy(PROXY)
  await applyProxy('')
  for (const session of [main, site]) expect(session.setProxy).toHaveBeenLastCalledWith({ mode: 'system' })
})

it('keeps a server’s session on the system’s proxy when the user’s is set after it left', async () => {
  const { app, applyProxy, leave } = setup()
  const server = fakeSession()
  app.emit('session-created', server)
  await leave(server)
  await applyProxy(PROXY)
  expect(server.setProxy).toHaveBeenCalledWith({ mode: 'system' })
  expect(server.setProxy).not.toHaveBeenCalledWith(PROXIED)
})
