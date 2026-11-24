/**
 * One picture on the canvas: a stack of its results with the current one on top. A healthy picture shows nothing but
 * itself; one that is waiting, running, failed or out of date says so underneath, with the one action that fixes it.
 * Opened in depth, it is the top layer of the stack its details spread into (see Layers). While a line is dragged near
 * it, the sockets the line can land on slide out of its left edge.
 */
import type { NodeRecord } from '@picreation/core'
import { NoiseVeil } from '@picreation/starry'
import { memo, useCallback, useEffect, useRef, useState, type CSSProperties } from 'react'
import { assetUrl, previewUrl, thumbUrl, type RunState } from '@picreation/kernel/shared/api'
import { isStale, shownResult, roleName, roles, type Freshness, type ImageParams, type Role } from '@picreation/kernel/shared/image'
import { CancelButton, RunButton } from '../icons'
import { roleHue } from '../labels'
import { duration } from '../motion'
import { LAYER_WIDTH, type Rect } from './camera'
import { runLabel, statusOf } from './RecipeBar'

export interface NodeActions {
  run(id: string): void
  cancel(id: string): void
}

/** A line being dragged onto this picture: the socket it would land on, and why each role cannot be taken. */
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
  /** The camera's zoom, roughly: a picture small on screen shows its thumbnail instead of its full file. */
  zoom: number
  /** Edited on its own: the state of the picture its timeline shows, instead of its current result. */
  show?: { asset: string; width: number; height: number } | undefined
}

/** Below this width on screen, in pixels, a picture shows its thumbnail. */
const THUMB_BELOW = 360

/** Older results that peek out from under the current one. */
const PEEK = 2
function ImageNodeView({ node, p, rect, freshness, run, selected, solo, open, focused, drop, actions, zoom, show }: Props) {
  const src = rect.w * zoom < THUMB_BELOW && !open && !show ? thumbUrl : assetUrl
  const result = show ?? shownResult(p)
  const busy = run?.state === 'running' || run?.state === 'queued'
  const preview = run?.state === 'running' ? run.preview : undefined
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
      void veil.current.develop(imgRef.current, duration('develop', 1800)).then(() => {
        // A new run may have started while the picture developed; its veil stays.
        if (!seen.current.busy) setVeiled(false)
      })
    else setVeiled(false)
  }, [busy, result])

  // Each preview thins the veil a little more, so the picture comes out of the noise as it is made.
  useEffect(() => {
    if (preview) veil.current?.thin(0.25 + 0.55 * 0.75 ** (preview - 1), duration('develop', 600))
  }, [preview])

  const currentLiked = !!p.results[p.current]?.liked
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
      className={`node${selected ? ' selected' : ''}${currentLiked ? ' is-liked' : ''}${open ? ' open' : ''}${drop ? ' drop' : ''}${isStale(freshness) && !busy ? ' stale' : ''}`}
      data-node={node.id}
      style={style}
    >
      <div className={`pile${focused ? ' focused' : ''}`} data-layer={open ? '0' : undefined}>
        {older.map((r, i) => (
          <img
            key={r.asset + i}
            className="older"
            src={thumbUrl(r.asset)}
            alt=""
            draggable={false}
            style={{ transform: `translate(${(older.length - i) * 7}px, ${-(older.length - i) * 7}px) rotate(${i % 2 ? 1.6 : -1.6}deg)` }}
          />
        ))}
        <div className="card">
          {/* Hidden while the veil covers it: with GPU compositing the picture can otherwise draw over the veil. */}
          {result && (
            <img ref={imgRef} src={src(result.asset)} alt={p.name} draggable={false} style={busy ? { visibility: 'hidden' } : undefined} />
          )}
          {preview && (
            <img
              className="preview"
              src={previewUrl(node.id, preview)}
              alt=""
              draggable={false}
              style={{ position: 'absolute', inset: 0 }}
            />
          )}
          {veiled && <canvas ref={veilRef} className="veil" aria-hidden="true" />}
        </div>
        {open && <span className="layer-label">01 画面</span>}
      </div>
      {drop && (
        <div className="sockets">
          {roles.map((role) => (
            <div
              key={role}
              className={`socket${drop.zone === role ? ' on' : ''}${drop.blockers[role] ? ' blocked' : ''}`}
              style={{ top: `${((roles.indexOf(role) + 0.5) / 3) * 100}%`, '--hue': roleHue[role] } as CSSProperties}
            >
              <span className="socket-label">
                {roleName[role]}
                {drop.blockers[role] && drop.zone === role && <small>{drop.blockers[role]}</small>}
              </span>
              <span className="socket-dot" />
            </div>
          ))}
        </div>
      )}
      {currentLiked && !open && <span className="liked" aria-label="喜欢" />}
      {!open && <span className="port" data-port={node.id} title="拖到另一张图上作为它的输入，拖到空白处用它画新图" />}
      {!open && !solo && said && (
        <div className="below" style={{ top: rect.h + 10 }}>
          <span className={`status${said.bad ? ' bad' : ''}`}>{said.text}</span>
          {busy ? (
            <CancelButton small onClick={() => actions.cancel(node.id)} />
          ) : (
            <RunButton small label={runLabel(run, freshness)} onClick={() => actions.run(node.id)} />
          )}
        </div>
      )}
    </div>
  )
}

export const ImageNode = memo(ImageNodeView)
