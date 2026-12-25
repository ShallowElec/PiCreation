/**
 * Along the top of a picture's page: the way back, how to mark a part, the state before the one shown, the export of the one shown, and
 * whether the picture lies flat or stands in depth; the name of that state while it is held up; and the page's zoom.
 */
import type { CSSProperties, ReactNode } from 'react'
import { exportName, openDelivery } from '../chrome/ExportCard'
import { Zoomed } from '../chrome/ViewMenu'
import { Back, BeforeAfter, Cube, Download, IconButton, Minus, Plus, Viewfinder } from '../icons'
import { useKeyOf } from '../registry'
import type { Store } from '../store'
import { zoomAt, type Point } from './camera'
import { PAGE_TOP, pickOf } from './editPage'
import type { EditPage } from './hooks/useEditPage'
import { useView, type View } from './view'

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
  const keyOf = useKeyOf(store)
  const key = keyOf('compareStep')
  const exports = exportName([page.doc])
  return (
    <div className="edit-head">
      <button className="edit-back" aria-label={`回到${to}`} data-tip={`回到${to} Esc`} onClick={exit}>
        <Back />
        {to}
      </button>
      <div className="marks-place">{children}</div>
      <div className="edit-view">
        <button
          className="edit-compare"
          aria-label={`对比 ${key}`}
          aria-pressed={page.held !== null}
          data-tip={`点按或按住，对比前后 ${key}`}
          disabled={!page.comparable}
          // The swap is instant: a before and after are compared by flicking between them.
          onPointerDown={(e) => {
            if (e.button !== 0) return
            const release = page.do.compare(e.timeStamp)
            // On the window, so the release still counts when the button has gone meanwhile, or the pointer left it.
            const end = (u: PointerEvent) => {
              window.removeEventListener('pointerup', end)
              window.removeEventListener('pointercancel', end)
              release(u.type === 'pointerup' ? u.timeStamp : undefined)
            }
            window.addEventListener('pointerup', end)
            window.addEventListener('pointercancel', end)
          }}
          // Pressed by the keys, which send no pointer.
          onClick={(e) => e.detail === 0 && page.do.compare(e.timeStamp)}
        >
          <BeforeAfter />
          <span>对比</span>
        </button>
        <button
          className="edit-export"
          aria-label={exports}
          data-tip={`${exports} ${keyOf('export')}`}
          onClick={(e) => openDelivery(store, 'export', { picks: pickOf(page.node, page.doc, page.at.card) }, e.currentTarget)}
        >
          <Download />
          <span>{exports}</span>
        </button>
        {depth && (
          <button className="edit-depth" aria-label="3D 视图" aria-pressed={depth.on} data-tip="3D 视图" onClick={depth.toggle}>
            <Cube />
            3D
          </button>
        )}
      </div>
    </div>
  )
}

/** The name of the state held up to compare, in the top left corner of the picture, which stands at `at` in the window. */
export function HeldName({ view, at, name }: { view: View; at(): Point | null; name: string }) {
  useView(view, (v) => v.camera)
  const { x, y } = at() ?? { x: 0, y: 0 }
  return (
    <span className="edit-held" role="status" style={{ '--x': `${x}px`, '--y': `${y - PAGE_TOP}px` } as CSSProperties}>
      {name}
    </span>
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
