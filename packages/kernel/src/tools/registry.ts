/**
 * The one list of tools that agents act on the project with, the built-in agent and external agents over MCP alike.
 * A tool is a workflow step for a model (look at the canvas, make pictures, start runs), not a wrapper of one command,
 * and says what it does to the project by the same four effects as commands, which the dispatcher holds it to.
 */
import type { Change, Actor, Effect } from '@picreation/core'
import type { ComponentId, Cost } from '@picreation/plugin-api'
import { z } from 'zod'
import type { CutDraft } from '../cutDesk'
import type { Inspection } from '../taskResult'
import type { CutTarget } from '../shared/agent'
import type { AskRequest } from '../shared/ask'
import type { ExportIntentDecision } from '../shared/exportIntent'
import type { LearningItem, LearningState } from '../shared/learning'
import type { Pointed } from '../shared/pointed'
import type { Session } from '../session'
import type { KernelParts } from '../parts'
import type { ActionCall, ActionAnswer } from './general'
import type { Overwrites } from './fresh'
import type { Spend, Spender, SpendRequest } from '../spend'
import type { AgentMode } from '../shared/agentMode'
import type { BackendInfo } from '../shared/api'
import type { PictureReview } from '../agentChecks'
import type { TurnLimits } from '../computeTarget'
import type { CreationBrief, FilmGoal } from '../shared/creation'
import { KernelError, type CallContext } from '../shared/rpc'
import type { Act } from './acts'
import { ASKED_KEYWORD, type Words } from './asked'
import { HANDLE_KEYWORD, type Handles, unreachedHandle } from './handles'

export type Audience = 'builtin' | 'mcp'

/** One comparison must fit in a single model response, without silently dropping previews. */
export const MAX_IMAGES = 8

export type JsonSchema = z.core.JSONSchema.JSONSchema

const EFFECTS: readonly Effect[] = ['read', 'edit', 'run', 'destructive']

/** Who calls a tool, as its caller knows it. */
export interface CallerContext extends TurnLimits {
  actor: Actor
  /** Bound by the kernel, never by tool arguments. Shared across copies even before the first restriction. */
  limits?: Readonly<TurnLimits>
  /** The built-in model's comparison, never supplied by tool arguments. */
  comparison?: Pick<PictureReview, 'candidates' | 'pendingVariant' | 'recommend' | 'requirePreviews' | 'vision'>
  /** Private to the person who started the built-in turn, never supplied by a tool argument. */
  learning?: { state: LearningState; save(item: LearningItem, id?: string): Promise<LearningState> }
  filmGoal?: FilmGoal
  /** What the question the built-in agent works on points at: all it is told of where the person is. */
  pointed?: Pointed
  checkpoint?: CreationBrief
  reserveDownload?(bytes: number): void
  /** Hears that what `title` names was turned down for `targets` for a limit of the person's (`LimitRefusal`), and why. */
  limited?(title: string, targets: readonly string[], why: string): void
  /** The action of that title was done for `targets`. */
  did?(title: string, targets: readonly string[]): void
  /** What the built-in agent last said in this turn, where its question may say it again. */
  said?(): string | undefined
  /** The agent's name, as its person gave it, for 活动; none for the built-in one. */
  name?: string
  /** The page the caller acts for, which questions go to; any page when left out. */
  client?: string
  /** The agent turn or MCP task the call belongs to; its writes undo as one step. */
  turn?: string
  /** That turn is none its agent named: what it calls in no task, until it pauses. */
  loose?: true
  /**
   * The person (`accountOf`) the caller acts for: what it spends weighs on their budget and is put down to them. The
   * owner's when left out, except on a server, whose spend gate refuses a spend that names nobody.
   */
  account?: string
  /** Their name, as a server's gateway gave it. */
  accountName?: string
  /**
   * What the turn is called in the undo history, such as `小派：把这组图换成夜景`. Left out for a task `start_task`
   * started, the dispatcher gives the call the task's label.
   */
  turnLabel?: string
  signal: AbortSignal
  /** The initiating page's authority, never supplied by a tool argument. */
  callContext?: CallContext
  cutEdit?(draft: CutDraft): Promise<number>
  cardProgress?(text: string, node: string, reason: string): void
  /** The provider and resolved model, with visual sharing only for an image-capable recipient. */
  textRecipient?: string
  recipient?: string
  inspection?(evidence: Inspection): void
  exportIntents?: ReadonlySet<string>
  exportDecision?(input: ExportIntentDecision): Promise<void>
  /** Checkpoint only authorized calls, and only approved submissions at the spend gate. */
  beforeTool?(def: ToolDef, args: unknown): Promise<void> | void
  beforeSubmit?(): Promise<void>
  committed?(): void
  progress(text: string, target?: CutTarget): void
}

