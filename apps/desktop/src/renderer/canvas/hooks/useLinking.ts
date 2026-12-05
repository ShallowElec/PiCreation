import type { ProjectDocument } from '@picreation/core'
import type { BackendInfo } from '@picreation/kernel/shared/api'
import { connectBlocker, readImage, rolesFor, type Role } from '@picreation/kernel/shared/image'
import { toWorld, type Point, type Rect } from '../camera'
import { socketAt } from '../geometry'
import type { Picture } from '../layers/NodesLayer'
import type { View } from '../view'
import { landOn } from '../wires'

/** How close, in screen pixels, a dragged line has to come to a picture to land on it: as far as its sockets reach. */
const SNAP = 88
/** How far, in screen pixels, a picture's left edge takes a picture dropped or pasted there as an input. */
const SOCKET_REACH = 96

/** Distance from `p` to the nearest point of `r`, 0 inside it. */
const distance = (r: Rect, p: Point) => Math.hypot(Math.max(r.x - p.x, 0, p.x - r.x - r.w), Math.max(r.y - p.y, 0, p.y - r.y - r.h))

interface Linking {
  view: View
  doc: ProjectDocument
  backend: BackendInfo
  items: readonly Picture[]
  byId: ReadonlyMap<string, Picture>
  /** Pictures inside a folded frame, which take nothing dropped on them. */
  hidden: ReadonlyMap<string, string>
  /** The 2D canvas is on, whose cards take a line on the ports along their left side. */
  ports: boolean
}

export interface Sockets {
  /**
   * The picture a line dragged to `at` (screen) lands on, and the socket on its left edge it snaps to: the nearest one
   * it may take, or, when it may take none, the nearest one, to say why.
   */
  landing(from: string, at: Point, clientX: number, clientY: number, rewire?: string): { target: string | null; zone: Role }
  /**
   * The picture whose left edge `world` is at, where a picture dropped or pasted feeds it like a line, and the socket
   * it would take: from a little outside the edge to a fifth of the way in. Imported pictures take no inputs.
   */
  socketUnder(world: Point): { node: string; zone: Role } | null
}

/** Which picture, and which of its input sockets, a line or a drop lands on. */
export function useLinking({ view, doc, backend, items, byId, hidden, ports }: Linking): Sockets {
  /** The input sockets a picture shows, by what it makes. */
  const socketsOf = (id: string) => rolesFor(readImage(doc.nodes[id])?.recipe?.output ?? 'image')

  const landing = (from: string, at: Point, clientX: number, clientY: number, rewire?: string): { target: string | null; zone: Role } => {
    const world = toWorld(view.camera, at)
    let target = document.elementFromPoint(clientX, clientY)?.closest('[data-node]')?.getAttribute('data-node') ?? null
    if (target === from) target = null
    if (ports) {
      const cards = items
        .filter(({ node }) => node.id !== from && !hidden.has(node.id))
        .map(({ node, p, rect }) => ({ id: node.id, rect, ports: p.recipe ? rolesFor(p.recipe.output) : [] }))
      return landOn(world, view.camera.z, cards, target, (id, role) => !connectBlocker(doc, from, id, role, backend, rewire))
    }
    if (!target) {
      const near = items
        .filter((i) => i.node.id !== from)
        .map((i) => ({ id: i.node.id, d: distance(i.rect, world) }))
        .sort((a, b) => a.d - b.d)[0]
      if (near && near.d * view.camera.z <= SNAP) target = near.id
    }
    const rect = target ? byId.get(target)?.rect : undefined
    if (!target || !rect) return { target, zone: 'reference' }
    const sockets = socketsOf(target)
    const usable = sockets.filter((r) => !connectBlocker(doc, from, target, r, backend, rewire))
    return { target, zone: socketAt(rect, world.y, usable, sockets) }
  }

  const socketUnder = (world: Point): { node: string; zone: Role } | null => {
    const z = view.camera.z
    if (ports) {
      // Near a card's port, on that port, as a dragged line snaps; elsewhere along the left edge, as on the old canvas.
      const cards = items
        .filter(({ node, p }) => p.recipe && !hidden.has(node.id))
        .map(({ node, rect }) => ({ id: node.id, rect, ports: socketsOf(node.id) }))
      const { target, zone } = landOn(world, z, cards, null, (id, role) => !connectBlocker(doc, null, id, role, backend))
      if (target) return { node: target, zone }
    }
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
