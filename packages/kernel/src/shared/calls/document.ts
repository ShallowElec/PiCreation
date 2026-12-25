/** Calls on the open project's document and its runs. */
import type { Outcome } from '@picreation/core'
import type { Cost, JobStatus } from '@picreation/plugin-api'
import { z } from 'zod'
import type { PipelineInfo, Session } from '../api'
import { imageParamsSchema, inputSchema, recipeSchema } from '../image'
import { shownPriceSchema, shownSchema, type JobCheck } from '../places'
import { listedSchema, toolSchema, type StepCheck } from '../steps'
import { call, nodeId, nodeIds, type CallTable } from '../rpc'

/**
 * A write the person at a page was asked about first, such as an undo that would delete what someone edited since or a
 * deletion of someone else's pictures, and did not agree to (or did not answer): nothing changed.
 */
export type Declined = { ok: false; code: 'declined'; message: string; rev: number }

/**
 * An edit of a film the project has since `rev`, but could not write to its file, with why and what the system said of it.
 * Sent again under its `id`, it is tried once more.
 */
export type Unsaved = { ok: false; code: 'unsaved'; message: string; detail?: string | undefined; rev: number }

/** What an undo by the person at a page comes to. */
export type UndoOutcome = Outcome | Declined

/** The revision the page last saw; a write based on an older one is refused. */
const baseRev = z.int().nonnegative().optional()

/** A command a page runs, without the actor, which the kernel fills in. */
export const request = z.strictObject({ command: z.string().min(1), args: z.unknown(), baseRev })

/** A click on a picture to select an object: where, as shares of its width and height, and whether it adds or excludes. */
const objectPoint = z.strictObject({ x: z.number().min(0).max(1), y: z.number().min(0).max(1), include: z.boolean() })
export type ObjectPoint = z.infer<typeof objectPoint>

/** Why a click was not sent to a place that asks more than was agreed to, with what one costs there now, where that is known. */
export interface Dearer {
  why: string
  cost?: Cost
}

/** A picture about to be added with the inputs of picture `on` and a recipe of its own. */
const planned = z.strictObject({ on: nodeId, recipe: recipeSchema, price: shownPriceSchema.optional() })

