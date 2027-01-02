import { OWNER } from '@picreation/kernel/shared/calls/worker'
import { openedSchema } from '@picreation/kernel/shared/film'
import { recipeSchema } from '@picreation/kernel/shared/image'
import { hasChinese } from '@picreation/kernel/shared/promptLanguage'
import { boardPicksSchema } from '@picreation/kernel/shared/shotRecipe'
import { pathsOf, renamedRecipe } from '@picreation/kernel/shared/models'
import { readWords } from '@picreation/kernel/shared/text'
import type { Added } from '../actions/added'
import type { Draft } from '../actions/image'
import type { State, Store } from '../store'
import { PAGES, type AwaitedStart, type Panels, type StartDraft, type Workspace } from './workspace'

type DeviceStorage = Pick<Storage, 'getItem' | 'setItem'>

/** A private or embedded tab can refuse either the storage property or the first read. Never probe by writing. */
export function browserStorage(area: 'localStorage' | 'sessionStorage'): Storage | undefined {
  try {
    const storage = globalThis[area]
    storage?.getItem('')
    return storage
  } catch (error) {
    console.warn(`[store] ${area} is unavailable:`, error)
    return undefined
  }
}

/**
 * Sets `part` of `store`'s state as `storage` last kept it under `key`, then keeps it there as it changes, so it stays as
 * the user left it across restarts. A view of this device, as the window's size is, not the person's preference.
 */
function keep<P extends 'foldedSections' | 'inspectorFolded' | 'opened' | 'panels' | 'boardPicks' | 'shotEnglish'>(
  store: Store,
  storage: DeviceStorage,
  name: string | (() => string),
  part: P,
  read: (kept: unknown) => State[P] | undefined,
): void {
  // Damaged, it only costs the user some clicks: the part starts as it does on a new device.
  let key = typeof name === 'string' ? name : name()
  let last = store.state[part]
  const take = () => {
    let kept: State[P] | undefined
    try {
      kept = read(JSON.parse(storage.getItem(key) ?? 'null'))
    } catch (error) {
      console.error(`[store] ${key} kept on this device is damaged:`, error)
    }
    last = kept ?? store.state[part]
    if (kept !== undefined) store.set({ [part]: kept })
  }
  take()
  store.subscribe(() => {
    if (store.state[part] === last) return
    if (typeof name === 'function') {
      const next = name()
      if (next !== key) {
        key = next
        return take()
      }
    }
    last = store.state[part]
    try {
      storage.setItem(key, JSON.stringify(last))
    } catch (error) {
      console.error(`[store] ${key} could not be kept on this device:`, error)
    }
  })
}

/** Keeps the inspector's sections folded on this device, for every project. */
export const keepFolds = (store: Store, storage: DeviceStorage): void =>
  keep(store, storage, 'picreation.foldedSections', 'foldedSections', (kept) =>
    Array.isArray(kept) && kept.every((name) => typeof name === 'string') ? kept : undefined,
  )

/** Keeps on this device whether 更多参数 is open beside the canvas, for every project. */
export const keepInspector = (store: Store, storage: DeviceStorage): void =>
  keep(store, storage, 'picreation.inspectorFolded', 'inspectorFolded', (kept) => (typeof kept === 'boolean' ? kept : undefined))

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

/** Keeps which panels are open beside each page on this device, for every project. */
export const keepPanels = (store: Store, storage: DeviceStorage): void =>
  keep(store, storage, 'picreation.panels', 'panels', (kept) =>
    isRecord(kept) && Object.values(kept).every((page) => isRecord(page) && Object.values(page).every((open) => typeof open === 'boolean'))
      ? (kept as Panels)
      : undefined,
  )

/** Under which name a device keeps `what` of the open project: by its folder, or by its name at a page not told that. */
export const projectKey = (what: string, { project: { dir, owner, name } }: Pick<State, 'project'>): string =>
  `picreation.${what}:${dir || JSON.stringify([owner, name])}`

/** Keeps the episode and cuts open on this device for each project. */
export const keepOpened = (store: Store, storage: DeviceStorage): void =>
  keep(store, storage, projectKey('opened', store.state), 'opened', (kept) => openedSchema.safeParse(kept).data)

