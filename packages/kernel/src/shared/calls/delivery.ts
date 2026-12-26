/** Calls that get pictures out of the app: exports, contact sheets and share links. */
import { z } from 'zod'
import { exportSchema, sheetSchema, shareSchema, type ExportResult, type ShareInfo } from '../delivery'
import { PICTURE_ID } from '../mediaId'
import { absolutePath, call, nodeIds, type CallTable } from '../rpc'
import { layersSchema, type Layer } from '../studio'

const exportId = z.string().min(1).max(128)
const layerEdit = z.strictObject({
  id: z.string().min(1).max(256),
  resultIndex: z.int().nonnegative(),
  asset: z.string().regex(PICTURE_ID),
  layers: layersSchema,
})
export type LayerEdit = z.infer<typeof layerEdit>
export type Composition = { asset: string; width: number; height: number; layers: Layer[] }

export const deliveryCalls = {
  /** Stores a composite and its full-size sources, never changing the result they came from. */
  composeLayers: call('edit', layerEdit).returns<Composition>({
    plumbing: 'Makes the still of an edited layer stack before pasting a new card',
    of: 'canvas.paste',
  }),
  /** A layered document or a rendered image, served like other downloads without accepting a file path. */
  prepareLayers: call('view', layerEdit, z.enum(['png', 'psd', 'svg', 'webp'])).returns<string>({ of: 'exportPictures' }),
  /** Writes pictures as files into `folder`, never over a file there; `job` names the export in its `export` events. */
  exportPictures: call('own', exportSchema, absolutePath('导出位置'), z.string()).returns<ExportResult>({
    title: '导出图片',
    at: 'export',
    risks: [],
    undo: 'none',
    note: '写到所选文件夹，不会覆盖已有的文件',
  }),
  /** Saves a contact sheet into `folder`. */
  saveSheet: call('own', sheetSchema, absolutePath('保存位置')).returns<ExportResult>({
    title: '导出拼图',
    at: 'export',
    risks: [],
    undo: 'none',
  }),
  /**
   * Saves the recipe file of the pictures among the ids that have a recipe into `folder`, never over a file there, as
   * 导出参数 saves it in the desktop app's own window: a download there would show a browser's save dialog and address.
   */
  saveRecipes: call('own', nodeIds, absolutePath('保存位置')).returns<ExportResult>({
    title: '导出参数',
    at: 'export',
    risks: [],
    undo: 'none',
  }),
  /**
   * Readies a download: an export as one zip, an export of one picture as its own file, or a contact sheet. Returns its
   * address on this kernel, which serves it, made as it is sent, for 10 minutes.
   */
  prepareDownload: call('view', z.enum(['zip', 'file', 'sheet']), z.union([exportSchema, sheetSchema])).returns<string>({
    of: 'exportPictures',
  }),
  /** Saves the film export `id` made into `folder`, with its caption file when it has one, never over a file there. */
  saveFilm: call('own', exportId, absolutePath('保存位置')).returns<ExportResult>({
    title: '保存成片',
    at: 'film',
    risks: [],
    undo: 'none',
  }),
  /** Readies that film as a download, as `prepareDownload` does. */
  prepareFilm: call('view', exportId).returns<string>({ of: 'saveFilm' }),
  /**
   * The settings of the pictures among the ids that have them, as 复制参数 copies them, in the text other tools read
   * (A1111's `parameters`): the first text the exporters give, a blank line between pictures; null when none gives one.
   */
  recipeText: call('view', nodeIds).returns<string | null>({ title: '复制参数', at: 'canvas', risks: [], undo: 'look' }),
  /** Makes a read-only share link of the pictures, as they show now. */
  createShare: call('own', shareSchema.shape.pictures, shareSchema.shape.title).returns<ShareInfo>({
    title: '创建分享链接',
    at: 'export',
    risks: ['expose'],
    undo: { by: 'revokeShare' },
    note: '拿到链接的人都能看到这些图片',
  }),
  /** The open project's shares, newest first. */
  listShares: call('own').returns<ShareInfo[]>({ title: '已分享的链接', at: 'export', risks: [], undo: 'look' }),
  /** Ends a share; its link stops working. */
  revokeShare: call('own', z.string()).returns({
    title: '撤销链接',
    at: 'export',
    risks: ['purge'],
    undo: 'none',
    note: '链接立即失效，访客无法再打开；再创建的是另一个链接',
  }),
} satisfies CallTable
