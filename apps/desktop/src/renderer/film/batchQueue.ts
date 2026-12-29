import { equal } from '@picreation/core'
import type { ExportResult } from '@picreation/kernel/shared/delivery'
import { readFilm, type Episode } from '@picreation/kernel/shared/film'
import { filmUnderWay, type FilmJob } from '@picreation/kernel/shared/filmExport'
import { followCut } from '@picreation/kernel/shared/followCut'
import type { Worded } from '@picreation/kernel/shared/reason'
import { useSyncExternalStore } from 'react'
import { failed, tell, wordsOf } from '../actions'
import { api } from '../bridge'
import { remember } from '../chrome/ExportCard'
import { toast } from '../toast'
import { holds, personOf, useStore, type Store } from '../store'
import { left, lostSoFar } from '../unsaved'

export interface BatchItem {
  name: string
  params: Parameters<typeof api.checkFilm>[0]
}

interface Batch {
  files: string[]
  done: string[]
  running: boolean
  job?: string
  cancelled?: boolean
  problem?: Worded
  saving?: 'copying' | 'stopping'
  saved?: ExportResult
}

/** The RPC answers at launch. Only the terminal broadcast of this exact export releases the next one. */
function finished(store: Store, id: string, previous: string | undefined, current: () => boolean) {
  return new Promise<FilmJob>((resolve, reject) => {
    let seen = false
    const read = () => {
      const job = store.state.filmJob
      if (current()) {
        if (!seen && job?.id === previous) return
        if (job?.id === id && job.kind === 'export') {
          seen = true
          if (filmUnderWay(job)) return
          stop()
          resolve(job)
          return
        }
      }
      stop()
      reject(new Error('任务状态已变更，批量导出已停止，请核对导出记录'))
    }
    const stop = store.subscribe(read)
    read()
  })
}

/** Like a single export, a running batch outlives the dialog. Never resume unsent work after a disconnect or a reload. */
class BatchQueue {
  readonly document: string
  readonly person: string
  private readonly store: Store
  private readonly listeners = new Set<() => void>()
  private result?: Batch
  private composition?: { field: Node }

  constructor(store: Store) {
    this.store = store
    this.document = store.state.documentId
    this.person = personOf(store.state)
  }

  // Before the first input event even the film writer may have no pending edit to report.
  private readonly composing = ({ target }: CompositionEvent) => {
    this.composition = { field: target as Node }
  }
  private readonly composed = () => {
    const { composition } = this
    // The final input can follow compositionend.
    setTimeout(() => {
      if (this.composition === composition) delete this.composition
    })
  }
  private detach() {
    if (this.listeners.size || this.result?.running) return
    document.removeEventListener('compositionstart', this.composing)
    document.removeEventListener('compositionend', this.composed)
    delete this.composition
  }

  subscribe = (notify: () => void) => {
    this.listeners.add(notify)
    document.addEventListener('compositionstart', this.composing)
    document.addEventListener('compositionend', this.composed)
    return () => {
      this.listeners.delete(notify)
      this.detach()
    }
  }
  snapshot = () => this.result
  private publish(result?: Batch) {
    this.result = result
    for (const listener of this.listeners) listener()
  }
  private current(cuts: number) {
    const { state } = this.store
    return (
      this.store.cuts === cuts &&
      state.online &&
      state.documentId === this.document &&
      personOf(state) === this.person &&
      holds(state, 'edit') &&
      holds(state, 'own')
    )
  }
  clear() {
    if (!this.result?.running && !this.result?.saving) this.publish()
  }
  cancel() {
    const batch = this.result
    if (batch?.saving) return this.publish({ ...batch, saving: 'stopping' })
    if (!batch?.running || batch.cancelled) return
    this.publish({ ...batch, cancelled: true })
    if (batch.job) void api.cancelFilm(batch.job).catch(failed)
  }

