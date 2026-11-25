import { z } from 'zod'
import type { ModelKind } from '../models'
import { defineKind, uniqueIds } from './kind'

const kinds = [
  'model',
  'video',
  'text-encoder',
  'vae',
  'lora',
  'control',
  'embedding',
  'upscaler',
  'other',
] as const satisfies readonly ModelKind[]

/**
 * A path that is absolute once its start is filled in: `~` is the home folder, `%NAME%` (Windows) or `$NAME` (the
 * others) an environment variable, and a folder whose variable is not set is not there. `/` separates folders on every
 * system.
 */
const place = z.string().regex(/^(~|\/|[A-Za-z]:[\\/]|%[A-Za-z_]\w*%|\$[A-Za-z_]\w*)/, 'a tool folder starts at ~, a variable or the root')

/**
 * Where another tool, such as ComfyUI, keeps model files when installed where it installs by default, so the library
 * can offer to share them in place and a backend for that tool can find them. `os` limits a folder to those systems;
 * `holds` says which kinds of model it keeps.
 */
export const toolFolders = defineKind({
  schema: z
    .array(
      z.strictObject({
        id: z.string().regex(/^[a-z0-9-]+$/),
        name: z.string().min(1),
        tool: z.string().min(1),
        folders: z
          .array(
            z.strictObject({
              path: place,
              os: z
                .array(z.enum(['linux', 'darwin', 'win32']))
                .min(1)
                .optional(),
              holds: z.array(z.enum(kinds)).min(1),
            }),
          )
          .min(1),
      }),
    )
    .refine(uniqueIds, 'each tool needs an id of its own'),
  entries: (list) => list.map(({ id, ...data }) => ({ id, data })),
})

export type ToolFolders = z.infer<typeof toolFolders.schema>[number]
