/**
 * What each page is looking at, as it reports it, and what the kernel may ask a page to show. The kernel's side is
 * `../views.ts`; the page's is `renderer/canvas/viewReport.ts`.
 */
import { z } from 'zod'
import type { TokenRequest } from './admin'
import { openedSchema } from './film'
import { boxSchema } from './finish'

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
  /** Present only in the film editor. Like the playhead, both ends of a marked range are absolute cut frames. */
  cut: z
    .strictObject({
      episodeId: z.string().min(1),
      cutId: z.string().min(1),
      frame: z.int().nonnegative(),
      selectedIds: z.array(z.string().min(1)),
      /** On the displayed frame, normalized to the programme picture without the monitor's letterbox. */
      box: boxSchema.optional(),
      range: z
        .strictObject({ start: z.int().nonnegative(), end: z.int().positive() })
        .refine(({ start, end }) => start < end)
        .optional(),
    })
    .optional(),
  /** A shell-only hint needs a desktop window, not a browser on the same account. */
  shell: z.enum(['local', 'server']).optional(),
  /** Whether the page's window has the keyboard focus. */
  focused: z.boolean(),
})

export type ClientView = z.infer<typeof clientViewSchema>

/** Only navigation goes over this channel. A page never runs a command by name or gets the arguments of a privileged call. */
export type CanvasTarget =
  | { kind: 'focus'; nodes: string[]; recommend?: true }
  | { kind: 'compare'; nodes: string[] }
  | {
      kind: 'select' | 'review' | 'reviewGrid' | 'reviewLikedOnly' | 'inspector' | 'editPicture' | 'openDepth' | 'sweep'
      nodes: string[]
    }
  | { kind: 'fitAll' }
  | { kind: 'selectAll' }
  | { kind: 'onlyLiked' }
  | { kind: 'compareStep' }
  | { kind: 'search'; query: string }
  | { kind: 'savedView'; id: string }
  | { kind: 'focusCard'; index: number }

/** Only the page that submits the form can show the one-time result. A hint contains no credential. */
export type PersonalForm =
  | ({ kind: 'token' } & Pick<TokenRequest, 'name' | 'scopes' | 'ttlMs' | 'limits'>)
  | { kind: 'invite'; name: string }
  | { kind: 'reinvite'; member: string }

export const needsPersonalForm = (id: string) =>
  id === 'tokens.create' || id === 'agentTokens.create' || id === 'members.invite' || id === 'members.reinvite'

export type ViewTarget =
  | CanvasTarget
  | {
      kind: 'place'
      place: 'models' | 'engines' | 'plugins' | 'activity' | 'settings' | 'members' | 'servers'
      section?: string
      setting?: string
      plugin?: string
      search?: string
      entry?: string
      row?: string
      form?: PersonalForm
    }
  | { kind: 'reveal' }
  | { kind: 'importRecipes' }
  | { kind: 'shares' }
  /** A prepared file of this project. Only a press by the person opens the download. */
  | { kind: 'layerDownload'; id: string }
  | { kind: 'agent'; draft: string }
  | { kind: 'external'; url: string }

/** A suggestion to one page of the agent's person. Only that page knows whether it still follows `agent` (`AgentAtWork.id`). */
export interface ViewCommand {
  client: string
  account: string
  agent: string
  name?: string
  title: string
  /** Even while following, the person has to press first. */
  manual: boolean
  target: ViewTarget
}
