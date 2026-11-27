/**
 * What the page shows of each kind of contribution, read from the one contributions index the kernel pushes (the
 * store's `contributions`), so no list of the app's or a plugin's entries is kept anywhere else. Every `when` the page
 * tests, a key's or a menu entry's, is tested against the one context `whenContext` makes.
 */
import { stepKind, when, type WhenContext } from '@picreation/plugin-api'
import { useEffect, useMemo, useState } from 'react'
import type { Contribution } from '@picreation/kernel/shared/api'
import type { SiteShellRule } from '@picreation/kernel/shared/sites'
import { reason } from './actions/commands'
import { api } from './bridge'
import { keymapOf, type KeyBinding } from './keymap'
import { useStore, type Focus, type Store } from './store'

/**
 * The context keys: `canvas` alone or with `selection` and `edit` (and `mask` while a mask step is chosen), or `review`,
 * `depth` or `library` instead of it; `downloads` while there are any.
 */
export function whenContext(focus: Focus, downloads: boolean): WhenContext {
  const mode = focus.review
    ? { review: true }
    : focus.depth
      ? { depth: true }
      : focus.library
        ? { library: true }
        : { canvas: true, selection: focus.selection, edit: focus.edit, mask: focus.mask }
  return { ...mode, downloads }
}

/** The context as the page is now. */
export function useWhenContext(store: Store): WhenContext {
  const focus = useStore(store, (s) => s.focus)
  const downloads = useStore(store, (s) => s.downloads.downloads.length > 0)
  return useMemo(() => whenContext(focus, downloads), [focus, downloads])
}

const orderOf = (e: Contribution) => ('order' in e.data && e.data.order !== undefined ? e.data.order : Infinity)

/** The entries of plugins turned on whose `when` holds in `context`, by `order`; those without one after, as listed. */
export function visible<E extends Contribution>(entries: readonly E[], context: WhenContext): E[] {
  return entries
    .filter((e) => e.enabled && when('when' in e.data ? e.data.when : undefined).test(context))
    .map((e, i) => ({ e, i }))
    .sort((a, b) => orderOf(a.e) - orderOf(b.e) || a.i - b.i)
    .map(({ e }) => e)
}

/**
 * The commands of `menu`'s entries shown in `context`, in the entries' order. An entry shows only while both its own
 * `when` and its command's hold, as the command's keys work only then.
 */
export function menuOf(entries: readonly Contribution[], menu: string, context: WhenContext): Contribution<'commands'>[] {
  const commands = new Map(entries.flatMap((e) => (e.kind === 'commands' && e.enabled ? [[`${e.plugin} ${e.id}`, e] as const] : [])))
  const shown = visible(
    entries.filter((e): e is Contribution<'menus'> => e.kind === 'menus' && e.data.menu === menu),
    context,
  )
  return shown.flatMap((e) => {
    const command = commands.get(`${e.plugin} ${e.data.command}`)
    return command && when(command.data.when).test(context) ? [command] : []
  })
}

/** The commands of `menu` the page shows now, as `menuOf` picks them. */
export function useMenu(store: Store, menu: string): Contribution<'commands'>[] {
  const { entries } = useStore(store, (s) => s.contributions)
  const context = useWhenContext(store)
  return useMemo(() => menuOf(entries, menu, context), [entries, menu, context])
}

/** The edit steps of every plugin found, turned on or off, by the kind a stored step names (`<plugin>:<step>`). */
export const editStepsOf = (entries: readonly Contribution[]): ReadonlyMap<string, Contribution<'editSteps'>> =>
  new Map(entries.flatMap((e) => (e.kind === 'editSteps' ? [[stepKind(e.plugin, e.id), e] as const] : [])))

/** The edit steps as `editStepsOf` gives them, made again only when the index changes. */
export function useEditSteps(store: Store): ReadonlyMap<string, Contribution<'editSteps'>> {
  const { entries } = useStore(store, (s) => s.contributions)
  return useMemo(() => editStepsOf(entries), [entries])
}

/** The merged key table, made again only when the index changes. */
export function useKeymap(store: Store): KeyBinding[] {
  const { entries } = useStore(store, (s) => s.contributions)
  return useMemo(() => keymapOf(entries), [entries])
}

/**
 * The model sites of the plugins turned on. The index names only each site's rule file, which the kernel reads and
 * checks, so the rules come from the kernel, read again whenever the index changes. Null until they are in; `problem`
 * says why they could not be read.
 */
export function useSiteRules(store: Store): { rules: SiteShellRule[] | null; problem?: string } {
  const { entries } = useStore(store, (s) => s.contributions)
  const [read, setRead] = useState<{ rules: SiteShellRule[] | null; problem?: string }>({ rules: null })
  useEffect(() => {
    let current = true
    api.siteRules().then(
      (rules) => current && setRead({ rules }),
      (error: unknown) => current && setRead({ rules: null, problem: reason(error) }),
    )
    return () => {
      current = false
    }
  }, [entries])
  return read
}
