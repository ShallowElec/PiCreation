/** Calls on the app's model library. */
import { z } from 'zod'
import { cardSchema } from '../models'
import { absolutePath, call, type CallTable } from '../rpc'

const modelPath = absolutePath('模型位置')

export const modelsCalls = {
  /** Uses model files or folders where they are, never copying them. */
  importModels: call('manage', z.array(modelPath)).returns(),
  /** Stops using an imported folder or file; nothing is deleted. */
  forgetModels: call('manage', modelPath).returns(),
  /** Deletes a model the app downloaded; imported ones are refused. */
  removeModel: call('manage', z.string()).returns(),
  /** Adds to a model's card; an empty value clears that field. A field the card does not have is refused. */
  setModelCard: call('manage', z.string(), z.strictObject(cardSchema.shape)).returns(),
  /** Looks through the model folders again for what was added or removed; with `tools`, for other tools' folders too. */
  rescanModels: call('manage', z.boolean().optional()).returns(),
} satisfies CallTable