/** Keeps what the shots of each storyboard are made with on this device, for each project. */
export const keepBoardPicks = (store: Store, storage: DeviceStorage): void =>
  keep(store, storage, projectKey('boardPicks', store.state), 'boardPicks', (kept) => boardPicksSchema.safeParse(kept).data)

/** Words of shots without a card yet are private to the person and project, like drafts. */
export function keepShotEnglish(store: Store, storage: DeviceStorage): void {
  const key = () => projectKey(`shotEnglish:${JSON.stringify(personOf(store.state))}`, store.state)
  keep(store, storage, key, 'shotEnglish', (kept) => {
    if (!isRecord(kept) || Array.isArray(kept)) return undefined
    const read = Object.entries(kept).flatMap(([id, value]) => {
      const words = recipeSchema.shape.english.safeParse(value).data
      return words?.length && words.every(({ of, text }) => hasChinese(of) && text.trim() && !hasChinese(text))
        ? [[id, words] as const]
        : []
    })
    return Object.fromEntries(read)
  })
}

/** Keeps the shot selected for this visit to each project, as the page loads anew with every project it opens. */
export function keepShot(store: Store, storage: DeviceStorage): void {
  const key = projectKey('shot', store.state)
  // Empty once the person let go of it, which is not the same as never having chosen one.
  const kept = storage.getItem(key)
  if (kept !== null) store.set({ focusShot: kept || null })
  let last = store.state.focusShot
  store.subscribe(() => {
    const { focusShot } = store.state
    if (focusShot === last) return
    last = focusShot
    try {
      storage.setItem(key, focusShot ?? '')
    } catch (error) {
      console.warn('[store] could not keep the selected shot:', error)
    }
  })
}

const pageKey = (state: Pick<State, 'project'>) => projectKey('page', state)

/** The page of the open project that this device showed last; none before it showed any. */
export function lastPage(state: Pick<State, 'project'>): Workspace | undefined {
  try {
    const kept = localStorage.getItem(pageKey(state))
    return PAGES.find(([page]) => page === kept)?.[0]
  } catch (error) {
    console.error('[store] the page shown last could not be read on this device:', error)
    return undefined
  }
}

/** Keeps on this device which page of the project shows, for the project page, which has the canvas under it instead. */
export function keepPage(store: Store): void {
  let last: Workspace | undefined
  const keep = () => {
    const { home, workspace } = store.state
    if (home || workspace === last) return
    last = workspace
    // With no room left, it costs only where the project is opened next.
    try {
      localStorage.setItem(pageKey(store.state), workspace)
    } catch (error) {
      console.error('[store] the page shown could not be kept on this device:', error)
    }
  }
  keep()
  store.subscribe(keep)
}

/** Where a window keeps how the person started the project in `dir` (`keepStart`). */
const startKey = (dir: string) => `picreation.start.${dir}`

type VisitStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

type KeptStart = StartDraft & { awaited?: AwaitedStart; drafts?: readonly Draft[]; added?: readonly Added[] }
const handovers = new WeakMap<Store, (active?: Draft) => string | undefined>()

/** The editor only enters State.drafts on pagehide, too late to stop a reload if the write fails. */
export const handOverStart = (store: Store, active?: Draft): string | undefined => handovers.get(store)?.(active)

/** Whose what a window keeps is: on a server someone else may sign in here next. */
export const personOf = ({ principal }: Pick<State, 'principal'>) => principal.account ?? principal.id

/** Whose entries of 活动 and drafts of edit steps (`Step.draft`) are the person's: their account's, the owner's where there are none. */
export const drafterOf = ({ principal }: Pick<State, 'principal'>): string => principal.account ?? OWNER.id

/**
 * Takes what `storage` kept of how the person started the open project, then keeps it there as it changes: what they
 * wrote on its empty canvas (`State.start`), while that holds words, the start its picture waits on
 * (`State.awaitingStart`), the new pictures that are not made yet (`State.drafts`), and the words on new texts that the
 * kernel does not have yet (`State.added`). The page loads anew with each project it opens, and all of it is there again
 * when the person comes back to this one, as from the sample. A project without words is cleared away then, and a new one
 * may get its folder. Someone else who signs in here has their own, and the one before has theirs again once they are
 * back.
 */
