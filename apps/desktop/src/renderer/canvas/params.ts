import type { State, Store } from '../store'

/** Whether 更多参数 shows: the person opened it, or what asked for a setting of picture `id` did (`inspectorLent`). */
export const paramsOpen = (s: State, id: string | null = s.inspectorLent): boolean =>
  !s.inspectorFolded || (id !== null && s.inspectorLent === id)

/** Opens or closes 更多参数 as the person asks, which this device keeps. */
export const showParams = (store: Store, open: boolean): void => store.set({ inspectorFolded: !open, inspectorLent: null })
