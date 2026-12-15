/**
 * A project kernel's line to the server's gateway that started it, over the IPC channel (`--person-store gateway`). The
 * gateway keeps what is a person's, as several kernels serve one person at once, and the index of projects, as each
 * project has a kernel and an address of its own: the kernel asks it (`ask`) and hears what it pushes (`on`).
 */
import type { KernelReport, ShellMessage } from './cli'
import type { ProjectRole } from './shared/gateway'
import { KernelError, type ErrorCode } from './shared/rpc'
import type { Person } from './workspace'

/** What a kernel asks the gateway, by op, and what each answers. An `account` is the person the kernel acts for. */
export interface GatewayAsks {
  /** The person's own state, as the gateway keeps it. */
  person: { ask: { account: string }; answer: Person }
  /** Sets the fields `patch` names on the person's latest state; answers the state after. */
  patch: { ask: { account: string; patch: Partial<Person> }; answer: Person }
  /** Makes a new project of the person's; answers its address. */
  create: { ask: { account: string }; answer: { navigate: string } }
  /** The project in folder `dir` of the person's, registered if it was not; answers its address. */
  open: { ask: { account: string; dir: string }; answer: { navigate: string } }
  /**
   * The folders of the projects the person may open, each `elsewhere` when it is not in their projects folder, so it
   * cannot be trashed, only forgotten, and with `owner`'s name when it is another's shared with them.
   */
  list: { ask: { account: string }; answer: { dir: string; elsewhere?: true; owner?: string; role?: ProjectRole }[] }
  /** Renames the project in `dir`, another kernel's or none's. */
  rename: { ask: { account: string; dir: string; name: string }; answer: null }
  /** The kernel's own project was renamed `name`. */
  renamed: { ask: { name: string }; answer: null }
  /** Moves the project in `dir` to the trash, closing its pages first. */
  trash: { ask: { account: string; dir: string }; answer: { batch: string } }
  /** Moves a trashed project back. */
  restore: { ask: { account: string; batch: string }; answer: null }
  /** Takes the person's project in `dir` off their list, leaving its folder as it is. */
  forget: { ask: { account: string; dir: string }; answer: null }
  /**
   * Deletes the person's own project in `dir`, its kernel stopped first, while it holds nothing, still has the name it
   * was made with and is shared with no one: one left behind empty as they opened the sample from it.
   */
  removeEmpty: { ask: { account: string; dir: string }; answer: null }
  /**
   * Keeps a site's offer `id` the kernel made for the person, so a download of it reaches it from any kernel of theirs:
   * the browser extension's calls go to the project they opened last, whose kernel may have stopped or be another by
   * then. The offer is the kernel's JSON, which the gateway keeps as it is.
   */
  keepOffer: { ask: { account: string; id: string; offer: string }; answer: null }
  /** The offer `id` kept for the person, as it was given; null once it is stale or was dropped for newer ones. */
  offer: { ask: { account: string; id: string }; answer: string | null }
}

export type GatewayOp = keyof GatewayAsks
export type GatewayAsk = { [O in GatewayOp]: { op: O } & GatewayAsks[O]['ask'] }[GatewayOp]
export type GatewayAnswer = GatewayAsks[GatewayOp]['answer']
/** Why the gateway or a kernel refused what it was asked; a type, not an interface, so it reads as JSON (`cli.test.ts`). */
export type Refused = { code: ErrorCode; message: string }

export class GatewayLink {
  readonly #send: (report: KernelReport) => void
  readonly #waiting = new Map<number, { resolve(value: GatewayAnswer | undefined): void; reject(error: Error): void }>()
  readonly #listeners = new Set<(message: ShellMessage) => void>()
  #next = 0

  /** `send` reports to the gateway; `listen` hears each message from it. */
  constructor(send: (report: KernelReport) => void, listen: (listener: (message: ShellMessage) => void) => void) {
    this.#send = send
    listen((message) => {
      if (message.type !== 'answer') {
        for (const listener of this.#listeners) listener(message)
        return
      }
      const asked = this.#waiting.get(message.id)
      this.#waiting.delete(message.id)
      if (message.error) asked?.reject(new KernelError(message.error.code, message.error.message))
      else asked?.resolve(message.value)
    })
  }

  ask<O extends GatewayOp>(op: O, ask: GatewayAsks[O]['ask']): Promise<GatewayAsks[O]['answer']> {
    const id = this.#next++
    return new Promise((resolve, reject) => {
      this.#waiting.set(id, { resolve: resolve as (value: GatewayAnswer | undefined) => void, reject })
      this.#send({ type: 'ask', id, ask: { op, ...ask } as GatewayAsk })
    })
  }

  /** Hears what the gateway pushes or asks the kernel; returns a function that stops. */
  on(listener: (message: ShellMessage) => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  /** Answers the gateway's question `id`, with why when the kernel refused it. */
  answer(id: number, error?: unknown): void {
    if (error === undefined) return this.#send({ type: 'answer', id })
    const refused: Refused =
      error instanceof KernelError
        ? { code: error.code, message: error.message }
        : { code: 'internal', message: error instanceof Error ? error.message : String(error) }
    this.#send({ type: 'answer', id, error: refused })
  }
}
