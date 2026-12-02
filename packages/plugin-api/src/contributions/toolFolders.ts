import { z } from 'zod'
import type { ModelKind } from '../models'
import { defineKind, insidePlugin, uniqueIds } from './kind'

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

const os = z
  .array(z.enum(['linux', 'darwin', 'win32']))
  .min(1)
  .optional()

/**
 * A path that is absolute once its start is filled in: `~` is the home folder, `%NAME%` (Windows) or `$NAME` (the
 * others) an environment variable, and a folder whose variable is not set is not there. `/` separates folders on every
 * system. It never climbs out of its start with `..`, so a plugin names only what is below the home folder or a folder
 * the person's environment names.
 */
const place = z
  .string()
  .regex(/^(~|%[A-Za-z_]\w*%|\$[A-Za-z_]\w*)(?=[\\/]|$)/, 'a tool folder starts at ~ or a variable')
  .refine((path) => !path.split(/[\\/]/).includes('..'), 'a tool folder does not climb out of its start with ..')

/** A path inside an install, relative to it and never leaving it. */
const within = z.string().min(1).refine(insidePlugin, 'a path of an install is relative and stays inside it')

/**
 * A file of the install that names more model folders: `extra-model-paths` is ComfyUI's extra_model_paths.yaml shape,
 * `commandline-args` the `COMMANDLINE_ARGS` line of a shell or batch script, whose flags (by name without the dashes)
 * name folders relative to the install, and `json` an object whose keys hold absolute folders. `keys` maps each flag or
 * key to the folder below the one it names that holds models (empty for that folder itself), which never leaves it.
 */
const config = z.union([
  z.strictObject({ file: within, format: z.literal('extra-model-paths') }),
  z.strictObject({
    file: within,
    format: z.enum(['commandline-args', 'json']),
    keys: z.record(
      z.string().min(1),
      z.string().refine(insidePlugin, 'a folder below the one a key names is relative and stays inside it'),
    ),
  }),
])

/**
 * How to tell that a folder is the tool's install: every one of `marks` is there. The kernel looks for it at `places`
 * when they are given, as with a tool that keeps a profile in the system's settings folder, else in the places tools are
 * usually put and the folders right inside them, and in each of those also in a subfolder named one of `nested`, as
 * the portable builds keep the tool in. An install found has its `models` folders and those its `configs` name.
 */
const installs = z.strictObject({
  marks: z.array(within).min(1),
  places: z
    .array(z.strictObject({ path: place, os }))
    .min(1)
    .optional(),
  nested: z
    .array(
      z
        .string()
        .regex(/^[^\\/]+$/, 'a nested folder is one name')
        .refine((name) => name !== '.' && name !== '..', 'a nested folder is one below the install'),
    )
    .optional(),
  models: z.array(within).optional(),
  configs: z.array(config).optional(),
})

/**
 * Where another tool, such as ComfyUI, keeps model files: the folders it keeps them in when installed where it
 * installs by default, and how to find an install elsewhere (`installs`), so the library can offer to share them in
 * place and a backend for that tool can find them. `os` limits a folder to those systems; `holds` says which kinds of
 * model it keeps. `folderKinds` names, in lower case, the folders the tool keeps one kind in, such as ComfyUI's
 * loras/, by which the library tells the kind of a file it does not open wherever such a folder is.
 */
export const toolFolders = defineKind({
  schema: z
    .array(
      z
        .strictObject({
          id: z.string().regex(/^[a-z0-9-]+$/),
          name: z.string().min(1),
          tool: z.string().min(1),
          folders: z
            .array(z.strictObject({ path: place, os, holds: z.array(z.enum(kinds)).min(1) }))
            .min(1)
            .optional(),
          installs: installs.optional(),
          folderKinds: z.record(z.string().regex(/^[^A-Z\\/]+$/, 'a folder name is one name in lower case'), z.enum(kinds)).optional(),
        })
        .refine((tool) => tool.folders || tool.installs, 'a tool needs folders or how to find its install'),
    )
    .refine(uniqueIds, 'each tool needs an id of its own'),
  entries: (list) => list.map(({ id, ...data }) => ({ id, data })),
})

export type ToolFolders = z.infer<typeof toolFolders.schema>[number]
