/** Who holds what the window's project does not have yet, so that all of it can be saved before the page is gone. */
import type { Worded } from '@picreation/kernel/shared/reason'
import { useSyncExternalStore } from 'react'
import { wordsOf } from '../shared/failure'
import { loadPage } from './reload'

interface Unsaved {
  /** What is not saved and why, as a message says it; undefined when there is nothing. */
  left(): string | undefined
  /** Saves it; resolves with whether nothing of it is left. */
  save(): Promise<boolean>
  /** Keeps it for the page that loads next, which goes on with it once the same project is open (`reopen`). */
  keep?(): void
  /** What would be lost on a reload, but must not block editing or running in the current project. */
  beforeReload?(): string | undefined
  /** The words of it, each text under the place it is in, for the person to take along where they cannot be saved. */
  words?(): readonly string[]
  /** Whether a save did not get it into the project, so that it waits for the connection, another try or the person. */
  hasFailed?(): boolean
  /**
   * It is no edit of the project but the window's own, which goes with the window alone: another page, another project
   * and a page loaded anew leave it as it is.
   */
  isOfWindow?: true
}

const kept = new Set<Unsaved>()
const listeners = new Set<() => void>()
const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => void listeners.delete(listener)
}

/** Has `entry` saved before the page goes, until the function this returns is called. */
export function register(entry: Unsaved): () => void {
  kept.add(entry)
  return () => void kept.delete(entry)
}

/** Has what shows what is left look again: whoever is registered says so as what it holds changes. */
export function changed(): void {
  for (const listener of [...listeners]) listener()
}

let lost = 0
/** Says that an edit here waits no more and is not saved, as one the project refused: what waits for it is not to go ahead. */
export const letGo = (): void => void lost++
/** How many were let go of so far. */
export const lostSoFar = (): number => lost

/** What is stored as a file before an edit of the project can name it, as the mask painted for a step is. */
interface File {
  /** What the edit is of, as a message says it. */
  name: string
  /** The card it is an edit of. */
  card: string
  /** Where the edit puts the file: one at a time is stored anew for a place, the last. */
  place: string
  /** Stores it and makes the edit. */
  store(): Promise<unknown>
}
/** The files being stored, and by their places those that could not be, each with why: these wait to be stored again. */
const storing = new Map<Promise<unknown>, File>()
const unstored = new Map<string, { file: File; why: Worded }>()

/** Has `file`, which `work` stores, count as an edit not saved until it is made. */
export async function endsInEdit(file: File, work = file.store()): Promise<void> {
  storing.set(work, file)
  changed()
  try {
    await work
  } catch (error) {
    unstored.set(file.place, { file, why: wordsOf(error) })
  } finally {
    storing.delete(work)
    changed()
  }
}

/** Has nothing more be stored of what failed to be for `place`, nor of what still is with `all`, as something else is there. */
export function dropFile(place: string, all = false): void {
  const dropped = all ? [...storing].filter(([work, file]) => file.place === place && storing.delete(work)) : []
  if (unstored.delete(place) || dropped.length) changed()
}
/** The same for every place, as they are of a project that is left; how many there were. */
export function dropFiles(): number {
  const { size } = unstored
  unstored.clear()
  return size
}

/** Whether a file for `place` is being stored. */
export const isStoring = (place: string): boolean => [...storing.values()].some((file) => file.place === place)
export const useIsStoring = (place: string): boolean => useSyncExternalStore(subscribe, () => isStoring(place))
/** Whether the file for `place` could not be stored. */
export const isUnstored = (place: string): boolean => unstored.has(place)
/** Why the file for `place` could not be stored; undefined where none waits to be. */
export const useUnstored = (place: string): Worded | undefined => useSyncExternalStore(subscribe, () => unstored.get(place)?.why)
/** Waits for the files being stored for `place` by now, not for later ones, as one of them may wait here; whether none is left out. */
export async function stored(place: string): Promise<boolean> {
  await Promise.allSettled([...storing].flatMap(([work, file]) => (file.place === place ? [work] : [])))
  return !isUnstored(place)
}

const says = ({ file: { name }, why }: { file: File; why: Worded }): Worded => ({ ...why, message: `${name}：${why.message}` })
/** The files not in the project, of `cards` alone where given, by what they are an edit of, each with why. */
export const leftFiles = (cards?: readonly string[]): Worded[] => [
  ...[...storing.values()].filter(isOf(cards)).map(({ name }) => ({ message: `${name}：正在保存` })),
  ...[...unstored.values()].filter(({ file }) => isOf(cards)(file)).map(says),
]
/** Why masks of `cards` are not in the project, said once for them all, for who names the pictures; undefined when all are. */
export function lostMasks(cards: readonly string[]): Worded | undefined {
  const whys = [...unstored.values()].filter(({ file }) => isOf(cards)(file)).map(({ why }) => why)
  const said = [
    ...([...storing.values()].some(isOf(cards)) ? ['选区正在保存'] : []),
    ...new Set(whys.map(({ message }) => `选区没有保存：${message}`)),
  ]
  const details = new Set(whys.flatMap(({ detail }) => detail ?? []))
  return said.length ? { message: said.join('；'), ...(details.size && { detail: [...details].join('\n') }) } : undefined
}
const isOf =
  (cards: readonly string[] | undefined) =>
  ({ card }: File): boolean =>
    !cards || cards.includes(card)