/** What a tool runs with, once the dispatcher has let the call through. */
export interface ToolContext extends CallerContext, Pick<CallContext, 'principal' | 'remote'> {
  /** An editor's current turn may be read-only. This is for guidance, not authorization. */
  readonly canSuggestEdits?: boolean
  /** A loopback connection to the owner's desktop, not a request forwarded by a server. */
  local?: boolean
  keptSource?: KernelParts['keptSource']
  pluginEffect?(id: string): Effect
  billed?(backend: string): string | undefined
  offering?(): BackendInfo
  deferred?(waits?: ToolResult): ToolResult | undefined
  /** A refused edit is a read only if its explanation reaches the caller. */
  conflict?(refusal: Overwrites): void
  /** Only the catalogue tool can have a line dispatched, with a fresh decision and record of its own. */
  action?(call: ActionCall): Promise<ActionAnswer>
  /** The project that was open when the call began. */
  session: Session
  /** How far the agent goes by itself by now, for a tool that asks the person itself. */
  readonly mode: AgentMode
  /** Whether the call may still change what it does: not once the person set a mode that asks about it, with no yes to it. */
  stands(): boolean
  /** The caller's handles in that project. */
  handles: Handles
  /** A single-use bus grant for a destructive command that the dispatcher let through. */
  grant(command: string): string
  /**
   * Starts runs, or does a spend outside them, through the budget gate as the caller, in its turn, weighed against its
   * allowance; only a `run` call may. Refuses with the reason when the person says no. A question about it ends when
   * the call is cancelled, or when the request's own `signal` aborts.
   */
  spend(request: (Omit<SpendRequest, keyof Spender> | Spend) & Pick<Spender, 'signal'>): Promise<{ grant?: string }>
  /** The shared component `id` when this machine lacks it, so that what needs it installs it first; null when it is there. */
  missing(id: ComponentId): Promise<{ name: string; bytes?: number } | null>
  /** Puts to the person, as one question, the calls the agent means to make; see `propose_plan`. */
  plan(summary: string, lines: readonly PlanLine[]): Promise<ToolResult>
  /**
   * Has the person asked again before the agent spends or changes a setting in 自动, whatever they said before, as what
   * this call answers holds words of `source`, which is neither them nor the app: they may be what it does it for.
   */
  outside(source: string): Promise<void>
  /** Starts a task of the caller's named `title` in the open project and gives its handle; see `start_task`. */
  startTask(title: string): string
  /** Ends the caller's task, of which it says `summary`; see `finish_task`. */
  finishTask(summary: string): void
}

/** A call an agent means to make, with its arguments as the model gave them and why, in its own words. */
export interface PlanLine {
  tool: string
  args: Record<string, unknown>
  why?: string | undefined
  /** What it expects a run to cost that cannot be priced yet. */
  estimate?: Cost | undefined
}

interface ToolImage {
  /** The project picture it is a smaller copy of, where the full file is read; none for one drawn for the call. */
  asset?: string
  mime: 'image/webp' | 'image/jpeg'
  /** Base64. */
  data: string
}

export interface ToolResult {
  text: string
  /** Catalogue facts for the running turn, not part of the answer sent to the model. */
  inspection?: {
    matches?: number
    action?: string | undefined
    location?: string | undefined
    model?: string | undefined
    ready?: boolean
  }
  computeReport?: { ready: boolean; reason?: string; next?: string }
  createdEpisode?: { episode: string; cut: string }
  createdCut?: { episode: string; source: string; cut: string }
  /** A separate block so a structured reply is still one complete JSON value. */
  news?: string
  images?: ToolImage[]
  /** Files of the project to fetch separately, such as a finished film. */
  links?: { asset: string; name: string; mime: string }[]
  isError?: boolean
  /** What the call spent outside any run, such as a trial request to a provider, for the ledger; never shown to the model. */
  spent?: { cost: Cost[]; estimated: boolean }
}

/** A specific disclosure or editorial decision, in addition to the caller's mode and spend permissions. */
export type Confirm = Pick<AskRequest, 'title' | 'details' | 'accept' | 'decline' | 'danger' | 'scope' | 'approver'>

interface ToolBase<A> {
  /** snake_case and stable: models and prompt caches know a tool by it. */
  name: string
  /** What the person reads in questions and receipts, in Chinese. */
  title: string
  /** What the model reads, in English. */
  description: string
  /** Only for a tool whose scope differs on the initiating page and over MCP. */
  builtinDescription?: string
  effect: Effect
  input: z.ZodType<A>
  /** Who is offered the tool; both when left out. */
  audience?: Audience[]
  /**
   * The tool reaches the owner's machine or app, such as the model library, the disk or a site's saved token, as the
   * calls that need `admin` do: only a caller whose scope says `admin` may call it, and only a page that holds
   * `admin` is asked about it.
   */
  admin?: boolean
  /** The most images a result of it may hold; 8 when left out. */
  maxImages?: number
  /** The node ids the call acts on, which its question and its entry in 活动 name. */
  targets?(args: A, ctx: ToolContext): string[]
  confirm?(args: A, ctx: ToolContext): Confirm | undefined
  /** The item inside the first film record that its page should mark while the call is under way. */
  piece?(args: A, ctx: ToolContext): string | undefined
  /**
   * What this call does, each action with what the kernel knows of it here and now, by which the agent's mode has it done
   * or asked about first. Left out, it does all the tool is for (`does`), whatever its arguments.
   */
  acts?(args: A, ctx: ToolContext): Act[] | Promise<Act[]>
  /**
   * What the call would change now, and the arguments that says nothing of (`rest`), for a question to show as 活动 shows
   * what was done. A `KernelError` says that it cannot be told: the call itself says why.
   */
  would?(args: A, ctx: ToolContext): Promise<{ changes: Change[]; rest: unknown }> | { changes: Change[]; rest: unknown }
  /** What this call is about, where its cards do not say it: another about the same is asked beside a no to this. */
  about?(args: A): string
  /** The names of what its arguments name by an id, such as a model, for the question about the call. */
  words?(ctx: ToolContext): Words
  run(args: A, ctx: ToolContext): Promise<ToolResult>
}

