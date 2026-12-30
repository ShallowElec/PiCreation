/**
 * What is open beside a page of a film: at its left 设定与素材, what is brought in, and at its right what is selected.
 * Each page keeps its own. A window under 1200 px has room for one, so opening one there closes the other, and of two that
 * were open as it got narrower the right one stays. And what is typed there, which outlives the panel it is typed in.
 */
import { isCramped, useCramped } from './narrow'
import { useStore, type State, type Store } from './store'

export type Side = 'left' | 'right'

/** Until the person closes it, 分镜 and 剪辑 show what is selected. */
const opensWithRight = ({ workspace }: State) => workspace === 'board' || workspace === 'edit'

const asked = (state: State): Record<Side, boolean> => ({
  left: false,
  right: opensWithRight(state),
  ...state.panels[state.workspace],
  // A picture's page is on 画布, and its panel folds as the canvas's own does.
  ...(state.edited && { right: !state.inspectorFolded }),
})

/** Whether the panel at `side` of the page shows in the window as it is. */
export function hasPanel(state: State, side: Side, cramped: () => boolean = isCramped): boolean {
  const { left, right } = asked(state)
  return side === 'right' ? right : left && !(right && cramped())
}

/** The same, for what is drawn: it follows the window too. */
export function usePanel(store: Store, side: Side): boolean {
  const cramped = useCramped()
  return useStore(store, (s) => hasPanel(s, side, () => cramped))
}

export function openPanel(store: Store, side: Side, open: boolean): void {
  const { state } = store
  const other = open && isCramped() ? { [side === 'left' ? 'right' : 'left']: false } : {}
  const sides = { ...asked(state), ...other, [side]: open }
  // Left with its panel open, a picture's page leaves none open on the canvas.
  const kept = state.edited ? { ...sides, right: false } : sides
  store.set({ panels: { ...state.panels, [state.workspace]: kept }, ...(state.edited && { inspectorFolded: !sides.right }) })
}

/**
 * What the person typed at `name`, as a comment or a scene pasted in, `none` until they do, and how to set it. The store
 * has it, not the panel, which one key closes: it stays until it is sent, or the person takes it away.
 */
export function useUnsent<T>(store: Store, name: string, none: T): [T, (next: T | ((now: T) => T)) => void] {
  const typed = useStore(store, (s) => (s.unsent[name] ?? none) as T)
  const set = (next: T | ((now: T) => T)) => {
    const { [name]: now = none, ...others } = store.state.unsent
    const value = typeof next === 'function' ? (next as (now: T) => T)(now as T) : next
    store.set({ unsent: value === none ? others : { ...others, [name]: value } })
  }
  return [typed, set]
}

/** What the person changed of an item in a form and did not save: the item as they began, and the fields that differ. */
interface Form<T> {
  from: T
  typed: Partial<T>
}

/**
 * The forms kept at `name`, by the ids of their items. The fields the person did not change are the project's, so they
 * show, and are saved, as it has them by then, whoever changed them since; a form with nothing changed is not kept. Each
 * has a place of its own in `unsent`, so two windows that change two items keep both.
 */
export function useForms<T extends object>(store: Store, name: string) {
  const unsent = useStore(store, (s) => s.unsent)
  const place = (id: string) => `${name} ${id}`
  const formIn = (kept: State['unsent'], id: string) => kept[place(id)] as Form<T> | undefined
  return {
    has: (id: string): boolean => place(id) in unsent,
    /** The form of `id` at this moment, which is another one once something is typed in it. */
    now: (id: string) => formIn(store.state.unsent, id),
    /** `item` with what was typed in its form. */
    filled: (id: string, item: T): T => ({ ...item, ...formIn(unsent, id)?.typed }),
    /** A field given as undefined is one `item` is to have no more. */
    fill: (id: string, item: T, fields: { [K in keyof T]?: T[K] | undefined }) => {
      const { [place(id)]: _, ...others } = store.state.unsent
      const { from, typed } = formIn(store.state.unsent, id) ?? { from: item, typed: {} }
      const changed = Object.entries({ ...typed, ...fields }).filter(([field, value]) => value !== from[field as keyof T])
      store.set({ unsent: changed.length ? { ...others, [place(id)]: { from, typed: Object.fromEntries(changed) } } : others })
    },
    drop: (...ids: readonly string[]) => {
      const places = ids.map(place)
      store.set({ unsent: Object.fromEntries(Object.entries(store.state.unsent).filter(([at]) => !places.includes(at))) })
    },
  }
}
