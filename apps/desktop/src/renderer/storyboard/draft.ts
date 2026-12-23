import { equal, type ProjectDocument } from '@picreation/core'
import { IMAGE } from '@picreation/kernel/shared/image'
import { filmId, openFilm, readFilm } from '@picreation/kernel/shared/film'
import { storySchema, type StoryDraft, type StoryShot } from '@picreation/kernel/shared/story'
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { send } from '../actions/commands'
import { randomId } from '../bridge'
import type { Point } from '../canvas/camera'
import { holds, useStore, type Store } from '../store'
import { applyShots } from './apply'
import { emptyShot, type Shot } from './plan'

export type { StoryDraft, StoryShot }

export function newShot(fields: Partial<Shot> = {}): StoryShot {
  return { ...emptyShot(''), ...fields, id: randomId(), imageIds: [] }
}

type DraftState = {
  plan: StoryDraft
  status: 'saved' | 'saving' | 'error' | 'conflict'
  error: string
}

function read(doc: ProjectDocument, id: string): DraftState {
  const node = doc.nodes[id]
  const plan = { title: '', script: '', shots: [] }
  if (!node) return { plan, status: 'saved', error: '' }
  const result = storySchema.safeParse(node.params)
  return node.type === 'story' && result.success
    ? { plan: result.data, status: 'saved', error: '' }
    : { plan, status: 'conflict', error: '无法读取剧本' }
}

function links(doc: ProjectDocument): Map<string, string> {
  const map = new Map<string, string>()
  for (const node of Object.values(doc.nodes)) {
    const id = node.params['shotId']
    if (node.type === IMAGE && typeof id === 'string' && !map.has(id)) map.set(id, node.id)
  }
  return map
}

/** An episode's script and board share a single writer. Keep edits made during a save until their own write has settled. */
class Writer {
  readonly store: Store
  readonly episode: string
  /** The record that holds the episode's script and shots. */
  readonly id: string
  documentId: string
  state: DraftState
  /** What the project holds as far as this page knows: anything else in `state` was typed here and is not saved. */
  stored: StoryDraft
  base: number
  record: ProjectDocument['nodes'][string] | undefined
  timer?: ReturnType<typeof setTimeout>
  saving: Promise<boolean> | null = null
  notify?: () => void

  constructor(store: Store, episode: string) {
    this.store = store
    this.episode = episode
    this.id = filmId('story', episode)
    this.documentId = store.state.documentId
    this.base = store.state.rev
    this.record = store.state.doc.nodes[this.id]
    this.state = read(store.state.doc, this.id)
    this.stored = this.state.plan
  }

  snapshot = () => this.state

  get settled() {
    return this.state.plan === this.stored
  }

  publish(state: DraftState) {
    this.state = state
    this.notify?.()
  }

  subscribe = (notify: () => void) => {
    this.notify = notify
    const sync = () => {
      if (this.settled && (this.store.state.doc.nodes[this.id] !== this.record || this.store.state.documentId !== this.documentId))
        this.reload()
    }
    const stop = this.store.subscribe(sync)
    sync()
    return () => {
      stop()
      delete this.notify
      if (this.state.status === 'saving') void this.flush()
    }
  }

  reload = () => {
    const { doc, rev } = this.store.state
    this.documentId = this.store.state.documentId
    this.record = doc.nodes[this.id]
    this.base = rev
    const state = read(doc, this.id)
    this.stored = state.plan
    this.publish(state)
  }

  change = (next: StoryDraft | ((current: StoryDraft) => StoryDraft)) => {
    if (!holds(this.store.state, 'edit')) return
    const plan = typeof next === 'function' ? next(this.state.plan) : next
    if (plan === this.state.plan) return
    if (this.state.status === 'conflict') {
      this.publish({ ...this.state, plan })
      return
    }
    this.publish({ plan, status: 'saving', error: '' })
    clearTimeout(this.timer)
    this.timer = setTimeout(() => void this.flush(), 350)
  }

