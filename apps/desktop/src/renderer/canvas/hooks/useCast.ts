import { castOf, readImage, settingsFor, type CastMember } from '@picreation/kernel/shared/image'
import { useMemo } from 'react'
import { useStore, type Store } from '../../store'

/** The settings card `id` is made with and which of their pictures go along (`castOf`); redrawn for only when they change. */
export function useCast(store: Store, id: string): readonly CastMember[] {
  const key = useStore(store, ({ doc, backend }) => {
    const recipe = readImage(doc.nodes[id])?.recipe
    return recipe && settingsFor(doc, id, recipe).length ? JSON.stringify(castOf(doc, id, recipe, backend)) : '[]'
  })
  return useMemo(() => JSON.parse(key) as CastMember[], [key])
}