const entries = (withWindow: boolean) => [...kept].filter((entry) => withWindow || !entry.isOfWindow)

/** The edits of the project that are not saved, each with why, and what is the window's own when `withWindow`. */
export const left = (withWindow = false): string[] => [
  ...leftFiles().map(({ message }) => message),
  ...entries(withWindow).flatMap((entry) => entry.left() ?? []),
]

/** Include anything that was meant to survive a reload but could not be handed over. */
export function leaving(withWindow = false): string[] {
  const messages = left(withWindow)
  for (const entry of kept) {
    const message = entry.beforeReload?.()
    if (message && !messages.includes(message)) messages.push(message)
  }
  return messages
}

/** The first edits a save did not get into the project, with why; undefined while there are none, as while saving goes on. */
export const useFailedSave = (): string | undefined =>
  useSyncExternalStore(subscribe, () => {
    const [lost] = unstored.values()
    const entry = entries(false).find((entry) => entry.hasFailed?.())
    return entry ? entry.left() : lost && says(lost).message
  })

/** All words that are not saved, as plain text. */
export const useUnsavedWords = (): string =>
  useSyncExternalStore(subscribe, () => [...kept].flatMap((entry) => entry.words?.() ?? []).join('\n\n'))

/** How long the page saves, in ms, before it says what is left: the desktop app waits a second longer for it to answer. */
export const LONGEST = 4000
export const inTime = (work: Promise<unknown> | null) => Promise.race([work, new Promise((resolve) => setTimeout(resolve, LONGEST))])

/**
 * Saves every edit, and what is the window's own when `withWindow`; resolves with what is not saved in time, each with
 * why. One after another: two that change one record would each take the other for someone else. Of the files, it stores
 * and waits for those of `cards` alone where given.
 */
export async function saveAll(withWindow = false, cards?: readonly string[]): Promise<string[]> {
  const waits = new Set(entries(withWindow))
  const again = [...unstored.values()].filter(({ file }) => isOf(cards)(file))
  for (const { file } of again) {
    unstored.delete(file.place)
    void endsInEdit(file)
  }
  const files = () => [...storing].flatMap(([work, file]) => (isOf(cards)(file) ? [work] : []))
  const save = async () => {
    while (files().length) await Promise.allSettled(files())
    for (const entry of [...waits]) if (entry.left() === undefined || (await entry.save())) waits.delete(entry)
  }
  await inTime(save())
  return [...leftFiles(cards).map(({ message }) => message), ...[...waits].flatMap((entry) => entry.left() ?? [])]
}

/** Sends what the field someone is in holds: many do so only as they are left. It gets the keys back, as the page may stay. */
export function leaveField(): void {
  const field = document.activeElement as HTMLElement | null
  field?.blur()
  field?.focus({ preventScroll: true })
}

/** Loads the page of a paused project anew, where nothing can be saved: what waits goes on from there, but for the files. */
export async function reopen(): Promise<void> {
  leaveField()
  if (leftFiles().length && !(await asks({ title: '选区没有保存，重新打开后会丢失', left: [], gives: '重新打开' }))) return
  for (const entry of kept) {
    entry.keep?.()
    const lost = entry.beforeReload?.()
    if (lost) throw new Error(lost)
  }
  loadPage()
}

/** What the person is asked before edits are given up. */
interface Question {
  title: string
  /** What is not saved, each with why, where the title does not say it. */
  left: readonly string[]
  /** The button that gives it up. */
  gives: string
  answer(gives: boolean): void
}

let question: Question | undefined
/** The question that waits for the person, which `LeaveQuestion` shows. */
export const useLeaveQuestion = (): Question | undefined => useSyncExternalStore(subscribe, () => question)

/** Saves every edit before another project opens on this page, or it is loaded anew; whether the page may go (`giveUp`). */
export async function saveToOpen(then: Then = '打开'): Promise<boolean> {
  leaveField()
  await saveAll()
  // A field or a new card may have received more words while an earlier save was in flight.
  leaveField()
  return giveUp(leaving(), then)
}

/** What comes instead of the edits given up. */
type Then = '打开' | '重新进入'

/** Whether the page may go without what is `unsaved`, which is the person's to say if there is any. */
export async function giveUp(unsaved: readonly string[], then: Then): Promise<boolean> {
  return !unsaved.length || asks({ title: '有修改没有保存', left: unsaved, gives: `放弃并${then}` })
}

/** Asks the person in place of what they were asked before, which is a no. */
function asks(about: Omit<Question, 'answer'>): Promise<boolean> {
  question?.answer(false)
  return new Promise((resolve) => {
    const answer = (gives: boolean) => {
      question = undefined
      changed()
      resolve(gives)
    }
    question = { ...about, answer }
    changed()
  })
}