  /** A save already copying a file finishes atomically; cancellation skips the remaining records. */
  async save(batch: Batch, folder: string) {
    if (this.snapshot() !== batch || batch.running || batch.saving) return
    const { store } = this
    const cuts = store.cuts
    this.publish({ ...batch, saved: undefined, saving: 'copying' })
    try {
      let files = 0,
        bytes = 0
      for (const id of batch.done) {
        if (this.result?.saving === 'stopping') break
        if (!this.current(cuts)) throw new Error('项目或连接已变更，已停止保存')
        const result = await api.saveFilm(id, folder)
        files += result.files
        bytes += result.bytes
        this.publish({ ...this.result!, saved: { files, bytes, folder: result.folder } })
      }
      if (this.current(cuts) && files) {
        remember(store, folder)
        if (!store.state.exportDialog) toast(`已保存 ${files} 个文件`)
      }
    } catch (error) {
      if (store.state.documentId === this.document && personOf(store.state) === this.person) failed(error)
    } finally {
      this.publish({ ...this.result!, saving: undefined })
    }
  }

  async start(episode: Episode, items: BatchItem[], mark: boolean) {
    if (this.snapshot()) return
    const { store } = this
    const { doc, backend } = store.state
    const cuts = store.cuts
    const visit = store.operation()
    const current = () => visit.current() && this.current(cuts)
    const lost = lostSoFar()
    this.publish({ files: items.map(({ name, params }) => `${name}.${params.format}`), done: [], running: true })
    try {
      for (const { name, params } of items) {
        if (this.result?.cancelled) break
        if (!current()) throw new Error('项目或连接已变更，请重新预检')
        // A background export must not blur the editor or force an unfinished edit to be saved.
        if (this.composition?.field.isConnected) throw new Error('正在输入文字，请完成输入并保存后重新预检')
        const pending = left()[0]
        if (pending || lostSoFar() !== lost) throw new Error(`${pending || '改动未保存'}，请核对并保存后重新预检`)
        const now = store.state
        // Each successful export itself changes the revision. Compare the actual edit, including followed storyboard shots.
        const latest = readFilm(now.doc.nodes).film.episodes.find((item) => item.id === episode.id)
        const cut = latest?.cuts.find((item) => item.id === params.cut.id)
        if (
          !latest ||
          !cut ||
          !equal(cut, params.cut) ||
          !equal(followCut(now.doc, latest, cut, now.backend), followCut(doc, episode, params.cut, backend))
        )
          throw new Error(`「${params.cut.name}」已变更，请重新预检`)
        const { id } = await api.exportFilm({ ...params, name, mark })
        this.publish({ ...this.result!, job: id })
        // The user can stop the batch before the kernel has even answered with its job id.
        if (this.result?.cancelled && current()) void api.cancelFilm(id).catch(failed)
        const job = await finished(store, id, now.filmJob?.id, current)
        if (job.state === 'cancelled') {
          this.publish({ ...this.result!, cancelled: true })
          break
        }
        if (job.state !== 'done') {
          this.publish({ ...this.result!, problem: { message: job.error ?? '导出已中断', detail: job.detail } })
          break
        }
        this.publish({ ...this.result!, job: undefined, done: [...this.result!.done, id] })
      }
    } catch (error) {
      const problem = wordsOf(error, '导出结果未确认，请核对导出记录')
      this.publish({ ...this.result!, problem })
      if (current() && !store.state.exportDialog) tell(problem)
    } finally {
      this.publish({ ...this.result!, running: false, job: undefined })
      this.detach()
    }
  }
}

const queues = new WeakMap<Store, BatchQueue>()

export function useBatchQueue(store: Store) {
  const document = useStore(store, (s) => s.documentId)
  const person = useStore(store, personOf)
  let queue = queues.get(store)
  if (!queue || queue.document !== document || queue.person !== person) {
    queue = new BatchQueue(store)
    queues.set(store, queue)
  }
  const batch = useSyncExternalStore(queue.subscribe, queue.snapshot)
  return { batch, queue }
}
