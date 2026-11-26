/** Calls that bring pictures into the open project. Uploaded bytes are not a call: they are `POST /assets`. */
import { z } from 'zod'
import type { PictureInfo } from '../api'
import { absolutePath, call, type CallTable } from '../rpc'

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
} satisfies CallTable
