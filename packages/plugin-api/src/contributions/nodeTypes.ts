import { z } from 'zod'
import { defineKind, uniqueIds } from './kind'

/**
 * Kinds of node a plugin adds to the canvas. A document stores such a node's type as `<plugin id>/<id>`, so a node whose
 * plugin is gone still names the plugin to install. `version` is that of the node's params: a plugin that changes their
 * shape bumps it and migrates older nodes.
 */
export const nodeTypes = defineKind({
  schema: z
    .array(
      z.strictObject({
        id: z.string().regex(/^[a-z0-9-]+$/, 'a node type id is lower case letters, digits and dashes'),
        /** Chinese, shown on the node's card. */
        name: z.string().min(1),
        version: z.int().min(1),
      }),
    )
    .refine(uniqueIds, 'each node type needs an id of its own'),
  entries: (list) => list.map(({ id, ...data }) => ({ id, data })),
})
