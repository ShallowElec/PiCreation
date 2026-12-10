import type { ProjectDocument } from '@picreation/core'
import type { BackendInfo } from '@picreation/kernel/shared/api'
import { connectBlocker, PROMPT, readImage, rolesFor, socketsFor, type Role, type Socket } from '@picreation/kernel/shared/image'
import { toWorld, type Point, type Rect } from '../camera'
import { socketAt } from '../geometry'
import type { Picture } from '../layers/NodesLayer'
import type { View } from '../view'
import { landOn } from '../wires'
import { DRAFT } from './useDraft'

/** How far, in screen pixels, a picture's left edge takes a picture dropped or pasted there as an input. */
const SOCKET_REACH = 96

interface Linking {
  view: View
  doc: ProjectDocument
  backend: BackendInfo
  items: readonly Picture[]
  /** Pictures inside a folded frame, which take nothing dropped on them. */
  hidden: ReadonlyMap<string, string>
  /**
   * The card of the picture being written, whose ports take lines as a picture's do, and the document with it in it
   * (`withDraft`), which tells what may feed it; null without one.
   */
  draft: { rect: Rect; doc: ProjectDocument } | null
}

export interface Sockets {
  /**
   * The picture a line dragged to `at` (screen) lands on, and the port on its left side it snaps to: the nearest one it
   * may take, or, when it may take none, the nearest one, to say why.
   */
  landing(from: string, at: Point, clientX: number, clientY: number, rewire?: string): { target: string | null; zone: Socket }
  /**
   * The picture whose left edge `world` is at, where a picture dropped or pasted feeds it like a line, and the socket
   * it would take: from a little outside the edge to a fifth of the way in. Imported pictures take no inputs.
   */
  socketUnder(world: Point): { node: string; zone: Role } | null
}

/** Which picture, and which of its input sockets, a line or a drop lands on. */
export function useLinking({ view, doc, backend, items, hidden, draft }: Linking): Sockets {
  /** The input sockets a picture shows, by what it makes. */
  const socketsOf = (id: string) => rolesFor(readImage(doc.nodes[id])?.recipe?.output ?? 'image')

  const landing = (from: string, at: Point, clientX: number, clientY: number, rewire?: string): { target: string | null; zone: Socket } => {
    const world = toWorld(view.camera, at)
    let target = document.elementFromPoint(clientX, clientY)?.closest('[data-node]')?.getAttribute('data-node') ?? null
    if (target === from) target = null
    const cards = items
      .filter(({ node }) => node.id !== from && !hidden.has(node.id))
      .map(({ node, p, rect }) => ({ id: node.id, rect, ports: p.recipe ? socketsFor(p.recipe.output) : [] }))
    const written = draft && readImage(draft.doc.nodes[DRAFT])?.recipe
    if (draft && written) cards.push({ id: DRAFT, rect: draft.rect, ports: socketsFor(written.output) })
    const into = draft?.doc ?? doc
    return landOn(world, view.camera.z, cards, target, (id, role) => !connectBlocker(into, from, id, role, backend, rewire))
  }

  const socketUnder = (world: Point): { node: string; zone: Role } | null => {
    const z = view.camera.z
    // Near a card's port, on that port, as a dragged line snaps; elsewhere along the left edge, by height.
    const cards = items
      .filter(({ node, p }) => p.recipe && !hidden.has(node.id))
      .map(({ node, rect }) => ({ id: node.id, rect, ports: socketsOf(node.id) }))
    const { target, zone } = landOn(world, z, cards, null, (id, role) => !connectBlocker(doc, null, id, role, backend))
    // A picture dropped feeds a role; only a text gives a description.
    if (target && zone !== PROMPT) return { node: target, zone }
    const hit = items.find(({ node, p, rect }) => {
      if (!p.recipe || hidden.has(node.id)) return false
      const reach = Math.min(rect.w * 0.2, SOCKET_REACH / z)
      return world.y >= rect.y && world.y <= rect.y + rect.h && world.x >= rect.x - SOCKET_REACH / 2 / z && world.x <= rect.x + reach
    })
    if (!hit) return null
    const sockets = socketsOf(hit.node.id)
    const usable = sockets.filter((r) => !connectBlocker(doc, null, hit.node.id, r, backend))
    return { node: hit.node.id, zone: socketAt(hit.rect, world.y, usable, sockets) }
  }

  return { landing, socketUnder }
}