/** A tool by who brings it. */
export type ToolDef<A = unknown> = ToolBase<A> &
  (
    | {
        source: 'builtin'
        /**
         * The actions a person has (`shared/catalogue.ts`) that this tool carries out, by their ids; none for one that
         * does what no action is, such as starting a task. `reach.test.ts` checks those only a person may do.
         */
        does: readonly string[]
      }
    | { source: `plugin:${string}`; does?: undefined }
  )

const NAME = /^[a-z][a-z0-9_]{0,63}$/

interface Entry {
  def: ToolDef
  /** The input schema as a model is shown it. */
  shown: JsonSchema
  /** The input as zod reads it, objects not closed, with the handle fields still marked, for resolving them. */
  marked: JsonSchema
}

/**
 * The input of a tool as JSON Schema, in its input form (a field with a default may be left out), as a model is shown it.
 * Every object is closed, which strict tool use asks for and which tells the model at once that a field it made up is not
 * there.
 */
export function shownSchema(input: z.ZodType): JsonSchema {
  return z.toJSONSchema(input, {
    io: 'input',
    override: ({ jsonSchema: schema }) => {
      if (schema.type === 'object' && schema.additionalProperties === undefined) schema.additionalProperties = false
      delete schema[HANDLE_KEYWORD]
      delete schema[ASKED_KEYWORD]
    },
  })
}

/** Built-in tools by name, then each plugin's by plugin and name; a plain comparison, which no locale changes. */
function order(a: ToolDef, b: ToolDef): number {
  const by = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0)
  if (a.source !== b.source) return a.source === 'builtin' ? -1 : b.source === 'builtin' ? 1 : by(a.source, b.source)
  return by(a.name, b.name)
}

export class ToolRegistry {
  readonly #tools = new Map<string, Entry>()

  /**
   * Adds `def`; refused when its name is taken or malformed, its effect is not one of the four, its input is no object,
   * or its input marks a handle where the dispatcher does not resolve one.
   */
  register<A>(def: ToolDef<A>): void {
    if (!NAME.test(def.name)) throw new KernelError('invalid', `tool name ${def.name} is not snake_case of at most 64 characters`)
    if (this.#tools.has(def.name)) throw new KernelError('conflict', `a tool named ${def.name} is registered already`)
    // A plugin's tool is declared in JSON, which no type holds to the four effects; an unknown one could not be tiered.
    if (!EFFECTS.includes(def.effect))
      throw new KernelError('invalid', `tool ${def.name} declares the unknown effect ${String(def.effect)}`)
    const shown = shownSchema(def.input)
    if (shown.type !== 'object') throw new KernelError('invalid', `tool ${def.name} must take an object`)
    const marked = z.toJSONSchema(def.input, { io: 'input' })
    const unreached = unreachedHandle(marked)
    if (unreached !== undefined)
      throw new KernelError('invalid', `tool ${def.name} takes a handle at ${unreached}, where handles are not resolved`)
    this.#tools.set(def.name, { def, shown, marked })
  }

  unregister(name: string): void {
    this.#tools.delete(name)
  }

  get(name: string): ToolDef | undefined {
    return this.#tools.get(name)?.def
  }

  /** The tools offered to `audience`, in the same order every time, so a prompt cache that holds them stays valid. */
  list(audience: Audience): ToolDef[] {
    return [...this.#tools.values()]
      .map((e) => e.def)
      .filter((def) => (def.audience ?? ['builtin', 'mcp']).includes(audience))
      .sort(order)
  }

  /** `def`'s input schema as a model is shown it. */
  schema(def: ToolDef): JsonSchema {
    return this.#entry(def).shown
  }

  /** `def`'s input schema with its handle fields marked. */
  marked(def: ToolDef): JsonSchema {
    return this.#entry(def).marked
  }

  #entry(def: ToolDef): Entry {
    const entry = this.#tools.get(def.name)
    if (entry?.def !== def) throw new KernelError('not-found', `tool ${def.name} is not registered`)
    return entry
  }
}
