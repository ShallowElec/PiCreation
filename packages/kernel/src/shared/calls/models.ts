/** Calls on the app's model library. */
import { z } from 'zod'
import { cardSchema, modelQuerySchema, modelTypeSchema, type ModelsPage } from '../models'
import { absolutePath, call, type CallTable } from '../rpc'

const modelPath = absolutePath('模型位置')
const ids = z.array(z.string()).min(1)

export const modelsCalls = {
  /** Searches the 模型库 whole: the page of models asked for, with the count of every facet value and the disk use. */
  queryModels: call('view', modelQuerySchema).returns<ModelsPage>(),
  /** Uses model files or folders where they are, never copying them. */
  importModels: call('manage', z.array(modelPath)).returns(),
  /** Stops using an imported folder or file; nothing is deleted. */
  forgetModels: call('manage', modelPath).returns(),
  /**
   * Deletes models' files in the app's own folder; in the folders used in place only with `files`, and without it
   * no longer lists them there.
   */
  removeModels: call('manage', ids, z.strictObject({ files: z.boolean() }).partial().optional()).returns(),
  /** Moves models into the app's own folder or a folder used in place. */
  moveModels: call('manage', ids, absolutePath('目标文件夹')).returns(),
  /** Reads models' files again for what they are, and asks their sites for newer versions. */
  refreshModels: call('manage', ids).returns(),
  favouriteModels: call('manage', ids, z.boolean()).returns(),
  /** Sets what a model is, which wins over what was worked out; an empty type clears it. */
  setModelType: call('manage', z.string(), modelTypeSchema).returns(),
  /** Adds to a model's card; an empty value clears that field. A field the card does not have is refused. */
  setModelCard: call('manage', z.string(), z.strictObject(cardSchema.shape)).returns(),
  /** Looks through the model folders again for what was added or removed; with `tools`, for other tools' folders too. */
  rescanModels: call('manage', z.boolean().optional()).returns(),
} satisfies CallTable