export function keepStart(store: Store, storage: VisitStorage | undefined): void {
  const key = startKey(store.state.project.dir)
  // A tab can change accounts while full or offline. Never give the next person the previous person's drafts.
  const pending = new Map<string, KeptStart>()
  const read = () => JSON.parse(storage?.getItem(key) ?? '{}') as Record<string, KeptStart>
  const take = () => {
    const person = personOf(store.state)
    let kept = pending.get(person)
    if (!kept) {
      try {
        kept = read()[person]
      } catch (error) {
        console.warn('[store] could not read this window’s drafts:', error)
      }
    }
    if (!kept) return
    const { recipe, picked, offer, awaited } = kept
    // One an older version of the app wrote may not fit this one.
    const own = recipeSchema.safeParse(recipe)
    const drafts = (kept.drafts ?? []).flatMap((left) => {
      const { success, data } = recipeSchema.safeParse(left.recipe)
      return success ? [{ ...left, recipe: data }] : []
    })
    store.set({
      start: { ...(own.success && { recipe: own.data, picked }), offer },
      drafts,
      added: (kept.added ?? []).filter(({ node }) => readWords(node)),
    })
    // The kernel answers an ask to the page that made it, which has gone. One a new picture waited on goes with that
    // picture, or the next one written would wait on it instead.
    if (awaited && (awaited.picture || drafts.length)) {
      const { call, runsWith } = awaited
      // The app names a model by its file's hash once it has read the file, which may have been meanwhile.
      const named = (id: string) => store.state.models.models.find((m) => pathsOf(m).some((path) => id === `path:${path}`))?.id
      const recipe = runsWith?.recipe && { ...runsWith.recipe, ...renamedRecipe(runsWith.recipe, (_, id) => named(id)) }
      const renamed = recipe && { runsWith: { ...runsWith, recipe } }
      store.set({ awaitingStart: { ...awaited, ...renamed, ask: 0, call: call === 'failed' ? 'failed' : 'taken' } })
      // A cancellation or undo while the page was away is first seen before the subscription below.
      // Keep it now: the history may be gone by the time the picture is opened again.
      const restored = store.state.awaitingStart
      if (restored && restored.cancellation !== awaited.cancellation) {
        kept.awaited = restored
        write(all)
      }
    }
  }
  let warned = false
  let includedEditor = false
  const save = (active?: Draft) => {
    const now = store.state
    const { start, awaitingStart, added } = now
    const drafts = active && !now.drafts.includes(active) ? [...now.drafts, active] : now.drafts
    const words = added.flatMap(({ notMade: _, begun: __, ...a }) => (readWords(a.node)?.text.trim() ? [a] : []))
    includedEditor = !!active
    pending.set(personOf(now), {
      ...(startWritten(now) && start),
      ...(drafts.length && { drafts }),
      ...(words.length && { added: words }),
      ...(awaitingStart && { awaited: awaitingStart }),
    })
    if (!storage) return
    try {
      const kept = read()
      for (const [person, own] of pending) {
        if (Object.keys(own).length) kept[person] = own
        else delete kept[person]
      }
      if (Object.keys(kept).length) storage.setItem(key, JSON.stringify(kept))
      else storage.removeItem(key)
      pending.clear()
      warned = false
    } catch (error) {
      if (!warned) console.warn('[store] could not keep the draft across a reload:', error)
      warned = true
    }
  }
  handovers.set(store, (active) => {
    if (!active && !includedEditor && !pending.size) return
    storage ??= browserStorage('sessionStorage')
    save(active)
    const current = personOf(store.state)
    for (const [person, draft] of pending) {
      if (!Object.keys(draft).length) continue
      if (person !== current) return '其他账号有未暂存的画布草稿'
      if (draft.added?.length) return '新文字：未保存'
      return `新图片：${store.state.online ? '未保存' : '未连接'}`
    }
    return undefined
  })
  take()
  let last = store.state
  store.subscribe(() => {
    const [before, now] = [last, store.state]
    last = now
    if (personOf(now) !== personOf(before)) return take()
    if (
      now.start !== before.start ||
      now.awaitingStart !== before.awaitingStart ||
      now.drafts !== before.drafts ||
      now.added !== before.added
    )
      save()
  })
}

/** Under which name a device keeps what is typed beside films' pages, and for how long after the last word. */
const UNSENT = 'picreation.unsent'
const UNSENT_MS = 30 * 24 * 3_600_000

