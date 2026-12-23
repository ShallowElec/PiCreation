/** Who holds what the window's project does not have yet, so that all of it can be saved before the page is gone. */
import { useSyncExternalStore } from 'react'
import { loadPage } from './reload'

interface Unsaved {
  /** What is not saved and why, as a message says it; undefined when there is nothing. */
  left(): string | undefined
  /** Saves it; resolves with whether nothing of it is left. */
  save(): Promise<boolean>
  /** Keeps it for the page that loads next, which goes on with it once the same project is open (`reopen`). */
  keep?(): void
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

/** What ends with an edit of the project, as the upload of a mask does, each with what it is an edit of. */
const coming = new Map<Promise<unknown>, string>()
/** Has `work`, which ends with an edit of `name`, count as an edit not saved until then; let go of where it fails. */
export async function endsInEdit(name: string, work: Promise<unknown>): Promise<void> {
  coming.set(work, name)
  try {
    await work
  } catch (error) {
    letGo()
    throw error
  } finally {
    coming.delete(work)
  }
}
/** Those edits that are still to come, as a message says it. */
export const leftToCome = (): string[] => [...coming.values()].map((name) => `${name}：正在保存`)

const entries = (withWindow: boolean) => [...kept].filter((entry) => withWindow || !entry.isOfWindow)

/** The edits of the project that are not saved, each with why, and what is the window's own when `withWindow`. */
export const left = (withWindow = false): string[] => [...leftToCome(), ...entries(withWindow).flatMap((entry) => entry.left() ?? [])]

/** The first edits a save did not get into the project, with why; undefined while there are none, as while saving goes on. */
export const useFailedSave = (): string | undefined =>
  useSyncExternalStore(subscribe, () =>
    entries(false)
      .find((entry) => entry.hasFailed?.())
      ?.left(),
  )

/** All words that are not saved, as plain text. */
export const useUnsavedWords = (): string =>
  useSyncExternalStore(subscribe, () => [...kept].flatMap((entry) => entry.words?.() ?? []).join('\n\n'))

/** How long the page saves, in ms, before it says what is left: the desktop app waits a second longer for it to answer. */
const LONGEST = 4000
export const inTime = (work: Promise<unknown> | null) => Promise.race([work, new Promise((resolve) => setTimeout(resolve, LONGEST))])

/**
 * Saves every edit, and what is the window's own when `withWindow`; resolves with what is not saved in time, each with
 * why. One after another: two that change one record would each take the other for someone else.
 */
export async function saveAll(withWindow = false): Promise<string[]> {
  const waits = new Set(entries(withWindow))
  const works = [...coming.keys()]
  const save = async () => {
    if (works.length) await Promise.allSettled(works)
    for (const entry of [...waits]) if (entry.left() === undefined || (await entry.save())) waits.delete(entry)
  }
  await inTime(save())
  const unsaved = [...waits].flatMap((entry) => entry.left() ?? [])
  return works.some((work) => coming.has(work)) ? [...leftToCome(), ...unsaved] : unsaved
}

/** Sends what the field someone is in holds: many do so only as they are left. It gets the keys back, as the page may stay. */
export function leaveField(): void {
  const field = document.activeElement as HTMLElement | null
  field?.blur()
  field?.focus({ preventScroll: true })
}

/** Loads the page of a paused project anew, where nothing can be saved: what waits goes on from there. */
export function reopen(): void {
  leaveField()
  for (const entry of kept) entry.keep?.()
  loadPage()
}

/** What the person is asked before edits are given up: `then` says what comes instead of them. */
interface Question {
  left: readonly string[]
  then: '打开' | '重新进入'
  answer(gives: boolean): void
}

let question: Question | undefined
/** The question that waits for the person, which `LeaveQuestion` shows. */
export const useLeaveQuestion = (): Question | undefined => useSyncExternalStore(subscribe, () => question)

/** Saves every edit before another project opens on this page, or it is loaded anew; whether the page may go (`giveUp`). */
export async function saveToOpen(then: Question['then'] = '打开'): Promise<boolean> {
  leaveField()
  return giveUp(await saveAll(), then)
}

/** Whether the page may go without what is `unsaved`, which is the person's to say if there is any. */
export async function giveUp(unsaved: readonly string[], then: Question['then']): Promise<boolean> {
  if (!unsaved.length) return true
  question?.answer(false)
  return new Promise((resolve) => {
    const answer = (gives: boolean) => {
      question = undefined
      changed()
      resolve(gives)
    }
    question = { left: unsaved, then, answer }
    changed()
  })
}
