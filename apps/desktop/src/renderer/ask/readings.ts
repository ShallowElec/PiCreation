/**
 * What the person ticked, struck out and wrote of each question while it waits. It belongs to the question, not to what
 * draws it, so it outlives a closed conversation or sheet, another page and a reload of this window: a line struck out
 * must not come back ticked.
 */
import type { Store } from '../store'
import type { Reading } from './agreeing'

const KEY = 'picreation:question-readings'

export const savedReadings = (): Record<string, Reading> => JSON.parse(sessionStorage.getItem(KEY) ?? '{}') as Record<string, Reading>

/** Keeps `reading` of question `id`, or lets go of it with none; those of questions that wait no longer go with it. */
export function keepReading(store: Store, id: string, reading: Reading | undefined): void {
  const waiting = new Set(store.state.questions.map((question) => question.id))
  const readings = Object.fromEntries(Object.entries(store.state.readings).filter(([of]) => of !== id && waiting.has(of)))
  if (reading) readings[id] = reading
  store.set({ readings })
  try {
    sessionStorage.setItem(KEY, JSON.stringify(readings))
  } catch (error) {
    // A very long plan may be more than a window may store; it stands until a reload then.
    console.warn('[questions] could not keep what was ticked over a reload:', error)
  }
}
