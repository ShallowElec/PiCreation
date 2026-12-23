/**
 * The user's proxy in Electron. The kernel reports it (`KernelReport` `proxy`), and every session the app has takes it:
 * the window's, each site's partition and electron-updater's own, but not a server's. With no proxy set they follow the
 * system's, as Electron does by default.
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

export interface Proxies {
  /** Puts `proxy` (empty for the system's) on every session kept, and on every session made after it. */
  apply(proxy: string): Promise<void>
  /**
   * Keeps `session` on the system's proxy from now on, out of the user's: a server's, which this machine's kernel and
   * its settings have nothing to do with.
   */
  leave(session: ProxiedSession): Promise<void>
}

/**
 * Starts keeping every session Electron creates; called before the app is ready, so none is missed. `defaultSession`
 * is read only from `apply`, since Electron makes it when the app is ready.
 */
export function trackSessions(app: SessionSource, defaultSession: () => ProxiedSession): Proxies {
  const sessions = new Set<ProxiedSession>()
  const left = new WeakSet<ProxiedSession>()
  let config: ProxyConfig | undefined
  app.on('session-created', (session) => {
    sessions.add(session)
    // A new session has no connection yet to close.
    if (config) session.setProxy(config).catch((error: unknown) => console.error('[proxy] could not apply the proxy:', error))
  })
  return {
    async apply(proxy) {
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
    },
    async leave(session) {
      sessions.delete(session)
      if (left.has(session)) return
      left.add(session)
      await session.setProxy({ mode: 'system' })
    },
  }
}
