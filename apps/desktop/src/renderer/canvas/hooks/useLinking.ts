import type { ProjectDocument } from '@picreation/core'
import type { BackendInfo } from '@picreation/kernel/shared/api'
import { connectBlocker, modelInputs, PROMPT, readImage, roles, type Role, type Socket } from '@picreation/kernel/shared/image'
import { readText } from '@picreation/kernel/shared/text'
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

export interface PictureDrop {
  node: string
  zone: Role
  choose?: boolean
}

export interface Sockets {
  landing(
    from: string,
    at: Point,
    clientX: number,
    clientY: number,
    rewire?: string,
  ): { target: string | null; zone: Socket; choose: boolean }
  /** A file drag can hit the whole card. A paste without a pointer only feeds a card at its left edge. */
  socketUnder(world: Point, clientX?: number, clientY?: number): PictureDrop | null
}

/** A named target wins over proximity. An unnamed drop between two targets needs a choice, even on a small card. */
export function useLinking({ view, doc, backend, items, hidden, draft }: Linking): Sockets {
  const into = draft?.doc ?? doc

  function hit(world: Point, from: string | null, clientX?: number, clientY?: number, rewire?: string) {
    const el = clientX !== undefined && clientY !== undefined ? document.elementFromPoint(clientX, clientY) : null
    const over = el?.closest('[data-node]')?.getAttribute('data-node')
    const text = from !== null && !!readText(into.nodes[from])
    const z = view.camera.z
    const candidate = (id: string, rect: Rect) => {
      const recipe = readImage(into.nodes[id])?.recipe
      if (!recipe) return null
      if (text) return { target: id, zone: PROMPT, choose: false } as const
      const options = modelInputs(backend, recipe.model, recipe.output).images.map((i) => i.role)
      const named = el?.closest('[data-port-in]')?.getAttribute('data-port-in')
      const explicit = options.find((r) => r === named)
      const usable = options.filter((r) => !connectBlocker(into, from, id, r, backend, rewire))
      const zone = explicit ?? socketAt(rect, world.y, usable, options)
      return { target: id, zone, choose: !explicit && usable.length > 1 }
    }
    if (over && over !== from && !hidden.has(over)) {
      const rect = over === DRAFT ? draft?.rect : items.find((i) => i.node.id === over)?.rect
      if (rect) {
        const card = candidate(over, rect)
        if (card) return card
        // Dropping a file on a standalone asset still imports the file alongside it.
        if (from !== null) return { target: over, zone: text ? PROMPT : ('reference' as Socket), choose: false }
      }
    }
    // Keep the forgiving reach just outside the left edge, without snapping to a different card through this one.
    if (over) return null
    const near = items
      .filter(({ node, p, rect }) => p.recipe && node.id !== from && !hidden.has(node.id) && Math.abs(rect.x - world.x) <= SOCKET_REACH / z)
      .map(({ node, rect }) => ({ id: node.id, rect }))
    if (draft && from !== DRAFT) near.push({ id: DRAFT, rect: draft.rect })
    if (from === null) {
      const atEdge = near.find(
        ({ rect }) =>
          world.y >= rect.y &&
          world.y <= rect.y + rect.h &&
          world.x >= rect.x - SOCKET_REACH / 2 / z &&
          world.x <= rect.x + Math.min(rect.w * 0.2, SOCKET_REACH / z),
      )
      return atEdge ? candidate(atEdge.id, atEdge.rect) : null
    }
    const cards = near.map((card) => ({ ...card, ports: text ? ([PROMPT] as const) : roles }))
    const snap = landOn(world, z, cards, null, (id, role) => !connectBlocker(into, from, id, role, backend, rewire))
    const card = near.find((item) => item.id === snap.target)
    return card ? candidate(card.id, card.rect) : null
  }

  const landing: Sockets['landing'] = (from, at, x, y, rewire) =>
    hit(toWorld(view.camera, at), from, x, y, rewire) ?? { target: null, zone: 'reference', choose: false }

  const socketUnder: Sockets['socketUnder'] = (world, x, y) => {
    const result = hit(world, null, x, y)
    return result && result.zone !== PROMPT ? { node: result.target, zone: result.zone, choose: result.choose } : null
  }

  return { landing, socketUnder }
}
