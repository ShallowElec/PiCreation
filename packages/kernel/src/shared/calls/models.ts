/** Calls on the app's model library. */
import { z } from 'zod'
import type { ProjectModels } from '../api'
import { cardSchema, modelQuerySchema, modelTypeSchema, type ModelsPage } from '../models'
import { absolutePath, call, type CallTable } from '../rpc'

const modelPath = absolutePath('模型位置')
const ids = z.array(z.string()).min(1)
const machineAdmin = { scope: 'admin', worker: 'machine' } as const
const machineOwn = { scope: 'own', worker: 'machine' } as const

export const modelsCalls = {
  /** Searches the 模型库 whole: the page of models asked for, with the count of every facet value and the disk use. */
  queryModels: call({ scope: 'view', worker: 'machine' }, modelQuerySchema).returns<ModelsPage>(),
  /**
   * The person's own projects, each with the ids its recipes name models, LoRAs and VAEs by, so a model can say which
   * projects use it; on a server, the projects shared with the person are left out.
   */
  projectModels: call(machineOwn).returns<ProjectModels[]>(),
  /** Uses model files or folders where they are, never copying them: how many models that brought in. */
  importModels: call(machineAdmin, z.array(modelPath)).returns<number>(),
  /** Stops using an imported folder or file; nothing is deleted. */
  forgetModels: call(machineAdmin, modelPath).returns(),
  /**
   * Deletes models' files in the app's own folder; in the folders used in place only with `files`, and without it
   * no longer lists them there.
   */
  removeModels: call(machineAdmin, ids, z.strictObject({ files: z.boolean() }).partial().optional()).returns(),
  /** Moves models into the app's own folder or a folder used in place. */
  moveModels: call(machineAdmin, ids, absolutePath('目标文件夹')).returns(),
  /** Reads models' files again for what they are, and asks their sites for newer versions. */
  refreshModels: call(machineAdmin, ids).returns(),
  /**
   * Stars models, or takes the stars off. A person of a server stars for themselves, as their preferences are theirs;
   * on a single-user kernel the stars are the library's, which only `admin` changes.
   */
  favouriteModels: call(machineOwn, ids, z.boolean()).returns(),
  /** Sets what a model is, which wins over what was worked out; an empty type clears it. */
  setModelType: call(machineAdmin, z.string(), modelTypeSchema).returns(),
  /** Adds to a model's card; an empty value clears that field. A field the card does not have is refused. */
  setModelCard: call(machineAdmin, z.string(), z.strictObject(cardSchema.shape)).returns(),
  /** Looks through the model folders again for what was added or removed; with `tools`, for other tools' folders too. */
  rescanModels: call(machineAdmin, z.boolean().optional()).returns(),
  /**
   * Sends new model downloads to `dir` from now on, made if it is not there. What was downloaded before stays where it
   * is and listed. Refused, saying why, while a model is downloading, or for a folder that cannot be written, holds files
   * already, is a system or settings folder, or is one of the app's or another tool's.
   */
  setDownloadFolder: call(machineAdmin, absolutePath('模型下载位置')).returns(),
} satisfies CallTable
