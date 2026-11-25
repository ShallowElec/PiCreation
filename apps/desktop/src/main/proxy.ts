/**
 * The user's proxy in Electron. The kernel reports it (`KernelReport` `proxy`), and every session the app has takes it:
 * the window's, each site's partition and electron-updater's own. With no proxy set they follow the system's, as
 * Electron does by default.
 */
import type { ProxyConfig, Session } from 'electron'

/** The scheme, host and port of an http(s) proxy address, the only parts Chromium reads in a proxy rule. */
const rule = (proxy: string) => {
  const url = new URL(proxy)
  return `${url.protocol}//${url.host}`
}

type ProxiedSession = Pick<Session, 'setProxy' | 'closeAllConnections'>

/** Electron's `app`, as far as it tells of new sessions. */
interface SessionSource {
  on(event: 'session-created', listener: (session: ProxiedSession) => void): unknown
}

/**
 * Starts keeping every session Electron creates; called before the app is ready, so none is missed. Returns
 * `applyProxy`, which puts a proxy (empty for the system's) on each of them and on every session made after it.
 * `defaultSession` is read only from `applyProxy`, since Electron makes it when the app is ready.
 */
export function trackSessions(app: SessionSource, defaultSession: () => ProxiedSession): (proxy: string) => Promise<void> {
  const sessions = new Set<ProxiedSession>()
  let config: ProxyConfig | undefined
  app.on('session-created', (session) => {
    sessions.add(session)
    // A new session has no connection yet to close.
    if (config) void session.setProxy(config)
  })
  return async (proxy) => {
    const main = defaultSession()
    sessions.add(main)
    // Chromium drops a rule with a path or a trailing slash after the port, and the session then connects directly.
    const next: ProxyConfig = proxy ? { proxyRules: rule(proxy), proxyBypassRules: '<local>' } : { mode: 'system' }
    config = next
    await Promise.all(
      [...sessions].map(async (session) => {
        await session.setProxy(next)
        // Pooled connections would keep going the old way. The window's session is left alone: it only talks to the
        // kernel on this machine, which no proxy carries, and closing would cut the page's event stream and calls.
        if (session !== main) await session.closeAllConnections()
      }),
    )
  }
}
