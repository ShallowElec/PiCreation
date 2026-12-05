/**
 * The people a server knows, in `<root>/accounts.json`. An account is a person, not a device: each of their devices
 * signs in as it (see `devices.ts`). The owner runs the server and is made with it; members are invited by the owner.
 */
import { randomBytes } from 'node:crypto'
import type { ProjectEntry } from './projects'
import { listWriter, readList } from './store'

export type AccountRole = 'owner' | 'member'

export interface Account {
  /** 16 hex digits, also the name of the person's folder, `people/<id>/`. */
  id: string
  name: string
  role: AccountRole
  /** A disabled account's devices are refused; its folder stays. */
  disabled: boolean
  createdAt: number
  /**
   * Once deleted, which stays disabled: its folder's name under `archive/` (`Archive`), when, and the projects it owned,
   * as the index kept them, which restoring it lists again under the same ids.
   */
  archived?: { folder: string; at: number; projects: ProjectEntry[] }
}

export class Accounts {
  readonly #file: string
  readonly #accounts = new Map<string, Account>()
  readonly #save: () => Promise<void>

  constructor(file: string) {
    this.#file = file
    this.#save = listWriter(file, 'accounts', () => [...this.#accounts.values()])
  }

  async load(): Promise<void> {
    for (const account of await readList<Account>(this.#file, 'accounts')) this.#accounts.set(account.id, account)
  }

  get(id: string): Account | undefined {
    return this.#accounts.get(id)
  }

  /** Everyone, in the order they were made. */
  list(): Account[] {
    return [...this.#accounts.values()]
  }

  /** The server's owner; none before the server first started. */
  owner(): Account | undefined {
    return [...this.#accounts.values()].find((account) => account.role === 'owner')
  }

  /** Disables `account` or enables it again, and archives it, or with `archived` null takes it out of the archive. */
  async set(account: Account, change: Pick<Account, 'disabled'> & { archived?: Account['archived'] | null }): Promise<void> {
    account.disabled = change.disabled
    if (change.archived === null) delete account.archived
    else if (change.archived !== undefined) account.archived = change.archived
    await this.#save()
  }

  /** Forgets `account` for good. */
  async remove(account: Account): Promise<void> {
    this.#accounts.delete(account.id)
    await this.#save()
  }

  async add(name: string, role: AccountRole): Promise<Account> {
    const account: Account = { id: randomBytes(8).toString('hex'), name, role, disabled: false, createdAt: Date.now() }
    this.#accounts.set(account.id, account)
    await this.#save()
    return account
  }
}
