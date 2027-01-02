/** What agents and people did, as 活动 shows it: the kernel records it (`activity.ts`), the page groups and words it. */
import type { Actor, Effect } from '@picreation/core'
import type { Cost } from '@picreation/plugin-api'
import { z } from 'zod'
import { ASSET_ID } from './mediaId'
import type { AgentStopped } from './live'
import type { CreationBrief, CreationSnapshot } from './creation'

/**
 * `tool`, a call of an agent's; `edit`, a step of the undo history made otherwise, by a person or a plugin; `undo` and
 * `redo` of a step; `run`, what one picture's run made; `setting`, a change of a setting or a key; `end`, an agent's
 * turn or task that is over; `agent`, a person stopped an agent or let it go on.
 */
export const activityKinds = ['tool', 'edit', 'undo', 'redo', 'run', 'setting', 'end', 'agent'] as const
export type ActivityKind = (typeof activityKinds)[number]

/** `refused`, not allowed; `declined`, a person said no; `unanswered`, nobody said anything: of an `end`, its agent left without a word. */
export const activityOutcomes = ['done', 'failed', 'refused', 'declined', 'unanswered'] as const
export type ActivityOutcome = (typeof activityOutcomes)[number]

/** A value before or after: words, `length` characters long when only their head and tail are kept; a file of the project; or a setting's own. */
export type ActivityValue = { text: string; length?: number } | { asset: string } | { value: unknown }

export interface ActivityChange {
  /** The card, line's card or film record it is of; none for a setting. */
  node?: string
  /**
   * What changed: `card` for one that came (with only an `after`) or went (with only a `before`), `picture` for what it shows, `recipe.<field>`, `input.<role>`, a param
   * of its own; for a setting, its path, as `agent.effort`, `new.width` or `plugin.<plugin>.<key>`.
   */
  field: string
  /** For `input.<role>`, the line's id: a role may take several. */
  line?: string
  /** Its name, where only the kernel knows it, as a plugin's setting. */
  title?: string
  before?: ActivityValue
  after?: ActivityValue
  /** What came, a card or what it shows, is a picture, not a video, a sound or a card of another kind. */
  still?: true
  /** For a key or a token, of which nothing else is kept. */
  secret?: 'replaced' | 'removed'
}

const valueSchema = z.union([
  z.strictObject({ text: z.string(), length: z.int().optional() }),
  z.strictObject({ asset: z.string().regex(ASSET_ID) }),
  z.strictObject({ value: z.unknown() }),
])
/** `ActivityChange` as the kernel's files hold it. */
export const changeSchema = z.object({
  node: z.string().optional(),
  field: z.string(),
  line: z.string().optional(),
  title: z.string().optional(),
  before: valueSchema.optional(),
  after: valueSchema.optional(),
  still: z.literal(true).optional(),
  secret: z.enum(['replaced', 'removed']).optional(),
})

/** `changes` with `later` ones of the same task or entry: a field keeps the value it had first and gets the one it has now. */
export function joined(changes: readonly ActivityChange[], later: readonly ActivityChange[]): ActivityChange[] {
  const all = [...changes]
  for (const change of later) {
    const at = all.findIndex((c) => c.node === change.node && c.field === change.field && c.line === change.line)
    if (at < 0) all.push(change)
    else {
      const { after: _was, still: _still, ...first } = all[at]!
      all[at] = { ...first, ...(change.after === undefined ? {} : { after: change.after }), ...(change.still && { still: change.still }) }
    }
  }
  return all
}

/** The `reason` of a run that failed because someone called it off. */
export const CANCELLED = '已取消'

/** The `title` of a run of a card's edit steps alone. Its files stay when the choice is undone. */
export const EDIT_RUN = '运行编辑步骤'

