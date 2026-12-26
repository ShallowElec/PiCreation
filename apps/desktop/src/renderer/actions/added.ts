/**
 * Texts and notes this page added that the document does not have yet: each stands on the canvas at once, as if it were
 * there, so that its field takes what is typed next (`actions/text.ts` asks the kernel for them).
 */
import type { NodeRecord, ProjectDocument } from '@picreation/core'
import { cardRects } from '@picreation/kernel/shared/image'
import type { Worded } from '@picreation/kernel/shared/reason'
import { readWords } from '@picreation/kernel/shared/text'
import { draftRect } from '../canvas/geometry'
import type { State, Store } from '../store'

/** When the person asked for something that takes a while to come to the canvas. */
export interface Begun {
  /** Its place among all they asked for so. */
  order: number
  /** Their newest step then (`History.undoRev`), or since, where what they had asked for before came to it (`came`). */
  since: number | undefined
}

let begun = 0
export const begin = ({ state }: Store): Begun => ({ order: ++begun, since: state.history.undoRev })

/** What was asked for as `begun` has come: what the person asked for after it is newer than that step. */
export function came(store: Store, { order }: Begun): void {
  const since = store.state.history.undoRev
  const newer = <T extends { begun?: Begun | undefined }>(a: T): T =>
    a.begun && a.begun.order > order ? { ...a, begun: { ...a.begun, since } } : a
  store.set({ arriving: store.state.arriving.map(newer), added: store.state.added.map(newer) })
}

export interface Added {
  /**
   * What it goes by on this page until the kernel has made it. Its card is told by this after too, so that its field
   * stays the one typed in, with the caret and a word half composed in it.
   */
  key: string
  /** What asked the kernel for it; none before its turn, nor once the kernel refused that. */
  asks?: { command: string; args: unknown; id: string } | undefined
  /** The picture it was added to describe, which its line tells once it is made. */
  feeds?: string | undefined
  /** None on one brought back (`keepStart`), whose words are waited for all the same. */
  begun?: Begun | undefined
  /** Its name, once it was closed before the kernel had made it: no card shows it, and it is taken off again once made. */
  closing?: string | undefined
  /** The node the kernel made of it. */
  id?: string
  /** The node as its card shows it, until the kernel has made it or, of one brought back, its words are to be sent. */
  node?: NodeRecord | undefined
  /** Why the kernel did not make it, or that its words were left behind, and what asks again. */
  notMade?: (Worded & { retry(): void }) | undefined
}

/** The cards being added here depend only on the nodes: wiring them need not lay them out again. */
export function withAddedNodes(nodes: ProjectDocument['nodes'], added: readonly Added[]): ProjectDocument['nodes'] {
  if (!added.length) return nodes
  const changes = added.flatMap(({ id, node }) => {
    const made = id === undefined ? node : nodes[id]
    return node && made ? [[made.id, { ...made, params: node.params }] as const] : []
  })
  return changes.length ? { ...nodes, ...Object.fromEntries(changes) } : nodes
}

/** `doc` with what was `added` to it here as its cards show it. */
export function withAdded(doc: ProjectDocument, added: readonly Added[]): ProjectDocument {
  const nodes = withAddedNodes(doc.nodes, added)
  return nodes === doc.nodes ? doc : { ...doc, nodes }
}

/**
 * Where the cards on the canvas are (`cardRects`), with those of what is being added, made or brought in, so new ones can
 * be placed clear of them.
 */
export const allRects = ({ state: { doc, added, making, arriving } }: Store) => [
  ...cardRects(withAdded(doc, added)),
  ...making.map(draftRect),
  ...arriving.map((a) => a.rect),
]

/**
 * The texts added here that cards `ids`, or cards those feed, are made with and that the kernel has yet to make, or has
 * none of the words of: made now, the pictures would go without them. So they would with one closed, which may have taken
 * another's place.
 */
export function awaitedBy({ doc, added }: Pick<State, 'doc' | 'added'>, ids: readonly string[]): readonly Added[] {
  const feeding = Object.values(doc.edges).flatMap(({ from, to }) => (ids.includes(to.node) ? from.node : []))
  return added.filter(({ id, feeds = '', node, closing }) =>
    id === undefined
      ? ids.includes(feeds) && (!!closing || !!readWords(node)?.text.trim())
      : !!node && (ids.includes(id) || feeding.includes(id)),
  )
}

/** What the card of node `id` is told by on this page, whichever way the node came to be. */
export const cardKey = (added: readonly Added[], id: string): string => added.find((a) => a.id === id)?.key ?? id

/** `ids` with what was `added` by the ids the kernel gave it, once it did. */
export function named(ids: ReadonlySet<string>, added: readonly Added[]): ReadonlySet<string> {
  const made = new Map(added.flatMap(({ key, id }) => (id === undefined ? [] : [[key, id] as const])))
  return [...ids].some((id) => made.has(id)) ? new Set([...ids].map((id) => made.get(id) ?? id)) : ids
}
