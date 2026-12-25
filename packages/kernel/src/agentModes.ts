/**
 * The modes agents go by in one project alone, by who each is (`agentKey`), in a file of the kernel's data folder. Not
 * in the project: one that came from someone else would bring along what its agents may do on this computer.
 */
import { readFile } from 'node:fs/promises'
import type { Actor } from '@picreation/core'
import { z } from 'zod'
import { OWNER } from './auth'
import { writeAtomic } from './project'
import { inPlaceOf, modeSetSchema, type ModeSet } from './shared/agentMode'

/** Whom a mode or a question is of: an external agent by its token, the built-in one by the person it works for. */
export const agentKey = ({ actor, account = OWNER }: { actor: Actor; account?: string | undefined }): string =>
  actor.startsWith('agent:') ? `agent:${account}` : actor

const fileSchema = z.object({ modes: z.record(z.string(), modeSetSchema) })

/** Where what a person said of an agent as a whole is kept: beside its token, by this kernel or by a server's gateway. */
export interface AgentStandings {
  /**
   * Has agent `id` of the person `account` go by `mode`, kept with its token with `keep`; answers its name and the mode
   * it has by then, or may have in a project, and refuses one it may not. With null it only answers.
   */
  setMode(account: string, id: string, mode: ModeSet | null, keep: boolean): Promise<{ name: string; mode: ModeSet | null }>
  /** Has agent `id` stay stopped, since `at`, until it is let go on with null. */
  setStopped(account: string, id: string, at: number | null): Promise<void>
}

export class AgentModes {
  readonly #file: string
  #modes: Record<string, ModeSet>
  /** What those go by that no mode is known of, where what was kept of them is lost: one may have been held to it. */
  readonly #unknown: ModeSet | undefined
  #saving = Promise.resolve()

  private constructor(file: string, modes: Record<string, ModeSet>, unknown?: ModeSet) {
    this.#file = file
    this.#unknown = unknown
    this.#modes = modes
  }

  /** Opens those kept in `file`; `warn` hears of one that cannot be read, whose agents all go by 全部审核 then. */
  static async open(file: string, warn: (message: string) => void): Promise<AgentModes> {
    const text = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    if (text === undefined) return new AgentModes(file, {})
    try {
      return new AgentModes(file, fileSchema.parse(JSON.parse(text)).modes)
    } catch (error) {
      warn(`the modes agents had in this project are damaged, ${file}: ${error instanceof Error ? error.message : String(error)}`)
      return new AgentModes(file, {}, { is: 'review' })
    }
  }

  of(agent: string): ModeSet | undefined {
    return Object.hasOwn(this.#modes, agent) ? this.#modes[agent] : this.#unknown
  }

  /** Has `agent` go by `mode` here, or by its own with null; it holds only once it is saved. */
  set(agent: string, mode: ModeSet | null): Promise<void> {
    const save = async () => {
      const { [agent]: _was, ...others } = this.#modes
      const modes = mode ? { ...others, [agent]: inPlaceOf(mode, this.of(agent)) } : others
      await writeAtomic(this.#file, JSON.stringify({ modes }, null, 2), 0o600)
      this.#modes = modes
    }
    const done = this.#saving.then(save)
    // One that failed was reported to its caller and does not stop the next.
    this.#saving = done.catch(() => undefined)
    return done
  }
}
