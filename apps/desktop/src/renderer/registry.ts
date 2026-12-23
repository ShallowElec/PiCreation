/**
 * What the page shows of each kind of contribution, read from the one contributions index the kernel pushes (the
 * store's `contributions`), so no list of the app's or a plugin's entries is kept anywhere else. Every `when` the page
 * tests, a key's or a menu entry's, is tested against the one context `whenContext` makes.
 */
import { stepKind, when, type WhenContext } from '@picreation/plugin-api'
import { useEffect, useMemo, useState } from 'react'
import type { Contribution } from '@picreation/kernel/shared/api'
import type { AppCommand } from '@picreation/kernel/shared/appContributions'
import type { StepFields } from '@picreation/kernel/shared/exported'
import { SCOPES, type Scope } from '@picreation/kernel/shared/auth'
import { APP } from '@picreation/kernel/shared/nodeTypes'
import type { SiteShellRule } from '@picreation/kernel/shared/sites'
import { reason } from './actions/commands'
import { api } from './bridge'
import { chordText, keymapOf, withKeys, type KeyBinding } from './keymap'
import { useStore, type Focus, type State, type Store } from './store'

/** What the page is, beside what the canvas is in: whether there are downloads, its token's scopes, who else is there. */
export interface PageContext {
  downloads: boolean
  scopes: readonly Scope[]
  /** Someone other than the page's holder has a page open on the project. */
  others: boolean
}

/**
 * The context keys: `canvas` alone or with `selection` and `edit` (and `mask` while a mask step is chosen), `depth` with
 * `edit` while a picture's page shows it in 3D, or `review` or `library` instead of them; `downloads` while there are
 * any; `scope.<scope>` for each scope the page's token holds; `presence` while someone else is there.
 */
export function whenContext(focus: Omit<Focus, 'comparing'>, page: PageContext): WhenContext {
  const mode = focus.review
    ? { review: true }
    : focus.depth
      ? { depth: true, edit: focus.edit }
      : focus.library
        ? { library: true }
        : { canvas: true, selection: focus.selection, edit: focus.edit, mask: focus.mask }
  const scopes = Object.fromEntries(page.scopes.map((scope) => [`scope.${scope}`, true]))
  return { ...mode, downloads: page.downloads, ...scopes, presence: page.others }
}

/**
 * Every context a page whose token holds every scope can be in: each focus, with and without downloads and others. Two
 * bindings of one chord conflict when both hold in one of them (keymap.ts `holderOf`).
 */
export const EVERY_CONTEXT: readonly WhenContext[] = Array.from({ length: 256 }, (_, n) =>
  whenContext(
    { depth: !!(n & 1), library: !!(n & 2), selection: !!(n & 4), edit: !!(n & 8), mask: !!(n & 16), review: !!(n & 32) },
    { downloads: !!(n & 64), scopes: SCOPES, others: !!(n & 128) },
  ),
)

/** Whether someone other than the page's holder has a page open: the list has each principal once, the holder too. */
const othersThere = (state: State): boolean => state.clients.length > 1

/** The context as the page is now. */
export function useWhenContext(store: Store): WhenContext {
  const focus = useStore(store, (s) => s.focus)
  const downloads = useStore(store, (s) => s.downloads.downloads.length > 0)
  const scopes = useStore(store, (s) => s.principal.scopes)
  const others = useStore(store, othersThere)
  return useMemo(() => whenContext(focus, { downloads, scopes, others }), [focus, downloads, scopes, others])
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
const editStepsOf = (entries: readonly Contribution[]): ReadonlyMap<string, Contribution<'editSteps'>> =>
  new Map(entries.flatMap((e) => (e.kind === 'editSteps' ? [[stepKind(e.plugin, e.id), e] as const] : [])))

/** What each edit step kind declares of its settings, as an export reads them (`StepFields`). */
export function stepFieldsOf(entries: readonly Contribution[]): StepFields {
  const steps = editStepsOf(entries)
  return (kind) => steps.get(kind)?.data
}

/** The edit steps as `editStepsOf` gives them, made again only when the index changes. */
export function useEditSteps(store: Store): ReadonlyMap<string, Contribution<'editSteps'>> {
  const { entries } = useStore(store, (s) => s.contributions)
  return useMemo(() => editStepsOf(entries), [entries])
}

/** The merged key table with the user's own chords, made again only when the index or those change. */
export function useKeymap(store: Store): KeyBinding[] {
  const { entries } = useStore(store, (s) => s.contributions)
  const keys = useStore(store, (s) => s.preferences.keys)
  return useMemo(() => withKeys(keymapOf(entries), keys), [entries, keys])
}

/** The shortcut of one of the app's commands as its hints write it, from the key table; empty if it has none. */
export function useKeyOf(store: Store): (command: AppCommand) => string {
  const keymap = useKeymap(store)
  return (command) => {
    const chord = keymap.find((b) => b.plugin === APP && b.command === command)?.keys[0]
    return chord ? chordText(chord) : ''
  }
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
