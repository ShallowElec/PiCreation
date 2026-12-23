import { equal } from '@picreation/core'
import {
  activeCut,
  activeEpisode,
  emptyEpisode,
  filmEdit,
  filmId,
  filmName,
  filmPlace,
  filmRecords,
  openFilm,
  readFilm,
  type OpenFilm,
} from '@picreation/kernel/shared/film'
import type { FilmType } from '@picreation/kernel/shared/nodeTypes'
import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react'
import { send } from '../actions/commands'
import { holds, type State, type Store } from '../store'
import { register } from '../unsaved'

type Params = Record<string, unknown>
type Nodes = Readonly<Record<string, unknown>>
const paramsOf = (nodes: Nodes, id: string) => (nodes[id] as { params: Params } | undefined)?.params
const namesOf = (nodes: Nodes, ids: readonly string[]) => filmName(nodes, ids[0]!) + (ids.length > 1 ? `等 ${ids.length} 项` : '')

interface Write {
  /** The record as the edit leaves it; undefined when the edit removes it. */
  node: { id: string; type: FilmType; params: Params } | undefined
  /** What the record may hold without anyone else having changed it: what the edit was made on, and what it was sent as. */
  on: (Params | undefined)[]
}

/** The records an edit changed, which are saved or refused as one. */
interface Edit {
  writes: Map<string, Write>
  /** Why the project refused it. It then stays over the project's version until the person lets it go. */
  refused?: string
}

interface Work {
  /** The project's film, with the edits not saved yet over it and what this page has open. */
  film: OpenFilm
  /** The records it was read from, so what an edit of it was made on is known. */
  nodes: Nodes
  status: 'saved' | 'saving' | 'failed' | 'conflict'
  error: string
  /** The records that take no edit now: those of a refused edit, and those the page cannot read. */
  closed: ReadonlySet<string>
}

/**
 * The page's edits of the film on their way to the project. They show at once, over the project's own records, while the
 * rest of the film goes on following the project; they are sent one after another. One that someone else was quicker to
 * change a record of is refused and kept, and holds back only what else changes the same records.
 */
class Editor {
  private readonly store: Store
  private edits: Edit[] = []
  /** The edit being sent, which later ones no longer join. */
  private sending?: Edit
  private saving?: Promise<void>
  /** Why the last edit or save failed, empty when there is no telling; none while nothing failed. */
  private error: string | undefined
  private documentId = ''
  private seen!: State
  private value: Work
  private notify?: () => void

  constructor(store: Store) {
    this.store = store
    this.value = this.read()
  }

  snapshot = () => this.value

  private read(): Work {
    const { doc, opened, documentId } = (this.seen = this.store.state)
    if (this.edits.length === 0) this.documentId = documentId
    const nodes: Record<string, unknown> = { ...doc.nodes }
    for (const { writes } of this.edits)
      for (const [id, { node }] of writes) {
        if (node) nodes[id] = node
        else delete nodes[id]
      }
    const { film, unreadable } = readFilm(nodes)
    const refused = this.edits.filter((edit) => edit.refused)
    return {
      film: openFilm(film, opened),
      nodes,
      status: refused.length ? 'conflict' : this.error !== undefined ? 'failed' : this.edits.length ? 'saving' : 'saved',
      error: refused[0]?.refused ?? this.error ?? (unreadable.length ? `无法读取${namesOf(nodes, unreadable)}` : ''),
      closed: new Set([...refused.flatMap((edit) => [...edit.writes.keys()]), ...unreadable]),
    }
  }

  private publish() {
    this.value = this.read()
    if (!this.notify) return
    this.notify()
    const { opened } = this.store.state
    const { id, activeCut } = activeEpisode(this.value.film)
    // Someone's undo can take away what is open. The first is what is open from then on, so that bringing the other back
    // does not turn the page under the person's hands.
    if ((opened.episode ?? id) !== id || (opened.cuts[id] ?? activeCut) !== activeCut) this.show(id, activeCut)
  }

  private show(episode: string, cut: string) {
    this.store.set({ opened: { episode, cuts: { ...this.store.state.opened.cuts, [episode]: cut } } })
  }

  subscribe = (notify: () => void) => {
    this.notify = notify
    const sync = () => {
      const { doc, opened } = this.store.state
      if (doc !== this.seen.doc || opened !== this.seen.opened) this.publish()
    }
    const off = this.store.subscribe(sync)
    this.publish()
    return () => {
      off()
      delete this.notify
    }
  }

  /**
   * Takes an edit: the film made of the one `from` shows, or what to make of the film as it is now. What it opens, anyone
   * may; what it changes needs `edit`. Resolves with whether the project has it.
   */
  change = async (next: OpenFilm | ((film: OpenFilm) => OpenFilm), from = this.value): Promise<boolean> => {
    if (typeof next === 'function') return this.change(next(this.value.film))
    const { put, remove } = filmEdit(from.film, next, from.nodes, Date.now())
    const writes = new Map<string, Write>()
    for (const { id, params } of put) writes.set(id, { node: { id, type: filmPlace(id)!.type, params }, on: [paramsOf(from.nodes, id)] })
    for (const id of remove) writes.set(id, { node: undefined, on: [paramsOf(from.nodes, id)] })
    const ids = [...writes.keys()]
    if (ids.length) {
      if (!holds(this.store.state, 'edit') || ids.some((id) => this.value.closed.has(id))) return false
      for (const { node } of writes.values()) {
        const issues = node && filmRecords[node.type].safeParse(node.params).error?.issues
        if (issues) return this.fail(issues[0]?.message ?? '请检查影片设置')
      }
      this.join(writes)
      this.publish()
    }
    const { id, activeCut } = activeEpisode(next)
    if (id !== from.film.activeEpisode || activeCut !== from.film.episodes.find((e) => e.id === id)?.activeCut) this.show(id, activeCut)
    if (!ids.length) return true
    await this.save()
    return !this.edits.some((edit) => ids.some((id) => edit.writes.has(id)))
  }

