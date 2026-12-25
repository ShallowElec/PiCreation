/**
 * What each page is looking at, as it reports it, and what the kernel may ask a page to show. The kernel's side is
 * `../views.ts`; the page's is `renderer/canvas/viewReport.ts`.
 */
import { z } from 'zod'
import { openedSchema } from './film'

const finite = z.number().refine(Number.isFinite)

/** One page's view: the part of the world in its window (world units), the camera's zoom, what is selected and open. */
export const clientViewSchema = z.strictObject({
  viewport: z.strictObject({ x: finite, y: finite, width: finite.min(0), height: finite.min(0), zoom: finite.positive() }),
  /**
   * The part of `viewport` nothing floats over (world units): clear of the tool rail, the bars, the inspector, the zoom
   * pill, the minimap and the Agent's line. What an agent adds goes there, so none of it lands under them.
   */
  free: z.strictObject({ x: finite, y: finite, width: finite.min(0), height: finite.min(0) }).optional(),
  selection: z.array(z.string()),
  /** The picture open in depth. */
  open: z.string().optional(),
  /** The episode and the cuts open, whichever workspace the page shows. */
  film: openedSchema.optional(),
  /** Whether the page's window has the keyboard focus. */
  focused: z.boolean(),
})

export type ClientView = z.infer<typeof clientViewSchema>

/** Sent to the page `client`: glide its camera to fit `nodes`, or compare those of them that have pictures. */
export interface ViewCommand {
  client: string
  kind: 'focus' | 'compare'
  nodes: string[]
}
