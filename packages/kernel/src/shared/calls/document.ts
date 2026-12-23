/** Calls on the open project's document and its runs. */
import type { Outcome } from '@picreation/core'
import type { CheckResult } from '@picreation/plugin-api'
import { z } from 'zod'
import type { PipelineInfo, Session } from '../api'
import { recipeSchema } from '../image'
import { taskPlaceSchema } from '../prefs'
import type { StepCheck } from '../steps'
import { call, nodeId, nodeIds, type CallTable } from '../rpc'

/**
 * A write the person at a page was asked about first, such as an undo that would delete what someone edited since or a
 * deletion of someone else's pictures, and did not agree to (or did not answer): nothing changed.
 */
export type Declined = { ok: false; code: 'declined'; message: string; rev: number }

/** What an undo by the person at a page comes to. */
export type UndoOutcome = Outcome | Declined

/** The revision the page last saw; a write based on an older one is refused. */
const baseRev = z.int().nonnegative().optional()

/** A command a page runs, without the actor, which the kernel fills in. */
export const request = z.strictObject({ command: z.string().min(1), args: z.unknown(), baseRev })

/** A click on a picture to select an object: where, as shares of its width and height, and whether it adds or excludes. */
const objectPoint = z.strictObject({ x: z.number().min(0).max(1), y: z.number().min(0).max(1), include: z.boolean() })
export type ObjectPoint = z.infer<typeof objectPoint>

/** A picture about to be added with the inputs of picture `on` and a recipe of its own. */
const planned = z.strictObject({ on: nodeId, recipe: recipeSchema })

export const documentCalls = {
  session: call('view').returns<Session>(),
  /**
   * Runs a command as the person at the keyboard; the kernel fills in the actor, so a page cannot claim another. Its
   * scope is only the least: the command's effect also needs `edit` (edit, destructive) or `run`. On a server's
   * kernel, deleting pictures someone else started, or results of them, asks the person first.
   */
  execute: call('view', request.extend({ documentId: z.string().min(1).optional() })).returns<Outcome | Declined>(),
  /**
   * Takes back the newest step, the owner's of anyone, anyone else's only of their own; when that is a turn whose undo
   * deletes what the person edited since, it asks them first. With `step`, the revision the step the page means last
   * wrote at (`History.undoRev`), it is refused as `other_step` when it would take back another.
   */
  undo: call('edit', baseRev, z.strictObject({ step: z.int().positive() }).optional()).returns<UndoOutcome>(),
  /** Brings back the newest undone step, of anyone for the owner and only one's own for anyone else, as `undo` takes them. */
  redo: call('edit', baseRev).returns<Outcome>(),
  /** Takes back the newest step of `turn` wherever it is in history, leaving later steps, and asks as `undo` does. */
  undoTurn: call('edit', z.string().min(1)).returns<UndoOutcome>(),
  /**
   * Starts the pictures, asking the person at this page first when they would take the project past its budget; a run
   * not agreed to is refused and nothing starts. `planned` pictures, about to be added, are weighed with them as one,
   * so a set declined is never added; the grant returned starts those, once added, without asking again.
   */
  run: call('run', nodeIds, z.strictObject({ planned: z.array(planned).optional(), grant: z.string().optional() }).optional()).returns<{
    grant?: string
  }>(),
  cancel: call('run', nodeId).returns(),
  /**
   * Lets the runs of these pictures go that were held after a restart (`RunState.paused`), those the caller started; on
   * a server, someone else's stays held, as it spends their money.
   */
  continueRuns: call('run', nodeIds).returns(),
  /**
   * Runs a picture's edit steps that are out of date, in order, up to the step id given or all of them, as one run of
   * that picture; `cancel` stops it. It asks past the budget as `run` does. With `free`, as an instant run of a step that
   * takes a moment sends it, it spends nothing and asks nothing: it runs none of the steps once one of them calls an
   * engine or costs anything.
   */
  runSteps: call('run', nodeId, z.string().optional(), z.strictObject({ free: z.literal(true) }).optional()).returns(),
  /**
   * Whether the node's picture would run as it is now, or with `recipe` instead of its own, and about how long it would
   * take and what it would cost.
   */
  check: call('view', nodeId, recipeSchema.optional()).returns<CheckResult>(),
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
   * calls would cost and who runs them.
   */
  checkSteps: call('view', nodeId).returns<StepCheck[]>(),
  /**
   * Selects the object at `points` of the project's picture `asset` by the engine task `segment`, for a mask step's
   * object tool: the id of a new asset, a gray mask of the object (white) at the picture's size. With no points it has
   * the engine look at the picture before the first click, where one of this machine would answer for nothing, and there
   * is no mask. Given a place, that one selects, as one that costs does only when the person chose it (`SMALL_TOOLS`).
   */
  selectObject: call('edit', z.string(), z.array(objectPoint).max(64), taskPlaceSchema.optional()).returns<string | null>(),
  /**
   * The depth map of the project's picture `asset`, gray, the nearest white, as the id of an asset: what a layout input
   * that is a photo is followed by. An engine reads it the first time it is asked for; refused, with what is lacking,
   * while none can.
   */
  depthMap: call('edit', z.string()).returns<string>(),
} satisfies CallTable
