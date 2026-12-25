/**
 * Calls on the open project's files: bringing pictures and workflows in, and moving the files nothing uses to its trash and back.
 * Uploaded bytes are not a call: they are `POST /assets` and the like (`UPLOAD_ACTIONS`).
 */
import type { Said } from '@picreation/core'
import { z } from 'zod'
import type { FoundRecipe, PictureInfo } from '../api'
import { ASSET_ID } from '../mediaId'
import type { FilmSource } from '../timeline'
import { call, type CallTable } from '../rpc'

const UPLOADED = '文件存进项目；放到画布上的卡片可以撤销'

/** A batch of a project's trash of unused files: `<yyyymmddHHMMss>` in UTC, with `-<n>` when two were made in one second. */
export const UNUSED_BATCH = /^(\d{14})(?:-\d+)?$/

/** The most bytes of a workflow's JSON a project keeps (`Recipe.source`): as much as an importer inflates from a picture. */
export const SOURCE_BYTES = 16 * 1024 * 1024
/** Said when a workflow's JSON is over `SOURCE_BYTES`. */
export const SOURCE_TOO_LARGE = '无法导入：工作流文件超过 16 MB'

// Characters are counted first, as no text over the limit in them is under it in bytes, so no long text is encoded.
const sourceText = z
  .string()
  .max(SOURCE_BYTES, { abort: true, error: SOURCE_TOO_LARGE })
  .refine((text) => new TextEncoder().encode(text).length <= SOURCE_BYTES, SOURCE_TOO_LARGE)

/**
 * What the bytes a page sends outside the calls do (`http.ts`), by their path: a file for the project is an action, and
 * the others wait for the call that takes the upload.
 */
export const UPLOAD_ACTIONS: Readonly<Record<string, Said>> = {
  assets: { title: '导入图片', at: 'canvas', risks: [], undo: 'none', note: UPLOADED },
  media: { title: '导入视频或音频', at: 'canvas', risks: [], undo: 'none', note: UPLOADED },
  materials: { plumbing: 'Sends a file for the library', of: 'addMaterials' },
  'projects/import': { plumbing: 'Sends a project’s bundle', of: 'importProject' },
  'plugin-archive': { plumbing: 'Sends a plugin’s archive', of: 'installPlugin' },
}

export const assetsCalls = {
  projectMedia: call('own', z.string().regex(/^[0-9a-f]{16}$/)).returns<FilmSource[]>({
    plumbing: 'Lists the media of a project a clip can come from; bringing one in is the paste of it',
    of: 'canvas.paste',
  }),
  /**
   * Fetches the picture at an http or https address on the kernel's machine and stores it like `importImage`; refuses
   * anything that is not a picture, larger than 50 MB or slower than 30 s. GIF, AVIF, HEIF and TIFF become PNG.
   */
  importUrl: call('edit', z.string()).returns<string>({
    title: '从网址添加图片',
    at: 'canvas',
    risks: ['send'],
    undo: 'none',
    note: '从这台电脑访问所给的网址；放到画布上的卡片可以撤销',
  }),
  /** The size of a stored picture and the recipe its file carries. */
  pictureInfo: call('view', z.string()).returns<PictureInfo>({
    plumbing: 'Tells a page the size and settings of a picture it is about to add',
    of: 'node.create',
  }),
  /**
   * The recipe a JSON file brought in without a picture carries, such as a workflow, read by the importers for
   * `application/json` from its text under the name `name` it came with; null when none reads one. Its importer may
   * keep the file, as a workflow becomes a model of its plugin's, and the project then keeps it too, as the recipe's
   * `source`; hence an edit. Refused over `SOURCE_BYTES`.
   */
  jsonRecipe: call('edit', z.string().max(1000), sourceText).returns<FoundRecipe | null>({
    plumbing: 'Reads a dropped file before its settings are imported',
    of: 'page.importRecipes',
  }),
  /**
   * Copies the pictures of `assets` this project lacks from another of the caller's projects, as when they are pasted
   * from one; returns the ids found in none.
   */
  // Ids are looked up in memory once each project is listed, so the bound caps only the body: a copy of every card of a
  // large project still fits, at about 70 bytes an id.
  adoptAssets: call('edit', z.array(z.string().regex(ASSET_ID)).max(20000)).returns<string[]>({
    plumbing: 'Copies the pictures a paste from another project needs',
    of: 'canvas.paste',
  }),
  /** How many files of the open project nothing uses (its document, its shares or its kept runs), and their bytes. */
  unusedFiles: call('edit').returns<{ count: number; bytes: number }>({
    plumbing: 'Counts what 清理未使用的文件 would move, for its question',
    of: 'cleanUnused',
  }),
  /**
   * Moves the files `unusedFiles` counts to the project's trash; `batch` brings them back, and null says there were
   * none. A picture that comes back later, by an undo for one, brings its file back as it is read.
   */
  cleanUnused: call('edit').returns<{ batch: string | null; count: number; bytes: number }>({
    title: '清理未使用的文件',
    at: 'projects',
    risks: [],
    undo: { by: 'restoreUnused' },
    note: '移到项目的回收站',
  }),
  /** Moves a batch of `cleanUnused` back. */
  restoreUnused: call('edit', z.string().regex(UNUSED_BATCH, '回收站里没有这批文件')).returns({
    title: '恢复未使用的文件',
    at: 'projects',
    risks: [],
    undo: { by: 'cleanUnused' },
  }),
} satisfies CallTable
