/**
 * How a thing a person can do is described where it is defined: a document command, a call to the kernel, a command of
 * the app or an ability of the shell. The catalogue of actions is generated from these (the kernel's
 * `shared/catalogue.ts`), so what an agent may do, and what it asks about first, never lives in a list of its own.
 */

/**
 * What can go wrong for the person: `money` spends it; `purge` deletes what nothing brings back, so a delete that undo or
 * a trash brings back is not one; `overwrite` replaces what nothing brings back; `code` installs or runs code; `expose`
 * lets others in, by a link or the network; `send` sends the person's things to someone else's machine; `rights` touches
 * keys, tokens, members, budgets and allowances; `interrupt` stops, restarts or leaves work under way.
 */
export type Risk = 'money' | 'purge' | 'overwrite' | 'code' | 'expose' | 'send' | 'rights' | 'interrupt'

/** Where in the interface an action is, which groups it in the catalogue. */
export type Place =
  | 'canvas'
  | 'film'
  | 'queue'
  | 'export'
  | 'agent'
  | 'projects'
  | 'materials'
  | 'models'
  | 'engines'
  | 'plugins'
  | 'activity'
  | 'settings'
  | 'members'
  | 'servers'
  | 'collaboration'

/**
 * How an action is taken back: `look`, it changes nothing; `step`, by the undo history; `again`, by the same action with
 * what was there before; `by`, by the action of that id; `none`, not at all.
 */
export type Undo = 'look' | 'step' | 'again' | 'none' | { readonly by: string }

export interface Action {
  /** Its name in the interface's language, the one its button has. */
  readonly title: string
  readonly at: Place
  /** Where its result shows, when that is not `at`. */
  readonly shows?: Place
  /** Empty for none; `fields` when it depends on the arguments, each of which then says its own. */
  readonly risks: readonly Risk[] | 'fields'
  readonly undo: Undo
  /** What its name does not say and someone about to do it must know. */
  readonly note?: string
}

/**
 * An action, `of` another way to do the action of that id, or `plumbing`, why it is not one a person takes; `of` beside
 * it names the action it is a part of.
 */
export type Said = Action | { readonly of: string } | { readonly plumbing: string; readonly of?: string }
