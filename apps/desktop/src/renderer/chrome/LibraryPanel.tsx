/**
 * 设定与素材 at the left of 画布, 剧本 and 分镜, where 使用 puts a picture, video or sound on the canvas. 剪辑 has its own
 * beside its monitor, where 使用 puts it in the cut (film/FilmWorkspace.tsx).
 */
import { activeEpisode } from '@picreation/kernel/shared/film'
import { IMAGE } from '@picreation/kernel/shared/image'
import { NODE_SIZE, placeAround } from '@picreation/kernel/shared/layout'
import type { FilmSource } from '@picreation/kernel/shared/timeline'
import { allRects, failed } from '../actions'
import { send } from '../actions/commands'
import { Library } from '../film/Library'
import type { FilmEditor } from '../film/project'
import { goTo } from '../pages'
import { openPanel, usePanel } from '../panels'
import { holds, shotAmong, useStore, type Store } from '../store'
import { SidePart } from './Part'

/** Puts `source` on the canvas as a card, and goes to it there. */
async function addCard(store: Store, source: FilmSource): Promise<void> {
  const width = source.width ?? (source.kind === 'audio' ? 640 : 512)
  const height = source.height ?? (source.kind === 'audio' ? 120 : 512)
  const [position] = placeAround([{ w: NODE_SIZE, h: (NODE_SIZE * height) / width }], { x: 0, y: 0 }, allRects(store))
  const { asset, kind, name, poster, duration } = source
  const operation = store.operation()
  const result = await send(
    'node.create',
    {
      type: IMAGE,
      position,
      params: {
        name,
        recipe: null,
        results: [{ asset, kind, width, height, poster, duration }],
        current: 0,
        size: NODE_SIZE,
        steps: [],
        outputs: {},
      },
    },
    operation,
  )
  if (!result.ok || !operation.here()) return
  // The canvas looks for the card it is to show among what it draws.
  if (await store.received(operation.documentId, result.rev)) {
    if (operation.here()) goTo(store, { card: (result.result as { id: string }).id })
  }
}

export function LibraryPanel({ store, editor }: { store: Store; editor: FilmEditor }) {
  const shows = usePanel(store, 'left')
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const { shots } = activeEpisode(editor.film).story
  // On the canvas a shot may be selected that has no card there, and so shows nowhere.
  const shot = useStore(store, (s) => (s.workspace === 'canvas' ? undefined : shotAmong(s, shots)?.id))
  if (!shows) return null
  const close = () => openPanel(store, 'left', false)
  return (
    <div className="library-side">
      <SidePart id="panel library" label="设定与素材" close={close}>
        <Library
          store={store}
          film={editor.film}
          readOnly={!mayEdit}
          {...(shot && { shotId: shot })}
          onChange={editor.change}
          onClose={close}
          onUse={(source) => void addCard(store, source).catch(failed)}
        />
      </SidePart>
    </div>
  )
}
