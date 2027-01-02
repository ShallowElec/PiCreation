/**
 * A project kernel's line to the server's gateway that started it, over the IPC channel (`--person-store gateway`). The
 * gateway keeps what is a person's, as several kernels serve one person at once, and the index of projects, as each
 * project has a kernel and an address of its own: the kernel asks it (`ask`) and hears what it pushes (`on`).
 */
import type { Json } from '@picreation/plugin-api'
import type { KernelReport, ShellMessage } from './cli'
import type { LearningRequest } from './learningStore'
import type { LearningState } from './shared/learning'
import type { GatewayCall, ProjectRole } from './shared/gateway'
import type { ModeSet } from './shared/agentMode'
import { KernelError, type ErrorCode } from './shared/rpc'
import { told } from './told'
import type { Person, PersonPatch } from './workspace'

/** The accounts that may open a project: its owner's, and those of the members it is shared with; a type, as `Refused`. */
export type ProjectPeople = { owner: string; members: string[] }

/** What a kernel asks the gateway, by op, and what each answers. An `account` is the person the kernel acts for. */
export interface GatewayAsks {
  /** One authorized agent action. Only the gateway can turn this ticket into the current caller and their scopes. */
  agentAction: { ask: { ticket: string; device?: string; name: GatewayCall; args: Json[] }; answer: Json }
  /** The person's own state, as the gateway keeps it. */
  person: { ask: { account: string }; answer: Person }
  /** Sets the fields `patch` names on the person's latest state; answers the state after. */
  patch: { ask: { account: string; patch: PersonPatch }; answer: Person }
  /** The gateway supplies the project and both private folders, never a path named by a page. */
  learning: { ask: { account: string; device: string; operation: string; request: LearningRequest }; answer: LearningState | null }
  cancelLearning: { ask: { account: string; device: string; operation: string }; answer: null }
  endLearning: { ask: { account: string; device: string; turn: string }; answer: null }
  /** `AgentStandings`, of the person's agent tokens, which the gateway keeps. */
  agentMode: {
    ask: { account: string; agent: string; mode: ModeSet | null; keep: boolean }
    answer: { name: string; mode: ModeSet | null }
  }
  agentStopped: { ask: { account: string; agent: string; at: number | null }; answer: null }
  /** Tells the person's devices other than `device` that their agent `name` was set to 全部放行 on it. */
  agentLetLoose: { ask: { account: string; device: { id: string; name: string }; name: string }; answer: null }
  /** Makes a new project of the person's; answers its address. */
  create: { ask: { account: string }; answer: { navigate: string } }
  /**
   * The project in folder `dir` of the person's, registered if it was not; answers its address. `missing` is the folder
   * of the one the person says went there, whose entry leads there from then on (`Lifecycle`).
   */
  open: { ask: { account: string; dir: string; missing?: string }; answer: { navigate: string } }
  /**
   * The folders and names of the projects the person may open, each `elsewhere` when it is not in their projects folder,
   * so it cannot be trashed, only forgotten, with `owner`'s name when it is another's shared with them, and `shared`
   * when it is theirs and they shared it.
   */
  list: {
    ask: { account: string }
    answer: { dir: string; name: string; elsewhere?: true; owner?: string; role?: ProjectRole; shared?: true }[]
  }
  /** Renames the project in `dir`, another kernel's or none's. */
  rename: { ask: { account: string; dir: string; name: string }; answer: null }
  /** The kernel's own project is called `name`, as it opened or was renamed. */
  renamed: { ask: { name: string }; answer: null }
  /** Who may open the kernel's own project. */
  people: { ask: Record<never, never>; answer: ProjectPeople }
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
  /**
   * Makes the server's worker's call `name` as its admin, for the owner's request `request` the kernel is answering, by
   * the id the gateway gave it (`REQUEST_HEADER`); answers what the worker did (`gateway/workerAdmin.ts`).
   */
  worker: { ask: { request: string; name: string; args: Json[] }; answer: Json }
  /** Sends `file`, in the kernel's data folder, into the worker's store as `sha256`, for the owner's request `request`. */
  workerPut: { ask: { request: string; file: string; sha256: string; size: number }; answer: null }
  /** Has the gateway tell the kernel the worker's channels (`worker-event`) while `request`, an owner's event stream, is open. */
  workerFollow: { ask: { request: string }; answer: null }
  /** Waits for the server's turn to export a film, which ends with the film job the kernel reports (`gateway/filmTurns.ts`). */
  filmTurn: { ask: Record<never, never>; answer: null }
}

export type GatewayOp = keyof GatewayAsks
export type GatewayAsk = { [O in GatewayOp]: { op: O } & GatewayAsks[O]['ask'] }[GatewayOp]
export type GatewayAnswer = GatewayAsks[GatewayOp]['answer']
/** What a kernel asks of the server's worker through the gateway, which holds the admin's power over it alone. */
export type WorkerAsk = Extract<GatewayAsk, { op: 'worker' | 'workerPut' | 'workerFollow' }>
export const isWorkerAsk = (ask: GatewayAsk): ask is WorkerAsk => ask.op === 'worker' || ask.op === 'workerPut' || ask.op === 'workerFollow'
/** What a kernel asks for a turn, which the part of the gateway that runs the kernels answers (`gateway/kernels.ts`). */
export type TurnAsk = Extract<GatewayAsk, { op: 'filmTurn' }>
/** Why the gateway or a kernel refused what it was asked; a type, not an interface, so it reads as JSON (`cli.test.ts`). */
export type Refused = { code: ErrorCode; message: string; detail?: string | undefined }

/** What a kernel's administering of the server's worker needs of its line to the gateway (`ServerAdmin`). */
export type WorkerLink = Pick<GatewayLink, 'ask' | 'on'>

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
      if (message.error) asked?.reject(new KernelError(message.error.code, message.error.message, { detail: message.error.detail }))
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
    const { code, message, detail } = told(error)
    this.#send({ type: 'answer', id, error: { code, message, detail } })
  }
}
