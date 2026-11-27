/**
 * The extension APIs this extension uses, as Chrome, Edge and Firefox give them under `chrome` with promises, and no
 * more of them. `cookies`, `downloads` and `notifications` are optional permissions: their namespaces are there only
 * once granted.
 */
declare namespace chrome {
  namespace storage {
    const local: {
      get(keys: string): Promise<Record<string, unknown>>
      set(items: Record<string, unknown>): Promise<void>
      remove(keys: string | string[]): Promise<void>
    }
  }
  namespace runtime {
    function getURL(path: string): string
  }
  namespace permissions {
    interface Permissions {
      permissions?: string[]
      origins?: string[]
    }
    /** Must be called while the click that asks is being handled, before any await. */
    function request(permissions: Permissions): Promise<boolean>
    function contains(permissions: Permissions): Promise<boolean>
    function remove(permissions: Permissions): Promise<boolean>
    const onAdded: { addListener(listener: (permissions: Permissions) => void): void }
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
  namespace cookies {
    interface Cookie {
      name: string
      value: string
      domain: string
      path: string
    }
    /** The cookies the browser would send to `url`, given the host permission for it. */
    function getAll(details: { url: string }): Promise<Cookie[]>
  }
  namespace downloads {
    interface DownloadItem {
      id: number
      /** The address the download started from, before any redirect. */
      url: string
      /** The page the download was started on, empty when the browser does not know it. */
      referrer?: string
      /** The file's path on disk; empty in Chrome until the name is chosen, which onChanged then reports. */
      filename: string
      state: 'in_progress' | 'interrupted' | 'complete'
    }
    function search(query: { id: number }): Promise<DownloadItem[]>
    function cancel(id: number): Promise<void>
    const onCreated: { addListener(listener: (item: DownloadItem) => void): void }
    const onChanged: { addListener(listener: (delta: { id: number; filename?: { current?: string } }) => void): void }
  }
  namespace notifications {
    function create(id: string, options: { type: 'basic'; iconUrl: string; title: string; message: string }): Promise<string>
    function clear(id: string): Promise<boolean>
    const onClicked: { addListener(listener: (id: string) => void): void }
  }
}
