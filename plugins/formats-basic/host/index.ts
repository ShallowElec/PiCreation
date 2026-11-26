/** The built-in formats: a picture's recipe written into its PNG, JPEG or WebP file (`write.ts`), and read back (`read.ts`). */
import { readFile, writeFile } from 'node:fs/promises'
import type { ExportMeta, PluginContext } from '@picreation/plugin-api'
import { READERS, textsOf } from './read.ts'
import { jpegXmp, pngText, webpXmp } from './write.ts'

/** The writer of each exporter the manifest declares. */
const WRITERS: Record<string, (file: Buffer, meta: ExportMeta) => Buffer> = {
  'jpeg-xmp': jpegXmp,
  'png-text': pngText,
  'webp-xmp': webpXmp,
}

export function activate(context: PluginContext): void {
  for (const [id, write] of Object.entries(WRITERS)) {
    context.exporters.register(id, {
      embed: async (from, to, _mime, meta) => writeFile(to, write(await readFile(from), meta), { flag: 'wx' }),
    })
  }
  for (const [id, read] of Object.entries(READERS)) {
    context.importers.register(id, { read: async (file, mime) => read(textsOf(await readFile(file), mime)) })
  }
}
