import { z } from 'zod'
import { defineKind, uniqueIds } from './kind'

/**
 * Kinds of node a plugin adds to the canvas. A document stores such a node's type as `<plugin id>/<id>`, so a node whose
 * plugin is gone still names the plugin to install. `version` is that of the node's params: a plugin that changes their
 * shape bumps it and migrates older nodes.
 *
 * The canvas draws such a node in its card with the component the plugin's page module (the manifest's `ui`) exports
 * under the type's id. An id with a dash is not a JavaScript name, so the module exports it as a string, as in
 * `export { StickyNote as 'sticky-note' }`. The component gets `PluginComponentProps<{ id: string; params: Json }>`: the
 * node's id and its params. Without a page module the card says the plugin does not draw the type; with one that lacks
 * the export, it says which export is missing.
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
