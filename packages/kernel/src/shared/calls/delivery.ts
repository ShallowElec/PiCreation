/** Calls that get pictures out of the app: exports, contact sheets and share links. */
import { z } from 'zod'
import { exportSchema, sheetSchema, shareSchema, type ExportResult, type ShareInfo } from '../delivery'
import { absolutePath, call, nodeIds, type CallTable } from '../rpc'

const exportId = z.string().min(1).max(128)

export const deliveryCalls = {
  /** Writes pictures as files into `folder`, never over a file there; `job` names the export in its `export` events. */
  exportPictures: call('own', exportSchema, absolutePath('导出位置'), z.string()).returns<ExportResult>(),
  /** Saves a contact sheet into `folder`. */
  saveSheet: call('own', sheetSchema, absolutePath('保存位置')).returns<ExportResult>(),
  /**
   * Saves the recipe file of the pictures among the ids that have a recipe into `folder`, never over a file there, as
   * 导出参数 saves it in the desktop app's own window: a download there would show a browser's save dialog and address.
   */
  saveRecipes: call('own', nodeIds, absolutePath('保存位置')).returns<ExportResult>(),
  /**
   * Readies a download: an export as one zip, an export of one picture as its own file, or a contact sheet. Returns its
   * address on this kernel, which serves it, made as it is sent, for 10 minutes.
   */
  prepareDownload: call('view', z.enum(['zip', 'file', 'sheet']), z.union([exportSchema, sheetSchema])).returns<string>(),
  /** Saves the film export `id` made into `folder`, with its caption file when it has one, never over a file there. */
  saveFilm: call('own', exportId, absolutePath('保存位置')).returns<ExportResult>(),
  /** Readies that film as a download, as `prepareDownload` does. */
  prepareFilm: call('view', exportId).returns<string>(),
  /**
   * The settings of the pictures among the ids that have them, as 复制参数 copies them, in the text other tools read
   * (A1111's `parameters`): the first text the exporters give, a blank line between pictures; null when none gives one.
   */
  recipeText: call('view', nodeIds).returns<string | null>(),
  /** Makes a read-only share link of the pictures, as they show now. */
  createShare: call('own', shareSchema.shape.pictures, shareSchema.shape.title).returns<ShareInfo>(),
  /** The open project's shares, newest first. */
  listShares: call('own').returns<ShareInfo[]>(),
  /** Ends a share; its link stops working. */
  revokeShare: call('own', z.string()).returns(),
} satisfies CallTable
