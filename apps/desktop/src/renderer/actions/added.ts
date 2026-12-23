/**
 * Texts and notes this page added that the document does not have yet: each stands on the canvas at once, as if it were
 * there, so that its field takes what is typed next (`actions/text.ts` asks the kernel for them).
 */
import type { NodeRecord, ProjectDocument } from '@picreation/core'
import type { Refusal } from './commands'

export interface Added {
  /**
   * What it goes by on this page until the kernel has made it. Its card is told by this after too, so that its field
   * stays the one typed in, with the caret and a word half composed in it.
   */
  key: string
  /** What asks the kernel for it. */
  asks: { command: string; args: unknown; id: string }
  /** The node the kernel made of it. */
  id?: string
  /** The node as its card shows it, until the document has it with the words written before then. */
  node?: NodeRecord | undefined
  /** Why the kernel did not make it, or take those words, and what asks again. */
  notMade?: (Refusal & { retry(): void }) | undefined
}

/** `doc` with what was `added` to it here as its cards show it. */
export function withAdded(doc: ProjectDocument, added: readonly Added[]): ProjectDocument {
  const nodes = added.flatMap(({ id, node }) => {
    const made = id === undefined ? node : doc.nodes[id]
    return node && made ? [[made.id, { ...made, params: node.params }] as const] : []
  })
  return nodes.length ? { ...doc, nodes: { ...doc.nodes, ...Object.fromEntries(nodes) } } : doc
}

/** What the card of node `id` is told by on this page, whichever way the node came to be. */
export const cardKey = (added: readonly Added[], id: string): string => added.find((a) => a.id === id)?.key ?? id

/** `ids` with what was `added` by the ids the kernel gave it, once it did. */
export function named(ids: ReadonlySet<string>, added: readonly Added[]): ReadonlySet<string> {
  const made = new Map(added.flatMap(({ key, id }) => (id === undefined ? [] : [[key, id] as const])))
  return [...ids].some((id) => made.has(id)) ? new Set([...ids].map((id) => made.get(id) ?? id)) : ids
}
