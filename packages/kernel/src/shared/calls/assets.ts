/**
 * Calls on the open project's files: bringing pictures and workflows in, and moving the files nothing uses to its trash and back.
 * Uploaded bytes are not a call: they are `POST /assets`.
 */
import { z } from 'zod'
import type { FoundRecipe, PictureInfo } from '../api'
import { ASSET_ID } from '../image'
import { call, type CallTable } from '../rpc'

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
  /**
   * The recipe a JSON file brought in without a picture carries, such as a workflow, read by the importers for
   * `application/json` from its text under the name `name` it came with; null when none reads one. Its importer may
   * keep the file, as a workflow becomes a model of its plugin's, hence an edit.
   */
  jsonRecipe: call('edit', z.string().max(1000), z.string()).returns<FoundRecipe | null>(),
  /**
   * Copies the pictures of `assets` this project lacks from another of the caller's projects, as when they are pasted
   * from one; returns the ids found in none.
   */
  // Ids are looked up in memory once each project is listed, so the bound caps only the body: a copy of every card of a
  // large project still fits, at about 70 bytes an id.
  adoptAssets: call('edit', z.array(z.string().regex(ASSET_ID)).max(20000)).returns<string[]>(),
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