/** It by the person, as another may sign in here next, then by the project. */
type KeptUnsent = Record<string, Record<string, { at: number; unsent: State['unsent'] }>>

/** What `storage` keeps of it; damaged, it is as good as none, or this device would never keep any again. */
function readUnsent(storage: DeviceStorage): KeptUnsent {
  let kept: unknown
  try {
    kept = JSON.parse(storage.getItem(UNSENT) ?? '{}')
  } catch (error) {
    console.error(`[store] ${UNSENT} is damaged:`, error)
  }
  return typeof kept === 'object' && kept !== null && !Array.isArray(kept) ? (kept as KeptUnsent) : {}
}

function editUnsent(storage: DeviceStorage, edit: (kept: KeptUnsent) => void): void {
  // With no room left, it costs only what is typed now if the window closes before that is sent.
  try {
    const kept = readUnsent(storage)
    edit(kept)
    storage.setItem(UNSENT, JSON.stringify(kept))
  } catch (error) {
    console.error(`[store] ${UNSENT} could not be kept on this device:`, error)
  }
}

/**
 * Takes what `storage` kept of what the person typed beside the open project's pages, then keeps it there as it changes,
 * until their device or account is gone for good: a disabled account may be let in again, and an answer without a reason
 * may be a proxy's. What was last typed over 30 days ago goes, of every project.
 */
export function keepUnsent(store: Store, storage: DeviceStorage): void {
  const project = projectKey('unsent', store.state)
  let person = personOf(store.state)
  let last = store.state.unsent
  const take = () =>
    editUnsent(storage, (kept) => {
      for (const projects of Object.values(kept))
        for (const [key, { at }] of Object.entries(projects)) if (Date.now() - at > UNSENT_MS) delete projects[key]
      last = kept[person]?.[project]?.unsent ?? last
    })
  take()
  store.set({ unsent: last })
  store.subscribe(() => {
    const { unsent, signedOut } = store.state
    if (signedOut === 'removed' || signedOut === 'alone' || signedOut === 'deleted')
      return editUnsent(storage, (kept) => void delete kept[person])
    if (personOf(store.state) !== person) {
      person = personOf(store.state)
      last = unsent
      take()
      return store.set({ unsent: last })
    }
    if (unsent === last) return
    // Only what changed here, as another window may have the project open too.
    const changed = Object.keys({ ...last, ...unsent }).filter((name) => unsent[name] !== last[name])
    last = unsent
    editUnsent(storage, (kept) => {
      const projects = (kept[person] ??= {})
      const words = { ...projects[project]?.unsent }
      for (const name of changed)
        if (name in unsent) words[name] = unsent[name]
        else delete words[name]
      if (Object.keys(words).length) projects[project] = { at: Date.now(), unsent: words }
      else delete projects[project]
    })
  })
}

/**
 * Drops what is kept here of the person's project in `dir`, deleted since: how it was started, and what was typed beside
 * its pages. A new one may get its folder. What it returns puts it back, for 撤销.
 */
export function dropStart(state: State, dir: string): () => void {
  const key = startKey(dir)
  const visit = browserStorage('sessionStorage')
  const device = browserStorage('localStorage')
  const start = visit?.getItem(key)
  visit?.removeItem(key)
  const [person, project] = [personOf(state), projectKey('unsent', { project: { name: '', dir } })]
  let words: KeptUnsent[string][string] | undefined
  if (device)
    editUnsent(device, (kept) => {
      words = kept[person]?.[project]
      delete kept[person]?.[project]
    })
  return () => {
    if (start != null) visit?.setItem(key, start)
    if (device && words) editUnsent(device, (kept) => void ((kept[person] ??= {})[project] = words!))
  }
}

/** Whether something is written for the project that only this page knows of: words on its empty canvas, or a new picture. */
export const startWritten = (state: Pick<State, 'start' | 'drafts'>): boolean =>
  !!state.start.recipe?.prompt.trim() || state.drafts.length > 0

export function bindStorage(store: Store, device: DeviceStorage | undefined, visit: VisitStorage | undefined): void {
  if (device) {
    keepFolds(store, device)
    keepInspector(store, device)
    keepPanels(store, device)
    keepOpened(store, device)
    keepBoardPicks(store, device)
    keepShotEnglish(store, device)
    keepUnsent(store, device)
  }
  keepStart(store, visit)
  if (visit) keepShot(store, visit)
}
