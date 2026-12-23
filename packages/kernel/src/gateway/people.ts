/**
 * Each person's own state on a server (`Person`: preferences, defaults for new pictures, the projects opened last), in
 * `people/<account>/prefs.json`. The gateway is its only writer, as a person has several projects open at once, each in
 * a kernel of its own: a kernel asks it for a person's state and sends it patches, which it applies to the latest state
 * in turn, so two kernels' patches of one person never lose each other's fields.
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { writeAtomic } from '../project'
import { PERSON_FILES } from '../secrets'
import { patched, personSchema, type Person } from '../workspace'

export class People {
  readonly #root: string
  readonly #log: (line: string) => void
  readonly #people = new Map<string, Person>()
  readonly #loading = new Map<string, Promise<void>>()
  /** Each person's file being written, one write after another, so an older one never lands last. */
  readonly #saving = new Map<string, Promise<void>>()

  constructor(root: string, log: (line: string) => void) {
    this.#root = root
    this.#log = log
  }

  async get(account: string): Promise<Person> {
    await this.#load(account)
    return this.#people.get(account) ?? {}
  }

  /** Sets what `patch` names on the person's state as it is now (`patched`); answers the state after, once it is saved. */
  async patch(account: string, patch: Partial<Person>): Promise<Person> {
    await this.#load(account)
    // From here to the write's start nothing waits, so the next patch builds on this one.
    const person = personSchema.parse(patched(this.#people.get(account) ?? {}, patch))
    this.#people.set(account, person)
    const file = this.#file(account)
    const write = () => writeAtomic(file, JSON.stringify(person, null, 2), 0o600)
    // One that failed was reported to its caller and does not stop the next.
    const saved = (this.#saving.get(account) ?? Promise.resolve()).then(write, write)
    this.#saving.set(account, saved)
    await saved
    return person
  }

  /** Forgets what is kept of `account` in memory, as their folder moved, to be read again from where it is next time. */
  forget(account: string): void {
    this.#people.delete(account)
  }

  #file(account: string): string {
    return join(this.#root, 'people', account, PERSON_FILES.prefs)
  }

  #load(account: string): Promise<void> {
    if (this.#people.has(account)) return Promise.resolve()
    const loading = this.#loading.get(account) ?? this.#read(account).finally(() => this.#loading.delete(account))
    this.#loading.set(account, loading)
    return loading
  }

  /** A damaged file only costs the person some clicks, so it is reported and they start without it, as prefs.json is. */
  async #read(account: string): Promise<void> {
    const file = this.#file(account)
    const text = await readFile(file, 'utf8').catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    })
    let person: Person = {}
    if (text !== null) {
      try {
        person = personSchema.parse(JSON.parse(text))
      } catch (error) {
        this.#log(`ignoring ${file}, which is damaged: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    this.#people.set(account, person)
  }
}
