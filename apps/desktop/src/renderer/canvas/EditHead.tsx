/**
 * Along the top of a picture's page: the way back, how to mark a part, the state before the one shown, and whether the
 * picture lies flat or stands in depth; and the page's zoom.
 */
import type { ReactNode } from 'react'
import { Zoomed } from '../chrome/ViewMenu'
import { Back, BeforeAfter, Cube, Flat, IconButton, Minus, Plus, Viewfinder } from '../icons'
import { useKeyOf } from '../registry'
import type { Store } from '../store'
import { zoomAt } from './camera'
import type { EditPage } from './hooks/useEditPage'
import type { View } from './view'

export function EditHead({
  store,
  page,
  to,
  exit,
  depth,
  children,
}: {
  store: Store
  page: EditPage
  /** Where one came from, which the way back names and goes to. */
  to: string
  exit(): void
  /** The picture stands in depth, and the way to turn that; none where it always lies flat. */
  depth: { on: boolean; toggle(): void } | undefined
  children: ReactNode
}) {
  const compare = `按住对比 ${useKeyOf(store)('compareStep')}`
  return (
    <div className="edit-head">
      <button className="edit-back" aria-label={`回到${to}`} data-tip={`回到${to} Esc`} onClick={exit}>
        <Back />
        {to}
      </button>
      {children}
      <div className="edit-view">
        <button
          className="edit-compare"
          aria-label={compare}
          data-tip={compare}
          disabled={!page.comparable}
          // The swap is instant: a before and after are compared by flicking between them.
          onPointerDown={(e) => {
            if (e.button !== 0) return
            page.do.hold(true)
            // On the window, so the release still counts when the button has gone meanwhile, or the pointer left it.
            const release = () => {
              window.removeEventListener('pointerup', release)
              window.removeEventListener('pointercancel', release)
              page.do.hold(false)
            }
            window.addEventListener('pointerup', release)
            window.addEventListener('pointercancel', release)
          }}
        >
          <BeforeAfter />
          <span>对比</span>
        </button>
        {depth && (
          <div className="edit-depth" role="radiogroup" aria-label="视图">
            {[
              { name: '平面', on: false, icon: <Flat /> },
              { name: '3D 视图', on: true, icon: <Cube /> },
            ].map(({ name, on, icon }) => (
              <button
                key={name}
                role="radio"
                aria-label={name}
                aria-checked={depth.on === on}
                data-tip={name}
                onClick={() => depth.on !== on && depth.toggle()}
              >
                {icon}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

/** The page's zoom, at its bottom right as the canvas's is; `fit` puts the picture back into the room it has. */
export function EditZoom({ store, view, fit }: { store: Store; view: View; fit(): void }) {
  const keyOf = useKeyOf(store)
  const zoom = (by: number) => view.glide(zoomAt(view.heading, { x: view.viewport.w / 2, y: view.viewport.h / 2 }, by), 200)
  return (
    <div className="edit-zoom">
      <IconButton small label={`缩小 ${keyOf('zoomOut')}`} onClick={() => zoom(1 / 1.5)}>
        <Minus />
      </IconButton>
      <Zoomed view={view}>{(percent) => <span className="edit-percent">{percent}%</span>}</Zoomed>
      <IconButton small label={`放大 ${keyOf('zoomIn')}`} onClick={() => zoom(1.5)}>
        <Plus />
      </IconButton>
      <IconButton small label={`适应窗口 ${keyOf('fitAll')}`} onClick={fit}>
        <Viewfinder />
      </IconButton>
    </div>
  )
}