  flush = (): Promise<boolean> => {
    clearTimeout(this.timer)
    if (this.saving) return this.saving
    if (this.settled || this.state.status === 'conflict') return Promise.resolve(this.settled)
    this.saving = this.save().finally(() => {
      this.saving = null
    })
    return this.saving
  }

  /** Whether the project still holds the script as this page last read or wrote it. */
  seesOwn(): boolean {
    const { documentId, doc } = this.store.state
    return documentId === this.documentId && doc.nodes[this.id] === this.record
  }

  fail(error: string, status: 'conflict' | 'error' = 'error') {
    this.publish({ ...this.state, status, error })
    return false
  }

  async save(): Promise<boolean> {
    this.publish({ ...this.state, status: 'saving', error: '' })
    for (;;) {
      const { plan } = this.state
      if (!this.store.state.online) return this.fail('未连接，请重试')
      // Taking a shot out writes its cards too, and one written since the script was is no other script.
      if (this.seesOwn()) this.base = this.store.state.rev
      const result = await send('film.save', { put: [{ id: this.id, params: plan }], remove: [] }, undefined, this.base, this.documentId)
      if (!result.ok && result.code === 'stale') {
        if (result.rev > this.base && (await this.store.received(this.documentId, result.rev)) && this.seesOwn()) continue
        return this.fail('剧本已在其他窗口修改', 'conflict')
      }
      // A disk error can occur after the project has already accepted and broadcast the edit.
      const { rev, doc } = this.store.state
      if (!result.ok) {
        if (result.rev >= 0 && result.rev <= rev && equal(doc.nodes[this.id]?.params, plan)) this.base = result.rev
        return this.fail('保存失败，请重试')
      }
      if (!(await this.store.received(this.documentId, result.rev))) return this.fail('未连接，请重试')
      this.record = this.store.state.doc.nodes[this.id]
      if (!equal(this.record?.params, plan)) return this.fail('剧本已在其他窗口修改', 'conflict')
      this.base = result.rev
      this.stored = plan
      if (!this.settled) continue
      this.publish({ plan, status: 'saved', error: '' })
      return true
    }
  }

  apply = async (at: Point) => {
    if (!(await this.flush())) throw new Error(this.state.error)
    if (this.documentId !== this.store.state.documentId) throw new Error('项目已切换')
    const { plan } = this.state
    const existing = links(this.store.state.doc)
    const shots = plan.shots.flatMap((shot, i) => (existing.has(shot.id) ? [] : [{ ...shot, number: shot.number.trim() || String(i + 1) }]))
    if (!shots.length && plan.shots.length) throw new Error('镜头已在画布上')
    return applyShots(this.store, { ...plan, script: shots.length === plan.shots.length ? plan.script : '', shots }, at)
  }
}

/** The script and shots of the episode open on this page, and the film they are of. */
export function useStory(store: Store) {
  const doc = useStore(store, (s) => s.doc)
  const opened = useStore(store, (s) => s.opened)
  const { film: stored } = useMemo(() => readFilm(doc.nodes), [doc])
  const open = openFilm(stored, opened).activeEpisode
  const [writer, setWriter] = useState(() => new Writer(store, open))
  const state = useSyncExternalStore(writer.subscribe, writer.snapshot)
  // An undo can open another episode, or take this one away: what was typed here stays on screen until it is saved.
  if (writer.episode !== open && writer.settled) setWriter(new Writer(store, open))
  const film = useMemo(() => openFilm(stored, { ...opened, episode: writer.episode }), [stored, opened, writer])
  const byShot = useMemo(() => links(doc), [doc])
  useEffect(() => {
    const guard = (event: BeforeUnloadEvent) => {
      if (writer.settled) return
      if (writer.state.status === 'saving') void writer.flush()
      event.preventDefault()
      event.returnValue = true
    }
    window.addEventListener('beforeunload', guard)
    return () => window.removeEventListener('beforeunload', guard)
  }, [writer])
  return {
    ...state,
    film,
    change: writer.change,
    flush: writer.flush,
    reload: writer.reload,
    apply: writer.apply,
    linked: (id: string) => byShot.get(id),
  }
}
