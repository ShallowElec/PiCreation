/**
 * Picking files and folders on the kernel's machine where there is no native dialog: in a browser, which may be on
 * another machine. A card over everything, the places to start from on the left, the folder's contents on the right
 * under the trail that leads to it, which turns into a field to type a path in. A click selects, a double click opens
 * a folder or picks a file, as ↑/↓ and Enter do on the list; Escape cancels. Hidden entries, whose names start with a
 * dot, are left out unless asked for: a model cache such as `.cache/huggingface` is one, and this is the only way to
 * pick a path in a browser. A person on a server, kept to their own folder, reads and types its paths from 我的文件夹.
 */
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent as KeyEvent } from 'react'
import type { Folder, FolderEntry, Place } from '@picreation/kernel/shared/api'
import { OWN_FOLDER } from '@picreation/kernel/shared/calls/files'
import type { Worded } from '@picreation/kernel/shared/reason'
import { wordsOf } from '../../shared/failure'
import { api } from '../bridge'
import { IconButton, Pencil } from '../icons'
import { shownPath } from '../labels'
import { holdModal, ownsKeys } from '../modal'
import { Said } from '../said'
import { Switch } from '../ui/inputs'

/** A whole path on the kernel's machine: from the root, a drive or a network share. */
const WHOLE = /^(\/|[A-Za-z]:[\\/]|\\\\)/

interface Request {
  id: number
  kind: 'file' | 'folder'
  title: string
  many: boolean
  /** For a field of the machine's, which needs `admin`, and on a server browses the machine its worker runs on. */
  machine: boolean
  /** Only files with these extensions are offered. */
  extensions?: string[]
  done(paths: string[]): void
}

let request: Request | null = null
let next = 1
const listeners = new Set<() => void>()
/** The folder looked at last, where the next request starts: one for the machine's fields, one for the person's own. */
const last: { machine: string | null; own: string | null } = { machine: null, own: null }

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

/** `root`: the folder a person on a server is kept to (`session().principal.root`); none elsewhere. */
export function FileBrowser({ root }: { root?: string | undefined }) {
  const open = useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    () => request,
  )
  return open && <Browser key={open.id} request={open} root={open.machine ? undefined : root} />
}

const size = (bytes: number) =>
  bytes < 1024
    ? `${bytes} B`
    : bytes < 1024 ** 2
      ? `${(bytes / 1024).toFixed(0)} KB`
      : bytes < 1024 ** 3
        ? `${(bytes / 1024 ** 2).toFixed(1)} MB`
        : `${(bytes / 1024 ** 3).toFixed(1)} GB`