export const documentCalls = {
  session: call({ scope: 'view', offline: 'refresh' }).returns<Session>(),
  /**
   * Runs a command as the person at the keyboard; the kernel fills in the actor, so a page cannot claim another. Its
   * scope is only the least: the command's effect also needs `edit` (edit, destructive) or `run`. On a server's
   * kernel, deleting pictures someone else started, or results of them, asks the person first. Sent again under its `id`
   * after no answer came, a command is run once (`Invocation.id`). The commands a page sends with one `visit`, a new id
   * each time the person goes into a field, undo as one step, however often they paused; so do a mark and the run it
   * starts by itself, whose visit is their edit step's id.
   */
  execute: call(
    'view',
    request.extend({
      documentId: z.string().min(1).optional(),
      id: z.string().min(1).max(64).optional(),
      visit: z.string().min(1).max(64).optional(),
    }),
  ).returns<Outcome | Declined | Unsaved>(),
  /**
   * Takes back the newest step, the owner's of anyone, anyone else's only of their own; when that is a turn whose undo
   * deletes what the person edited since, it asks them first. With `step`, the revision the step the page means last
   * wrote at (`History.undoRev`), it is refused as `other_step` when it would take back another.
   */
  undo: call({ scope: 'edit', offline: 'each' }, baseRev, z.strictObject({ step: z.int().positive() }).optional()).returns<UndoOutcome>(),
  /** Brings back the newest undone step, of anyone for the owner and only one's own for anyone else, as `undo` takes them. */
  redo: call({ scope: 'edit', offline: 'each' }, baseRev).returns<Outcome>(),
  /** Takes back the newest step of `turn` wherever it is in history, leaving later steps, and asks as `undo` does. */
  undoTurn: call('edit', z.string().min(1)).returns<UndoOutcome>(),
  /**
   * Starts the pictures, asking the person at this page first when they would take the project past its budget; a run
   * not agreed to is refused and nothing starts. `planned` pictures, about to be added, are weighed with them as one,
   * so a set declined is never added; the grant returned starts those, once added, without asking again about the
   * budget. A picture with a job that was lost (`OpenRequest.reconnects`) waits for that, at no cost, unless `anew`
   * orders another. `shown` is, by picture, where the page said its edit steps go, as `runSteps` takes it, and `prices`
   * what it said making the picture itself costs, with a `grant` too: a run stops before a picture whose price is another
   * by then, or was not shown, and names it, once for all of these that would.
   */
  run: call(
    { scope: 'run', spending: '生成' },
    nodeIds,
    z
      .strictObject({
        planned: z.array(planned).optional(),
        grant: z.string().optional(),
        anew: z.literal(true).optional(),
        shown: z.record(z.string(), shownSchema).optional(),
        prices: z.record(z.string(), shownPriceSchema).optional(),
      })
      .optional(),
  ).returns<{ grant?: string }>(),
  cancel: call('run', nodeId).returns(),
  /**
   * Restarts what does not answer that runs on it were called off (`RunState.unanswered`), which ends whatever else it
   * does; nothing once it has answered after all.
   */
  restartEngine: call('run').returns(),
  /**
   * Lets the runs of these pictures go that were held after a restart (`RunState.paused`), those the caller started; on
   * a server, someone else's stays held, as it spends their money. It asks past the budget as `run` does, weighing each
   * at what is left of it. `shown` and `prices` are, as `run` takes them, what the page said it costs, of a run that was
   * held to none as it was started (`RunState.asks`).
   */
  continueRuns: call(
    { scope: 'run', spending: '生成' },
    nodeIds,
    z
      .strictObject({
        shown: z.record(z.string(), shownSchema).optional(),
        prices: z.record(z.string(), shownPriceSchema).optional(),
      })
      .optional(),
  ).returns(),
  /** Goes on waiting for the job of one of the caller's open requests (`OpenRequest.reconnects`), at no cost. */
  reconnect: call('run', z.uuid()).returns(),
  /** Asks the platform where the job of an open request stands, and fetches what it made when it is done. */
  checkRequest: call('run', z.uuid()).returns<JobStatus>(),
  dismissRequest: call('run', z.uuid()).returns(),
  /** Writes the open requests down again, once that failed (`OpenRequest.unsaved`). */
  saveRequests: call('run').returns(),
  /**
   * Runs a picture's edit steps that are out of date, in order, up to the step id given, all of them for null, as one run of
   * that picture; `cancel` stops it. With `again`, the step given runs even when it is current, and its results join
   * those it has. It asks past the budget as `run` does. With `free`, as an instant run of a step that takes a moment
   * sends it, it spends nothing and asks nothing: it ends before the first of the steps that calls an engine or costs
   * anything, or cannot run. `shown` is where the page said each step goes and what it costs there (`StepCheck`), by its id, which is
   * all the person agreed to, nothing when left out: a step that would cost more by now, there or elsewhere, fails,
   * saying what. With the place a run waiting for an engine offers instead (`EngineWait`), that run gives way to this one
   * once it may start.
   */
  runSteps: call(
    { scope: 'run', spending: '运行' },
    nodeId,
    z.string().nullish(),
    z
      .strictObject({
        free: z.literal(true).optional(),
        again: z.literal(true).optional(),
        shown: shownSchema.optional(),
      })
      .optional(),
  ).returns(),
  /**
   * Whether the node's picture would run as it is now, or with `recipe` instead of its own, and about how long it would
   * take and what it would cost.
   */
  check: call('view', nodeId, recipeSchema.optional()).returns<JobCheck>(),
  /** The same of a picture that is only being written: `recipe`, fed in their roles by the pictures its `inputs` name. */
  checkNew: call(
    'view',
    recipeSchema,
    z.array(inputSchema.omit({ asset: true })),
    imageParamsSchema.pick({ shotId: true, cast: true, castOut: true }).optional(),
  ).returns<JobCheck>(),
  /**
   * What the node's picture would run as now, read-only, with no paths or credentials in it; see PipelineInfo. With a
   * result's index, what made that result: the recipe and the input pictures it was made from.
   */
  pipeline: call('view', nodeId, z.int().min(0).optional()).returns<PipelineInfo>(),
  /**
   * Puts what the node's picture would run as now into its engine's own editor, such as a workflow into ComfyUI's list,
   * and answers the address of the engine's page to open. Nothing is uploaded or paid for; it needs `run`, as it writes
   * into the engine.
   */
  engineEdit: call('run', nodeId).returns<{ url: string }>(),
  /**
   * What each of a picture's edit steps would do as it is now: why it cannot run, the size it makes, what its engine
   * calls would cost and who runs them. With a `tool`, the steps up to where it works, and last the one it would add;
   * with `anew`, as they would be after a run that makes the picture first.
   */
  checkSteps: call('view', nodeId, z.strictObject({ tool: toolSchema.optional(), anew: z.literal(true).optional() }).optional()).returns<
    StepCheck[]
  >(),
  /**
   * Selects the object at `points` of the project's picture `asset` by the engine task `segment`, for a mask step's
   * object tool: the id of a new asset, a gray mask of the object (white) at the picture's size. With no points it has
   * the engine look at the picture before the first click, where one of this machine would answer for nothing, and there
   * is no mask. Given a place, that one selects, as one that costs does only when the person chose it (`SMALL_TOOLS`).
   * Where it asks more than the prices given with it, nothing is sent, and the answer is why, with what it asks now.
   */
  selectObject: call({ scope: 'edit', spending: '选择' }, z.string(), z.array(objectPoint).max(64), listedSchema.optional()).returns<
    string | null | Dearer
  >(),
  /**
   * The depth map of the project's picture `asset`, gray, the nearest white, as the id of an asset: what a layout input
   * that is a photo is followed by. An engine reads it the first time it is asked for; refused, with what is lacking,
   * while none can.
   */
  depthMap: call('edit', z.string()).returns<string>(),
} satisfies CallTable
