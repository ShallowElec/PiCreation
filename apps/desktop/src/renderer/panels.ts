/**
 * What is open beside a page of a film: at its left 设定与素材, what is brought in, and at its right what is selected.
 * Each page keeps its own. A window under 1200 px has room for one, so opening one there closes the other, and of two that
 * were open as it got narrower the right one stays.
 */
import { isCramped, useCramped } from './narrow'
import { useStore, type State, type Store } from './store'

type Side = 'left' | 'right'

/** Until the person closes it, 分镜 and 剪辑 show what is selected. */
const opensWithRight = ({ workspace }: State) => workspace === 'board' || workspace === 'edit'

const asked = (state: State): Record<Side, boolean> => ({
  left: false,
  right: opensWithRight(state),
  ...state.panels[state.workspace],
})

/** Whether the panel at `side` of the page shows. */
export function usePanel(store: Store, side: Side): boolean {
  const cramped = useCramped()
  return useStore(store, (s) => {
    const { left, right } = asked(s)
    return side === 'right' ? right : left && !(cramped && right)
  })
}

export function openPanel(store: Store, side: Side, open: boolean): void {
  const { state } = store
  const other = open && isCramped() ? { [side === 'left' ? 'right' : 'left']: false } : {}
  store.set({ panels: { ...state.panels, [state.workspace]: { ...asked(state), ...other, [side]: open } } })
}
