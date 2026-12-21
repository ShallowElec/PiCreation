import { equal } from '@picreation/core'
import { emptyFilm, filmSchema, type Film } from '@picreation/kernel/shared/film'
import { FILM } from '@picreation/kernel/shared/nodeTypes'
import { STORY, type StoryDraft } from '@picreation/kernel/shared/story'
import { useEffect, useMemo, useSyncExternalStore } from 'react'
import { send } from '../actions/commands'
import { holds, type Store } from '../store'

interface Work {
  film: Film
  status: 'saved' | 'saving' | 'failed' | 'conflict'
  error: string
  story?: StoryDraft
}

/** Publish edits immediately but commit them in revision order, retaining the latest edit on disconnect. */
class Editor {
  private value: Work
  private base: number
  private documentId: string
  private record: unknown
  private pending?: Promise<boolean>
  private notify?: () => void

  private readonly store: Store
  constructor(store: Store) {
    this.store = store
    this.base = store.state.rev
    this.documentId = store.state.documentId
    this.record = store.state.doc.nodes[FILM]
    this.value = this.read()
  }

  private read(): Work {
    const node = this.store.state.doc.nodes[FILM]
    if (!node) return { film: emptyFilm(), status: 'saved', error: '' }
    const result = filmSchema.safeParse(node.params)
    return node.type === FILM && result.success
      ? { film: result.data, status: 'saved', error: '' }
      : { film: emptyFilm(), status: 'conflict', error: '无法读取影片' }
  }
  snapshot = () => this.value

  isCurrent = (film: Film) => !!this.notify && this.value.film === film && this.value.status === 'saved'

  private publish(next: Work) {
    this.value = next
    this.notify?.()
  }

  reload = () => {
    const { rev, documentId, doc } = this.store.state
    this.base = rev
    this.documentId = documentId
    this.record = doc.nodes[FILM]
    this.publish(this.read())
  }

  subscribe = (notify: () => void) => {
    this.notify = notify
    const sync = () => {
      const { documentId, doc } = this.store.state
      if (this.value.status === 'saved' && (this.record !== doc.nodes[FILM] || this.documentId !== documentId)) this.reload()
    }
    const off = this.store.subscribe(sync)
    sync()
    return () => {
      off()
      delete this.notify
    }
  }

  change = (film: Film, story?: StoryDraft): Promise<boolean> => {
    if (!holds(this.store.state, 'edit') || this.value.status === 'conflict') return Promise.resolve(false)
    const checked = filmSchema.safeParse(film)
    if (!checked.success) {
      this.publish({ ...this.value, status: 'failed', error: checked.error.issues[0]?.message ?? '请检查影片设置' })
      return Promise.resolve(false)
    }
    if (this.value.status === 'saved') this.base = this.store.state.rev
    const write = story ?? this.value.story
    this.publish({ film, status: 'saving', error: '', ...(write ? { story: write } : {}) })
    return this.flush()
  }

  flush = (): Promise<boolean> => {
    if (this.value.status === 'conflict') return Promise.resolve(false)
    if (this.value.status === 'saved') return Promise.resolve(true)
    return (this.pending ??= this.save().finally(() => {
      delete this.pending
    }))
  }

  private fail(error: string, conflict = false) {
    this.publish({ ...this.value, status: conflict ? 'conflict' : 'failed', error })
    return false
  }

  private async save() {
    for (;;) {
      if (!this.store.state.online) return this.fail('未连接，已保留改动')
      if (this.store.state.documentId !== this.documentId) return this.fail('项目已切换', true)
      const { film, story } = this.value
      const result = await send('film.save', { film, ...(story ? { story } : {}) }, undefined, this.base, this.documentId)
      if (!result.ok) {
        if (result.code === 'stale') return this.fail('影片已在其他窗口修改', true)
        if (equal(this.store.state.doc.nodes[FILM]?.params, film)) this.base = result.rev
        return this.fail('保存失败，请重试')
      }
      if (!(await this.store.received(this.documentId, result.rev))) return this.fail('未连接，已保留改动')
      const { doc } = this.store.state
      if (!equal(doc.nodes[FILM]?.params, film) || (story && !equal(doc.nodes[STORY]?.params, story)))
        return this.fail('影片已在其他窗口修改', true)
      this.record = doc.nodes[FILM]
      this.base = result.rev
      if (this.value.film !== film || this.value.story !== story) {
        if (this.value.story === story) delete this.value.story
        continue
      }
      this.publish({ film, status: 'saved', error: '' })
      return true
    }
  }

  open = async (id: string, name?: string) => {
    if (!holds(this.store.state, 'edit') || !(await this.flush())) return false
    const { rev, documentId } = this.store.state
    const result = await send('film.switch', { id, ...(name ? { name } : {}) }, undefined, rev, documentId)
    if (!result.ok || !(await this.store.received(documentId, result.rev))) return false
    this.reload()
    return true
  }
}

export function useFilm(store: Store) {
  const editor = useMemo(() => new Editor(store), [store])
  const value = useSyncExternalStore(editor.subscribe, editor.snapshot)
  useEffect(() => {
    const protect = (event: BeforeUnloadEvent) => {
      if (editor.snapshot().status === 'saved') return
      event.preventDefault()
      event.returnValue = true
    }
    window.addEventListener('beforeunload', protect)
    return () => window.removeEventListener('beforeunload', protect)
  }, [editor])
  return { ...value, change: editor.change, open: editor.open, flush: editor.flush, reload: editor.reload, isCurrent: editor.isCurrent }
}
export type FilmEditor = ReturnType<typeof useFilm>
