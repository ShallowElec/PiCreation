/** Calls on the open project's document and its runs. */
import type { Outcome } from '@picreation/core'
import type { CheckResult, Cost } from '@picreation/plugin-api'
import { z } from 'zod'
import type { Session } from '../api'
import { recipeSchema } from '../image'
import { call, nodeId, nodeIds, type CallTable } from '../rpc'

/** The revision the page last saw; a write based on an older one is refused. */
const baseRev = z.int().nonnegative().optional()

export const documentCalls = {
  session: call().returns<Session>(),
  /** Runs a command as the person at the keyboard; the kernel fills in the actor, so a page cannot claim another. */
  execute: call(z.strictObject({ command: z.string().min(1), args: z.unknown(), baseRev })).returns<Outcome>(),
  undo: call(baseRev).returns<Outcome>(),
  redo: call(baseRev).returns<Outcome>(),
  run: call(nodeIds).returns(),
  cancel: call(nodeId).returns(),
  /** Runs a picture's edit steps that are out of date, in order, as one run of that picture; `cancel` stops it. */
  runSteps: call(nodeId).returns(),
  /**
   * Whether the node's picture would run as it is now, or with `recipe` instead of its own, and about how long it would
   * take and what it would cost.
   */
  check: call(nodeId, recipeSchema.optional()).returns<CheckResult>(),
  /** About what running a picture's edit steps that are out of date would cost: one cost per priced engine call. */
  stepsCost: call(nodeId).returns<Cost[]>(),
} satisfies CallTable
