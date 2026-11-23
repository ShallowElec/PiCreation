/** Commands the app adds to the core's: edits to a picture that only make sense for image nodes. */
import { CommandError, defineCommand } from '@picreation/core'
import { z } from 'zod'
import { readImage } from '../shared/image'

/**
 * Changes some fields of a picture's recipe and keeps the rest as they are in main's document, so two quick edits made
 * from the page's slightly older copy never undo each other.
 */
const setRecipe = defineCommand({
  id: 'image.setRecipe',
  title: 'Change recipe',
  effect: 'edit',
  args: z.strictObject({ id: z.string(), recipe: z.record(z.string(), z.json()), name: z.string().optional() }),
  run(tx, { id, recipe, name }) {
    const node = tx.node(id)
    const p = readImage(node)
    if (!p?.recipe) throw new CommandError('this picture has no recipe')
    tx.put('nodes', { ...node, params: { ...node.params, recipe: { ...p.recipe, ...recipe }, ...(name === undefined ? {} : { name }) } })
  },
})

export const appCommands = [setRecipe]
