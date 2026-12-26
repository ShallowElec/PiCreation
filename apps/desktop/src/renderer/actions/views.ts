/** Saved views of the canvas (shared/savedView.ts); renaming and deleting one are `rename` and `remove`. */
import { newView, VIEW } from '@picreation/kernel/shared/savedView'
import type { Rect } from '../canvas/camera'
import type { Store } from '../store'
import { send } from './commands'

/** Saves `area` of the world as a view after the others. */
export const saveView = (store: Store, area: Rect) => send('node.create', { type: VIEW, ...newView(store.state.doc, area) }, { store })
