import type { z } from 'zod'
import type { Action } from './action'
import type { ProjectDocument } from './document'
import type { Transaction } from './transaction'

/** What a command does to the project, which decides what an actor may run without asking. */
export type Effect = 'read' | 'edit' | 'run' | 'destructive'

/**
 * Who sent a command. `user` is the person who started the app; `user:<id>` is anyone else working on the project at a
 * page, by the id of the token they hold. `system` is the app's own bookkeeping and is never an undo step;
 * `plugin:<id>` is a plugin's host code, such as a command of its own the user ran.
 */
export type Actor = 'user' | `user:${string}` | `agent:${string}` | `external:${string}` | `plugin:${string}` | 'system'

/** Who sends a command, and the person it is for when the host keeps writes by person. */
export interface Sender {
  actor: Actor
  account?: string
  /**
   * The id of what this one invocation makes, the same each time it is sent (`Invocation.id`, `BusOptions.idFor`): sent
   * again to a bus made since, which remembers no answer, the command finds its record there and adds none.
   */
  named?(): string | undefined
}

export interface CommandDef<A = unknown, R = unknown> {
  /** `area.verb`, e.g. `node.create`. */
  id: string
  /** The name the user reads in menus and the undo history, in the UI language. */
  title: string
  /**
   * The name of one invocation in the undo history, when `title` is too general to say what it changed: read from the
   * document as it is before the command runs. `title` names it when absent.
   */
  label?(args: A, document: ProjectDocument): string
  effect: Effect
  /**
   * Where a person finds it and what it risks (`Action`): its name is `title`, and it is taken back as one step. Or why a
   * person never does it.
   */
  about: Pick<Action, 'at' | 'shows' | 'risks' | 'note'> | { plumbing: string }
  args: z.ZodType<A>
  run(tx: Transaction, args: A, sender: Sender): R
}

/** Keeps a command's argument type tied to its schema. */
export function defineCommand<A, R>(def: CommandDef<A, R>): CommandDef<A, R> {
  return def
}
