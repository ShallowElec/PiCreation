/** What a page shows of the built-in agent: its login providers, the turns running and the receipts of the last turns. */
import type { Actor } from '@picreation/core'
import type { Cost } from '@picreation/plugin-api'
import type { CreationProgress } from './creation'
import type { CutDeskHint } from './cutDesk'

/**
 * Who the built-in agent acting for the person with `account` is in the history, the ledger and the broadcasts: on a
 * single-user kernel, where no one has an account, one agent; on a server each person's own, so one person's agent is
 * never taken for another's.
 */
export const builtinAgent = (account: string | undefined): Actor => (account === undefined ? 'agent:builtin' : `agent:${account}`)

/** A way to log the built-in agent in, as the agent providers plugins declare it, and whether the person is. */
export interface AgentProvider {
  id: string
  name: string
  auth: ('api_key' | 'oauth')[]
  /** `plan`: paid by the person's subscription, so its requests cost nothing per call. */
  billing: 'metered' | 'plan'
  /** How the person is logged in, or null. */
  loggedIn: 'api_key' | 'oauth' | null
  /** The ids of the models the login can use; none while logged out. */
  models: string[]
  /** Those of them that cannot be shown a picture, when there are any. */
  blind?: string[]
  /** The model a turn takes when the preferences choose none; null when the provider lists none its rule matches. */
  latest: string | null
  /** What a login under way is doing, in words for the person; absent while none is. */
  login?: string
  /** The provider refused the login's key or token on a turn; set until the person logs in again. */
  refused?: boolean
}

/** The editing target as it was at `rev`. The page waits for that revision before selecting a newly made clip. */
export interface CutTarget {
  episodeId: string
  cutId: string
  frame: number
  clip?: string
  rev: number
  reason?: string
  workspace?: 'script' | 'board' | 'edit'
  shot?: string
}

/** A turn may visit the same place twice. Its last step survives on the receipt even if the page never saw it run. */
export type AgentStep = { index: number; label: string; reason?: string } & (CutTarget | { node: string; rev: number })

/** What the name of a 小派 turn begins with in the undo history. */
export const PIA = '小派：'
/** The name of a turn that nobody is told of. */
export const PRIVATE_TURN = `${PIA}私人对话`

/** A turn of the built-in agent under way. */
export interface AgentTurn {
  turn: string
  /** The page that asked for it. */
  client?: string
  /** What the turn is called in the undo history while it runs, `PIA` and the start of the prompt. */
  label: string
  /** Whether its model can be shown a picture, once that is known. */
  sees?: boolean
  /** What it does now, such as the title of the tool running. */
  status: string
  /** Work already under way may have been paid for. Only at the next boundary is it safe to take over. */
  pause?: 'requested' | 'paused'
  stopping?: true
  step?: AgentStep
  desk?: CutDeskHint
  /** The picture actually being generated for this turn, not the last card added to its queue. */
  activePicture?: string
  /** Start of the current instruction's wait, in epoch milliseconds. Absent once a tool takes over. */
  waitingSince?: number
  /** Consecutive checks since the last action or new instruction, including calls that found no match. */
  inspections?: number
  /** What the turn has spent so far, per currency: its model calls, its runs and its tools. */
  spent: Cost[]
  /** What its model calls have cost, against the cap they may reach (USD, the currency models are priced in). */
  model: { spent: Cost; cap: Cost }
  /** What the person agreed that it spends without asking again, which everything it spends in that currency counts against. */
  agreed?: Cost
}

/** One action of a turn, as the project's ledger has it. */
export interface ReceiptEntry {
  kind: 'llm' | 'tool' | 'run'
  title: string
  targets?: string[]
  cost: Cost[]
  /** The provider's price list applied to the usage, not what the provider charged. */
  estimated: boolean
  billing?: 'metered' | 'plan'
}

/**
 * The title of `propose_provider_install` in a receipt: a turn with it read a platform's docs, drafted and tried a
 * provider, which is what repairing one takes, so a page estimates a repair by such a turn's model calls.
 */
export const PROPOSE_PROVIDER_TITLE = '安装平台插件'

/** How a turn ended: `capped` is stopped because what it spent reached its cap. */
export type TurnOutcome = 'done' | 'waiting' | 'partial' | 'unverified' | 'aborted' | 'capped' | 'error'

/**
 * What refused a failed turn's model request, as `@picreation/agent` reads it: the login's key or token, the account's
 * money, too many requests, or no connection.
 */
export type TurnFailure = 'key' | 'quota' | 'busy' | 'unreachable'

/** How many nodes a turn put on the canvas and changed, and how many pictures the runs it started made. */
export interface ReceiptCounts {
  /** Added by its steps and still there. */
  created: number
  /** There before it, changed by its steps and still there. */
  changed: number
  /** The results its runs added, free ones included, which the ledger does not list. */
  generated: number
}

/** A turn that ended, with what it did and spent; runs it started keep adding to it after it ends. */
export interface Receipt {
  turn: string
  client?: string
  label: string
  /** When it ended, in ms since the epoch. */
  at: number
  outcome: TurnOutcome
  /** The specific saved film that needs attention, not whichever version is open now. */
  exportId?: string
  step?: AgentStep
  desk?: CutDeskHint
  /** What it said last, word for word. */
  reply: string
  /** A non-blocking notice for the person who asked, independent of any later review decision. */
  warning?: string
  /** A reviewed take, not a star on every version of the card. */
  recommendation?: { node: string; asset: string }
  /** What the kernel knows and its words may leave out, such as pictures it never looked at. Shown beside them. */
  notes?: string[]
  /** Why it stopped, in words for the person, when it did not end by itself. */
  message?: string
  /** What the model's provider said of a failed request, as it said it, for 明细. */
  detail?: string
  /** What refused a failed request, when its error tells: a page offers no 重试 for a refused login, which fails again. */
  failure?: TurnFailure
  entries: ReceiptEntry[]
  total: Cost[]
  counts: ReceiptCounts
  /** Includes timeline and deletion steps that node counts leave out. */
  wrote?: boolean
  /** All the turn's document edits were taken back. The receipt still records what it did. */
  undone?: true
}

/** A paused, private task. The original request and tool arguments never go on the agent event stream. */
export type AgentRecovery =
  | { unreadable: true; id: string; label: string; stopped: string }
  | {
      unreadable?: false
      id: string
      label: string
      instruction?: string
      at: number
      completed: string[]
      interrupted?: string
      changed: boolean
      review: boolean
      provider: string
      model: string
      blockedSpend: boolean
      target?: { episodeId: string; cutId: string }
      stopped?: string
    }

/** The turn that words began or joined; `unreviewed`, they asked for 先审后改 and joined one that began without it. */
export interface Begun {
  turn: string
  /** A private note was saved locally; no model turn started and nothing was sent to an active one. */
  remembered?: true
  unreviewed?: true
}

export interface AgentState {
  /** The open project's film, independent of whether the last conversation turn has ended. */
  creation?: CreationProgress
  providers: AgentProvider[]
  /** The person's explicit decisions, scoped to exact saved output evidence. */
  exportIntents?: string[]
  running: AgentTurn[]
  /** The last 20 turns of the open project, newest first. */
  receipts: Receipt[]
}
