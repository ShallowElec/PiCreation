/**
 * Calls on the open project's files: bringing pictures in, and moving the files nothing uses to its trash and back.
 * Uploaded bytes are not a call: they are `POST /assets`.
 */
import { z } from 'zod'
import type { PictureInfo } from '../api'
import { absolutePath, call, type CallTable } from '../rpc'

/** A batch of a project's trash of unused files: `<yyyymmddHHMMss>` in UTC, with `-<n>` when two were made in one second. */
export const UNUSED_BATCH = /^(\d{14})(?:-\d+)?$/

export const assetsCalls = {
  /**
   * Fetches the picture at an http or https address on the kernel's machine and stores it like `importImage`; refuses
   * anything that is not a picture, larger than 50 MB or slower than 30 s. GIF, AVIF, HEIF and TIFF become PNG.
   */
  importUrl: call('edit', z.string()).returns<string>(),
  /** The size of a stored picture and the recipe its file carries. */
  pictureInfo: call('view', z.string()).returns<PictureInfo>(),
  /** Copies pictures from another project's folder into this one; returns the ids it could not find there. */
  adoptAssets: call('edit', absolutePath('项目文件夹'), z.array(z.string())).returns<string[]>(),
  /** How many files of the open project nothing uses (its document, its shares or its kept runs), and their bytes. */
  unusedFiles: call('edit').returns<{ count: number; bytes: number }>(),
  /**
   * Moves the files `unusedFiles` counts to the project's trash; `batch` brings them back, and null says there were
   * none. A picture that comes back later, by an undo for one, brings its file back as it is read.
   */
  cleanUnused: call('edit').returns<{ batch: string | null; count: number; bytes: number }>(),
  /** Moves a batch of `cleanUnused` back. */
  restoreUnused: call('edit', z.string().regex(UNUSED_BATCH, '回收站里没有这批文件')).returns(),
} satisfies CallTable
