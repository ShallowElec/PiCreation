import { z } from 'zod'
import { whenSchema } from '../when'
import { byPlace, defineKind, localId } from './kind'

/**
 * Keys that run one of the plugin's own commands. `keys` are chords such as `Mod+Shift+K` (Mod is ⌘ on a Mac and Ctrl
 * elsewhere), any of which runs it. Where two bindings share a chord, the one whose `when` names the narrower active
 * mode wins (edit, then depth or library, then selection, then canvas, then any other key), and between equal modes
 * the higher `priority`.
 */
export const keybindings = defineKind({
  schema: z.array(
    z.strictObject({
      command: localId,
      keys: z.array(z.string().regex(/^((Mod|Shift|Alt)\+)*.+$/, 'a chord is modifiers then a key, joined by +')).min(1),
      when: whenSchema.optional(),
      priority: z.int().optional(),
    }),
  ),
  entries: byPlace,
})
