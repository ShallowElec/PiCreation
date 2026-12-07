/** Calls that get pictures out of the app: exports, contact sheets and share links. */
import { z } from 'zod'
import { exportSchema, sheetSchema, shareSchema, type ExportResult, type ShareInfo } from '../delivery'
import { absolutePath, call, type CallTable } from '../rpc'

export const deliveryCalls = {
  /** Writes pictures as files into `folder`, never over a file there; `job` names the export in its `export` events. */
  exportPictures: call('own', exportSchema, absolutePath('导出位置'), z.string()).returns<ExportResult>(),
  /** Saves a contact sheet into `folder`. */
  saveSheet: call('own', sheetSchema, absolutePath('保存位置')).returns<ExportResult>(),
  /**
   * Readies a download: an export as one zip, an export of one picture as its own file, or a contact sheet. Returns its
   * address on this kernel, which serves it, made as it is sent, for 10 minutes.
   */
  prepareDownload: call('view', z.enum(['zip', 'file', 'sheet']), z.union([exportSchema, sheetSchema])).returns<string>(),
  /** Makes a read-only share link of the pictures, as they show now. */
  createShare: call('own', shareSchema.shape.pictures, shareSchema.shape.title).returns<ShareInfo>(),
  /** The open project's shares, newest first. */
  listShares: call('own').returns<ShareInfo[]>(),
  /** Ends a share; its link stops working. */
  revokeShare: call('own', z.string()).returns(),
} satisfies CallTable
