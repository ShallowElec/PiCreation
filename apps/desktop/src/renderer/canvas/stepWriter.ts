import type { Step } from '@picreation/kernel/shared/steps'
import type { Worded } from '@picreation/kernel/shared/reason'
import { wordsOf } from '../../shared/failure'
import { randomId } from '../bridge'

type Settings = Step['settings']

/** Sends settings of one step; done once the page's own copy of the document has them, and fails with why it has not. */
type Put = (settings: Settings, visit: string | undefined) => Promise<void>

/** How long, in ms, after the last key what was typed is sent. */
const TYPED_AFTER_MS = 300

const NONE: Settings = {}

/** What the writers of one page have sent or wait for, one after another, whichever step it was for. */
export interface Sending {
  last: Promise<unknown>
}

/** A file painted for setting `key` that is not in the project, why, and what stores it again. */
interface Lost {
  key: string
  why: Worded
  again: () => Promise<unknown>
}

/**
 * Sends what is set of one step on a picture's page. Words go a moment after the last key, all of one visit of their
 * field as one undo step; anything else goes at once. What the page's document lacks yet is kept here (`patch`): the
 * panel shows it, and the button waits until none is left (`flush`), so a run takes the words typed right before it.
 * What did not get there says so (`problem`) until it does: the button tries again, and runs nothing without it.
 */
export class StepWriter {
  /** Set here and not in the page's document yet. */
  #patch = NONE
  /** Of that, what is not on its way: typed a moment ago, or sent in vain. */
  #unsent = NONE
  #visit: string | undefined
  #timer: ReturnType<typeof setTimeout> | undefined
  /** Files being stored, each with the setting it is for. */
  readonly #files = new Map<Promise<unknown>, string>()
  #lost: Lost | undefined
  #refused: Worded | undefined
  readonly #listeners = new Set<() => void>()
  readonly #sending: Sending
  readonly #put: Put

  constructor(sending: Sending, put: Put) {
    this.#sending = sending
    this.#put = put
  }

  /** The same object until it changes. */
  readonly patch = (): Settings => this.#patch

  /** Why something set here is not in the document, in words for the person; undefined while all of it is or goes there. */
  readonly problem = (): Worded | undefined => this.#lost?.why ?? this.#refused

  /** Whether something set here is not in the document, on its way there or not. */
  readonly holds = (): boolean => this.#patch !== NONE || this.#lost !== undefined || this.#files.size > 0

  /** Whether a file for setting `key` is still being stored, so that it is set in a moment. */
  readonly waitsFor = (key: string): boolean => [...this.#files.values()].includes(key)

  /** Waits for the files being stored now for setting `key`; false where one is not in the project. */
  async stored(key: string): Promise<boolean> {
    await Promise.allSettled([...this.#files.keys()].filter((file) => this.#files.get(file) === key))
    return this.#lost?.key !== key
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener)
    return () => void this.#listeners.delete(listener)
  }

  /** Takes `settings` as they are typed. */
  type(settings: Settings): void {
    this.#visit ??= randomId()
    this.#unsent = { ...this.#unsent, ...settings }
    this.#keep({ ...this.#patch, ...settings })
    this.hold()
    this.#timer = setTimeout(() => this.#send(), TYPED_AFTER_MS)
  }

  /** Sends nothing typed until the next key or the end of the visit, as while an input method composes a word. */
  hold(): void {
    clearTimeout(this.#timer)
  }

  /** Ends the visit of the field: what is typed next is an undo step of its own. */
  leave(): void {
    this.#send()
    this.#visit = undefined
  }

  /** Takes `settings` set at once, by a press, a drag let go or a stroke. */
  set(settings: Settings): void {
    this.leave()
    if (this.#lost && this.#lost.key in settings) this.#lost = undefined
    this.#unsent = { ...this.#unsent, ...settings }
    this.#keep({ ...this.#patch, ...settings })
    this.#send()
  }

  /**
   * Holds the button until `file` is stored, as a painted mask is before its name can be set as `key`; `again` stores
   * it another time should it fail.
   */
  wait(key: string, file: Promise<unknown>, again: () => Promise<unknown>): void {
    // A new mask can cancel an outstanding object selection. Only the run waits for it, never the next setting.
    this.#files.set(file, key)
    this.#tell()
    void file
      .catch((error: unknown) => {
        this.#lost = { key, why: wordsOf(error), again }
        this.#tell()
      })
      .finally(() => {
        this.#files.delete(file)
        this.#tell()
      })
  }

  /** Sends what is left, and what failed once more, and waits for all of it; whether the page's document has everything set here. */
  readonly flush = async (): Promise<boolean> => {
    this.leave()
    const lost = this.#lost
    if (lost) {
      this.#lost = undefined
      this.wait(lost.key, lost.again(), lost.again)
    }
    let last
    do {
      last = this.#sending.last
      await Promise.allSettled([last, ...this.#files.keys()])
    } while (last !== this.#sending.last || this.#files.size)
    return !this.holds()
  }

  #send(): void {
    this.hold()
    const settings = this.#unsent
    if (settings === NONE) return
    this.#unsent = NONE
    const visit = this.#visit
    this.#sending.last = this.#sending.last.then(async () => {
      try {
        await this.#put(settings, visit)
        this.#refused = undefined
        const left = Object.entries(this.#patch).filter(([key, value]) => !(key in settings) || settings[key] !== value)
        this.#keep(left.length ? Object.fromEntries(left) : NONE)
      } catch (error) {
        this.#refused = wordsOf(error)
        this.#unsent = { ...settings, ...this.#unsent }
        this.#tell()
      }
    })
  }

  #keep(patch: Settings): void {
    this.#patch = patch
    this.#tell()
  }

  #tell(): void {
    for (const listener of this.#listeners) listener()
  }
}