  /** Adds an edit to those that wait. The ones among them that write its records too become part of it, as one step. */
  private join(writes: Map<string, Write>) {
    const waiting = this.edits.filter((edit) => edit !== this.sending && [...writes.keys()].some((id) => edit.writes.has(id)))
    const joined = new Map<string, Write>()
    for (const [id, { node, on }] of [...waiting.flatMap((edit) => [...edit.writes]), ...writes])
      joined.set(id, { node, on: joined.get(id)?.on ?? on })
    this.edits = [...this.edits.filter((edit) => !waiting.includes(edit)), { writes: joined }]
  }

  /** Whether every edit made is in the project. */
  flush = async (): Promise<boolean> => {
    await this.save()
    return this.edits.length === 0
  }

  private save(): Promise<void> {
    return (this.saving ??= this.send())
  }

  private fail(error: string) {
    this.error = error
    this.publish()
    return false
  }

  /** Sends the edits that wait until none is left, or until one cannot be saved now. */
  private async send(): Promise<void> {
    // This ends, and clears `saving`, in the very step that finds nothing left to send: an edit made after it starts anew.
    await Promise.resolve()
    this.error = undefined
    try {
      for (;;) {
        this.publish()
        const edit = this.edits.find((edit) => !edit.refused)
        if (!edit) return
        const { online, documentId, doc, rev } = this.store.state
        if (documentId !== this.documentId) {
          for (const edit of this.edits) edit.refused = '项目已切换'
          continue
        }
        if (!online) return void this.fail('未连接')
        // A change the page has seen since, it would write over unasked.
        const theirs = [...edit.writes].flatMap(([id, { node, on }]) =>
          [...on, node?.params].some((params) => equal(paramsOf(doc.nodes, id), params)) ? [] : id,
        )
        if (theirs.length) {
          edit.refused = `${namesOf(doc.nodes, theirs)}已在其他窗口修改`
          continue
        }
        this.sending = edit
        const put = [...edit.writes.values()].flatMap(({ node }) => (node ? { id: node.id, params: node.params } : []))
        const remove = [...edit.writes].flatMap(([id, { node }]) => (node ? [] : id))
        const result = await send('film.save', { put, remove }, undefined, rev, documentId)
        // It may be stored though the answer says it failed, as when the disk is full or the answer is lost.
        for (const { node, on } of edit.writes.values()) on.push(node?.params)
        const received = await this.store.received(documentId, result.rev)
        delete this.sending
        if (!result.ok && result.code !== 'stale') return void this.fail('')
        if (!received) return void this.fail('未连接')
        if (result.ok) this.edits = this.edits.filter((other) => other !== edit)
        // Refused with nothing newer to look at: the revision was of a project open before this one.
        else if (this.store.state.rev === rev) edit.refused = '项目已切换'
      }
    } finally {
      delete this.saving
    }
  }

  /** Lets the refused edits go for the project's version. */
  reload = () => {
    this.edits = this.edits.filter((edit) => !edit.refused)
    this.publish()
  }

  /** Opens the episode `id` on this page, making it first when it is given a name; resolves with whether it is open. */
  open = async (id: string, name?: string): Promise<boolean> => {
    const made = name === undefined || (await this.change((film) => ({ ...film, episodes: [...film.episodes, emptyEpisode(id, name)] })))
    if (made) this.store.set({ opened: { ...this.store.state.opened, episode: id } })
    return made
  }

  /** Whether the cut open in `film` still is the one open, and the project has it as it is. */
  isCurrent = (film: OpenFilm): boolean => {
    const [now, then] = [activeEpisode(this.value.film), activeEpisode(film)]
    const cut = activeCut(now)
    const id = filmId('cut', now.id, cut.id)
    return !!this.notify && now.id === then.id && equal(cut, activeCut(then)) && !this.edits.some((edit) => edit.writes.has(id))
  }
}

export function useFilm(store: Store) {
  const editor = useMemo(() => new Editor(store), [store])
  const value = useSyncExternalStore(editor.subscribe, editor.snapshot)
  const change = useCallback((next: Parameters<Editor['change']>[0]) => editor.change(next, value), [editor, value])
  const failed = value.status === 'failed' ? value.error : undefined
  useEffect(() => register({ name: '影片', save: editor.flush, failed }), [editor, failed])
  useEffect(() => {
    const protect = (event: BeforeUnloadEvent) => {
      if (editor.snapshot().status === 'saved') return
      event.preventDefault()
      event.returnValue = true
    }
    window.addEventListener('beforeunload', protect)
    return () => window.removeEventListener('beforeunload', protect)
  }, [editor])
  return { ...value, change, open: editor.open, flush: editor.flush, reload: editor.reload, isCurrent: editor.isCurrent }
}
export type FilmEditor = ReturnType<typeof useFilm>