const choiceResult = z.object({ asset: z.string().regex(ASSET_ID), at: z.int().optional() })
export const stepChoiceSchema = z.object({
  step: z.string().min(1),
  input: z.string().regex(ASSET_ID),
  before: choiceResult,
  after: choiceResult,
})
export type StepChoice = z.infer<typeof stepChoiceSchema>

export interface ActivityEntry {
  id: string
  /** When it began, in ms since the epoch, and how long it took. */
  at: number
  ms?: number
  kind: ActivityKind
  actor: Actor
  /** The agent's name, or the person's on a server, as it was then. */
  name?: string
  account?: string
  /** The agent's turn or task, for an `agent` entry that of the agent it is about, and what that is called. */
  turn?: string
  task?: string
  /** What was done, in words for the person. */
  title: string
  /** For a call: the tool's name, what it does to the project, and its arguments, for 「详情」. */
  tool?: string
  effect?: Effect
  args?: unknown
  targets?: { id: string; name: string; piece?: string }[]
  changes?: ActivityChange[]
  /** Kernel-only receipts for restoring delivered edit choices after reopening, never inferred from thumbnails. */
  stepChoices?: StepChoice[]
  /** How many more changes there were. */
  more?: number
  /** None while it goes on, and for good when the app ended before it did. */
  outcome?: ActivityOutcome
  /** Why it did not come to `done`, in a sentence, and what the system said. */
  reason?: string
  detail?: string
  /** For an `end`, what the agent said it did, in its own words: nothing here vouches for them. */
  said?: string
  /** A constraint checkpoint on the opening look and the outcome on the closing entry. Neither includes spend. */
  brief?: CreationBrief
  creation?: CreationSnapshot
  /** Evidence tying a finished export to the cut it rendered. */
  filmProof?: string
  /** A person said yes to it, and how long it waited for their answer in all, in ms. */
  agreed?: boolean
  waited?: number
  /** Nobody was asked about it, as what it spends is in what the agent may. */
  within?: 'allowance'
  /** What a call did is outside the project, as a plugin it installed, so no undo of the project takes it back. */
  outside?: boolean
  /** Material entries kept in the library, even where another item of the import failed. */
  materialsKept?: number
  /** For an undo, the cards that kept something, as someone changed it since. */
  kept?: string[]
  /** For an undo or redo, the entries whose step it was; for a run, the initiating call; for a batch line, its parent call. */
  of?: string[]
  /** For a stop of an agent, what became of its work. */
  stopped?: AgentStopped
  /** What it did was undone since, all of it. */
  undone?: boolean
}

/** An entry as a page gets it. `cost` is from the ledger, and only of what the person asking may see. */
export interface ActivityView extends Omit<ActivityEntry, 'outcome' | 'stepChoices'> {
  /** `running` while it goes on; `paused`, a run held since a restart; `unfinished` when the app ended before it did. */
  outcome: ActivityOutcome | 'running' | 'paused' | 'unfinished'
  /**
   * The steps of the undo history it was made in, while the project is not closed: `rev` is the revision a step had last
   * written at by then (`History.undoRev`), which a later entry of the same step may know better.
   */
  steps?: { id: number; rev: number }[]
  /** An agent's, as where it is at work (`AgentAtWork.colour`). */
  colour?: number
  cost?: Cost[]
}

/** Entries, the newest first. */
export interface ActivityPage {
  entries: ActivityView[]
  /** Whether there are older ones, which `before` the last of these gives. */
  more: boolean
  /** What each turn among the entries has spent, its model calls and runs included, by turn. */
  turns: Record<string, Cost[]>
  /** Some entries could not be written to the disk so far. */
  unsaved: boolean
}

/** One entry that is new or changed, or how the file stands. `own` is of the person's own settings, not of the project. */
export interface ActivityNews {
  own?: { account: string }
  entry?: ActivityView
  unsaved?: boolean
}

export const activityQuery = z.object({
  /** The entry whose older ones are wanted. */
  before: z.string().optional(),
  limit: z.int().min(1).max(500).default(200),
})
