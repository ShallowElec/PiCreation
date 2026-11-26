/**
 * What the page shows of each kind of contribution, read from the one contributions index the kernel pushes (the
 * store's `contributions`), so no list of the app's or a plugin's entries is kept anywhere else.
 */
import { when, type Kind, type WhenContext } from '@picreation/plugin-api'
import { useMemo } from 'react'
import type { Contribution } from '@picreation/kernel/shared/api'
import { keymapOf, type KeyBinding } from './keymap'
import { useStore, type Store } from './store'

const orderOf = (e: Contribution) => ('order' in e.data && e.data.order !== undefined ? e.data.order : Infinity)

/** The entries of plugins turned on whose `when` holds in `context`, by `order`; those without one after, as listed. */
export function visible<E extends Contribution>(entries: readonly E[], context: WhenContext): E[] {
  return entries
    .filter((e) => e.enabled && when('when' in e.data ? e.data.when : undefined).test(context))
    .map((e, i) => ({ e, i }))
    .sort((a, b) => orderOf(a.e) - orderOf(b.e) || a.i - b.i)
    .map(({ e }) => e)
}

/** The entries of `kind` the page shows in `context`, as `visible` picks them. */
export function useRegistry<K extends Kind>(store: Store, kind: K, context: WhenContext = {}): Contribution<K>[] {
  const { entries } = useStore(store, (s) => s.contributions)
  return visible(
    entries.filter((e): e is Contribution<K> => e.kind === kind),
    context,
  )
}

/** The merged key table, made again only when the index changes. */
export function useKeymap(store: Store): KeyBinding[] {
  const { entries } = useStore(store, (s) => s.contributions)
  return useMemo(() => keymapOf(entries), [entries])
}
