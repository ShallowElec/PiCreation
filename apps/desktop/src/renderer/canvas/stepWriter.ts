import type { Step } from '@picreation/kernel/shared/steps'
import { randomId } from '../bridge'

type Settings = Step['settings']

/** Sends settings of one step; true once the page's own copy of the document has them. */
type Put = (settings: Settings, visit: string | undefined) => Promise<boolean>

/** How long, in ms, after the last key what was typed is sent. */
const TYPED_AFTER_MS = 300

const NONE: Settings = {}

/** What the writers of one page have sent or wait for, one after another, whichever step it was for. */
export interface Sending {
  last: Promise<unknown>
}

/**
 * Sends what is set of one step on a picture's page. Words go a moment after the last key, all of one visit of their
 * field as one undo step; anything else goes at once. What the page's document lacks yet is kept here (`patch`): the
 * panel shows it, and the button waits until none is left (`flush`), so a run takes the words typed right before it.
 */
export class StepWriter {
  /** Set here and not in the page's document yet. */
  #patch = NONE
  /** Of that, what is not on its way: typed a moment ago, or sent in vain. */
  #unsent = NONE
  #visit: string | undefined
  #timer: ReturnType<typeof setTimeout> | undefined
  readonly #files = new Set<Promise<unknown>>()
  readonly #listeners = new Set<() => void>()
  readonly #sending: Sending
  readonly #put: Put

  constructor(sending: Sending, put: Put) {
    this.#sending = sending
    this.#put = put
  }

  /** The same object until it changes. */
  readonly patch = (): Settings => this.#patch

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
    this.#unsent = { ...this.#unsent, ...settings }
    this.#keep({ ...this.#patch, ...settings })
    this.#send()
  }

  /** Holds the button until `file` is stored, as a painted mask is before its name can be set. */
  wait(file: Promise<unknown>): void {
    // A new mask can cancel an outstanding object selection. Only the run waits for it, never the next setting.
    this.#files.add(file)
    const remove = () => this.#files.delete(file)
    void file.then(remove, remove)
  }

  /** Sends what is left and waits for all of it; whether the page's document has everything set here. */
  async flush(): Promise<boolean> {
    this.leave()
    let last
    do {
      last = this.#sending.last
      await Promise.all([last, ...this.#files])
    } while (last !== this.#sending.last || this.#files.size)
    return this.#patch === NONE
  }

  #send(): void {
    this.hold()
    const settings = this.#unsent
    if (settings === NONE) return
    this.#unsent = NONE
    const visit = this.#visit
    this.#sending.last = this.#sending.last.then(async () => {
      if (await this.#put(settings, visit)) {
        const left = Object.entries(this.#patch).filter(([key, value]) => !(key in settings) || settings[key] !== value)
        this.#keep(left.length ? Object.fromEntries(left) : NONE)
      } else this.#unsent = { ...settings, ...this.#unsent }
    })
  }

  #keep(patch: Settings): void {
    this.#patch = patch
    for (const listener of this.#listeners) listener()
  }
}
