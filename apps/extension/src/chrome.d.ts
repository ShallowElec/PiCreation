/** The extension APIs this extension uses, as Chrome and Edge give them, and no more of them. */
declare namespace chrome {
  namespace storage {
    const local: {
      get(keys: string): Promise<Record<string, unknown>>
      set(items: Record<string, unknown>): Promise<void>
      remove(keys: string | string[]): Promise<void>
    }
  }
  namespace permissions {
    /** Must be called while the click that asks is being handled, before any await. */
    function request(permissions: { origins: string[] }): Promise<boolean>
  }
  namespace tabs {
    /** `url` is there for the active tab once the user opened the popup on it (`activeTab`). */
    function query(query: { active: true; currentWindow: true }): Promise<{ id?: number; url?: string }[]>
  }
  namespace scripting {
    /** Runs `func`, which the browser sends to the tab as source, so it may use nothing from outside it but `args`. */
    function executeScript<A extends unknown[], R>(injection: {
      target: { tabId: number }
      func: (...args: A) => R
      args: A
    }): Promise<{ result?: Awaited<R> }[]>
  }
}
