/**
 * The built-in formats: a picture's recipe written into its PNG, JPEG or WebP file (`write.ts`), and as A1111's text
 * for the clipboard, and read back (`read.ts`).
 */
import { readFile, writeFile } from 'node:fs/promises'
import type { ExportMeta, PluginContext } from '@picreation/plugin-api'
import { READERS, textsOf } from './read.ts'
import { jpegXmp, parameters, pngText, webpXmp } from './write.ts'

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
      // Each writes the same `parameters` text into its file, which other tools also take off the clipboard.
      text: async (meta) => parameters(meta),
    })
  }
  for (const [id, read] of Object.entries(READERS)) {
    context.importers.register(id, { read: async (file, mime) => read(textsOf(await readFile(file), mime)) })
  }
}
