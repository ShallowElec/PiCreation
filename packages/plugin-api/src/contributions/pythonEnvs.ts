import { z } from 'zod'
import { byId, defineKind, insidePlugin, uniqueIds } from './kind'

/**
 * Python environments the kernel builds for the plugin from a project in its folder, whose `uv.lock` pins every
 * package; the plugin runs its servers with the environment's Python (`context.python`) and never runs uv itself.
 */
export const pythonEnvs = defineKind({
  schema: z
    .array(
      z.strictObject({
        /** It names folders, so it stays lower case letters, digits and dashes. */
        id: z.string().regex(/^[a-z0-9-]+$/, 'an environment id is lower case letters, digits and dashes'),
        /** One of the plugin's own backends. Omit for an environment shared by all of them. */
        backend: z.string().min(1).optional(),
        /** Chinese, shown in settings, e.g. Diffusers 运行环境. */
        name: z.string().min(1),
        /** What it holds and about how big it is, e.g. PyTorch 与 diffusers，约 5.5 GB. */
        note: z.string().min(1).optional(),
        /** About how many bytes building it downloads, which a starter plan tells before it starts. */
        bytes: z.number().positive().optional(),
        /** The folder with pyproject.toml and uv.lock. */
        project: z.string().min(1).refine(insidePlugin, 'a Python project must be inside the plugin folder'),
        /** The major and minor version the lock is installed for. */
        python: z.string().regex(/^\d+\.\d+$/, 'a Python version such as 3.12'),
        /** The project offers PyTorch builds as extras (cu130, cu128, cu126, cpu); the one this machine runs is installed. */
        torch: z.boolean(),
      }),
    )
    .refine(uniqueIds, 'each Python environment needs an id of its own'),
  entries: byId,
})
