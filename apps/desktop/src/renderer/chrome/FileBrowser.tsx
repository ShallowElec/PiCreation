/**
 * Picking files and folders on the kernel's machine where there is no native dialog: in a browser, which may be on
 * another machine. A card over everything, the places to start from on the left, the folder's contents on the right
 * under the trail that leads to it. A click selects, a double click opens a folder or picks a file, Escape cancels.
 */
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { Folder, FolderEntry, Place } from '@picreation/kernel/shared/api'
import { api } from '../bridge'

interface Request {
  id: number
  kind: 'file' | 'folder'
  title: string
  many: boolean
  /** Only files with these extensions are offered. */
  extensions?: string[]
  done(paths: string[]): void
}

let request: Request | null = null
let next = 1
const listeners = new Set<() => void>()
/** The folder looked at last, where the next request starts. */
let last: string | null = null

function settle(paths: string[]): void {
  request?.done(paths)
  request = null
  for (const listener of listeners) listener()
}

/** Asks for files or folders in the file browser; empty when the user cancels. */
export function browse(options: Omit<Request, 'id' | 'done'>): Promise<string[]> {
  settle([])
  return new Promise((done) => {
    request = { ...options, id: next++, done }
    for (const listener of listeners) listener()
  })
}

/** Whether the file browser is open, so a card under it leaves Escape to it. */
export const browsing = (): boolean => request !== null

export function FileBrowser() {
  const open = useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    () => request,
  )
  return open && <Browser key={open.id} request={open} />
}

const size = (bytes: number) =>
  bytes < 1024
    ? `${bytes} B`
    : bytes < 1024 ** 2
      ? `${(bytes / 1024).toFixed(0)} KB`
      : bytes < 1024 ** 3
        ? `${(bytes / 1024 ** 2).toFixed(1)} MB`
        : `${(bytes / 1024 ** 3).toFixed(1)} GB`

function Browser({ request }: { request: Request }) {
  const [roots, setRoots] = useState<Place[]>([])
  const [at, setAt] = useState<string | null>(last)
  const [folder, setFolder] = useState<Folder | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const [selected, setSelected] = useState<string[]>([])
  const trail = useRef<HTMLDivElement>(null)

  useEffect(() => {
    void api.folderRoots().then(
      (places) => {
        setRoots(places)
        // At first the projects folder, where most things the app asks for are.
        setAt((current) => current ?? places[1]?.path ?? places[0]?.path ?? null)
      },
      (error: unknown) => setProblem(String(error)),
    )
  }, [])

  useEffect(() => {
    if (!at) return
    let current = true
    api.listFolder(at).then(
      (listed) => {
        if (!current) return
        last = listed.path
        setFolder(listed)
        setProblem(null)
        setSelected([])
      },
      (error: unknown) => current && setProblem(`打不开这个文件夹：${error instanceof Error ? error.message : String(error)}`),
    )
    return () => {
      current = false
    }
  }, [at])

  useLayoutEffect(() => {
    const el = trail.current
    if (el) el.scrollLeft = el.scrollWidth
  }, [folder])

  // While open, the browser owns the keyboard: Escape cancels, and nothing reaches the canvas or the card under it.
  useEffect(() => {
    const root = document.documentElement
    const before = root.dataset['modal']
    root.dataset['modal'] = 'files'
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.stopPropagation()
      settle([])
    }
    window.addEventListener('keydown', key, true)
    return () => {
      if (before === undefined) delete root.dataset['modal']
      else root.dataset['modal'] = before
      window.removeEventListener('keydown', key, true)
    }
  }, [])

  const offered = (e: FolderEntry) =>
    !e.name.startsWith('.') &&
    (e.kind === 'folder' || (request.kind === 'file' && (!request.extensions || request.extensions.some((x) => e.name.endsWith(`.${x}`)))))
  const entries = folder?.entries.filter(offered) ?? []
  const pickable = (e: FolderEntry) => e.kind === request.kind
  const select = (e: FolderEntry) => {
    if (!pickable(e)) return
    setSelected((s) => (s.includes(e.path) ? s.filter((p) => p !== e.path) : request.many ? [...s, e.path] : [e.path]))
  }
  // With nothing selected, a folder request takes the folder being looked at.
  const chosen = selected.length ? selected : request.kind === 'folder' && folder ? [folder.path] : []

  return (
    <div className="files" role="dialog" aria-label={request.title}>
      <div className="files-scrim" onClick={() => settle([])} />
      <div className="files-card">
        <nav className="files-roots">
          <h2>{request.title}</h2>
          {roots.map((r) => (
            <button key={r.path} aria-current={folder?.path === r.path} onClick={() => setAt(r.path)}>
              {r.name}
            </button>
          ))}
        </nav>
        <div className="files-main">
          <div className="files-trail" ref={trail}>
            {folder?.trail.map((p, i) => (
              <button key={p.path} aria-current={i === folder.trail.length - 1} onClick={() => setAt(p.path)}>
                {p.name}
              </button>
            ))}
          </div>
          <ul className="files-list" role="listbox" aria-multiselectable={request.many}>
            {problem && <li className="files-problem">{problem}</li>}
            {!problem && folder && entries.length === 0 && <li className="files-problem">这里没有可选的内容</li>}
            {entries.map((e) => (
              <li
                key={e.path}
                role="option"
                aria-selected={selected.includes(e.path)}
                className={`files-entry ${e.kind}${pickable(e) ? '' : ' passive'}`}
                onClick={() => (e.kind === 'folder' && request.kind === 'file' ? setAt(e.path) : select(e))}
                onDoubleClick={() => (e.kind === 'folder' ? setAt(e.path) : settle([e.path]))}
              >
                <span className="files-name">{e.name}</span>
                <small>{e.kind === 'folder' ? '文件夹' : size(e.size ?? 0)}</small>
              </li>
            ))}
          </ul>
          <div className="files-foot">
            <span className="files-chosen">{chosen.length > 1 ? `已选 ${chosen.length} 项` : (chosen[0] ?? '')}</span>
            <button className="link quiet-link" onClick={() => settle([])}>
              取消
            </button>
            <button className="files-pick" disabled={chosen.length === 0} onClick={() => settle(chosen)}>
              选择
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
