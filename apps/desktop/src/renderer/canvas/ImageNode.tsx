/**
 * One picture on the canvas: a stack of its results with the current one on top. A healthy picture shows nothing but
 * itself; one that is waiting, running, failed or out of date says so underneath, with the one action that fixes it.
 * Opened in depth, it is the top layer of the stack its details spread into (see Layers). While a line is dragged onto
 * it, it shows the three thirds the line can land on.
 */
import type { NodeRecord } from '@picreation/core'
import { NoiseVeil } from '@picreation/starry'
import { memo, useCallback, useEffect, useRef, useState, type CSSProperties } from 'react'
import { assetUrl, type RunState } from '../../shared/api'
import { currentResult, isStale, roleName, type Freshness, type ImageParams, type Role } from '../../shared/image'
import { LAYER_WIDTH, type Rect } from './camera'
import { runLabel, statusOf } from './RecipeBar'

export interface NodeActions {
  run(id: string): void
  cancel(id: string): void
}

/** A line being dragged onto this picture: which third it would land on, and why each role cannot be taken. */
export interface DropZones {
  zone: Role
  blockers: Record<Role, string | null>
}

interface Props {
  node: NodeRecord
  p: ImageParams
  rect: Rect
  freshness: Freshness
  run: RunState | undefined
  selected: boolean
  /** The only selected picture: its recipe bar says everything, so nothing else is said underneath. */
  solo: boolean
  open: boolean
  /** The open picture's layer in front of the camera is this one. */
  focused: boolean
  drop: DropZones | null
  actions: NodeActions
}

/** Older results that peek out from under the current one. */
const PEEK = 2
function ImageNodeView({ node, p, rect, freshness, run, selected, solo, open, focused, drop, actions }: Props) {
  const result = currentResult(p)
  const busy = run?.state === 'running' || run?.state === 'queued'
  const imgRef = useRef<HTMLImageElement>(null)
  const veil = useRef<NoiseVeil | null>(null)
  const seen = useRef<{ asset?: string; busy: boolean }>({ asset: result?.asset, busy })
  const [veiled, setVeiled] = useState(busy || !result)

  // A veil lives only while it is needed. Reusing one after hiding it left it blank under GPU compositing, so each
  // covering gets a fresh canvas.
  const veilRef = useCallback((canvas: HTMLCanvasElement | null) => {
    veil.current?.destroy()
    veil.current = null
    if (!canvas) return
    veil.current = new NoiseVeil(canvas)
    veil.current.cover()
  }, [])

  // The picture is covered in star-noise while it is made and develops out of it when it arrives.
  useEffect(() => {
    const before = seen.current
    seen.current = { asset: result?.asset, busy }
    if (busy || !result) setVeiled(true)
    else if (before.busy && before.asset !== result.asset && veil.current)
      void veil.current.develop(imgRef.current, 1800).then(() => {
        // A new run may have started while the picture developed; its veil stays.
        if (!seen.current.busy) setVeiled(false)
      })
    else setVeiled(false)
  }, [busy, result])

  const older = p.results.filter((_, i) => i !== p.current).slice(-PEEK)
  const said = p.recipe ? statusOf(run, freshness) : null
  const style = {
    transform: `translate(${rect.x}px, ${rect.y}px)`,
    width: rect.w,
    height: rect.h,
    // CSS pixels of a detail card laid out at LAYER_WIDTH, in this picture's world units.
    '--k': rect.w / LAYER_WIDTH,
  } as CSSProperties

  return (
    <div
      className={`node${selected ? ' selected' : ''}${open ? ' open' : ''}${drop ? ' drop' : ''}${isStale(freshness) && !busy ? ' stale' : ''}`}
      data-node={node.id}
      style={style}
    >
      <div className={`pile${focused ? ' focused' : ''}`} data-layer={open ? '0' : undefined}>
        {older.map((r, i) => (
          <img
            key={r.asset + i}
            className="older"
            src={assetUrl(r.asset)}
            alt=""
            draggable={false}
            style={{ transform: `translate(${(older.length - i) * 7}px, ${-(older.length - i) * 7}px) rotate(${i % 2 ? 1.6 : -1.6}deg)` }}
          />
        ))}
        <div className="card">
          {/* Hidden while the veil covers it: with GPU compositing the picture can otherwise draw over the veil. */}
          {result && (
            <img
              ref={imgRef}
              src={assetUrl(result.asset)}
              alt={p.name}
              draggable={false}
              style={busy ? { visibility: 'hidden' } : undefined}
            />
          )}
          {veiled && <canvas ref={veilRef} className="veil" aria-hidden="true" />}
          {drop && (
            <div className="zones">
              {(Object.keys(drop.blockers) as Role[]).map((role) => (
                <div key={role} className={`zone${drop.zone === role ? ' on' : ''}${drop.blockers[role] ? ' blocked' : ''}`}>
                  <span>{roleName[role]}</span>
                  {drop.blockers[role] && <small>{drop.blockers[role]}</small>}
                </div>
              ))}
            </div>
          )}
        </div>
        {open && <span className="layer-label">01 画面</span>}
      </div>
      {!open && <span className="port" data-port={node.id} title="拖到另一张图上作为它的输入，拖到空白处用它画新图" />}
      {!open && !solo && said && (
        <div className="below" style={{ top: rect.h + 10 }}>
          <span className={`status${said.bad ? ' bad' : ''}`}>{said.text}</span>
          {busy ? (
            <button className="pill small" onClick={() => actions.cancel(node.id)}>
              取消
            </button>
          ) : (
            <button className="pill small primary" onClick={() => actions.run(node.id)}>
              {runLabel(run, freshness)}
            </button>
          )}
        </div>
      )}
    </div>
  )
}

export const ImageNode = memo(ImageNodeView)
