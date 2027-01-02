/**
 * Each person's own state on a server (`Person`: preferences, defaults for new pictures, the projects opened last), in
 * `people/<account>/prefs.json`. The gateway is its only writer, as a person has several projects open at once, each in
 * a kernel of its own: a kernel asks it for a person's state and sends it patches, which it applies to the latest state
 * in turn, so two kernels' patches of one person never lose each other's fields.
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { accessLearning, type LearningRequest } from '../learningStore'
import { holderOf } from '../personal'
import { writeAtomic } from '../project'
import { PERSON_FILES } from '../secrets'
import { patched, personSchema, type Person, type PersonPatch } from '../workspace'
import type { Account } from './accounts'
import type { Device } from './devices'
import type { ProjectEntry } from './projects'

export class People {
  readonly #root: string
  readonly #log: (line: string) => void
  readonly #people = new Map<string, Person>()
  readonly #loading = new Map<string, Promise<void>>()
  /** The end of each person's last patch, which the next waits for, so that it builds on what that one saved. */
  readonly #patching = new Map<string, Promise<void>>()
  /** A kernel can exit without ending its turns. Keep only the ids it is using, never the text. */
  readonly #active = new Map<AbortSignal, Map<string, { account: string; ids: string[] }>>()

  constructor(root: string, log: (line: string) => void) {
    this.#root = root
    this.#log = log
  }

  async get(account: string): Promise<Person> {
    await this.#load(account)
    return this.#people.get(account) ?? {}
  }

  /**
   * Sets what `patch` names on the person's latest state (`patched`); answers the state after, once it is saved. One
   * that cannot be saved changes nothing: what is known here is what the file holds.
   */
  patch(account: string, patch: PersonPatch | ((person: Person) => PersonPatch | undefined)): Promise<Person> {
    const apply = async () => {
      const current = await this.get(account)
      const change = typeof patch === 'function' ? patch(current) : patch
      if (!change) return current
      const person = personSchema.parse(patched(current, change))
      await writeAtomic(this.#file(account), JSON.stringify(person, null, 2), 0o600)
      this.#people.set(account, person)
      return person
    }
    const done = (this.#patching.get(account) ?? Promise.resolve()).then(apply)
    // One that failed was reported to its caller and does not stop the next.
    const ended = done.then(
      () => undefined,
      () => undefined,
    )
    this.#patching.set(account, ended)
    return done
  }

  /** The project file stays device-private; only personal notes and decisions follow the account. */
  learning(project: ProjectEntry, account: Account, device: Device, request: LearningRequest, check: () => void, connection: AbortSignal) {
    const holder = holderOf({
      kind: 'person',
      account: account.id,
      id: account.id,
      name: account.name,
      device,
      scopes: [],
      createdAt: account.createdAt,
      expiresAt: null,
    })
    return accessLearning(
      {
        dataDir: join(this.#root, 'kernels', project.id),
        projectDir: join(this.#root, project.folder),
        personDir: join(this.#root, 'people', account.id, PERSON_FILES.vault),
        account: account.id,
        holder,
      },
      request,
      check,
      {
        start: (turn, ids) => {
          let active = this.#active.get(connection)
          if (!active) {
            active = new Map()
            this.#active.set(connection, active)
            connection.addEventListener('abort', () => this.#active.delete(connection), { once: true })
          }
          active.set(JSON.stringify([account.id, device.id, turn]), { account: account.id, ids })
        },
        inUse: (id) => {
          for (const active of this.#active.values())
            for (const usage of active.values()) if (usage.account === account.id && usage.ids.includes(id)) return true
          return false
        },
      },
    )
  }

  endLearning(connection: AbortSignal, account: string, device: string, turn: string): void {
    this.#active.get(connection)?.delete(JSON.stringify([account, device, turn]))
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
