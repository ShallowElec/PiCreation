import type { LearningChange, LearningState } from '@picreation/kernel/shared/learning'
import { KernelError } from '@picreation/kernel/shared/rpc'
import { useState, useSyncExternalStore } from 'react'
import { wordsOf } from '../../shared/failure'
import { api } from '../bridge'
import { holds, useStore, type State, type Store } from '../store'

export const learningProject = (s: State) => (s.home || s.closed || s.paused || s.signedOut ? '' : s.documentId)
export const mayLearn = (s: State) => s.principal.kind !== 'agent' && holds(s, 'edit')

export function learningOwner({ documentId, principal }: Pick<State, 'documentId' | 'principal'>) {
  return JSON.stringify([documentId, principal.account, principal.kind, principal.id])
}

interface View {
  state: LearningState | undefined
  reading: boolean
  readError: string | undefined
  saving: boolean
}

const initial: View = { state: undefined, reading: true, readError: undefined, saving: false }

// Local notes end in the person's conversation without a task receipt. Null means the history has not arrived yet.
function spokenEnd(state: State) {
  if (!state.talk) return null
  const last = state.talk.turns.at(-1)
  return last?.ended && !last.hidden ? last.turn : undefined
}

/** The settings and the open conversation can be on screen together. Only their readers hold the private snapshot. */
function notebook(store: Store, owner: string) {
  const { documentId } = store.state
  const readers = new Set<() => void>()
  let view = initial
  let read = 0
  let generation = 0
  let stop: () => void
  const current = () =>
    readers.size > 0 && store.state.online && learningProject(store.state) && mayLearn(store.state) && learningOwner(store.state) === owner
  const update = (patch: Partial<View>) => {
    view = { ...view, ...patch }
    for (const notify of readers) notify()
  }
  // A turn can end while a change is going through, and a focus read can race either reply.
  // A retry can clear a migration warning without changing the saved revision.
  const newer = (next: LearningState) => (view.state && view.state.revision > next.revision ? view.state : next)
  const refresh = () => {
    if (!current()) return
    const nth = ++read
    if (!view.reading) update({ reading: true })
    void api.agentLearning(documentId).then(
      (next) => {
        if (nth === read && current()) update({ state: newer(next), reading: false, readError: undefined })
      },
      (cause: unknown) => {
        if (nth === read && current()) update({ reading: false, readError: wordsOf(cause, '无法读取记忆与技能').message })
      },
    )
  }
  const subscribe = (notify: () => void) => {
    readers.add(notify)
    if (readers.size === 1) {
      let online = store.state.online
      let receipt = store.state.agent?.receipts[0]?.turn
      let spoken = spokenEnd(store.state)
      let readAfter = receipt
      const off = store.subscribe(() => {
        const next = store.state.agent?.receipts[0]?.turn
        const said = spokenEnd(store.state)
        if (online === store.state.online && next === receipt && said === spoken) return
        const back = !online && store.state.online
        const ended = next !== receipt ? next : spoken !== null && said !== spoken ? said : undefined
        online = store.state.online
        receipt = next
        spoken = said
        if (!online) read++
        else if (back || (ended && ended !== readAfter)) {
          readAfter = ended ?? next
          refresh()
        }
      })
      window.addEventListener('focus', refresh)
      stop = () => {
        off()
        window.removeEventListener('focus', refresh)
      }
      refresh()
    } else if (!view.reading) refresh()
    return () => {
      readers.delete(notify)
      if (!readers.size) {
        stop()
        read++
        generation++
        view = initial
      }
    }
  }
  const save = async (revision: number, change: LearningChange) => {
    if (!current() || view.state?.revision !== revision || view.saving || view.reading || view.readError || view.state.warning) return false
    const started = generation
    update({ saving: true })
    try {
      const next = await api.agentLearn(documentId, revision, change)
      if (!current()) return false
      if (started !== generation) {
        refresh()
        return false
      }
      update({ state: newer(next), readError: undefined })
      return true
    } catch (cause) {
      // A missing reply does not mean that the change did not take effect. Read, never replay it.
      if (started !== generation || !current()) return false
      if (!(cause instanceof KernelError) || cause.code === 'conflict') refresh()
      throw cause
    } finally {
      if (started === generation) update({ saving: false })
    }
  }
  return { owner, subscribe, snapshot: () => view, refresh, save }
}

const books = new WeakMap<Store, ReturnType<typeof notebook>>()

export function useLearning(store: Store, open = true) {
  const online = useStore(store, (s) => s.online)
  const documentId = useStore(store, learningProject)
  const principal = useStore(store, (s) => s.principal)
  const owner = open && documentId && mayLearn(store.state) ? learningOwner({ documentId, principal }) : ''
  let book = owner ? books.get(store) : undefined
  if (owner && book?.owner !== owner) {
    book = notebook(store, owner)
    books.set(store, book)
  }
  const { state, reading, readError, saving } = useSyncExternalStore(book?.subscribe ?? store.subscribe, () => book?.snapshot() ?? initial)
  const [failure, fail] = useState<{ owner: string; message: string }>()
  if (failure && failure.owner !== owner) fail(undefined)
  const notice = readError ?? state?.warning
  const disabled = !online || reading || !!notice || saving
  const clearError = () => fail(undefined)
  const change = async (request: LearningChange) => {
    if (!book || !state || disabled) return false
    clearError()
    try {
      return await book.save(state.revision, request)
    } catch (cause) {
      const message = cause instanceof KernelError ? `未能保存：${wordsOf(cause).message}` : '未收到保存结果，请核对最新记录。'
      fail({ owner, message })
      return false
    }
  }
  return {
    owner,
    state,
    online,
    reading,
    readError,
    notice,
    saving,
    disabled,
    refresh: book?.refresh,
    change,
    error: failure?.owner === owner ? failure.message : undefined,
    clearError,
  }
}