function Browser({ request, root }: { request: Request; root: string | undefined }) {
  const [roots, setRoots] = useState<Place[]>([])
  const where = request.machine ? 'machine' : 'own'
  const [at, setAt] = useState<string | null>(last[where])
  const [folder, setFolder] = useState<Folder | null>(null)
  /** The folder last asked for that has answered, with its contents or why not: until `at` has, it is being read. */
  const [answered, setAnswered] = useState<string | null>(null)
  const [problem, setProblem] = useState<Worded | null>(null)
  const [selected, setSelected] = useState<string[]>([])
  const [hidden, setHidden] = useState(false)
  /** The path being typed in place of the trail, while it is. */
  const [typing, setTyping] = useState<string | null>(null)
  /** The entry ↑/↓ are on, by its place in the list; -1 before they moved. */
  const [active, setActive] = useState(-1)
  const trail = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLUListElement>(null)
  const typingNow = useRef(false)
  typingNow.current = typing !== null

  useEffect(() => {
    void (request.machine ? api.folderRoots('machine') : api.folderRoots()).then(
      (places) => {
        setRoots(places)
        // At first the projects folder, where most things the app asks for are.
        setAt((current) => current ?? places[1]?.path ?? places[0]?.path ?? null)
      },
      (error: unknown) => setProblem(wordsOf(error)),
    )
  }, [request.machine])

  useEffect(() => {
    if (!at) return
    let current = true
    ;(request.machine ? api.listFolder(at, 'machine') : api.listFolder(at)).then(
      (listed) => {
        if (!current) return
        last[where] = listed.path
        setFolder(listed)
        setAnswered(at)
        setProblem(null)
        setSelected([])
        setActive(-1)
      },
      (error: unknown) => {
        if (!current) return
        // Opened first at the projects folder, which a fresh server's worker has not made yet: home is where to start.
        const home = roots[0]?.path
        if (last[where] === null && home !== undefined && at !== home) return setAt(home)
        setAnswered(at)
        setProblem(wordsOf(error))
      },
    )
    return () => {
      current = false
    }
  }, [at, where, request.machine, roots])

  useLayoutEffect(() => {
    const el = trail.current
    if (el) el.scrollLeft = el.scrollWidth
  }, [folder, typing])

  // ↑/↓ and Enter work on the list as the browser opens, and again once a folder opens or the path field closes: a
  // place clicked on the left, or the field, has taken the focus. `autoFocus` would not do: React focuses only a field
  // or a button with it.
  useEffect(() => {
    if (typing === null) list.current?.focus()
  }, [at, typing])

  // While open, the browser owns the keyboard: Escape cancels, and nothing reaches the canvas or the place it opened from.
  useEffect(() => {
    const release = holdModal('files')
    const key = (e: KeyboardEvent) => {
      // A question over the browser takes Escape for itself, and the path being typed for leaving the field.
      if (e.key !== 'Escape' || !ownsKeys('files') || typingNow.current) return
      e.stopPropagation()
      settle([])
    }
    window.addEventListener('keydown', key, true)
    return () => {
      release()
      window.removeEventListener('keydown', key, true)
    }
  }, [])

  const offered = (e: FolderEntry) =>
    (hidden || !e.name.startsWith('.')) &&
    (e.kind === 'folder' || (request.kind === 'file' && (!request.extensions || request.extensions.some((x) => e.name.endsWith(`.${x}`)))))
  const entries = folder?.entries.filter(offered) ?? []
  const pickable = (e: FolderEntry) => e.kind === request.kind
  const select = (e: FolderEntry) => {
    if (!pickable(e)) return
    setSelected((s) => (s.includes(e.path) ? s.filter((p) => p !== e.path) : request.many ? [...s, e.path] : [e.path]))
  }
  const open = (e: FolderEntry) => (e.kind === 'folder' ? setAt(e.path) : settle([e.path]))
  // With nothing selected, a folder request takes the folder being looked at.
  const chosen = selected.length ? selected : request.kind === 'folder' && folder ? [folder.path] : []
  const reading = at !== null && answered !== at

  /**
   * ↑/↓ move along the list, a single choice going with them; Enter opens or picks the entry they are on, as a double
   * click does, or else takes what is chosen.
   */
  const listKey = (event: KeyEvent) => {
    const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0
    if (step) {
      event.preventDefault()
      const next = Math.min(Math.max(active + step, 0), entries.length - 1)
      const entry = entries[next]
      setActive(next)
      if (entry && !request.many && pickable(entry)) setSelected([entry.path])
    } else if (event.key === 'Enter') {
      event.preventDefault()
      const entry = entries[active]
      if (entry) open(entry)
      else if (chosen.length) settle(chosen)
    }
  }

  // The kernel answers the folder kept to with its links followed, as the trail it starts, which may differ from `root`.
  const top = root && (folder?.trail[0]?.path ?? root)
  /**
   * A path typed as the kernel takes it, whole: for a person kept to 我的文件夹, one that names it or that is not whole
   * is from there, as the trail shows paths; any other as it is. Null for one not whole with no such folder to start
   * from, which the kernel would refuse in its schema's words.
   */
  const whole = (typed: string): string | null => {
    if (top && (typed === OWN_FOLDER || typed.startsWith(`${OWN_FOLDER}/`))) return top + typed.slice(OWN_FOLDER.length)
    if (WHOLE.test(typed)) return typed
    return top ? `${top}/${typed}` : null
  }
  const pathKey = (event: KeyEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') setTyping(null)
    if (event.key !== 'Enter' || !typing?.trim()) return
    const path = whole(typing.trim())
    if (path === null) setProblem({ message: '请输入完整的文件夹路径' })
    else setAt(path)
    setTyping(null)
  }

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
          <div className="files-path">
            {typing === null ? (
              <>
                <div className="files-trail" ref={trail}>
                  {folder?.trail.map((p, i) => (
                    <button key={p.path} aria-current={i === folder.trail.length - 1} onClick={() => setAt(p.path)}>
                      {p.name}
                    </button>
                  ))}
                </div>
                <IconButton label="输入路径" small onClick={() => setTyping(shownPath(folder?.path ?? at ?? '', top))}>
                  <Pencil />
                </IconButton>
              </>
            ) : (
              <input
                className="files-typed"
                aria-label="路径"
                autoFocus
                spellCheck={false}
                value={typing}
                onChange={(e) => setTyping(e.target.value)}
                onKeyDown={pathKey}
                onBlur={() => setTyping(null)}
              />
            )}
          </div>
          <ul
            className="files-list"
            role="listbox"
            aria-multiselectable={request.many}
            aria-busy={reading}
            tabIndex={0}
            ref={list}
            onKeyDown={listKey}
          >
            {reading && <li className="files-problem">读取中…</li>}
            {!reading && problem && (
              <li className="files-problem">
                {problem.message}
                <Said text={problem.detail} />
              </li>
            )}
            {!reading && !problem && folder && entries.length === 0 && <li className="files-problem">这里没有可选的内容</li>}
            {!reading &&
              entries.map((e, i) => (
                <li
                  key={e.path}
                  ref={
                    i === active
                      ? (row) => {
                          row?.scrollIntoView({ block: 'nearest' })
                        }
                      : undefined
                  }
                  role="option"
                  aria-selected={selected.includes(e.path)}
                  className={`files-entry ${e.kind}${pickable(e) ? '' : ' passive'}${i === active ? ' active' : ''}`}
                  onClick={() => (e.kind === 'folder' && request.kind === 'file' ? setAt(e.path) : select(e))}
                  onDoubleClick={() => open(e)}
                >
                  <span className="files-name">{e.name}</span>
                  <small>{e.kind === 'folder' ? '文件夹' : size(e.size ?? 0)}</small>
                </li>
              ))}
          </ul>
          <div className="files-foot">
            <label className="files-hidden">
              <Switch
                checked={hidden}
                label="显示隐藏项"
                onChange={(on) => {
                  setHidden(on)
                  setActive(-1)
                }}
              />
              显示隐藏项
            </label>
            <span className="files-chosen">{chosen.length > 1 ? `已选 ${chosen.length} 项` : shownPath(chosen[0] ?? '', top)}</span>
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
