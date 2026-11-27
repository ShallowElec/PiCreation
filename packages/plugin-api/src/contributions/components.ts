import { z } from 'zod'
import { byId, defineKind, uniqueIds } from './kind'

/**
 * Runtimes the plugin provides to every plugin (`context.components.provide`), such as ffmpeg, with what settings list
 * them by. Component ids are global, as plugins `need` them by id alone; the app declares its own (uv, Python, the CUDA
 * libraries) before any plugin, so no plugin can take one of those.
 */
export const components = defineKind({
  schema: z
    .array(
      z.strictObject({
        /** It names folders, so it stays lower case letters, digits and dashes. */
        id: z.string().regex(/^[a-z0-9-]+$/, 'a component id is lower case letters, digits and dashes'),
        /** Shown in settings, e.g. FFmpeg. */
        name: z.string().min(1),
        /** What it is for, in Chinese for the user. */
        purpose: z.string().min(1),
      }),
    )
    .refine(uniqueIds, 'each component needs an id of its own'),
  entries: byId,
})
